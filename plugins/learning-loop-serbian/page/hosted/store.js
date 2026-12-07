// Stands in for lib/store.js in the hosted copy. Source: hosted/store.js in the Learning Loop repository.
__llDefine("/app/lib/store.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// The learner's store, kept in this page's own database. Replaces lib/store.js.
//
// Same API as the original, so the rest of the app does not know the
// difference: load() hands back one in-memory state object, save() says it
// changed, log() appends to the event log. What differs is where it goes:
// Claude gives every published page a document database (the `db`
// capability), and this file writes the state there. The page is published
// with rules that let only its owner read or write that database, so the
// cards stay private even if the link is shared by mistake; anyone else who
// opens the page can look around, and nothing they do is kept.
//
// LAYOUT. A document may be at most 256 KiB and a database 25,000 documents,
// so the state is neither one big document nor one document per card. Each
// part of it is spread over a few buckets by a hash of the record's id (more
// buckets as the part grows); a change to one card rewrites one small bucket.
//
//   loop/state                    the "meta" document: everything small (context, seen,
//                                 settings, counters) and `rev`
//   loop/state/cards/<bucket>     cards, without their explanations
//   loop/state/expl/<bucket>      the explanations (large, rarely change)
//   loop/state/beliefs, practice, stories, plugins, songs, chats, probes   the other parts
//   loop/state/reviews/<chunk>    the review history, 400 to a document
//   loop/state/events/e<number>   the event log, about 200 events to a document
//
// Two more documents are how the page and Claude talk to each other, so that
// Claude never has to take the buckets apart or write into them:
//
//   loop/summary                  written by the page after every change: counts, the last two
//                                 weeks of reviews, the cards missed most, the tutor's notes.
//                                 What Claude reads to answer "how am I doing?"
//   inbox/<any id>                written by Claude: { cards: [{ front, back, note }] }. The page
//                                 adds them to the deck the next time it is open and deletes
//                                 the document (hosted/ui.js).
//   loop/restore                  there only while a whole backup is being brought in (restore(), below).
//                                 If the page closes before that is finished, the next visit finds it and says so.
//
// Every document's body is { json: "<JSON text>" }: the rows of that bucket.
// A list row is {"o": <order>, "v": <the record>}; `o` keeps the list's order
// without renumbering everything when one record is added or removed. A map
// row also carries its key, {"k", "o", "v"}. Reading is "fetch every document
// of a part and put the rows back in order", so the bucket scheme can change
// without a migration.
//
// Writes happen shortly after save(), in the background; the page does not
// wait for them (hosted/ui.js shows "Saving…" and any failure). Two devices
// open at once is last-writer-wins per bucket; coming back to a tab re-reads
// the state if another device wrote in the meantime (checkRemote).

const P = () => window.llPlatform.state;
const status = (kind, message) => window.llPlatform.status(kind, message);

const DEFAULT_ID = 'default';
const empty = () => ({ cards: [], beliefs: [], practice: [], probes: {}, reviews: [], context: [], chats: {}, seen: {}, stories: [], plugins: [], songs: [], settings: {} });
function normalize(s) {
  for (const [k, v] of Object.entries(empty())) if (!(k in s)) s[k] = v;
  return s;
}

const now = () => new Date().toISOString();
const newId = () => { const b = new Uint8Array(6); window.crypto.getRandomValues(b); return [...b].map((x) => x.toString(16).padStart(2, '0')).join(''); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- layout ----------

// How many records of each part share a document, roughly. The number of buckets follows the size of the part
// (a power of two, so it changes rarely): a small deck is a handful of documents, and a large one still writes
// only a few kilobytes when one card changes.
const LISTS = { cards: 24, beliefs: 16, practice: 6, stories: 2, plugins: 1, songs: 2 };   // part → records per bucket
const MAPS = { chats: 6, probes: 40 };
const EXPL_PER = 6;
const REVIEW_CHUNK = 400;
const bucketsFor = (count, per) => Math.min(256, 2 ** Math.ceil(Math.log2(Math.max(1, count / per))));
const SPLIT = new Set([...Object.keys(LISTS), ...Object.keys(MAPS), 'reviews']);
const COLLECTIONS = [...Object.keys(LISTS), ...Object.keys(MAPS), 'expl', 'reviews'];
const SOFT = 150 * 1024;   // a bucket over this is split further
const HARD = 200 * 1024;   // a single record over this cannot be stored

const enc = new TextEncoder();
const bytes = (s) => (s.length * 3 <= SOFT ? s.length : enc.encode(s).length);
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

// rows: [{ id, json }] → Map(bucket label → payload). A bucket that outgrows a document is split by further bits of the hash.
function place(rows, n, problems, part) {
  const out = new Map(), groups = new Map();
  for (const r of rows) {
    const h = hash(r.id), label = (h % n).toString(36).padStart(2, '0');
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push({ ...r, h });
  }
  const split = (label, group, depth) => {
    const payload = `[${group.map((r) => r.json).join(',')}]`;
    const size = bytes(payload);
    if (size <= SOFT || depth >= 5 || group.length === 1) {
      if (size > HARD) { problems.push(`${part}: "${group[0].id}" is too large to save (${Math.round(size / 1024)} KB).`); return; }
      out.set(label, payload);
      return;
    }
    const sub = new Map();
    for (const r of group) {
      const d = ((r.h >>> (8 + depth * 4)) & 15).toString(16);
      if (!sub.has(d)) sub.set(d, []);
      sub.get(d).push(r);
    }
    for (const [d, g] of sub) split(`${label}-${d}`, g, depth + 1);
  };
  for (const [label, group] of groups) split(label, group, 0);
  return out;
}

// ---------- order: one number per record, so a list keeps its order across buckets ----------

let order = new WeakMap();
const keyOf = (rec) => (rec && typeof rec === 'object' ? order.get(rec) : undefined);

// A key for every record of the list, in step with it. Records that have none yet (new ones), or whose key is out of
// order (the list was rearranged), get one between their neighbours; everything else keeps its key.
function keysFor(list) {
  const out = new Array(list.length);
  let prev = -Infinity;
  for (let i = 0; i < list.length; i++) {
    let k = keyOf(list[i]);
    if (k === undefined || !(k > prev)) {
      let j = i + 1, nextKey;
      for (; j < list.length; j++) { const kk = keyOf(list[j]); if (kk !== undefined && kk > prev) { nextKey = kk; break; } }
      if (nextKey === undefined) k = prev === -Infinity ? 0 : Math.floor(prev) + 1;
      else if (prev === -Infinity) k = nextKey - (j - i);
      else k = prev + (nextKey - prev) / (j - i + 1);
      if (list[i] && typeof list[i] === 'object') order.set(list[i], k);
    }
    out[i] = k; prev = k;
  }
  return out;
}

// ---------- reviews: numbered from the first one ever, so trimming the oldest does not shift every chunk ----------

let seqOf = new WeakMap();
let reviewsBase = 0;
function baseOf(list) {
  let base = reviewsBase;
  for (let i = 0; i < Math.min(list.length, 20); i++) {
    const s = list[i] && typeof list[i] === 'object' ? seqOf.get(list[i]) : undefined;
    if (s !== undefined) { base = s - i; break; }
  }
  list.forEach((r, i) => { if (r && typeof r === 'object') seqOf.set(r, base + i); });
  return base;
}

// ---------- state ⇄ documents ----------

let state = null;
let saved = new Map();        // 'cards/1f' → the payload last written there
let savedMeta = null;
let counts = {};              // event type → how many, ever (what countLog answers from)
let rev = null;               // the `rev` of the meta document as this page last read or wrote it
let memoryOnly = false;       // nothing is kept this visit (no database, signed out, view-only)

function serialize() {
  const st = state, docs = new Map(), problems = [];
  const put = (part, rows, per) => { for (const [label, payload] of place(rows, bucketsFor(rows.length, per), problems, part)) docs.set(`${part}/${label}`, payload); };

  const cardKeys = keysFor(st.cards), cardRows = [], explRows = [];
  st.cards.forEach((c, i) => {
    if (!c) return;
    const { explanation, ...lite } = c, id = String(c.id ?? `#${i}`);
    cardRows.push({ id, json: `{"o":${cardKeys[i]},"v":${JSON.stringify(lite)}}` });
    if (explanation) explRows.push({ id, json: `{"id":${JSON.stringify(id)},"v":${JSON.stringify(explanation)}}` });
  });
  put('cards', cardRows, LISTS.cards);
  put('expl', explRows, EXPL_PER);

  for (const part of Object.keys(LISTS)) {
    if (part === 'cards') continue;
    const list = (st[part] || []).filter(Boolean), keys = keysFor(list);
    put(part, list.map((rec, i) => ({ id: String(rec.id ?? `#${i}`), json: `{"o":${keys[i]},"v":${JSON.stringify(rec)}}` })), LISTS[part]);
  }
  for (const part of Object.keys(MAPS)) {
    const entries = Object.entries(st[part] || {}), keys = keysFor(entries.map(([, v]) => v));
    put(part, entries.map(([k, v], i) => ({ id: k, json: `{"k":${JSON.stringify(k)},"o":${keys[i]},"v":${JSON.stringify(v ?? null)}}` })), MAPS[part]);
  }

  const reviews = st.reviews || [], base = baseOf(reviews);
  for (let i = 0; i < reviews.length;) {
    const chunk = Math.floor((base + i) / REVIEW_CHUNK);
    const end = Math.min(reviews.length, (chunk + 1) * REVIEW_CHUNK - base);
    docs.set(`reviews/${String(chunk).padStart(6, '0')}`, JSON.stringify(reviews.slice(i, end)));
    i = end;
  }

  const rest = {};
  for (const [k, v] of Object.entries(st)) if (!SPLIT.has(k)) rest[k] = v;
  // `docs` names every document above, so a read can tell when a large collection came back short.
  return { docs, base, problems, meta: JSON.stringify({ rest, counts, reviewsBase: base, eventSeq: ev.seq, docs: [...docs.keys()].sort() }) };
}

const baseRef = () => P().db.doc('loop/state');
const markRef = () => P().db.doc('loop/restore');
const ref = (path) => { const [part, id] = path.split('/'); return baseRef().collection(part).doc(id); };

const timed = (promise, ms = 15000) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error('Your saved cards could not be reached. Check the connection, then reload the page.')), ms)),
]);

async function read() {
  await window.llPlatform.ready;
  const p = P();
  order = new WeakMap(); seqOf = new WeakMap(); saved = new Map(); savedMeta = null; savedSummary = null; counts = {}; reviewsBase = 0; rev = null;
  resetEvents(1);
  if (!p.db || !p.owner) {
    memoryOnly = true;
    state = empty();
    status('unsaved', !window.claude ? 'Opened outside Claude: nothing you do here is kept.'
      : !p.owner ? 'This is someone else\'s Learning Loop, so nothing you do here is kept. To have your own, ask them for the plugin.'
      : 'Sign in to Claude to keep your cards: nothing you do on this visit is saved.');
    return state;
  }
  const [metaSnap, mark] = await Promise.all([timed(baseRef().get()), timed(markRef().get()).catch(() => null)]);
  unfinished = mark && mark.exists ? (mark.data() || {}) : null;
  // First visit: nothing to read. If a backup was being brought in when the page last closed, what did arrive is
  // read all the same, so that bringing it in again (or a reset) clears it away rather than leaving it underneath.
  if (!metaSnap.exists && !unfinished) { state = empty(); return state; }

  const metaDoc = (metaSnap.exists && metaSnap.data()) || {};
  let meta = {};
  try { meta = JSON.parse(metaDoc.json || '{}'); } catch (e) { console.error('Learning Loop: the meta document could not be read.', e); }
  rev = metaDoc.rev || null;
  savedMeta = typeof metaDoc.json === 'string' ? metaDoc.json : null;
  counts = meta.counts && typeof meta.counts === 'object' ? { ...meta.counts } : {};
  reviewsBase = Number(meta.reviewsBase) || 0;

  const snaps = await Promise.all(COLLECTIONS.map((c) => timed(baseRef().collection(c).limit(1000).get())));
  const parsed = new Map();   // 'cards/1f' → its rows
  const take = (path, json) => {
    saved.set(path, json);
    try { parsed.set(path, JSON.parse(json)); } catch (e) { console.error(`Learning Loop: ${path} could not be read.`, e); }
  };
  COLLECTIONS.forEach((part, i) => {
    for (const d of snaps[i].docs) { const body = d.data(); if (body && typeof body.json === 'string') take(`${part}/${d.id}`, body.json); }
  });
  // A large collection may come back short. The meta document names every document that should be there, so one
  // the query did not return is asked for by name: a state read with a part missing would later be saved over
  // the part that was not seen.
  const absent = (Array.isArray(meta.docs) ? meta.docs : []).filter((p) => typeof p === 'string' && !saved.has(p) && COLLECTIONS.includes(p.split('/')[0]));
  if (absent.length) {
    const errors = await pool(absent.map((p) => async () => {
      const d = await timed(ref(p).get());
      const body = d.exists ? d.data() : null;
      if (body && typeof body.json === 'string') take(p, body.json);
    }), 6);
    if (errors.length) throw new Error('Your saved cards could not all be read. Check the connection, then reload the page.');
  }
  const rows = {};
  for (const part of COLLECTIONS) rows[part] = [];
  for (const path of [...parsed.keys()].sort()) rows[path.split('/')[0]].push(...parsed.get(path));

  const st = { ...(meta.rest && typeof meta.rest === 'object' ? meta.rest : {}) };
  const inOrder = (list) => list.sort((a, b) => a.o - b.o);
  for (const part of Object.keys(LISTS)) {
    st[part] = inOrder(rows[part]).map((r) => { if (r.v && typeof r.v === 'object') order.set(r.v, r.o); return r.v; });
  }
  const expl = new Map(rows.expl.map((r) => [r.id, r.v]));
  for (const c of st.cards) if (c && expl.has(String(c.id))) c.explanation = expl.get(String(c.id));
  for (const part of Object.keys(MAPS)) {
    st[part] = {};
    for (const r of inOrder(rows[part])) { st[part][r.k] = r.v; if (r.v && typeof r.v === 'object') order.set(r.v, r.o); }
  }
  st.reviews = rows.reviews;
  st.reviews.forEach((r, i) => { if (r && typeof r === 'object') seqOf.set(r, reviewsBase + i); });
  state = normalize(st);

  // The event log picks up in the document it left off in.
  const seq = Number(meta.eventSeq) || 1;
  resetEvents(seq);
  try {
    const snap = await timed(eventRef(seq).get());
    const body = snap.exists ? snap.data() : null;
    if (body && typeof body.json === 'string') { ev.rows = JSON.parse(body.json).map((e) => JSON.stringify(e)); ev.bytes = body.json.length; }
  } catch {}
  return state;
}

let loading = null;
// Must be awaited before load(); every request does, through enter().
function init() {
  if (state) return Promise.resolve(state);
  if (!loading) {
    loading = read()
      .catch((e) => { status('error', e.message || 'Your saved cards could not be read. Reload the page.'); throw e; })
      .finally(() => { loading = null; });
  }
  return loading;
}
async function enter() { await init(); return () => {}; }

function load() {
  if (!state) throw new Error('store.init() must be awaited before load().');
  return state;
}

// ---------- writing ----------

let dirty = false, timer = null, running = null, failures = 0;

async function attempt(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      const code = e?.code;
      if (i < 3 && (code === 'unavailable' || code === 'resource_exhausted')) { await sleep((code === 'unavailable' ? 600 : 2000) * (i + 1) + Math.random() * 400); continue; }
      throw e;
    }
  }
}
async function pool(tasks, n = 3) {
  const errors = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (i < tasks.length) { const task = tasks[i++]; try { await task(); } catch (e) { errors.push(e); } }
  }));
  return errors;
}

async function persist() {
  if (memoryOnly || !state) return;
  const { docs, meta, base, problems } = serialize();
  const tasks = [];
  for (const [path, payload] of docs) if (saved.get(path) !== payload) tasks.push(() => attempt(() => ref(path).set({ json: payload })).then(() => { saved.set(path, payload); }));
  for (const path of [...saved.keys()]) if (!docs.has(path)) tasks.push(() => attempt(() => ref(path).delete()).then(() => { saved.delete(path); }));
  tasks.push(...eventTasks());
  if (!tasks.length && meta === savedMeta) { await finishRestore(); return; }

  status('saving');
  // A long save (a backup being brought in) says how far it has got.
  const total = tasks.length;
  let done = 0;
  const step = () => { done += 1; if (total >= 40 && (done % 8 === 0 || done === total)) status('saving', `Saving… ${done} of ${total}`); };
  const errors = await pool(tasks.map((task) => () => task().then(step)));
  if (errors.length) throw errors[0];
  // The meta document goes last: its `rev` tells another device that everything above is in place.
  const mine = newId();
  await attempt(() => baseRef().set({ v: 1, json: meta, rev: mine, at: now() }));
  rev = mine; savedMeta = meta; reviewsBase = base;
  // What Claude reads. Not worth failing a save over: if it cannot be written now, the next change tries again.
  const summary = JSON.stringify(summarize(state));
  if (summary !== savedSummary) {
    try { await attempt(() => P().db.doc('loop/summary').set({ ...JSON.parse(summary), updated_at: now() })); savedSummary = summary; }
    catch (e) { console.error('Learning Loop: the summary for Claude could not be written.', e); }
  }
  await finishRestore();
  if (problems.length) { console.error('Learning Loop:', problems.join(' ')); status('error', problems[0]); }
  else status('saved');
}

// ---------- the summary Claude reads ----------
//
// Small, plain fields, rewritten whenever it would read differently. Nothing here is read back by the page.

let savedSummary = null;
const clip = (v, n = 200) => String(v ?? '').slice(0, n);
function summarize(st) {
  const cards = st.cards || [], reviews = st.reviews || [], nowMs = Date.now();
  const byId = new Map(cards.map((c) => [c.id, c]));
  const days = {};
  for (const r of reviews.slice(-2000)) {
    const d = String(r.at || '').slice(0, 10);
    if (!d) continue;
    days[d] = days[d] || { day: d, got: 0, missed: 0 };
    days[d][r.result === 'missed' ? 'missed' : 'got'] += 1;
  }
  const card = (c) => ({ front: clip(c.front), back: clip(c.back), times_reviewed: c.reviews || 0, times_missed: c.lapses || 0 });
  const lately = [], seen = new Set();
  for (let i = reviews.length - 1; i >= 0 && lately.length < 10; i--) {
    const r = reviews[i], c = byId.get(r.cardId);
    if (r.result !== 'missed' || !c || seen.has(c.id)) continue;
    seen.add(c.id);
    lately.push({ ...card(c), missed_at: r.at });
  }
  const sets = st.practice || [];
  return {
    what: 'A summary of this learner\'s Learning Loop, written by the page for Claude to read. The front of a card is usually the Serbian and the back the English.',
    cards: {
      total: cards.length,
      reviewed_at_least_once: cards.filter((c) => c.reviews > 0).length,
      never_reviewed: cards.filter((c) => !c.reviews).length,
      due_now: cards.filter((c) => c.reviews > 0 && c.dueAt && Date.parse(c.dueAt) <= nowMs).length,
    },
    reviews: {
      total: reviews.length,
      got: reviews.filter((r) => r.result !== 'missed').length,
      missed: reviews.filter((r) => r.result === 'missed').length,
      last_reviewed_at: reviews.length ? reviews[reviews.length - 1].at : null,
      by_day_last_14: Object.keys(days).sort().slice(-14).map((d) => days[d]),
    },
    most_missed_cards: cards.filter((c) => c.lapses > 0).sort((a, b) => b.lapses - a.lapses).slice(0, 15).map(card),
    missed_lately: lately,
    tutor_notes: (st.beliefs || []).filter((b) => b && ['active', 'proposed'].includes(b.status)).slice(-30)
      .map((b) => ({ about: clip(b.grammarPoint, 60), note: clip(b.statement, 300), status: b.status, since: String(b.createdAt || '').slice(0, 10) })),
    practice_sets: {
      saved_for_later: sets.filter((p) => p && p.status === 'later').length,
      in_reviews: sets.filter((p) => p && ['accepted', 'active'].includes(p.status)).length,
    },
    about_the_learner: (st.context || []).map((c) => clip(c && c.text, 300)).filter(Boolean).slice(0, 10),
    stories: (st.stories || []).length, songs: (st.songs || []).length, exercises: (st.plugins || []).length,
  };
}

const MESSAGES = {
  quota_exceeded: 'This page has run out of storage. Delete old stories, songs or exercises to make room; your reviews are still counted on this visit.',
  revoked: 'The page lost its connection to your saved cards. Reload it to carry on.',
  not_granted: 'This page was not allowed to keep data, so nothing on this visit is saved.',
};
let retryIn = 0;   // after a failed write: how long to wait before the next try; -1 is "do not try again"
function failed(e) {
  failures += 1;
  dirty = true;
  const code = e?.code;
  console.error('Learning Loop: could not save.', e);
  // A write this viewer may not make reads as a bad argument: they can look, not keep.
  if (code === 'invalid_argument' && !savedMeta) {
    memoryOnly = true; retryIn = -1;
    return status('unsaved', 'This is someone else\'s Learning Loop, so nothing you do here is kept. To have your own, ask them for the plugin.');
  }
  status('error', MESSAGES[code] || 'Could not save just now. Trying again shortly; keep the page open.');
  retryIn = code === 'revoked' || code === 'not_granted' ? -1 : Math.min(60000, 4000 * 2 ** Math.min(failures, 4));
}

function run() {
  clearTimeout(timer); timer = null;
  if (running) return running;
  dirty = false;
  running = persist().then(() => { failures = 0; retryIn = 0; }, failed).finally(() => {
    running = null;
    if (retryIn >= 0 && dirty && !timer) schedule(retryIn || 250);
  });
  return running;
}
function schedule(ms = 250) {
  if (memoryOnly || timer || running) return;
  timer = setTimeout(run, ms);
}

function save() { dirty = true; schedule(); }

// The server awaited this before answering, so that the next request (perhaps on another instance) saw the write.
// Here there is one page and one state in memory, so nothing waits: the write goes out now, in the background.
function flush() {
  if (dirty && !running) run();
  return Promise.resolve();
}

// Resolves when everything is written (or a write has failed): for reset, and for tests.
async function settle() {
  for (let i = 0; i < 20 && (dirty || running || timer); i++) {
    const before = failures;
    await run();
    if (failures > before) break;
  }
}

// ---------- the event log ----------
//
// Every review, decline, chat message, note and decision, with a timestamp (the Log tab). About 200 events to a document; the newest EVENT_DOCS documents are kept.

const EVENT_ROWS = 200, EVENT_BYTES = 60000, EVENT_DOCS = 120;
const ev = { seq: 1, rows: [], bytes: 0, changed: false, done: new Map(), drop: [] };
const eventRef = (seq) => baseRef().collection('events').doc(`e${String(seq).padStart(7, '0')}`);
function resetEvents(seq) { Object.assign(ev, { seq, rows: [], bytes: 0, changed: false, done: new Map(), drop: [] }); }

function append(json) {
  if (ev.rows.length && (ev.rows.length >= EVENT_ROWS || ev.bytes + json.length > EVENT_BYTES)) {
    if (!memoryOnly) { ev.done.set(ev.seq, `[${ev.rows.join(',')}]`); if (ev.seq > EVENT_DOCS) ev.drop.push(ev.seq - EVENT_DOCS); }
    ev.seq += 1; ev.rows = []; ev.bytes = 0;
  }
  ev.rows.push(json); ev.bytes += json.length + 1; ev.changed = true;
}
function log(type, data = {}) {
  counts[type] = (counts[type] || 0) + 1;
  append(JSON.stringify({ ts: now(), type, ...data }));
  dirty = true; schedule();
}

function eventTasks() {
  const tasks = [];
  for (const [seq, payload] of [...ev.done]) tasks.push(() => attempt(() => eventRef(seq).set({ n: seq, json: payload })).then(() => { ev.done.delete(seq); }));
  if (ev.changed) {
    const seq = ev.seq, n = ev.rows.length, payload = `[${ev.rows.join(',')}]`;
    tasks.push(() => attempt(() => eventRef(seq).set({ n: seq, json: payload })).then(() => { if (ev.seq === seq && ev.rows.length === n) ev.changed = false; else dirty = true; }));
  }
  for (const seq of [...ev.drop]) tasks.push(() => attempt(() => eventRef(seq).delete()).then(() => { ev.drop = ev.drop.filter((s) => s !== seq); }));
  return tasks;
}

// Newest first, as the original.
async function readLog(limit = 300) {
  const rows = ev.rows.map((j) => JSON.parse(j));
  for (const payload of ev.done.values()) rows.push(...JSON.parse(payload));
  const oldestHere = Math.min(ev.seq, ...ev.done.keys());
  if (!memoryOnly && state && rows.length < limit && oldestHere > 1) {
    try {
      const want = Math.min(40, Math.ceil((limit - rows.length) / 60) + 1);
      const snap = await baseRef().collection('events').where('n', '<', oldestHere).orderBy('n', 'desc').limit(want).get();
      for (const d of snap.docs) { const body = d.data(); if (body && typeof body.json === 'string') rows.push(...JSON.parse(body.json)); }
    } catch (e) { console.error('Learning Loop: older events could not be read.', e); }
  }
  rows.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return rows.slice(0, limit);
}

const countLog = async (type) => counts[type] || 0;

// The browser's click-by-click interaction log is not kept in a hosted copy: it is the learner's own
// database, with a size limit, and nobody is studying it.
function logUi() {}
async function readUi() { return []; }

async function reset() {
  await init();
  const settings = state.settings || {};
  state = empty();
  state.settings = settings;
  state.epoch = now();
  order = new WeakMap(); seqOf = new WeakMap(); reviewsBase = 0; counts = {};
  if (!memoryOnly) {
    try {
      const snap = await baseRef().collection('events').limit(1000).get();
      await pool(snap.docs.map((d) => () => attempt(() => baseRef().collection('events').doc(d.id).delete())));
    } catch (e) { console.error('Learning Loop: the old event log could not be cleared.', e); }
  }
  resetEvents(ev.seq + 1);
  log('reset');
  if (unfinished) restoring = true;   // starting over also settles a backup that was left half brought in
  save();
  await settle();
}

// ---------- a whole backup, in one go ----------
//
// Someone who has used Learning Loop elsewhere brings everything across with one file: their cards with the
// explanations, the review history, the tutor's notes, practice sets, chats, stories, songs and exercises, and
// the recent event log. The file is { format: 'learning-loop-backup', version: 1, language, exportedAt, state,
// events, eventCounts }, where `state` is the state as load() hands it out. hosted/ui.js reads the file (Cards
// tab, "Bring a backup") and calls inspect() to say what is in it, then restore().
//
// restore() replaces everything in this copy, as reset() does, and the usual background save writes it out:
// a few hundred documents for a deck of a few thousand cards, so it takes a minute or two. loop/restore is
// written first and removed when the last document is in, so a page closed half way is noticed next time.

let restoring = false;    // this page is bringing a backup in, and has not finished saving it
let unfinished = null;    // loop/restore as the last read found it: a backup some earlier visit did not finish
const RESTORE_EVENTS = 5000;
const goodCard = (c) => !!c && typeof c === 'object' && c.id != null && typeof c.front === 'string' && typeof c.back === 'string';
const sizeOf = (v) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0);

// What a backup holds, or why it cannot be used. Needs init() to have run.
function inspect(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b) || b.format !== 'learning-loop-backup') return { error: 'That is not a Learning Loop backup file.' };
  if (Number(b.version) !== 1) return { error: 'That backup was made by a different version of Learning Loop than this copy can read.' };
  if (b.language && b.language !== 'sr') return { error: 'That backup is for another language. This copy teaches Serbian.' };
  const s = b.state;
  const cards = s && typeof s === 'object' && Array.isArray(s.cards) ? s.cards.filter(goodCard) : [];
  if (!cards.length) return { error: 'That backup has no cards in it.' };
  return {
    exportedAt: typeof b.exportedAt === 'string' ? b.exportedAt : null,
    counts: {
      cards: cards.length, explanations: cards.filter((c) => c.explanation).length, reviews: sizeOf(s.reviews), notes: sizeOf(s.beliefs),
      practice: sizeOf(s.practice), chats: sizeOf(s.chats), stories: sizeOf(s.stories), songs: sizeOf(s.songs), exercises: sizeOf(s.plugins),
    },
    here: { cards: state ? state.cards.length : 0, reviews: state ? state.reviews.length : 0 },
    kept: !memoryOnly,
  };
}

async function restore(b) {
  await init();
  const look = inspect(b);
  if (look.error) throw new Error(look.error);
  await settle();   // a save already on its way finishes first, so it cannot land on top of what follows
  if (!memoryOnly) {
    try { await attempt(() => markRef().set({ at: now(), cards: look.counts.cards })); }
    catch (e) { console.error('Learning Loop: could not start bringing the backup in.', e); throw new Error('Your saved data could not be reached just now, so nothing was changed. Try again in a moment.'); }
    restoring = true;
  }

  // The backup's state, with every part the app expects in the shape it expects. Settings stay this copy's own.
  const next = {};
  for (const [k, v] of Object.entries(b.state)) if (k !== 'settings' && k !== 'tombstones') next[k] = v;
  for (const [k, v] of Object.entries(empty())) {
    const got = next[k];
    if (Array.isArray(v) ? !Array.isArray(got) : !got || typeof got !== 'object' || Array.isArray(got)) next[k] = v;
  }
  const ids = new Set();
  next.cards = next.cards.filter((c) => goodCard(c) && !ids.has(String(c.id)) && ids.add(String(c.id)));
  for (const part of Object.keys(LISTS)) if (part !== 'cards') next[part] = next[part].filter((x) => x && typeof x === 'object');
  next.reviews = next.reviews.filter((r) => r && typeof r === 'object').slice(-5000);
  next.settings = state.settings || {};
  next.epoch = now();
  state = next;
  order = new WeakMap(); seqOf = new WeakMap(); reviewsBase = 0;

  // The event log: this copy's goes, then the backup's newest rows come in under its all-time counts.
  if (!memoryOnly) {
    try {
      const snap = await baseRef().collection('events').limit(1000).get();
      await pool(snap.docs.map((d) => () => attempt(() => baseRef().collection('events').doc(d.id).delete())));
    } catch (e) { console.error('Learning Loop: the old event log could not be cleared.', e); }
  }
  resetEvents(ev.seq + 1);
  counts = {};
  if (b.eventCounts && typeof b.eventCounts === 'object') for (const [k, v] of Object.entries(b.eventCounts)) if (Number.isFinite(v) && v > 0) counts[k] = Math.floor(v);
  const events = (Array.isArray(b.events) ? b.events : []).filter((e) => e && typeof e === 'object' && typeof e.type === 'string' && typeof e.ts === 'string');
  for (const e of events.slice(-RESTORE_EVENTS)) append(JSON.stringify(e));
  log('restored', { cards: next.cards.length, reviews: next.reviews.length, exportedAt: look.exportedAt });

  save();
  await settle();
  return { ...look.counts, kept: !memoryOnly, saved: !memoryOnly && !dirty && !running && !timer };
}

async function finishRestore() {
  if (!restoring) return;
  try { await attempt(() => markRef().delete()); restoring = false; unfinished = null; }
  catch (e) { console.error('Learning Loop: the note that a backup was being brought in could not be cleared.', e); }
}

// A backup that an earlier visit started bringing in and did not finish: { at, cards }, or null.
const interrupted = () => (unfinished && !restoring ? unfinished : null);

// Kept for the code that calls it: with one page and one state there is nothing for a deleted record to come back from.
function tombstone() {}
const mergeInto = (ours) => ours;

// Another device (or tab) may have written since this page read the state. Coming back to the page asks; if so, the
// state is read again and the page told to redraw (hosted/ui.js). Skipped while this page has writes of its own to make.
async function checkRemote() {
  if (memoryOnly || !state || dirty || running || timer) return false;
  try {
    const snap = await baseRef().get();
    const theirs = snap.exists ? (snap.data() || {}).rev : null;
    if (!theirs || theirs === rev || dirty || running) return false;
    await read();
    window.dispatchEvent(new Event('ll:remote-change'));
    return true;
  } catch { return false; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { if (dirty && !running) run(); } else checkRemote();
});

module.exports = {
  init, enter, load, save, log, logUi, readUi, readLog, countLog, reset, flush, settle, tombstone, mergeInto, newId, now,
  learner: () => DEFAULT_ID, runAs: (id, fn) => fn(), DEFAULT_ID, USE_MONGO: false,
  getDb: () => { throw new Error('There is no Mongo database in the hosted page.'); },
  checkRemote, inspect, restore, interrupted,
};

});
