// lib/language.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/language.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const store = require('./store');

const LANGS = {
  sr: require('./languages/sr'),
  ja: require('./languages/ja'),
  hi: require('./languages/hi'),
  vi: require('./languages/vi'),
};
const DEFAULT = LANGS[process.env.LANGUAGE] ? process.env.LANGUAGE : 'sr';

function envMap() {
  const out = {};
  for (const entry of (process.env.LEARNER_LANGUAGES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [id, code] = entry.split(':').map((s) => s.trim().toLowerCase());
    if (id && LANGS[code]) out[id] = code;
  }
  return out;
}
const BY_LEARNER = envMap();

// A deck's script decides when nothing else does. Looked at once per deck size.
const JA_SCRIPT = /[぀-ヿ㐀-䶿一-鿿]/;
const HI_SCRIPT = /[\u0900-\u097F]/;
// Letters only Vietnamese writes (Serbian has đ, and nothing else here).
const VI_SCRIPT = /[ăơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i;
const detected = new Map();   // learner id → { n, code }
function detect(learnerId) {
  let cards;
  try { cards = store.load().cards || []; } catch { return null; }
  const hit = detected.get(learnerId);
  if (hit && hit.n === cards.length) return hit.code;
  const sample = cards.slice(0, 60);
  const most = (re) => sample.length && sample.filter((c) => re.test(c.front || '')).length > sample.length / 2;
  const code = most(JA_SCRIPT) ? 'ja' : most(HI_SCRIPT) ? 'hi' : most(VI_SCRIPT) ? 'vi' : null;
  detected.set(learnerId, { n: cards.length, code });
  return code;
}

function codeFor(learnerId = store.learner()) {
  return BY_LEARNER[learnerId] || (process.env.LANGUAGE ? DEFAULT : (detect(learnerId) || DEFAULT));
}

const current = () => LANGS[codeFor()];

// What the page needs to label things: served in /api/stats.
const view = (L = current()) => ({ code: L.code, name: L.name, bcp47: L.bcp47, hanLang: L.hanLang, voiceHint: L.browserVoiceHint, contextHint: L.contextHint, contextPlaceholder: L.contextPlaceholder });

module.exports = { LANGS, DEFAULT, codeFor, current, view };

});
