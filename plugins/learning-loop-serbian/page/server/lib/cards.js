// lib/cards.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/cards.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// Cards: import (CSV/TSV, Anki and DuoCards exports), grammar tagging, scheduling, review, export.

const { structured } = require('./llm');
const grammar = require('./grammar');
const store = require('./store');
const language = require('./language');
const L = () => language.current();
const explain = require('./explain');
const later = require('./later');

// ---------- parsing ----------

function parseDelimited(text, delimiter = null) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const delim = delimiter || (src.split('\n')[0].includes('\t') ? '\t' : ',');
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.map((r) => r.map((f) => f.trim())).filter((r) => r.some((f) => f));
}

// Columns: front, back, optional note, optional tags (space-separated grammar
// ids). With no header row: front, back, note. Tags supplied by hand skip the
// model tagger, which is how the seed deck loads without an API key.
function rowsToCards(rows, { skip = [] } = {}) {
  if (skip.length) rows = rows.map((r) => r.filter((_, i) => !skip.includes(i)));
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.toLowerCase());
  let fi = 0, bi = 1, ni = 2, ti = -1;
  let body = rows;
  if (head.includes('front') || head.includes('back')) {
    fi = head.indexOf('front'); bi = head.indexOf('back');
    ni = ['note', 'notes', 'hint'].map((k) => head.indexOf(k)).find((i) => i >= 0) ?? -1;
    ti = head.indexOf('tags');
    body = rows.slice(1);
  }
  return body
    .map((r) => ({
      front: r[fi] || '', back: r[bi] || '', note: ni >= 0 ? r[ni] || '' : '',
      tags: ti >= 0 ? (r[ti] || '').split(/[\s,]+/).filter((g) => grammar.byId[g]) : [],
    }))
    .filter((c) => c.front && c.back);
}

// ---------- tagging ----------

const tagSchema = () => ({
  type: 'object',
  additionalProperties: false,
  required: ['tags'],
  properties: {
    tags: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'grammar_points'],
        properties: {
          index: { type: 'integer', description: 'Index of the card in the list you were given.' },
          grammar_points: {
            type: 'array',
            items: { type: 'string', enum: grammar.ids },
            description: '1 to 3 grammar points this card actually exercises, most central first, never more than 3. Use "vocabulary" when the card is only about a word\'s meaning.',
          },
        },
      },
    },
  },
});

const tagSystem = () => `You tag ${L().name} flashcards with the grammar points they exercise, so that later diagnoses can point at a rule.

Use only these ids:
${grammar.promptList()}

Rules: 1 to 3 points per card, most central first. ${L().tagRules} Tag what the card tests, not everything it happens to contain.`;

async function tagCards(cards) {
  const out = cards.map((c) => ({ ...c, tags: [] }));
  for (let start = 0; start < out.length; start += 40) {
    const batch = out.slice(start, start + 40);
    const list = batch.map((c, i) => `${i}. ${c.front} → ${c.back}${c.note ? ` (${c.note})` : ''}`).join('\n');
    const res = await structured({ system: tagSystem(), user: `Cards:\n${list}`, schema: tagSchema(), effort: 'low' });
    for (const t of res.tags || []) {
      const card = batch[t.index];
      if (card) card.tags = t.grammar_points.filter((g) => grammar.byId[g]);
    }
  }
  return out;
}

// ---------- what other apps export ----------

// Anki (File → Export → "Notes in Plain Text") writes a few `#key:value`
// lines first: the separator, whether fields carry HTML, and which columns
// hold the note type, deck, tags and GUID. Everything else is one note per
// line, fields in note-type order, so the first two left are front and back
// and the next is the note. DuoCards exports `front,back,hint` with a header,
// which rowsToCards already reads. Anything else is plain front,back[,note].
const ANKI_SEPARATORS = { tab: '\t', comma: ',', semicolon: ';', space: ' ', pipe: '|', colon: ':' };

function readDirectives(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const meta = { delimiter: null, html: false, skip: [], anki: false };
  let i = 0;
  for (; i < lines.length && /^#\w[\w ]*:/.test(lines[i]); i++) {
    const m = lines[i].match(/^#([\w ]+):(.*)$/);
    const key = m[1].trim().toLowerCase(), val = m[2].trim();
    meta.anki = true;
    if (key === 'separator') meta.delimiter = ANKI_SEPARATORS[val.toLowerCase()] || (val.length === 1 ? val : null);
    else if (key === 'html') meta.html = val.toLowerCase() === 'true';
    else if (/ column$/.test(key) && /^\d+$/.test(val)) meta.skip.push(Number(val) - 1);   // 1-based in the file
  }
  return { meta, body: lines.slice(i).join('\n') };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
// A field as Anki shows it, not as it stores it: no tags, media or cloze
// markup, entities decoded, line breaks kept as " / " so a card stays one line.
function cleanField(s) {
  return String(s || '')
    .replace(/\[sound:[^\]]*\]/g, ' ')
    .replace(/<img[^>]*>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li)>/gi, ' / ')
    .replace(/<[^>]+>/g, '')
    .replace(/\{\{c\d+::([^:}]*)(?:::[^}]*)?\}\}/g, '$1')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, code) => {
      if (code[0] === '#') { const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1)); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
      return ENTITIES[code.toLowerCase()] ?? m;
    })
    .replace(/\s*\/\s*(\/\s*)+/g, ' / ')
    .replace(/^(\s*\/)+|(\/\s*)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// The cards in a pasted or uploaded export, and which app wrote it.
function parseImport(text) {
  const { meta, body } = readDirectives(text);
  const rows = parseDelimited(body, meta.delimiter);
  let cards = rowsToCards(rows, { skip: meta.skip });
  const head = (rows[0] || []).map((h) => h.toLowerCase());
  const format = meta.anki ? 'anki' : head.includes('front') && head.includes('hint') ? 'duocards' : 'plain';
  const html = meta.html || /<\w+[^>]*>|&\w+;|\[sound:/.test(body);
  if (html) cards = cards.map((c) => ({ ...c, front: cleanField(c.front), back: cleanField(c.back), note: cleanField(c.note) })).filter((c) => c.front && c.back);
  return { cards, format };
}

// Two fronts are the same card when they differ only in case, spacing or the
// punctuation around them; a card is also already there when the deck has it
// the other way round (the export's front is a back here with the same back as front).
const keyOf = (s) => cleanField(s).normalize('NFC').toLowerCase().replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '').replace(/\s+/g, ' ');
function splitByKnown(parsed, existingCards) {
  const fronts = new Set(existingCards.map((c) => keyOf(c.front)));
  const pairs = new Set(existingCards.map((c) => `${keyOf(c.front)}\u0000${keyOf(c.back)}`));
  const seen = new Set();
  const fresh = [], duplicates = [];
  for (const c of parsed) {
    const f = keyOf(c.front), b = keyOf(c.back);
    if (!f || !b) continue;
    if (fronts.has(f) || pairs.has(`${b}\u0000${f}`) || seen.has(f)) duplicates.push(c);
    else { seen.add(f); fresh.push(c); }
  }
  return { fresh, duplicates };
}

// An export may run English → ${language}; this deck reads the other way.
// Ask the language's own detector which side of each card is the target
// language; when most say the back, the learner is offered a swap.
function looksSwapped(cards, existingCards) {
  const det = L().detector;
  const dict = det.dictionary(existingCards);
  let front = 0, back = 0;
  for (const c of cards.slice(0, 60)) {
    const side = det.targetSide(c, dict);
    if (side === 'front') front++; else if (side === 'back') back++;
  }
  return back > front && back >= 3;
}
const swapSides = (cards) => cards.map((c) => ({ ...c, front: c.back, back: c.front }));
const SOURCE_OF = { anki: 'anki-export', duocards: 'duocards-export' };

// What an import would do, without doing it: the Cards tab shows this before
// the learner confirms a file.
function previewImport(text, { swap = false } = {}) {
  const { cards: parsedRaw, format } = parseImport(text);
  if (!parsedRaw.length) throw new Error('No cards found. Expected front,back[,note] per line, or an Anki or DuoCards export.');
  const st = store.load();
  const suggestSwap = !swap && looksSwapped(parsedRaw, st.cards);
  const parsed = swap ? swapSides(parsedRaw) : parsedRaw;
  const { fresh, duplicates } = splitByKnown(parsed, st.cards);
  return {
    format, total: parsedRaw.length, fresh: fresh.length, duplicates: duplicates.length, suggestSwap,
    sample: fresh.slice(0, 6).map((c) => ({ front: c.front, back: c.back, note: c.note })),
    duplicateSample: duplicates.slice(0, 3).map((c) => c.front),
  };
}

// ---------- import / export ----------

const EXPLAIN_AHEAD_IMPORT = 60;

async function importText(text, { source = 'import', skipModel = false, swap = false } = {}) {
  const { cards: parsedRaw, format } = parseImport(text);
  if (!parsedRaw.length) throw new Error('No cards found. Expected front,back[,note] per line, or an Anki or DuoCards export.');
  if (source === 'import' && SOURCE_OF[format]) source = SOURCE_OF[format];
  const parsed = swap ? swapSides(parsedRaw) : parsedRaw;
  const st = store.load();
  const { fresh } = splitByKnown(parsed, st.cards);
  const needTags = fresh.filter((c) => !c.tags.length);
  let warning = null;
  fresh.forEach((c) => (c.tagSource = c.tags.length ? 'hand' : null));
  if (needTags.length) {
    // Heuristics first so the import is instant and never blocked. The model
    // pass is optional and can be re-run later via retagWithModel().
    needTags.forEach((c) => { c.tags = L().heuristics(c); c.tagSource = 'heuristic'; });
    if (needTags.length <= 60 && !skipModel) {
      try {
        const tagged = await tagCards(needTags);
        tagged.forEach((t, i) => { if (t.tags.length) { needTags[i].tags = t.tags; needTags[i].tagSource = 'model'; } });
      } catch (e) {
        warning = `Tagged by rules only (model unavailable: ${e.message})`;
        store.log('tagging_failed', { count: needTags.length, error: e.message });
      }
    } else if (needTags.length > 60) {
      warning = `${needTags.length} cards tagged by rules. Use "Re-tag with model" for a model pass.`;
    }
  }
  const tagged = fresh;
  const cards = tagged.map((c) => ({
    id: store.newId(),
    front: c.front, back: c.back, note: c.note, tags: c.tags, tagSource: c.tagSource,
    source, beliefId: null,
    reviews: 0, lapses: 0, streak: 0, lastResult: null, lastReviewedAt: null,
    createdAt: store.now(),
  }));
  st.cards.push(...cards);
  store.save();
  store.log('import', { count: cards.length, skipped: parsed.length - fresh.length, source });
  // A handful of pasted cards get their explanations written now; a whole deck waits for each card's first reveal.
  if (!skipModel && cards.length <= EXPLAIN_AHEAD_IMPORT) explain.warm(cards.map((c) => c.id));
  return { added: cards.length, skipped: parsed.length - fresh.length, warning };
}

function exportTsv() {
  const st = store.load();
  return st.cards.map((c) => [c.front, c.back + (c.note ? `<br><i>${c.note}</i>` : ''), c.tags.join(' ')].join('\t')).join('\n');
}

// DuoCards import format: front,back,hint. Practice cards only by default,
// since those are the ones the learner does not already have in the app.
function exportDuoCsv({ onlyPractice = true } = {}) {
  const st = store.load();
  const q = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
  const rows = st.cards.filter((c) => !onlyPractice || c.source === 'practice');
  return ['front,back,hint', ...rows.map((c) => [q(c.front), q(c.back), q(c.note)].join(','))].join('\n');
}

// Model pass over cards that were tagged by rules or not at all.
async function retagWithModel() {
  const st = store.load();
  const targets = st.cards.filter((c) => c.tagSource !== 'model' && c.tagSource !== 'hand');
  if (!targets.length) return { retagged: 0 };
  const tagged = await tagCards(targets.map((c) => ({ front: c.front, back: c.back, note: c.note })));
  let n = 0;
  tagged.forEach((t, i) => { if (t.tags.length) { targets[i].tags = t.tags; targets[i].tagSource = 'model'; n++; } });
  store.save();
  store.log('retag', { count: n });
  return { retagged: n };
}

// ---------- scheduling ----------


const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const RELEARN_MS = 10 * MINUTE;
const INTERVAL_DAYS = [1, 3, 7, 14, 30, 60, 120];   // by streak after a correct answer
const RECENT_WINDOW = 4;                             // the last N graded cards are never dealt again at once
// The counter on the Review tab is a daily quota, not the scheduler's backlog:
// she owes 15 correct answers a day. Every card she gets right takes one off;
// a miss leaves it where it was. Resets at midnight where she is (the server
// runs in UTC), so "today" is read in her timezone.
const DAILY_DUE = 15;
// Practice sets have a quota of their own: ten right answers a day on the tutor's cards, in any mode.
const PRACTICE_DAILY = 10;
const DAY_TZ = process.env.LEARNER_TZ || 'America/New_York';

const intervalFor = (streak) => INTERVAL_DAYS[Math.min(Math.max(streak, 1), INTERVAL_DAYS.length) - 1] * DAY;
// A practice card whose note the tutor has marked done is mastered: it stays
// in the deck but comes round half as often.
const intervalOf = (c) => intervalFor(c.streak) * (c.mastered ? 2 : 1);

// When a card is next due, in ms. Cards reviewed before due dates existed get
// one from their last review and streak; unseen cards have none.
function dueOf(c) {
  if (c.dueAt) return Date.parse(c.dueAt);
  if (!c.lastReviewedAt) return null;
  const last = Date.parse(c.lastReviewedAt);
  return c.lastResult === 'missed' ? last + RELEARN_MS : last + intervalOf(c);
}

const seenAt = (c) => (c.lastReviewedAt ? Date.parse(c.lastReviewedAt) : 0);

// Midnight today in her timezone, in ms since the epoch.
function dayStart(now, tz = DAY_TZ) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date(now));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const sinceMidnight = (((+p.hour) % 24) * 3600 + (+p.minute) * 60 + (+p.second)) * 1000 + (now % 1000);
  return now - sinceMidnight;
}
// How many cards she has got right since midnight, in any mode.
const gotToday = (st, now) => st.reviews.filter((r) => r.result === 'got' && Date.parse(r.at) >= dayStart(now)).length;
// ...and how many of those were practice cards. Review records before 2026-10-20 carry no source, so look the card up.
function gotTodayPractice(st, now) {
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  const since = dayStart(now);
  return st.reviews.filter((r) => r.result === 'got' && Date.parse(r.at) >= since && (r.source || byId.get(r.cardId)?.source) === 'practice').length;
}

// First card in `ordered` that is neither excluded nor one of the last few
// graded; failing that, the first not excluded. A drill with one card left
// deals it again (repeat), rather than ending before she has cleared it.
function pickFrom(ordered, excluded, recent, { repeat = false } = {}) {
  return ordered.find((c) => !excluded.has(c.id) && !recent.includes(c.id)) || ordered.find((c) => !excluded.has(c.id)) || (repeat ? ordered[0] : null) || null;
}

// Spaced repetition: relearning first (she just missed it and it is due), then
// the most overdue, then unseen cards in deck order. Nothing due and nothing
// new: the card due soonest, ahead of schedule.
// `hers` (save for later, lib/later.js): among the unseen, the cards she put
// in herself come first, newest first; the rest keep deck order.
function srsOrder(pool, now, hers = null) {
  const due = pool.filter((c) => dueOf(c) !== null && dueOf(c) <= now)
    .sort((a, b) => (b.lastResult === 'missed') - (a.lastResult === 'missed') || dueOf(a) - dueOf(b));
  let unseen = pool.filter((c) => dueOf(c) === null);
  if (hers) unseen = [...unseen.filter(hers).sort((a, b) => later.wantedAt(b) - later.wantedAt(a)), ...unseen.filter((c) => !hers(c))];
  const ahead = pool.filter((c) => dueOf(c) !== null && dueOf(c) > now).sort((a, b) => dueOf(a) - dueOf(b));
  return [...due, ...unseen, ...ahead];
}

// Recently missed: every card she got wrong today (since midnight where she
// is), in any mode. The mode deals the ones she has not since got right,
// most-missed first; one right answer clears a card and the scheduler brings
// it back on its own. When today is clean, the last week's misses instead.
function missedPool(st, now = Date.now()) {
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  for (const [window, since] of [['today', dayStart(now)], ['this week', now - 7 * DAY]]) {
    const misses = {};
    for (const r of st.reviews) if (r.result === 'missed' && Date.parse(r.at) >= since) misses[r.cardId] = (misses[r.cardId] || 0) + 1;
    const all = Object.keys(misses).map((id) => byId.get(id)).filter(Boolean);
    const cards = all.filter((c) => c.lastResult === 'missed')
      .sort((a, b) => misses[b.id] - misses[a.id] || seenAt(a) - seenAt(b));
    if (all.length) return { cards, missed: all.length, window };
  }
  return { cards: [], missed: 0, window: 'today' };
}

// What each mode has to offer right now, for the chooser on the Review tab.
function modeCounts() {
  const st = store.load();
  const now = Date.now();
  const missed = missedPool(st, now);
  const practice = st.cards.filter((c) => c.source === 'practice');
  return {
    srs: { due: Math.max(0, DAILY_DUE - gotToday(st, now)), goal: DAILY_DUE, done: gotToday(st, now), unseen: st.cards.filter((c) => dueOf(c) === null).length },
    practice: { cards: practice.length, sets: new Set(practice.map((c) => c.practiceSetId)).size, due: Math.max(0, PRACTICE_DAILY - gotTodayPractice(st, now)), goal: PRACTICE_DAILY, done: gotTodayPractice(st, now) },
    missed: { cards: missed.missed, left: missed.cards.length, window: missed.window },
  };
}

function nextCard(excludeId = null, setId = null, mode = 'srs') {
  const st = store.load();
  const now = Date.now();
  const excluded = new Set(String(excludeId || '').split(',').filter(Boolean));
  const recent = st.reviews.slice(-RECENT_WINDOW).map((r) => r.cardId);
  if (setId) {
    const own = st.cards.filter((c) => c.practiceSetId === setId);
    const fresh = own.filter((c) => !excluded.has(c.id));
    return (fresh.length ? fresh : own).sort((a, b) => seenAt(a) - seenAt(b))[0] || null;
  }
  // Where save-for-later is on, what she put in herself is new before anything else is.
  const setsById = new Map(st.practice.map((p) => [p.id, p]));
  const hers = later.on() ? (c) => later.wanted(c, setsById) : null;
  if (mode === 'practice') {
    const pool = st.cards.filter((c) => c.source === 'practice');
    return pickFrom(srsOrder(pool, now, hers), excluded, recent, { repeat: true });
  }
  if (mode === 'missed') {
    return pickFrom(missedPool(st, now).cards, excluded, recent, { repeat: true });
  }
  const pool = st.cards;
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  // Her own new cards first: the newest she added, at most one in three, so
  // what she just asked for is what she sees and it still never takes over.
  if (hers) {
    const mine = pool.filter((c) => c.reviews === 0 && !excluded.has(c.id) && hers(c)).sort((a, b) => later.wantedAt(b) - later.wantedAt(a));
    const lastTwoHers = st.reviews.slice(-2).filter((r) => { const c = byId.get(r.cardId); return c && hers(c); }).length;
    if (mine.length && lastTwoHers < 1) return mine[0];
  }
  // New practice cards join the rotation one at a time, at most one in three,
  // so a fresh set never takes over the session.
  const practiceNew = pool.filter((c) => c.source === 'practice' && c.reviews === 0 && !excluded.has(c.id) && !(hers && hers(c)));
  const lastTwoPractice = st.reviews.slice(-2).filter((r) => byId.get(r.cardId)?.source === 'practice').length;
  if (practiceNew.length && lastTwoPractice < 1) return practiceNew[0];
  // Deck order among the unseen here: her own new cards are paced above, not dealt back to back.
  return pickFrom(srsOrder(pool, now), excluded, recent);
}

// via: 'review' from the deck, or 'plugin' when an exercise the learner asked
// for graded one of her cards. A plugin answer counts like a review for the
// learner model (lapses, streaks, missed pool, belief resolution) but does not
// move when the card next comes due; the exercise is extra, not the schedule.
function review(cardId, result, { via = 'review', pluginId = null } = {}) {
  const st = store.load();
  const card = st.cards.find((c) => c.id === cardId);
  if (!card) throw new Error('Unknown card.');
  if (!['got', 'missed'].includes(result)) throw new Error('result must be got|missed');
  card.reviews += 1;
  card.lastResult = result;
  card.lastReviewedAt = store.now();
  if (result === 'missed') { card.lapses += 1; card.streak = 0; } else card.streak += 1;
  const at = Date.parse(card.lastReviewedAt);
  if (via !== 'plugin') card.dueAt = new Date(result === 'missed' ? at + RELEARN_MS : at + intervalOf(card)).toISOString();
  st.reviews.push({ cardId, result, at: card.lastReviewedAt, tags: card.tags, beliefId: card.beliefId, source: card.source, ...(via === 'plugin' ? { via, pluginId } : {}) });
  if (st.reviews.length > 5000) st.reviews = st.reviews.slice(-5000);
  store.save();
  store.log('review', { cardId, result, tags: card.tags, source: card.source, beliefId: card.beliefId, dueAt: card.dueAt, via, pluginId });
  return card;
}

// The tutor marked a note done: its cards are mastered from now on, and each
// one's next appearance moves out to what the doubled interval would give it,
// so the set stops dominating the deck without leaving it.
function masterCards(st, ids, now = Date.now()) {
  for (const c of st.cards) {
    if (!ids.has(c.id)) continue;
    c.mastered = new Date(now).toISOString();
    if (c.lastResult === 'got') c.dueAt = new Date(Math.max(dueOf(c) || 0, now + intervalOf(c))).toISOString();
  }
}

// ---------- editing ----------
//
// One path for every correction to a card, wherever it comes from: the Cards
// tab, the pencil on a revealed card, or the tutor in a chat (via). What the
// learner reads (front, back, note, tags) and the stored explanation can
// change; review history cannot. The old values stay on the card (the last 20
// edits) and go to the event log, so a bad edit can be reversed.

// What a tutor-made card's "tests" line says, for every prompt that writes one
// (practice for a belief, a filed chat's set, the chat's card tools, the backfill
// script): the fact the card rests on, then what on this card shows it.
const testsDesc = () => `One sentence, max 25 words, plain English, read before the explanation: the fact this card rests on, then the thing on this card that shows it. Like "Some words have odd plurals because they came from German, so the plural of X is Y." ${L().testsExamples} Not a hint, not the learner's mistake restated; every ${L().name} word carries its English meaning.`;

const EDITABLE = ['front', 'back', 'note'];
const LIMITS = { front: 200, back: 300, note: 200 };

function editCard(cardId, patch = {}, { via = 'hand', chatId = null, reason = '' } = {}) {
  const st = store.load();
  const card = st.cards.find((c) => c.id === cardId);
  if (!card) throw new Error('Unknown card.');
  const before = {}, after = {};
  for (const k of EDITABLE) {
    if (patch[k] === undefined || patch[k] === null) continue;
    const v = String(patch[k]).replace(/\s+/g, ' ').trim().slice(0, LIMITS[k]);
    if (k !== 'note' && !v) throw new Error(`The ${k} cannot be empty.`);
    if (v !== (card[k] || '')) { before[k] = card[k] || ''; after[k] = v; }
  }
  if (Array.isArray(patch.tags)) {
    const tags = [...new Set(patch.tags.map(String).filter((t) => grammar.byId[t]))].slice(0, 3);
    if (!tags.length) throw new Error('Pick at least one grammar point.');
    if (JSON.stringify(tags) !== JSON.stringify(card.tags || [])) { before.tags = card.tags || []; after.tags = tags; }
  }
  if (patch.explanation !== undefined) {
    const text = patch.explanation === null ? '' : String(patch.explanation).trim().slice(0, 8000);
    if (text !== (card.explanation?.text || '')) { before.explanation = card.explanation?.text || ''; after.explanation = text; }
  }
  if (!Object.keys(after).length) return { card, changed: [], before: {} };
  if (after.front && st.cards.some((c) => c.id !== card.id && c.front.toLowerCase() === after.front.toLowerCase())) throw new Error('Another card already has that front.');

  const textChanged = EDITABLE.some((k) => after[k] !== undefined);
  for (const k of EDITABLE) if (after[k] !== undefined) card[k] = after[k];
  if (after.tags) { card.tags = after.tags; card.tagSource = 'hand'; }
  if (after.explanation !== undefined) {
    if (after.explanation) card.explanation = { text: after.explanation, at: store.now(), model: via === 'chat' ? 'tutor-chat' : 'hand' };
    else delete card.explanation;
  } else if (card.explanation && textChanged) {
    // Written for the old wording: the tutor rewrites it (lib/explain.js), starting now, or at the next reveal if that does not finish.
    card.explanation.stale = { at: store.now(), fields: EDITABLE.filter((k) => after[k] !== undefined) };
    explain.warm([card.id]);
  }
  card.editedAt = store.now();
  card.edits = [...(card.edits || []), { at: card.editedAt, via, chatId, reason: String(reason || '').slice(0, 200), before }].slice(-20);

  if (textChanged) {
    // The same words live in two other places: the set the card was written from, and the label on chats about it.
    const set = card.practiceSetId && st.practice.find((p) => p.id === card.practiceSetId);
    const tpl = set && set.cards.find((c) => c.front === (before.front ?? card.front) && c.back === (before.back ?? card.back));
    if (tpl) { Object.assign(tpl, { front: card.front, back: card.back, note: card.note }); set.updatedAt = card.editedAt; }
    if (after.front !== undefined) for (const ch of Object.values(st.chats || {})) if (ch.cardId === card.id) ch.cardFront = card.front;
  }
  store.save();
  store.log('card_edited', { cardId: card.id, via, chatId, reason: String(reason || '').slice(0, 200), before, after });
  return { card, changed: Object.keys(after), before };
}

// One card, written by hand (the New card sheet), by the tutor in a chat (the
// create_card tool), or switched on from a story she is reading (a word or a
// sentence, lib/story.js). Same limits as editCard; a front already in the deck
// is refused rather than duplicated. With no grammar points given, the rules in
// lib/heuristics.js tag it, like an import does.
function createCard(input = {}, { via = 'hand', chatId = null, storyId = null, reason = '' } = {}) {
  const st = store.load();
  const card = { id: store.newId() };
  for (const k of EDITABLE) {
    const v = String(input[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, LIMITS[k]);
    if (k !== 'note' && !v) throw new Error(`The ${k} cannot be empty.`);
    card[k] = v;
  }
  const dup = st.cards.find((c) => c.front.toLowerCase() === card.front.toLowerCase());
  if (dup) throw new Error(`"${dup.front}" is already in the deck (back: ${dup.back}).`);
  const tags = Array.isArray(input.tags) ? [...new Set(input.tags.map(String).filter((t) => grammar.byId[t]))].slice(0, 3) : [];
  if (tags.length) { card.tags = tags; card.tagSource = via === 'hand' ? 'hand' : 'model'; }
  else { card.tags = L().heuristics(card); card.tagSource = 'heuristic'; }
  // What this one card checks, from the tutor (create_card): shown ahead of the explanation.
  const tests = via === 'chat' ? String(input.tests ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  if (tests) card.tests = tests;
  Object.assign(card, {
    source: via === 'chat' ? 'chat' : via === 'story' ? 'story' : 'hand', beliefId: null,
    reviews: 0, lapses: 0, streak: 0, lastResult: null, lastReviewedAt: null,
    createdAt: store.now(), createdBy: { via, chatId, ...(storyId ? { storyId } : {}), reason: String(reason || '').slice(0, 200) },
  });
  if (later.on()) card.wantedAt = card.createdAt;   // she asked for it or wrote it: dealt ahead of the rest that is new

  st.cards.push(card);
  store.save();
  explain.warm([card.id]);   // its explanation is being written by the time she finds the card
  store.log('card_created', { cardId: card.id, via, chatId, reason: card.createdBy.reason, front: card.front, back: card.back, note: card.note, tags: card.tags, tagSource: card.tagSource });
  return { card };
}

// Gone from the deck for good (tombstoned, so a stale instance cannot merge it
// back). Its reviews stay in the history; the log keeps what it said.
function deleteCard(cardId, { via = 'hand' } = {}) {
  const st = store.load();
  const i = st.cards.findIndex((c) => c.id === cardId);
  if (i < 0) throw new Error('Unknown card.');
  const [card] = st.cards.splice(i, 1);
  store.tombstone(card.id);
  store.save();
  store.log('card_deleted', { cardId: card.id, front: card.front, back: card.back, note: card.note || '', tags: card.tags, source: card.source, via });
  return { ok: true, card };
}

module.exports = { testsDesc, get TESTS_DESC() { return testsDesc(); }, masterCards, createCard, editCard, deleteCard, parseDelimited, rowsToCards, parseImport, cleanField, previewImport, importText, exportTsv, exportDuoCsv, retagWithModel, nextCard, review, modeCounts, dueOf, dayStart, DAILY_DUE, PRACTICE_DAILY };

});
