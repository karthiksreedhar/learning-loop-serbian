// lib/heuristics.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/heuristics.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const CYR = /[Ѐ-ӿ]/;

const IMPERATIVE_VERBS = /^(otvori|zatvori|operi|isperi|obriši|uzmi|skini|obuci|obuj|stavi|pusti|sedi|lezi|dođi|idi|pazi|stani|drži|vrati|pokaži|reci|ponesi|odnesi|zaveži|odveži|ugasi|uključi|isključi|baci|pokupi|složi|namesti|okreni|zakopčaj|otkopčaj|zaključaj|proveri|veži|uđi|izađi|hodaj|pogledaj|sačekaj|čekaj|podeli|pričaj|žvaći|popij|pojedi|probaj|dodaj|daj|izvadi|pospremi|okači|ispljuni|duvaj|spavaj|izvini|javi|pozovi|obriši|pokrij|ustani|skloni|jedi|sedi|dođite|otvorite|pozdravite|javite|pozovite|podelite|dogovorite|ajde|hajde)\b/i;

function tag(card) {
  const f = (card.front || '').trim();
  const b = (card.back || '').trim();
  const h = (card.note || '').trim();
  const all = `${f} ${h}`;
  const lf = f.toLowerCase();
  const lh = h.toLowerCase();
  const tags = new Set();

  const singleWord = !/\s/.test(f.replace(/\s*\/\s*/g, '/'));
  const isInfinitive = /(ti|ći)$/.test(lf) && singleWord;

  // Hints that name the rule outright.
  if (/accusative|akuzativ/.test(lh)) tags.add('case-accusative');
  if (/locative|lokativ/.test(lh)) tags.add('case-locative');
  if (/genitive|genitiv/.test(lh)) tags.add('case-genitive');
  if (/dative|dativ/.test(lh)) tags.add('case-dative');
  if (/instrumental/.test(lh)) tags.add('case-instrumental');
  if (/vocative|vokativ/.test(lh)) tags.add('case-vocative');
  if (/imperfective|perfective|aspect/.test(lh)) tags.add('verb-aspect');
  if (/formal|plural 'you'|plural you|plural\/formal|formal\/plural/.test(lh)) tags.add('formal-address');
  if (/\(m\).*\(f\)|\bm\) \/|female speaker|male speaker/.test(lh)) tags.add('speaker-gender-agreement');
  if (/pre- /.test(lh) || /\bpre(malo|veliko|vruć|hladn|daleko|visoko)/.test(lf)) tags.add('pre-prefix');
  if (/→ \S+!/.test(h) || /imperative/.test(lh)) tags.add('imperative');
  if (/\bda \+ present|\bda ti\b|\bda vam\b|hajde da|nemoj(te)? da|vreme je da|\bda li da\b/.test(lh)) tags.add('da-construction');

  // Surface patterns in the Serbian itself.
  if (/(^|\s)(u|na) [a-zčćšžđ]+(u|i)\b/.test(lf) && /(u|na) \S+/.test(lf)) {
    if (/\b(idem|idemo|idi|ideš|uđi|stavi|odnesi|vrati|krećemo|hoćeš na)\b/.test(lf)) tags.add('u-na-direction-vs-location');
    if (/\b(sam|si|je|smo|ste|su|živim|jedi|sačekaj|ostajemo|sedi)\b.*\b(u|na) \S+(u|i)\b/.test(lf)) tags.add('u-na-direction-vs-location');
  }
  if (/\b(kod|iz|bez|od|do|pored|preko|posle|oko|niz|sa poda|s poda)\b/.test(lf) && !tags.has('case-genitive')) tags.add('case-genitive');
  if (/\b(sa|s) [a-zčćšžđ]+(om|em|ima)\b/.test(lf) || /\b\w+(om|em) (sapun|olovk)/.test(lf)) tags.add('case-instrumental');
  if (/\b(mi|ti|mu|joj|nam|vam|im)\b/.test(lf) && !/^(mi|ti) /.test(lf)) { tags.add('case-dative'); tags.add('clitic-order'); }
  if (/\b(ga|je|ih|te|me|nas|vas)\b/.test(lf) && /\b(sam|si|je|smo|ste|su|ću|ćeš|će|ćemo|ćete|nemoj|pusti|vrati|drži)\b/.test(lf)) tags.add('clitic-order');
  if (/\bse\b/.test(lf)) tags.add('reflexive-se');
  if (/\b(ne|nemoj|nemojte|nije|nisam|nemam|nema|nikad|nikada|ništa|niko)\b/.test(lf)) tags.add('negation');
  if (/\?$/.test(f) && /(^da li|^je l|^jeste li|^jesi li|\bli\b|^šta|^gde|^kad|^ko\b|^kako|^koju|^kakvo|^zašto)/.test(lf)) tags.add('questions');
  if (/\b(ću|ćeš|će|ćemo|ćete)\b|[a-z]+(ću|ćeš|će|ćemo|ćete)\b/.test(lf) && !/hoć/.test(lf)) tags.add('future-tense');
  if (/\b(sam|si|je|smo|ste|su)\b/.test(lf) && /\b[a-zčćšžđ]+(ao|la|lo|li|le)\b/.test(lf)) tags.add('past-tense');
  if (/[a-zčćšžđ]+(ao|o) \/ [a-zčćšžđ]+la\b|[a-zčćšžđ]+ \/ [a-zčćšžđ]+a\b/.test(lf)) tags.add('speaker-gender-agreement');
  if (/\b(ste|vam|vas|hoćete|možete|jeste|želite|pijete|dolazite|stižete|javite|pozovite|pozdravite|podelite|dogovorite|nemojte)\b/.test(lf)) tags.add('formal-address');
  if (IMPERATIVE_VERBS.test(lf) || /^[a-zčćšžđ]+(i|j|ite|jte)( |!|\.|,|$)/.test(lf) && /!|\.$/.test(f) && !singleWord && !/\?$/.test(f) && /^(otvor|zatvor|oper|isper|obriš|uzm|skin|obuc|obuj|stav|pust|sed|lez|dođ|id|paz|stan|drž|vrat|pokaž|rec|pones|odnes|zavež|odvež|ugas|uključ|isključ|bac|pokup|slož|namest|okren|zakopč|otkopč|zaključ|prover|vež|uđ|izađ|hodaj|pogledaj|sačekaj|čekaj|podel|pričaj|žvać|popij|pojed|probaj|dodaj|daj|izvad|pospremi|okač|ispljun|duvaj|spavaj|izvin|jav|pozov|pokrij|ustan|sklon|jed)/.test(lf)) tags.add('imperative');
  if (/\bnemoj(te)? da\b|\bhajde da\b|\bajde da\b|\bda (ti|vam|te|mi|se|je|ga|mu|joj) [a-zčćšžđ]+(m|š|mo|te)\b|\bhoćeš da\b|\bhoćete li da\b|\bmožeš li da\b|\bmoraš da\b|\bne moraš da\b|\btreba li da\b|\bvreme je da\b|\bsamo da\b/.test(lf)) tags.add('da-construction');
  if (/\bdva\b|\btri\b|\bčetiri\b|\bpet\b|\bdeset\b|\bšest\b|\bjedan\b|\bjedna\b|minuta\b|minut\b/.test(lf) && /\d|dva|tri|četiri|pet|šest|deset|jedan|jedna/.test(lf)) tags.add('numbers-agreement');
  if (/\b(moj|moja|moje|tvoj|tvoja|tvoje|svoj|svoju|svoja|naš|naša|vaš|vaša|njegov|njen|njihov)\w*\b/.test(lf)) tags.add('possessives');
  if (/!$/.test(f) && /^[A-ZČĆŠŽĐ][a-zčćšžđ]+[oaе]!$/.test(f)) tags.add('case-vocative');

  // Lexical items.
  if (singleWord && !isInfinitive) { tags.add('vocabulary'); tags.add('noun-gender'); }
  if (isInfinitive) { tags.add('vocabulary'); if (!tags.has('verb-aspect') && /^(po|na|pro|za|iz|u|do|od|pre|s|raz)/.test(lf)) tags.add('verb-aspect'); }
  if (!tags.size) tags.add(singleWord ? 'vocabulary' : 'other');
  // Cap at 3, most specific first (drop the generic ones when crowded).
  const order = [...tags];
  const generic = ['vocabulary', 'noun-gender', 'other', 'clitic-order'];
  const specific = order.filter((t) => !generic.includes(t));
  const out = [...specific, ...order.filter((t) => generic.includes(t))].slice(0, 3);
  return out;
}

const isCyrillic = (s) => CYR.test(s || '');

module.exports = { tag, isCyrillic };

});
