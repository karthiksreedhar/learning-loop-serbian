// lib/explain.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/explain.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// Default explanation under a revealed card.
//
// Generated once per card and stored on it, so the second look is instant.
// Covers everything printed on the card: the meaning, each word, what her
// own hint notation is saying, and the grammar point at work. The chat then
// starts from this, so her questions are clarifications, not "explain this".
//
// A card made in the app (by hand, in a chat, from a song, in a practice set,
// a small import) has its explanation written at once, in the background
// (`warm`), so it is usually there before she reaches the card. A reveal that
// arrives while one is being written waits for that one. Cards that were never
// written ahead (a bulk import, a queue that ran out of time) get theirs on
// the first reveal, as before.

const { waitUntil } = require('@vercel/functions');
const llm = require('./llm');
const { MODEL, splitNext } = llm;
const grammar = require('./grammar');
const store = require('./store');
const language = require('./language');
const L = () => language.current();

// One explanation takes well under a minute; a call that hangs must not hold up every reveal that joined it.
const MODEL_TIMEOUT_MS = 120000;

const explainSystem = () => `You write the explanation that sits under a ${L().name} flashcard the moment the learner reveals the answer. They are an adult learner, ${L().learner}.

THE ONE RULE: every ${L().name} word, form, or sentence you write gets its English meaning in the same line.

Cover, in this order, only what applies to this card:
1. **Meaning.** The whole card in plain English, bold, one line. If the back already says it, restate it naturally.
2. **The words.** Each content word glossed, base form if it is inflected: ${L().wordGlossExample}. Skip words the learner obviously knows unless they are doing grammatical work here.
3. **The hint.** If the card carries a note or annotation like ${L().hintNotationExamples}, say in one line what that notation is telling them.
4. **The grammar.** The one rule at work, named in plain words with one sentence on what it does, and one more example that carries its translation. If the card is a bare word, ${L().bareWordAdvice}. If the card says what it was made to check, this section is about exactly that: open it by saying what the card is checking, in plain words with both sides of the choice, then explain it. Never present what is being tested as a hint or leave it for the learner to work out.
5. **Remember it as.** The chunk to store: a phrase, a pair, or a pattern. One line.
6. **Next.** The very last line, alone, starting with "NEXT: ": the one question this learner would most plausibly ask after reading the explanation, in their own plain words. A real follow-up the text above does not already answer: a contrast with a similar form or word, when not to use it, how it changes for the other gender or person, why not the form they would have guessed. Short, one sentence, no preamble. The app shows this line in their question box; it is not part of the explanation.

Form: short bold lead lines or "### " headers, bullets for the word list, ${L().script}. As long as it needs to be, no longer. No praise, no "great card". Do not ask questions. Do not add a second grammar point. Respect what you know about the learner${L().respectNote}.

ACCURACY OVER COVERAGE. This text is stored and shown every time the card comes up, so a wrong claim gets learned. Before writing, check ${L().accuracy}. Only break a word into parts when the parts are genuinely related; never invent an etymology or a "word inside the word" to be helpful, and when a derivation is unsure, skip it and say "learn it as a chunk". If the card's own back or hint looks wrong or misleading, say so plainly in one line instead of explaining around it. If you are not sure of something, leave it out.`;

function cardBlock(card) {
  const tags = card.tags.map((t) => grammar.byId[t]).filter(Boolean).map((g) => `${g.name}: ${g.rule}`).join('\n');
  return `Card:\n  front: ${card.front}\n  back: ${card.back}${card.note ? `\n  hint on the card: ${card.note}` : ''}${card.tests ? `\n  what this card was made to check: ${card.tests}` : ''}\n\nGrammar points this card was tagged with (use the one that matters, ignore the rest):\n${tags || 'none'}`;
}

// What the learner reads on the card. An explanation is written for one wording and stored only against that wording.
const wording = (card) => JSON.stringify([card.front, card.back, card.note || '']);

// The state is only safe to touch inside a request scope (store.enter): a write
// that began in one request can finish long after that request has answered.
async function scoped(fn) {
  const release = await store.enter();
  try { return await fn(); } finally { release(); }
}

function findCard(cardId) {
  const card = store.load().cards.find((c) => c.id === cardId);
  if (!card) throw new Error('Unknown card.');
  return card;
}

async function write(cardId, { force = false, flagged = false, ahead = false } = {}) {
  // The card can be corrected while the model writes; then this explanation is for words she no longer sees, and it is written again.
  for (let attempt = 0; attempt < 3; attempt++) {
    const job = await scoped(() => {
      const st = store.load();
      const card = findCard(cardId);
      // An explanation marked stale was written before the card's wording was corrected (cards.editCard): rewrite it now.
      const stale = card.explanation?.stale || null;
      if (card.explanation && !force && !stale) return { done: { cardId, text: card.explanation.text, next: card.explanation.next || null, cached: true } };
      const ctx = (st.context || []).map((c) => `- ${c.text}`).join('\n');
      const prior = flagged && card.explanation ? `\n\nThe learner flagged the previous explanation as possibly inaccurate. Re-examine every claim in it, fix what was wrong, and drop anything you cannot stand behind. Previous explanation:\n${card.explanation.text}`
        : stale && card.explanation ? `\n\nThe card was corrected after the previous explanation was written (changed: ${stale.fields.join(', ')}). Write the explanation for the card as it reads now; keep what in the previous one still holds and drop anything about the old wording. Previous explanation:\n${card.explanation.text}` : '';
      return { client: llm.client(), user: `${ctx ? `About the learner, in their own words:\n${ctx}\n\n` : ''}${cardBlock(card)}${prior}\n\nWrite the explanation.`, wording: wording(card), stale: !!stale };
    });
    if (job.done) return job.done;

    const response = await job.client.messages.create({
      model: MODEL,
      max_tokens: 2500,
      system: explainSystem(),
      output_config: { effort: flagged ? 'high' : 'medium' },
      messages: [{ role: 'user', content: job.user }],
    }, { timeout: MODEL_TIMEOUT_MS });
    if (response.stop_reason === 'refusal') throw new Error('The model declined.');
    const { text, next } = splitNext(response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

    const result = await scoped(async () => {
      const card = findCard(cardId);
      if (wording(card) !== job.wording) return null;
      // Someone else (another instance, a hand edit) stored a good one while this was being written: keep theirs.
      if (!force && card.explanation && !card.explanation.stale) return { cardId, text: card.explanation.text, next: card.explanation.next || null, cached: true };
      card.explanation = { text, at: store.now(), model: MODEL };
      if (next) card.explanation.next = next;
      store.save();
      store.log('explain_generated', { cardId, cardFront: card.front, chars: text.length, flagged, stale: job.stale, ahead, next: !!next });
      // Not every caller is a request that flushes on its way out (warm is not).
      await store.flush();
      return { cardId, text, next, cached: false };
    });
    if (result) return result;
  }
  throw new Error('The card kept changing while its explanation was being written.');
}

// Explanations being written right now, by learner and card. A reveal joins
// the write already under way (started when the card was made, or by the page
// fetching ahead) instead of paying for a second one; a forced rewrite always
// starts its own.
const writing = new Map();

function explain(cardId, { force = false, flagged = false, ahead = false } = {}) {
  const key = `${store.learner()}:${cardId}`;
  if (!force && writing.has(key)) return writing.get(key);
  const p = write(cardId, { force, flagged, ahead }).finally(() => { if (writing.get(key) === p) writing.delete(key); });
  writing.set(key, p);
  return p;
}

// ---------- written ahead ----------
//
// warm(ids) queues cards for an explanation and returns at once. A few are
// written at a time, in the order given (a song: the order it is sung), so the
// cards she meets first are ready first. Nothing here can fail the request
// that made the cards: a write that fails is logged and the card gets its
// explanation on the first reveal instead.

const AHEAD = process.env.EXPLAIN_AHEAD !== '0';                    // EXPLAIN_AHEAD=0 turns writing ahead off (local runs with a real key)
const AHEAD_AT_ONCE = Number(process.env.EXPLAIN_AHEAD_AT_ONCE) || 4;
// On Vercel the function lives at most vercel.json's maxDuration (800s) past
// the request that queued the cards; nothing new is started close to that.
const AHEAD_BUDGET_MS = Number(process.env.EXPLAIN_AHEAD_BUDGET_MS) || 660000;
const queue = [];
let running = 0, fails = 0, deadline = 0, idle = null, idleDone = null;

function settle() {
  if (running || queue.length || !idleDone) return;
  idleDone(); idle = idleDone = null;
}

function drain() {
  while (running < AHEAD_AT_ONCE && queue.length) {
    // Out of time, or the model is failing every card (no key, no credit): leave the rest for the first reveal.
    if (Date.now() > deadline || fails >= 3) {
      const why = fails >= 3 ? 'the model kept failing' : 'out of time';
      const counts = new Map();
      for (const q of queue) counts.set(q.learner, (counts.get(q.learner) || 0) + 1);
      queue.length = 0;
      for (const [learner, count] of counts) store.runAs(learner, () => { store.log('explain_ahead_dropped', { count, why }); store.flush().catch(() => {}); });
      break;
    }
    // Queued by one learner's request, possibly drained by another's: run as the learner whose card it is.
    const { cardId, learner } = queue.shift();
    running += 1;
    store.runAs(learner, () => explain(cardId, { ahead: true })
      .then(() => { fails = 0; }, async (e) => {
        // A card deleted before its turn is not a failure worth a line.
        if (e.message === 'Unknown card.') return;
        fails += 1;
        console.error(`explain ahead failed for ${cardId}:`, e.message || e);
        store.log('explain_ahead_failed', { cardId, error: String(e.message || e).slice(0, 300) });
        await store.flush().catch(() => {});
      }))
      .finally(() => { running -= 1; drain(); });
  }
  settle();
}

function warm(cardIds) {
  if (!AHEAD) return 0;
  const learner = store.learner();
  const st = store.load();
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  const ids = [...new Set(cardIds)].filter((id) => {
    const c = byId.get(id);
    return c && (!c.explanation || c.explanation.stale) && !queue.some((q) => q.learner === learner && q.cardId === id) && !writing.has(`${learner}:${id}`);
  });
  if (!ids.length) return 0;
  queue.push(...ids.map((cardId) => ({ cardId, learner })));
  fails = 0;
  deadline = Date.now() + AHEAD_BUDGET_MS;
  if (!idle) idle = new Promise((resolve) => { idleDone = resolve; });
  // A serverless function is frozen once it has answered; this keeps it running until the queue is empty. A no-op anywhere else.
  try { waitUntil(idle); } catch {}
  // After the caller has finished what it was doing with the state (and, in a request, on its way to the flush).
  setImmediate(drain);
  return ids.length;
}

// Resolves when nothing is queued or being written ahead (scripts and tests).
const settled = () => idle || Promise.resolve();

module.exports = { explain, warm, settled };

});
