// lib/story.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/story.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// A story written from her own cards.
//
// The cards she has reviewed so far are the vocabulary; the model writes a
// very short Serbian story (a handful of sentences, under a minute aloud) in
// which a few of them turn up where they belong, in whatever inflected form the
// sentence needs, and marks each use so the page can underline the word, show
// the card on hover, and open a chat about it. The cards offered are a pool, not
// a checklist: a word pushed into a sentence that makes no sense teaches nothing. The story is kept one sentence per line, each with
// its English, so a line can be read aloud, asked about, or put on a card.
// Stories are kept, so she can come back to one, and later stories are asked
// to go somewhere new.
//
// Nothing in a story joins her cards unless she says so: a word that is on no
// card, or a whole sentence, becomes a card only when she switches it on, and
// switching it off takes the card out again (addCard / removeCard).

const llm = require('./llm');
const { MODEL } = llm;
const store = require('./store');
const cards = require('./cards');
const tts = require('./tts');
const grammar = require('./grammar');
const language = require('./language');
const L = () => language.current();

const MAX_CARDS = 20;        // cards offered to the model for one story: a pool to choose from, more than a story holds
const MIN_USED = 3, MAX_USED = 6;     // how many of them a story is asked to use
const MIN_LINES = 5, MAX_LINES = 8;   // sentences in a story
const RECENT_DAYS = 14;      // reviews this recent count as "fresh" and are preferred
const KEEP_STORIES = 60;     // saved stories kept in state; the oldest go when there are more

// A story she has not saved is a draft. Stories from before saving existed have no flag and count as saved.
const isSaved = (s) => s.saved !== false;

const DAY = 24 * 60 * 60 * 1000;

// What a story can be written from: the cards she has reviewed, without the
// lines of her songs. A lyric is learned in its song (the Songs tab); dropped
// into a story it reads as a quotation out of nowhere.
const fromSong = (c) => c.source === 'song';
const eligible = (st) => st.cards.filter((c) => c.reviews > 0 && !fromSong(c));

// Which cards go into a story. Everything she has reviewed is eligible;
// recently missed ones first (the story is a second chance to meet them),
// then recently reviewed, then the rest, with a shuffle inside each band so
// two stories in a row do not start from the same words.
function pickCards(st, { max = MAX_CARDS, now = Date.now() } = {}) {
  const reviewed = eligible(st);
  const band = (c) => {
    const age = c.lastReviewedAt ? now - Date.parse(c.lastReviewedAt) : Infinity;
    if (c.lastResult === 'missed' || (c.lapses > 0 && age < RECENT_DAYS * DAY)) return 0;
    if (age < RECENT_DAYS * DAY) return 1;
    return 2;
  };
  const shuffled = reviewed.map((c) => ({ c, b: band(c), r: Math.random() })).sort((a, b) => a.b - b.b || a.r - b.r);
  // Words and short phrases weave into a few sentences; a card that is itself a
  // sentence would be one of the story's lines, so those only fill up what is left.
  const long = (x) => x.c.front.trim().split(/\s+/).length > 4 || /[.!?。！？।]$/.test(x.c.front.trim());
  return [...shuffled.filter((x) => !long(x)), ...shuffled.filter(long)].slice(0, max).map((x) => x.c);
}

// Who tells the story, as the writer says it and as the voice is chosen (lib/tts.js).
const NARRATOR = { woman: 'female', man: 'male' };

const storySchema = () => ({
  type: 'object',
  additionalProperties: false,
  required: ['plan', 'title', 'title_en', 'narrator', 'lines'],
  properties: {
    plan: { type: 'string', description: `Before writing, in English, for yourself: the situation in one sentence, then the numbers of the ${MIN_USED} to ${MAX_USED} vocabulary items that belong in it without being pushed. The learner never sees this.` },
    title: { type: 'string', description: `Title in ${L().name}, ${L().script}, max 6 words.` },
    title_en: { type: 'string', description: 'The title in English.' },
    narrator: { type: 'string', enum: ['woman', 'man', 'none'], description: 'Who tells the story. "woman" or "man" when an "I" tells it, matching the gender the narrator\'s own forms show; "none" when nobody in the story says "I" outside quoted speech.' },
    lines: {
      type: 'array', minItems: 1,
      description: `The story, ONE SENTENCE per line, in order. ${MIN_LINES} to ${MAX_LINES} lines in all.`,
      items: {
        type: 'object', additionalProperties: false, required: ['sr', 'en'],
        properties: {
          sr: { type: 'string', description: `One sentence in ${L().name}, ${L().script}, with every use of a vocabulary item marked as [form](n) or, when the form differs from the card, [form](n|what form it is). Mark the whole inflected word, e.g. ${L().storyMarkAlt}.` },
          en: { type: 'string', description: 'A natural English translation of that sentence, no markers.' },
        },
      },
    },
  },
});

const storySystem = () => `You write very short stories in ${L().name} for one adult learner, from their own flashcards. They are ${L().learner}, and they read ${L().variety}.

THE JOB: write a story of ${MIN_LINES} to ${MAX_LINES} sentences in which a FEW of the VOCABULARY items below turn up where they belong, each in whatever form the sentence needs (${L().storyForms}). The list is a pool to choose from, not a checklist: it is longer than one story can hold, on purpose. The story is for reading pleasure and for meeting a word again where a speaker would really use it. A word met in a sentence that makes no sense teaches nothing, so it must read like a story, not like a vocabulary list stapled together.

The story comes first, the words second:
- Start from a situation, not from the list. Look over the pool for ${MIN_USED} to ${MAX_USED} items that belong together in one everyday scene, decide what happens, and only then write. Every other item waits for another story.
- ${MIN_USED} to ${MAX_USED} items in the whole story is right, and fewer is better than one that does not fit. A sentence may have no item in it at all.
- The test for every item you use: would this sentence be in the story if the word were not on the list? If the sentence is there only to hold the word, cut the sentence and the word.
- Every sentence makes plain sense on its own and follows from the one before it. The reader never has to wonder what a sentence is saying or why something happened: a reason given is a real reason (never "she cancelled the appointment because of the chemistry book"), and nothing arrives that the story has not set up.
- Say things literally. No similes, metaphors, sayings or wordplay made up to get a word in (never "she drives like a snail"). Use an item in the plain meaning its card gives.
- An item that is a whole sentence or a fixed phrase is used only where someone in the story would say exactly that.

Short, and made to be heard:
- ${MIN_LINES} to ${MAX_LINES} sentences, one per line, never more. It is read in under a minute. A small story told whole beats a long one.
- A voice reads it aloud one sentence at a time, and the learner may ask about one sentence or keep one as a flashcard. So every sentence stands on its own when heard alone: it names who or what it is about clearly enough, and it is something a person could say.
- Nothing a voice stumbles on: no parentheses, no abbreviations, no lists, no digits (write numbers as words), no symbols.
- The voice is a woman's or a man's, chosen to match who tells the story. When an "I" tells it, that is one person from the first sentence to the last, and every form that shows the speaker's gender agrees with it; say which in "narrator". When nobody says "I" outside quoted speech, "narrator" is "none".

How to write it:
- One small, concrete situation with a beginning, a turn, and an end. Everyday life, a little humour or warmth. Present tense or simple past; nothing literary.
- ${L().storyLevel}
- Use the learner's context (${L().contextHint}) when it is given: the people and settings in the story should feel like their life.
- ACCURACY OVER COVERAGE. ${L().storyAccuracy} This text is read closely and anything wrong gets learned. When you are unsure how an item inflects, use it in a form you are sure of or leave it out.

Marking vocabulary (this is what makes the page work):
- Wrap each use of a vocabulary item as [form](n): the exact word or words as they appear in the sentence, inflected, and the item number. Example: ${L().storyMarkFirst}
- When the word is NOT in the form on the card, say what form it is in, after a bar: [form](n|label). The label is short (max 10 words), in plain words the learner knows, and names the form and why: ${L().storyMarkExamples}. No label when the form is the one on the card.
- Mark every use of every item you use, each time it appears. Mark only vocabulary items, nothing else. Do not nest markers. Keep punctuation outside the brackets.
- The English sentence has no markers.

Vary it: when earlier stories are listed, pick a different setting and different items to lead with.`;

function cardList(cards) {
  return cards.map((c, i) => `${i + 1}. ${c.front} = ${c.back}${c.note ? ` (note on the card: ${c.note})` : ''}`).join('\n');
}

// Parse "[form](n)" markers into segments the page can render without
// trusting the model's bracket discipline too much: anything that does not
// parse stays as plain text.
function segments(sr, cards) {
  const out = [];
  // [form](n) or [form](n|what form this is), e.g. [kuću](3|accusative: direction after u)
  const re = /\[([^\[\]]{1,80})\]\((\d{1,3})(?:\|([^()]{1,120}))?\)/g;
  let last = 0, m;
  while ((m = re.exec(sr))) {
    const card = cards[Number(m[2]) - 1];
    if (m.index > last) out.push({ text: sr.slice(last, m.index) });
    if (card) out.push({ text: m[1], cardId: card.id, ...(m[3] ? { form: m[3].trim() } : {}) });
    else out.push({ text: m[1] });
    last = m.index + m[0].length;
  }
  if (last < sr.length) out.push({ text: sr.slice(last) });
  return out;
}

async function writeStory() {
  const st = store.load();
  const cards = pickCards(st);
  if (cards.length < 5) throw new Error(`Review a few more cards first. A story needs at least 5 reviewed cards; you have ${cards.length}.`);

  const ctx = (st.context || []).map((c) => `- ${c.text}`).join('\n');
  const earlier = (st.stories || []).filter(isSaved).slice(0, 6).map((s) => `- "${s.title}" (${s.titleEn}): ${s.paragraphs[0]?.en?.slice(0, 120) || ''}`).join('\n');
  const user = [
    ctx ? `About the learner, in their own words:\n${ctx}` : '',
    earlier ? `Earlier stories, so this one goes somewhere new:\n${earlier}` : '',
    `VOCABULARY (a pool of the learner's cards to choose from, front = back):\n${cardList(cards)}`,
    `Write the story: ${MIN_LINES} to ${MAX_LINES} sentences, each on its own line, using only the ${MIN_USED} to ${MAX_USED} items that belong in it.`,
  ].filter(Boolean).join('\n\n');

  const res = await llm.structured({ system: storySystem(), user, schema: storySchema(), maxTokens: 3000, effort: 'medium' });

  // One sentence per line. A model that runs long is cut at a sentence, not trusted.
  const paragraphs = (res.lines || res.paragraphs || [])
    .map((p) => ({ sr: String(p.sr || '').trim(), en: String(p.en || '').trim() }))
    .filter((p) => p.sr)
    .slice(0, MAX_LINES + 2)
    .map((p) => ({ ...p, segments: segments(p.sr, cards) }));
  if (paragraphs.length < 2) throw new Error('The story came back empty. Try again.');
  const used = [...new Set(paragraphs.flatMap((p) => p.segments.filter((s) => s.cardId).map((s) => s.cardId)))];

  const story = {
    id: store.newId(),
    title: String(res.title || '').trim().slice(0, 80) || 'Priča',
    titleEn: String(res.title_en || '').trim().slice(0, 80),
    paragraphs,
    unit: 'sentence',   // one sentence per line; stories from before this have a paragraph per line
    narrator: NARRATOR[res.narrator] || null,   // whose voice reads it: 'female' | 'male', or null when nobody in it says "I"
    cardIds: used,
    added: [],          // what she put on her cards from this story: { cardId, kind, line, text, at }
    offered: cards.length,
    createdAt: store.now(),
    model: MODEL,
    saved: false,
  };
  // One draft at a time: writing a new story replaces an unsaved one. Saved stories stay.
  st.stories = [story, ...(st.stories || []).filter(isSaved)];
  trim(st);
  store.save();
  // The writer's own plan is kept with the event: when a story reads as forced, this says what it was aiming at.
  store.log('story_generated', { storyId: story.id, title: story.title, offered: cards.length, used: used.length, paragraphs: paragraphs.length, chars: paragraphs.reduce((n, p) => n + p.sr.length, 0), narrator: story.narrator, plan: String(res.plan || '').slice(0, 400) });
  return view(st, story);
}

// What the page needs: the story with each marked word's card alongside, so
// hovering shows the card without another request.
function view(st, story) {
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  const cards = {};
  for (const id of story.cardIds) {
    const c = byId.get(id);
    if (c) cards[id] = { id: c.id, front: c.front, back: c.back, note: c.note || '', tags: c.tags || [], reviews: c.reviews, lapses: c.lapses };
  }
  // What she added from this story and still has: a card deleted elsewhere is no longer "on".
  const added = (story.added || []).filter((a) => byId.has(a.cardId));
  return { ...story, narrator: narratorOf(story), added, saved: isSaved(story), cards };
}

// The oldest saved stories go once there are more than KEEP_STORIES; the draft never counts.
function trim(st) {
  const saved = st.stories.filter(isSaved);
  if (saved.length <= KEEP_STORIES) return;
  const drop = new Set(saved.slice(KEEP_STORIES).map((s) => s.id));
  st.stories = st.stories.filter((s) => !drop.has(s.id));
}

const summary = (s) => ({ id: s.id, title: s.title, titleEn: s.titleEn, createdAt: s.createdAt, savedAt: s.savedAt || null, saved: isSaved(s), used: s.cardIds.length, paragraphs: s.paragraphs.length, first: s.paragraphs[0]?.en || '' });

function listStories() {
  const st = store.load();
  return (st.stories || []).map(summary);
}

// She wants to keep this one: it goes into her story menu.
function saveStory(id) {
  const st = store.load();
  const story = (st.stories || []).find((s) => s.id === id);
  if (!story) throw new Error('Unknown story.');
  if (!isSaved(story)) {
    story.saved = true;
    story.savedAt = store.now();
    trim(st);
    store.save();
    store.log('story_saved', { storyId: id, title: story.title });
  }
  return view(st, story);
}

// Out of the menu, for good. A draft can be dropped the same way.
function removeStory(id) {
  const st = store.load();
  const story = (st.stories || []).find((s) => s.id === id);
  if (!story) throw new Error('Unknown story.');
  st.stories = st.stories.filter((s) => s.id !== id);
  store.save();
  store.log('story_removed', { storyId: id, title: story.title, wasSaved: isSaved(story) });
  return { ok: true };
}

function getStory(id) {
  const st = store.load();
  const story = (st.stories || []).find((s) => s.id === id);
  if (!story) throw new Error('Unknown story.');
  return view(st, story);
}

// How many cards a story could draw on right now; the page says so before she asks for one.
function available() {
  const st = store.load();
  return eligible(st).length;
}

// ---------- read aloud ----------

// A line as it is read: the sentence without its markers.
const plain = (p) => (p.segments ? p.segments.map((s) => s.text).join('') : String(p.sr || '')).replace(/\s+/g, ' ').trim();

function findStory(st, id) {
  const story = (st.stories || []).find((s) => s.id === id);
  if (!story) throw new Error('Unknown story.');
  return story;
}

// Whose voice reads a story: a woman's or a man's when an "I" tells it, so the
// voice agrees with the narrator's own forms ("išao sam" is not said by a
// woman). The writer says who narrates; a story from before it was asked is
// read off its own grammar where the language can tell (detector.narrator,
// Serbian so far). null: nobody says "I", and the usual voice reads it.
function narratorOf(story) {
  if (story.narrator !== undefined) return story.narrator;
  const guess = L().detector.narrator;
  return guess ? guess(story.paragraphs.map(plain).join(' ')) : null;
}

// The mp3 of one line (or the title), in the same cache as the cards (lib/tts.js) and the narrator's voice.
async function lineSpeech(id, which) {
  const story = findStory(store.load(), id);
  const text = which === 'title' ? story.title : plain(story.paragraphs[Number(which)] || {});
  if (!text) throw new Error('No such line.');
  const gender = narratorOf(story);
  const { mp3, cached, voice } = await tts.speech(L().speakable(text), { gender });
  if (!cached) store.log('audio_generated', { storyId: id, line: which, chars: text.length, voice });
  return mp3;
}

// ---------- onto her cards, if she wants ----------
//
// A sentence becomes a card as it stands: the line and its English. A word is
// not a card yet (the story has it inflected, a card wants the dictionary form
// and a meaning), so the model writes that one card from the word and its
// sentence. A few words she highlighted (a phrase) go on the front as they
// stand, and the model writes what they mean together. Either way the story
// remembers what she added, so the switch shows on when she comes back, and
// switching it off removes the card.

const wordCardSchema = (phrase = false) => ({
  type: 'object',
  additionalProperties: false,
  required: ['front', 'back', 'note', 'tags'],
  properties: {
    front: { type: 'string', description: phrase
      ? `The words exactly as they stand in the sentence, ${L().name}, ${L().script}, without the punctuation around them.`
      : `The word in the form a dictionary lists it, ${L().name}, ${L().script}. When the word only makes sense as part of a fixed expression in this sentence, the expression.` },
    back: { type: 'string', description: phrase ? 'What these words mean together in this sentence, in English. A few words.' : 'Its English meaning as used in this sentence. A few words.' },
    note: { type: 'string', description: phrase
      ? 'Max 12 words. The one form or construction in these words worth noticing, in plain words. Otherwise empty.'
      : 'Max 12 words. When the story has the word in another form than the front: that form and what it is, in plain words. Otherwise empty.' },
    tags: { type: 'array', items: { type: 'string', enum: grammar.ids }, description: '1 to 3 grammar points the card exercises, most central first; "vocabulary" for a word\'s meaning.' },
  },
});

const wordCardSystem = (phrase = false) => (phrase
  ? `You write one flashcard for an adult learner of ${L().name} from a few words they highlighted in a story they are reading. They are ${L().learner}.

The front is those words as they stand in the sentence; the back is what they mean together here, in English. ${L().storyAccuracy} This card is studied closely and anything wrong gets learned.`
  : `You write one flashcard for an adult learner of ${L().name} from a word they picked in a story they are reading. They are ${L().learner}.

The front is the word as a dictionary lists it, not as it is inflected in the sentence; the back is what it means here, in English. ${L().storyAccuracy} This card is studied closely and anything wrong gets learned.`);

const hasCjk = (s) => /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(s);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Where a word stands in running text: as a whole word, except in a script that writes no spaces.
const wordRe = (word) => new RegExp(hasCjk(word) ? escRe(word) : `(?<![\\p{L}\\p{N}])${escRe(word)}(?![\\p{L}\\p{N}])`, 'giu');

// Every unmarked use of the word in the story now points at the card, so it is
// underlined, shows the card on hover and opens the chat about it, like the
// words the story was written from.
function markWord(story, word, cardId) {
  for (const p of story.paragraphs) {
    const out = [];
    for (const seg of p.segments || [{ text: p.sr }]) {
      if (seg.cardId) { out.push(seg); continue; }
      const re = wordRe(word);
      let last = 0, m;
      while ((m = re.exec(seg.text))) {
        if (m.index > last) out.push({ text: seg.text.slice(last, m.index) });
        out.push({ text: m[0], cardId });
        last = m.index + m[0].length;
        if (!m[0].length) re.lastIndex += 1;
      }
      if (last < seg.text.length) out.push({ text: seg.text.slice(last) });
    }
    p.segments = out;
  }
}

function unmark(story, cardId) {
  for (const p of story.paragraphs) {
    if (!p.segments) continue;
    const out = [];
    for (const seg of p.segments) {
      const s = seg.cardId === cardId ? { text: seg.text } : seg;
      const prev = out[out.length - 1];
      if (!s.cardId && prev && !prev.cardId) prev.text += s.text; else out.push({ ...s });
    }
    p.segments = out;
  }
}

// word: one word of the line, or (phrase: true) a few words of it she highlighted.
async function addCard(id, { line, word, phrase = false } = {}) {
  let st = store.load();
  let story = findStory(st, id);
  const i = Number(line);
  const p = story.paragraphs[i];
  if (!p) throw new Error('No such line.');
  const sentence = plain(p);
  // A highlighted piece arrives snapped to whole words by the page, and is kept exactly so: the switch finds it again by its text.
  const w = String(word || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const kind = w ? 'word' : 'sentence';
  phrase = !!phrase && kind === 'word';
  const on = (story.added || []).find((a) => (kind === 'word' ? a.kind === 'word' && a.text.toLowerCase() === w.toLowerCase() : a.kind === 'sentence' && a.line === i) && st.cards.some((c) => c.id === a.cardId));
  if (on) return { story: view(st, story), card: st.cards.find((c) => c.id === on.cardId), already: true };

  let input;
  if (kind === 'sentence') {
    if (!p.en) throw new Error('This line has no English to put on the back.');
    if (sentence.length > 200) throw new Error('This is too long for one card. Ask the tutor to make a card from the part you want.');
    input = { front: sentence, back: p.en, note: '' };
  } else {
    if (!wordRe(w).test(sentence)) throw new Error(phrase ? 'Those words are not in this line.' : 'That word is not in this line.');
    const res = await llm.structured({
      system: wordCardSystem(phrase),
      user: `The sentence in the story:\n  ${sentence}\n  (${p.en})\n\n${phrase ? 'The words they highlighted, as they stand in the sentence' : 'The word they picked, as it stands in the sentence'}: ${w}\n\nWrite the card.`,
      schema: wordCardSchema(phrase), maxTokens: 1000, effort: 'low',
    });
    // What she highlighted is the front, word for word; the tutor only says what it means.
    input = { front: phrase ? w : res.front, back: res.back, note: res.note, tags: res.tags };
    // The model call took a while; work from the state as it is now.
    st = store.load();
    story = findStory(st, id);
  }

  // A card she already has for it: the word in the story points at that card, and nothing is added.
  const front = String(input.front || '').replace(/\s+/g, ' ').trim();
  const existing = front && st.cards.find((c) => c.front.toLowerCase() === front.toLowerCase());
  if (existing) {
    if (kind === 'word') markWord(story, w, existing.id);
    story.cardIds = [...new Set([...story.cardIds, existing.id])];
    store.save();
    return { story: view(st, story), card: existing, existing: true };
  }

  const { card } = cards.createCard(input, { via: 'story', storyId: id, reason: `${phrase ? `The words "${w}"` : kind === 'word' ? `The word "${w}"` : 'A sentence'} from the story "${story.title}"` });
  if (kind === 'word') markWord(story, w, card.id);   // the card's own note says what form the story has it in
  story.cardIds = [...new Set([...story.cardIds, card.id])];
  // A phrase is kept as a 'word' entry (a piece of the line marked in the story), flagged so it can be told apart.
  story.added = [...(story.added || []), { cardId: card.id, kind, ...(phrase ? { phrase: true } : {}), line: i, text: kind === 'word' ? w : sentence, at: store.now() }];
  store.save();
  store.log('story_card_added', { storyId: id, cardId: card.id, kind: phrase ? 'phrase' : kind, line: i, text: kind === 'word' ? w : sentence, front: card.front, back: card.back });
  return { story: view(st, story), card };
}

// The switch turned off: the card she added from this story leaves the deck.
// One she has since reviewed is hers by use and stays; the Cards tab can remove it.
function removeCard(id, cardId) {
  const st = store.load();
  const story = findStory(st, id);
  const entry = (story.added || []).find((a) => a.cardId === cardId);
  if (!entry) throw new Error('That card was not added from this story.');
  const card = st.cards.find((c) => c.id === cardId);
  if (card?.reviews) throw new Error('You have reviewed this card since, so it stays. You can remove it on the Cards tab.');
  if (card) cards.deleteCard(cardId, { via: 'story' });
  if (entry.kind === 'word') unmark(story, cardId);
  story.cardIds = story.cardIds.filter((x) => x !== cardId);
  story.added = story.added.filter((a) => a.cardId !== cardId);
  store.save();
  store.log('story_card_removed', { storyId: id, cardId, kind: entry.kind, text: entry.text });
  return { story: view(st, story), removed: cardId };
}

module.exports = { writeStory, listStories, getStory, saveStory, removeStory, available, pickCards, segments, lineSpeech, narratorOf, addCard, removeCard, plain, MIN_LINES, MAX_LINES, MAX_CARDS };

});
