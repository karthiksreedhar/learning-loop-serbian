// lib/serbian.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/serbian.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// Which words, and which sides of a card, are Serbian. Shared by the page
// (served as /serbian.js, where it becomes window.serbian) and the server
// (the audio route), so both agree on what a card says aloud.
//
// Each side is scored word by word. Letters settle most words: č ć š ž đ and
// the lj / nj digraphs are Serbian, and q w x y, th, ck, ph, sh, ch, double
// letters and -ing / -tion are English. The commonest function words of each
// language settle the rest, leaving out the ones both languages have (a, i,
// on, to, me, do...). Words that none of that settles are looked up in the
// deck itself: every card whose two sides the letters and function words
// already settle is a dictionary entry, its Serbian side's words Serbian and
// its English side's English. Parentheses hold asides, often in the other
// language, so they are skipped when a whole side is scored, and so are words
// both languages have.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.language = root.serbian = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const AMBIGUOUS = new Set('a i o u to on me do te s sad pod pa ta one bio pre more most so put'.split(' '));
  const EN_WORDS = new Set('the is are was were be been am you he she it we they of and with my your this that these those not does did have has had will would could should can what who how from him her them us our their its at for an in out up there here where when why which if but or so as by about into over some any all no yes very just only also than then now like want go get make know think see come take give say said two three his mine yours'.split(' '));
  const SR_WORDS = new Set('je da ne se su sam si smo ste li što sto kad kada ako za od iz ja ti mi vi oni ona ono ga ih im joj mu nije jer ali ovo ovaj ova ovu ovog taj tu tamo kako gde ko šta zašto koji koja koje bi bih ću ćeš će ćemo ćete hoću mogu treba ima nema samo još sada dobro moj moja moje mog tvoj tvoja tvoje tvog njegov njegova njegovo njen njena svoj svoja svoje nas vas nam vam ovde onda kod bez nad pred kroz sve svi sva jedan jedna jedno dva tri ovako tako nego evo eto hajde nemoj nemojte hvala molim bila bili bilo biti imam imaš imamo idem ideš ide idemo mora moram kao ili dok posle uvek nikad nikada danas sutra negde nigde svuda nešto ništa neko niko'.split(' '));
  // The words of a text; parentheses are left out unless asked for.
  const wordsOf = (text, { parens = false } = {}) => {
    let s = String(text || '').normalize('NFC').toLowerCase();
    if (!parens) s = s.replace(/\([^)]*\)/g, ' ');
    return s.replace(/['’]\p{L}+/gu, '').split(/[^\p{L}]+/u).filter(Boolean);
  };
  // The letters and function words alone: + Serbian, - English, 0 a word both languages have, undefined unsettled.
  function letters(w) {
    if (/[čćšžđ]/.test(w)) return 2;
    if (/[qwxy]/.test(w) || /ph|ch|ee|oo|([^j])\1|ing$|tion$/.test(w)) return -2;
    if (AMBIGUOUS.has(w)) return 0;
    if (SR_WORDS.has(w)) return 2;
    if (EN_WORDS.has(w)) return -2;
    return undefined;
  }
  // Weaker hints from spelling, for a word the deck has not met either (nj is in "injured" too).
  function hint(w) {
    if (/lj|nj|j$|nje$|ije$|ao$|ti$/.test(w)) return 1;
    if (/ck/.test(w)) return -1;
    return 0;
  }
  const wordScore = (w) => letters(w) ?? hint(w) ?? undefined;
  const lexical = (text) => wordsOf(text).reduce((n, w) => n + (wordScore(w) || 0), 0);
  // The deck as a dictionary: { sr, en }, each a Map of word → how many settled cards use it on that side.
  function dictionary(cards) {
    const sr = new Map(), en = new Map();
    const count = (map, text) => { for (const w of new Set(wordsOf(text))) map.set(w, (map.get(w) || 0) + 1); };
    for (const c of cards || []) {
      const f = lexical(c.front), b = lexical(c.back);
      if (f > 0 && b < 0) { count(sr, c.front); count(en, c.back); }
      else if (f < 0 && b > 0) { count(sr, c.back); count(en, c.front); }
    }
    return { sr, en };
  }
  // How Serbian a text reads: the sum over its words, and whether any word read as English.
  function serbianness(text, dict, opts) {
    const { sr, en } = dict;
    let n = 0, english = false;
    for (const w of wordsOf(text, opts)) {
      const s = letters(w) ?? (Math.sign((sr.get(w) || 0) - (en.get(w) || 0)) || hint(w));
      n += s;
      if (s < 0) english = true;
    }
    return { n, english };
  }
  const reads = (x) => x.n > 0 || (x.n === 0 && !x.english);   // Serbian, or at least not English
  // 'front', 'back', or null when neither side can be called Serbian.
  function serbianSide(card, dict) {
    const f = serbianness(card.front, dict), b = serbianness(card.back, dict);
    if (f.n > 0 || b.n > 0) return b.n > f.n ? 'back' : 'front';
    if (f.n === 0 && !f.english) return 'front';            // words the deck has not met: its usual way round
    if (f.n < 0 && b.n === 0 && !b.english) return 'back';  // an English front; the back is its Serbian
    return null;
  }
  // The pieces of a side that could each be in a language of their own: a
  // parenthesis, a line, a sentence, either half of " / " or " - ".
  function segments(text) {
    const out = [];
    for (const m of text.match(/\([^)]*\)|[^()]+/g) || []) {
      if (m.startsWith('(')) out.push(m);
      else for (const s of m.split(/(?<=[.!?;:])\s+|\n+|\s*=\s*|\s+[/\-–—]\s+/)) if (/\p{L}/u.test(s)) out.push(s);
    }
    return out;
  }
  // A piece without its parentheses and the stray symbols around it (a "+", a dash), keeping its blanks and its final stop.
  const bare = (s) => s.trim().replace(/^\(|\)$/g, '').replace(/^[^\p{L}_"]+/u, '').replace(/[^\p{L}_.!?…"]+$/u, '').trim();
  // What of a side is said aloud in Serbian: the side itself when it reads
  // Serbian, its Serbian pieces when it mixes the languages ("He's helping
  // me. (On ___ pomaže.)" is said as "On ___ pomaže."), null when it has
  // none. On the card's Serbian side (trusted) a piece of words the deck has
  // not met passes as Serbian; on the other side only a piece that reads
  // Serbian does, or one with a blank in it (the sentence being filled in),
  // since the rest of that side's unknown words are most likely English. A
  // side that is all Serbian comes back word for word, so the clip already
  // made for it is the one still played.
  function serbianPart(text, dict, { trusted = false } = {}) {
    text = String(text || '');
    const pieces = segments(text).map((s) => ({ s, ...serbianness(bare(s), dict, { parens: true }) }));
    const keep = trusted ? reads : (p) => p.n > 0 || (reads(p) && /_{2,}/.test(p.s));
    const kept = pieces.filter(keep);
    if (!pieces.some((p) => p.n > 0 || (!trusted && keep(p)))) return trusted ? text : null;
    if (!kept.length) return trusted ? text : null;
    return kept.length === pieces.length ? text : kept.map((p) => bare(p.s)).join(' ');
  }
  // What a side of a card says when tapped or shown: its Serbian in the
  // Serbian voice, or, when it has none, the side itself in English.
  function spoken(card, side, dict) {
    const text = String(card[side] || '');
    const sr = serbianPart(text, dict, { trusted: serbianSide(card, dict) === side });
    return sr != null ? { text: sr, lang: 'sr' } : { text, lang: 'en' };
  }
  return { wordsOf, wordScore, lexical, dictionary, serbianness, serbianSide, targetSide: serbianSide, serbianPart, spoken };
});

});
