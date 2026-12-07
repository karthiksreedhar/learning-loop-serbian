// lib/songs.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/songs.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// Songs: lyrics she pastes become cards, one per line, in the order the lines
// are sung, so she can walk a song she likes from its first line to its last.
// Reviewing a song's cards is a review mode (song:<id>) like the kept
// exercises; a card graded there is a review like any other.
//
//   paste lyrics  →  lines (distinct, first-appearance order; a chorus is one set of cards)
//     →  a line already in the deck reuses that card
//     →  the rest are translated by the model, with the whole song for context
//     →  one card each: front = the line as sung, back = its meaning,
//        hint = one thing worth noticing in it (a form, an idiom), if any
//
// An English song works the same way, the other way round: the card's front
// is the Serbian for the English line, its back the English line as sung, so
// every card in the deck still reads Serbian → English (the explanation, the
// chat and the spoken front all assume that). The language is detected from
// the words, and she can say which it is instead.
//
// The explanation under a revealed card glosses the words of the line, so
// the word-by-word detail is a tap away without a card per word.
//
// A song whose translation failed (no model, a network error) is kept as
// `pending` with the error, and can be built again; no half-made song.
//
// Songs made before 2026-11-04 carried one card per word (`words`); they still
// walk that way. `items(song)` reads either.

const { structured } = require('./llm');
const store = require('./store');
const language = require('./language');
const L = () => language.current();
const explain = require('./explain');

const MAX_LYRICS = 8000;
const MAX_LINES = 200;
const MAX_SONGS = 40;
const BATCH = 60;

// ---------- lines ----------

// The lines of the song, with stage directions like "[Refren]" or "(x2)"
// dropped and a trailing "(x2)" or "x2" taken off a line, and the distinct
// ones in the order they first appear. Two lines that differ only in
// punctuation or case are one card.
const lineKey = (l) => l.toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
function splitLines(lyrics) {
  const lines = String(lyrics || '').replace(/\r\n?/g, '\n').split('\n')
    .map((l) => l.trim().replace(/\s*(?:\(\s*x\s*\d+\s*\)|x\s*\d+)\s*$/i, '').trim())
    .filter((l) => l && !/^[\[(].*[\])]$/.test(l) && /\p{L}/u.test(l));
  const items = [];
  const seen = new Set();
  lines.forEach((text, li) => {
    const key = lineKey(text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push({ key, text, line: li, cardId: null });
  });
  return { lines, items };
}
// The sequence of a song: its lines, or, for a song made before lines, its words.
const items = (song) => song.items || song.words || [];
const unit = (song) => (song.items ? 'line' : 'word');

// Which language the lyrics are in: the commonest words on each side, plus
// Serbian diacritics, which English never has.
const EN_WORDS = new Set(['the', 'and', 'you', 'i', 'a', 'to', 'of', 'my', 'in', 'it', 'me', 'your', 'is', 'that', 'on', 'we', 'be', 'all', 'with', 'for', 'love', 'oh', 'but', 'so', 'not', 'this', 'are', 'was', 'what', 'like', 'just', 'know', 'when', "i'm", "don't", "it's", 'never', 'can', 'will', 'baby', 'yeah']);
const SR_WORDS = new Set(['je', 'da', 'ne', 'se', 'i', 'u', 'na', 'ja', 'ti', 'mi', 'što', 'sto', 'kad', 'ako', 'sam', 'si', 'su', 'smo', 'li', 'za', 'od', 'do', 'ima', 'nema', 'moj', 'moja', 'moje', 'tvoj', 'tvoja', 'sve', 'samo', 'još', 'jos', 'al', "al'", 'a', 'o', 'te', 'me', 'ga', 'ih', 'ćeš', 'ću', 'bih', 'bi', 'nije', 'jer', 'ali', 'ovo', 'to', 'tu', 'tamo', 'srce', 'ljubav', 'noć', 'noc', 'dan', 'oči', 'oci']);
// 'sr' is the learner's language, whichever it is (the key predates the other languages); a line in kana, kanji or Devanagari, or a letter only Vietnamese writes, settles it.
function detectLang(lines) {
  if (/[\u3040-\u30ff\u3400-\u9fff\u0900-\u097f]|[ăơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(lines.join(' '))) return 'sr';
  let en = 0, sr = 0;
  for (const raw of lines.join(' ').toLowerCase().split(/\s+/)) {
    const w = raw.replace(/[’‘]/g, "'").replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '');
    if (!w) continue;
    if (/[čćžšđ]/.test(w)) sr += 2;
    if (EN_WORDS.has(w)) en += 1;
    if (SR_WORDS.has(w)) sr += 1;
  }
  return en > sr ? 'en' : 'sr';
}

// ---------- translating ----------

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['lines'],
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'front', 'meaning', 'note', 'skip'],
        properties: {
          index: { type: 'integer', description: 'The number of the line in the list you were given.' },
          front: { type: 'string', description: 'The side of the card in the language the learner is learning, as the instructions say. Empty when skip is true.' },
          meaning: { type: 'string', description: 'The English side of the card, as the instructions say. Empty when skip is true.' },
          note: { type: 'string', description: 'At most one short hint for the back of the card: the one form, word or idiom in this line worth noticing, with its meaning, e.g. "kući = home(wards): dative of direction". Empty when nothing stands out.' },
          skip: { type: 'boolean', description: 'true only for a line that cannot be a card (pure vocalising like "la la la", a stage direction). Then no card is made for it.' },
        },
      },
    },
  },
};

const SYSTEM = () => ({
  sr: `You translate the lines of a ${L().name} song for an adult learner who is making one flashcard per line, in the order the lines are sung. The front of each card is the ${L().name} line, the back its English meaning.

For each numbered line: front = the line exactly as sung (keep the spelling and punctuation; ${L().script}). meaning = what the line says, in natural English, as close to the ${L().name} as English allows; a figure of speech is translated as a figure of speech, with the literal sense in parentheses when it would otherwise be lost ("you're my ground to stand on (lit. you are my earth)"). Song language is loose: ${L().songLoose}. note = at most one short hint, the one form, word or idiom in this line most worth noticing, with its meaning (e.g. ${L().songNoteExample}); empty when nothing stands out. skip = true only for a line with nothing to translate (la la la).

Never leave a line out. When you are not sure of a line, give the most likely reading and end the meaning with "?". No commentary beyond the fields.`,
  en: `You turn the lines of an English song into ${L().name} flashcards for an adult learner of ${L().name} (${L().songVariety}), one card per line, in the order the lines are sung. The front of each card is ${L().name}, the back English, like the rest of their deck.

For each numbered line: front = the line in natural, everyday ${L().name}, saying what the English line says (it need not fit the tune); keep it simple and correct rather than poetic. meaning = the English line exactly as sung. note = at most one short hint on the ${L().name}: the one form or idiom worth noticing, with its meaning (${L().songNoteExampleEn}); empty when nothing stands out. skip = true only for a line with nothing to translate (la la la).

Never leave a line out. When you are not sure, give the most likely ${L().name} and end the meaning with "?". No commentary beyond the fields.`,
});

async function translate(song, todo) {
  const out = new Map();
  for (let start = 0; start < todo.length; start += BATCH) {
    const batch = todo.slice(start, start + BATCH);
    const list = batch.map((it, i) => `${i}. ${it.text}`).join('\n');
    const user = `Song: ${song.title}${song.artist ? ` by ${song.artist}` : ''} (in ${song.lang === 'en' ? 'English' : L().name})\n\nThe whole song, for context:\n${song.lines.join('\n')}\n\nLines to translate (number. line):\n${list}`;
    const res = await structured({ system: SYSTEM()[song.lang] || SYSTEM().sr, user, schema: SCHEMA, effort: 'low' });
    for (const g of res.lines || []) {
      const it = batch[g.index];
      if (!it) continue;
      if (g.skip) out.set(it.key, { skip: true });
      else if (g.meaning) out.set(it.key, { front: String(g.front || it.text).trim() || it.text, meaning: String(g.meaning).trim(), note: String(g.note || '').trim() });
    }
  }
  return out;
}

// ---------- songs ----------

function getSong(st, id) {
  const song = (st.songs || []).find((s) => s.id === id);
  if (!song) throw new Error('Unknown song.');
  return song;
}

function list() {
  return (store.load().songs || []).map((s) => ({ ...s, items: items(s), unit: unit(s) }));
}

// A new song: saved at once with its lines, then built. A build that fails
// leaves the song pending with the reason, to be tried again.
async function addSong({ title, artist, lyrics, lang } = {}) {
  const st = store.load();
  st.songs = st.songs || [];
  if (st.songs.length >= MAX_SONGS) throw new Error(`That is ${MAX_SONGS} songs; remove one first.`);
  lyrics = String(lyrics || '').trim().slice(0, MAX_LYRICS);
  const { lines, items: seq } = splitLines(lyrics);
  if (!seq.length) throw new Error('Paste the lyrics first: one line of the song per line.');
  if (seq.length > MAX_LINES) throw new Error(`That is ${seq.length} different lines; a song here can have ${MAX_LINES}. Paste part of it.`);
  title = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || lines[0].slice(0, 60);
  artist = String(artist || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (st.songs.some((s) => s.title.toLowerCase() === title.toLowerCase() && s.artist.toLowerCase() === artist.toLowerCase())) throw new Error(`"${title}" is already here.`);
  lang = ['sr', 'en'].includes(lang) ? lang : detectLang(lines);
  const song = { id: store.newId(), title, artist, lang, lyrics, lines, items: seq, skipped: [], status: 'pending', error: null, created: 0, reused: 0, createdAt: store.now(), updatedAt: store.now() };
  st.songs.push(song);
  store.save();
  store.log('song_added', { songId: song.id, title, artist, lang, lines: lines.length, items: seq.length });
  return build(song.id);
}

// Give every line of the song a card: the deck's own card when the line is
// already in it, a new one translated by the model otherwise.
async function build(id) {
  const st = store.load();
  const song = getSong(st, id);
  const seq = items(song);
  const byFront = new Map(st.cards.map((c) => [c.front.toLowerCase(), c]));
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  let reused = 0;
  for (const it of seq) {
    if (it.cardId && byId.has(it.cardId)) continue;
    it.cardId = null;
    const have = song.lang === 'en' ? null : byFront.get(it.text.toLowerCase());
    if (have) { it.cardId = have.id; reused += 1; }
  }
  const missing = seq.filter((it) => !it.cardId);
  let done = new Map();
  if (missing.length) {
    try { done = await translate(song, missing); }
    catch (e) {
      song.status = 'pending';
      song.error = e.message || String(e);
      song.updatedAt = store.now();
      store.save();
      store.log('song_build_failed', { songId: id, error: song.error, missing: missing.length });
      return { song: list().find((s) => s.id === id), error: song.error };
    }
  }
  let created = 0;
  // A line with no card of its own (la la la) leaves the sequence; the lyrics still show it.
  const skipped = missing.filter((it) => done.get(it.key)?.skip);
  song.skipped = [...new Set([...(song.skipped || []), ...skipped.map((it) => it.text)])];
  const kept = seq.filter((it) => !skipped.includes(it));
  if (song.items) song.items = kept; else song.words = kept;
  for (const it of missing.filter((it) => !skipped.includes(it))) {
    const g = done.get(it.key) || (song.lang === 'en'
      ? { front: `? ${it.text}`, meaning: `${it.text} (the tutor could not translate this one; edit the card)`, note: '' }
      : { front: it.text, meaning: '? (the tutor could not translate this one; edit the card)', note: '' });
    // The same front twice (two lines the model rendered alike) collapses to one card, like an import.
    const dup = byFront.get(g.front.toLowerCase());
    if (dup) { it.cardId = dup.id; reused += 1; continue; }
    const card = {
      id: store.newId(),
      front: g.front.slice(0, 200), back: g.meaning.slice(0, 300),
      note: `${g.note ? `${g.note} · ` : ''}from the song "${song.title}"`.slice(0, 200),
      tags: [], tagSource: 'heuristic',
      source: 'song', songId: song.id, beliefId: null,
      reviews: 0, lapses: 0, streak: 0, lastResult: null, lastReviewedAt: null,
      createdAt: store.now(),
    };
    card.tags = L().heuristics(card);
    st.cards.push(card);
    byFront.set(card.front.toLowerCase(), card);
    it.cardId = card.id;
    created += 1;
  }
  song.status = 'ready';
  song.error = null;
  song.created = (song.created || 0) + created;
  song.reused = reused;
  song.updatedAt = store.now();
  store.save();
  store.log('song_built', { songId: id, title: song.title, lang: song.lang, unit: unit(song), created, reused, skipped: skipped.length, items: kept.length });
  // Explanations for the whole song start now, in sung order (deck cards it borrowed that never had one included), so the first lines are ready when she starts.
  explain.warm(kept.map((it) => it.cardId));
  return { song: list().find((s) => s.id === id), error: null };
}

// The song goes, and with it the cards it made that no other song uses. A
// card she has reviewed stays in the deck: it is hers now, and its history
// is in the log. Cards the song borrowed from the deck are untouched.
function remove(id) {
  const st = store.load();
  const i = (st.songs || []).findIndex((s) => s.id === id);
  if (i < 0) throw new Error('Unknown song.');
  const [song] = st.songs.splice(i, 1);
  store.tombstone(song.id);
  const elsewhere = new Set(st.songs.flatMap((s) => items(s).map((it) => it.cardId)));
  const gone = [];
  st.cards = st.cards.filter((c) => {
    const own = c.source === 'song' && c.songId === id && !elsewhere.has(c.id) && !c.reviews;
    if (own) { gone.push(c.id); store.tombstone(c.id); }
    return !own;
  });
  store.save();
  store.log('song_removed', { songId: id, title: song.title, cardsRemoved: gone.length });
  return { ok: true, cardsRemoved: gone.length };
}

// The next card of a song: the first in sung order she has not graded this
// pass (the client sends those as excluded). Nothing left: null, and the
// client shows the score.
function nextCard(id, excludeIds = null) {
  const st = store.load();
  const song = (st.songs || []).find((s) => s.id === id);
  if (!song || song.status !== 'ready') return null;
  const excluded = new Set(String(excludeIds || '').split(',').filter(Boolean));
  const byId = new Map(st.cards.map((c) => [c.id, c]));
  for (const it of items(song)) {
    const c = byId.get(it.cardId);
    if (c && !excluded.has(c.id)) return c;
  }
  return null;
}

module.exports = { splitLines, detectLang, list, addSong, build, remove, nextCard, MAX_LINES, MAX_LYRICS };

});
