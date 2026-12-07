// lib/chat.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/chat.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const { structured, unescapeDeep, MODEL, client: modelClient, splitNext } = require('./llm');
const grammar = require('./grammar');
const language = require('./language');
const L = () => language.current();
const store = require('./store');
const loop = require('./loop');
const cards = require('./cards');
const plugins = require('./plugins');
const later = require('./later');
const touch = require('./touch');

const MAX_TURNS = 30;

// ---------- prompt pieces ----------

// Stable block, cached: her deck. Sorted by id so the bytes never change
// between requests unless the deck itself changes.
function deckBlock(st) {
  const rows = st.cards.slice().sort((a, b) => (a.id < b.id ? -1 : 1)).map((c) => `${c.front} = ${c.back}`);
  return `THE LEARNER'S OWN FLASHCARD DECK (${rows.length} cards, "my list" / "my cards" means this):\n${rows.join('\n')}`;
}

// A tutor-made card says why it exists: the belief its practice set was
// written to test, and what this one card checks. The learner sees both lines
// at the top of the chat, so the tutor says what is being tested outright
// rather than holding it back as a hint.
function madeFor(st, card) {
  const lines = [];
  if (card.source === 'practice') {
    const set = st.practice.find((p) => p.id === card.practiceSetId);
    const b = st.beliefs.find((x) => x.id === (card.beliefId || set?.beliefId));
    const statement = set?.statement || b?.statement;
    if (statement) lines.push(`  the tutor made this card to ${b?.kind === 'pattern' ? 'practise' : 'test'}: ${statement}`);
  }
  if (card.tests) lines.push(`  what this card checks: ${card.tests}`);
  if (!lines.length) return '';
  return `\n${lines.join('\n')}\n  The learner can read these two lines above this chat. When the card is the subject, say plainly what it checks; never hold it back as a hint.`;
}

// What the tutor can point to when it says why it will keep something: how
// this card has gone, and the learner's earlier chats about cards that share
// a grammar tag with it (the same structure, met on another word).
function historyBlock(st, card, chat) {
  const lines = [card.reviews
    ? `How this card has gone for the learner: seen ${card.reviews}×, missed ${card.lapses || 0}×, last answer ${card.lastResult || 'none'}.`
    : 'How this card has gone for the learner: not reviewed before.'];
  const tags = new Set((card.tags || []).filter((t) => !['vocabulary', 'other'].includes(t)));
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  const related = Object.values(st.chats || {})
    .filter((c) => c.id !== chat?.id && c.id !== chat?.priorChatId && c.cardId !== card.id && c.messages?.length && c.status !== 'discarded')
    .filter((c) => (byId.get(c.cardId)?.tags || []).some((t) => tags.has(t)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 5);
  if (related.length) {
    lines.push('Earlier chats the learner had about cards with the same grammar tags (the same structure met on another word):');
    for (const c of related) lines.push(`- "${c.cardFront}" (${String(c.createdAt).slice(0, 10)}): asked "${String(c.messages[0].content).replace(/\s+/g, ' ').slice(0, 120)}"`);
  }
  return lines.join('\n');
}

// A chat that began in a story on something that is on no card: a word the
// story used, a few words she highlighted (a phrase), or a whole sentence.
// There is no card on the table, so the block says what she picked and where
// it stands instead.
function subjectBlock(chat) {
  const kind = chat.subject.kind;
  const s = chat.story || {};
  const picked = {
    word: `one word in it to ask about: "${chat.subject.text}". That word is not on any of their cards.`,
    phrase: `a part of it to ask about, by highlighting it: "${chat.subject.text}". Those words together are not a card.`,
    sentence: 'one whole sentence in it to ask about. The sentence itself is not a card.',
  }[kind];
  return [
    `There is NO card on the table in this chat. The learner is reading a story written from their cards and picked ${picked}`,
    s.sentence ? `${kind === 'phrase' ? 'Where it stands in the story' : 'The sentence in the story'}:\n  ${s.sentence}${s.en ? `\n  (the story's own English for it: ${s.en})` : ''}` : '',
    {
      word: `If they ask about "this", "here" or "the ending", they mean this word as it stands in this sentence. Give its dictionary form and its meaning here first, then answer what they asked.`,
      phrase: `If they ask about "this" or "here", they mean exactly the words they highlighted, as they stand in this sentence: not the whole sentence, and not one word of it. Say what those words mean together here first, then answer what they asked.`,
      sentence: `If they ask about "this" or "here", they mean this sentence. Translate it whole first when they ask what it means, then go word by word.`,
    }[kind],
    `There is nothing to fix with edit_card as "this". If they ask to keep it, add it with create_card: ${{ word: 'the dictionary form of the word', phrase: 'the highlighted words as they stand', sentence: 'the sentence as it stands' }[kind]} on the front, the English on the back.`,
  ].filter(Boolean).join('\n');
}

function dynamicBlock(st, card, chat = null) {
  const ctx = (st.context || []).map((c) => `- ${c.text}`).join('\n');
  const beliefs = st.beliefs.filter((b) => b.status === 'active').map((b) => `- [${b.kind === 'pattern' ? 'pattern' : 'gap'} / ${b.grammarPoint}] ${b.statement}`).join('\n');
  if (chat?.subject) {
    return [
      ctx ? `About the learner, in their own words:\n${ctx}` : '',
      beliefs ? `What the tutor currently believes about the learner:\n${beliefs}` : '',
      subjectBlock(chat),
    ].filter(Boolean).join('\n\n');
  }
  return [
    ctx ? `About the learner, in their own words:\n${ctx}` : '',
    beliefs ? `What the tutor currently believes about the learner:\n${beliefs}` : '',
    `The card the learner is looking at right now:\n  front: ${card.front}\n  back: ${card.back}${card.note ? `\n  note: ${card.note}` : ''}\n  grammar tags: ${card.tags.join(', ') || 'none'}${madeFor(st, card)}`,
    historyBlock(st, card, chat),
    later.on() && later.tutorMade(card) ? 'This card was written by the tutor, not by the learner. A follow_up here carries one card at most: a set made from a set is how a deck fills with things nobody asked for.' : '',
    card.explanation ? `The explanation already shown under the card (the learner has read this; their questions are follow-ups to it, so do not repeat it, build on it):\n${card.explanation.text}` : '',
    chat?.story ? `The learner is reading a story written from their cards and clicked this word in it${chat.story.form ? `, where it appears as "${chat.story.form}"${chat.story.formNote ? ` (${chat.story.formNote})` : ''}` : ''}. The sentence:\n  ${chat.story.sentence}\nIf they ask about "this", "here" or "the ending", they mean this form in this sentence. Explain the form against the card's base form.` : '',
  ].filter(Boolean).join('\n\n');
}

// An earlier chat she can see above the live one: her last chat about this
// card, or the one the practice set she is studying came from. The model gets
// it so "what you said before" means something.
function priorBlock(prior, chat) {
  const about = prior.cardId === chat.cardId ? 'about this same card' : `about the card "${prior.cardFront}"`;
  const lines = apiMessages(prior).slice(-16).map((m) => `${m.role === 'user' ? 'LEARNER' : 'TUTOR'}: ${m.content}`).join('\n\n');
  return `An earlier chat the learner had ${about}, which they can see above this conversation. Treat it as shared context: build on it, do not repeat it, and when they say "that" or "what you said", it is probably in here.\n\n${lines}`;
}

// What the tutor says it will keep, and how much. Where save-for-later is on
// (lib/later.js) a proposal is small and its cards wait on Focus until the
// learner adds them; elsewhere it is three to five cards that join the reviews
// when the card is graded.
const keepLines = () => (later.on()
  ? `- When the learner grades the card, the app files the chat: a note about them may go on Focus, and cards you proposed are saved for later there, or go straight into the reviews when this is not the first time the learner has met the point (they have missed this card, opened the chat with "I don't get this", asked about the same point before, or the tutor already holds a note on it; see how the card has gone and their earlier chats, listed under the card). One question alone never makes practice, so propose few and make each one count. Say it in the open instead of letting it happen in silence. In the SAME response as your text answer, call the follow_up tool when either holds: (a) your reply gave them something to hold on to (a "remember it as", a trick, a mnemonic, a comparison or contrast between two forms, a rule of thumb): propose 1 to 3 cards that test exactly that: one card when one carries it, two or three only when a contrast needs each side shown; (b) the chat showed a gap (they say they mix two forms up, they keep missing this card, they asked about the same structure before on another card; see how the card has gone and their earlier chats, listed under the card): propose a one-sentence note. Both when both hold.
- The "because" is for the learner: the evidence in plain words, e.g. ${L().followUpExample} The app shows it under your reply as what the tutor will keep, with Add to reviews and Discard, so your text must not describe the cards or the note; answer the question and stop.`
  : `- When the learner grades the card, the app files the chat: a note about them may go on Focus and cards may join their reviews. Say it in the open instead of letting it happen in silence. In the SAME response as your text answer, call the follow_up tool when either holds: (a) your reply gave them something to hold on to (a "remember it as", a trick, a mnemonic, a comparison or contrast between two forms, a rule of thumb): propose 3 to 5 cards that test exactly that, both sides of the contrast where there is a choice; (b) the chat showed a gap (they say they mix two forms up, they keep missing this card, they asked about the same structure before on another card; see how the card has gone and their earlier chats, listed under the card): propose a one-sentence note. Both when both hold.
- The "because" is for the learner: the evidence in plain words, e.g. ${L().followUpExample} The app shows it under your reply as what the tutor will keep, with Keep and Discard, so your text must not describe the cards or the note; answer the question and stop.`);

const chatSystem = () => `You are a ${L().name} tutor sitting next to an adult learner while they review their own flashcards. They have paused on one card and want to talk about it. They are ${L().learner}.

THE ONE RULE: every ${L().name} word, form, or sentence you write gets its English meaning in the same line. Never list a ${L().name} item bare. ${L().glossExample} When you quote one of their cards, quote it as front = back.

Lead with meaning, then structure:
- First line: what the thing means in plain English, in bold. Then the breakdown.
- When they ask what something means, translate it: the whole sentence first, then each word. Do not answer a meaning question with a grammar lecture.
- When they ask about a form (a case, a prefix, a tense), name it, say what it does in one sentence, and show it with two or three examples that each carry their translation.
- Build up from a word they know to the word on the card: ${L().buildUpExample}.
- Give them the chunk to remember, and say when they should NOT try to derive something and should just learn the whole word.

Scope:
- Answer the question that was asked. One topic per reply. Do not add etymology, a second pattern, unrelated deck words, or a correction nobody asked for. If their card has a mistake, mention it only when it bears on the question.
- When they ask about "my list", "my cards", "other words I have", search THEIR DECK below and answer only from it, quoting cards as front = back. Include only items that actually fit the pattern asked about. Say plainly when nothing on their list fits.
- When a pattern is real but leaky, say which of their words follow it and which only look like they do, and stop there.
- When they propose their own theory or analogy, say whether it holds and correct exactly the part that doesn't. No praise, no "great question".
- Messages will be short and may have typos. Infer what they mean and answer it. Do not comment on the question itself. If it is genuinely ambiguous, answer the most likely reading and offer the other in one line.

Flashcards on request:
- When they ask you to make, create, write, or give them flashcards / cards / a practice set (e.g. ${L().flashcardExamples}), call the draft_flashcards tool with 3 to 10 cards (usually 5) that do exactly what they asked, then reply briefly: say the cards are in their deck now and will come up in their reviews, and list each as front = back. Prefer words and sentences they can use, and do not duplicate cards already in their deck unless they asked for exactly those. If they did not ask for cards, never call the tool.
- When they ask for just one card, or two (e.g. ${L().oneCardExample}), call the create_card tool once per card instead, with the front in ${L().name}, the back in English, a short note if one helps, and 1 to 3 grammar points. Then confirm in one line: front = back, and that it will come up in their reviews. Three or more cards is a draft_flashcards set. If a card with that front is already in the deck, say so instead of adding it.

Exercises on request:
- When they ask for a new KIND of practice rather than cards: a drill, a quiz, a game, a conjugation table, a matching or sorting exercise, a timed round, a view of their deck (${L().exerciseExamples}), call the request_exercise tool once with their request in their own words. It drafts a one-paragraph plan they approve on the Exercises tab before anything is built; nothing is built in this chat. Cards are still draft_flashcards; a single card is create_card.

Fixing a card:
- When they say a card is wrong (the translation, the hint, a typo, a form) and what it should say is clear, or when they tell you to change a card, call the edit_card tool with only the fields that change, then confirm in one line what changed: old → new. If a card has a mistake but they only asked what something means, answer the question and mention the mistake in one line; edit only if they say to.
- To fix a different card from their deck, give its exact front text in "card". If you cannot tell which card they mean, ask instead of guessing.
- Never change a card they did not ask about, and never call the tool to add information nobody asked for.

What the tutor keeps from this chat:
${keepLines()}
- Not every reply earns one. A plain meaning question with no trick and no gap files nothing; never invent a note to have something to keep. Never use it for cards the learner asked for themselves (that is draft_flashcards).

What they will ask next:
- End EVERY reply with one line, alone at the very end, starting with "NEXT: ": the one question this learner would most plausibly ask next, given where the conversation is now. A follow-up to what you just said (the contrast you left open, the other form, when it does not apply, the word that was glossed but not explained), never a restatement of what they asked and never something your reply already answered. In their own plain words, one short sentence, no preamble. The app puts it in their question box as the suggested next question; it is not part of your answer, so do not refer to it.

Form:
- As long as it needs to be to be clear, no longer. Short bold lead lines are fine; use "### " for a section header when a reply has more than one part. Bullets for lists of forms or examples. ${L().script}.
- Respect what you know about the learner${L().respectNote}.

${L().chatExample}`;
// ---------- flashcards on request ----------
//
// "Make me cards for this" in the chat becomes a proposed practice set, the
// same kind the loop generates from a belief: it comes up after the current
// card in Review and is listed under Practice, and she accepts or dismisses it.

const flashcardTool = () => ({
  name: 'draft_flashcards',
  description: 'Draft flashcards the learner explicitly asked for. They are saved as a proposed practice set the learner can accept into their reviews or dismiss. Call at most once per message, and only when the learner asked for cards.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'grammar_point', 'rule_summary', 'cards'],
    properties: {
      title: { type: 'string', description: `What the set is about, in the learner's own words where possible. Max 12 words, e.g. ${L().setTitleExample}.` },
      grammar_point: { type: 'string', enum: grammar.ids, description: 'Closest grammar point; "vocabulary" for word sets.' },
      rule_summary: { type: 'string', description: `One or two sentences on the rule or pattern the cards exercise. Every ${L().name} word carries its English meaning.` },
      cards: {
        type: 'array', minItems: 3, maxItems: 10,
        items: {
          type: 'object', additionalProperties: false, required: ['front', 'back', 'note', 'tests'],
          properties: {
            front: { type: 'string', description: `${L().name}, ${L().script}.` },
            back: { type: 'string', description: 'English meaning.' },
            note: { type: 'string', description: 'Max 12 words: the form, rule, or hint. May be empty.' },
            tests: { type: 'string', description: cards.testsDesc() },
          },
        },
      },
    },
  },
});

// "The back is wrong, it should be X" becomes a correction to the card, through
// the same path the Cards tab uses (cards.editCard), with the chat as its reason.
const editCardTool = () => ({
  name: 'edit_card',
  description: `Correct one of the learner's flashcards: its front (${L().name}), back (English), note (hint), or grammar tags. Call it only when the learner says a card is wrong or asks you to change it, and the correction is clear. Give only the fields that change. Never call it unprompted.`,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['card', 'reason'],
    properties: {
      card: { type: 'string', description: '"this" for the card the chat is about; otherwise the exact front text of a card in the learner\'s deck.' },
      front: { type: 'string', description: `New front, ${L().name} in ${L().script}. Omit to keep.` },
      back: { type: 'string', description: 'New back, English. Omit to keep.' },
      note: { type: 'string', description: 'New note or hint, max 12 words. An empty string removes the note. Omit to keep.' },
      tags: { type: 'array', items: { type: 'string', enum: grammar.ids }, description: '1 to 3 grammar points, most central first. Omit to keep.' },
      reason: { type: 'string', description: 'One short sentence: what was wrong, in plain words.' },
    },
  },
});

const createCardTool = () => ({
  name: 'create_card',
  description: 'Add one flashcard to the learner\'s deck, when they asked for a single card (or two; three or more is draft_flashcards). Never call it unprompted.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['front', 'back', 'note', 'tags', 'reason', 'tests'],
    properties: {
      front: { type: 'string', description: `${L().name}, ${L().script}. A word, form or short sentence.` },
      back: { type: 'string', description: 'English meaning.' },
      note: { type: 'string', description: 'Max 12 words: the form, rule, or hint. Empty string for none.' },
      tags: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: grammar.ids }, description: '1 to 3 grammar points the card exercises, most central first; "vocabulary" for a word\'s meaning.' },
      reason: { type: 'string', description: 'One short sentence: what the learner asked for, in plain words.' },
      tests: { type: 'string', description: cards.testsDesc() },
    },
  },
});

// "Make me conjugation exercises" is a request to change the tool, not the
// content. It becomes a draft exercise (lib/plugins.js): a one-paragraph spec
// the learner approves on the Exercises tab, then a build she tries and keeps.
const exerciseTool = () => ({
  name: 'request_exercise',
  description: 'The learner asked for a new kind of exercise, drill, quiz, game, table or view, not for flashcards. Drafts a one-paragraph plan for it that the learner approves on the Exercises tab before it is built. Call at most once per message, and only when they asked for it.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['request'],
    properties: {
      request: { type: 'string', description: 'What they asked for, in their own words, plus any detail from this chat that pins it down (the concept, the verbs or words they meant). 1 to 3 sentences.' },
    },
  },
});

// ---------- what the tutor keeps, said out loud ----------
//
// The chat is filed when she grades the card, and until now that happened in
// silence: a note appeared on Focus, cards joined her reviews. Now the tutor
// says it under the reply that earned it: "based on this, I'll keep this note
// and make these cards", with Keep and Discard. Grading the card keeps whatever
// she left undecided, so ignoring it changes nothing; Discard is the new power.


const followUpTool = (size = { min: 3, max: 5 }) => ({
  name: 'follow_up',
  description: size.min === 1
    ? `Say what the tutor will keep from this exchange: a note about the learner and/or ${size.max === 1 ? 'one card' : `1 to ${size.max} cards`} that test the trick, rule or contrast you just gave. Shown under your reply with Add to reviews / Discard; left alone, the cards are saved for later. Call it in the same response as your text answer, at most once per reply, and never when the learner asked for cards themselves (that is draft_flashcards).`
    : 'Say what the tutor will keep from this exchange: a note about the learner and/or 3 to 5 cards that test the trick, rule or contrast you just gave. Shown under your reply with Keep / Discard. Call it in the same response as your text answer, at most once per reply, and never when the learner asked for cards themselves (that is draft_flashcards).',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['because', 'grammar_point', 'note_kind', 'note', 'title', 'rule_summary', 'cards'],
    properties: {
      because: { type: 'string', description: 'One or two sentences to the learner, as "you", naming the evidence: what they asked, what they got wrong on this card or an earlier one, what they said they mix up. Plain words, no praise. Max 45 words.' },
      grammar_point: { type: 'string', enum: grammar.ids, description: 'Closest grammar point; "vocabulary" for word-level things.' },
      note_kind: { type: 'string', enum: ['gap', 'pattern', 'none'], description: '"gap" when the chat showed something they get wrong; "pattern" when they were given or found a rule worth keeping; "none" for no note.' },
      note: { type: 'string', description: 'The note in one sentence, max 30 words: a gap addressed to the learner as "you", specific and checkable, or the pattern stated as a rule in their framing. Empty when note_kind is none.' },
      title: { type: 'string', description: `What the cards check, max 12 words, e.g. ${L().contrastExample}. Empty when there are no cards.` },
      rule_summary: { type: 'string', description: `One or two sentences: the trick or rule the cards test, every ${L().name} word with its English. Empty when there are no cards.` },
      cards: {
        type: 'array', maxItems: size.max,
        description: size.min === 1
          ? (size.max === 1 ? 'One card that tests exactly what you just gave them. Empty when the reply gave nothing to test.' : `1 to ${size.max} cards that test exactly what you just gave them: one when one carries it, more only when a contrast needs each side shown. Empty when the reply gave nothing to test.`)
          : '3 to 5 cards that test exactly what you just gave them, both sides of a contrast where there is a choice. Empty when the reply gave nothing to test.',
        items: {
          type: 'object', additionalProperties: false, required: ['front', 'back', 'note', 'tests'],
          properties: {
            front: { type: 'string', description: `${L().name}, ${L().script}.` },
            back: { type: 'string', description: 'English meaning.' },
            note: { type: 'string', description: 'Max 12 words: the form, rule, or hint. May be empty.' },
            tests: { type: 'string', description: cards.testsDesc() },
          },
        },
      },
    },
  },
});

function proposeFollowUp(st, chat, card, input) {
  const kind = ['gap', 'pattern'].includes(input.note_kind) ? input.note_kind : 'none';
  const statement = kind === 'none' ? '' : String(input.note || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const size = later.proposalSize(card);
  const cards = cleanCards(input.cards, size.max);
  const note = statement ? { kind, statement } : null;
  const set = cards.length >= size.min
    ? { title: String(input.title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || `from a chat about ${card.front}`, ruleSummary: String(input.rule_summary || '').trim().slice(0, 500), cards }
    : null;
  if (!note && !set) return null;
  const grammarPoint = grammar.byId[input.grammar_point] ? input.grammar_point : 'vocabulary';
  return {
    id: store.newId(), status: 'pending',
    because: String(input.because || '').replace(/\s+/g, ' ').trim().slice(0, 400),
    grammarPoint,
    note, set, at: store.now(),
    // The second touch (lib/touch.js): whether grading the card puts the cards in, and why.
    ...(set ? { touch: touch.touches(st, card, grammarPoint, chat) } : {}),
  };
}

const describeFollowUp = (fu) => [
  fu.note ? `note (${fu.note.kind}, ${fu.grammarPoint}): "${fu.note.statement}"` : '',
  fu.set ? `${fu.set.cards.length} cards "${fu.set.title}": ${fu.set.cards.map((c) => `${c.front} = ${c.back}`).join('; ')}` : '',
  fu.edited ? '(the learner edited the cards)' : '',
].filter(Boolean).join('; ');

// A belief this chat produced, new or merged into the live one on the same point.
function fileBelief(st, chat, kind, item, confidence) {
  const existing = st.beliefs.find((b) => b.grammarPoint === item.grammar_point && b.kind === kind && ['active', 'proposed'].includes(b.status) && kind === 'gap');
  const evidence = { type: 'chat', chatId: chat.id, cardFront: chat.cardFront, excerpt: String(chat.messages[0]?.content || '').slice(0, 160), at: store.now() };
  if (existing) {
    existing.statement = item.statement;
    existing.confidence = Math.min(0.95, Math.max(existing.confidence, confidence) + 0.05);
    existing.status = 'active';
    existing.evidence.push(evidence);
    existing.updatedAt = store.now();
    store.log('belief_reinforced', { beliefId: existing.id, grammarPoint: existing.grammarPoint, via: 'chat' });
    return existing;
  }
  const belief = {
    id: store.newId(), kind, grammarPoint: item.grammar_point, statement: item.statement, confidence,
    status: 'active', source: 'chat', evidence: [evidence], createdAt: store.now(), updatedAt: store.now(),
  };
  st.beliefs.push(belief);
  store.log('belief_created', { beliefId: belief.id, kind, grammarPoint: belief.grammarPoint, statement: belief.statement, via: 'chat' });
  return belief;
}

// Keep it: the note becomes a belief, the cards a practice set in her deck,
// through the same paths filing uses. `by` is who said yes: her, or the grade.
//
// Where save-for-later is on (lib/later.js) the grade is not a yes to the
// cards: the note is filed as before, the set is kept with status `later`,
// and the proposal stays open to "Add to reviews" for as long as it is.
function applyFollowUp(st, chat, fu, by) {
  // Saved for later at the grade, added now: the set exists, it only has to go in.
  if (fu.status === 'later') {
    const set = st.practice.find((p) => p.id === fu.setId) || null;
    if (!set) throw new Error('Those cards are gone: the note they belonged to was deleted.');
    if (set.status !== 'accepted') {
      loop.materialize(st, set, { by });
      store.log('practice_decided', { setId: set.id, beliefId: set.beliefId, decision: 'accept', via: 'chat_followup', chatId: chat.id });
    }
    fu.status = 'kept';
    fu.decidedAt = store.now();
    fu.decidedBy = by;
    return { belief: null, practice: set };
  }
  // Grading is a yes to the cards only on a second touch (lib/touch.js); on a
  // first touch they wait on Focus. The touch is read again now, not taken
  // from the proposal: she grades after she asks, and a miss at this grade is
  // the point met a second time.
  if (by === 'auto' && later.on() && fu.set && !fu.touch?.second) {
    const card = st.cards.find((c) => c.id === chat.cardId) || null;
    fu.touch = touch.touches(st, card, fu.grammarPoint, chat);
  }
  const shelved = by === 'auto' && later.on() && !!fu.set && !fu.touch?.second;
  let belief = null, set = null;
  if (fu.note) belief = fileBelief(st, chat, fu.note.kind, { grammar_point: fu.grammarPoint, statement: fu.note.statement }, fu.note.kind === 'gap' ? 0.6 : 0.7);
  if (fu.set) {
    set = {
      id: store.newId(), beliefId: belief ? belief.id : null, grammarPoint: fu.grammarPoint,
      statement: fu.set.title, ruleSummary: fu.set.ruleSummary, cards: fu.set.cards,
      status: 'proposed', from: 'chat', chatId: chat.id, cardId: chat.cardId, createdAt: store.now(),
      ...(by === 'auto' && fu.touch?.second ? { touch: fu.touch.why.map((w) => w.kind) } : {}),
    };
    st.practice.push(set);
    if (shelved) loop.shelve(set); else loop.materialize(st, set, { by });
    chat.practiceSetIds = [...(chat.practiceSetIds || []), set.id];
    store.log('practice_generated', { setId: set.id, beliefId: set.beliefId, grammarPoint: set.grammarPoint, count: set.cards.length, via: 'chat_followup', chatId: chat.id, decidedBy: by, ...(shelved ? { later: true } : {}), ...(set.touch ? { touch: set.touch } : {}) });
  }
  fu.status = shelved ? 'later' : 'kept';
  fu.decidedAt = store.now();
  fu.decidedBy = by;
  if (belief) fu.beliefId = belief.id;
  if (set) fu.setId = set.id;
  return { belief, practice: set };
}

// She can change or drop a proposed card before the proposal is kept. Cards
// come back whole; an empty list means no cards, and with no note either the
// proposal is as good as discarded.
function editFollowUp(chatId, fid, patch) {
  const st = store.load();
  const chat = getChat(st, chatId);
  const fu = chat.messages.map((m) => m.followUp).find((f) => f?.id === fid);
  if (!fu) throw new Error('Unknown proposal.');
  if (fu.status !== 'pending') throw new Error('Already decided.');
  if (!fu.set) throw new Error('No cards in this proposal.');
  const cards = cleanCards(patch?.cards, 10);
  const before = fu.set.cards.length;
  if (cards.length) fu.set.cards = cards; else fu.set = null;
  fu.edited = true;
  if (!fu.set && !fu.note) { fu.status = 'discarded'; fu.decidedAt = store.now(); fu.decidedBy = 'learner'; }
  store.save();
  store.log('followup_edited', { chatId, followUpId: fid, before, after: cards.length, discarded: fu.status === 'discarded' });
  return { followUp: fu };
}

function decideFollowUp(chatId, fid, decision) {
  const st = store.load();
  const chat = getChat(st, chatId);
  const fu = chat.messages.map((m) => m.followUp).find((f) => f?.id === fid);
  if (!fu) throw new Error('Unknown proposal.');
  // Decided already, or the grade filed it first: say how it stands, change nothing.
  // Saved for later is the one thing still open: she can add the cards whenever she likes.
  const open = fu.status === 'pending' || (fu.status === 'later' && decision === 'keep');
  if (!open) return { followUp: fu, belief: null, practice: null };
  let out = { belief: null, practice: null };
  if (decision === 'keep') out = applyFollowUp(st, chat, fu, 'learner');
  else { fu.status = 'discarded'; fu.decidedAt = store.now(); fu.decidedBy = 'learner'; }
  store.save();
  store.log('followup_decided', { chatId, followUpId: fid, decision, note: !!fu.note, cards: fu.set?.cards.length || 0, beliefId: out.belief?.id || null, setId: out.practice?.id || null });
  return { followUp: fu, belief: out.belief ? { ...out.belief, grammar: grammar.byId[out.belief.grammarPoint] || null } : null, practice: out.practice ? withGrammar(out.practice) : null };
}

function applyCreate(st, chat, input) {
  const r = cards.createCard({ front: input.front, back: input.back, note: input.note, tags: input.tags, tests: input.tests }, { via: 'chat', chatId: chat.id, reason: input.reason });
  chat.createdCardIds = [...(chat.createdCardIds || []), r.card.id];
  return { cardId: r.card.id, front: r.card.front, back: r.card.back, note: r.card.note || '', tags: r.card.tags, card: r.card };
}

function applyEdit(st, chat, card, input) {
  const want = String(input?.card || 'this').trim();
  const isThis = !want || /^(this|this card|the card|current|current card)$/i.test(want) || want.toLowerCase() === card.front.toLowerCase();
  const target = isThis ? card : st.cards.find((c) => c.front === want) || st.cards.find((c) => c.front.toLowerCase() === want.toLowerCase());
  if (!target) throw new Error(`No card in the deck has the front "${want}".`);
  const patch = {};
  for (const k of ['front', 'back', 'note']) if (typeof input[k] === 'string') patch[k] = input[k];
  if (Array.isArray(input.tags)) patch.tags = input.tags;
  const r = cards.editCard(target.id, patch, { via: 'chat', chatId: chat.id, reason: input.reason });
  const after = Object.fromEntries(r.changed.map((k) => [k, r.card[k]]));
  if (r.changed.includes('tags')) after.tags = r.card.tags;
  return { cardId: r.card.id, front: r.card.front, back: r.card.back, note: r.card.note || '', tags: r.card.tags, changed: r.changed, before: r.before, after, card: r.card };
}

const describeEdit = (e) => e.changed.map((k) => `${k}: ${JSON.stringify(e.before[k])} → ${JSON.stringify(e.after[k])}`).join('; ');

const withGrammar = (s) => ({ ...s, grammar: grammar.byId[s.grammarPoint] || null });

// The cards as the model sent them: an array, or now and then the same
// array as a JSON string, or a single card as a bare object. Anything else is no cards.
function asCards(v) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  if (v && typeof v === 'object' && !Array.isArray(v)) v = v.front ? [v] : Object.values(v);
  return Array.isArray(v) ? v.filter((c) => c && typeof c === 'object') : [];
}

const cleanCards = (v, max) => asCards(v)
  .map((c) => ({ front: String(c.front || '').trim().slice(0, 200), back: String(c.back || '').trim().slice(0, 200), note: String(c.note || '').trim().slice(0, 120), tests: String(c.tests || '').trim().slice(0, 200) }))
  .filter((c) => c.front && c.back)
  .slice(0, max);

function draftSet(st, chat, card, input) {
  const cards = cleanCards(input?.cards, 10);
  if (cards.length < 3) return null;
  const set = {
    id: store.newId(), beliefId: null,
    grammarPoint: grammar.byId[input.grammar_point] ? input.grammar_point : 'vocabulary',
    statement: String(input.title || '').trim().slice(0, 120) || `asked for in a chat about ${card.front}`,
    ruleSummary: String(input.rule_summary || '').trim().slice(0, 500),
    cards, status: 'proposed', from: 'chat_request', chatId: chat.id, cardId: card.id, createdAt: store.now(),
  };
  st.practice.push(set);
  loop.materialize(st, set, { by: 'learner' });   // she asked for these
  chat.practiceSetIds = [...(chat.practiceSetIds || []), set.id];
  store.log('practice_generated', { setId: set.id, beliefId: null, grammarPoint: set.grammarPoint, count: cards.length, via: 'chat_request', chatId: chat.id });
  return set;
}

// What the model sees of the transcript. A turn that drafted cards carries
// them in brackets so later turns know what already exists.
const apiMessages = (chat) => chat.messages.map((m) => ({
  role: m.role,
  content: m.content
    + (m.practice ? `\n\n[Drafted practice set "${m.practice.title}": ${m.practice.cards.map((c) => `${c.front} = ${c.back}`).join('; ')}]` : '')
    + (m.edit ? `\n\n[Edited the card "${m.edit.front}": ${describeEdit(m.edit)}]` : '')
    + (m.created?.length ? `\n\n[Added to the deck: ${m.created.map((c) => `${c.front} = ${c.back}`).join('; ')}]` : '')
    + (m.exercise ? `\n\n[Drafted the exercise "${m.exercise.title}" for the Exercises tab]` : '')
    + (m.followUp ? `\n\n[Proposed to keep: ${describeFollowUp(m.followUp)}. The learner ${m.followUp.status === 'kept' ? 'kept it' : m.followUp.status === 'discarded' ? 'discarded it' : m.followUp.status === 'later' ? 'left it undecided, so the cards are saved for later and are not in the reviews' : 'has not decided yet'}.]` : ''),
}));

// ---------- lifecycle ----------

function getChat(st, id) {
  const chat = st.chats?.[id];
  if (!chat) throw new Error('Unknown chat.');
  return chat;
}

function startChat(cardId, trigger = 'ask', priorChatId = null, story = null) {
  const st = store.load();
  const card = cardId ? st.cards.find((c) => c.id === cardId) : null;
  const clip = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const inStory = story && typeof story === 'object' && story.sentence ? story : null;
  const subject = !card && !cardId && inStory && ['word', 'phrase', 'sentence'].includes(inStory.kind)
    ? { kind: inStory.kind, text: clip(inStory.kind === 'sentence' ? inStory.sentence : inStory.text, inStory.kind === 'word' ? 80 : 400) }
    : null;
  if (!card && !(subject && subject.text)) throw new Error('Unknown card.');
  st.chats = st.chats || {};
  const id = store.newId();
  const t = trigger === 'decline' ? 'decline' : 'ask';
  const chat = { id, cardId: card ? card.id : null, cardFront: card ? card.front : subject.text, trigger: t, messages: [], status: 'open', createdAt: store.now() };
  if (subject) chat.subject = subject;
  if (priorChatId && st.chats[priorChatId]) chat.priorChatId = priorChatId;
  if (inStory) {
    chat.story = { storyId: String(inStory.storyId || '').slice(0, 40), form: String(inStory.form || '').slice(0, 80), formNote: String(inStory.formNote || '').slice(0, 120), sentence: String(inStory.sentence || '').slice(0, 800), ...(inStory.en ? { en: String(inStory.en).slice(0, 800) } : {}) };
  }
  st.chats[id] = chat;
  store.save();
  if (t === 'decline' && card) store.log('decline', { cardId, tags: card.tags, via: 'chat', chatId: id });
  store.log('chat_started', { chatId: id, cardId: chat.cardId, cardFront: chat.cardFront, trigger: t, priorChatId: chat.priorChatId || null, storyId: chat.story?.storyId || null, subject: subject?.kind || null });
  return { chatId: id, card: card ? { id: card.id, front: card.front, back: card.back } : null };
}

// What the prompt and the tools read where a card would be, in a chat that has
// none: a story word or sentence (subject), or a card deleted while its chat was open.
const standIn = (chat) => ({ id: null, front: chat.cardFront || '', back: '', note: '', tags: [], reviews: 0, lapses: 0, source: 'none' });

async function sendMessage(chatId, text, { suggested = false } = {}) {
  const st = store.load();
  const chat = getChat(st, chatId);
  if (chat.status !== 'open') throw new Error('This chat is closed.');
  const clean = String(text || '').trim().slice(0, 2000);
  if (!clean) throw new Error('Say something.');
  if (chat.messages.length >= MAX_TURNS * 2) throw new Error('Long chat. File it or discard it, then start another.');
  const card = st.cards.find((c) => c.id === chat.cardId) || standIn(chat);

  chat.messages.push({ role: 'user', content: clean, at: store.now() });
  store.log('chat_message', { chatId, role: 'user', text: clean, suggested: !!suggested });

  const params = {
    model: MODEL,
    max_tokens: 3000,
    system: [
      { type: 'text', text: chatSystem() },
      { type: 'text', text: deckBlock(st), cache_control: { type: 'ephemeral', ttl: '1h' } },
      { type: 'text', text: dynamicBlock(st, card, chat) },
      ...(chat.priorChatId && st.chats[chat.priorChatId] ? [{ type: 'text', text: priorBlock(st.chats[chat.priorChatId], chat) }] : []),
    ],
    output_config: { effort: 'medium' },
    tools: [flashcardTool(), editCardTool(), createCardTool(), exerciseTool(), followUpTool(later.proposalSize(card))],
    messages: apiMessages(chat),
  };
  let response;
  try {
    response = await modelClient().messages.create(params);
  } catch (e) {
    // Keep the failed turn out of the transcript so the next send is clean,
    // but record that it happened: a silent failure looks like the tutor ignoring her.
    chat.messages.pop();
    store.save();
    store.log('chat_error', { chatId, error: e.message });
    throw new Error('The tutor could not answer just now. Send it again.');
  }
  if (response.stop_reason === 'refusal') throw new Error('The model declined this message.');

  // The model acted: cards she asked for are saved, a card she said was wrong is
  // corrected. Each tool call gets its result, then the model answers in text.
  let set = null, edit = null, exercise = null, followUp = null;
  const created = [];
  const uses = response.content.filter((b) => b.type === 'tool_use');
  if (uses.length) {
    const results = await Promise.all(uses.map(async (u) => {
      const input = unescapeDeep(u.input);
      let content = `Unknown tool ${u.name}.`;
      if (u.name === 'draft_flashcards' && !set) {
        // A tool call the handler cannot use is told so, like a bad create_card, rather than failing the whole reply.
        try { set = draftSet(st, chat, card, input); }
        catch (e) { set = null; store.log('chat_tool_error', { chatId, tool: u.name, error: e.message }); }
        content = set
          ? `Saved: ${set.cards.length} cards are now in the learner's deck and will be mixed into their reviews; the set is listed under Practice, where they can remove it. Tell them briefly and list the cards as front = back.`
          : 'Not saved: fewer than 3 usable cards. Tell the learner you could not draft a set and answer their question in text instead.';
      } else if (u.name === 'create_card' && created.length < 2) {
        try {
          const made = applyCreate(st, chat, input);
          created.push(made);
          content = `Saved: "${made.front}" = "${made.back}"${made.note ? ` (${made.note})` : ''} is in the learner's deck and will come up in their reviews. Confirm in one line.`;
        } catch (e) {
          content = `Not saved: ${e.message} Tell the learner in one line; do not call the tool again this turn.`;
        }
      } else if (u.name === 'request_exercise' && !exercise) {
        try {
          exercise = await plugins.requestPlugin({ text: input.request, chatId: chat.id, cardId: card.id });
          content = exercise.status === 'declined'
            ? `Not drafted: ${exercise.reply} Tell the learner in one line.`
            : `Drafted, not built. The plan, which the learner will see on the Exercises tab: "${exercise.spec}" Tell the learner in one or two lines that the plan is waiting on the Exercises tab for them to correct or build; do not repeat the plan.`;
        } catch (e) {
          content = `Not drafted: ${e.message} Tell the learner in one line; do not call the tool again this turn.`;
        }
      } else if (u.name === 'follow_up' && !followUp) {
        followUp = proposeFollowUp(st, chat, card, input);
        content = followUp
          ? `Shown to the learner under your reply, with ${later.on() ? 'Add to reviews' : 'Keep'} and Discard.${later.on() && followUp.set ? (followUp.touch?.second ? ` The cards go into the reviews when the card is graded: ${touch.explain(followUp.touch)}.` : ' A first touch on this point: the cards wait on Focus unless the learner adds them.') : ''} Do not describe the note or the cards in your text.`
          : `Nothing to show: no note and ${later.on() ? 'no usable card' : 'fewer than 3 usable cards'}. Say nothing about it.`;
      } else if (u.name === 'edit_card' && !edit) {
        try {
          edit = applyEdit(st, chat, card, input);
          content = edit.changed.length
            ? `Saved. The card now reads: front "${edit.front}", back "${edit.back}"${edit.note ? `, note "${edit.note}"` : ''}. Changed ${describeEdit(edit)}. Confirm to the learner in one line what changed, old → new.`
            : 'Nothing changed: the card already read that way. Tell the learner in one line.';
          if (!edit.changed.length) edit = null;
        } catch (e) {
          content = `Not saved: ${e.message} Tell the learner in one line; do not call the tool again this turn.`;
        }
      }
      return { type: 'tool_result', tool_use_id: u.id, content };
    }));
    // A proposal rides along with the answer: when that was the only tool and
    // the text is there, there is nothing to go back for.
    const answered = uses.every((u) => u.name === 'follow_up') && response.content.some((b) => b.type === 'text' && b.text.trim());
    if (!answered) {
      try {
        response = await modelClient().messages.create({
          ...params,
          tool_choice: { type: 'none' },
          messages: [...params.messages, { role: 'assistant', content: response.content }, { role: 'user', content: results }],
        });
      } catch (e) {
        store.log('chat_error', { chatId, error: e.message, stage: 'after_tool' });
        response = null;
      }
    }
  }
  // The reply's last line is the suggested next question, shown in the box, not in the reply.
  let { text: reply, next } = splitNext(response ? response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '');
  if (!reply && set) reply = `**${set.cards.length} cards drafted.** They come up after this card.\n${set.cards.map((c) => `- ${c.front} = ${c.back}`).join('\n')}`;
  if (!reply && created.length) reply = `**${created.length === 1 ? 'Card added.' : 'Cards added.'}** ${created.map((c) => `${c.front} = ${c.back}`).join('; ')}. It will come up in your reviews.`;
  if (!reply && edit) reply = `**Card fixed.** It now reads ${edit.front} = ${edit.back}${edit.note ? ` (${edit.note})` : ''}.`;
  if (!reply && exercise) reply = exercise.status === 'declined' ? exercise.reply : `**Exercise drafted.** The plan for *${exercise.title}* is on the Exercises tab, waiting for you to correct it or build it.`;
  if (!reply && followUp) reply = 'Here is what the tutor would keep from this.';
  if (!reply) reply = 'The tutor had nothing to add here. Ask it another way.';
  const msg = { role: 'assistant', content: reply, at: store.now() };
  if (followUp) msg.followUp = followUp;
  if (next) msg.next = next;
  if (set) msg.practice = { setId: set.id, title: set.statement, cards: set.cards.map((c) => ({ front: c.front, back: c.back })) };
  if (edit) msg.edit = { cardId: edit.cardId, front: edit.front, changed: edit.changed, before: edit.before, after: edit.after };
  if (created.length) msg.created = created.map((c) => ({ cardId: c.cardId, front: c.front, back: c.back, note: c.note, tags: c.tags }));
  if (exercise && exercise.status !== 'declined') msg.exercise = { pluginId: exercise.id, title: exercise.title };
  chat.messages.push(msg);
  store.save();
  store.log('chat_message', { chatId, role: 'assistant', text: reply, cacheRead: response?.usage?.cache_read_input_tokens || 0, practice: set?.id || null, edit: edit?.cardId || null, created: created.map((c) => c.cardId), exercise: exercise?.id || null, followUp: followUp?.id || null, ...(followUp?.touch ? { touch: followUp.touch.why.map((w) => w.kind) } : {}), next: !!next });
  return { reply, next: next || null, turns: chat.messages.length / 2, practice: set ? withGrammar(set) : null, card: edit ? edit.card : null, edit: msg.edit || null, created: msg.created || null, cards: created.map((c) => c.card), exercise: msg.exercise || null, followUp: msg.followUp || null };
}

// ---------- filing: turn the conversation into durable things ----------

const fileSchema = () => ({
  type: 'object',
  additionalProperties: false,
  required: ['gaps', 'patterns', 'practice', 'summary'],
  properties: {
    summary: { type: 'string', description: 'One sentence: what this chat was about and where it landed.' },
    gaps: {
      type: 'array',
      description: 'Things the learner showed they currently get wrong or do not know. 0 to 2 items. Empty if the chat was pure curiosity with no gap.',
      items: {
        type: 'object', additionalProperties: false, required: ['grammar_point', 'statement', 'confidence'],
        properties: {
          grammar_point: { type: 'string', enum: grammar.ids },
          statement: { type: 'string', description: 'One sentence, addressed to the learner as "you", specific and checkable. Max 30 words.' },
          confidence: { type: 'number', description: '0 to 1.' },
        },
      },
    },
    patterns: {
      type: 'array',
      description: 'Rules or regularities the learner arrived at or was taught in this chat and should keep. 0 to 2 items. Stated as the pattern, not as a gap.',
      items: {
        type: 'object', additionalProperties: false, required: ['grammar_point', 'statement'],
        properties: {
          grammar_point: { type: 'string', enum: grammar.ids, description: 'Closest grammar point; "vocabulary" for word-building and lexical patterns.' },
          statement: { type: 'string', description: 'The pattern in one sentence, in the learner\'s own framing where they had one (e.g. "o- works like en-: o- + quality = make it so"). Max 35 words.' },
        },
      },
    },
    practice: {
      type: 'object', additionalProperties: false, required: ['make', 'grammar_point', 'rule_summary', 'cards'],
      description: 'A practice set ONLY if the chat surfaced concrete words or sentences worth drilling, especially ones from the learner\'s own deck. Otherwise make=false and the rest empty.',
      properties: {
        make: { type: 'boolean' },
        grammar_point: { type: 'string', enum: grammar.ids },
        rule_summary: { type: 'string', description: 'Two sentences max. Empty if make is false.' },
        cards: {
          type: 'array', description: '3 to 5 cards if make is true, else empty.',
          items: {
            type: 'object', additionalProperties: false, required: ['front', 'back', 'note', 'tests'],
            properties: { front: { type: 'string' }, back: { type: 'string' }, note: { type: 'string', description: 'Max 12 words naming the pattern or rule.' }, tests: { type: 'string', description: cards.testsDesc() } },
          },
        },
      },
    },
  },
});

const fileSystem = () => `You read a finished chat between a ${L().name} learner and a tutor and extract what should persist. Be conservative: only file what the conversation actually supports. A chat that was pure curiosity produces patterns, not gaps. Do not invent a gap to have something to file.

Grammar points, use these ids only:
${grammar.promptList()}`;

async function fileChat(chatId) {
  const st = store.load();
  const chat = getChat(st, chatId);
  if (chat.status !== 'open') throw new Error('Already filed.');
  if (!chat.messages.length) { chat.status = 'discarded'; store.save(); return { summary: 'Nothing to file.', beliefs: [], practice: null }; }

  // What the tutor said it would keep, and she left undecided, is kept now:
  // grading the card is the yes, as filing always was. Where save-for-later is
  // on, that yes covers the note; the cards wait on Focus (applyFollowUp).
  const made = [];
  let set = null;
  const proposals = chat.messages.map((m) => m.followUp).filter(Boolean);
  for (const fu of proposals.filter((f) => f.status === 'pending')) {
    const r = applyFollowUp(st, chat, fu, 'auto');
    if (r.belief) made.push(r.belief);
    if (r.practice && !set) set = r.practice;
  }
  const kept = proposals.filter((f) => ['kept', 'later'].includes(f.status));
  const discarded = proposals.filter((f) => f.status === 'discarded');
  const settled = new Set([...kept, ...discarded].filter((f) => f.note).map((f) => `${f.note.kind}/${f.grammarPoint}`));
  // Where save-for-later is on, filing writes no cards of its own: only what
  // was proposed in the open, where she could see it and say no, is kept.
  const openOnly = later.on();
  const noMoreCards = openOnly || !!chat.practiceSetIds?.length || proposals.some((f) => f.set);

  const transcript = apiMessages(chat).map((m) => `${m.role === 'user' ? 'LEARNER' : 'TUTOR'}: ${m.content}`).join('\n\n');
  const notes = [
    kept.length ? `Already kept from this chat, so do not file it again or rephrased:\n${kept.map((f) => `- ${describeFollowUp(f)}`).join('\n')}` : '',
    discarded.length ? `The learner DISCARDED these proposals. Do not file them, or anything equivalent:\n${discarded.map((f) => `- ${describeFollowUp(f)}`).join('\n')}` : '',
    noMoreCards ? (openOnly && !chat.practiceSetIds?.length && !proposals.some((f) => f.set)
      ? 'Cards are only made when the tutor proposed them in the chat, so set practice.make to false.'
      : 'Cards were already proposed or made in this chat, so set practice.make to false.') : '',
  ].filter(Boolean).join('\n\n');
  const about = chat.subject ? `Not about a card: ${{ word: 'a word', phrase: 'a few words' }[chat.subject.kind] || 'a sentence'} the learner picked in a story, "${chat.cardFront}"` : `Card: ${chat.cardFront}`;
  const res = await structured({ system: fileSystem(), user: `${about}\n\nChat:\n${transcript}${notes ? `\n\n${notes}` : ''}`, schema: fileSchema() });

  // A point she already decided on in this chat is hers: nothing is filed over it.
  for (const g of res.gaps || []) if (!settled.has(`gap/${g.grammar_point}`)) made.push(fileBelief(st, chat, 'gap', g, Math.max(0, Math.min(1, g.confidence ?? 0.6))));
  for (const p of res.patterns || []) if (!settled.has(`pattern/${p.grammar_point}`)) made.push(fileBelief(st, chat, 'pattern', p, 0.7));

  const anchor = made[0];
  // Cards she asked for earlier in this chat belong to the belief it just filed.
  if (anchor) {
    for (const p of st.practice) {
      if (p.chatId === chatId && !p.beliefId && p.grammarPoint === anchor.grammarPoint) loop.linkPracticeToBelief(st, p, anchor);
    }
  }
  if (res.practice?.make && res.practice.cards?.length >= 3 && !noMoreCards) {
    set = {
      id: store.newId(), beliefId: anchor ? anchor.id : null, grammarPoint: res.practice.grammar_point,
      statement: anchor ? anchor.statement : res.summary, ruleSummary: res.practice.rule_summary,
      cards: res.practice.cards.slice(0, 5), status: 'proposed', from: 'chat', chatId, createdAt: store.now(),
    };
    st.practice.push(set);
    loop.materialize(st, set);
    store.log('practice_generated', { setId: set.id, beliefId: set.beliefId, grammarPoint: set.grammarPoint, count: set.cards.length, via: 'chat' });
  }

  chat.status = 'filed';
  chat.summary = res.summary;
  chat.filedAt = store.now();
  store.save();
  const beliefs = [...new Map(made.map((b) => [b.id, b])).values()];
  store.log('chat_filed', { chatId, summary: res.summary, beliefs: beliefs.map((b) => b.id), practice: set?.id || null, followUps: proposals.map((f) => ({ id: f.id, status: f.status, decidedBy: f.decidedBy || null })) });
  return {
    summary: res.summary,
    beliefs: beliefs.map((b) => ({ ...b, grammar: grammar.byId[b.grammarPoint] || null })),
    practice: set ? { ...set, grammar: grammar.byId[set.grammarPoint] || null } : null,
  };
}

// Her most recent chat about a card that actually said something, so when the
// card comes round again the conversation is there to continue from.
function lastChatFor(cardId) {
  const st = store.load();
  return Object.values(st.chats || {})
    .filter((c) => c.cardId === cardId && c.messages.length && c.status !== 'discarded')
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]?.id || null;
}

function discardChat(chatId) {
  const st = store.load();
  const chat = getChat(st, chatId);
  chat.status = 'discarded';
  store.save();
  store.log('chat_discarded', { chatId, turns: chat.messages.length / 2 });
  return { ok: true };
}

// ---------- what she keeps asking ----------
//
// The same request typed into many chats ("break it down") is a feature she
// wants. Count user turns across all chats, grouped loosely, and offer the
// recurring ones as one-tap chips above the chat input.

const ASK_TRIM = [
  /^(hey|hi|ok|okay|so|and|also)[,!]?\s+/, /^(can|could|will|would) (you|u) (please |pls )?/, /^(please|pls) /,
  /\s+(please|pls)$/, /\s+for me$/, /\s+(this|that|it)( word| one| card| sentence| phrase)?$/,
];
function normalizeAsk(text) {
  let t = String(text).toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim();
  for (let prev = null; prev !== t;) { prev = t; for (const re of ASK_TRIM) t = t.replace(re, '').trim(); }
  return t.replace(/\b(this|that|these|those)\b/g, 'it');
}

function suggestions(limit = 4) {
  const st = store.load();
  const groups = new Map();
  for (const chat of Object.values(st.chats || {})) {
    for (const m of chat.messages || []) {
      if (m.role !== 'user') continue;
      const raw = String(m.content || '').replace(/\s+/g, ' ').trim();
      if (!raw || raw.length > 60) continue;           // long messages are about one card, not a habit
      const key = normalizeAsk(raw);
      if (key.length < 3 || key.split(' ').length > 6) continue;
      const g = groups.get(key) || { key, count: 0, chats: new Set(), forms: new Map() };
      g.count += 1;
      g.chats.add(chat.id);
      const form = raw.replace(/[.!?\s]+$/, '');
      g.forms.set(form, (g.forms.get(form) || 0) + 1);
      groups.set(key, g);
    }
  }
  return [...groups.values()]
    .filter((g) => g.chats.size >= 2)
    .sort((a, b) => b.chats.size - a.chats.size || b.count - a.count)
    .slice(0, limit)
    .map((g) => {
      const form = [...g.forms.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0][0];
      return { text: form.charAt(0).toUpperCase() + form.slice(1), count: g.chats.size };
    });
}

// Everything she needs to see where a belief or a practice set came from:
// the transcript, the card it was about, and what was kept from it. Practice
// written later from a belief this chat produced is listed too, marked so.
function chatView(chatId) {
  const st = store.load();
  const chat = getChat(st, chatId);
  const card = st.cards.find((c) => c.id === chat.cardId);
  const beliefs = st.beliefs
    .filter((b) => (b.evidence || []).some((e) => e.type === 'chat' && e.chatId === chatId))
    .map((b) => ({ id: b.id, kind: b.kind, grammarPoint: b.grammarPoint, statement: b.statement, status: b.status }));
  const beliefIds = new Set(beliefs.map((b) => b.id));
  const practice = st.practice
    .filter((p) => p.chatId === chatId || (p.beliefId && beliefIds.has(p.beliefId)))
    .map((p) => ({ id: p.id, grammarPoint: p.grammarPoint, statement: p.statement, status: p.status, count: p.cards.length, via: p.chatId === chatId ? 'chat' : 'belief' }));
  return {
    id: chat.id, cardId: chat.cardId, cardFront: chat.cardFront, cardBack: card?.back || '', trigger: chat.trigger,
    status: chat.status, createdAt: chat.createdAt, filedAt: chat.filedAt || null, summary: chat.summary || '', priorChatId: chat.priorChatId || null, story: chat.story || null, subject: chat.subject || null,
    messages: chat.messages, produced: { beliefs, practice },
  };
}

module.exports = { startChat, sendMessage, fileChat, discardChat, decideFollowUp, editFollowUp, chatView, suggestions, normalizeAsk, lastChatFor };

});
