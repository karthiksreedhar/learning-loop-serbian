// lib/plugins.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/plugins.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const fs = require('fs');
const path = require('path');
const { structured } = require('./llm');
const grammar = require('./grammar');
const language = require('./language');
const L = () => language.current();
const store = require('./store');
const cards = require('./cards');
const loop = require('./loop');

const CONTRACT = 1;
const MAX_PLUGINS = 12;
const MAX_HTML = 60000;
// A build is one long model call inside one request, and the host stops a
// request at vercel.json's maxDuration (800s) without a word. The call is
// given less than that, so a slow build fails here, where the exercise can be
// put back the way it was, instead of being cut off and left on "building".
const BUILD_BUDGET_MS = Number(process.env.BUILD_BUDGET_MS) || 720000;
// Still "building" this long after it started: the request died (host limit,
// crash, redeploy) before it could say so. Longer than the host allows a request to live.
const BUILD_STALE_MS = Number(process.env.BUILD_STALE_MS) || 840000;
const LIBRARY_FILE = path.join(__dirname, '..', 'data', 'library.json');

// ---------- the data contract ----------
//
// What every plugin receives. The same shape for every learner, so a plugin
// built by one learner runs on another's data unchanged.

function snapshot(st, plugin) {
  const own = st.cards.filter((c) => !c.heldOut);
  return {
    contract: CONTRACT,
    learner: { language: L().name, context: (st.context || []).map((c) => c.text) },
    concepts: grammar.GRAMMAR_POINTS.map((g) => ({ id: g.id, name: g.name, plain: g.plain || g.rule, rule: g.rule, example: g.example || '' })),
    cards: own.map((c) => ({
      id: c.id, front: c.front, back: c.back, note: c.note || '', tags: c.tags || [],
      reviews: c.reviews || 0, lapses: c.lapses || 0, lastResult: c.lastResult || null, lastReviewedAt: c.lastReviewedAt || null, due: c.dueAt || null,
      source: c.source === 'practice' ? 'practice' : 'deck',
    })),
    beliefs: st.beliefs.filter((b) => b.status === 'active').map((b) => ({ id: b.id, concept: b.grammarPoint, statement: b.statement, status: b.status, confidence: b.confidence })),
    recent: st.reviews.slice(-200).map((r) => ({ ts: r.at, cardId: r.cardId, result: r.result, via: r.via || 'review' })),
    plugin: { id: plugin.id, version: plugin.current, title: plugin.title, spec: currentVersion(plugin)?.spec || plugin.spec },
  };
}

const contractDoc = () => `DATA — the exact shape of the JSON snapshot the plugin receives (fields can be empty; handle that with a short friendly message, never a crash):
{
  contract: 1,
  learner:  { language: "${L().name}", context: string[] },            // standing facts the learner wrote about themselves
  concepts: [{ id, name, plain, rule, example }],                    // the finite list of grammar points; id is what you report
  cards:    [{ id, front, back, note, tags: [conceptId], reviews, lapses, lastResult: "got"|"missed"|null, lastReviewedAt, due, source: "deck"|"practice" }],
  beliefs:  [{ id, concept, statement, status, confidence }],        // what the tutor currently believes the learner gets wrong
  recent:   [{ ts, cardId, result, via }],                           // the last 200 reviews, oldest first
  plugin:   { id, version, title, spec }
}
Cards are the learner's own ${L().name} flashcards: front is ${L().name} (${L().script}), back is English. tags are concept ids. "missed recently" means lastResult === "missed" or lapses > 0, newest lastReviewedAt first.

EVENTS — the only way out of the frame. Call LL.send(event) with exactly one of these shapes:
  { type: "answer", concept: conceptId, cardId: cardId|null, item: string, correct: boolean }   // one graded item; cardId when the item came from a card
  { type: "skip",   concept: conceptId, cardId: cardId|null, item: string }
  { type: "done",   concept: conceptId, got: number, total: number }                           // the end of one round
  { type: "note",   text: string }                                                             // the learner's words, e.g. "this rule is wrong"
Send "answer" for every graded item as it happens, and "done" once per round. Use a real concept id from DATA.concepts; "other" if none fits.`;

// ---------- prompts ----------

const specSchema = () => ({
  type: 'object',
  additionalProperties: false,
  required: ['feasible', 'title', 'spec', 'concepts', 'reply'],
  properties: {
    feasible: { type: 'boolean', description: 'false only when the request cannot be built from the learner\'s cards and the concept list at all (needs the internet, audio recording, another person, or data the snapshot does not have).' },
    title: { type: 'string', description: 'A name for the exercise, max 4 words, e.g. "Conjugation drill" or "Case endings quiz". Empty if not feasible.' },
    spec: { type: 'string', description: 'A plan of 4 to 6 bullet points, one per line, each line starting with "- ", in plain second person ("you"), each 8 to 25 words. In order: what the exercise shows; which of your cards or data it uses and how it picks them; how you answer (type, tap, drag); what happens on a miss; what it records (which concept each answer counts toward); optionally one more detail (round length, timing, scoring). No code, no headings, no nested lists. Empty if not feasible.' },
    concepts: { type: 'array', items: { type: 'string', enum: grammar.ids }, description: 'The concept ids the exercise reports answers under. 1 to 3. Empty if not feasible.' },
    reply: { type: 'string', description: 'One short sentence to the learner. If feasible: what you will build, inviting a correction. If not: why not, and what you could build instead.' },
  },
});

const specSystem = () => `You design ONE exercise for an adult learner of ${L().name} who reviews their own flashcards in a small web app. The learner has just described, in their own words, an exercise or view they wish they had. Turn it into a short bulleted plan they can read and correct before anything is built: one line per bullet, each starting with "- ".

The exercise will be built as a self-contained web page that receives a snapshot of the learner's own data and nothing else. It has no internet, no audio recording, no other people. It can show, quiz, drill, sort, match, type-in, tap, drag, time, score, and explain. It can read the learner's cards (${L().name} front, English back, note, concept tags, miss history), the tutor's beliefs about them, their recent reviews, and the concept list with its rules.

Write the spec so the learner can say "no, that's not it": name what it shows, where the items come from and how they are chosen, how the learner answers, what happens on a miss, and what each answer counts toward. Prefer the simplest version that does what was asked. ${L().name} in ${L().script}. If the learner named a concept that is on the list, use it; if they named something the list lacks, pick the closest id and say so in the spec.

Concept ids, use only these:
${grammar.promptList()}`;

const BUILD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['html'],
  properties: {
    html: { type: 'string', description: 'The complete exercise body: one fragment containing one <style> block, markup, and one <script> block. Self-contained. Under 24KB.' },
  },
};

const buildSystem = () => `You build ONE exercise for a ${L().name} flashcard app, from a spec the learner approved. Implement the spec exactly; do not add features it does not mention.

EXECUTION ENVIRONMENT — hard constraints:
- Your html runs inside a sandboxed iframe with CSP default-src 'none'. There is NO network: no fetch/XHR/WebSockets, no external scripts, stylesheets, fonts, images, or audio. Everything must be inline, vanilla HTML/CSS/JS, in the single fragment you return: one <style>, markup, one <script>. No libraries, no modules, no top-level await.
- The data is already on the page. At the top of your script:
    const DATA = JSON.parse(document.getElementById('ll-data').textContent);
  The element exists before your script runs. A global LL exists too: LL.send(event) is the only way to report anything. Never ask the learner for their data; never write to localStorage.
- Text input is allowed (that is how typed answers work). ${L().typedMatch}
- Keep the fragment under 24KB. Compute honestly from DATA; never invent cards or forms. If DATA cannot support the spec (e.g. no cards with the needed tag), render the shell with a one-line "nothing to drill yet" note and send nothing.
- Keyboard works everywhere: Enter submits, buttons are real <button>s. Touch targets at least 40px.

${contractDoc()}

STYLE — match the host app, which is light, rounded and friendly:
- Font is inherited (system-ui). Ink #273041, muted #6c7686, rules #dde5ef, soft background #f3f6fb. Accent blue #2f8ded with #e3effc tint, green #4fb34a for right, red #e5565b for wrong, orange #f2a33c for hints.
- Rounded corners 12 to 16px, generous padding, one thing at a time on screen. Big readable ${L().name} (22 to 28px), English smaller and muted. A thin progress line or "3 of 10" counter.
- The frame auto-sizes to your content; do not set html/body height. Aim for 260 to 520px tall.
- No titles inside the fragment (the host shows the exercise name). No lorem ipsum, no filler.

FLOW:
- One round is a fixed number of items (the spec says how many; default 10). For every graded item call LL.send({type:'answer', ...}) immediately with the concept id, the cardId when the item came from a card, the item text, and correct. At the end of the round call LL.send({type:'done', ...}) and show the score with a "Go again" button that starts a new round with fresh items.
- On a miss, show the right answer and the rule from DATA.concepts for that concept in one or two lines, then let them continue.
- A small "Something's wrong" link may send {type:'note', text} with what the learner typed.`;

// ---------- records ----------

const currentVersion = (p) => (p.versions || [])[p.current] || null;

function publicPlugin(p) {
  const v = currentVersion(p);
  return {
    id: p.id, title: p.title, request: p.request, spec: v?.spec || p.spec, concepts: p.concepts || [], status: p.status,
    version: p.current, versions: (p.versions || []).length, built: !!v?.html, source: p.source, adoptedFrom: p.adoptedFrom || null, publishedId: p.publishedId || null,
    chatId: p.chatId || null, reply: p.reply || '', uses: p.uses || 0, lastUsedAt: p.lastUsedAt || null, createdAt: p.createdAt, updatedAt: p.updatedAt,
    buildStartedAt: p.status === 'building' ? p.buildStartedAt || p.updatedAt : null, buildError: p.buildError || '',
  };
}

function getPlugin(st, id) {
  const p = (st.plugins || []).find((x) => x.id === id);
  if (!p) throw new Error('Unknown exercise.');
  return p;
}

function list() {
  const st = store.load();
  reapBuilds(st);
  return (st.plugins || []).filter((p) => p.status !== 'discarded').sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).map(publicPlugin);
}

function touch(p) { p.updatedAt = store.now(); }

// ---------- request → spec ----------

async function requestPlugin({ text, chatId = null, cardId = null }) {
  const st = store.load();
  const clean = String(text || '').trim().slice(0, 1200);
  if (clean.length < 8) throw new Error('Describe the exercise in a sentence or two.');
  st.plugins = st.plugins || [];
  if (st.plugins.filter((p) => p.status !== 'discarded').length >= MAX_PLUGINS) throw new Error(`${MAX_PLUGINS} exercises is the cap. Remove one first.`);
  const id = store.newId();
  store.log('plugin_requested', { pluginId: id, text: clean, chatId, cardId });
  const res = await specFor(st, clean, null, null);
  const plugin = {
    id, title: res.title || 'Exercise', request: clean, spec: res.spec, concepts: res.concepts, reply: res.reply,
    status: res.feasible ? 'spec' : 'declined', source: 'own', chatId, cardId,
    versions: [], current: -1, uses: 0, createdAt: store.now(), updatedAt: store.now(),
  };
  st.plugins.push(plugin);
  store.save();
  store.log('plugin_spec', { pluginId: id, feasible: res.feasible, title: plugin.title, concepts: res.concepts, spec: res.spec, reply: res.reply });
  return publicPlugin(plugin);
}

async function specFor(st, request, previousSpec, feedback) {
  const beliefs = st.beliefs.filter((b) => b.status === 'active').slice(0, 12).map((b) => `- [${b.grammarPoint}] ${b.statement}`).join('\n');
  const tagCounts = {};
  for (const c of st.cards) for (const t of c.tags || []) tagCounts[t] = (tagCounts[t] || 0) + 1;
  const counts = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t}: ${n}`).join(', ');
  const user = [
    `The learner's request, in their words:\n"${request}"`,
    previousSpec ? `The spec they were shown:\n${previousSpec}\n\nTheir correction:\n"${feedback}"\n\nRewrite the whole spec, still as bullet points, with the correction applied; keep everything they did not object to.` : '',
    `Their deck: ${st.cards.length} cards. Cards per concept: ${counts || 'none tagged'}.`,
    beliefs ? `What the tutor believes they get wrong:\n${beliefs}` : '',
  ].filter(Boolean).join('\n\n');
  const res = await structured({ system: specSystem(), user, schema: specSchema(), maxTokens: 2000 });
  return {
    feasible: !!res.feasible,
    title: String(res.title || '').trim().slice(0, 40),
    spec: String(res.spec || '').trim().slice(0, 1200),
    concepts: (res.concepts || []).filter((c) => grammar.byId[c]).slice(0, 3),
    reply: String(res.reply || '').trim().slice(0, 300),
  };
}

// The learner corrects the paragraph before anything is built, or after.
async function reviseSpec(id, feedback) {
  const st = store.load();
  const p = getPlugin(st, id);
  const clean = String(feedback || '').trim().slice(0, 800);
  if (clean.length < 2) throw new Error('Say what to change.');
  const res = await specFor(st, p.request, currentVersion(p)?.spec || p.spec, clean);
  if (!res.feasible) throw new Error(res.reply || 'That change cannot be built here.');
  p.spec = res.spec; p.title = res.title || p.title; p.concepts = res.concepts.length ? res.concepts : p.concepts; p.reply = res.reply;
  // A kept exercise keeps its old build until the new spec is built; a draft just moves on.
  if (p.status === 'declined') p.status = 'spec';
  touch(p);
  store.save();
  store.log('plugin_revised', { pluginId: id, feedback: clean, spec: res.spec, title: p.title, stage: 'spec' });
  return publicPlugin(p);
}

// ---------- build ----------

// Where an exercise goes when its build does not finish: back to what it was.
function unbuild(p, error) {
  p.status = p.buildFrom && p.buildFrom !== 'building' ? p.buildFrom : currentVersion(p)?.html ? 'preview' : 'spec';
  p.buildError = error;
  delete p.buildFrom; delete p.buildStartedAt;
  touch(p);
}

// A build whose request died never reached its own catch. Anyone listing the
// exercises after BUILD_STALE_MS puts it back, so "Build it" returns.
function reapBuilds(st) {
  for (const p of st.plugins || []) {
    if (p.status !== 'building' || Date.now() - Date.parse(p.buildStartedAt || p.updatedAt) < BUILD_STALE_MS) continue;
    unbuild(p, 'The last build was cut off before it finished. Build it again.');
    store.save();
    store.log('plugin_build_failed', { pluginId: p.id, title: p.title, error: 'cut off: still building after the host limit', reaped: true });
  }
}

async function build(id) {
  const st = store.load();
  reapBuilds(st);
  const p = getPlugin(st, id);
  if (!p.spec) throw new Error('Nothing to build yet.');
  if (p.status === 'building') throw new Error('It is already building. It will appear here when it is done.');
  const had = p.status, started = Date.now();
  p.status = 'building'; p.buildFrom = had; p.buildStartedAt = store.now(); delete p.buildError; touch(p); store.save();
  store.log('plugin_build_started', { pluginId: id, title: p.title });
  // Written now, not when the request ends: another device shows it building, and a build that dies can be told from one that never began.
  await store.flush();
  const signal = AbortSignal.timeout(BUILD_BUDGET_MS);
  try {
    const user = [`Exercise name: ${p.title}`, `Concept ids it reports under: ${p.concepts.join(', ') || 'other'}`, `The approved spec:\n${p.spec}`,
      `Sample of the learner's cards for these concepts (the real DATA will have all of them):\n${st.cards.filter((c) => (c.tags || []).some((t) => p.concepts.includes(t))).slice(0, 12).map((c) => `${c.front} = ${c.back}${c.note ? ` (${c.note})` : ''} [${c.tags.join(', ')}]`).join('\n') || '(none tagged yet; the exercise must still render)'}`,
    ].join('\n\n');
    const res = await structured({ system: buildSystem(), user, schema: BUILD_SCHEMA, maxTokens: 24000, effort: 'high', signal });
    const html = String(res.html || '');
    if (!html.includes('<script') || html.length < 200) throw new Error('The build came back empty. Try again.');
    if (html.length > MAX_HTML) throw new Error('The build was too large. Simplify the spec.');
    p.versions = p.versions || [];
    p.versions.push({ v: p.versions.length, spec: p.spec, html, builtAt: store.now() });
    p.current = p.versions.length - 1;
    p.status = had === 'kept' ? 'kept' : 'preview';
    delete p.buildFrom; delete p.buildStartedAt;
    touch(p); store.save();
    store.log('plugin_built', { pluginId: id, version: p.current, chars: html.length, title: p.title, concepts: p.concepts, ms: Date.now() - started });
    return publicPlugin(p);
  } catch (e) {
    const err = signal.aborted ? new Error(`The build took more than ${Math.round(BUILD_BUDGET_MS / 60000)} minutes and was stopped. Build it again, or simplify the plan.`) : e;
    unbuild(p, err.message); store.save();
    store.log('plugin_build_failed', { pluginId: id, title: p.title, error: err.message, ms: Date.now() - started });
    // A request that ends in an error is not flushed (server.js wrap), and "building" is already written: write the way back too.
    await store.flush().catch(() => {});
    throw err;
  }
}

// "Change: …" on a built exercise: new spec, new build, old version kept.
async function revise(id, feedback) {
  await reviseSpec(id, feedback);
  return build(id);
}

function keep(id) {
  const st = store.load();
  const p = getPlugin(st, id);
  if (!currentVersion(p)?.html) throw new Error('Build it first.');
  p.status = 'kept'; touch(p); store.save();
  store.log('plugin_kept', { pluginId: id, version: p.current, title: p.title });
  return publicPlugin(p);
}

function discard(id) {
  const st = store.load();
  const p = getPlugin(st, id);
  p.status = 'discarded'; touch(p); store.tombstone(id); store.save();
  store.log('plugin_discarded', { pluginId: id, title: p.title, version: p.current });
  return { ok: true };
}

// ---------- run: what the host needs to open the frame ----------

function run(id, { preview = false } = {}) {
  const st = store.load();
  const p = getPlugin(st, id);
  const v = currentVersion(p);
  if (!v?.html) throw new Error('Not built yet.');
  if (!preview) { p.uses = (p.uses || 0) + 1; p.lastUsedAt = store.now(); store.save(); }
  store.log(preview ? 'plugin_previewed' : 'plugin_opened', { pluginId: id, version: p.current, title: p.title });
  return { plugin: publicPlugin(p), html: v.html, data: snapshot(st, p) };
}

// ---------- events out of the frame ----------

const EVENT_TYPES = { answer: ['concept', 'cardId', 'item', 'correct'], skip: ['concept', 'cardId', 'item'], done: ['concept', 'got', 'total'], note: ['text'] };

function event(id, ev) {
  const st = store.load();
  const p = getPlugin(st, id);
  const type = String(ev?.type || '');
  const fields = EVENT_TYPES[type];
  if (!fields) throw new Error('Unknown plugin event.');
  const concept = grammar.byId[ev.concept] ? ev.concept : 'other';
  const cardId = typeof ev.cardId === 'string' && st.cards.some((c) => c.id === ev.cardId) ? ev.cardId : null;
  const base = { pluginId: id, version: p.current, title: p.title };
  if (type === 'answer') {
    const correct = !!ev.correct;
    const item = String(ev.item || '').slice(0, 200);
    store.log('plugin_answer', { ...base, concept, cardId, item, correct });
    // An answer about one of her cards is a review of that card, minus the
    // scheduling: the exercise does not move when the card next comes due.
    let inferred = [], resolved = [];
    if (cardId) {
      cards.review(cardId, correct ? 'got' : 'missed', { via: 'plugin', pluginId: id });
      inferred = loop.inferFromLapses();
      resolved = loop.resolveFromPractice();
    }
    return { ok: true, inferred, resolved };
  }
  if (type === 'skip') { store.log('plugin_skip', { ...base, concept, cardId, item: String(ev.item || '').slice(0, 200) }); return { ok: true }; }
  if (type === 'done') {
    const got = Math.max(0, Math.min(999, Number(ev.got) || 0)), total = Math.max(0, Math.min(999, Number(ev.total) || 0));
    store.log('plugin_done', { ...base, concept, got, total });
    return { ok: true };
  }
  const text = String(ev.text || '').trim().slice(0, 500);
  if (!text) throw new Error('Empty note.');
  store.log('plugin_note', { ...base, text });
  return { ok: true };
}

// ---------- the shared library ----------
//
// What is published: the spec, the code, the contract version, the concept
// tags, and a display name. Never the learner's data.

async function readLibrary() {
  if (store.USE_MONGO) {
    const db = await store.getDb();
    return db.collection('plugins_library').find({}).sort({ publishedAt: -1 }).toArray();
  }
  try { return JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8')); } catch { return []; }
}

async function writeLibraryEntry(entry) {
  if (store.USE_MONGO) {
    const db = await store.getDb();
    await db.collection('plugins_library').updateOne({ _id: entry._id }, { $set: entry }, { upsert: true });
    return;
  }
  const all = await readLibrary();
  const i = all.findIndex((e) => e._id === entry._id);
  if (i >= 0) all[i] = entry; else all.unshift(entry);
  fs.mkdirSync(path.dirname(LIBRARY_FILE), { recursive: true });
  fs.writeFileSync(LIBRARY_FILE, JSON.stringify(all, null, 1));
}

const publicEntry = (e) => ({ id: e._id, title: e.title, spec: e.spec, concepts: e.concepts, author: e.author, publishedAt: e.publishedAt, adopters: e.adopters || 0, contract: e.contract, chars: (e.html || '').length });

async function library() {
  const st = store.load();
  const mine = new Set((st.plugins || []).map((p) => p.publishedId).filter(Boolean));
  const adopted = new Set((st.plugins || []).filter((p) => p.status !== 'discarded').map((p) => p.adoptedFrom).filter(Boolean));
  return (await readLibrary()).map((e) => ({ ...publicEntry(e), mine: mine.has(e._id), adopted: adopted.has(e._id) }));
}

async function publish(id, author = 'A learner') {
  const st = store.load();
  const p = getPlugin(st, id);
  const v = currentVersion(p);
  if (p.status !== 'kept' || !v?.html) throw new Error('Keep it before sharing it.');
  const entry = {
    _id: p.publishedId || store.newId(), title: p.title, spec: v.spec, html: v.html, concepts: p.concepts, contract: CONTRACT,
    author: String(author).slice(0, 40), sourcePluginId: p.id, publishedAt: store.now(), adopters: 0,
  };
  const existing = (await readLibrary()).find((e) => e._id === entry._id);
  if (existing) entry.adopters = existing.adopters || 0;
  await writeLibraryEntry(entry);
  p.publishedId = entry._id; touch(p); store.save();
  store.log('plugin_published', { pluginId: id, libraryId: entry._id, title: p.title, version: p.current });
  return publicEntry(entry);
}

async function adopt(libraryId) {
  const st = store.load();
  const entry = (await readLibrary()).find((e) => e._id === libraryId);
  if (!entry) throw new Error('That exercise is no longer in the library.');
  if (entry.contract !== CONTRACT) throw new Error('That exercise was built for an older version of the app.');
  st.plugins = st.plugins || [];
  const already = st.plugins.find((p) => (p.adoptedFrom === libraryId || p.publishedId === libraryId) && p.status !== 'discarded');
  if (already) return publicPlugin(already);   // adopted before, or it is their own
  const plugin = {
    id: store.newId(), title: entry.title, request: `Adopted from the library: ${entry.title}`, spec: entry.spec, concepts: entry.concepts || [], reply: '',
    status: 'kept', source: 'adopted', adoptedFrom: libraryId, chatId: null, cardId: null,
    versions: [{ v: 0, spec: entry.spec, html: entry.html, builtAt: store.now(), from: libraryId }], current: 0, uses: 0, createdAt: store.now(), updatedAt: store.now(),
  };
  st.plugins.push(plugin);
  store.save();
  entry.adopters = (entry.adopters || 0) + 1;
  await writeLibraryEntry(entry);
  store.log('plugin_adopted', { pluginId: plugin.id, libraryId, title: entry.title, author: entry.author });
  return publicPlugin(plugin);
}

module.exports = { list, requestPlugin, reviseSpec, build, revise, keep, discard, run, event, library, publish, adopt, snapshot, CONTRACT, EVENT_TYPES };

});
