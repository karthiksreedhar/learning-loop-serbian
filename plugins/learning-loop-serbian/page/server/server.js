// server.js of Learning Loop, as it is on the server: the routes. hosted/boot.js sends every fetch('/api/...') to them.
__llDefine("/app/server.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// Learning loop prototype — flashcards, in the language each learner is learning (lib/language.js).
// Runs locally (JSON on disk) or on Vercel (Mongo). See README.md.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Tiny .env loader (no dependency). Vercel injects env vars itself.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    // An explicitly set (even empty) variable wins over .env, so
    // `MONGODB_URI= node server.js` really does use the file store.
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const express = require('express');
const store = require('./lib/store');
const cards = require('./lib/cards');
const loop = require('./lib/loop');
const chat = require('./lib/chat');
const explain = require('./lib/explain');
const grammar = require('./lib/grammar');
const tts = require('./lib/tts');
const language = require('./lib/language');
const story = require('./lib/story');
const plugins = require('./lib/plugins');
const songs = require('./lib/songs');
const { MODEL } = require('./lib/llm');
const profiles = require('./lib/profiles');
const settings = require('./lib/settings');
const later = require('./lib/later');

const PORT = Number(process.env.PORT || 5858);
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.text({ limit: '2mb', type: ['text/csv', 'text/plain', 'text/tab-separated-values'] }));

// ---------- sign-in: profiles, each with its own password and its own progress (lib/profiles.js); off when none are configured ----------

function readCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : null;
}

const COOKIE_AGE = 60 * 60 * 24 * 180;
app.get('/login', (req, res) => {
  if (!profiles.enabled) return res.redirect('/');
  // The picker is filled in here, so the page knows the profiles without a request of its own.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'login.html'), 'utf8').replace('__PROFILES__', JSON.stringify(profiles.list()).replace(/</g, '\\u003c'));
  res.type('html').send(html);
});
app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  const p = profiles.check(String(req.body?.profile || ''), String(req.body?.password || ''));
  if (!p) return res.redirect('/login?wrong=1&profile=' + encodeURIComponent(String(req.body?.profile || '')));
  res.setHeader('Set-Cookie', `ll_auth=${profiles.cookieFor(p)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_AGE}${req.secure ? '; Secure' : ''}`);
  res.redirect('/');
});
app.post('/logout', (req, res) => { res.setHeader('Set-Cookie', 'll_auth=; Path=/; Max-Age=0'); res.redirect('/login'); });

// Every request below knows its learner: the signed-in profile, or the one learner when sign-in is off.
app.use((req, res, next) => {
  if (!profiles.enabled) { req.learner = store.DEFAULT_ID; return next(); }
  const p = profiles.verify(readCookie(req, 'll_auth'));
  if (p) { req.profile = p; req.learner = p.id; return next(); }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sign in first.' });
  if (req.path === '/login.html' || req.path === '/style.css') return next();
  return res.redirect('/login');
});

app.use(express.static(path.join(__dirname, 'public')));
// The page's language detector is the server's (which side of a card is in the language, what of it is said aloud): one file per language.
app.get('/language.js', (req, res) => res.sendFile(path.join(__dirname, 'lib', store.runAs(req.learner, () => language.current()).detectorFile)));
app.get('/serbian.js', (req, res) => res.sendFile(path.join(__dirname, 'lib', 'serbian.js')));

// ---------- store lifecycle: load once per process, flush writes before every response ----------

// The whole request, handler and flush included, runs as its learner (store.runAs).
app.use('/api', (req, res, next) => {
  store.runAs(req.learner, () => store.enter().then((release) => { req.release = release; next(); }, next));
});

// JSON bodies are held until the state write has landed, so the client's next
// request (possibly served by another instance) sees what this one did. The
// request scope is released after the flush for the same reason.
const wrap = (fn) => (req, res) => {
  const sendJson = res.json.bind(res);
  let body, held = false;
  res.json = (b) => { body = b; held = true; return res; };
  return Promise.resolve().then(() => fn(req, res))   // a handler that throws synchronously is a 400 like any other
    .then(() => store.flush())
    .then(() => { if (held) sendJson(body); })
    .catch((e) => {
      console.error(e);
      if (!res.headersSent) { res.status(400); sendJson({ error: e.message || String(e) }); }
    })
    .finally(() => req.release?.());
};

async function stats() {
  const st = store.load();
  const reviews = st.reviews;
  const declines = await store.countLog('decline');
  return {
    cards: st.cards.length,
    reviews: reviews.length,
    missed: reviews.filter((r) => r.result === 'missed').length,
    declines,
    beliefs: {
      active: st.beliefs.filter((b) => b.status === 'active').length,
      proposed: st.beliefs.filter((b) => b.status === 'proposed').length,
      resolved: st.beliefs.filter((b) => b.status === 'resolved').length,
    },
    // What the Focus pill shows: needsYou, the decisions waiting on her (a
    // proposed belief, a set saved for later that is still asking; later.waiting).
    // It reaches zero when she has answered them. It used to add every set she
    // had not studied and everything new since her last visit, and stood above
    // a hundred. unseen is still worked out, but the pill no longer counts it.
    focus: {
      needsYou:
        st.beliefs.filter((b) => b.status === 'proposed').length
        + st.practice.filter((p) => later.waiting(p)).length,
      waitDays: later.WAIT_DAYS,
      unseen:
        st.beliefs.filter((b) => Date.parse(b.createdAt) > Date.parse(st.seen?.focus || 0)).length
        + st.practice.filter((p) => p.status !== 'dismissed' && Date.parse(p.createdAt) > Date.parse(st.seen?.focus || 0)).length,
    },
    // What each review mode has to offer right now; the chooser on Review shows it.
    modes: cards.modeCounts(),
    model: MODEL,
    backend: store.USE_MONGO ? 'mongo' : 'file',
    // Which server voice reads the cards, or null when the browser's own voices have to do.
    speech: tts.enabled() ? tts.voice() : null,
    // The language this learner is learning: its code, name and tag for the page's labels.
    language: language.view(),
    // Save for later (lib/later.js): for this learner, cards the tutor writes on its own wait on Focus until she adds them.
    later: later.on(),
    // ...and the sets it put into her reviews before that, still untouched, which Focus offers to save for later in one go.
    untouched: loop.untouchedCount(),
  };
}

// ---------- routes ----------

app.get('/api/state', wrap(async (req, res) => {
  const st = store.load();
  res.json({ stats: await stats(), grammar: grammar.GRAMMAR_POINTS, cards: st.cards, beliefs: loop.listBeliefs(), practice: loop.listPractice(), saved: loop.savedView(st), plugins: plugins.list(), songs: songs.list(), context: loop.listContext(), suggestions: chat.suggestions() });
}));

app.get('/api/stats', wrap(async (req, res) => res.json(await stats())));

// Who is signed in and what they set for themselves (their own model key).
app.get('/api/me', wrap((req, res) => res.json({ profile: req.profile ? { id: req.profile.id, name: req.profile.name } : null, settings: settings.view(), model: MODEL })));
app.put('/api/me/api-key', wrap(async (req, res) => res.json(await settings.setApiKey(req.body?.key))));
app.delete('/api/me/api-key', wrap((req, res) => res.json(settings.clearApiKey())));
app.post('/api/seen/:tab', wrap(async (req, res) => { loop.markSeen(String(req.params.tab).slice(0, 20)); res.json({ stats: await stats() }); }));

app.get('/api/next', wrap(async (req, res) => {
  const asked = String(req.query.mode || '');
  const mode = ['srs', 'practice', 'missed'].includes(asked) ? asked : 'srs';
  // A song is walked in sung order; everything else is the scheduler's call.
  const card = asked.startsWith('song:') && !req.query.set
    ? songs.nextCard(asked.slice(5), req.query.exclude || null)
    : cards.nextCard(req.query.exclude || null, req.query.set || null, mode);
  // Her last chat about this card rides along, so Review can show it above the live chat.
  res.json({ card, lastChatId: card ? chat.lastChatFor(card.id) : null, stats: await stats() });
}));

// Paste or a file from the Cards tab: plain front,back[,note] lines, an Anki
// "Notes in Plain Text" export, or a DuoCards CSV. `swap` turns an
// English-first export round. The preview is the same parse without the write.
app.post('/api/import', wrap(async (req, res) => {
  const text = typeof req.body === 'string' ? req.body : req.body?.text;
  res.json(await cards.importText(text, { source: req.body?.source || 'import', skipModel: !!req.body?.skipModel, swap: !!req.body?.swap }));
}));
app.post('/api/import/preview', wrap(async (req, res) => {
  const text = typeof req.body === 'string' ? req.body : req.body?.text;
  res.json(cards.previewImport(text, { swap: !!req.body?.swap }));
}));

const decksDir = path.join(__dirname, 'data', 'decks');
const deckNames = () => (fs.existsSync(decksDir) ? fs.readdirSync(decksDir).filter((f) => /\.(csv|tsv|txt)$/i.test(f)) : []);

app.post('/api/import/all', wrap(async (req, res) => {
  const results = [];
  for (const name of deckNames()) {
    const r = await cards.importText(fs.readFileSync(path.join(decksDir, name), 'utf8'), { source: name.replace(/\.\w+$/, ''), skipModel: true });
    results.push({ name, ...r });
  }
  res.json({ decks: results, added: results.reduce((s, r) => s + r.added, 0) });
}));

app.get('/api/decks', wrap((req, res) => res.json(deckNames())));
app.post('/api/import/deck', wrap(async (req, res) => {
  const name = path.basename(String(req.body?.name || ''));
  const file = path.join(decksDir, name);
  if (!name || !fs.existsSync(file)) throw new Error('Unknown deck.');
  res.json(await cards.importText(fs.readFileSync(file, 'utf8'), { source: name.replace(/\.\w+$/, ''), skipModel: !!req.body?.skipModel }));
}));

app.post('/api/retag', wrap(async (req, res) => res.json(await cards.retagWithModel())));

app.get('/api/export.csv', wrap((req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="learning-loop-duocards.csv"');
  res.send(cards.exportDuoCsv({ onlyPractice: req.query.all !== '1' }));
}));

app.get('/api/export.tsv', wrap((req, res) => {
  res.setHeader('Content-Type', 'text/tab-separated-values; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="learning-loop-anki.tsv"');
  res.send(cards.exportTsv());
}));

app.post('/api/review', wrap(async (req, res) => {
  const card = cards.review(req.body.cardId, req.body.result);
  const inferred = loop.inferFromLapses();
  const resolved = loop.resolveFromPractice();
  // A miss is the second touch on a point she asked about: cards saved from that chat go in (lib/touch.js).
  const promoted = loop.promoteOnMiss(card);
  res.json({ card, inferred, resolved, promoted, stats: await stats() });
}));

const UI_EVENTS = new Set(['interstitial_shown', 'interstitial_decided', 'sheet_opened', 'set_finished', 'deckword_open', 'card_walk', 'mode_chosen', 'day_done', 'story_opened', 'story_word', 'story_translation', 'story_heard', 'song_finished', 'saved_shown', 'saved_opened']);
app.post('/api/ui', wrap((req, res) => {
  const type = String(req.body?.type || '');
  if (!UI_EVENTS.has(type)) throw new Error('Unknown UI event.');
  const data = req.body?.data && typeof req.body.data === 'object' ? req.body.data : {};
  store.log(`ui_${type}`, data);
  res.json({ ok: true });
}));

const UI_BATCH_MAX = 200;
function clip(v, depth = 0) {
  if (v == null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
  if (typeof v === 'string') return v.slice(0, 200);
  if (depth >= 3) return undefined;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => clip(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, 30)) { const c = clip(x, depth + 1); if (c !== undefined) out[k.slice(0, 40)] = c; }
    return out;
  }
  return undefined;
}
function cleanUiEvent(e) {
  if (!e || typeof e !== 'object' || typeof e.type !== 'string' || !e.type) return null;
  const out = clip(e);
  out.type = out.type.slice(0, 40);
  if (typeof out.ts !== 'string' || Number.isNaN(Date.parse(out.ts))) out.ts = new Date().toISOString();
  if (JSON.stringify(out).length > 4000) { delete out.data; delete out.target; }
  return out;
}
app.post('/api/ui/batch', wrap((req, res) => {
  const raw = Array.isArray(req.body?.events) ? req.body.events : [];
  const events = raw.slice(0, UI_BATCH_MAX).map(cleanUiEvent).filter(Boolean);
  const sid = typeof req.body?.sid === 'string' ? req.body.sid.slice(0, 40) : null;
  store.logUi(events, { sid });
  res.json({ ok: true, kept: events.length, dropped: raw.length - events.length });
}));
app.get('/api/ui/log', wrap(async (req, res) => res.json(await store.readUi(Math.min(Number(req.query.limit) || 1000, 100000)))));

app.post('/api/decline', wrap(async (req, res) => res.json(await loop.decline(req.body.cardId, req.body.reason))));
app.post('/api/probe/:id', wrap(async (req, res) => res.json(await loop.answerProbe(req.params.id, req.body.answer))));

// One card by id, with her last chat about it: a deck word in an explanation
// or a chat was clicked, and Review deals that card instead of the next due one.
app.get('/api/cards/:id', wrap((req, res) => {
  const card = store.load().cards.find((c) => c.id === req.params.id);
  if (!card) throw new Error('Unknown card.');
  res.json({ card, lastChatId: chat.lastChatFor(card.id) });
}));

// Add a card by hand (New card on the Cards tab): front, back, optional note and tags.
app.post('/api/cards', wrap((req, res) => res.json(cards.createCard(req.body || {}, { via: 'hand' }))));
// Correct a card by hand (the Cards tab, or the pencil on a revealed card). Body: any of front, back, note, tags, explanation (null clears it), reason.
app.patch('/api/cards/:id', wrap((req, res) => res.json(cards.editCard(req.params.id, req.body || {}, { via: 'hand', reason: req.body?.reason }))));
app.delete('/api/cards/:id', wrap((req, res) => res.json(cards.deleteCard(req.params.id, { via: 'hand' }))));

// Default explanation under a revealed card. Generated once, stored on the card.
app.get('/api/cards/:id/explain', wrap(async (req, res) => res.json(await explain.explain(req.params.id, { force: req.query.force === '1' }))));
// The spoken Serbian of a card: an mp3 from Azure's Serbian neural voice, made
// once per card and cached. Without a key the route is a 404 and the client
// falls back to the browser's voices.
// The deck as the detector's dictionary, rebuilt when the deck grows.
const dictionaries = new WeakMap();
function dictionaryFor(cards) {
  let d = dictionaries.get(cards);
  if (!d || d.size !== cards.length) { d = language.current().detector.dictionary(cards); d.size = cards.length; dictionaries.set(cards, d); }
  return d;
}
app.get('/api/cards/:id/audio', wrap(async (req, res) => {
  if (!tts.enabled()) { res.status(404); return res.json({ error: 'No speech key configured.' }); }
  const cards = store.load().cards, card = cards.find((c) => c.id === req.params.id);
  if (!card) { res.status(404); return res.json({ error: 'No such card.' }); }
  // ?side=back: a card made the other way round (English front) has its
  // Serbian on the back. Of a side that mixes the languages ("He's helping
  // me. (On ___ pomaže.)") only the Serbian is said.
  const L = language.current();
  const { text } = L.detector.spoken(card, req.query.side === 'back' ? 'back' : 'front', dictionaryFor(cards));
  const { mp3, cached, voice } = await tts.speech(L.speakable(text));
  if (!cached) store.log('audio_generated', { cardId: card.id, cardFront: card.front, chars: text.length, voice });
  res.set({ 'Content-Type': 'audio/mpeg', 'Content-Length': String(mp3.length), 'Cache-Control': 'private, max-age=31536000, immutable' });
  res.send(mp3);
}));

app.post('/api/cards/:id/viewed', wrap((req, res) => { store.log('explain_viewed', { cardId: req.params.id }); res.json({ ok: true }); }));
// She pressed "new card" without grading: worth knowing which cards get skipped.
app.post('/api/cards/:id/skipped', wrap((req, res) => { store.log('card_skipped', { cardId: req.params.id }); res.json({ ok: true }); }));
// The learner thinks the explanation is wrong: log it and rewrite it carefully.
app.post('/api/cards/:id/explain/flag', wrap(async (req, res) => {
  store.log('explain_flagged', { cardId: req.params.id });
  res.json(await explain.explain(req.params.id, { force: true, flagged: true }));
}));

// In-the-moment chat about a card; filed into the learner model when done.
app.get('/api/chat/:id', wrap((req, res) => res.json(chat.chatView(req.params.id))));
app.post('/api/chat/start', wrap((req, res) => res.json(chat.startChat(req.body?.cardId, req.body?.trigger, req.body?.priorChatId, req.body?.story || null))));
app.post('/api/chat/:id/message', wrap(async (req, res) => res.json(await chat.sendMessage(req.params.id, req.body?.text, { suggested: !!req.body?.suggested }))));
app.post('/api/chat/:id/file', wrap(async (req, res) => res.json(await chat.fileChat(req.params.id))));
app.post('/api/chat/:id/discard', wrap((req, res) => res.json(chat.discardChat(req.params.id))));
// "Based on this, I'll keep…" under a reply: she keeps it or discards it. Grading the card keeps what she left open.
app.patch('/api/chat/:id/followup/:fid', wrap((req, res) => res.json(chat.editFollowUp(req.params.id, req.params.fid, req.body || {}))));
app.post('/api/chat/:id/followup/:fid/:decision', wrap((req, res) => res.json(chat.decideFollowUp(req.params.id, req.params.fid, req.params.decision === 'keep' ? 'keep' : 'discard'))));

// Stories written from the cards she has reviewed. Each marked word carries
// its card, so the page can define it on hover and open a chat about it.
app.get('/api/stories', wrap((req, res) => res.json({ stories: story.listStories(), available: story.available() })));
app.post('/api/stories', wrap(async (req, res) => res.json(await story.writeStory())));
app.get('/api/stories/:id', wrap((req, res) => res.json(story.getStory(req.params.id))));
app.post('/api/stories/:id/save', wrap((req, res) => res.json(story.saveStory(req.params.id))));
app.delete('/api/stories/:id', wrap((req, res) => res.json(story.removeStory(req.params.id))));
// One line of a story read aloud (or its title): the same voice and cache as the cards. No key → 404 and the page uses the browser's voice.
app.get('/api/stories/:id/audio/:line', wrap(async (req, res) => {
  if (!tts.enabled()) { res.status(404); return res.json({ error: 'No speech key configured.' }); }
  const mp3 = await story.lineSpeech(req.params.id, req.params.line);
  res.set({ 'Content-Type': 'audio/mpeg', 'Content-Length': String(mp3.length), 'Cache-Control': 'private, max-age=31536000, immutable' });
  res.send(mp3);
}));
// Onto her cards only if she wants it: a sentence as it stands, a word (body.word) the tutor turns into a card, or a few
// highlighted words (body.word with body.phrase) kept as they stand. DELETE switches it off again.
app.post('/api/stories/:id/cards', wrap(async (req, res) => res.json({ ...(await story.addCard(req.params.id, { line: req.body?.line, word: req.body?.word, phrase: req.body?.phrase === true })), stats: await stats() })));
app.delete('/api/stories/:id/cards/:cardId', wrap(async (req, res) => res.json({ ...story.removeCard(req.params.id, req.params.cardId), stats: await stats() })));

app.get('/api/context', wrap((req, res) => res.json(loop.listContext())));
app.put('/api/context', wrap((req, res) => res.json(loop.setContext(req.body?.items))));

app.get('/api/beliefs', wrap((req, res) => res.json(loop.listBeliefs())));
app.post('/api/beliefs', wrap(async (req, res) => res.json(await loop.createBelief(req.body || {}))));
app.patch('/api/beliefs/:id', wrap((req, res) => res.json(loop.updateBelief(req.params.id, req.body || {}))));
app.post('/api/beliefs/:id/not-yet', wrap((req, res) => res.json(loop.declineResolve(req.params.id))));
app.delete('/api/beliefs/:id', wrap((req, res) => { loop.deleteBelief(req.params.id); res.json({ ok: true }); }));

app.get('/api/practice', wrap((req, res) => res.json(loop.listPractice())));
app.post('/api/practice/proactive', wrap(async (req, res) => res.json({ set: await loop.proactive() })));
app.post('/api/practice/generate', wrap(async (req, res) => res.json(await loop.generatePractice(req.body.beliefId))));
// Saved, on Review (lib/loop.js): her answer to the list of cards the tutor saved, its undo, and "she saw it and went on".
// Registered ahead of /api/practice/:id/:decision, which would otherwise take them for a set called "saved".
app.post('/api/practice/saved/decide', wrap(async (req, res) => res.json({ ...loop.decideSaved(req.body || {}), stats: await stats() })));
app.post('/api/practice/saved/undo', wrap(async (req, res) => res.json({ ...loop.undoSaved(req.body || {}), stats: await stats() })));
app.post('/api/practice/saved/offered', wrap((req, res) => res.json(loop.offeredSaved(req.body || {}))));
app.post('/api/practice/shelve-untouched', wrap(async (req, res) => res.json({ ...loop.shelveUntouched(), stats: await stats() })));
app.post('/api/practice/:id/:decision', wrap((req, res) => res.json(loop.decidePractice(req.params.id, ['accept', 'later'].includes(req.params.decision) ? req.params.decision : 'dismiss'))));

// Undo of an "Add" on Focus: the set is saved again and waiting for her yes, as it was before she pressed it.
app.post('/api/practice/:id/later/undo', wrap((req, res) => res.json(loop.decidePractice(req.params.id, 'later', { asking: true }))));

// ---------- exercises the learner asked for (lib/plugins.js) ----------
// Songs: lyrics in, one card per word out, walked in order as a review mode.
app.get('/api/songs', wrap((req, res) => res.json({ songs: songs.list() })));
app.post('/api/songs', wrap(async (req, res) => res.json(await songs.addSong(req.body || {}))));
app.post('/api/songs/:id/build', wrap(async (req, res) => res.json(await songs.build(req.params.id))));
app.delete('/api/songs/:id', wrap((req, res) => res.json(songs.remove(req.params.id))));

app.get('/api/plugins', wrap(async (req, res) => res.json({ plugins: plugins.list(), library: await plugins.library() })));
app.post('/api/plugins', wrap(async (req, res) => res.json(await plugins.requestPlugin({ text: req.body?.text }))));
app.post('/api/plugins/library/:lid/adopt', wrap(async (req, res) => res.json(await plugins.adopt(req.params.lid))));
app.post('/api/plugins/:id/spec', wrap(async (req, res) => res.json(await plugins.reviseSpec(req.params.id, req.body?.feedback))));
app.post('/api/plugins/:id/build', wrap(async (req, res) => res.json(await plugins.build(req.params.id))));
app.post('/api/plugins/:id/revise', wrap(async (req, res) => res.json(await plugins.revise(req.params.id, req.body?.feedback))));
app.post('/api/plugins/:id/keep', wrap((req, res) => res.json(plugins.keep(req.params.id))));
app.post('/api/plugins/:id/discard', wrap((req, res) => res.json(plugins.discard(req.params.id))));
app.get('/api/plugins/:id/run', wrap((req, res) => res.json(plugins.run(req.params.id, { preview: req.query.preview === '1' }))));
app.post('/api/plugins/:id/event', wrap(async (req, res) => { const r = plugins.event(req.params.id, req.body || {}); res.json({ ...r, stats: await stats() }); }));
app.post('/api/plugins/:id/publish', wrap(async (req, res) => res.json(await plugins.publish(req.params.id, req.body?.author))));

app.get('/api/log', wrap(async (req, res) => res.json(await store.readLog(Number(req.query.limit) || 300))));

app.post('/api/reset', wrap(async (req, res) => { await store.reset(); res.json({ ok: true }); }));

if (require.main === module) {
  app.listen(PORT, () => console.log(`learning-loop → http://localhost:${PORT}  (model: ${MODEL}, store: ${store.USE_MONGO ? 'mongo' : 'file'}, profiles: ${profiles.enabled ? profiles.PROFILES.map((p) => p.id).join(', ') : 'off'})`));
}

module.exports = app;

});
