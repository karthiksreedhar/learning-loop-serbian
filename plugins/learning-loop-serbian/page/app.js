// Learning Loop — frontend. Vanilla, no build step.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// mode: how she is reviewing (srs | practice | missed | plugin:<id> | song:<id>), chosen when the app opens and kept for the page session.
// songRun: one pass through a song's cards in sung order; which she has graded, and how.
const state = { grammar: [], cards: [], beliefs: [], practice: [], plugins: [], library: [], songs: [], stats: {}, context: [], suggestions: [], current: null, asking: null, tab: 'review', focusSet: null, focusRun: null, songRun: null, mode: null };
try { const m = sessionStorage.getItem('ll-mode'); state.mode = ['srs', 'practice', 'missed'].includes(m) || /^(plugin|song):/.test(m || '') ? m : null; } catch {}

// The interaction log (public/track.js): clicks and keys log themselves; the moments only this file knows about go through here.
const track = (type, data) => window.track?.event(type, data);

async function api(path, opts = {}) {
  const t0 = performance.now();
  const method = opts.method || 'GET';
  let res;
  try {
    res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
  } catch (err) {
    track('api', { method, path, status: 0, ms: Math.round(performance.now() - t0), error: String(err.message || err).slice(0, 120) });
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  track('api', { method, path, status: res.status, ms: Math.round(performance.now() - t0) });
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// A toast can carry one action, which is how "undo" works everywhere.
let toastTimer = null;
function toast(msg, action = null) {
  const t = $('toast');
  t.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'toast-act'; b.textContent = action.label;
    b.onclick = () => { t.hidden = true; action.fn(); };
    t.appendChild(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), action ? 6500 : 3200);
}

// The chat column fills the page below the header, and the header's height depends on how it wraps: measure it.
const topBar = document.querySelector('header.top');
const setTopH = () => document.documentElement.style.setProperty('--top-h', `${topBar.offsetHeight}px`);
setTopH();
if (window.ResizeObserver) new ResizeObserver(setTopH).observe(topBar); else window.addEventListener('resize', setTopH);

// Where a chat pane rests once a reply has landed. A question and answer that fit are shown whole, at the foot. A pair
// too tall for the pane is shown from her question down, so what she asked stays in view above the answer she reads from
// its start. A question long enough to push the answer out of sight gives way: it keeps at most two fifths of the pane.
function showExchange(pane, reply) {
  const paneTop = pane.getBoundingClientRect().top;
  const at = (node) => node.getBoundingClientRect().top - paneTop + pane.scrollTop;
  const asked = reply.previousElementSibling;
  const from = asked?.classList.contains('user') ? Math.max(at(asked), at(reply) - pane.clientHeight * 0.4) : at(reply);
  pane.scrollTop = from - 8;   // past the foot is the foot: the browser stops there
}

// Scroll the conversation pane to the bottom. Given a reply, rest on the question it answers instead (showExchange).
function scrollChat(el = null) {
  const pane = $('chat-scroll');
  if ($('chat-box').hidden) return;
  if (el) showExchange(pane, el); else pane.scrollTop = pane.scrollHeight;
}

// A day's quota met: one card over the page, a few bits of confetti, gone in about three seconds. Tap it to dismiss sooner.
let cheerTimer = null;
function cheer(title, sub = '') {
  const el = $('cheer');
  $('cheer-title').textContent = title;
  $('cheer-sub').textContent = sub;
  const colors = ['var(--blue)', 'var(--green)', 'var(--orange)', 'var(--red)'];
  $('cheer-bits').innerHTML = Array.from({ length: 36 }, (_, i) => {
    const x = (Math.random() * 2 - 1) * 340, y = -60 - Math.random() * 280, d = Math.random() * 0.4, rot = (Math.random() * 2 - 1) * 720;
    return `<i style="--c:${colors[i % colors.length]};--x:${x.toFixed(0)}px;--y:${y.toFixed(0)}px;--d:${d.toFixed(2)}s;--rot:${rot.toFixed(0)}deg"></i>`;
  }).join('');
  const card = el.querySelector('.cheer-card');
  el.hidden = false;
  card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
  clearTimeout(cheerTimer);
  cheerTimer = setTimeout(() => { el.hidden = true; }, 2900);
  card.onclick = () => { clearTimeout(cheerTimer); el.hidden = true; };
}

// Did this answer finish a day's quota in the mode she is in? Said once, at the crossing; the counters sit at zero afterwards.
function cheerIfDone(prev, now) {
  if (!prev || !now) return;
  const m = state.mode;
  let title = null, sub = '';
  if (m === 'srs' && prev.srs?.due > 0 && now.srs?.due === 0) {
    title = `That's ${now.srs.goal}. Done for today.`;
    sub = 'Anything more is a bonus. The counter resets at midnight.';
  } else if (m === 'practice' && prev.practice?.due > 0 && now.practice?.due === 0) {
    title = `${now.practice.goal} practice cards right. Done for today.`;
    sub = 'The sets stay here if you want more. The counter resets at midnight.';
  } else if (m === 'missed' && prev.missed?.window === 'today' && prev.missed?.left > 0 && now.missed?.left === 0) {
    const left = 0;
    title = "Today's misses, all cleared.";
    sub = left ? `${left} from earlier this week ${left === 1 ? 'is' : 'are'} still here if you want ${left === 1 ? 'it' : 'them'}.` : 'Every one of them right. Nothing left to fix.';
  }
  if (!title) return;
  cheer(title, sub);
  logUi('day_done', { mode: m });
}

// ---------- busy overlay: a model call is running; say what it is doing ----------
//
// Every slow call (anything that asks the model) goes through this so the
// page never looks frozen. The steps are what the backend is doing in order,
// advanced on a timer since the server answers only once it is done.

const busy = (() => {
  let timer = null, started = 0, steps = [], depth = 0;
  function tick() {
    const s = (Date.now() - started) / 1000;
    const cur = steps.filter((x) => x.at <= s).pop();
    if (cur) $('busy-step').textContent = cur.text;
    $('busy-time').textContent = s < 4 ? '' : s < 40 ? `${Math.round(s)}s` : `${Math.round(s)}s · still working, the model is slow sometimes`;
  }
  function start(title, plan = []) {
    depth += 1;
    started = Date.now();
    steps = plan.map((p, i) => (typeof p === 'string' ? { at: i * 5, text: p } : p));
    $('busy-title').textContent = title;
    $('busy-step').textContent = steps[0]?.text || '';
    $('busy-time').textContent = '';
    $('busy').hidden = false;
    clearInterval(timer); timer = setInterval(tick, 400);
  }
  function step(text) { steps.push({ at: (Date.now() - started) / 1000, text }); tick(); }
  function done() {
    depth = Math.max(0, depth - 1);
    if (depth) return;
    clearInterval(timer); timer = null;
    $('busy').hidden = true;
  }
  return { start, step, done };
})();
async function withBusy(title, plan, fn) { busy.start(title, plan); try { return await fn(); } finally { busy.done(); } }

// ---------- background jobs: a pill in the corner while the model works on something she can walk away from ----------
//
// Filing a chat and writing practice take 10 to 30 seconds and nothing on the
// page depends on them, so they run here instead of behind the overlay. She
// keeps reviewing; the pill reports what came out when it lands.
const jobs = (() => {
  function start(title) {
    const el = document.createElement('div');
    el.className = 'job';
    el.innerHTML = `<span class="job-ring" aria-hidden="true"></span><span class="job-text">${esc(title)}</span><span class="job-time"></span>`;
    $('jobs').appendChild(el);
    const started = Date.now();
    const timer = setInterval(() => {
      const s = Math.round((Date.now() - started) / 1000);
      el.querySelector('.job-time').textContent = s < 5 ? '' : s < 40 ? `${s}s` : `${s}s · slow today`;
    }, 1000);
    let settled = false;
    return {
      done(text, action = null, { tone = 'ok' } = {}) {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        el.classList.add(tone);
        el.innerHTML = `<span class="job-mark" aria-hidden="true">${tone === 'err' ? '!' : '✓'}</span><span class="job-text">${esc(text)}</span>`;
        if (action) {
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'job-act'; b.textContent = action.label;
          b.onclick = () => { el.remove(); action.fn(); };
          el.appendChild(b);
        }
        setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, action ? 10000 : 5000);
      },
    };
  }
  return { start };
})();

const PLAN = {
  import: [{ at: 0, text: 'Parsing the file…' }, { at: 2, text: 'Skipping cards you already have…' }, { at: 4, text: 'Tagging with grammar points…' }, { at: 20, text: 'Saving…' }],
  retag: [{ at: 0, text: 'Collecting cards tagged by rules only…' }, { at: 3, text: 'Asking the model to tag them, 40 at a time…' }, { at: 30, text: 'Still tagging…' }],
  story: [{ at: 0, text: 'Picking words from the cards you have reviewed…' }, { at: 3, text: 'Writing a short story…' }, { at: 14, text: 'Checking every ending…' }, { at: 35, text: 'Still writing. It should not be long now.' }],
};

// The language this learner is learning (lib/language.js, via /api/stats): what the labels, the voice and the lang attributes say.
const LANG = () => state.stats?.language || { code: 'sr', name: 'Serbian', bcp47: 'sr-Latn' };
// Save for later (lib/later.js), on for this learner or not: cards the tutor
// writes on its own wait on Focus until she adds them, instead of joining her
// reviews when she grades the card. Every "LATER()" below is that one switch;
// with it off the page reads and behaves as it did.
const LATER = () => !!state.stats?.later;
// Saved, on Review (see "Saved" further down): declared here because the mode bar and the opening card read them.
const savedGroups = () => (LATER() && state.saved?.groups) || [];
const savedOwn = () => (LATER() && state.saved?.own) || [];
const savedTicks = new Set();   // `${setId}:${i}` of the rows she has ticked, kept across a redraw
const tickKey = (it) => `${it.setId}:${it.i}`;
let savedDue = true;            // the opening card is owed once a visit: at load, and on coming back after hours away
let savedShownKey = '';
const SAVED_AWAY_MS = 2 * 60 * 60 * 1000;
const nCards = (n) => `${n} ${n === 1 ? 'card' : 'cards'}`;
const gname = (id) => state.grammar.find((g) => g.id === id)?.name || id;
// "Vocabulary" and "Other" are the catch-all buckets, not topics: "5 new cards on Other" says nothing.
// A set or note filed under one of them is named by its own title or statement instead.
const realPoint = (gp) => !!gp && !['vocabulary', 'other'].includes(gp);
const pointLabel = (gp) => (realPoint(gp) ? gname(gp) : gp === 'vocabulary' ? 'Words' : 'Note');
const topicOf = (x) => (realPoint(x?.grammarPoint) ? gname(x.grammarPoint) : x?.statement || pointLabel(x?.grammarPoint));
// "… on Locative" or "… : cases of kuća", for a sentence about a set or note.
const onTopic = (x) => (realPoint(x?.grammarPoint) ? ` on <b>${esc(gname(x.grammarPoint))}</b>` : `: <b>${esc(x?.statement || '')}</b>`);
// A tag pill that explains itself: hover (or tap) shows the rule and an example.
const gpill = (id) => {
  const g = state.grammar.find((x) => x.id === id);
  if (!g) return `<span class="tag">${esc(id)}</span>`;
  const tip = g.plain || g.rule + (g.example ? ` Example: ${g.example}` : '');
  return `<span class="tag has-tip" tabindex="0" role="note" aria-label="${esc(g.name)}: ${esc(tip)}" data-tip="${esc(tip)}">${esc(g.name)}</span>`;
};

const checksLine = (card) => (card?.tests ? `<div class="checks"><b>This card checks:</b> ${esc(card.tests)}</div>` : '');
const clip = (s, n = 120) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s; };
// Ends a sentence built around a card front or a quote, which may already end in one.
const stop = (html) => (/[.!?…।]\s*(<\/[a-z]+>)*$/.test(html) ? html : `${html}.`);
// What started a practice set: the belief's first piece of evidence (a chat,
// a decline, misses, her own report), or the chat a set was asked for in.
// `chatId` is the chat that evidence came from, so the button opens that one.
function whyMade(set, b) {
  const ev = b?.evidence || [];
  const first = ev.find((e) => ['chat', 'decline', 'lapse', 'self_report'].includes(e.type));
  if (first?.type === 'chat') return { text: stop(`You asked about <b>${esc(first.cardFront)}</b> in a chat${first.excerpt ? `: <q>${esc(clip(first.excerpt))}</q>` : ''}`), chatId: first.chatId || null };
  if (first?.type === 'decline') return { text: stop(`You pressed "I don't get this" on <b>${esc(first.cardFront)}</b>${first.reason ? ` and said <q>${esc(clip(first.reason))}</q>` : ''}`), chatId: null };
  if (first?.type === 'lapse') return { text: stop(`You kept missing ${ev.filter((e) => e.type === 'lapse').slice(0, 3).map((e) => `<b>${esc(e.cardFront)}</b>`).join(', ')}`), chatId: null };
  if (first?.type === 'self_report') return { text: 'You told the tutor this about yourself.', chatId: null };
  if (set?.chatId) {
    const about = state.cards.find((c) => c.id === set.cardId);
    return { text: stop(`${set.from === 'chat_request' ? 'You asked for these cards' : 'Made from a chat'}${about ? ` in a chat about <b>${esc(about.front)}</b>` : ' in a chat'}`), chatId: set.chatId };
  }
  return null;
}
function originOf(card) {
  const src = card?.source || '';
  if (src === 'duocards-export') return { label: 'DuoCards', tip: 'Imported from your DuoCards export.', made: '' };
  if (src === 'anki-export') return { label: 'Anki', tip: 'Imported from your Anki export.', made: '' };
  if (src === 'gpt-household-phrases') return { label: 'household deck', tip: 'Imported from the household phrases deck.', made: '' };
  if (src === 'practice') {
    const set = state.practice.find((p) => p.id === card.practiceSetId);
    const b = state.beliefs.find((x) => x.id === (card.beliefId || set?.beliefId));
    const statement = set?.statement || b?.statement || '';
    const gp = set?.grammarPoint || b?.grammarPoint;
    const point = realPoint(gp) ? ` <span class="muted">(${esc(gname(gp))})</span>` : '';
    const pattern = b?.kind === 'pattern';
    const why = whyMade(set, b);
    const kept = statement ? `${why ? (pattern ? 'So these cards practise' : 'So these cards test') : (pattern ? 'Made to practise a pattern you found' : `Made to test one thing you said about ${LANG().name}`)}: ${esc(statement)}${point}` : `Made to test one thing you said about ${LANG().name}${point}.`;
    return {
      label: 'tutor-made',
      tip: pattern ? 'Written by the tutor so you can apply a pattern you found.' : `Written by the tutor to test one thing you said about ${LANG().name}.`,
      made: `<b>Why this card exists:</b> ${why ? `${why.text} ` : ''}${kept} ${chatBtn(why?.chatId || beliefChat(b?.id) || set?.chatId)}` + checksLine(card),
    };
  }
  if (src === 'song') {
    const song = state.songs.find((x) => x.id === card.songId);
    const named = song ? `"${esc(song.title)}"${song.artist ? ` by ${esc(song.artist)}` : ''}` : 'a song you added';
    return {
      label: 'from a song', tip: `One line of ${named}, made by the tutor when you added the song.`,
      made: `<b>Made from a song:</b> one line of ${named}, to learn it as it is sung.`,
    };
  }
  if (src === 'story') {
    const by = card.createdBy || {};
    return { label: 'from a story', tip: 'You put this on your cards from a story you were reading.', made: `<b>You added this card</b> while reading a story.${by.reason ? ` ${esc(by.reason)}.` : ''}` };
  }
  if (src === 'chat') {
    const by = card.createdBy || {};
    return { label: 'tutor-made', tip: 'Made by the tutor in a chat with you.', made: `<b>Why this card exists:</b> ${by.reason ? esc(by.reason) : 'Made in a chat with you.'} ${chatBtn(by.chatId)}${checksLine(card)}` };
  }
  if (src === 'hand') return { label: 'added by hand', tip: 'You added this card yourself.', made: '' };
  return { label: src || 'unknown', tip: 'Where this card came from.', made: '' };
}
const originPill = (card) => {
  const o = originOf(card);
  return `<span class="tag origin has-tip" tabindex="0" role="note" aria-label="${esc(o.label)}: ${esc(o.tip)}" data-tip="${esc(o.tip)}">${esc(o.label)}</span>`;
};
// The first thing in the chat on a tutor-made card, there before the explanation arrives.
const madeLine = (card) => { const m = originOf(card).made; return m ? `<div class="msg assistant made">${ja(m)}</div>` : ''; };

// Kana and kanji are denser than Latin letters and read small beside them at
// one size, so chat sets them larger: each run of Japanese in a message is
// wrapped in .ja (sized in style.css). Takes escaped HTML and leaves tags alone.
const JA_RUN = /(<[^>]*>)|[\u3000-\u303f\uff00-\uffef]*[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff][\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]*/g;
// Devanagari gets the same treatment, a little less of it: its matras and conjuncts crowd at body size.
const DEVA_RUN = /(<[^>]*>)|[\u0900-\u097f]+(?:[ \u200c\u200d-]+[\u0900-\u097f]+)*/g;
// A learner of Vietnamese sees Chinese characters, not Japanese ones: the same run asks for Chinese glyphs (LANG().hanLang).
const ja = (html) => String(html ?? '').replace(JA_RUN, (m, tag) => (tag ? m : `<span class="ja" lang="${LANG().hanLang || 'ja'}">${m}</span>`))
  .replace(DEVA_RUN, (m, tag) => (tag ? m : `<span class="deva" lang="hi">${m}</span>`));

// Minimal markdown: headers, paragraphs, bullets, bold. Everything is escaped first.
function md(text) {
  const lines = ja(esc(text))
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(>])\*([^*\n]+?)\*(?=[\s.,;:)!?<]|$)/g, '$1<i>$2</i>')
    .split('\n');
  let out = '', inList = false;
  for (const raw of lines) {
    const l = raw.trim();
    if (/^[-*•]\s+/.test(l)) { if (!inList) { out += '<ul>'; inList = true; } out += `<li>${l.replace(/^[-*•]\s+/, '')}</li>`; continue; }
    if (inList) { out += '</ul>'; inList = false; }
    if (/^#{1,4}\s+/.test(l)) { out += `<h4>${l.replace(/^#{1,4}\s+/, '')}</h4>`; continue; }
    if (l) out += `<p>${l}</p>`;
  }
  if (inList) out += '</ul>';
  return out;
}

// ---------- deck words in prose: underline them, define on hover ----------
//
// Any word on one of her cards (or in a pending practice set) that shows up
// in an explanation or a chat reply gets marked, and hovering or tapping it
// shows the back of that card. Clicking a word that is on a real card (not a
// pending set) deals that card in Review, revealed, with its last chat. Fronts
// that are also ordinary English words ("more", "put", "sat") are skipped so
// English prose is not decorated.

const ENGLISH = new Set(('a an and are as at be but by do for from had has have he her his how i if in is it its me my no not of on or our out she so than that the their them then there they this to up us was we were what when where which who will with you your ' +
  'more most put pet sat red sad list rat sin led tip beg bar car ram bit mast rad pile para ton van sam set sun son sea man men can cap cat dog big bag bad bed bus cut dam den dim dip dot ear end eye far fat fed fig fin fit fix fly fog fun gap gas get god got gum gun gut hat hen hip hit hot hug hut ice ill ink jam jar jet jog joy keg key kid kin kit lab lad lap law lay leg let lid lie lip lit log lot low mad map mat may mix mob mop mud mug nap net new nod nut oak odd oil old one owl own pad pal pan pat pay pen pie pig pin pit pop pot pub rag rap raw rib rid rim rip rob rod rot row rub rug rum run sap saw say sew sip sir sit six ski sky sly sob sod sow spa spy tab tag tan tap tar tax tea ten the tie tin toe top toy try tub tug two use vat vet war wax way web wed wet win wit yes yet zip ' +
  'most more some such very also just like only then than into over down back here even much many well such sure must made make take come came gone give goes find told tell keep said says ' +
  'verb noun case form word words mood tense means thing there these those after before both each half have here into like make more most much must need next only over same some such take than that them then they this time used very want well were what when will with your piece first second side sides hinge plain place order point sound being going cheer clean said says tell told look looks come came gone give gave keep kept done each else even ever last least less long many mean meant might never often once part past rule rules sure true turn until upon whole while whose ' +
  'bre ban bat brat bore grad kola lice mast mesa mesto pile para pas peta rat rub sad slip sto stol strah tip ton tri uz ura vino zona').split(/\s+/));
const SERBIAN_LETTER = /[čćšžđ]/i;
// A letter with a Vietnamese tone mark or shape: a word that has one is never English, however short.
const VIET_LETTER = /[ăâêôơưđàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;
const DEVANAGARI = /[\u0900-\u097f]/;
// Hindi words too common inside sentence cards to point at any one of them.
const HINDI_COMMON = new Set('नहीं लिए साथ बहुत करना करने करता करती करते किया होना होने होता होती होते रहा रही रहे चाहिए सकता सकती सकते मुझे हमें तुम्हें उसे उन्हें आपको मेरा मेरी मेरे हमारा हमारी हमारे तुम्हारा तुम्हारी तुम्हारे आपका आपकी आपके उसका उसकी उसके उनका उनकी उनके इसका इसकी इसके अपना अपनी अपने क्या क्यों कहाँ यहाँ वहाँ लेकिन क्योंकि जाना जाने जाता जाती जाते गया होगा होगी'.split(' '));

let deckRe = null, deckMap = null, deckKey = '';
function buildDeckIndex() {
  const entries = [];
  for (const c of state.cards) entries.push([c.front, c.back, c.note, c.id]);
  for (const p of state.practice) if (p.status === 'proposed') for (const c of p.cards) entries.push([c.front, c.back, c.note, null]);
  const key = `${entries.length}:${state.cards[state.cards.length - 1]?.id || ''}:${state.practice[0]?.id || ''}`;
  if (key === deckKey && deckRe !== undefined) return;
  deckKey = key;
  deckMap = new Map();
  const fronts = [];
  const words = new Map();   // single words inside longer fronts → the shortest card that has them
  for (const [front, back, note, id] of entries) {
    const f = String(front || '').trim().replace(/[.!?…।]+$/, '');
    const cjk = CJK.test(f);   // a kanji word is two characters long, and never an English word
    const deva = DEVANAGARI.test(f);   // so is घर
    const viet = LANG().code === 'vi';   // and so are ăn, đi, có
    if (f.length >= (cjk || deva || (viet && VIET_LETTER.test(f)) ? 2 : 3) && f.length <= 40 && f.split(/\s+/).length <= 4) {
      const k = f.toLowerCase();
      if (!deckMap.has(k) && !ENGLISH.has(k)) { deckMap.set(k, { id, front: f, back, note, tip: back + (note ? ` · ${note}` : '') }); fronts.push(f); }
    }
    // Marks are part of a word: a Devanagari word is letters and the vowel signs on them.
    // A Vietnamese written word is a syllable, and a syllable of đại học is not that card: only whole fronts are marked.
    if (viet) continue;
    for (const w of f.split(/[^\p{L}\p{M}]+/u)) {
      const k = w.toLowerCase();
      if (deva && (k.length < 4 || HINDI_COMMON.has(k))) continue;
      // Inside a longer front, a 4-letter word only counts when it is unmistakably Serbian.
      if (cjk ? k.length < 2 : (k.length < 4 || ENGLISH.has(k) || (k.length < 5 && !SERBIAN_LETTER.test(k)))) continue;
      const prev = words.get(k);
      if (!prev || f.length < prev.front.length) words.set(k, { id, front: f, back, note, tip: `${f} = ${back}` });
    }
  }
  for (const [k, hit] of words) if (!deckMap.has(k)) { deckMap.set(k, hit); fronts.push(k); }
  fronts.sort((a, b) => b.length - a.length);
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  deckRe = fronts.length ? new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${fronts.map(escRe).join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'giu') : null;
}

function decorateDeckWords(root, excludeFront = '') {
  buildDeckIndex();
  if (!deckRe || !root) return;
  const skip = new Set(String(excludeFront || '').toLowerCase().replace(/[.!?…।]+$/, '').split(/[^\p{L}\p{M}]+/u).concat(String(excludeFront || '').trim().replace(/[.!?…।]+$/, '').toLowerCase()));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest('.deckword, a, code, button, .chat-cards') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  for (let n; (n = walker.nextNode());) nodes.push(n);
  for (const node of nodes) {
    const text = node.nodeValue;
    deckRe.lastIndex = 0;
    if (!deckRe.test(text)) continue;
    deckRe.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0, m;
    while ((m = deckRe.exec(text))) {
      const hit = deckMap.get(m[0].toLowerCase());
      if (!hit || skip.has(m[0].toLowerCase())) continue;
      frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const span = document.createElement('span');
      span.className = 'deckword'; span.tabIndex = 0; span.textContent = m[0];
      span.dataset.tip = hit.tip;
      if (hit.id) { span.dataset.card = hit.id; span.setAttribute('role', 'link'); }
      span.setAttribute('aria-label', `${hit.front}: ${span.dataset.tip}${hit.id ? '. Opens the card.' : ''}`);
      frag.appendChild(span);
      last = m.index + m[0].length;
    }
    if (!last) continue;
    frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

// One floating tooltip for deck words, positioned in the viewport so it is
// never clipped by the scrolling chat log. With a mouse, hovering shows the
// definition and a click opens the card. Without one (phone, tablet) the first
// tap shows the definition and a second tap on the same word opens the card;
// `armed` is the word whose definition a tap, not an emulated mouseover, put up.
(() => {
  const tip = $('tip');
  let anchor = null, armed = null;
  const coarse = () => window.matchMedia('(hover: none)').matches;
  function show(el) {
    anchor = el; tip.hidden = false;
    // In a story a word opens a chat about its card on the spot; elsewhere it deals the card in Review.
    const more = el.dataset.storyCard || (el.dataset.card && el.closest('[data-view="story"]')) ? 'ask the tutor about it' : el.dataset.card ? 'open the card' : '';
    tip.innerHTML = esc(el.dataset.tip) + (more ? `<span class="tip-more">${coarse() ? 'Tap again to ' : 'Click to '}${more}</span>` : '');
    const r = el.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight;
    const x = Math.min(Math.max(8, r.left), window.innerWidth - tw - 8);
    let y = r.bottom + 8;
    if (y + th > window.innerHeight - 8) y = r.top - th - 8;
    tip.style.left = `${x}px`; tip.style.top = `${y}px`;
  }
  function hide() { anchor = null; armed = null; tip.hidden = true; }
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest?.('.deckword');
    if (el) show(el); else if (anchor) hide();
  });
  document.addEventListener('focusin', (e) => { const el = e.target.closest?.('.deckword'); if (el) show(el); });
  document.addEventListener('focusout', (e) => { if (e.target.closest?.('.deckword')) hide(); });
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.('.deckword');
    if (!el) return;
    e.stopPropagation();
    const cardId = el.dataset.storyCard || el.dataset.card;
    if (!cardId) { if (anchor === el && !tip.hidden) hide(); else show(el); return; }
    if (coarse() && armed !== el) { show(el); armed = el; return; }
    hide();
    if (el.dataset.storyCard || el.closest('[data-view="story"]')) { openStoryChat(cardId, el); return; }
    openCard(cardId, el.closest('#sheet') ? 'sheet' : el.closest('#chat-box') ? 'chat' : 'explanation');
  });
  document.addEventListener('keydown', (e) => {
    const el = e.target.closest?.('.deckword');
    const cardId = el && (el.dataset.storyCard || el.dataset.card);
    if (!cardId || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault(); hide();
    if (el.dataset.storyCard || el.closest('[data-view="story"]')) openStoryChat(cardId, el);
    else openCard(cardId, 'keyboard');
  });
  document.addEventListener('scroll', hide, true);
})();

// ---------- state ----------

async function refresh() {
  const s = await api('/api/state');
  Object.assign(state, { grammar: s.grammar, cards: s.cards, beliefs: s.beliefs, practice: s.practice, saved: s.saved || null, plugins: s.plugins || [], songs: s.songs || [], stats: s.stats, context: s.context || [], suggestions: s.suggestions || [] });
  if (state.mode?.startsWith('plugin:') && !keptPlugins().some((p) => `plugin:${p.id}` === state.mode)) state.mode = null;
  if (state.mode?.startsWith('song:') && !readySongs().some((s) => `song:${s.id}` === state.mode)) { state.mode = null; state.songRun = null; }
  deckKey = '';
  queueAsks();
  renderStats();
  renderSuggestions();
  renderTab();
  redrawSheet();
}

// Labels the markup carries in Serbian, rewritten for the learner's language.
let languageApplied = '';
function applyLanguage() {
  const L = LANG();
  if (languageApplied === L.code) return;
  languageApplied = L.code;
  // Chinese characters beside Vietnamese words are drawn with Chinese glyphs, everywhere on the page (style.css).
  document.body.classList.toggle('han-sc', L.hanLang === 'zh-Hans');
  document.body.classList.toggle('han-tc', L.hanLang === 'zh-Hant');
  for (const el of document.querySelectorAll('[data-lang-name]')) el.textContent = L.name;
  const filter = document.getElementById('cards-filter');
  if (filter) filter.placeholder = `Find a card: ${L.name}, English, hint or grammar point`;
  const songLang = document.getElementById('song-lang');
  if (songLang) {
    songLang.title = `${L.name} lines get their English meaning on the back; English lines get their ${L.name} on the front`;
    for (const o of songLang.options) if (o.value === 'sr') o.textContent = `${L.name} song`;
  }
  document.documentElement.setAttribute('data-lang', L.code);
}
function renderStats() {
  applyLanguage();
  const s = state.stats;
  const chip = (n, label, cls) => `<span class="chip ${cls}"><b>${n}</b>${label}</span>`;
  $('stats').innerHTML = chip(s.cards, 'cards', 'blue') + chip(s.reviews, 'reviews', 'green') + chip(s.declines, 'declines', 'red') + chip(s.beliefs.active, 'beliefs', 'orange');
  // The Focus pill: the decisions waiting on her, and nothing else, so it reaches zero when she has answered them.
  const n = s.focus?.needsYou || 0;
  const pf = $('pill-focus'); pf.textContent = n; pf.classList.toggle('on', n > 0);
}
async function refreshStats() {
  try { state.stats = (await api('/api/stats')); renderStats(); } catch {}
}

// ---------- tabs ----------

// The old "What the tutor thinks" and "Practice" tabs are one tab now; their links still work.
const LEGACY_TABS = { model: 'focus', practice: 'focus' };
function setTab(tab) {
  tab = LEGACY_TABS[tab] || tab;
  if (!['review', 'focus', 'story', 'songs', 'exercises', 'cards', 'log'].includes(tab)) tab = 'review';
  if (state.tab === 'story' && tab !== 'story') { storyFileQuietly(); hideStoryAsk(); if (storyAudio.playing !== null) stopSpeaking(); }
  state.tab = tab;
  setCardUrl(tab === 'review' && state.current ? state.current.id : null);   // the card link belongs to Review only
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  document.querySelectorAll('.view').forEach((v) => (v.hidden = v.dataset.view !== tab));
  $('main').classList.toggle('wide', ['review', 'focus', 'story', 'songs', 'exercises'].includes(tab));
  if (tab === 'focus') {
    renderStats();
    api('/api/seen/focus', { method: 'POST' }).then((r) => { state.stats = r.stats; renderStats(); }).catch(() => {});
  }
  renderTab();
}

function renderTab() {
  ({ review: renderReview, focus: renderFocus, story: renderStory, songs: renderSongs, exercises: renderExercises, cards: renderCards, log: renderLog })[state.tab]?.();
}

window.addEventListener('hashchange', () => setTab(location.hash.slice(1) || 'review'));

// ---------- review ----------

async function renderReview() {
  const empty = state.cards.length === 0;
  $('review-empty').hidden = !empty;
  $('review-card').hidden = empty;
  renderFocusStrip();
  if (empty) return;
  // The proactive step runs in the background: any active belief without
  // practice yet gets a set written and slipped into the rotation. She hears
  // about it as a card dealt into the deck, at most one every five cards.
  if (state.beliefs.some((bl) => bl.status === 'active' && !state.practice.some((p) => p.beliefId === bl.id))) kickProactive();
  renderModeBar();
  // Opened from a link to one card: that card, instead of the chooser or the next due one.
  if (linkedCardId) { const id = linkedCardId; linkedCardId = null; return openCard(id, 'link'); }
  if (opening) return;   // that card is on its way (refresh and setTab both render at boot): nothing else is dealt over it
  if ((!state.mode || state.choosing) && !state.focusSet) { if (!state.current && !state.asking) showChooser(); return; }
  if (!state.current && !state.asking) await nextCard();
}
// The card named in the URL the app opened with (?card=<id>), until Review has dealt it.
let linkedCardId = null;

// ---- three ways to review, chosen when the app opens, switchable above the deck ----

const MODES = [
  { id: 'srs', name: 'Spaced repetition', blurb: 'Cards as they come due, new ones when nothing is. The tutor\'s practice is mixed in.' },
  { id: 'practice', name: 'Practice sets', blurb: 'Only the cards the tutor wrote for your Focus notes. Ten right answers a day.' },
  { id: 'missed', name: 'Recently missed', blurb: 'What you got wrong today, in any mode, until you get each one right.' },
];
// Kept exercises are modes too, listed after the three built in; so is every song she has pasted.
const allModes = () => [...MODES, ...pluginModes(), ...songModes()];
// What a mode has to offer right now, from the stats that ride along with every review.
function modeCount(id) {
  if (id.startsWith('plugin:')) return { n: 1, text: 'an exercise you asked for' };
  if (id.startsWith('song:')) return songCount(id.slice(5));
  const m = state.stats.modes?.[id];
  if (!m) return { n: 0, text: '' };
  // due is the day's quota (15) less what she has got right today; it only moves on a correct answer.
  if (id === 'srs') return { n: m.due + m.unseen, text: (m.due ? `${m.due} due` : 'Done for today') + (m.unseen ? ` · ${m.unseen} new` : '') };
  // practice has its own quota (10 right answers a day); the sets stay available once it is met.
  if (id === 'practice') {
    const quota = m.due == null ? '' : m.due ? `${m.due} to go · ` : 'Done for today · ';
    return { n: m.cards, text: m.cards ? `${quota}${m.cards} cards in ${m.sets} ${m.sets === 1 ? 'set' : 'sets'}` : 'No sets yet' };
  }
  // cards: what she got wrong in the window, in any mode; left: the ones she has not since got right, which is what the mode deals.
  if (!m.cards) return { n: 0, text: 'Nothing missed today' };
  return { n: m.left, text: `${m.cards} ${m.cards === 1 ? 'card' : 'cards'} missed ${m.window}` + (m.left === m.cards ? '' : m.left ? ` · ${m.left} to clear` : ' · all cleared') };
}
function renderModeBar() {
  const el = $('mode-bar');
  el.hidden = !state.cards.length;
  el.innerHTML = allModes().map((m) => {
    const c = modeCount(m.id);
    return `<button type="button" role="tab" class="mode-btn${state.mode === m.id ? ' on' : ''}" data-mode="${m.id}" aria-selected="${state.mode === m.id}" ${c.n || state.mode === m.id ? '' : 'disabled'}>${m.name}<span class="mode-n">${esc(c.text)}</span></button>`;
  }).join('');
  // Not a way to review: what the tutor saved and she has not answered, one tap away while she reviews.
  const sv = savedChip();
  if (sv) el.insertAdjacentHTML('beforeend', `<button type="button" class="mode-btn saved-btn" id="btn-saved" aria-haspopup="dialog">Saved<span class="mode-n">${esc(sv)}</span></button>`);
  el.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode, 'bar')));
  if (sv) $('btn-saved').onclick = openSaved;
}
// The chooser dealt into the deck when the app opens: the same three, with room to explain each.
function showChooser() {
  state.current = null; state.asking = null;
  setCardUrl(null);
  hidePlugin();
  $('deck').hidden = false;
  resetChat();
  $('flash').hidden = true;
  for (const id of ['actions-front', 'actions-back', 'gesture-hint', 'explanation', 'diagnosis-box', 'chat-box']) $(id).hidden = true;
  const card = $('flash-ask');
  card.hidden = false;
  card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
  $('ask-label').textContent = 'Review';
  state.choosing = true;
  savedDue = false;   // this is the opening card: the list has had its showing for this visit
  // What the tutor saved out of her chats since she was last here, above the modes: tick, or go straight on.
  const open = savedGroups().filter((g) => g.open);
  const nOpen = open.reduce((n, g) => n + g.items.length, 0);
  const savedBlock = open.length ? `<div class="saved-open" id="saved-open">
      <div class="ask-q">Last time the tutor saved ${nCards(nOpen)} from ${open.length === 1 ? 'your chat' : `your ${open.length} chats`}</div>
      <div class="muted small">${nOpen === 1 ? 'It is' : 'They are'} not in your reviews. Tick what you want and it comes up first.</div>
      ${savedListHtml(open)}
    </div>` : '';
  $('ask-body').innerHTML = `${savedBlock}<div class="ask-q">How do you want to review today?</div>${open.length ? '<div class="muted small">Or go straight on: the list waits under Saved.</div>' : ''}<div class="chooser">${allModes().map((m) => {
    const c = modeCount(m.id);
    return `<button type="button" class="choice" data-mode="${m.id}" ${c.n ? '' : 'disabled'}><b>${m.name}</b><span>${esc(m.blurb)}</span><em>${esc(c.text)}</em></button>`;
  }).join('')}</div>`;
  $('ask-actions').innerHTML = '';
  card.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode, 'chooser')));
  state.savedShowing = open.length ? [...new Set(open.flatMap((g) => g.sets))] : null;
  if (open.length) {
    bindSavedList($('saved-open'), open, { via: 'open' });
    const key = state.savedShowing.join(',');
    if (savedShownKey !== key) { savedShownKey = key; logUi('saved_shown', { cards: nOpen, chats: open.length }); }
  }
}
async function setMode(mode, via) {
  if (!allModes().some((m) => m.id === mode)) return;
  if (grading) return;
  state.mode = mode;
  try { sessionStorage.setItem('ll-mode', mode); } catch {}
  logUi('mode_chosen', { mode, via });
  // The opening card listed saved cards and she went on to review: seen, not answered. Nothing is dropped.
  if (state.savedShowing) { const sets = state.savedShowing; state.savedShowing = null; api('/api/practice/saved/offered', { method: 'POST', body: { sets } }).catch(() => {}); }
  fileChatQuietly();
  leaveSet();
  state.songRun = mode.startsWith('song:') ? { songId: mode.slice(5), graded: {} } : null;
  state.current = null; state.asking = null;
  renderModeBar();
  renderFocusStrip();
  await nextCard();
}
// A mode with nothing left in it: say so on the card and offer the others.
function showModeEmpty() {
  state.current = null; state.asking = null;
  $('flash').hidden = true;
  for (const id of ['actions-front', 'actions-back', 'gesture-hint', 'explanation', 'diagnosis-box', 'chat-box']) $(id).hidden = true;
  const card = $('flash-ask');
  card.hidden = false;
  card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
  const m = allModes().find((x) => x.id === state.mode);
  $('ask-label').textContent = m.name;
  $('ask-body').innerHTML = state.mode === 'missed'
    ? '<div class="ask-q">Nothing left here. Every card you missed recently, you have since got right.</div>'
    : state.mode === 'practice'
      ? '<div class="ask-q">No practice cards yet.</div><div class="muted small">The tutor writes five for each note on Focus. Tell it something you get wrong, or press <i>I don\'t get this</i> on a card.</div>'
      : state.mode?.startsWith('song:')
        ? '<div class="ask-q">This song has no cards yet.</div><div class="muted small">Its lines are still being translated, or that failed. See the Songs tab.</div>'
        : '<div class="ask-q">Nothing to review.</div>';
  $('ask-actions').innerHTML = allModes().filter((x) => x.id !== state.mode).map((x) => `<button type="button" class="btn ${x.id === 'srs' ? 'primary' : ''}" data-mode="${x.id}" ${modeCount(x.id).n ? '' : 'disabled'}>${x.name}</button>`).join('');
  card.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode, 'empty')));
}

// ---- studying one set on purpose: a strip above the card while it lasts ----

function renderFocusStrip() {
  renderSongStrip();
  const el = $('focus-strip');
  const set = state.focusSet && state.practice.find((p) => p.id === state.focusSet);
  el.hidden = !set;
  if (!set) return;
  const own = state.cards.filter((c) => c.practiceSetId === set.id);
  const done = state.focusRun ? own.filter((c) => state.focusRun.graded[c.id]).length : 0;
  el.innerHTML = `<span class="belief-point">${esc(pointLabel(set.grammarPoint))}</span><span class="grow">Trying ${(own.length || set.cards.length) === 1 ? 'this card' : `these ${own.length || set.cards.length}`}${realPoint(set.grammarPoint) ? '' : `: ${esc(set.statement)}`} · ${done} graded</span><button type="button" class="btn tiny" id="btn-focus-stop">Back to all cards</button>`;
  $('btn-focus-stop').onclick = async () => {
    leaveSet(); state.current = null;
    fileChatQuietly();
    renderFocusStrip();
    await nextCard();
  };
}

// One pass through a set: which of its cards she has graded, and how. Ends with the score.
function enterSet(setId) { state.focusSet = setId; state.focusRun = { setId, graded: {} }; state.current = null; state.asking = null; }
function leaveSet() { state.focusSet = null; state.focusRun = null; }
// What the next card must not be: the current one, plus, inside a set, every card already graded this pass.
const nextExclude = () => [state.current?.id, ...(state.focusSet && state.focusRun ? Object.keys(state.focusRun.graded) : []), ...(!state.focusSet && state.songRun ? Object.keys(state.songRun.graded) : [])].filter(Boolean).join(',');
const nextUrl = () => `/api/next?exclude=${encodeURIComponent(nextExclude())}&mode=${state.mode || 'srs'}${state.focusSet ? `&set=${state.focusSet}` : ''}`;

// The last card of the set is graded: the score for this pass, and where to go next.
function showSetDone(own) {
  const run = state.focusRun;
  const set = state.practice.find((p) => p.id === run.setId);
  const got = own.filter((c) => run.graded[c.id] === 'got').length;
  state.current = null; state.asking = null;
  $('flash').hidden = true;
  for (const id of ['actions-front', 'actions-back', 'gesture-hint', 'explanation', 'diagnosis-box', 'chat-box']) $(id).hidden = true;
  const card = $('flash-ask');
  card.hidden = false;
  card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
  $('ask-label').textContent = 'Set done';
  $('ask-body').innerHTML = `<div class="ask-q"><b>${got} of ${own.length}</b>${onTopic(set)}.</div><div class="muted small">${got === own.length ? 'All of them. Five right in a row and the tutor marks this note done on its own; its cards then come round less often.' : 'The ones you missed come back sooner on their own.'}</div>`;
  $('ask-actions').innerHTML = '<button type="button" class="btn primary" data-go="again">Go again</button><button type="button" class="btn" data-go="focus">Back to Focus</button><button type="button" class="btn ghost" data-go="all">Keep reviewing</button>';
  card.querySelectorAll('[data-go]').forEach((btn) => {
    btn.onclick = async () => {
      const go = btn.dataset.go;
      if (go === 'again') { state.focusRun = { setId: run.setId, graded: {} }; renderFocusStrip(); return nextCard(); }
      leaveSet();
      if (go === 'focus') { card.hidden = true; location.hash = '#focus'; return; }
      renderFocusStrip();
      await nextCard();
    };
  });
  renderFocusStrip();
  logUi('set_finished', { setId: run.setId, got, total: own.length });
}

// ---- proactive practice, written in the background ----

let proactiveKick = null;
function kickProactive() {
  if (proactiveKick) return;
  proactiveKick = api('/api/practice/proactive', { method: 'POST' })
    .then(async (r) => {
      if (!r.set) return;
      await refresh();                // the new set shows up in Focus and, in time, as a card in the deck
    })
    .catch(() => {})
    .finally(() => { proactiveKick = null; });
}

// ---- cards ----

async function nextCard() {
  // Once a visit, if the tutor saved cards since the last one: the opening card first, with the list on it.
  if (savedDue) { savedDue = false; if (!state.focusSet && savedGroups().some((g) => g.open)) return showChooser(); }
  state.choosing = false;
  if (state.mode?.startsWith('plugin:') && !state.focusSet) return showPlugin(state.mode.slice(7));
  hidePlugin();
  $('deck').hidden = false;
  resetChat();
  // Trying one set: no interstitials, and once every card is graded this pass, the score.
  if (state.focusSet) {
    const own = state.cards.filter((c) => c.practiceSetId === state.focusSet);
    if (state.focusRun && own.length && own.every((c) => state.focusRun.graded[c.id])) return showSetDone(own);
  }
  // No mode chosen yet (she came in through a Focus set or a deck word): back to the chooser.
  if (!state.mode && !state.focusSet) return showChooser();
  // Walking a song: in sung order, and once every word is graded this pass, the score.
  if (state.mode?.startsWith('song:') && !state.focusSet) {
    const songId = state.mode.slice(5);
    if (state.songRun?.songId !== songId) state.songRun = { songId, graded: {} };
    const song = state.songs.find((s) => s.id === songId);
    if (song?.status === 'ready' && song.items.every((w) => state.songRun.graded[w.cardId])) return showSongDone(song);
  } else state.songRun = null;
  // Decisions are dealt between cards in spaced repetition only; the other two modes are drills.
  const ask = state.focusSet || (state.mode && state.mode !== 'srs') ? null : takeAsk();
  if (ask) return showAsk(ask);
  state.asking = null;
  $('flash-ask').hidden = true;
  $('flash').hidden = false;
  $('gesture-hint').hidden = false;
  const { card, lastChatId } = await api(nextUrl());
  state.current = card;
  if (!card) {
    if (state.focusSet) { leaveSet(); renderFocusStrip(); toast('That set has no cards yet.'); return nextCard(); }
    return showModeEmpty();
  }
  dealCard(card, lastChatId);
}

// ---- the trail: the cards dealt this sitting, so she can walk back through them ----
//
// Like a browser's history: back shows the card before this one, forward
// returns, and a card dealt after going back replaces what was ahead. shown:
// she has seen its answer, so walking to it deals it already revealed.
const trail = [];   // { id, shown }, oldest first
let trailAt = -1;   // where she is in it; short of the end once she has gone back
function renderTrail() {
  $('btn-card-back').hidden = trailAt <= 0;
  $('btn-card-forward').hidden = trailAt >= trail.length - 1;
}
let walking = false;
async function walkTrail(step) {
  const to = trailAt + step;
  if (walking || opening || grading || skipping || !trail[to]) return;
  walking = true;
  try {
    const { card, lastChatId } = await api(`/api/cards/${encodeURIComponent(trail[to].id)}`);
    logUi('card_walk', { cardId: card.id, step, fromCardId: state.current?.id || null });
    fileChatQuietly();
    if (state.focusSet && card.practiceSetId !== state.focusSet) leaveSet();
    trailAt = to;
    dealCard(card, lastChatId, { walked: true });
    renderFocusStrip();
    if (trail[to].shown) await reveal();
  } catch (err) {
    // A card deleted since it was dealt: drop it from the trail rather than stop her there.
    if (/unknown card/i.test(err.message)) { trail.splice(to, 1); if (to < trailAt) trailAt -= 1; renderTrail(); }
    toast(err.message);
  }
  finally { walking = false; }
}
$('btn-card-back').onclick = (e) => { e.stopPropagation(); walkTrail(-1); };
$('btn-card-forward').onclick = (e) => { e.stopPropagation(); walkTrail(1); };

// Put one card on the table, front up, with its last chat loading above the live one.
// How long the card on the table has been up, and since when its back has shown; the grade event reports both.
let cardClock = null;
function dealCard(card, lastChatId, { walked = false } = {}) {
  state.current = card; state.asking = null; state.choosing = false;
  cardClock = { id: card.id, shown: performance.now(), revealed: null };
  track('card_shown', { cardId: card.id, mode: state.mode, walked, set: state.focusSet || null, serbianOn: serbianSide(card) });
  setCardUrl(card.id);
  if (!walked && trail[trailAt]?.id !== card.id) {
    trail.length = trailAt + 1;
    trail.push({ id: card.id, shown: false });
    if (trail.length > 100) trail.shift();
    trailAt = trail.length - 1;
  }
  renderTrail();
  $('deck').hidden = false;
  resetChat();
  $('flash-ask').hidden = true;
  $('flash').hidden = false;
  $('gesture-hint').hidden = false;
  card.lastChatId = lastChatId || null;
  loadPrior(card);
  $('flash-tags').innerHTML = card.tags.map(gpill).join('') + originPill(card);
  $('flash-word').textContent = card.front;
  $('flash-back-text').textContent = card.back;
  $('flash-note').textContent = card.note || '';
  $('btn-copy-note').hidden = !card.note;
  $('flash-back').hidden = true;
  // She hears the Serbian as soon as she sees it: the front now (all of it,
  // or only its Serbian when an English prompt carries a Serbian sentence to
  // fill in), and, on a card made the other way round, the back when it is
  // turned over. English is never said unasked: a card with no Serbian waits for a tap.
  const heard = serbianSide(card);
  $('flash-lang').textContent = heard === 'back' ? `en → ${LANG().code}` : heard === 'front' ? `${LANG().code} → en` : 'en → en';
  $('btn-speak-back').hidden = heard !== 'back';
  stopSpeaking();
  const saidNow = autoplay && spoken(card, 'front').lang !== 'en';
  if (saidNow) speakCard(card, 'front', { auto: true });
  prefetchAudio(card, saidNow ? 'back' : null);
  const flash = $('flash');
  flash.classList.remove('fly-left', 'fly-right', 'revealed', 'dragging');
  flash.style.transform = ''; flash.style.transition = ''; flash.style.setProperty('--dx', 0);
  flash.style.animation = 'none'; void flash.offsetWidth; flash.style.animation = '';
  $('actions-front').hidden = false;
  $('actions-back').hidden = true;
  for (const id of ['explanation', 'diagnosis-box', 'chat-box']) $(id).hidden = true;
  $('explanation').innerHTML = '';
  const pos = songPosition(card);
  $('flash-stat').textContent = (pos ? `${pos.song.unit === 'word' ? 'word' : 'line'} ${pos.i} of ${pos.n} · ` : '') + (card.reviews ? `seen ${card.reviews}× · missed ${card.lapses || 0}×` : pos ? 'new' : '');
  renderSongStrip();
}

// A deck word was clicked, in an explanation, a chat or a replayed chat on
// Focus: deal that card instead of the next due one, already revealed, with
// her last chat about it above the live chat. The card she leaves was not
// graded, so it comes round again; a chat in progress is filed first. A set
// she was studying is left unless the card belongs to it.
// The card in the address bar: ?card=<id> while a card is dealt, so the URL
// can be copied and sent, and opens on that card for whoever has it in their
// deck. Cards are per learner, so a link to hers works signed in as her.
const cardUrl = (id) => `${location.origin}${location.pathname}?card=${encodeURIComponent(id)}#review`;
function setCardUrl(id) {
  const url = `${location.pathname}${id ? `?card=${encodeURIComponent(id)}` : ''}${location.hash}`;
  if (`${location.pathname}${location.search}${location.hash}` !== url) llReplaceState(null, '', url);
}
$('btn-copy-link').onclick = async (e) => {
  e.stopPropagation();
  if (!state.current) return;
  try { await copyText(cardUrl(state.current.id)); toast('Link to this card copied.'); }
  catch (err) { toast(err.message); }
};

let opening = false;
async function openCard(cardId, from = 'explanation') {
  if (opening || grading) return;
  const here = state.tab === 'review' && state.current?.id === cardId && !$('deck').hidden && !$('flash').hidden;
  if (here) { closeAllSheets(); return reveal(); }
  opening = true;
  try {
    const { card, lastChatId } = await api(`/api/cards/${encodeURIComponent(cardId)}`);
    logUi('deckword_open', { cardId, from, fromCardId: state.current?.id || null });
    fileChatQuietly();
    closeAllSheets();
    if (state.focusSet && card.practiceSetId !== state.focusSet) leaveSet();
    dealCard(card, lastChatId);
    renderFocusStrip();
    if (state.tab !== 'review') { if (location.hash !== '#review') location.hash = '#review'; setTab('review'); }
    await reveal();
    $('flash').scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  } catch (err) { toast(from === 'link' && /unknown card/i.test(err.message) ? 'No card with that id in this deck. A link to someone else\'s card opens when you are signed in as them.' : err.message); }
  finally { opening = false; }
}

// "new card": show another one without grading this one. A chat in progress
// is filed first so nothing is lost.
let skipping = false;
$('btn-skip').onclick = async (e) => {
  e.stopPropagation();
  if (skipping || grading || !state.current) return;
  skipping = true;
  try {
    fileChatQuietly();
    api('/api/cards/' + state.current.id + '/skipped', { method: 'POST' }).catch(() => {});
    await nextCard();
  } catch (err) { toast(err.message); }
  skipping = false;
};

// Reveal: answer, explanation under it, chat column beside it. The next
// card's explanation is fetched in the background so it is usually instant.
$('btn-show').onclick = () => reveal();
async function reveal() {
  if (!$('flash-back').hidden || !state.current) return;
  $('flash-back').hidden = false;
  $('flash').classList.add('revealed');
  if (cardClock?.id === state.current.id) { cardClock.revealed = performance.now(); track('card_revealed', { cardId: state.current.id, sinceShown: Math.round(cardClock.revealed - cardClock.shown) }); }
  $('actions-front').hidden = true;
  $('actions-back').hidden = false;
  $('chat-box').hidden = false;
  if (trail[trailAt]?.id === state.current.id) trail[trailAt].shown = true;
  if (serbianSide(state.current) === 'back') speakCard(state.current, 'back', { auto: true });
  scrollChat();   // the earlier chat, if any, opens at its most recent line
  await loadExplanation(state.current.id);
  prefetchNext();
}

// ---- the explanation: the tutor's first message in the chat, with its lead repeated under the card ----
//
// The whole text (meaning, the words, the hint, the grammar, remember it as)
// is the first message in the chat, ahead of any earlier chat, so a question
// reads as a follow-up to it. Under the card stays the lead only: the meaning,
// the words and the hint.

// The text up to the grammar. The model marks sections with "### " headers or
// bold lead lines; cut at the first that opens the grammar or the chunk to
// remember. No such section: the whole text stays under the card.
function explanationLead(text) {
  const lines = String(text || '').split('\n');
  const cut = lines.findIndex((l) => /^(?:#{1,4}\s*|\*\*\s*)(the grammar|grammar|remember it as|remember)\b/i.test(l.trim()));
  return cut > 0 ? lines.slice(0, cut).join('\n').trim() : text;
}

// One explanation, in both places. foot: what sits under the chat message.
function renderExplanation(text, foot = '') {
  const intro = $('chat-intro'), box = $('explanation');
  intro.hidden = false;
  intro.innerHTML = `${madeLine(state.current)}<div class="msg assistant intro">${md(text)}${foot}</div>`;
  bindChatLinks(intro);
  box.hidden = false;
  box.className = 'explanation';
  box.innerHTML = md(explanationLead(text));
  decorateDeckWords(intro.querySelector('.intro'), state.current?.front);
  decorateDeckWords(box, state.current?.front);
}
function explanationBusy(label) {
  const intro = $('chat-intro'), box = $('explanation');
  intro.hidden = false;
  intro.innerHTML = `${madeLine(state.current)}<div class="msg assistant thinking"><span class="dots"><i></i><i></i><i></i></span><span class="thinking-label">${esc(label)}</span></div>`;
  bindChatLinks(intro);
  box.hidden = false;
  box.className = 'explanation loading';
  box.innerHTML = `<span class="dots"><i></i><i></i><i></i></span><span>${esc(label)}</span>`;
}
function explanationFailed(message, retry = null) {
  const intro = $('chat-intro'), box = $('explanation');
  intro.hidden = false;
  intro.innerHTML = `${madeLine(state.current)}<div class="msg assistant"><p class="muted">${esc(message)}${retry ? ' <button type="button" class="btn tiny" id="btn-explain-retry">Try again</button>' : ''}</p></div>`;
  bindChatLinks(intro);
  if (retry) $('btn-explain-retry').onclick = retry;
  box.hidden = true;
  box.innerHTML = '';
}
// Once the explanation is in: with an earlier chat she opens at its latest line; without one, the explanation reads from the top.
function settleChatScroll() {
  if ($('chat-box').hidden) return;
  if ($('chat-prior').hidden) $('chat-scroll').scrollTop = 0; else scrollChat();
}

async function loadExplanation(cardId) {
  explanationBusy('Writing the explanation…');
  try {
    const r = await api(`/api/cards/${cardId}/explain`);
    if (state.current?.id !== cardId) return;
    renderExplanation(r.text, `<div class="exp-foot"><span class="muted small">Something off?</span><button type="button" class="btn tiny ghost" id="btn-explain-flag">Looks wrong, rewrite it</button></div>`);
    $('btn-explain-flag').onclick = () => flagExplanation(cardId);
    state.current.explanation = { ...(state.current.explanation || {}), text: r.text, next: r.next || null };
    if (!chatId) setAsk(r.next || null);
    settleChatScroll();
    api(`/api/cards/${cardId}/viewed`, { method: 'POST' }).catch(() => {});
  } catch (err) {
    if (state.current?.id !== cardId) return;
    explanationFailed(`Couldn't write the explanation: ${err.message}`, () => loadExplanation(cardId));
  }
}

// She thinks the explanation is wrong: say so, and get a more careful rewrite.
async function flagExplanation(cardId) {
  explanationBusy('Checking it again, more carefully…');
  try {
    const r = await api(`/api/cards/${cardId}/explain/flag`, { method: 'POST' });
    if (state.current?.id !== cardId) return;
    renderExplanation(r.text, `<div class="exp-foot"><span class="muted small">Rewritten. Still off? Ask below and it will be filed against the card.</span></div>`);
    state.current.explanation = { ...(state.current.explanation || {}), text: r.text, next: r.next || null };
    if (!chatId) setAsk(r.next || null);
    settleChatScroll();
    toast('Rewritten. The flag is logged against the card.');
  } catch (err) {
    if (state.current?.id !== cardId) return;
    explanationFailed(`Couldn't rewrite it: ${err.message}`);
  }
}

let prefetching = null;
function prefetchNext() {
  if (prefetching) return;
  prefetching = api(nextUrl())
    .then((r) => { if (r.card) prefetchAudio(r.card); return r.card && !r.card.explanation && llTutorReady() ? api(`/api/cards/${r.card.id}/explain`) : null; })
    .catch(() => {})
    .finally(() => { prefetching = null; });
}

let grading = false;
async function grade(result) {
  if (grading || !state.current || $('deck').hidden) return;
  grading = true;
  try { await review(result); }
  catch (err) { toast(err.message); $('flash').classList.remove('fly-left', 'fly-right'); $('flash').style.transform = ''; }
  finally { grading = false; }
}

async function review(result) {
  if (cardClock?.id === state.current.id) {
    const t = performance.now();
    track('card_graded', { cardId: state.current.id, result, mode: state.mode, sinceShown: Math.round(t - cardClock.shown), sinceRevealed: cardClock.revealed ? Math.round(t - cardClock.revealed) : null });
  }
  const flash = $('flash');
  flash.style.transition = ''; flash.style.transform = '';
  flash.classList.remove('dragging');
  flash.classList.add(result === 'got' ? 'fly-right' : 'fly-left');
  const flown = new Promise((res) => setTimeout(res, 300));
  const r = await api('/api/review', { method: 'POST', body: { cardId: state.current.id, result } });
  await flown;
  const prevModes = state.stats.modes;
  state.stats = r.stats; renderStats(); renderModeBar();
  cheerIfDone(prevModes, r.stats.modes);
  sinceAsk += 1;
  if (state.focusRun && state.current.practiceSetId === state.focusRun.setId) state.focusRun.graded[state.current.id] = result;
  if (state.songRun && !state.focusSet && state.mode === `song:${state.songRun.songId}`) state.songRun.graded[state.current.id] = result;
  if (r.inferred.length) toast(`The tutor noticed something in your misses on ${r.inferred.map((b) => gname(b.grammarPoint)).join(', ')}. It will ask you about it between cards.`);
  if (r.promoted) {
    state.practice = [r.promoted, ...state.practice.filter((p) => p.id !== r.promoted.id)];
    deckKey = '';
    toast(`${nCards(r.promoted.cards.length)} you asked about on ${gname(r.promoted.grammarPoint)} ${r.promoted.cards.length === 1 ? 'is' : 'are'} in your reviews now: you missed a card on it.`);
  }
  if (r.resolved?.length) {
    // The toast carries the undo; the cheer in the middle of the page, confetti and all, is so the moment is not missed.
    cheer('Five in a row. That one is done.', r.resolved.map(topicOf).join('; '));
    toast(`Five in a row: ${r.resolved.map(topicOf).join('; ')}. Marked done; its cards will come round less often.`, { label: 'Reopen', fn: () => r.resolved.forEach((b) => itemAction(b.id, 'active')) });
  }
  fileChatQuietly();
  await refresh();
  await nextCard();
}
$('btn-got').onclick = () => grade('got');

// ---- swipe: drag the card left/right to grade it ----

function makeSwipeable(el, { onRight, onLeft, onTap = null, enabled = () => true }) {
  const THRESHOLD = 90;
  let startX = 0, startY = 0, dx = 0, moved = false, pointerId = null, horizontal = null;

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, a, input, textarea, .deckword') || !enabled()) return;
    pointerId = e.pointerId; startX = e.clientX; startY = e.clientY; dx = 0; moved = false; horizontal = null;
    el.style.transition = 'none';
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointerId) return;
    const ddx = e.clientX - startX, ddy = e.clientY - startY;
    if (horizontal === null && (Math.abs(ddx) > 6 || Math.abs(ddy) > 6)) horizontal = Math.abs(ddx) > Math.abs(ddy);
    if (!horizontal) return;
    moved = true;
    dx = ddx;
    if (!el.hasPointerCapture(pointerId)) { try { el.setPointerCapture(pointerId); } catch {} }
    el.classList.add('dragging');
    el.style.transform = `translateX(${dx}px) rotate(${dx / 18}deg)`;
    el.style.setProperty('--dx', dx);
  });
  const end = (e) => {
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    el.classList.remove('dragging');
    if (moved && Math.abs(dx) > THRESHOLD && enabled()) {
      // Carry the swipe through: fly from where her finger left it.
      el.style.transition = 'transform 0.3s ease, opacity 0.3s ease';
      el.style.transform = `translateX(${dx > 0 ? 60 : -60}%) rotate(${dx > 0 ? 10 : -10}deg)`;
      el.style.opacity = '0';
      setTimeout(() => { el.style.opacity = ''; }, 320);
      (dx > 0 ? onRight : onLeft)();
      return;
    }
    // Snap back.
    el.style.transition = '';
    el.style.transform = '';
    el.style.setProperty('--dx', 0);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('click', (e) => {
    if (moved || e.target.closest('button, a, .deckword')) { moved = false; return; }
    onTap?.();
  });
}

makeSwipeable($('flash'), {
  onRight: () => grade('got'),
  onLeft: () => grade('missed'),
  onTap: () => { if ($('flash-back').hidden) $('btn-show').click(); },
  enabled: () => !grading && !state.asking,
});
document.addEventListener('keydown', (e) => {
  if (state.tab !== 'review') return;
  const a = document.activeElement;
  if (a && (/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(a.tagName) || a.isContentEditable)) return;
  if ($('deck').hidden || !state.current) return;
  if ((e.key === ' ' || e.key === 'Enter') && $('flash-back').hidden) { e.preventDefault(); $('btn-show').click(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); grade('got'); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); grade('missed'); }
});

// Hear the Serbian of the card: out loud as soon as she sees it, and again
// from the speaker button. The server's Serbian neural voice when a key is
// configured (stats.speech names it; the mp3 is made once per card and cached),
// else browser TTS with a voice that can actually say Serbian: Serbian first,
// else Croatian or Bosnian (same pronunciation for Latin-script text). Browser
// voices load asynchronously, so they are collected up front; with none
// installed the button says so instead of reading Serbian in an English voice.
let voices = [];
function loadVoices() { try { voices = speechSynthesis.getVoices() || []; } catch { voices = []; } }
if ('speechSynthesis' in window) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; }
const VOICE_HINT = { match: '^sr\\b|serbian|srpski', fallback: '^hr\\b|^bs\\b|croatian|bosnian|hrvatski', install: 'No Serbian voice on this device. Install one under Accessibility → Spoken Content → Voices (Serbian or Croatian both work), then reload.' };
const voiceHint = () => LANG().voiceHint || VOICE_HINT;
function browserVoice(lang = 'target') {
  if (!voices.length) loadVoices();
  const by = (re) => voices.filter((v) => re.test(v.lang) || re.test(v.name));
  const pick = (list) => list.find((v) => v.localService) || list[0];
  if (lang === 'en') return pick(voices.filter((v) => /^en(?![a-z])/i.test(v.lang))) || null;
  const h = voiceHint();
  return pick(by(new RegExp(h.match, 'i'))) || (h.fallback ? pick(by(new RegExp(h.fallback, 'i'))) : null) || null;
}

// Which side of a card is the Serbian one (so that only Serbian is ever said
// unasked) and what of a side is said aloud: lib/serbian.js, served as
// /serbian.js, with the deck itself as its dictionary, rebuilt when the cards change.
let dict = null, dictOf = null;
function dictionary() {
  if (dictOf !== state.cards) { dict = language.dictionary(state.cards); dictOf = state.cards; }
  return dict;
}
// 'front', 'back', or null when neither side can be called Serbian.
const serbianSide = (card) => language.targetSide(card, dictionary());
// { text, lang }: the side's Serbian (whole, or the Serbian pieces of a side
// that mixes the languages, "He's helping me. (On ___ pomaže.)" being said as
// "On ___ pomaže."), or the side itself in English when it has none.
const spoken = (card, side) => language.spoken(card, side, dictionary());

// The clip's URL carries a key of the text it says, so an edit to the Serbian
// (by hand, in a chat) is a new URL: the browser keeps each clip for a year,
// and the server, which caches by text, synthesises the new wording.
const textKey = (s) => { let h = 7; for (const ch of String(s || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0; return h.toString(36); };
const audioUrl = (card, side = 'front') => `/api/cards/${card.id}/audio?side=${side}&v=${textKey(spoken(card, side).text)}`;
// One player for every clip: iOS lets a page start sound on its own only
// through an audio element that has already been played from a touch.
const player = new (window.HostedPlayer || Audio)();
let speaking = 0;   // goes up each time the sound is stopped, so a clip's late callbacks can tell they are stale
// A story being read aloud through the same player: which line is sounding (or 'title'), and whether the next follows on its own.
const storyAudio = { playing: null, chain: false };
function stopSpeaking() {
  speaking += 1;
  try { speechSynthesis?.cancel?.(); } catch {}
  player.pause();
  for (const id of ['btn-speak', 'btn-speak-back']) $(id).classList.remove('on');
  if (storyAudio.playing !== null) { storyAudio.playing = null; storyAudio.chain = false; paintStoryPlaying(); }
}
// Fetching the mp3 ahead (the next card's while she reads this one) puts it in
// the browser cache and the server's, so it plays at once instead of after a synthesis round trip.
function prefetchAudio(card, side = null) {
  if (!state.stats.speech || !card) return;
  for (const s of side ? [side] : ['front', 'back']) {
    if (spoken(card, s).lang === 'en') continue;
    if (s === 'back' && serbianSide(card) !== 'back') continue;   // a back is only said on a card made the other way round
    const url = audioUrl(card, s), done = card.audioPrefetched || (card.audioPrefetched = {});
    if (done[s] === url) continue;   // once per wording: an edited card is fetched again
    done[s] = url;
    fetch(url).catch(() => {});
  }
}
function speakWithBrowser(text, btn, { lang = 'target', quiet = false } = {}) {
  const sorry = (msg) => { if (!quiet) toast(msg); };
  if (!('speechSynthesis' in window)) return sorry('No speech voices in this browser.');
  const v = browserVoice(lang);
  if (!v) return sorry(lang === 'en' ? 'No English voice on this device.' : voiceHint().install);
  const u = new SpeechSynthesisUtterance(text.replace(/_{2,}/g, '…'));   // a blank is a pause, not "underscore"
  u.voice = v; u.lang = v.lang; u.rate = 0.88;
  const mine = speaking;
  btn.classList.add('on');
  u.onstart = () => { if (speaking === mine) unheard = null; };
  u.onend = u.onerror = () => { if (speaking === mine) btn.classList.remove('on'); };
  speechSynthesis.speak(u);
}

// Browsers start sound unasked only on a page she has already touched. A card
// that appears before that (the app reopened on a deck) waits, and her first
// touch says it; that touch also plays the shared player once, which is what
// lets iOS play the cards after it.
let touched = false;
let unheard = null;   // { id, side }: the card that appeared before her first touch
const SILENCE = 'data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAACA' + 'gICA'.repeat(133);
const TOUCHES = ['pointerup', 'touchend', 'keydown', 'click'];
function firstTouch() {
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  touched = true;
  for (const t of TOUCHES) document.removeEventListener(t, firstTouch, true);
  const card = state.current, wait = unheard;
  unheard = null;
  if (card && wait?.id === card.id && state.tab === 'review' && !$('flash').hidden && (wait.side === 'front' || !$('flash-back').hidden)) return speakCard(card, wait.side, { auto: true });
  if (state.stats.speech) { player.onended = player.onerror = null; player.src = SILENCE; player.play().catch(() => {}); }
  else { try { speechSynthesis.speak(new SpeechSynthesisUtterance(' ')); } catch {} }
}
for (const t of TOUCHES) document.addEventListener(t, firstTouch, true);

// Auto-play is a switch in the top bar: on unless this device turned it off.
// Off, a card is only said when she taps its speaker.
let autoplay = true;
try { autoplay = localStorage.getItem('ll-autoplay') !== 'off'; } catch {}
$('btn-autoplay').setAttribute('aria-checked', String(autoplay));
$('btn-autoplay').onclick = () => {
  autoplay = !autoplay;
  try { localStorage.setItem('ll-autoplay', autoplay ? 'on' : 'off'); } catch {}
  $('btn-autoplay').setAttribute('aria-checked', String(autoplay));
  toast(autoplay ? 'Auto-play on: each card is read aloud as it appears.' : 'Auto-play off. The speaker on a card still plays it.');
  const card = state.current;
  const side = !card ? null : (!$('flash-back').hidden && serbianSide(card) === 'back') ? 'back' : spoken(card, 'front').lang !== 'en' ? 'front' : null;
  // Switched on with a card on the table: say it now, as proof. Switched off: stop mid-word.
  if (autoplay && side && state.tab === 'review' && !$('deck').hidden && !$('flash').hidden) speakCard(card, side, { auto: true });
  else stopSpeaking();
};

// Say one side of the card. auto: nobody tapped, the card just appeared; then
// a browser that will not start sound, or a device with no Serbian voice, is
// met with silence rather than a toast on every card.
function speakCard(card, side, { auto = false } = {}) {
  if (!card || !side) return;
  stopSpeaking();
  if (auto && !autoplay) return;
  const { text, lang } = spoken(card, side), btn = $(side === 'back' ? 'btn-speak-back' : 'btn-speak');
  // A side with no Serbian in it (the front of a card made the other way
  // round, or either side of a card with none): the device's English voice,
  // and only when she asks. A side that mixes the languages says only its Serbian.
  if (lang === 'en') { if (!auto) speakWithBrowser(text, btn, { lang: 'en' }); return; }
  if (auto && !touched) unheard = { id: card.id, side };
  if (!state.stats.speech) return speakWithBrowser(text, btn, { quiet: auto });
  const mine = speaking;
  const viaBrowser = () => { if (speaking === mine) { stopSpeaking(); speakWithBrowser(text, btn, { quiet: auto }); } };
  btn.classList.add('on');
  player.onended = () => { if (speaking === mine) stopSpeaking(); };
  player.onerror = viaBrowser;
  player.src = audioUrl(card, side);
  // play() must start inside the tap for iOS, so no awaiting before it.
  player.play().then(() => { if (speaking === mine) unheard = null; }, (err) => {
    if (speaking !== mine) return;
    if (auto && err?.name === 'NotAllowedError') return stopSpeaking();   // not touched yet: firstTouch says it
    viaBrowser();
  });
}
$('btn-speak').onclick = (e) => { e.stopPropagation(); speakCard(state.current, 'front'); };
$('btn-speak-back').onclick = (e) => { e.stopPropagation(); speakCard(state.current, 'back'); };

async function copyText(text) {
  try { return await navigator.clipboard.writeText(text); } catch {}
  // No clipboard API (an insecure origin, an older webview): the selection way.
  const ta = document.createElement('textarea');
  ta.value = text; ta.readOnly = true; ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('Could not copy.');
}
// One button beside each part of the card: the word, the answer, the hint under it.
const COPIED = { front: 'Word copied.', back: 'Answer copied.', note: 'Hint copied.' };
$('flash').querySelectorAll('[data-copy]').forEach((btn) => {
  btn.onclick = async (e) => {
    e.stopPropagation();
    const text = state.current?.[btn.dataset.copy];
    if (!text) return;
    try { await copyText(text); toast(COPIED[btn.dataset.copy]); }
    catch (err) { toast(err.message); }
  };
});
// And the pill in the card's foot: the whole card, a line for each part.
$('btn-copy-card').onclick = async (e) => {
  e.stopPropagation();
  const card = state.current;
  if (!card) return;
  try { await copyText([card.front, card.back, card.note].filter(Boolean).join('\n')); toast('Card copied.'); }
  catch (err) { toast(err.message); }
};
$('btn-missed').onclick = () => grade('missed');

// ---------- chat about this card ----------

let chatId = null;
let chatTrigger = 'ask';   // 'decline' is history: the "I don't get this" button is gone, she just types into the chat
let priorChatId = null;   // the earlier chat shown above the live one; the model gets it as context

// ---- the suggested next question ----
//
// The question box never shows a fixed example. It shows the question she
// would most plausibly ask next: the one the explanation ends with before any
// chat, then the one each reply ends with (the model writes it as the last
// line, "NEXT: …", which the server splits off). Enter on an empty box asks
// it; Tab writes it into the box without asking, so she can change it first;
// typing anything replaces it.
let nextAsk = null;
const ASK_DEFAULT = 'e.g. what does the ending on this word mean?';
function setAsk(question, fallback = ASK_DEFAULT) {
  nextAsk = question || null;
  const input = $('chat-input');
  input.placeholder = nextAsk || fallback;
  $('chat-keys').textContent = nextAsk ? ASK_KEYS : SEND_KEYS;
}
const ASK_KEYS = 'Enter asks the question in the box. Tab fills it in to edit. Shift+Enter for a new line.';
const SEND_KEYS = 'Enter sends. Shift+Enter for a new line.';
// Tab on an empty box: the suggestion becomes her text, unsent, cursor at the
// end. With anything typed, or nothing suggested, Tab moves focus as usual.
function fillAsk(e, question) {
  const input = e.target;
  if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return false;
  if (!question || input.value.trim()) return false;
  e.preventDefault();
  input.value = question;
  input.setSelectionRange(question.length, question.length);
  input.dispatchEvent(new Event('input', { bubbles: true }));   // grows the box to fit
  return true;
}

// New card: everything in the column goes, the earlier chat included.
function resetChat() {
  clearLiveChat();
  priorChatId = null;
  $('chat-prior').hidden = true;
  $('chat-prior').innerHTML = '';
  $('chat-intro').hidden = true;
  $('chat-intro').innerHTML = '';
  $('chat-title').textContent = 'Ask about this card';
  $('chat-hint').textContent = 'Follow-ups on the explanation, or anything else. The tutor can see your whole deck.';
}
// The live chat is filed or discarded; the card and whatever is shown above the chat stay.
function clearLiveChat() {
  chatId = null;
  chatTrigger = 'ask';
  $('chat-log').innerHTML = '';
  $('chat-input').value = '';
  $('chat-input').rows = 1;
  setAsk(state.current?.explanation?.next || null);
  $('chat-end').hidden = true;
  renderSuggestions();
}

// ---- the earlier chat, shown above the live one ----
//
// Her last chat about this card, if there was one. Otherwise, while she is
// trying a set from Focus, the chat that set came from. A set whose note came
// from her misses or her own words has no chat, so the note and its evidence
// stand in. Either way the live chat continues from it: see priorChatId.
async function loadPrior(card) {
  const el = $('chat-prior');
  el.hidden = true; el.innerHTML = ''; priorChatId = null;
  let id = card.lastChatId || null;
  let label = 'Last time, about this card';
  let belief = null;
  if (!id && state.focusSet) {
    const set = state.practice.find((p) => p.id === state.focusSet);
    if (set) {
      id = set.beliefId ? beliefChat(set.beliefId) : set.chatId || null;
      label = 'Where these cards came from';
      if (!id && set.beliefId) belief = state.beliefs.find((b) => b.id === set.beliefId) || null;
    }
  }
  if (belief) {
    el.innerHTML = `<div class="prior-head"><span class="probe-label">${esc(label)}</span></div>
      <div class="prior-note"><span class="belief-point">${esc(pointLabel(belief.grammarPoint))}</span><div class="prior-stmt">${esc(belief.statement)}</div><ul class="evidence">${belief.evidence.filter((e) => e.type !== 'user_edit').slice(-4).reverse().map(evLine).join('')}</ul></div>
      <div class="prior-divider"><span>Today</span></div>`;
    bindChatLinks(el);
    el.hidden = false;
    $('chat-hint').textContent = 'Ask about this card, or about the note above it.';
    return;
  }
  if (!id) return;
  priorChatId = id;
  try {
    const chat = await api(`/api/chat/${id}`);
    if (state.current?.id !== card.id || priorChatId !== id) return;
    const when = new Date(chat.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const about = chat.cardId === card.id ? '' : ` · about <b>${esc(chat.cardFront)}</b>`;
    el.innerHTML = `<div class="prior-head"><span class="probe-label">${esc(label)}</span><span class="muted small">${when}${about}</span></div><div class="prior-log"></div><div class="prior-divider"><span>Today</span></div>`;
    const log = el.querySelector('.prior-log');
    for (const m of chat.messages) {
      const div = document.createElement('div');
      div.className = `msg ${m.role}`;
      div.innerHTML = m.role === 'user' ? `<p>${ja(esc(m.content))}</p>` : md(m.content);
      if (m.edit) div.insertAdjacentHTML('beforeend', chatEditNote(m.edit));
      if (m.created) div.insertAdjacentHTML('beforeend', chatCreatedNote(m.created)); if (m.exercise) div.insertAdjacentHTML('beforeend', chatExerciseNote(m.exercise));
      if (m.followUp) div.insertAdjacentHTML('beforeend', chatFollowUpNote(m.followUp));
      log.appendChild(div);
    }
    el.hidden = false;
    scrollChat();   // a no-op while the box is still hidden; reveal() scrolls again when it opens
    $('chat-title').textContent = 'Pick up the chat';
    $('chat-hint').textContent = 'The tutor remembers what is above. Ask a follow-up, or something new.';
  } catch {}
}

// What she keeps asking, as one-tap chips. Computed server-side from every chat so far.
function renderSuggestions() {
  const el = $('chat-suggest');
  const items = (state.suggestions || []).filter((s) => s.text);
  el.hidden = !items.length;
  el.innerHTML = items.length
    ? `<span class="muted small">You often ask:</span>${items.map((s) => `<button type="button" class="chip-btn" data-ask="${esc(s.text)}" title="Asked in ${s.count} chats">${esc(s.text)}</button>`).join('')}`
    : '';
  el.querySelectorAll('[data-ask]').forEach((b) => { b.onclick = () => sendChat(b.dataset.ask); });
}

function addChatLine(role, text) {
  const log = $('chat-log');
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  div.innerHTML = role === 'user' ? `<p>${ja(esc(text))}</p>` : md(text);
  if (role === 'assistant') decorateDeckWords(div, state.current?.front);
  log.appendChild(div);
  scrollChat();
  return div;
}

// Cards the tutor drafted at her request, shown inside the reply with the
// option to remove them again.
// Under a reply that corrected a card: what changed, old → new.
function chatEditNote(edit) {
  if (!edit) return '';
  const show = (v) => esc(Array.isArray(v) ? v.map(gname).join(', ') : v || '(empty)');
  const parts = edit.changed.filter((k) => k !== 'explanation').map((k) => `${k}: <s>${show(edit.before[k])}</s> → <b>${show(edit.after[k])}</b>`);
  return `<div class="msg-edit">Fixed the card${parts.length ? ' · ' + ja(parts.join(' · ')) : ''}</div>`;
}

// Under a reply that added a card or two at her request.
function chatCreatedNote(created) {
  if (!created?.length) return '';
  return `<div class="msg-edit">Added to your deck · ${ja(created.map((c) => `<b>${esc(c.front)}</b> = ${esc(c.back)}`).join(' · '))}</div>`;
}

function chatPracticeCard(set) {
  const div = document.createElement('div');
  div.className = 'chat-cards';
  div.innerHTML = `
    <div class="pset-head"><span class="probe-label">${set.cards.length} cards added to your reviews</span><span class="belief-point">${esc(topicOf(set))}</span></div>
    <table>${set.cards.map((c) => `<tr><td>${ja(esc(c.front))}</td><td>${ja(esc(c.back))}</td></tr>`).join('')}</table>
    <div class="row"><span class="muted small">They will be mixed in, one at a time.</span><span class="grow"></span><button type="button" class="btn tiny ghost danger" data-dec="dismiss">Not useful, remove them</button></div>`;
  div.querySelector('[data-dec]').onclick = async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    try {
      await api(`/api/practice/${set.id}/dismiss`, { method: 'POST' });
      div.querySelector('.row').innerHTML = '<span class="muted small">Removed from your reviews. You can put it back from Focus.</span>';
      await refresh();
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
  return div;
}

// Under a reply that gave her a trick or showed a gap: what the tutor will
// keep from it, said before it happens. Keep does it now, Discard stops it,
// and grading the card keeps whatever she left undecided, as filing always did.
const followUpDone = (fu, status) => status === 'kept'
  ? `Kept.${fu.note ? ' The note is on Focus.' : ''}${fu.set ? (LATER() ? (fu.set.cards.length === 1 ? ' The card is in your reviews and comes up next.' : ' The cards are in your reviews and come up next, one at a time.') : ' The cards are in your reviews, mixed in one at a time.') : ''}`
  : status === 'later' ? `${fu.note ? 'The note is on Focus. ' : ''}${fu.set?.cards.length === 1 ? 'The card is' : 'The cards are'} under Saved, not in your reviews.`
  : status === 'removed' ? `${fu.note ? 'The note is on Focus. ' : ''}You removed the cards.`
  : 'Discarded. Nothing is kept from this.';
// Where a proposal's cards are now. Saved for later is not the end of it: she
// may have added them since, here or on Focus, or removed them there.
function followUpStatus(fu) {
  if (fu.status !== 'later') return fu.status;
  const set = state.practice.find((p) => p.id === fu.setId);
  return !set ? 'later' : set.status === 'accepted' ? 'kept' : set.status === 'dismissed' ? 'removed' : 'later';
}

function chatFollowUpBlock(fu, id = chatId) {
  const div = document.createElement('div');
  div.className = 'chat-cards followup';
  let editing = -1;   // the card open for editing, by index
  const pending = () => fu.status === 'pending';
  const noteLabel = fu.note?.kind === 'pattern' ? 'Keep this rule for you' : 'Note a gap';
  const noteSub = fu.note?.kind === 'pattern' ? 'goes on Focus, and the tutor works from it' : LATER() ? 'goes on Focus, and the tutor saves practice for it there' : 'goes on Focus, and the tutor writes practice for it';
  // A proposed card can be changed or dropped before it is kept; the tools go when the proposal is decided.
  const row = (c, i) => editing === i
    ? `<tr class="fu-edit" data-i="${i}"><td colspan="3"><div class="fu-fields">
        <input data-f="front" value="${esc(c.front)}" placeholder="${esc(LANG().name)}" lang="${esc(LANG().bcp47)}" aria-label="${esc(LANG().name)} side">
        <input data-f="back" value="${esc(c.back)}" placeholder="English" aria-label="English side">
        <input data-f="tests" value="${esc(c.tests || '')}" placeholder="What this card checks" aria-label="What this card checks">
        <div class="row"><button type="button" class="btn tiny primary" data-save>Save</button><button type="button" class="btn tiny ghost" data-cancel>Cancel</button></div></div></td></tr>`
    : `<tr data-i="${i}"><td>${ja(esc(c.front))}</td><td>${ja(esc(c.back))}${c.tests ? `<div class="fu-tests">${ja(esc(c.tests))}</div>` : ''}</td>${pending() ? `<td class="fu-tools"><button type="button" class="linkish small" data-edit="${i}" title="Change this card">✎</button><button type="button" class="linkish small danger" data-remove="${i}" title="Drop this card">✕</button></td>` : ''}</tr>`;
  // With save-for-later on, the cards are not a promise to drill them: left
  // alone they wait on Focus, "Add to reviews" is the yes, and it stays
  // available after the grade for as long as they are still waiting.
  const setLine = (n, shown) => {
    const title = `to check <b>${esc(fu.set.title)}</b>`;
    if (!LATER()) return `<b>Make ${nCards(n)}</b> ${title}<span class="muted small"> · they join your reviews${pending() ? '. Change or drop any first' : ''}</span>`;
    // The second touch (lib/touch.js): a point she has met before gets its cards when she grades; a first touch waits.
    if (pending() && fu.touch?.second) return `<b>Make ${nCards(n)}</b> ${title}<span class="muted small"> · ${n === 1 ? 'it joins' : 'they join'} your reviews when you grade the card, because ${esc(fu.touch.why.map((w) => w.text).join('; '))}. Change or drop ${n === 1 ? 'it' : 'any'} first</span>`;
    if (pending()) return `<b>Save ${nCards(n)} for later</b> ${title}<span class="muted small"> · a first question on this: ${n === 1 ? 'it waits' : 'they wait'} under Saved until you add ${n === 1 ? 'it' : 'them'}, or until you miss a card on it. Change or drop ${n === 1 ? 'it' : 'any'} first</span>`;
    return `<b>${nCards(n)}</b> ${title}<span class="muted small"> · ${shown === 'kept' ? 'in your reviews' : shown === 'later' ? 'saved for later' : 'not kept'}</span>`;
  };
  const actions = (n, shown) => {
    if (!pending()) return `<span class="muted small">${followUpDone(fu, shown)}</span>${shown === 'later' ? '<button type="button" class="btn tiny" data-fu="keep">Add to reviews</button>' : ''}`;
    if (LATER() && fu.set) return `<button type="button" class="btn tiny primary" data-fu="keep">Add to reviews</button><button type="button" class="btn tiny ghost" data-fu="discard">Discard</button><span class="muted small">${fu.touch?.second ? `Grading the card adds ${n === 1 ? 'it' : 'them'}.` : `Grading the card saves ${n === 1 ? 'it' : 'them'} for later.`}</span>`;
    return '<button type="button" class="btn tiny primary" data-fu="keep">Keep</button><button type="button" class="btn tiny ghost" data-fu="discard">Discard</button><span class="muted small">Grading the card keeps it.</span>';
  };
  const render = () => {
    const n = fu.set?.cards.length || 0;
    const shown = followUpStatus(fu);
    div.innerHTML = `
      <div class="pset-head"><span class="probe-label">Based on this, the tutor will</span><span class="belief-point">${esc(pointLabel(fu.grammarPoint))}</span></div>
      ${fu.because ? `<p class="fu-because">${esc(fu.because)}</p>` : ''}
      ${fu.note ? `<div class="fu-item"><b>${noteLabel}:</b> “${esc(fu.note.statement)}”<span class="muted small"> · ${noteSub}</span></div>` : ''}
      ${fu.set ? `<div class="fu-item">${setLine(n, shown)}</div>
        <table>${fu.set.cards.map(row).join('')}</table>` : ''}
      <div class="row fu-actions">${actions(n, shown)}</div>`;
    bind();
  };
  const saveCards = async (cards) => {
    const r = await api(`/api/chat/${id}/followup/${fu.id}`, { method: 'PATCH', body: { cards } });
    Object.assign(fu, r.followUp);
    editing = -1;
    render();
  };
  const bind = () => {
    div.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => { editing = +b.dataset.edit; render(); div.querySelector('[data-f="front"]')?.focus(); }; });
    div.querySelectorAll('[data-remove]').forEach((b) => { b.onclick = () => saveCards(fu.set.cards.filter((_, i) => i !== +b.dataset.remove)).catch((e) => toast(e.message)); });
    const cancel = div.querySelector('[data-cancel]');
    if (cancel) cancel.onclick = () => { editing = -1; render(); };
    const save = div.querySelector('[data-save]');
    if (save) save.onclick = () => {
      const tr = save.closest('tr');
      const get = (f) => tr.querySelector(`[data-f="${f}"]`).value.trim();
      const cards = fu.set.cards.map((c, i) => (i === editing ? { ...c, front: get('front'), back: get('back'), tests: get('tests') } : c));
      if (!cards[editing].front || !cards[editing].back) { toast('A card needs both sides.'); return; }
      save.disabled = true;
      saveCards(cards).catch((e) => { toast(e.message); save.disabled = false; });
    };
    // Keys typed into a card stay in it: Enter saves, Escape cancels, and nothing reaches the review shortcuts.
    div.querySelectorAll('.fu-edit input').forEach((inp) => {
      inp.onkeydown = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); save?.click(); } else if (e.key === 'Escape') { editing = -1; render(); }
      };
    });
    div.querySelectorAll('[data-fu]').forEach((btn) => {
      btn.onclick = async () => {
        const row = div.querySelector('.fu-actions');
        row.querySelectorAll('button').forEach((b) => (b.disabled = true));
        try {
          const r = await api(`/api/chat/${id}/followup/${fu.id}/${btn.dataset.fu}`, { method: 'POST' });
          if (r.practice) { state.practice = [r.practice, ...state.practice.filter((p) => p.id !== r.practice.id)]; deckKey = ''; }
          if (r.belief) state.beliefs = [r.belief, ...state.beliefs.filter((b) => b.id !== r.belief.id)];
          Object.assign(fu, r.followUp);
          editing = -1;
          render();
          if (fu.status === 'kept') { refreshStats(); if (r.belief) kickProactive(); }
        } catch (err) { toast(err.message); row.querySelectorAll('button').forEach((b) => (b.disabled = false)); }
      };
    });
  };
  render();
  return div;
}

// The same proposal in a chat read back later: one line, and how it was decided.
function chatFollowUpNote(fu) {
  if (!fu) return '';
  const what = [fu.note ? `keep the note “${esc(fu.note.statement)}”` : '', fu.set ? `make ${nCards(fu.set.cards.length)} to check ${esc(fu.set.title)}` : ''].filter(Boolean).join(' and ');
  const shown = followUpStatus(fu);
  const how = shown === 'later' ? 'the cards are saved for later on Focus'
    : shown === 'removed' ? 'you removed the cards'
    : shown === 'kept' ? (fu.status === 'later' ? 'you added the cards to your reviews' : fu.decidedBy === 'learner' ? 'you kept it' : 'kept when you graded the card')
    : shown === 'discarded' ? 'you discarded it' : 'not decided yet';
  return `<div class="msg-drafted">Proposed here: ${what} · ${how}</div>`;
}

// The chat is only created on the server when she actually sends something.
async function ensureChat() {
  if (chatId) return chatId;
  const r = await api('/api/chat/start', { method: 'POST', body: { cardId: state.current.id, trigger: chatTrigger, priorChatId } });
  chatId = r.chatId;
  return chatId;
}

let sending = false;
async function sendChat(text) {
  if (!text && nextAsk) text = nextAsk;
  if (!text || !state.current || sending) return;
  const suggested = text === nextAsk;
  sending = true;
  const btn = $('btn-chat-send'); const input = $('chat-input');
  addChatLine('user', text);
  input.value = ''; input.rows = 1;
  btn.disabled = true; btn.textContent = 'Thinking…'; input.disabled = true;
  $('btn-chat-forget').disabled = true;
  $('chat-suggest').querySelectorAll('button').forEach((b) => (b.disabled = true));
  const thinking = addChatLine('assistant', '');
  thinking.classList.add('thinking');
  thinking.innerHTML = '<span class="dots"><i></i><i></i><i></i></span><span class="thinking-label">Thinking. Usually about 10 seconds.</span>';
  // addChatLine scrolled to the bubble while it was still empty: again now that
  // it has its height. Stacked under the card (a phone), the pane growing can
  // also push its foot off the screen, so bring the form below it back into view.
  const pane = $('chat-scroll');
  scrollChat();
  if ($('chat-form').getBoundingClientRect().bottom > window.innerHeight) $('chat-form').scrollIntoView({ block: 'nearest' });
  const started = Date.now();
  let nextReply = null;
  const tick = setInterval(() => {
    const s = Math.round((Date.now() - started) / 1000);
    const label = thinking.querySelector('.thinking-label');
    if (!label || s < 5) return;
    // The label can wrap onto another line as it grows; follow it, unless she has scrolled up to read.
    const atFoot = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 8;
    label.textContent = s < 25 ? `Still thinking… ${s}s` : `Still thinking… ${s}s. If you asked for cards, it is writing them.`;
    if (atFoot) scrollChat();
  }, 1000);
  try {
    await ensureChat();
    const r = await api(`/api/chat/${chatId}/message`, { method: 'POST', body: { text, suggested } });
    thinking.classList.remove('thinking');
    thinking.innerHTML = md(r.reply);
    nextReply = r.next || null;
    decorateDeckWords(thinking, state.current?.front);
    scrollChat(thinking);
    if (r.practice) {
      state.practice = [r.practice, ...state.practice.filter((p) => p.id !== r.practice.id)];
      deckKey = '';
      thinking.appendChild(chatPracticeCard(r.practice));
      refreshStats();
    }
    if (r.card) { applyCardLocally(r.card); thinking.insertAdjacentHTML('beforeend', chatEditNote(r.edit)); }
    if (r.cards?.length) { r.cards.forEach(applyCardLocally); thinking.insertAdjacentHTML('beforeend', chatCreatedNote(r.created)); refreshStats(); }
    if (r.exercise) { thinking.insertAdjacentHTML('beforeend', chatExerciseNote(r.exercise)); api('/api/plugins').then((x) => { state.plugins = x.plugins || []; }).catch(() => {}); }
    if (r.followUp) { thinking.appendChild(chatFollowUpBlock(r.followUp)); scrollChat(thinking); }
  } catch (err) { thinking.classList.remove('thinking'); thinking.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
  clearInterval(tick);
  sending = false;
  btn.disabled = false; btn.textContent = 'Send'; input.disabled = false;
  $('btn-chat-forget').disabled = false;
  $('chat-suggest').querySelectorAll('button').forEach((b) => (b.disabled = false));
  $('chat-end').hidden = false;
  setAsk(nextReply, 'Ask a follow-up, or grade the card when you are done…');
  scrollChat(thinking);   // again, now that the buttons under the input have taken their room
  input.focus({ preventScroll: true });
}

$('chat-form').onsubmit = (e) => { e.preventDefault(); sendChat($('chat-input').value.trim()); };
$('chat-input').addEventListener('keydown', (e) => {
  if (fillAsk(e, nextAsk)) return;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat($('chat-input').value.trim()); }
});
$('chat-input').addEventListener('input', (e) => {
  const el = e.target; el.rows = 1;
  el.rows = Math.min(6, Math.max(1, Math.ceil((el.scrollHeight - 18) / 22)));
});

// She already knew this: today's chat is marked discarded and never filed. Earlier chats about the card stay.
$('btn-chat-forget').onclick = async () => {
  if (chatId) { try { await api(`/api/chat/${chatId}/discard`, { method: 'POST' }); } catch {} }
  clearLiveChat();
};

// Filing runs in the background: she keeps reviewing, and the pill in the
// corner says what was kept when it lands. "See" opens the note.
function fileChatInBackground(id) {
  const job = jobs.start('Keeping what came out of the chat…');
  return api(`/api/chat/${id}/file`, { method: 'POST' })
    .then(async (r) => {
      const n = r.beliefs.length;
      const parts = [];
      if (n) parts.push(`${n} note${n === 1 ? '' : 's'}`);
      // Saved for later: said as such, and one tap puts the cards in while the chat is still fresh.
      const shelved = r.practice?.status === 'later' ? r.practice : null;
      if (r.practice && !shelved) parts.push(`${r.practice.cards.length} practice cards`);
      const target = r.beliefs[0]?.id || r.practice?.id || null;
      const kept = parts.length ? `Kept from the chat: ${parts.join(' and ')}.` : '';
      const saved = shelved ? `${nCards(shelved.cards.length)} saved, not in your reviews. ${shelved.cards.length === 1 ? 'It is' : 'They are'} under Saved, above the card.` : '';
      job.done(kept || saved ? [kept, saved].filter(Boolean).join(' ') : 'Nothing worth keeping from that chat. That is fine.',
        shelved ? { label: 'Add to reviews', fn: () => addToReviews(shelved.id) }
          : target ? { label: 'See', fn: () => { if (location.hash !== '#focus') location.hash = '#focus'; openItem(target); } } : null);
      if (n) kickProactive();
      await refresh();
    })
    .catch((err) => job.done(`Could not file the chat: ${err.message}`, null, { tone: 'err' }));
}

// Grading the card (Got it / Missed) is how a chat ends: it is filed without ceremony so nothing is lost.
function fileChatQuietly() {
  if (!chatId) return;
  const id = chatId;
  chatId = null;
  fileChatInBackground(id);
}

$('btn-import-all').onclick = async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  try {
    const r = await withBusy('Adding the starter deck', PLAN.import, () => api('/api/import/all', { method: 'POST' }));
    toast(`Added ${r.added} cards from ${r.decks.length} deck${r.decks.length === 1 ? '' : 's'}.`); state.current = null; await refresh();
  } catch (err) { toast(err.message); }
  btn.disabled = false;
};

// ---------- focus: the tutor's notes on her, a row for each card they came from ----------
//
// A belief and the practice written for it are one thing to her, so they are
// one note here: the statement, the score from the last time she tried its
// five cards, and a button that takes her through them in Review. A set she
// asked for in a chat that filed no belief is a note of its own. Decisions
// that wait on her are dealt into the review deck (see "asks" below) and the
// two that concern a note can also be answered on it. Tapping a note opens a
// sheet with the evidence, the rule in plain words, the cards, and the rest.

const lastAt = (b) => Math.max(Date.parse(b.updatedAt || 0) || 0, ...(b.evidence || []).map((e) => Date.parse(e.at || 0) || 0));

function focusItems() {
  const items = state.beliefs.map((b) => ({
    id: b.id, kind: 'belief', belief: b,
    sets: state.practice.filter((p) => p.beliefId === b.id),
    cards: state.cards.filter((c) => c.beliefId === b.id),
    status: b.status, grammarPoint: b.grammarPoint, statement: b.statement,
    chatId: beliefChat(b.id), at: lastAt(b),
  }));
  for (const p of state.practice.filter((x) => !x.beliefId)) {
    items.push({
      id: p.id, kind: 'set', belief: null, sets: [p],
      cards: state.cards.filter((c) => c.practiceSetId === p.id),
      status: ['accepted', 'later'].includes(p.status) ? 'active' : 'dismissed', grammarPoint: p.grammarPoint,
      statement: p.statement, chatId: p.chatId || null, at: Date.parse(p.updatedAt || p.createdAt) || 0,
    });
  }
  return items;
}
const findItem = (id) => focusItems().find((i) => i.id === id);

const sourceOf = (item) => {
  if (item.kind === 'set') return 'you asked for these in a chat';
  return { explicit: 'from something you said', inferred: 'from your misses', both: 'from what you said and your misses', self: 'you wrote this', chat: 'from a chat' }[item.belief.source] || '';
};
// "See the chat" is a real button wherever it appears, never a link in the small print.
const chatBtn = (id, extra = '') => (id ? `<button type="button" class="btn tiny see-chat ${extra}" data-chat="${esc(id)}">See the chat</button>` : '');
const logUi = (type, data) => api('/api/ui', { method: 'POST', body: { type, data } }).catch(() => {});


function pendingAsks() {
  const asks = [];
  for (const b of state.beliefs) {
    if (b.status === 'proposed') asks.push({ kind: 'confirm', id: b.id, belief: b });
  }
  return asks;
}
const askKey = (a) => `${a.kind}:${a.id}`;

// What each decision looks like: the example first, the claim second, one row of buttons.
function askView(a) {
  const name = esc(pointLabel(a.belief.grammarPoint));
  const fronts = [...new Set(a.belief.evidence.filter((e) => e.cardFront).map((e) => e.cardFront))].slice(-3);
  const claim = fronts.length ? a.belief.statement.replace(/\s*\([^)]*\)\s*\.?$/, '.') : a.belief.statement;
  return {
    label: 'The tutor noticed',
    body: `${fronts.map((f) => `<div class="ask-eg">${esc(f)}</div>`).join('')}<div class="ask-q">${esc(claim)} Is that right?</div><div class="muted small">${name}</div>`,
    buttons: [['yes', 'Yes', 'good'], ['no', 'Not true', 'ghost danger'], ['later', 'Later', 'ghost']],
  };
}
const askButtons = (v, cls = 'btn tiny', { later = true } = {}) =>
  v.buttons.filter(([act]) => later || act !== 'later').map(([act, label, extra]) => `<button type="button" class="${cls} ${extra}" data-decide="${act}">${label}</button>`).join('');

// One place for what each button does, whether she pressed it in the deck or in Focus.
async function decide(a, act, via) {
  const id = a.id;
  try {
    if (act === 'yes') { await api(`/api/beliefs/${id}`, { method: 'PATCH', body: { status: 'active', via } }); toast(LATER() ? 'Kept. The tutor will write cards for it and save them here.' : 'Kept. The tutor will write practice for it.'); kickProactive(); }
    else if (act === 'no') { await api(`/api/beliefs/${id}`, { method: 'PATCH', body: { status: 'rejected', via } }); toast('Dismissed. The tutor will not work from it.', { label: 'Undo', fn: () => itemAction(id, 'active') }); }
    else if (act === 'done') { await api(`/api/beliefs/${id}`, { method: 'PATCH', body: { status: 'resolved', via } }); toast(`Done: ${topicOf(a.belief)}.`, { label: 'Undo', fn: () => itemAction(id, 'active') }); }
    logUi('interstitial_decided', { kind: a.kind, id, decision: act, via });
    return true;
  } catch (err) { toast(err.message); return false; }
}

// ---- the same decisions, dealt into the review deck ----
//
// At most one every five graded cards, each at most once per session (so a
// reload does not nag), never while a card is mid-grade. "Later" skips it for
// this session only; the strip on Focus still shows it.

const askQueue = [];
let sinceAsk = 5;
const asked = new Set((() => { try { return JSON.parse(sessionStorage.getItem('ll-asked') || '[]'); } catch { return []; } })());
function rememberAsked(key) { asked.add(key); try { sessionStorage.setItem('ll-asked', JSON.stringify([...asked])); } catch {} }
function queueAsks() {
  for (const a of pendingAsks()) {
    const key = askKey(a);
    if (asked.has(key) || askQueue.some((q) => askKey(q) === key)) continue;
    askQueue.push(a);
  }
}
function takeAsk() {
  if (sinceAsk < 5) return null;
  const live = new Map(pendingAsks().map((a) => [askKey(a), a]));   // state may have moved since it was queued
  while (askQueue.length) { const a = live.get(askKey(askQueue.shift())); if (a) return a; }
  return null;
}
function showAsk(a) {
  state.current = null;
  state.asking = a;
  sinceAsk = 0;
  rememberAsked(askKey(a));
  const v = askView(a);
  $('ask-label').textContent = v.label;
  $('ask-body').innerHTML = v.body;
  $('ask-actions').innerHTML = askButtons(v, 'btn');
  $('flash').hidden = true;
  const card = $('flash-ask');
  card.hidden = false;
  card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
  for (const id of ['actions-front', 'actions-back', 'gesture-hint', 'explanation', 'diagnosis-box', 'chat-box']) $(id).hidden = true;
  card.querySelectorAll('[data-decide]').forEach((btn) => {
    btn.onclick = async () => {
      card.querySelectorAll('button').forEach((b) => (b.disabled = true));
      const ok = await decide(a, btn.dataset.decide, 'review');
      if (!ok) { card.querySelectorAll('button').forEach((b) => (b.disabled = false)); return; }
      state.asking = null;
      await refresh();                // on Review, this deals the next card
    };
  });
  logUi('interstitial_shown', { kind: a.kind, id: a.id });
}


// The set she would try from a note: the accepted one she touched most recently, else the newest.
function studyableSet(item) {
  const own = (s) => state.cards.filter((c) => c.practiceSetId === s.id);
  const touched = (s) => Math.max(0, ...own(s).map((c) => Date.parse(c.lastReviewedAt || 0) || 0));
  return item.sets.filter((s) => s.status === 'accepted').sort((a, b) => touched(b) - touched(a) || Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;
}

// The set saved for later on a note (save-for-later, see LATER): the newest one. Its cards are not in her deck.
const shelfSet = (item) => item.sets.filter((s) => s.status === 'later').sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;
// The saved sets on a note that still ask for her yes (the server decides: lib/later.js `waiting`).
const waitingSets = (item) => item.sets.filter((s) => s.waiting);

// How many cards a row's saved sets would add: one sentence saved under two points, or already in her deck, is one card (lib/loop.js `fresh`).
const frontKey = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/[.!?…]+$/, '').trim();
function freshCount(sets) {
  const seen = new Set(state.cards.map((c) => frontKey(c.front)));
  let n = 0;
  for (const c of sets.flatMap((s) => s.cards)) { const k = frontKey(c.front); if (k && seen.has(k)) continue; seen.add(k); n += 1; }
  return n;
}

// Of the set's cards, how many were right the last time she saw each.
function scoreOf(set) {
  const own = state.cards.filter((c) => c.practiceSetId === set.id);
  const tried = own.filter((c) => c.reviews > 0);
  return { total: own.length, tried: tried.length, got: tried.filter((c) => c.lastResult === 'got').length };
}

const TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';

// The card a note came out of: the one the chat was about, or the last one she missed.
function cardOf(item) {
  const ev = item.belief ? [...(item.belief.evidence || [])].reverse().find((e) => e.cardFront) : null;
  if (ev) return ev.cardFront;
  for (const s of item.sets) { const c = s.cardId && state.cards.find((x) => x.id === s.cardId); if (c) return c.front; }
  return null;
}

const SECTION_RANK = { waiting: 0, practising: 1, idle: 2, rest: 3 };
function sectionOf(item) {
  if (item.status === 'proposed' || waitingSets(item).length) return 'waiting';
  const accepted = item.sets.filter((s) => s.status === 'accepted');
  if (!accepted.length) return 'rest';
  return accepted.some((s) => scoreOf(s).tried) ? 'practising' : 'idle';
}

// The notes in play, gathered by card. A note with no card behind it (she wrote it herself) is a row of its own.
function focusThreads() {
  const by = new Map();
  const live = focusItems().filter((i) => ['active', 'proposed'].includes(i.status));
  // A set with no note behind it, whose card has since gone from the deck, still belongs with the notes from the same chat.
  const fronts = new Map(live.map((i) => [i, cardOf(i)]));
  const byChat = new Map();
  for (const [i, front] of fronts) if (front && i.chatId && !byChat.has(i.chatId)) byChat.set(i.chatId, front);
  for (const item of live) {
    const front = fronts.get(item) || (item.chatId && byChat.get(item.chatId)) || null;
    const key = front ? `c:${front.toLowerCase().replace(/\s+/g, ' ').trim()}` : `i:${item.id}`;
    if (!by.has(key)) by.set(key, { key, title: front || item.statement, untitled: !front, items: [] });
    by.get(key).items.push(item);
  }
  const threads = [...by.values()];
  for (const t of threads) {
    t.items.sort((a, b) => SECTION_RANK[sectionOf(a)] - SECTION_RANK[sectionOf(b)] || b.at - a.at);
    t.section = sectionOf(t.items[0]);
    t.at = Math.max(...t.items.map((i) => i.at));
  }
  return threads;
}

// The note in a row that most needs work: of those she has started, the lowest share right, then the most seen.
function weakest(t) {
  return t.items.map((item) => { const set = studyableSet(item); return set ? { item, set, score: scoreOf(set) } : null; })
    .filter((x) => x && x.score.tried)
    .sort((a, b) => a.score.got / a.score.tried - b.score.got / b.score.tried || b.score.tried - a.score.tried)[0] || null;
}
const scoreText = (s) => `${s.got} of ${s.tried} right`;
const scoreTitle = (s) => (s.tried < s.total ? `${s.tried} of ${s.total} cards seen so far; ${s.got} right the last time` : `Of ${s.total} cards, ${s.got} were right the last time you saw them`);
const tryLabel = (n) => `Try ${n === 1 ? 'it' : `these ${n}`}`;

// What a row shows closed: one line under the card, one pill, and at most two buttons.
function threadView(t) {
  const first = t.items[0];
  const fallbackSub = (item) => (t.untitled ? sourceOf(item) : item.statement);
  if (t.section === 'waiting') {
    const sets = t.items.flatMap(waitingSets);
    if (sets.length) {
      const cards = freshCount(sets) || sets.reduce((n, s) => n + s.cards.length, 0);
      return {
        // Under the card: what each saved set is about. A row with no card behind it is already titled that, so it shows its first card.
        sub: t.untitled ? `${sets[0].cards[0].front} = ${sets[0].cards[0].back}` : [...new Set(sets.map((s) => s.statement))].join(' · '), pill: nCards(cards), pillCls: 'wait',
        buttons: `<button type="button" class="btn tiny primary" data-row="add">${sets.length > 1 ? 'Add all' : 'Add'}</button><button type="button" class="btn tiny ghost" data-row="notnow">Not now</button>`,
      };
    }
    const proposed = t.items.filter((i) => i.status === 'proposed');
    return {
      sub: proposed[0].statement, wrap: true, pill: 'Is this right?', pillCls: 'wait',
      buttons: proposed.length === 1 ? `<button type="button" class="btn tiny good" data-row="yes" data-id="${proposed[0].id}">Yes</button><button type="button" class="btn tiny ghost danger" data-row="no" data-id="${proposed[0].id}">Not true</button>` : '',
    };
  }
  if (t.section === 'practising') {
    const w = weakest(t);
    const s = w.score;
    return {
      sub: fallbackSub(w.item), pill: scoreText(s), pillCls: s.got === s.total ? 'full' : '', pillTitle: scoreTitle(s),
      buttons: `<button type="button" class="btn tiny" data-row="study" data-set="${w.set.id}">${tryLabel(s.total)}</button>`,
    };
  }
  if (t.section === 'idle') {
    const set = studyableSet(first);
    const n = scoreOf(set).total || set.cards.length;
    return { sub: fallbackSub(first), pill: `${nCards(n)} · not started`, pillCls: 'none', buttons: `<button type="button" class="btn tiny" data-row="study" data-set="${set.id}">${tryLabel(n)}</button>` };
  }
  // The long tail: the grammar point leads the line, since that is how she would look for something here.
  const pointed = (item) => (t.untitled ? sourceOf(item) : `${pointLabel(item.grammarPoint)} · ${item.statement}`);
  const parked = t.items.map(shelfSet).filter(Boolean);
  if (parked.length) {
    const cards = parked.reduce((n, s) => n + s.cards.length, 0);
    return { sub: pointed(first), pill: `${nCards(cards)} left for later`, pillCls: '', buttons: '<button type="button" class="btn tiny" data-row="add-parked">Add</button>' };
  }
  return { sub: pointed(first), pill: first.sets.length ? 'cards removed' : 'no cards', pillCls: 'none', buttons: '' };
}

// One note inside an opened row: the grammar point, where it stands, the statement, its cards, its buttons.
function tnoteHtml(item) {
  const proposed = item.status === 'proposed';
  const wait = waitingSets(item);
  const set = studyableSet(item);
  const shelf = wait.length ? null : shelfSet(item);
  const shown = wait.length ? wait : set ? [set] : shelf ? [shelf] : [];
  // A set in her reviews is shown as the deck has it: she may have corrected a card since it was written.
  const cards = shown.flatMap((s) => { const own = state.cards.filter((c) => c.practiceSetId === s.id); return own.length ? own : s.cards; });
  const n = cards.length;
  const sc = set ? scoreOf(set) : null;
  const stands = proposed ? 'waiting for your yes'
    : wait.length ? `${nCards(n)} waiting for your yes`
    : set ? (sc.tried ? `${scoreText(sc)} ${sc.tried < sc.total ? 'so far' : 'last time'}` : `${nCards(n)} in your reviews, not started`)
    : shelf ? `${nCards(n)} left for later, not in your reviews`
    : item.sets.some((s) => s.covered) ? 'its card is already in your reviews'
    : item.sets.length ? 'cards removed' : 'no cards';
  const acts = proposed ? '<button type="button" class="btn tiny good" data-decide="yes">Yes, that\'s right</button><button type="button" class="btn tiny ghost danger" data-decide="no">Not true</button>'
    : wait.length ? `<button type="button" class="btn tiny primary" data-act="add-waiting">${n === 1 ? 'Add' : `Add these ${n}`}</button><button type="button" class="btn tiny ghost" data-act="notnow">Not now</button>`
    : set ? `<button type="button" class="btn tiny primary" data-act="study">${tryLabel(n)}</button>`
    : shelf ? `<button type="button" class="btn tiny primary" data-act="add">Add to reviews</button><button type="button" class="btn tiny" data-act="study">${tryLabel(n)} now</button>`
    : item.kind === 'belief' && (item.sets.length || LATER()) ? `<button type="button" class="btn tiny" data-act="practice">${item.sets.length ? 'Write new cards' : 'Write cards'}</button>`
    : '';
  const when = item.at ? new Date(item.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
  return `
  <div class="tnote" data-id="${item.id}">
    <div class="tnote-top"><span class="belief-point">${esc(pointLabel(item.grammarPoint))}</span><span class="muted small">${esc(stands)}</span></div>
    <div class="tnote-text">${esc(item.statement)}</div>
    ${n ? `<div class="tnote-cards">${cards.map((c) => `<div class="tcard"><b>${esc(c.front)}</b><span>${esc(c.back)}</span></div>`).join('')}</div>` : ''}
    <div class="tnote-acts">${acts}${chatBtn(item.chatId)}<button type="button" class="btn tiny ghost" data-act="details">Details</button><span class="grow"></span><span class="muted small">${esc(sourceOf(item))}${when ? ` · ${when}` : ''}</span><button type="button" class="btn tiny ghost trash" data-act="trash" title="Delete this note" aria-label="Delete this note">${TRASH}</button></div>
  </div>`;
}



// The count on the mode bar: nothing when there is nothing to say.
function savedChip() {
  if (!LATER()) return '';
  const n = savedGroups().reduce((k, g) => k + g.items.length, 0) + savedOwn().reduce((k, x) => k + x.cards, 0);
  if (!n) return state.stats?.untouched?.sets ? 'nothing new' : '';
  const today = new Date().toDateString();
  const t = savedGroups().filter((g) => new Date(g.at).toDateString() === today).reduce((k, g) => k + g.items.length, 0);
  return `${nCards(n)}${t ? ` · ${t} today` : ''}`;
}

function savedListHtml(groups) {
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `<div class="saved-list">${groups.map((g) => `
    <div class="saved-group">
      <div class="saved-about">${g.about ? `You asked about <b>${ja(esc(g.about))}</b>` : 'From a chat'} <span>· ${esc(day(g.at))}</span></div>
      ${g.items.map((it) => `<label class="saved-row"><input type="checkbox" data-tick="${esc(tickKey(it))}" ${savedTicks.has(tickKey(it)) ? 'checked' : ''}><span class="saved-front" lang="${esc(LANG().bcp47)}">${ja(esc(it.front))}</span><span class="saved-back">${ja(esc(it.back))}</span></label>`).join('')}
    </div>`).join('')}</div>
    <div class="row saved-actions"><button type="button" class="btn tiny primary" data-saved="add">Add to reviews</button><button type="button" class="btn tiny ghost" data-saved="none">None of these</button><span class="muted small" data-saved-hint></span></div>`;
}

function bindSavedList(root, groups, { via, redraw = () => {} }) {
  const items = groups.flatMap((g) => g.items);
  const sets = [...new Set(groups.flatMap((g) => g.sets))];
  const add = root.querySelector('[data-saved="add"]'), none = root.querySelector('[data-saved="none"]'), hint = root.querySelector('[data-saved-hint]');
  const ticked = () => items.filter((it) => savedTicks.has(tickKey(it)));
  const paint = () => {
    const n = ticked().length, rest = items.length - n;
    add.textContent = n ? `Add ${n} to reviews` : 'Add to reviews';
    add.disabled = !n;
    hint.textContent = !n ? 'Either button answers for the whole list: what is not ticked is dropped.' : rest ? `The other ${rest} ${rest === 1 ? 'is' : 'are'} dropped.` : '';
  };
  root.querySelectorAll('[data-tick]').forEach((box) => (box.onchange = () => { if (box.checked) savedTicks.add(box.dataset.tick); else savedTicks.delete(box.dataset.tick); paint(); }));
  const answer = async (picked) => {
    add.disabled = none.disabled = true;
    let r;
    try { r = await api('/api/practice/saved/decide', { method: 'POST', body: { sets, add: picked.map((it) => ({ setId: it.setId, i: it.i })), via } }); }
    catch (err) { toast(err.message); none.disabled = false; paint(); return; }
    for (const it of items) savedTicks.delete(tickKey(it));
    // Counted as she saw them: a repeat that was never listed goes too, unmentioned.
    const rest = items.length - picked.length;
    const went = r.added ? `${nCards(r.added)} in your reviews. ${r.added === 1 ? 'It comes' : 'They come'} up next.` : '';
    const gone = r.sets.length && rest ? `${rest} dropped.` : '';
    toast([went, gone].filter(Boolean).join(' ') || 'Nothing left to answer there.', r.sets.length ? { label: 'Undo', fn: async () => {
      try { await api('/api/practice/saved/undo', { method: 'POST', body: { sets: r.sets } }); } catch (err) { toast(err.message); return; }
      for (const it of picked) savedTicks.add(tickKey(it));
      await refresh();
      // A card that was undone out of the deck may be the one on Review.
      if (state.current && !state.cards.some((c) => c.id === state.current.id)) { state.current = null; if (state.tab === 'review') nextCard(); }
      redraw();
    } } : null);
    await refresh();
    redraw();
  };
  add.onclick = () => answer(ticked());
  none.onclick = () => answer([]);
  paint();
}

// Everything saved, behind the count: the chat cards to tick, the practice the
// tutor wrote unasked a row a set, and the one press for the old backlog.
function openSaved() {
  logUi('saved_opened', { cards: savedGroups().reduce((k, g) => k + g.items.length, 0), own: savedOwn().length });
  openSheet((panel) => {
    const groups = savedGroups(), own = savedOwn(), u = state.stats?.untouched, mine = state.saved?.mine || 0;
    panel.innerHTML = `
    <div class="sheet-head">
      <h3>Saved by the tutor</h3>
      <div class="sheet-meta">Cards it wrote and kept out of your reviews. None comes up unless you add it.</div>
      <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button>
    </div>
    <div class="sheet-body">
      <div class="sheet-section" id="saved-sheet-list">
        <div class="sheet-label">From your chats</div>
        ${groups.length ? savedListHtml(groups) : '<p class="muted small">Nothing from your chats is waiting.</p>'}
      </div>
      ${own.length ? `<div class="sheet-section">
        <div class="sheet-label">Practice it wrote on its own</div>
        ${own.map((x) => `<div class="saved-own" data-own="${esc(x.id)}"><span class="saved-own-what"><b>${nCards(x.cards)}</b> · ${esc(pointLabel(x.grammarPoint))}<span class="muted small"> · ${ja(esc(x.statement))}</span></span><span class="row"><button type="button" class="btn tiny" data-own-act="accept">Add to reviews</button><button type="button" class="btn tiny ghost danger" data-own-act="dismiss">Remove</button></span></div>`).join('')}
      </div>` : ''}
      ${u?.sets ? `<div class="sheet-section">
        <div class="sheet-label">Already in your reviews</div>
        <div class="shelve-offer"><span><b>${nCards(u.cards)} in ${u.sets} ${u.sets === 1 ? 'set' : 'sets'}</b> the tutor added on its own before it started saving ${u.cards === 1 ? 'is' : 'are'} still in your reviews, untouched. Save ${u.cards === 1 ? 'it' : 'them'} for later and only what you add comes up as new.</span><button type="button" class="btn tiny primary" id="btn-saved-shelve">Save ${u.cards === 1 ? 'it' : 'them'} for later</button></div>
      </div>` : ''}
      ${mine ? `<p class="muted small">${mine} ${mine === 1 ? 'set' : 'sets'} you saved yourself ${mine === 1 ? 'is' : 'are'} on <a href="#focus" data-close>Focus</a>.</p>` : ''}
    </div>`;
    if (groups.length) bindSavedList($('saved-sheet-list'), groups, { via: 'sheet', redraw: drawSheet });
    panel.querySelectorAll('[data-own-act]').forEach((b) => (b.onclick = () => savedOwnAct(b.closest('[data-own]').dataset.own, b.dataset.ownAct)));
    if (u?.sets) bindShelveAll($('btn-saved-shelve'), u, (r) => `${nCards(r.cards)} saved for later. Each set is on its note on Focus.`);
  });
}
// One of the tutor's own sets, added or removed from the sheet. The card she is on stays put.
async function savedOwnAct(id, act) {
  try { await api(`/api/practice/${id}/${act}`, { method: 'POST' }); } catch (err) { toast(err.message); return; }
  toast(act === 'accept' ? 'In your reviews. They come up next, one at a time.' : 'Removed.', { label: 'Undo', fn: async () => {
    try { await api(`/api/practice/${id}/later`, { method: 'POST' }); } catch (err) { toast(err.message); return; }
    await refresh();
    if (state.current && !state.cards.some((c) => c.id === state.current.id)) { state.current = null; if (state.tab === 'review') nextCard(); }
  } });
  await refresh();
}

// A tab left open for days is still a new visit: back after hours away, the
// opening card is owed again. A card she is in the middle of is not taken
// from her; the list then comes with the next card.
let awaySince = 0;
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'hidden') { awaySince = Date.now(); return; }
  const away = awaySince ? Date.now() - awaySince : 0;
  awaySince = 0;
  if (away < SAVED_AWAY_MS || !LATER()) return;
  savedDue = true;
  try { await refresh(); } catch { return; }
  const idle = state.tab === 'review' && !chatId && !sheetStack.length && !state.asking && !state.focusSet && $('actions-back').hidden;
  if (idle && savedGroups().some((g) => g.open)) { state.current = null; nextCard(); }
});

// What she has opened on the tab, kept across redraws (every answer redraws it): rows, folds, and "N more".
const focusUi = { open: new Set(), more: new Set(), folds: new Map() };
let focusDrawn = new Map();

function threadHtml(t) {
  const v = threadView(t);
  const open = focusUi.open.has(t.key);
  return `
  <div class="thread ${open ? 'open' : ''}" data-key="${esc(t.key)}">
    <div class="thread-row" role="button" tabindex="0" aria-expanded="${open}">
      <span class="thread-caret" aria-hidden="true">▸</span>
      <div class="thread-main">
        <div class="thread-title"><b>${esc(t.title)}</b>${t.items.length > 1 ? `<span class="thread-n">${t.items.length} notes</span>` : ''}</div>
        <div class="thread-sub ${v.wrap ? 'wrap' : ''}">${esc(v.sub)}</div>
      </div>
      <span class="thread-pill ${v.pillCls}" ${v.pillTitle ? `title="${esc(v.pillTitle)}"` : ''}>${esc(v.pill)}</span>
      ${v.buttons}
    </div>
    ${open ? `<div class="thread-body">${t.items.map(tnoteHtml).join('')}</div>` : ''}
  </div>`;
}

// A list of rows, cut to `limit` until she asks for the rest.
function listHtml(id, threads, limit = Infinity) {
  const all = focusUi.more.has(id) || threads.length <= limit + 1;
  const shown = all ? threads : threads.slice(0, limit);
  return `<div class="flist">${shown.map(threadHtml).join('')}${all ? '' : `<button type="button" class="flist-more" data-more="${id}">${threads.length - limit} more</button>`}</div>`;
}

// A folded section. Open or shut is hers once she has touched it; until then `lead` decides.
function foldHtml(id, title, n, sub, inner, lead = false) {
  const open = focusUi.folds.has(id) ? focusUi.folds.get(id) : lead;
  return `<details class="settled ffold" data-fold="${id}" ${open ? 'open' : ''}><summary>${title} <span class="pill on">${n}</span><span class="muted small">${sub}</span></summary>${inner}</details>`;
}

// Inside "Not started", with save-for-later on: the sets the tutor put into
// her reviews on its own that she never started, and one button that takes
// them all out. Hers to press; each set can be added back from its note.
function shelveOfferHtml() {
  const u = LATER() ? state.stats?.untouched : null;
  if (!u?.sets) return '';
  return `<div class="shelve-offer"><span><b>${nCards(u.cards)} in ${u.sets} ${u.sets === 1 ? 'set' : 'sets'}</b> here ${u.cards === 1 ? 'was' : 'were'} added by the tutor on its own. Move ${u.cards === 1 ? 'it' : 'them'} out and only what you add comes up as new.</span><button type="button" class="btn tiny primary" id="btn-shelve-all">Move ${u.cards === 1 ? 'it' : 'them'} out of reviews</button></div>`;
}
function bindShelveOffer() {
  const btn = $('btn-shelve-all');
  if (btn) bindShelveAll(btn, state.stats.untouched, (r) => `${nCards(r.cards)} moved out of your reviews. Each set is on its note under "Not in your reviews", with Add.`);
}

// Asks once: the first tap arms it, the second within a few seconds does it.
function bindShelveAll(btn, u, said) {
  const label = btn.textContent;
  btn.onclick = async () => {
    if (!btn.classList.contains('armed')) {
      btn.classList.add('armed'); btn.textContent = `Move ${nCards(u.cards)} out of your reviews?`;
      setTimeout(() => { if (btn.isConnected) { btn.classList.remove('armed'); btn.textContent = label; } }, 6000);
      return;
    }
    btn.disabled = true;
    try {
      const r = await api('/api/practice/shelve-untouched', { method: 'POST' });
      toast(said(r));
      await refresh();
      dropGone();
      // Pressed from the Saved sheet, over Review: the card behind it may have just left the deck.
      if (state.tab === 'review' && !state.current && !state.asking && !state.choosing) nextCard();
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
}

// Several saved sets into her reviews at once: a row's "Add all", or one note's "Add".
// Undo puts each one back as it was: still asking if it was, left for later if she had left it.
async function addSets(ids) {
  const done = [];
  let cards = 0;
  for (const id of ids) {
    const was = state.practice.find((p) => p.id === id);
    let r;
    try { r = await api(`/api/practice/${id}/accept`, { method: 'POST' }); } catch (err) { toast(err.message); break; }
    done.push({ id, asking: !!was?.waiting });
    cards += r?.added ?? (was?.cards.length || 0);   // a card already in her deck, or twice in the row, goes in once
  }
  if (done.length) {
    toast(!cards ? 'Already in your reviews.' : cards === 1 ? 'In your reviews. It comes up next.' : `${nCards(cards)} in your reviews. They come up next, one at a time.`, {
      label: 'Undo',
      fn: async () => {
        for (const d of done) { try { await api(`/api/practice/${d.id}/later${d.asking ? '/undo' : ''}`, { method: 'POST' }); } catch (err) { toast(err.message); break; } }
        state.current = null;
        await refresh();
        dropGone();
      },
    });
  }
  await refresh();
}

// "Not now": the cards stay saved on their note, and stop asking.
async function notNow(ids) {
  let n = 0;
  for (const id of ids) { try { await api(`/api/practice/${id}/later`, { method: 'POST' }); n += 1; } catch (err) { toast(err.message); break; } }
  if (n) toast('Left for later. The cards stay on their note; open it to add them.');
  await refresh();
}

function renderFocus() {
  const body = $('focus-body');
  const threads = focusThreads();
  focusDrawn = new Map(threads.map((t) => [t.key, t]));
  const of = (sec) => threads.filter((t) => t.section === sec);
  const newest = (a, b) => b.at - a.at;
  const waiting = of('waiting').sort(newest);
  const ratio = (t) => { const s = weakest(t).score; return s.got / s.tried; };
  const practising = of('practising').sort((a, b) => ratio(a) - ratio(b) || newest(a, b));
  const idle = of('idle').sort(newest);
  const rest = of('rest').sort(newest);
  const settled = focusItems().filter((i) => !['active', 'proposed'].includes(i.status)).sort(newest);
  const lead = !waiting.length && !practising.length;   // nothing above the folds: open the first one that has anything
  let html = '';

  if (!threads.length) html += '<p class="muted focus-empty">No notes yet. Ask about a card, press "I don\'t get this", or miss the same kind of card a few times, and the tutor will write one.</p>';

  if (waiting.length) {
    const cards = freshCount(waiting.flatMap((t) => t.items.flatMap(waitingSets)));
    const proposed = waiting.flatMap((t) => t.items).filter((i) => i.status === 'proposed').length;
    const sub = [cards ? `${nCards(cards)} the tutor saved, from ${waiting.length === 1 ? 'one card' : `${waiting.length} cards`} you asked about` : '', proposed ? `${proposed} ${proposed === 1 ? 'note' : 'notes'} to confirm` : ''].filter(Boolean).join(' · ');
    const days = state.stats?.focus?.waitDays;
    html += `<section class="fsec"><div class="fsec-head"><h3 class="fsec-title">Waiting for your yes</h3><span class="muted small">${sub}</span></div>${listHtml('waiting', waiting, 8)}${cards && days ? `<p class="muted small fsec-foot">Add puts the cards in your reviews, next up. Anything left here ${days} days moves down to "Not in your reviews".</p>` : ''}</section>`;
  }

  if (practising.length) {
    html += `<section class="fsec"><div class="fsec-head"><h3 class="fsec-title">Practising</h3><span class="muted small">${practising.length} started · weakest first</span></div>${listHtml('practising', practising, 8)}</section>`;
  }

  if (idle.length) {
    html += foldHtml('idle', 'Not started', idle.length, 'in your reviews, no card seen yet', shelveOfferHtml() + listHtml('idle', idle), lead);
  }

  if (rest.length) {
    html += foldHtml('rest', 'Not in your reviews', rest.length, 'notes with no cards, or cards left for later', listHtml('rest', rest), lead && !idle.length);
  }

  if (settled.length) {
    const label = { resolved: 'done', rejected: 'dismissed', dismissed: 'removed' };
    const inner = `<div class="settled-list">${settled.map((i) => `
      <div class="settled-row" data-id="${i.id}">
        <span class="belief-point">${esc(pointLabel(i.grammarPoint))}</span>
        <span class="belief-status ${esc(i.status)}">${label[i.status] || esc(i.status)}</span>
        <span class="grow">${esc(i.statement)}</span>
        ${i.kind === 'belief' ? '<button type="button" class="btn tiny" data-settled="active">Reopen</button>' : '<button type="button" class="btn tiny" data-settled-set="accept">Put back</button>'}
      </div>`).join('')}</div>`;
    html += foldHtml('settled', 'Settled', settled.length, 'done, dismissed, or removed', inner);
  }
  body.innerHTML = html;

  body.querySelectorAll('details[data-fold]').forEach((d) => { d.ontoggle = () => focusUi.folds.set(d.dataset.fold, d.open); });
  body.querySelectorAll('[data-more]').forEach((b) => { b.onclick = () => { focusUi.more.add(b.dataset.more); renderFocus(); }; });

  // A row opens and shuts in place. Its buttons act on the whole row.
  body.querySelectorAll('.thread').forEach((el) => {
    const key = el.dataset.key;
    const t = focusDrawn.get(key);
    const row = el.querySelector('.thread-row');
    const toggle = () => {
      if (focusUi.open.has(key)) focusUi.open.delete(key); else focusUi.open.add(key);
      renderFocus();
      [...$('focus-body').querySelectorAll('.thread')].find((x) => x.dataset.key === key)?.querySelector('.thread-row')?.focus({ preventScroll: true });
    };
    row.onclick = (e) => { if (!e.target.closest('button')) toggle(); };
    row.onkeydown = (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === row) { e.preventDefault(); toggle(); } };
    row.querySelectorAll('[data-row]').forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.dataset.row;
        if (act === 'study') return studySet(btn.dataset.set);
        row.querySelectorAll('button').forEach((x) => (x.disabled = true));
        if (act === 'add') return addSets(t.items.flatMap(waitingSets).map((s) => s.id));
        if (act === 'notnow') return notNow(t.items.flatMap(waitingSets).map((s) => s.id));
        if (act === 'add-parked') return addSets(t.items.map(shelfSet).filter(Boolean).map((s) => s.id));
        const item = findItem(btn.dataset.id);   // yes / no on a proposed note
        const a = { kind: 'confirm', id: item.id, belief: item.belief };
        if (await decide(a, act, 'focus')) rememberAsked(askKey(a));
        await refresh();
      };
    });
  });

  // Inside an opened row: each note's own buttons.
  body.querySelectorAll('.tnote [data-act]').forEach((btn) => {
    btn.onclick = () => {
      const item = findItem(btn.closest('.tnote').dataset.id);
      const act = btn.dataset.act;
      if (!item) return;
      if (act === 'details') return openItem(item.id);
      // The trash asks once: the first tap arms it, the second within a few seconds deletes.
      if (act === 'trash' && !btn.classList.contains('armed')) {
        btn.classList.add('armed'); btn.innerHTML = 'Delete?';
        setTimeout(() => { if (btn.isConnected) { btn.classList.remove('armed'); btn.innerHTML = TRASH; } }, 4000);
        return;
      }
      if (act === 'add-waiting' || act === 'notnow') {
        btn.closest('.tnote').querySelectorAll('button').forEach((x) => (x.disabled = true));
        const ids = waitingSets(item).map((s) => s.id);
        return act === 'notnow' ? notNow(ids) : addSets(ids);
      }
      itemAction(item.id, act, btn);
    };
  });
  // Yes / Not true on a proposed note: the same decision the deck deals, answered here.
  body.querySelectorAll('.tnote [data-decide]').forEach((btn) => {
    btn.onclick = async () => {
      const note = btn.closest('.tnote');
      const item = findItem(note.dataset.id);
      if (!item?.belief) return;
      const a = { kind: 'confirm', id: item.id, belief: item.belief };
      note.querySelectorAll('button').forEach((x) => (x.disabled = true));
      const ok = await decide(a, btn.dataset.decide, 'focus');
      if (!ok) { note.querySelectorAll('button').forEach((x) => (x.disabled = false)); return; }
      rememberAsked(askKey(a));
      await refresh();
    };
  });
  bindChatLinks(body);
  bindShelveOffer();

  // Settled: done, dismissed, removed. One line each.
  body.querySelectorAll('.settled-row').forEach((el) => {
    el.onclick = (e) => { if (e.target.closest('button')) return; openItem(el.dataset.id); };
  });
  body.querySelectorAll('[data-settled]').forEach((btn) => { btn.onclick = () => itemAction(btn.closest('.settled-row').dataset.id, btn.dataset.settled, btn); });
  body.querySelectorAll('[data-settled-set]').forEach((btn) => { btn.onclick = () => { btn.disabled = true; setAction(btn.closest('.settled-row').dataset.id, btn.dataset.settledSet); }; });
}

// "How notes work": what used to sit open above the notes on every visit, now a sheet she can ask for.
$('btn-how-notes').onclick = () => openSheet((panel) => {
  const days = state.stats?.focus?.waitDays || 14;
  panel.setAttribute('aria-label', 'How notes work');
  panel.innerHTML = `
    <div class="sheet-head">
      <h3>How notes work</h3>
      <div class="sheet-meta">A note is one specific thing the tutor thinks you get wrong, in a sentence you can check. Focus lists them under the card each one came from.</div>
      <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button>
    </div>
    <div class="sheet-body">
      <div class="sheet-section"><div class="sheet-label">How a note gets written</div>
        <ol class="doors">
          <li><b>You said so.</b> You talked a card through in the chat. The tutor reads what you said and writes down the gap.</li>
          <li><b>Your misses said so.</b> You missed two or more cards on the same grammar point, twice each. The tutor proposes a note and asks you before it acts on it.</li>
          <li><b>You wrote it yourself.</b> <i>Tell the tutor</i> files your own words as a note.</li>
        </ol>
      </div>
      <div class="sheet-section"><div class="sheet-label">Where a note sits</div>
        <ol class="doors">
          <li><b>Waiting for your yes.</b> ${LATER()
            ? `Cards the tutor wrote for a note are saved here, not put in your reviews. <i>Add</i> puts them in, next up. <i>Not now</i>, or ${days} days without an answer, moves them down the page, where you can still add them.`
            : 'A note the tutor proposed from your misses waits here until you say yes or not true.'}</li>
          <li><b>Practising.</b> Notes whose cards you have started, weakest first. <i>Try these</i> runs a note's cards on Review.</li>
          <li><b>Not started, and not in your reviews.</b> Folded away. Cards you have not seen yet, and notes with no cards: open a note there to have cards written for it.</li>
          <li><b>Settled.</b> Five right in a row on a note's practice and the tutor closes it on its own. Its cards stay in the deck but come round half as often. Reopen it if it comes back.</li>
        </ol>
      </div>
    </div>`;
});

function studySet(setId) {
  enterSet(setId);
  closeAllSheets();
  if (location.hash === '#review') { renderFocusStrip(); nextCard(); } else location.hash = '#review';
}

async function itemAction(id, act, btn = null) {
  const item = findItem(id);
  if (!item) return;
  if (btn) btn.disabled = true;
  try {
    if (act === 'study') {
      const unseen = (s) => state.cards.filter((c) => c.practiceSetId === s.id && c.reviews === 0).length;
      const set = item.sets.filter((s) => s.status === 'accepted').sort((a, b) => unseen(b) - unseen(a))[0];
      if (set) { studySet(set.id); return; }
      // Nothing of hers in the deck yet, but a set saved for later: trying it is adding it.
      const shelf = shelfSet(item);
      if (shelf && await addToReviews(shelf.id, { quiet: true })) studySet(shelf.id);
      if (btn) btn.disabled = false;
      return;
    }
    if (act === 'add') {
      const shelf = shelfSet(item);
      if (shelf) await addToReviews(shelf.id);
      if (btn) btn.disabled = false;
      return;
    }
    if (act === 'trash') {
      // A note goes for good, practice included. A set with no note behind it is just removed from her reviews (undoable).
      if (item.kind !== 'belief') return setAction(item.sets[0].id, 'dismiss');
      await api(`/api/beliefs/${id}`, { method: 'DELETE' });
      toast('Deleted.');
    } else if (act === 'practice') {
      // In the background: she can close the sheet or leave the tab while the model writes.
      const job = jobs.start(`Writing cards: ${topicOf(item)}…`);
      api('/api/practice/generate', { method: 'POST', body: { beliefId: id } })
        .then(async () => { job.done(`Five new cards are in your reviews: ${topicOf(item)}.`); await refresh(); })
        .catch((err) => job.done(err.message, null, { tone: 'err' }));
      return;
    } else if (act === 'delete') {
      await api(`/api/beliefs/${id}`, { method: 'DELETE' });
      closeAllSheets();
      toast('Deleted.');
    } else {
      await api(`/api/beliefs/${id}`, { method: 'PATCH', body: { status: act, via: 'focus' } });
      if (act === 'active') { kickProactive(); toast('Back in play.'); }
      if (act === 'resolved') toast(`Done: ${topicOf(item)}.`, { label: 'Undo', fn: () => itemAction(id, 'active') });
      if (act === 'rejected') toast('Dismissed. The tutor will not work from it.', { label: 'Undo', fn: () => itemAction(id, 'active') });
    }
    await refresh();
  } catch (err) { toast(err.message); }
  if (btn) btn.disabled = false;
}

async function setAction(setId, decision) {
  const was = state.practice.find((p) => p.id === setId)?.status;
  try { await api(`/api/practice/${setId}/${decision}`, { method: 'POST' }); } catch (err) { toast(err.message); return; }
  if (decision === 'later') toast('Saved for later. Out of your reviews until you add it.', { label: 'Undo', fn: () => addToReviews(setId, { quiet: true }) });
  else if (decision === 'dismiss') toast(was === 'later' ? 'Removed.' : 'Removed from your reviews.', { label: 'Undo', fn: () => setAction(setId, was === 'later' ? 'later' : 'accept') });
  else toast('Back in your reviews.');
  state.current = null;
  await refresh();
  if (decision === 'later') dropGone();
}

// Cards that went back to the shelf are no longer in the deck: the card on
// Review, or the set being studied, may be one of them.
function dropGone() {
  if (state.current && !state.cards.some((c) => c.id === state.current.id)) state.current = null;
  if (state.focusSet && state.practice.find((p) => p.id === state.focusSet)?.status !== 'accepted') leaveSet();
}

// A set saved for later goes into her reviews because she said so. The card
// she is on stays put: this can be pressed from the pill in the corner, mid-review.
async function addToReviews(setId, { quiet = false } = {}) {
  try { await api(`/api/practice/${setId}/accept`, { method: 'POST' }); } catch (err) { toast(err.message); return false; }
  const one = state.practice.find((p) => p.id === setId)?.cards.length === 1;
  if (!quiet) toast(one ? 'In your reviews. It comes up next.' : 'In your reviews. They come up next, one at a time.', { label: 'Undo', fn: () => setAction(setId, 'later') });
  await refresh();
  return true;
}

// ---- one item, opened: why, the rule, the cards, the rest of the actions ----

function openItem(id) {
  logUi('sheet_opened', { itemId: id });
  openSheet((panel) => renderItemSheet(panel, id));
}

function renderItemSheet(panel, id) {
  const item = findItem(id);
  if (!item) { closeSheet(); return; }
  const b = item.belief;
  const settled = !['active', 'proposed'].includes(item.status);
  const statusWord = { proposed: 'waiting for you', resolved: 'done', rejected: 'dismissed', dismissed: 'removed' }[item.status];
  const g = state.grammar.find((x) => x.id === item.grammarPoint);
  const sets = item.sets.map((p) => {
    const own = state.cards.filter((c) => c.practiceSetId === p.id);
    const seen = own.filter((c) => c.reviews > 0).length;
    const from = p.from === 'chat_request' ? 'you asked for these' : p.from === 'chat' ? 'from a chat' : 'written by the tutor';
    return `
    <div class="set-block ${p.status === 'dismissed' ? 'dismissed' : ''}" data-set="${p.id}">
      <div class="set-block-head"><b>${nCards(p.cards.length)}</b><span>· ${esc(from)}</span>${p.status === 'accepted' ? `<span>· ${seen}/${own.length} seen</span>` : p.status === 'later' ? '<span>· saved for later, not in your reviews</span>' : '<span>· removed from your reviews</span>'}</div>
      ${p.ruleSummary ? `<div class="plain-rule small">${esc(p.ruleSummary)}</div>` : ''}
      <div class="set-cards">${p.cards.map((c) => `<div class="set-card"><div class="sc-front">${esc(c.front)}</div><div class="sc-back">${esc(c.back)}</div>${c.note ? `<div class="sc-note">${esc(c.note)}</div>` : ''}${c.tests ? `<div class="sc-tests">Checks: ${esc(c.tests)}</div>` : ''}</div>`).join('')}</div>
      <div class="sheet-actions">
        ${p.status === 'accepted'
          ? `<button type="button" class="btn tiny primary" data-set-act="study">Study these</button>${LATER() && !seen ? '<button type="button" class="btn tiny ghost" data-set-act="later">Save for later</button>' : ''}<button type="button" class="btn tiny ghost danger" data-set-act="dismiss">Remove</button>`
          : p.status === 'later'
          ? '<button type="button" class="btn tiny primary" data-set-act="add">Add to reviews</button><button type="button" class="btn tiny" data-set-act="study-later">Study now</button><button type="button" class="btn tiny ghost danger" data-set-act="dismiss">Remove</button>'
          : '<button type="button" class="btn tiny" data-set-act="accept">Put back</button>'}
        ${p.chatId && p.chatId !== item.chatId ? chatBtn(p.chatId) : ''}
      </div>
    </div>`;
  }).join('');
  const foot = item.kind !== 'belief' ? ''
    : item.status === 'proposed' ? '<button type="button" class="btn good" data-act="active">Confirm</button><button type="button" class="btn ghost danger" data-act="rejected">Not true</button>'
    : settled ? '<button type="button" class="btn" data-act="active">Reopen</button><button type="button" class="btn ghost danger" data-act="delete">Delete</button>'
    : '<button type="button" class="btn good" data-act="resolved">Got it now</button><button type="button" class="btn" data-act="practice">More practice</button><button type="button" class="btn ghost danger" data-act="rejected">Not true</button><button type="button" class="btn ghost" data-act="delete">Delete</button>';

  panel.setAttribute('aria-label', 'Focus item');
  panel.innerHTML = `
    <div class="sheet-head">
      <div class="row"><span class="belief-point">${esc(pointLabel(item.grammarPoint))}</span>${statusWord ? `<span class="belief-status ${esc(item.status)}">${statusWord}</span>` : ''}${chatBtn(item.chatId)}</div>
      <div class="item-stmt-row"><h3 class="item-stmt" id="item-stmt">${esc(item.statement)}</h3>${b ? '<button type="button" class="btn tiny ghost" id="btn-edit-stmt" title="Change the wording">✎ Edit</button>' : ''}</div>
      <div class="sheet-meta">${esc(sourceOf(item))}</div>
      <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button>
    </div>
    <div class="sheet-body">
      ${b ? `<div class="sheet-section"><div class="sheet-label">Why the tutor thinks this</div><ul class="evidence">${b.evidence.slice(-5).reverse().map(evLine).join('')}</ul></div>` : ''}
      ${g && !['vocabulary', 'other'].includes(g.id) ? `<div class="sheet-section"><div class="sheet-label">The rule, in plain words</div><div class="plain-rule">${esc(g.plain || g.rule)}</div></div>` : ''}
      <div class="sheet-section"><div class="sheet-label">Practice</div>${sets || `<div class="muted small">${item.status !== 'active' ? 'No practice for this.' : LATER() ? 'No cards for this yet. Anything the tutor writes for it is saved here until you add it; "More practice" writes five into your reviews now.' : 'The tutor is writing a set for this. It joins your reviews on its own.'}</div>`}</div>
    </div>
    ${foot ? `<div class="sheet-foot"><div class="sheet-actions">${foot}</div></div>` : ''}`;

  bindChatLinks(panel, { id: item.id });
  panel.querySelectorAll('[data-act]').forEach((btn) => { btn.onclick = () => itemAction(id, btn.dataset.act, btn); });
  panel.querySelectorAll('[data-set-act]').forEach((btn) => {
    btn.onclick = () => {
      const setId = btn.closest('.set-block').dataset.set;
      if (btn.dataset.setAct === 'study') return studySet(setId);
      btn.disabled = true;
      if (btn.dataset.setAct === 'add') return addToReviews(setId);
      if (btn.dataset.setAct === 'study-later') return addToReviews(setId, { quiet: true }).then((ok) => { if (ok) studySet(setId); });
      setAction(setId, btn.dataset.setAct);
    };
  });
  if (b) {
    const stmt = $('item-stmt');
    $('btn-edit-stmt').onclick = () => {
      stmt.contentEditable = 'true'; stmt.focus();
      const sel = document.getSelection(); if (sel) { sel.selectAllChildren(stmt); sel.collapseToEnd(); }
    };
    stmt.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); stmt.blur(); } };
    stmt.onblur = async () => {
      stmt.contentEditable = 'false';
      const text = stmt.textContent.trim();
      if (!text || text === b.statement) { stmt.textContent = b.statement; return; }
      try {
        await api(`/api/beliefs/${b.id}`, { method: 'PATCH', body: { statement: text, via: 'focus' } });
        toast('Updated. The tutor will use your wording.');
        await refresh();
      } catch (err) { toast(err.message); }
    };
  }
}

function evLine(e) {
  const when = new Date(e.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (e.type === 'decline') return `<li><span>${when} · you said <q>${esc(e.reason)}</q> about <b>${esc(e.cardFront)}</b>${e.probe ? ` · asked <q>${esc(e.probe.question)}</q>, you said <q>${esc(e.probe.answer)}</q>` : ''}</span></li>`;
  if (e.type === 'lapse') return `<li><span>${when} · missed <b>${esc(e.cardFront)}</b> ${e.lapses}×</span></li>`;
  if (e.type === 'user_edit') return `<li><span>${when} · you ${e.before && e.after && e.before.status !== e.after.status ? 'changed this' : 'edited the wording'}</span></li>`;
  if (e.type === 'self_report') return `<li><span>${when} · you told the tutor this yourself</span></li>`;
  if (e.type === 'chat') return `<li><span>${when} · from a chat about <b>${esc(e.cardFront)}</b>: <q>${esc(e.excerpt)}</q></span>${chatBtn(e.chatId)}</li>`;
  if (e.type === 'auto_resolved') return `<li><span>${when} · marked done: ${esc(e.basis)}</span></li>`;
  return `<li><span>${when} · ${esc(e.type)}</span></li>`;
}

// ---- "About you" and "Tell the tutor": two small sheets ----

$('btn-about-you').onclick = () => openSheet((panel) => {
  panel.setAttribute('aria-label', 'About you');
  panel.innerHTML = `
    <div class="sheet-head">
      <h3>About you</h3>
      <div class="sheet-meta">Standing facts the tutor should always know. One per line: ${esc(LANG().contextHint || 'who you speak it with, how formal, what for')}.</div>
      <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button>
    </div>
    <div class="sheet-body">
      <textarea id="context-text" rows="6" placeholder="${esc(LANG().contextPlaceholder || '').replace(/\n/g, '&#10;')}">${esc((state.context || []).map((c) => c.text).join('\n'))}</textarea>
      <span class="muted small" id="context-status"></span>
    </div>
    <div class="sheet-foot"><div class="sheet-actions"><button type="button" class="btn primary" id="btn-context-save">Save</button></div></div>`;
  $('btn-context-save').onclick = async () => {
    const items = $('context-text').value.split('\n').map((s) => s.trim()).filter(Boolean);
    try {
      const saved = await api('/api/context', { method: 'PUT', body: { items } });
      state.context = saved;
      toast(`Saved. The tutor will use ${saved.length} fact${saved.length === 1 ? '' : 's'}.`);
      closeSheet();
    } catch (err) { $('context-status').textContent = err.message; }
  };
});

$('btn-add-belief').onclick = () => openSheet((panel) => {
  panel.setAttribute('aria-label', 'Tell the tutor');
  panel.innerHTML = `
    <div class="sheet-head">
      <h3>Tell the tutor</h3>
      <div class="sheet-meta">Something you know you get wrong. The tutor files it as your words and writes practice for it.</div>
      <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button>
    </div>
    <form class="sheet-body" id="add-belief">
      <input type="text" id="belief-text" placeholder="e.g. I mix up when to use u + accusative vs locative" autocomplete="off">
      <select id="belief-point"><option value="">Grammar point: let the tutor pick</option>${state.grammar.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select>
      <div class="sheet-actions"><button type="submit" class="btn primary">Add</button></div>
    </form>`;
  $('belief-text').focus();
  $('add-belief').onsubmit = async (e) => {
    e.preventDefault();
    const statement = $('belief-text').value.trim();
    if (statement.length < 5) return $('belief-text').focus();
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = 'Adding…';
    try {
      const nb = await api('/api/beliefs', { method: 'POST', body: { statement, grammarPoint: $('belief-point').value } });
      toast(`Added${realPoint(nb.grammarPoint) ? ` under ${gname(nb.grammarPoint)}` : ''}. The tutor will write practice for it.`);
      closeSheet();
      kickProactive();
      await refresh();
    } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = 'Add'; }
  };
});

// ---------- the sheet: one panel over the current tab ----------
//
// Whatever opens over a tab opens here: a Focus item, a chat replayed, "About
// you", "Tell the tutor". Openers push a render function, so closing one that
// was opened from another (the chat behind an item) returns to it, and a
// refresh redraws whatever is on top.

const sheetStack = [];
function drawSheet() { const top = sheetStack[sheetStack.length - 1]; if (top) top($('sheet-panel')); }
function openSheet(render) {
  sheetStack.push(render);
  drawSheet();
  $('sheet').hidden = false;
  document.body.classList.add('no-scroll');
}
function closeSheet() {
  const top = sheetStack.pop();
  top?.onClose?.();
  if (sheetStack.length) { drawSheet(); return; }
  $('sheet').hidden = true;
  document.body.classList.remove('no-scroll');
}
function closeAllSheets() { for (const r of sheetStack) r.onClose?.(); sheetStack.length = 0; $('sheet').hidden = true; document.body.classList.remove('no-scroll'); }
function redrawSheet() {
  const a = document.activeElement;
  if (!sheetStack.length || (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)))) return;
  drawSheet();
}
$('sheet').onclick = (e) => { if (e.target === $('sheet') || e.target.closest('[data-close]')) closeSheet(); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('sheet').hidden) closeSheet(); });

// ---- where did this come from: the chat, replayed ----
//
// A belief or a practice set that came out of a chat links back to it. The
// transcript opens in the sheet, in the same bubbles as the live chat, with
// everything that was kept from it listed underneath, so she can see her own
// words and the tutor's reasoning side by side.

// A set the tutor wrote from a belief inherits that belief's chat, if it had one.
const beliefChat = (beliefId) => {
  const b = beliefId && state.beliefs.find((x) => x.id === beliefId);
  return b ? [...(b.evidence || [])].reverse().find((e) => e.type === 'chat' && e.chatId)?.chatId || null : null;
};
function bindChatLinks(root, from = null) {
  root.querySelectorAll('[data-chat]').forEach((btn) => { btn.onclick = (e) => { e.stopPropagation(); openChat(btn.dataset.chat, from); }; });
}

function openChat(chatId, from = null) {
  let cached = null;
  const render = (panel) => {
    if (cached) return renderChatSheet(panel, cached, from);
    panel.setAttribute('aria-label', 'The chat this came from');
    panel.innerHTML = '<div class="sheet-head"><h3>Opening the chat…</h3><button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button></div><div class="sheet-log"></div><div></div>';
    api(`/api/chat/${chatId}`)
      .then((chat) => { cached = chat; if (sheetStack[sheetStack.length - 1] === render) renderChatSheet(panel, chat, from); })
      .catch((err) => { const h = panel.querySelector('h3'); if (h) h.textContent = err.message; });
  };
  openSheet(render);
}

function renderChatSheet(panel, chat, from) {
  const when = new Date(chat.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const why = chat.trigger === 'decline' ? 'you pressed "I don\'t get this"' : chat.subject ? `you asked about this ${chat.subject.kind} in a story` : chat.story ? 'you clicked it in a story' : 'you asked about this card';
  const turns = chat.messages.filter((m) => m.role === 'user').length;
  const ended = chat.status === 'filed' ? '' : chat.status === 'discarded' ? ' · you discarded it' : ' · never filed';
  // A set links to the item it belongs to: its belief, or itself when it has none.
  const itemOf = (kind, o) => (kind === 'belief' ? o.id : state.practice.find((p) => p.id === o.id)?.beliefId || o.id);
  const outcome = (kind, o, label, sub) => {
    const target = itemOf(kind, o);
    const here = from && from.id === target;
    return `
    <a class="outcome ${here ? 'here' : ''}" ${here ? '' : `href="#focus" data-jump="${esc(target)}"`}>
      <span class="belief-point">${label}</span>
      <span class="outcome-text">${esc(o.statement)}</span>
      <span class="outcome-sub">${sub}${here ? ' · the one you came from' : ' · open'}</span>
    </a>`;
  };
  const beliefs = chat.produced.beliefs.map((b) => outcome('belief', b, esc(pointLabel(b.grammarPoint)), b.status === 'active' ? 'the tutor still works from this' : b.status));
  const sets = chat.produced.practice.map((p) => outcome('practice', p, `practice · ${esc(pointLabel(p.grammarPoint))}`,
    `${nCards(p.count)}, ${p.status === 'accepted' ? 'in your reviews' : p.status === 'dismissed' ? 'removed' : p.status === 'later' ? 'saved for later' : p.status}${p.via === 'belief' ? ', written later from the belief above' : ''}`));
  const kept = [...beliefs, ...sets];

  panel.setAttribute('aria-label', 'The chat this came from');
  panel.innerHTML = `
    <div class="sheet-head">
      <h3>Chat about <b>${esc(chat.cardFront)}</b></h3>
      ${chat.cardBack ? `<div class="sheet-back">${esc(chat.cardBack)}</div>` : ''}
      <div class="sheet-meta">${when} · ${why} · ${turns} message${turns === 1 ? '' : 's'} from you${ended}</div>
      <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="${sheetStack.length > 1 ? 'Back' : 'Close'}">${sheetStack.length > 1 ? '‹ Back' : '✕'}</button>
    </div>
    <div class="sheet-log" id="sheet-log"></div>
    <div class="sheet-foot">
      <h4>What came out of it</h4>
      ${chat.summary ? `<div class="sheet-summary">${esc(chat.summary)}</div>` : ''}
      ${kept.length ? kept.join('') : '<div class="sheet-summary">Nothing was kept from this chat.</div>'}
    </div>`;

  const log = $('sheet-log');
  if (!chat.messages.length) log.innerHTML = '<p class="muted">Nothing was said in this chat.</p>';
  for (const m of chat.messages) {
    const div = document.createElement('div');
    div.className = `msg ${m.role}`;
    div.innerHTML = m.role === 'user' ? `<p>${ja(esc(m.content))}</p>` : md(m.content);
    if (m.role === 'assistant') decorateDeckWords(div, chat.cardFront);
    if (m.practice) {
      const set = chat.produced.practice.find((p) => p.id === m.practice.setId);
      div.insertAdjacentHTML('beforeend', `<div class="msg-drafted">Drafted ${m.practice.cards.length} cards here${set ? ` · ${set.status === 'accepted' ? 'in your reviews' : set.status === 'dismissed' ? 'later removed' : set.status === 'later' ? 'saved for later' : set.status}` : ''}</div>`);
    }
    if (m.edit) div.insertAdjacentHTML('beforeend', chatEditNote(m.edit));
    if (m.created) div.insertAdjacentHTML('beforeend', chatCreatedNote(m.created)); if (m.exercise) div.insertAdjacentHTML('beforeend', chatExerciseNote(m.exercise));
    if (m.followUp) div.insertAdjacentHTML('beforeend', chatFollowUpNote(m.followUp));
    log.appendChild(div);
  }
  panel.querySelectorAll('[data-jump]').forEach((a) => {
    a.onclick = (e) => {
      e.preventDefault();
      const id = a.dataset.jump;
      closeAllSheets();
      if (location.hash !== '#focus') location.hash = '#focus';
      openItem(id);
    };
  });
}

// ---------- story: a short story written from the cards she has reviewed ----------
//
// The server picks from her reviewed cards and the model writes a very short
// story, one sentence per line, that uses them in whatever form the sentence
// needs, marking each use. On the page every marked word is underlined:
// hovering shows the card (base form, meaning, her note, grammar), clicking
// opens a chat about that card in the column beside the story, continuing her
// last chat about it if there was one. Other deck words are underlined too and
// open the same chat. Every remaining word can be clicked as well, a few words
// can be highlighted together, and so can a whole sentence: the chat is then
// about that word, phrase or sentence, with no card behind it. A line can be
// heard, and the whole story read aloud line by line, in a woman's voice or a
// man's to match who tells it.
// Nothing joins her cards unless she switches it on.

const storyState = { list: [], available: 0, current: null, showEn: false, open: new Set(), adding: null };
let storyWriting = false;

async function renderStory() {
  try {
    const r = await api('/api/stories');
    storyState.list = r.stories; storyState.available = r.available;
    if (!storyState.current && storyState.list[0]) storyState.current = await api(`/api/stories/${storyState.list[0].id}`);
    // The story on the table was removed or replaced elsewhere: show whatever is first now.
    if (storyState.current && !storyState.list.some((x) => x.id === storyState.current.id)) storyState.current = storyState.list[0] ? await api(`/api/stories/${storyState.list[0].id}`) : null;
  } catch (err) { toast(err.message); }
  drawStory();
}

function drawStory() {
  const n = storyState.available;
  $('story-count').textContent = storyWriting ? 'Writing…' : n >= 5 ? `From the ${n} cards you have reviewed so far.` : n ? `You have reviewed ${n} card${n === 1 ? '' : 's'}. A story needs 5.` : 'Review some cards first; the story is written from them.';
  $('btn-story-new').disabled = n < 5 || storyWriting;
  const s = storyState.current;
  $('story-empty').hidden = !!s;
  $('story-reader').hidden = !s;
  if (s) drawStoryReader(s);
  drawStoryList();
}

// What the hover popup says about a marked word: the card, the form in the story if it differs, her note, the grammar.
// formNote: what form the word is in here, when the model said (e.g. "accusative: direction after u").
function storyTip(c, form, formNote = '') {
  const base = c.front.replace(/[.!?…।]+$/, '').toLowerCase();
  const lines = [`${c.front} = ${c.back}`];
  if (form && form.toLowerCase() !== base) lines.push(`here: ${form}${formNote ? ` · ${formNote}` : ''}`);
  else if (formNote) lines.push(formNote);
  if (c.note) lines.push(c.note);
  const tags = (c.tags || []).filter(realPoint).map(gname);
  const stat = c.reviews ? `seen ${c.reviews}× · missed ${c.lapses || 0}×` : '';
  if (tags.length || stat) lines.push([tags.join(', '), stat].filter(Boolean).join(' · '));
  return lines.join('\n');
}

// The speaker, as on a review card.
const SPEAKER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';

// A line as it reads, without its markers.
const lineText = (p) => (p?.segments ? p.segments.map((x) => x.text).join('') : p?.sr || '').replace(/\s+/g, ' ').trim();

// What she switched onto her cards from this story: a word (wherever it stands) or the sentence on one line.
const storyAdded = (s, { line = null, word = null }) => (s?.added || []).find((a) => (word ? a.kind === 'word' && a.text.toLowerCase() === word.toLowerCase() : a.kind === 'sentence' && a.line === line)) || null;
const addKey = ({ line = null, word = null }) => (word ? `w:${word.toLowerCase()}` : `s:${line}`);
// The card a word on this line points at, when it has one (the story was written from it, or she added it).
function storyWordCard(s, line, form) {
  const seg = (s?.paragraphs[line]?.segments || []).find((x) => x.cardId && x.text.toLowerCase() === String(form).toLowerCase());
  return (seg && s.cards[seg.cardId]) || null;
}

// The switch that puts a word or a sentence on her cards, and takes it off again.
// Nothing in a story becomes a card unless this is on.
function addSwitch({ line, word = null, phrase = false }) {
  const on = !!storyAdded(storyState.current, { line, word });
  const busy = storyState.adding === addKey({ line, word });
  return `<button type="button" class="story-add" role="switch" aria-checked="${on}" data-add-line="${line}" ${word ? `data-add-word="${esc(word)}"` : ''} ${phrase ? 'data-add-phrase="1"' : ''} ${storyState.adding ? 'disabled' : ''} title="${on ? 'On your cards. Switch off to take it out again.' : 'Put this on your cards'}"><span class="track" aria-hidden="true"></span><span class="story-add-label">${busy ? (on ? 'Removing…' : 'Adding…') : 'On my cards'}</span></button>`;
}

async function storyToggleCard({ line, word = null, phrase = false }) {
  const s = storyState.current;
  if (!s || storyState.adding) return;
  const entry = storyAdded(s, { line, word });
  storyState.adding = addKey({ line, word });
  drawStoryReader(s); drawStoryChat();
  try {
    if (entry) {
      const r = await api(`/api/stories/${s.id}/cards/${entry.cardId}`, { method: 'DELETE' });
      state.cards = state.cards.filter((c) => c.id !== entry.cardId); deckKey = '';
      if (storyState.current?.id === s.id) storyState.current = r.story;
      // The chat column was showing that card: it is about the word again, which has no card now.
      if (storyChat.cardId === entry.cardId) Object.assign(storyChat, { kind: 'word', key: `w:${storyChat.line}:${storyChat.form.toLowerCase()}`, text: storyChat.form, formNote: '', cardId: null, card: null, prior: null, priorChatId: null, loaded: true, next: null });
      toast('Taken off your cards.');
    } else {
      const r = await api(`/api/stories/${s.id}/cards`, { method: 'POST', body: { line, word, ...(phrase ? { phrase: true } : {}) } });
      applyCardLocally(r.card);
      if (storyState.current?.id === s.id) storyState.current = r.story;
      toast(r.existing ? `Already on your cards: ${r.card.front} = ${r.card.back}` : `On your cards: ${r.card.front} = ${r.card.back}`);
    }
    refreshStats();
  } catch (err) { toast(err.message); }
  storyState.adding = null;
  if (storyState.current) drawStoryReader(storyState.current);
  drawStoryChat();
}

// Every word of the story that is not already a deck word can be clicked to ask about it. Words are runs
// of letters; a script written without spaces (Japanese) is cut by the browser's own word segmenter.
const WORD_RE = /[\p{L}\p{M}][\p{L}\p{M}\p{N}'’-]*/gu;
function wordParts(text) {
  const out = [];
  if (CJK.test(text)) {
    if (!window.Intl?.Segmenter) return [{ text, word: false }];
    for (const seg of new Intl.Segmenter(LANG().bcp47, { granularity: 'word' }).segment(text)) out.push({ text: seg.segment, word: !!seg.isWordLike });
    return out;
  }
  let last = 0;
  for (const m of text.matchAll(WORD_RE)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), word: false });
    out.push({ text: m[0], word: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), word: false });
  return out;
}
function wrapStoryWords(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest('.deckword, .anyword') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  for (let n; (n = walker.nextNode());) nodes.push(n);
  for (const node of nodes) {
    const parts = wordParts(node.nodeValue);
    if (!parts.some((x) => x.word)) continue;
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      if (!part.word) { frag.appendChild(document.createTextNode(part.text)); continue; }
      const span = document.createElement('span');
      span.className = 'anyword'; span.textContent = part.text;
      frag.appendChild(span);
    }
    node.parentNode.replaceChild(frag, node);
  }
}

// Each word of a line (a deck word or any other) with where it stands in the line's text: { el, start, end }.
function storyWordSpans(sr) {
  const spans = new Map();
  const walker = document.createTreeWalker(sr, NodeFilter.SHOW_TEXT);
  let at = 0;
  for (let n; (n = walker.nextNode());) {
    const end = at + n.nodeValue.length;
    const el = n.parentElement.closest('.deckword, .anyword');
    if (el && sr.contains(el)) { const have = spans.get(el); if (have) have[1] = end; else spans.set(el, [at, end]); }
    at = end;
  }
  return [...spans].map(([el, [start, end]]) => ({ el, start, end }));
}

// What the chat column is about, shown in the story: the word she picked, the words she highlighted, or the whole line.
function markStoryPicked() {
  const body = $('story-reader').querySelector('#story-body');
  if (!body) return;
  body.querySelectorAll('.picked').forEach((x) => x.classList.remove('picked', 'in-phrase'));
  body.querySelectorAll('.story-p.asked').forEach((x) => x.classList.remove('asked'));
  const sc = storyChat;
  if (!sc.key || sc.line == null || sc.storyId !== storyState.current?.id) return;
  if (sc.kind === 'phrase') {
    // By place in the line's text, which stays the same however its words are wrapped.
    for (const part of sc.parts || []) {
      const sr = body.querySelector(`.story-p[data-line="${part.line}"] .story-sr`);
      if (sr) for (const w of storyWordSpans(sr)) if (w.start < part.end && w.end > part.start) w.el.classList.add('picked', 'in-phrase');
    }
    return;
  }
  const para = body.querySelector(`.story-p[data-line="${sc.line}"]`);
  if (!para) return;
  if (sc.kind === 'sentence') { para.classList.add('asked'); return; }
  const want = sc.form.toLowerCase();
  [...para.querySelectorAll('.deckword, .anyword')].find((x) => x.textContent.trim().toLowerCase() === want)?.classList.add('picked');
}

// ---- read aloud: one line, or the whole story line by line ----
//
// The same voice and player as the cards: the server's neural voice when a key
// is configured (each line is made once and cached), else the browser's.

const storyLineText = (s, i) => (i === 'title' ? s.title : lineText(s.paragraphs[i]));
// A story a man tells is read in the man's voice; the clip has its own address so a browser that kept the other one asks again.
const storyAudioUrl = (s, i) => `/api/stories/${s.id}/audio/${i}?v=${textKey(storyLineText(s, i))}${s.narrator === 'male' ? '&n=m' : ''}`;

function paintStoryPlaying() {
  const el = $('story-reader');
  if (!el || el.hidden) return;
  const now = storyAudio.playing;
  el.querySelectorAll('.story-p').forEach((p) => {
    const on = now !== null && Number(p.dataset.line) === now;
    p.classList.toggle('playing', on);
    p.querySelector('[data-act="hear"]')?.classList.toggle('on', on);
  });
  el.querySelector('.story-title')?.classList.toggle('playing', now === 'title');
  const btn = el.querySelector('#btn-story-read');
  if (btn) {
    const all = storyAudio.chain && now !== null;
    btn.classList.toggle('on', all);
    btn.setAttribute('aria-pressed', String(all));
    btn.querySelector('span').textContent = all ? 'Stop' : 'Read aloud';
  }
}

// Say line i (or 'title'). chain: the next line follows on its own, to the end of the story.
function storySpeak(i, { chain = false } = {}) {
  const s = storyState.current;
  stopSpeaking();
  const text = s ? storyLineText(s, i) : '';
  if (!text) return;
  const mine = speaking;
  Object.assign(storyAudio, { playing: i, chain });
  paintStoryPlaying();
  if (chain && typeof i === 'number') $('story-reader').querySelector(`.story-p[data-line="${i}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  const nextLine = i === 'title' ? 0 : i + 1;
  const done = () => {
    if (speaking !== mine) return;
    if (!chain || nextLine >= s.paragraphs.length) return stopSpeaking();
    // A breath between sentences. Anything that stops the sound in the meantime also stops the reading.
    setTimeout(() => { if (speaking === mine && storyState.current?.id === s.id) storySpeak(nextLine, { chain: true }); }, 380);
  };
  let fell = false;
  const viaBrowser = () => {
    if (speaking !== mine || fell) return;
    fell = true;
    const sorry = (msg) => { toast(msg); stopSpeaking(); };
    if (!('speechSynthesis' in window)) return sorry('No speech voices in this browser.');
    const v = browserVoice();
    if (!v) return sorry(voiceHint().install);
    const u = new SpeechSynthesisUtterance(text);
    u.voice = v; u.lang = v.lang; u.rate = 0.88;
    u.onend = done;
    u.onerror = () => { if (speaking === mine) stopSpeaking(); };
    speechSynthesis.speak(u);
  };
  if (!state.stats.speech) return viaBrowser();
  player.onended = done;
  player.onerror = viaBrowser;
  player.src = storyAudioUrl(s, i);
  player.play().catch(viaBrowser);   // play() starts inside the tap, as iOS wants
  // The next line's clip is fetched while this one sounds, so the reading does not stall between sentences.
  if (chain && nextLine < s.paragraphs.length) fetch(storyAudioUrl(s, nextLine)).catch(() => {});
}

function drawStoryReader(s) {
  const el = $('story-reader');
  hideStoryAsk();   // an offer made on the words as they were drawn before
  const when = new Date(s.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const used = Object.keys(s.cards).length;
  const unit = s.unit === 'sentence' ? 'sentence' : 'paragraph';   // stories from before the short ones have a paragraph per line
  el.innerHTML = `
    <div class="story-head">
      <div><h3 class="story-title" lang="${LANG().bcp47}">${esc(s.title)}</h3>${s.titleEn ? `<div class="story-title-en">${esc(s.titleEn)}</div>` : ''}</div>
      <div class="story-meta"><span class="muted small">${when} · uses <b>${used}</b> of your cards</span>
        <button type="button" class="btn tiny story-read" id="btn-story-read" aria-pressed="false" title="Read the whole story aloud, one ${unit} at a time">${SPEAKER_SVG}<span>Read aloud</span></button>
        <button type="button" class="btn tiny ${storyState.showEn ? 'primary' : ''}" id="btn-story-en">${storyState.showEn ? 'Hide English' : 'Show English'}</button></div>
    </div>
    <div class="story-keep ${s.saved ? 'saved' : ''}">
      ${s.saved
        ? `<span class="story-saved-mark">✓ Saved</span><span class="muted small">In your story menu above.</span><span class="grow"></span><button type="button" class="btn tiny ghost danger" id="btn-story-remove">Remove</button>`
        : `<span class="muted small"><b>Not saved.</b> Writing another story replaces this one.</span><span class="grow"></span><button type="button" class="btn tiny ghost danger" id="btn-story-remove">Discard</button><button type="button" class="btn tiny primary" id="btn-story-save">Save this story</button>`}
    </div>
    <div class="story-body" id="story-body"></div>
    <p class="muted small story-hint">Click any word to ask the tutor about it, or highlight a few words to ask about them together; the underlined ones are on your cards. Under each ${unit} you can hear it, see its English, ask about it, or switch it onto your cards. Nothing is added to your cards unless you switch it on.</p>`;
  const body = el.querySelector('#story-body');
  s.paragraphs.forEach((p, i) => {
    const para = document.createElement('div');
    para.className = 'story-p'; para.dataset.line = i;
    const sr = document.createElement('p'); sr.className = 'story-sr'; sr.lang = LANG().bcp47;
    for (const seg of p.segments || [{ text: p.sr }]) {
      const c = seg.cardId && s.cards[seg.cardId];
      if (!c) { sr.appendChild(document.createTextNode(seg.text)); continue; }
      const span = document.createElement('span');
      span.className = 'deckword storyword'; span.tabIndex = 0; span.textContent = seg.text;
      span.dataset.storyCard = c.id; span.dataset.tip = storyTip(c, seg.text, seg.form || '');
      if (seg.form) span.dataset.form = seg.form;
      span.setAttribute('role', 'button');
      span.setAttribute('aria-label', `${seg.text}: ${c.front} = ${c.back}. Opens a chat about this card.`);
      sr.appendChild(span);
    }
    para.appendChild(sr);
    // Words she has cards for but the model did not mark: underlined too, same popup, same chat.
    decorateDeckWords(sr);
    // Every other word: no card behind it, but a click still opens a chat about it.
    wrapStoryWords(sr);
    const en = document.createElement('p'); en.className = 'story-en'; en.textContent = p.en || '';
    en.hidden = !storyState.showEn && !storyState.open.has(`${s.id}:${i}`);
    para.appendChild(en);
    const tools = document.createElement('div');
    tools.className = 'story-line-tools';
    const fits = p.en && lineText(p).length <= 200;   // a card front holds a sentence, not a paragraph
    tools.innerHTML = `
      <button type="button" class="story-tool" data-act="hear" title="Hear this ${unit}" aria-label="Hear this ${unit}">${SPEAKER_SVG}<span>Hear</span></button>
      <button type="button" class="story-tool" data-act="en" aria-pressed="${!en.hidden}" title="Show this ${unit} in English">EN</button>
      <button type="button" class="story-tool" data-act="ask" title="Ask the tutor about this ${unit}">Ask</button>
      <span class="grow"></span>
      ${fits ? addSwitch({ line: i }) : ''}`;
    para.appendChild(tools);
    body.appendChild(para);
  });
  // One listener for the body: a line's tools, its switch, and any word that is not a deck word
  // (those have their own handler, shared with the rest of the app).
  body.onclick = (e) => {
    const para = e.target.closest('.story-p');
    if (!para) return;
    const i = Number(para.dataset.line);
    if (e.target.closest('.story-add')) return storyToggleCard({ line: i });
    const tool = e.target.closest('.story-tool');
    if (tool?.dataset.act === 'hear') {
      if (storyAudio.playing === i) return stopSpeaking();
      logUi('story_heard', { storyId: s.id, line: i });
      return storySpeak(i);
    }
    if (tool?.dataset.act === 'en') {
      const en = para.querySelector('.story-en'), key = `${s.id}:${i}`;
      en.hidden = !en.hidden;
      tool.setAttribute('aria-pressed', String(!en.hidden));
      if (en.hidden) storyState.open.delete(key); else { storyState.open.add(key); logUi('story_translation', { storyId: s.id, paragraph: i }); }
      if (storyChat.kind === 'sentence' && storyChat.line === i) drawStoryChat();
      return;
    }
    if (tool?.dataset.act === 'ask') return openStorySubject({ kind: 'sentence', line: i });
    const w = e.target.closest('.anyword');
    if (w) openStorySubject({ kind: 'word' }, w);
  };
  $('btn-story-read').onclick = () => {
    if (storyAudio.playing !== null && storyAudio.chain) return stopSpeaking();
    logUi('story_heard', { storyId: s.id, line: 'all' });
    storySpeak('title', { chain: true });
  };
  $('btn-story-en').onclick = () => {
    storyState.showEn = !storyState.showEn;
    if (storyState.showEn) logUi('story_translation', { storyId: s.id, paragraph: 'all' });
    drawStoryReader(s);
    if (storyChat.kind === 'sentence') drawStoryChat();
  };
  const save = el.querySelector('#btn-story-save');
  if (save) save.onclick = async () => {
    save.disabled = true;
    try {
      storyState.current = await api(`/api/stories/${s.id}/save`, { method: 'POST' });
      storyState.list = storyState.list.map((x) => (x.id === s.id ? { ...x, saved: true } : x));
      toast('Saved. It is in your story menu now.');
      drawStory();
    } catch (err) { toast(err.message); save.disabled = false; }
  };
  el.querySelector('#btn-story-remove').onclick = async () => {
    if (s.saved && !llConfirm(`Remove "${s.title}" from your stories?`)) return;
    try {
      await api(`/api/stories/${s.id}`, { method: 'DELETE' });
      storyState.list = storyState.list.filter((x) => x.id !== s.id);
      storyState.current = null;
      resetStoryChat();
      await renderStory();
      toast(s.saved ? 'Removed.' : 'Draft discarded.');
    } catch (err) { toast(err.message); }
  };
  markStoryPicked();
  paintStoryPlaying();
}

// The menu of saved stories, in the toolbar. A draft on the table shows as its own entry so the menu
// never points at nothing; the list under the story is gone, the menu is where she chooses.
function drawStoryList() {
  $('story-list').hidden = true;
  const saved = storyState.list.filter((s) => s.saved);
  const cur = storyState.current;
  const menu = $('story-menu'), sel = $('story-select');
  menu.hidden = !saved.length;
  if (menu.hidden) return;
  const when = (s) => new Date(s.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const opts = saved.map((s) => `<option value="${esc(s.id)}" ${cur?.id === s.id ? 'selected' : ''}>${esc(s.title)}${s.titleEn ? ` · ${esc(s.titleEn)}` : ''} (${when(s)})</option>`);
  if (cur && !cur.saved) opts.unshift(`<option value="${esc(cur.id)}" selected>${esc(cur.title)} · not saved yet</option>`);
  sel.innerHTML = opts.join('');
  sel.onchange = async () => {
    const id = sel.value;
    if (!id || id === cur?.id) return;
    try {
      storyState.current = await api(`/api/stories/${id}`);
      storyState.showEn = false;
      resetStoryChat();
      logUi('story_opened', { storyId: id });
      drawStory();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) { toast(err.message); }
  };
}

$('btn-story-new').onclick = async () => {
  if (storyWriting) return;
  if (storyState.current && !storyState.current.saved && !llConfirm('The story on the page is not saved. Write a new one and let it go?')) return;
  storyWriting = true; drawStory();
  try {
    const s = await withBusy('Writing your story', PLAN.story, () => api('/api/stories', { method: 'POST' }));
    storyState.current = s; storyState.showEn = false;
    resetStoryChat();
    storyState.list = [{ id: s.id, title: s.title, titleEn: s.titleEn, createdAt: s.createdAt, saved: false, used: Object.keys(s.cards).length, first: s.paragraphs[0]?.en || '' }, ...storyState.list.filter((x) => x.saved)];
    logUi('story_opened', { storyId: s.id, fresh: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) { toast(err.message); }
  storyWriting = false;
  drawStory();
};

// The sentence a marked word sits in, for the chat: "why is it kuću here?" needs the here.
function sentenceAround(pEl, el) {
  if (!pEl || !el) return '';
  const text = pEl.textContent;
  const range = document.createRange(); range.setStart(pEl, 0); range.setEnd(el, 0);
  const off = range.toString().length;
  let start = 0;
  const re = /[.!?…।]+["”“»]?\s+/g;
  for (let m; (m = re.exec(text)) && m.index + m[0].length <= off;) start = m.index + m[0].length;
  const endM = text.slice(off).match(/[.!?…।]+["”“»]?(\s|$)/);
  const end = endM ? off + endM.index + endM[0].length : text.length;
  return text.slice(start, end).trim();
}

// ---- the chat column: about whatever she picked ----
//
// Same chat as on Review (same endpoints, same filing), in a column beside
// the story so she keeps her place. What she picks is one of three things:
// a word that is on a card (the card goes to the top of the column, her last
// chat about it opens under it and goes to the model as context), a word that
// is on no card, or a whole sentence ("Ask" under a line). The last two have
// no card behind them: the tutor is told the word or the sentence and where it
// stands, and the column offers the switch that puts it on her cards. A few
// words highlighted together are a fourth: asked about as they stand.
// Picking something else while a chat is open files the open one, like
// leaving a card on Review.

const STORY_CHAT_EMPTY = { key: null, kind: null, cardId: null, card: null, line: null, parts: null, text: '', en: '', prior: null, priorChatId: null, messages: [], sending: false, loaded: false, error: null, form: '', formNote: '', sentence: '', storyId: null, next: null };
const storyChat = { ...STORY_CHAT_EMPTY, chatId: null };

function storyFileQuietly() {
  if (!storyChat.chatId) return;
  const id = storyChat.chatId;
  storyChat.chatId = null;
  fileChatInBackground(id);
}

// New story on the table: the chat about the old one is filed, the column empties, the reading stops.
function resetStoryChat() {
  storyFileQuietly();
  if (storyAudio.playing !== null) stopSpeaking();
  Object.assign(storyChat, STORY_CHAT_EMPTY, { messages: [] });
  drawStoryChat();
}

// sub: { cardId } for a word on a card, { kind: 'word' } for any other word (el is the word), { kind: 'sentence', line },
// or { kind: 'phrase', line, text, parts } for a few words she highlighted (el is the first of them; parts say where
// they stand, one { line, start, end } per line touched). focus: false leaves the focus, and her highlight, alone.
const phraseKey = (parts) => `p:${parts.map((x) => `${x.line}.${x.start}-${x.end}`).join(',')}`;
function openStorySubject(sub, el = null, { focus = true } = {}) {
  const s = storyState.current;
  const lineEl = el?.closest('.story-p') || (sub.line != null ? $('story-reader').querySelector(`.story-p[data-line="${sub.line}"]`) : null);
  const line = lineEl ? Number(lineEl.dataset.line) : null;
  const srEl = lineEl?.querySelector('.story-sr') || null;
  const kind = sub.cardId ? 'card' : sub.kind;
  const whole = srEl?.textContent.replace(/\s+/g, ' ').trim() || '';
  const lines = kind === 'phrase' ? [...new Set(sub.parts.map((x) => x.line))] : [];
  const form = kind === 'sentence' ? '' : kind === 'phrase' ? sub.text : el?.textContent?.trim() || '';
  const formNote = kind === 'card' ? el?.dataset.form || '' : '';
  let sentence = kind === 'sentence' || !el || !srEl ? whole : sentenceAround(srEl, el);
  // A highlight that runs past one sentence is quoted with every line it touches.
  if (kind === 'phrase' && (lines.length > 1 || !sentence.replace(/\s+/g, ' ').includes(form))) sentence = lines.map((i) => lineText(s?.paragraphs[i])).join(' ');
  // The story's own English, where a line is one sentence (or the whole line is what she asked about).
  const en = kind === 'phrase' ? (s?.unit === 'sentence' ? lines.map((i) => s.paragraphs[i]?.en || '').filter(Boolean).join(' ') : '')
    : line != null && (kind === 'sentence' || s?.unit === 'sentence') ? s?.paragraphs[line]?.en || '' : '';
  const key = kind === 'card' ? sub.cardId : kind === 'word' ? `w:${line}:${form.toLowerCase()}` : kind === 'phrase' ? phraseKey(sub.parts) : `s:${line}`;
  logUi('story_word', { storyId: s?.id || null, cardId: sub.cardId || null, form, kind });
  const same = storyChat.key === key;
  if (!same) storyFileQuietly();
  Object.assign(storyChat, { key, kind, cardId: sub.cardId || null, line, text: kind === 'sentence' ? sentence : form, form, formNote, sentence, en, parts: kind === 'phrase' ? sub.parts : null, storyId: s?.id || null, error: null, card: kind === 'card' ? state.cards.find((c) => c.id === sub.cardId) || (same ? storyChat.card : null) : null });
  if (!same) Object.assign(storyChat, { prior: null, priorChatId: null, messages: [], loaded: kind !== 'card', chatId: null, next: null });
  markStoryPicked();
  drawStoryChat();
  // Bring the whole column, input included, into view: on a phone it sits under the story; on a desktop the page
  // may be scrolled to the top where the view head pushes it below the fold.
  const colRect = $('story-chat').getBoundingClientRect();
  if (window.matchMedia('(max-width: 900px)').matches) $('story-chat').scrollIntoView({ behavior: 'smooth', block: 'start' });
  else if (colRect.bottom > window.innerHeight) window.scrollTo({ top: window.scrollY + colRect.bottom - window.innerHeight + 12, behavior: 'smooth' });
  const toInput = () => { if (focus) $('story-chat-input').focus({ preventScroll: true }); };
  if (same || kind !== 'card') return toInput();
  const cardId = sub.cardId;
  api(`/api/cards/${encodeURIComponent(cardId)}`)
    .then(async ({ card, lastChatId }) => {
      if (storyChat.key !== key) return;
      storyChat.card = card;
      if (!storyChat.messages.length) storyChat.next = card.explanation?.next || null;
      if (lastChatId) { storyChat.priorChatId = lastChatId; try { storyChat.prior = await api(`/api/chat/${lastChatId}`); } catch {} }
    })
    .catch((err) => { if (storyChat.key === key) storyChat.error = err.message; })
    .finally(() => { if (storyChat.key === key) { storyChat.loaded = true; drawStoryChat(); toInput(); } });
}
// A deck word in the story was clicked (the handler every deck word shares calls this).
const openStoryChat = (cardId, el = null) => openStorySubject({ cardId }, el);

function storyMsg(m, excludeFront) {
  const div = document.createElement('div');
  div.className = `msg ${m.role}`;
  if (m.role === 'user') div.innerHTML = `<p>${ja(esc(m.content))}</p>`;
  else if (m.error) { div.innerHTML = `<p class="muted">${esc(m.error)}</p>`; }
  else if (m.content == null) { div.classList.add('thinking'); div.innerHTML = '<span class="dots"><i></i><i></i><i></i></span><span class="thinking-label">Thinking. Usually about 10 seconds.</span>'; }
  else { div.innerHTML = md(m.content); decorateDeckWords(div, excludeFront); if (m.practice) div.appendChild(chatPracticeCard(m.practice)); if (m.edit) div.insertAdjacentHTML('beforeend', chatEditNote(m.edit)); if (m.created) div.insertAdjacentHTML('beforeend', chatCreatedNote(m.created)); if (m.exercise) div.insertAdjacentHTML('beforeend', chatExerciseNote(m.exercise)); if (m.followUp) div.appendChild(chatFollowUpBlock(m.followUp, storyChat.chatId)); }
  return div;
}

function drawStoryChat() {
  const sc = storyChat;
  const c = sc.card;
  const s = storyState.current;
  const picked = !!sc.key;
  const lang = LANG().bcp47;
  const input = $('story-chat-input');
  const what = sc.kind === 'sentence' ? 'sentence' : 'word';
  // Head
  const brief = (t) => (t.length > 28 ? `${t.slice(0, 27).trimEnd()}…` : t);
  $('story-chat-title').textContent = !picked ? 'Ask about a word or a sentence' : sc.prior?.messages?.length ? 'Pick up the chat' : sc.kind === 'phrase' ? 'Ask about what you highlighted' : `Ask about this ${what}`;
  $('story-chat-hint').textContent = !picked
    ? 'Click any word in the story, highlight a few words, or press Ask under a sentence, and the chat about it opens here.'
    : sc.prior?.messages?.length ? 'The tutor remembers what is below. Ask a follow-up, or something new.'
      : sc.kind === 'sentence' ? 'What it means, why it is said this way, how else you could say it. The tutor can see your whole deck and the sentence.'
        : sc.kind === 'phrase' ? 'What these words mean together here, why they are in this form, how else you could say it. The tutor can see your whole deck and the sentence.'
        : sc.kind === 'word' ? 'What it means here, what form it is in, where else it shows up on your list. The tutor can see your whole deck and the sentence.'
          : 'Its ending here, where else it shows up on your list, how to remember it. The tutor can see your whole deck and the sentence.';
  // What the chat is about: the card, the word, or the sentence
  const cardEl = $('story-chat-card');
  cardEl.hidden = !picked;
  if (picked) {
    const quote = sc.sentence && sc.sentence !== sc.form ? `<div class="story-quote">In the story: <i lang="${lang}">${esc(sc.sentence)}</i></div>` : '';
    if (sc.kind === 'card') {
      const mine = (s?.added || []).find((a) => a.cardId === sc.cardId);   // a card she switched on from this story can be switched off here
      cardEl.innerHTML = `
        <div class="story-chat-word"><b lang="${lang}">${esc(c?.front || '…')}</b><span>${esc(c?.back || '')}</span></div>
        ${c?.note ? `<div class="muted small">${esc(c.note)}</div>` : ''}
        <div class="story-chat-meta">${(c?.tags || []).map(gpill).join('')}${c?.reviews ? `<span class="muted small">seen ${c.reviews}× · missed ${c.lapses || 0}×</span>` : ''}<span class="grow"></span><button type="button" class="linkish small" id="btn-story-open-card">Open in Review</button></div>
        ${sc.form && c && sc.form.toLowerCase() !== c.front.replace(/[.!?…।]+$/, '').toLowerCase() ? `<div class="story-form">Here it is <b lang="${lang}">${esc(sc.form)}</b>${sc.formNote ? `: ${esc(sc.formNote)}` : ''}</div>` : sc.formNote ? `<div class="story-form">${esc(sc.formNote)}</div>` : ''}
        ${quote}
        ${mine ? `<div class="story-chat-meta">${addSwitch({ line: mine.line, word: mine.kind === 'word' ? mine.text : null })}<span class="muted small">You added this from the story.</span></div>` : ''}`;
      cardEl.querySelector('#btn-story-open-card').onclick = () => { storyFileQuietly(); openCard(sc.cardId, 'story'); };
    } else if (sc.kind === 'word' || sc.kind === 'phrase') {
      const phrase = sc.kind === 'phrase';
      const entry = storyAdded(s, { word: sc.form });
      const linked = entry ? s.cards[entry.cardId] : storyWordCard(s, sc.line, sc.form);
      // A card front holds a few words of one sentence, not a passage.
      const fits = !phrase || (sc.parts.length === 1 && sc.form.length <= 80);
      const meaning = linked ? `<span>${phrase ? '' : `${esc(linked.front)} = `}${esc(linked.back)}</span>` : '<span class="muted">not on your cards</span>';
      cardEl.innerHTML = `
        ${phrase && sc.form.length > 40 ? `<div class="story-chat-sentence" lang="${lang}">${esc(sc.form)}</div>` : `<div class="story-chat-word"><b lang="${lang}">${esc(sc.form)}</b>${meaning}</div>`}
        ${linked?.note ? `<div class="muted small">${esc(linked.note)}</div>` : ''}
        ${quote}
        ${linked && !entry ? '<div class="story-chat-meta"><span class="muted small">Already on your cards.</span></div>'
          : fits ? `<div class="story-chat-meta">${addSwitch({ line: sc.line, word: sc.form, phrase })}<span class="muted small">${entry ? 'Switch it off to take the card out again.' : phrase ? 'These words go on the front as they stand; the tutor writes what they mean.' : 'The tutor writes the card: the dictionary form and what it means.'}</span></div>` : ''}`;
    } else {
      const p = s?.paragraphs[sc.line];
      const fits = p?.en && sc.sentence.length <= 200;
      const enOpen = storyState.showEn || storyState.open.has(`${s?.id}:${sc.line}`);
      cardEl.innerHTML = `
        <div class="story-chat-sentence" lang="${lang}">${esc(sc.sentence)}</div>
        ${enOpen && sc.en ? `<div class="muted small">${esc(sc.en)}</div>` : ''}
        ${fits ? `<div class="story-chat-meta">${addSwitch({ line: sc.line })}<span class="muted small">The sentence on the front, its English on the back.</span></div>` : ''}`;
    }
    const add = cardEl.querySelector('.story-add');
    if (add) add.onclick = () => storyToggleCard({ line: Number(add.dataset.addLine), word: add.dataset.addWord || null, phrase: !!add.dataset.addPhrase });
  }
  // Her earlier chat
  const prior = $('story-chat-prior');
  prior.hidden = !(picked && sc.prior?.messages?.length);
  prior.innerHTML = '';
  if (!prior.hidden) {
    const when = new Date(sc.prior.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    prior.innerHTML = `<div class="prior-head"><span class="probe-label">Last time, about this card</span><span class="muted small">${when}</span></div><div class="prior-log"></div><div class="prior-divider"><span>Today</span></div>`;
    const plog = prior.querySelector('.prior-log');
    for (const m of sc.prior.messages) plog.appendChild(storyMsg(m, c?.front));
  }
  // The live chat
  const log = $('story-chat-log');
  log.innerHTML = '';
  if (sc.error) log.insertAdjacentHTML('beforeend', `<p class="muted small">${esc(sc.error)}</p>`);
  else if (picked && !sc.loaded) log.insertAdjacentHTML('beforeend', '<p class="muted small">Opening the card…</p>');
  for (const m of sc.messages) log.appendChild(storyMsg(m, c?.front));
  // Open at the end, so the latest messages and the input are what she sees.
  const pane = $('story-chat-scroll');
  pane.scrollTop = pane.scrollHeight;
  // Input and buttons
  input.disabled = !picked || sc.sending;
  input.placeholder = !picked ? 'Click a word in the story, or highlight a few, first'
    : sc.next && !sc.sending ? sc.next
      : sc.messages.length ? 'Ask a follow-up, or click something else when you are done…'
        : sc.prior?.messages?.length ? 'Pick up where you left off, or ask something new…'
          : sc.kind === 'sentence' ? 'e.g. why is it said this way?'
            : sc.kind === 'phrase' ? `e.g. what does “${brief(sc.form)}” mean here?`
              : sc.kind === 'word' ? `e.g. what does ${sc.form} mean here?`
              : `e.g. why is it ${sc.form || c?.front || 'this'} here?`;
  $('story-chat-keys').textContent = picked && sc.next && !sc.sending ? ASK_KEYS : SEND_KEYS;
  const btn = $('btn-story-chat-send');
  btn.disabled = !picked || sc.sending;
  btn.textContent = sc.sending ? 'Thinking…' : 'Send';
  $('story-chat-end').hidden = !(sc.chatId && !sc.sending);
}

async function storySend(text) {
  const sc = storyChat;
  if (!text && sc.next) text = sc.next;
  if (!text || !sc.key || sc.sending) return;
  const suggested = text === sc.next;
  sc.next = null;
  sc.sending = true;
  const reply = { role: 'assistant', content: null };
  sc.messages.push({ role: 'user', content: text }, reply);
  $('story-chat-input').value = ''; $('story-chat-input').rows = 1;
  drawStoryChat();
  try {
    if (!sc.chatId) {
      const r = await api('/api/chat/start', { method: 'POST', body: { cardId: sc.cardId, trigger: 'ask', priorChatId: sc.priorChatId, story: sc.storyId ? { storyId: sc.storyId, form: sc.form, formNote: sc.formNote, sentence: sc.sentence, en: sc.en, ...(sc.kind === 'card' ? {} : { kind: sc.kind, text: sc.text }) } : null } });
      sc.chatId = r.chatId;
    }
    const r = await api(`/api/chat/${sc.chatId}/message`, { method: 'POST', body: { text, suggested } });
    reply.content = r.reply;
    sc.next = r.next || null;
    if (r.practice) {
      state.practice = [r.practice, ...state.practice.filter((p) => p.id !== r.practice.id)];
      deckKey = '';
      reply.practice = r.practice;
      refreshStats();
    }
    if (r.card) { reply.edit = r.edit; applyCardLocally(r.card); }
    if (r.cards?.length) { reply.created = r.created; r.cards.forEach(applyCardLocally); refreshStats(); }
    if (r.followUp) reply.followUp = r.followUp;
  } catch (err) { reply.error = err.message; }
  sc.sending = false;
  drawStoryChat();
  // Too tall for the pane, the question and its reply are shown from the question down (showExchange).
  const last = $('story-chat-log').querySelector('.msg.assistant:last-child');
  if (last) showExchange($('story-chat-scroll'), last);
  $('story-chat-input').focus({ preventScroll: true });
}

$('story-chat-form').onsubmit = (e) => { e.preventDefault(); storySend($('story-chat-input').value.trim()); };
$('story-chat-input').addEventListener('keydown', (e) => {
  if (fillAsk(e, storyChat.sending ? null : storyChat.next)) return;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); storySend($('story-chat-input').value.trim()); }
});
$('story-chat-input').addEventListener('input', (e) => {
  const el = e.target; el.rows = 1;
  el.rows = Math.min(6, Math.max(1, Math.ceil((el.scrollHeight - 18) / 22)));
});
// Picking another word or a new story files the chat. This is the way out when she already knew it.
$('btn-story-chat-forget').onclick = async () => {
  const id = storyChat.chatId; storyChat.chatId = null; storyChat.messages = []; storyChat.next = storyChat.card?.explanation?.next || null;
  if (id) { try { await api(`/api/chat/${id}/discard`, { method: 'POST' }); } catch {} }
  drawStoryChat();
};

// ---- a highlighted bit of the story ----
//
// A word is one click and a sentence has its Ask button; anything in between
// (two words, a clause, a line and a half) she highlights. When the highlight
// comes to rest it is snapped to whole words and becomes what the chat is
// about, as a click on a word would: one word is that word (or its card), a
// whole line is the sentence, anything else is a phrase. With a mouse on a
// page wide enough for the chat to sit beside the story this happens as the
// drag ends, and the highlight is left alone (it can still be copied); typing
// then goes to the question box. On a phone or a touch screen, where the chat
// is under the story and her fingers are still on the selection, a button
// offers to take her there instead.

const storySel = { dragging: false, timer: null, pick: null };

// How much of root's text comes before (node, offset).
function textOffset(root, node, offset) {
  const r = document.createRange();
  r.setStart(root, 0); r.setEnd(node, offset);
  return r.toString().length;
}

// What of the story is highlighted, as the chat would take it. null: nothing of the story's own text.
function storyPick() {
  const sel = window.getSelection();
  const body = $('story-reader').querySelector('#story-body');
  if (state.tab !== 'story' || !body || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const parts = [];
  for (const sr of body.querySelectorAll('.story-sr')) {
    if (!range.intersectsNode(sr)) continue;
    const from = sr.contains(range.startContainer) ? textOffset(sr, range.startContainer, range.startOffset) : 0;
    const to = sr.contains(range.endContainer) ? textOffset(sr, range.endContainer, range.endOffset) : sr.textContent.length;
    const words = storyWordSpans(sr);
    const hit = words.filter((w) => w.start < to && w.end > from);
    if (!hit.length) continue;
    const start = hit[0].start, end = hit[hit.length - 1].end;
    parts.push({ line: Number(sr.closest('.story-p').dataset.line), start, end, text: sr.textContent.slice(start, end).replace(/\s+/g, ' ').trim(), els: hit.map((w) => w.el), whole: hit.length === words.length });
  }
  if (!parts.length) return null;
  const [one] = parts;
  if (parts.length === 1 && one.els.length === 1) {
    const el = one.els[0], label = el.textContent.trim(), cardId = el.dataset.storyCard || el.dataset.card || null;
    return cardId ? { kind: 'card', cardId, el, label, key: cardId } : { kind: 'word', el, label, key: `w:${one.line}:${label.toLowerCase()}` };
  }
  if (parts.length === 1 && one.whole) return { kind: 'sentence', line: one.line, label: '', key: `s:${one.line}` };
  const text = parts.map((x) => x.text).join(' ').slice(0, 400);
  const where = parts.map(({ line, start, end }) => ({ line, start, end }));
  return { kind: 'phrase', line: one.line, el: one.els[0], text, parts: where, label: text, key: phraseKey(where) };
}

function openStoryPick(pick, opts) {
  if (pick.kind === 'card') openStorySubject({ cardId: pick.cardId }, pick.el, opts);
  else if (pick.kind === 'word') openStorySubject({ kind: 'word' }, pick.el, opts);
  else if (pick.kind === 'sentence') openStorySubject({ kind: 'sentence', line: pick.line }, null, opts);
  else openStorySubject({ kind: 'phrase', line: pick.line, text: pick.text, parts: pick.parts }, pick.el, opts);
}

function hideStoryAsk() { storySel.pick = null; $('story-ask').hidden = true; }

// The highlight has come to rest. byMouse: a drag in the story just ended.
function storySelectionSettled(byMouse) {
  const pick = storyPick();
  if (!pick || pick.key === storyChat.key) return hideStoryAsk();
  if (byMouse && !window.matchMedia('(max-width: 900px)').matches) { hideStoryAsk(); return openStoryPick(pick, { focus: false }); }
  storySel.pick = pick;
  $('story-ask').textContent = pick.kind === 'sentence' ? 'Ask about this sentence' : `Ask about “${pick.label.length > 28 ? `${pick.label.slice(0, 27).trimEnd()}…` : pick.label}”`;
  $('story-ask').hidden = false;
}

document.addEventListener('mousedown', (e) => { storySel.dragging = e.button === 0 && !!e.target.closest?.('#story-body'); });
document.addEventListener('mouseup', () => {
  if (!storySel.dragging) return;
  storySel.dragging = false;
  clearTimeout(storySel.timer);
  setTimeout(() => storySelectionSettled(true), 0);   // after the click this mouseup may also be
});
// Touch handles and the keyboard move a selection with no mouse: wait until it has stopped moving.
document.addEventListener('selectionchange', () => {
  if (state.tab !== 'story' || storySel.dragging) return;
  clearTimeout(storySel.timer);
  storySel.timer = setTimeout(() => storySelectionSettled(false), 450);
});
$('story-ask').addEventListener('mousedown', (e) => e.preventDefault());   // the highlight stays until the click lands
$('story-ask').onclick = () => {
  const pick = storySel.pick;
  hideStoryAsk();
  if (!pick) return;
  window.getSelection()?.removeAllRanges();
  openStoryPick(pick);
};
// She has highlighted something and starts typing: the letters go to the question box.
document.addEventListener('keydown', (e) => {
  if (state.tab !== 'story' || !storyChat.key || storyChat.sending) return;
  if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(document.activeElement?.tagName || '')) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !$('story-reader').contains(sel.anchorNode)) return;
  e.stopPropagation();   // a deck word that kept the focus from the drag would take a space as "open my card"
  $('story-chat-input').focus({ preventScroll: true });
}, true);

// ---------- cards ----------

async function renderDecks() {
  const names = await api('/api/decks');
  $('deck-row').hidden = !names.length;
  $('deck-select').innerHTML = names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
}

function cardMatches(c, q) {
  if (!q) return true;
  const hay = [c.front, c.back, c.note, c.source, originOf(c).label, ...c.tags.map((t) => gname(t)), ...c.tags].join(' ').toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}
function renderCards() {
  renderDecks().catch(() => {});
  const t = $('cards-table');
  if (!state.cards.length) { t.innerHTML = '<tr><td class="muted">No cards.</td></tr>'; $('cards-count').textContent = ''; return; }
  const q = $('cards-filter').value.trim().toLowerCase();
  const rows = state.cards.filter((c) => cardMatches(c, q));
  $('cards-count').textContent = q ? `${rows.length} of ${state.cards.length} cards` : `${state.cards.length} cards`;
  t.innerHTML = '<tr><th>Front</th><th>Back</th><th>Grammar</th><th>Reviews</th><th>Missed</th><th>Source</th></tr>' +
    rows.slice(0, 600).map((c) => `<tr class="card-row" tabindex="0" data-card-id="${esc(c.id)}" title="Click to correct this card">
      <td>${esc(c.front)}${c.issue ? ` <span class="issue-dot" title="${esc(c.issue)}">⚑</span>` : ''}${c.edits?.length ? `<span class="edited-dot" title="Corrected ${c.edits.length}×">✎</span>` : ''}</td>
      <td>${esc(c.back)}${c.note ? `<div class="muted small">${esc(c.note)}</div>` : ''}</td>
      <td>${c.tags.map(gpill).join('')}</td>
      <td>${c.reviews}</td><td>${c.lapses}</td><td>${originPill(c)}</td>
    </tr>`).join('') +
    (rows.length > 600 ? `<tr><td colspan="6" class="muted small">${rows.length - 600} more. Narrow the search to see them.</td></tr>` : '');
}
$('cards-filter').oninput = () => renderCards();
$('cards-table').onclick = (e) => { const row = e.target.closest('tr.card-row'); if (row && !e.target.closest('.tag')) openCardEditor(row.dataset.cardId, 'cards'); };
$('cards-table').onkeydown = (e) => { const row = e.target.closest?.('tr.card-row'); if (row && e.key === 'Enter') openCardEditor(row.dataset.cardId, 'cards'); };

// ---------- the card editor: one sheet, from the Cards tab or the pencil on a revealed card ----------
//
// Front, back, hint and grammar points, plus the stored explanation. Saving
// goes through PATCH /api/cards/:id, the same path the tutor's edit_card tool
// uses from the chat, so both leave the same trail on the card.

// A card changed (here or in a chat): update it everywhere the page holds it.
function applyCardLocally(card) {
  const i = state.cards.findIndex((c) => c.id === card.id);
  if (i >= 0) state.cards[i] = card; else state.cards.push(card);
  deckKey = '';
  if (state.current?.id === card.id) {
    const keep = state.current.lastChatId;
    state.current = card; card.lastChatId = keep;
    $('flash-tags').innerHTML = card.tags.map(gpill).join('') + originPill(card);
    $('flash-word').textContent = card.front;
    $('flash-back-text').textContent = card.back;
    $('flash-note').textContent = card.note || '';
    $('btn-copy-note').hidden = !card.note;
  }
  if (storyChat.card?.id === card.id) { storyChat.card = card; drawStoryChat(); }
  if (state.tab === 'cards') renderCards();
}
function removeCardLocally(cardId) {
  state.cards = state.cards.filter((c) => c.id !== cardId);
  deckKey = '';
  if (state.tab === 'cards') renderCards();
}

function openCardEditor(cardId, from = 'cards') {
  // cardId null: a blank sheet that adds a card (POST) instead of correcting one (PATCH).
  const fresh = !cardId;
  const card = fresh ? { front: '', back: '', note: '', tags: [], edits: [], source: 'hand' } : state.cards.find((c) => c.id === cardId);
  if (!card) return toast('That card is gone.');
  logUi('sheet_opened', { itemId: cardId || 'new', kind: fresh ? 'card_new' : 'card_editor', from });
  const picked = new Set(card.tags);
  openSheet((panel) => {
    const exp = card.explanation?.text || '';
    const edits = (card.edits || []).slice().reverse();
    const when = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    panel.setAttribute('aria-label', fresh ? 'New card' : 'Edit card');
    panel.innerHTML = `
      <div class="sheet-head">
        <h3>${fresh ? 'New card' : 'Edit card'}</h3>
        <div class="sheet-meta">${fresh ? 'Goes into your reviews like any other card' : esc(card.source)}${fresh ? '' : card.reviews ? ` · seen ${card.reviews}× · missed ${card.lapses || 0}×` : ' · not seen yet'}${card.practiceSetId ? ' · written by the tutor' : ''}</div>
        <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button>
      </div>
      <form class="sheet-body" id="edit-card-form">
        <label class="edit-field"><span class="sheet-label">Front <span>${esc(LANG().name)}</span></span><input type="text" id="ed-front" value="${esc(card.front)}" autocomplete="off" required></label>
        <label class="edit-field"><span class="sheet-label">Back <span>English</span></span><input type="text" id="ed-back" value="${esc(card.back)}" autocomplete="off" required></label>
        <label class="edit-field"><span class="sheet-label">Hint <span>optional, shown under the back</span></span><input type="text" id="ed-note" value="${esc(card.note || '')}" autocomplete="off" placeholder="e.g. u + accusative"></label>
        <div class="edit-field"><span class="sheet-label">Grammar points <span>${fresh ? 'up to three; leave them and the app guesses' : 'up to three, most central first'}</span></span>
          <div class="tag-pick" id="ed-tags" role="group" aria-label="Grammar points">${state.grammar.map((g) => `<button type="button" class="tag ${picked.has(g.id) ? 'on' : ''}" data-tag="${esc(g.id)}" aria-pressed="${picked.has(g.id)}" title="${esc(g.plain || g.rule)}">${esc(g.name)}</button>`).join('')}</div>
        </div>
        ${fresh ? '' : exp ? `<details class="edit-exp"><summary>The tutor's explanation${card.explanation.stale ? ' · will be rewritten next time the card comes up' : ''}</summary>
          <textarea id="ed-exp" rows="8">${esc(exp)}</textarea>
          <div class="row" style="margin-top:8px"><span class="muted small">Change the words above and leave this as it is, and the tutor rewrites it the next time the card comes up.</span><span class="grow"></span><button type="button" class="btn tiny ghost" id="ed-exp-clear">Clear it now</button></div></details>`
          : '<p class="muted small">No explanation stored yet. A new card gets one written as soon as it is added; an older one, the first time the answer is shown.</p>'}
        ${edits.length ? `<div class="edit-history"><div class="sheet-label">Corrections</div><ul>${edits.slice(0, 5).map((e) => `<li>${when(e.at)} · ${e.via === 'chat' ? 'in a chat' : 'by hand'}${e.reason ? ` · ${esc(e.reason)}` : ''}: ${Object.entries(e.before).filter(([k]) => k !== 'explanation').map(([k, v]) => `${k} was <s>${esc(Array.isArray(v) ? v.join(', ') : v || '(empty)')}</s>`).join(', ') || 'explanation'}</li>`).join('')}</ul></div>` : ''}
      </form>
      <div class="sheet-foot"><div class="sheet-actions">
        <button type="submit" form="edit-card-form" class="btn primary" id="ed-save">${fresh ? 'Add card' : 'Save'}</button>
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <span class="grow"></span>
        ${fresh ? '' : '<button type="button" class="btn ghost danger" id="ed-delete">Delete card</button>'}
      </div></div>`;
    $('ed-tags').onclick = (e) => {
      const b = e.target.closest('[data-tag]'); if (!b) return;
      const id = b.dataset.tag;
      if (picked.has(id)) picked.delete(id); else if (picked.size < 3) picked.add(id); else return toast('Three grammar points at most. Unpick one first.');
      b.classList.toggle('on', picked.has(id)); b.setAttribute('aria-pressed', String(picked.has(id)));
    };
    let clearExp = false;
    if (exp) $('ed-exp-clear').onclick = () => { clearExp = true; $('ed-exp').value = ''; $('ed-exp').placeholder = 'Cleared. The tutor writes a new one the next time the card comes up.'; };
    $('edit-card-form').onsubmit = async (e) => {
      e.preventDefault();
      const body = { front: $('ed-front').value, back: $('ed-back').value, note: $('ed-note').value, tags: [...picked] };
      if (exp) { const t = $('ed-exp').value.trim(); if (clearExp && !t) body.explanation = null; else if (t !== exp) body.explanation = t; }
      const btn = $('ed-save'); btn.disabled = true; btn.textContent = fresh ? 'Adding…' : 'Saving…';
      try {
        if (fresh) {
          const r = await api('/api/cards', { method: 'POST', body });
          applyCardLocally(r.card);
          closeSheet();
          // The table shows the first 600 of the deck; the new card is last, so find it for her.
          if (state.tab === 'cards') { $('cards-filter').value = r.card.front; renderCards(); }
          toast(`Added "${r.card.front}". It will come up in your reviews.`);
          refreshStats();
        } else {
          const r = await api(`/api/cards/${encodeURIComponent(card.id)}`, { method: 'PATCH', body });
          applyCardLocally(r.card);
          closeSheet();
          toast(r.changed.length ? `Saved: ${r.changed.join(', ')} changed.` : 'Nothing changed.');
        }
      } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = fresh ? 'Add card' : 'Save'; }
    };
    if (!fresh) $('ed-delete').onclick = async () => {
      if (!llConfirm(`Delete "${card.front}" from the deck? Its review history stays in the log.`)) return;
      try {
        await api(`/api/cards/${encodeURIComponent(card.id)}`, { method: 'DELETE' });
        removeCardLocally(card.id);
        closeSheet();
        toast('Card deleted.');
        if (state.current?.id === card.id) { state.current = null; if (state.tab === 'review') await nextCard(); }
        refreshStats();
      } catch (err) { toast(err.message); }
    };
    $('ed-front').focus();
  });
}

$('btn-edit-card').onclick = (e) => { e.stopPropagation(); if (state.current) openCardEditor(state.current.id, 'review'); };
$('btn-new-card').onclick = () => openCardEditor(null, 'cards');

// Importing. A paste or a file (an Anki "Notes in Plain Text" export, a
// DuoCards CSV, plain front,back lines) is parsed on the server first without
// being saved: how many are new, how many she already has, the first few, and
// whether the export runs English-first. A short clean paste goes straight in;
// anything with duplicates, a file, or a likely swap waits for her to confirm.
const imp = { text: '', file: null, preview: null };
const importText = () => (imp.file ? imp.text : $('import-text').value);
const FORMAT_NAME = { anki: 'an Anki export', duocards: 'a DuoCards export', plain: 'a pasted list' };

function hideImportPreview() { $('import-preview').hidden = true; imp.preview = null; }

function showImportPreview(p) {
  imp.preview = p;
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const parts = [`${FORMAT_NAME[p.format] || 'a file'} with ${n(p.total, 'card', 'cards')}`];
  parts.push(p.fresh ? `<b>${n(p.fresh, 'is new', 'are new')}</b>` : '<b>none are new</b>');
  if (p.duplicates) parts.push(`${n(p.duplicates, 'you already have', 'you already have')}${p.duplicateSample.length ? ` <span class="muted">(${p.duplicateSample.map(esc).join(', ')}${p.duplicates > p.duplicateSample.length ? ', …' : ''})</span>` : ''}`);
  $('import-summary').innerHTML = `This looks like ${parts[0]}: ${parts.slice(1).join(', ')}.`;
  $('import-sample').innerHTML = p.sample.length
    ? `<tr><th>Front</th><th>Back</th><th>Note</th></tr>${p.sample.map((c) => `<tr><td>${esc(c.front)}</td><td>${esc(c.back)}</td><td class="muted">${esc(c.note)}</td></tr>`).join('')}${p.fresh > p.sample.length ? `<tr><td colspan="3" class="muted small">and ${p.fresh - p.sample.length} more</td></tr>` : ''}`
    : '';
  $('import-swap-hint').textContent = p.suggestSwap ? `— this file seems to run English → ${LANG().name}; tick to turn it round` : '';
  $('btn-import-confirm').textContent = p.fresh ? `Add ${n(p.fresh, 'card', 'cards')}` : 'Nothing to add';
  $('btn-import-confirm').disabled = !p.fresh;
  $('import-preview').hidden = false;
}

async function previewImport() {
  const text = importText();
  if (!text.trim()) return null;
  $('import-status').textContent = 'Reading…';
  const p = await api('/api/import/preview', { method: 'POST', body: { text, swap: $('import-swap').checked } });
  $('import-status').textContent = '';
  return p;
}

async function runImport() {
  const text = importText();
  const r = await withBusy('Importing cards', PLAN.import, () => api('/api/import', { method: 'POST', body: { text, swap: $('import-swap').checked } }));
  $('import-status').textContent = `Added ${r.added} cards${r.skipped ? `, skipped ${r.skipped} you already had` : ''}.${r.warning ? ' ' + r.warning : ''}`;
  $('import-text').value = '';
  clearImportFile();
  hideImportPreview();
  $('import-swap').checked = false;
  state.current = null;
  await refresh();
}

function clearImportFile() {
  imp.file = null; imp.text = '';
  $('import-file').value = '';
  $('import-file-chip').hidden = true;
}

$('import-file').onchange = async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    imp.text = await file.text();
    imp.file = file.name;
    $('import-file-name').textContent = file.name;
    $('import-file-chip').hidden = false;
    $('import-swap').checked = false;
    showImportPreview(await previewImport());
  } catch (err) { $('import-status').textContent = err.message; clearImportFile(); }
};
$('import-file-clear').onclick = () => { clearImportFile(); hideImportPreview(); $('import-status').textContent = ''; };
$('import-text').oninput = () => { if (!imp.file) hideImportPreview(); };

$('import-form').onsubmit = async (e) => {
  e.preventDefault();
  if (!importText().trim()) return;
  try {
    const p = await previewImport();
    const simple = p.format === 'plain' && !imp.file && !p.duplicates && !p.suggestSwap && p.fresh <= 10;
    if (simple) await runImport(); else showImportPreview(p);
  } catch (err) { $('import-status').textContent = err.message; }
};
$('btn-import-confirm').onclick = async () => {
  try { await runImport(); } catch (err) { $('import-status').textContent = err.message; }
};
$('btn-import-cancel').onclick = () => { hideImportPreview(); $('import-status').textContent = ''; };
$('import-swap').onchange = async () => {
  if (!imp.preview) return;
  try { showImportPreview(await previewImport()); } catch (err) { $('import-status').textContent = err.message; }
};

$('btn-deck-import').onclick = async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  $('import-status').textContent = 'Importing and tagging…';
  try {
    const r = await withBusy('Importing a deck', PLAN.import, () => api('/api/import/deck', { method: 'POST', body: { name: $('deck-select').value } }));
    $('import-status').textContent = `Added ${r.added} cards${r.skipped ? `, skipped ${r.skipped} duplicates` : ''}.${r.warning ? ' ' + r.warning : ''}`;
    state.current = null;
    await refresh();
  } catch (err) { $('import-status').textContent = err.message; }
  btn.disabled = false;
};

$('btn-retag').onclick = async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  try { const r = await withBusy('Re-tagging with the model', PLAN.retag, () => api('/api/retag', { method: 'POST' })); toast(`Re-tagged ${r.retagged} cards.`); await refresh(); }
  catch (err) { toast(err.message); }
  btn.disabled = false;
};

$('btn-reset').onclick = async () => {
  if (!llConfirm('Delete all cards, beliefs, practice, and the event log?')) return;
  await withBusy('Resetting', ['Deleting everything…'], () => api('/api/reset', { method: 'POST' }));
  state.current = null;
  await refresh();
};

// ---------- log ----------

async function renderLog() {
  const rows = await api('/api/log?limit=300');
  const t = $('log-table');
  if (!rows.length) { t.innerHTML = '<tr><td class="muted">Empty.</td></tr>'; return; }
  t.innerHTML = '<tr><th>When</th><th>Event</th><th>Detail</th></tr>' + rows.map((r) => {
    const { ts, type, ...rest } = r;
    return `<tr><td class="mono">${new Date(ts).toLocaleString()}</td><td><span class="tag">${esc(type)}</span></td><td class="small">${esc(JSON.stringify(rest))}</td></tr>`;
  }).join('');
}

// ---------- light / dark ----------
//
// Light for everyone by default. The button flips this device to dark and
// remembers it; index.html applies the choice before first paint.
$('btn-theme').onclick = () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  if (dark) document.documentElement.dataset.theme = 'dark'; else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('ll-theme', dark ? 'dark' : 'light'); } catch {}
};

// ---------- boot ----------

(async () => {
  // A link to one card (?card=<id>, as copied from the address bar or the
  // card's "link" button): deal that card, revealed, over whatever the tab
  // opened with. Read before the tab renders, since the chooser clears the URL.
  linkedCardId = new URLSearchParams(location.search).get('card') || null;
  if (linkedCardId && location.hash && location.hash !== '#review') llReplaceState(null, '', `${location.pathname}${location.search}#review`);
  await refresh();
  setTab(linkedCardId ? 'review' : location.hash.slice(1) || 'review');
})();


// ---------- exercises: new kinds of practice she asked for in a sentence ----------
//
// An exercise (a "plugin" in lib/plugins.js) is a page the tutor built from a
// plan she approved. It runs in a sealed frame: no network, no access to this
// page, only a snapshot of her own data and LL.send() to report what she did.
// Kept exercises appear as review modes. Answers given inside one count
// toward her notes like any review; answers in a preview do not.

const chatExerciseNote = (ex) => `<div class="msg-drafted">Exercise drafted: <b>${esc(ex.title)}</b> · <a href="#exercises">the plan is on the Exercises tab</a></div>`;
// The plan arrives as lines starting with "- "; older specs are one paragraph.
const specLines = (t) => String(t || '').split('\n').map((l) => l.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);
const specHtml = (t) => { const ls = specLines(t); return ls.length > 1 ? `<ul>${ls.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : esc(ls[0] || ''); };
const firstSentence = (t) => { const first = specLines(t)[0] || ''; const m = first.match(/^.*?[.!?](?=\s|$)/); return (m ? m[0] : first).trim(); };
const keptPlugins = () => state.plugins.filter((p) => p.status === 'kept' && p.built);
const pluginModes = () => keptPlugins().map((p) => ({ id: `plugin:${p.id}`, name: p.title, blurb: firstSentence(p.spec), plugin: p.id }));

function pluginSrcdoc(id, html, data) {
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<style>body{margin:0;padding:14px 16px;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:15px;color:#273041;background:transparent}</style>
</head><body>
<script id="ll-data" type="application/json">${json}<\/script>
<script>
  window.LL = { send: (ev) => parent.postMessage({ t: 'llp', id: '${id}', ev: ev }, '*') };
  const _post = () => parent.postMessage({ t: 'llh', id: '${id}', h: document.documentElement.scrollHeight }, '*');
  new ResizeObserver(_post).observe(document.body);
  addEventListener('load', _post);
<\/script>
${html}
</body></html>`;
}

// Messages out of a frame: a height, or a typed event. Only a frame this page
// created is listened to, and only the live one on Review is counted.
window.addEventListener('message', async (e) => {
  const d = e.data;
  if (!d || (d.t !== 'llp' && d.t !== 'llh')) return;
  const frame = [...document.querySelectorAll('iframe[data-ex], #plugin-frame')].find((f) => f.contentWindow === e.source);
  if (!frame) return;
  const id = frame.id === 'plugin-frame' ? pluginLive : frame.dataset.ex;
  if (!id || String(d.id) !== id) return;
  if (d.t === 'llh') { frame.style.height = Math.max(240, Math.min(900, Number(d.h) || 0)) + 'px'; return; }
  if (frame.id !== 'plugin-frame') return;
  const ev = d.ev && typeof d.ev === 'object' ? d.ev : {};
  try {
    const r = await api(`/api/plugins/${id}/event`, { method: 'POST', body: ev });
    // She answered about one of her cards: the chat opens beside the exercise, on that card, as it would after a reveal.
    if (ev.type === 'answer' && typeof ev.cardId === 'string') pluginChatFor(id, ev.cardId, !!ev.correct);
    if (ev.type === 'done') toast(`${Number(ev.got) || 0} of ${Number(ev.total) || 0}. Counted toward your notes.`);
    if (ev.type === 'note') toast('Noted. The tutor will see it in the log.');
    if (r.stats) { state.stats = r.stats; renderStats(); }
    if (r.inferred?.length || r.resolved?.length) { api('/api/state').then((s) => { state.beliefs = s.beliefs; state.practice = s.practice; queueAsks(); }).catch(() => {}); }
  } catch {}
});

let pluginLive = null;   // the exercise open on Review, whose answers count

// The chat beside a running exercise: about the card she just answered in it,
// with her last chat on that card above and the explanation first, exactly as
// on a revealed card. Another answer moves it to that card; the chat in
// progress is filed first. The deck stays hidden, so nothing here grades.
let pluginChatCard = null;
async function pluginChatFor(pluginId, cardId, correct) {
  if (pluginLive !== pluginId || !state.cards.some((c) => c.id === cardId)) return;
  if (pluginChatCard === cardId && !$('chat-box').hidden) return;
  pluginChatCard = cardId;
  fileChatQuietly();
  try {
    const { card, lastChatId } = await api(`/api/cards/${encodeURIComponent(cardId)}`);
    if (pluginLive !== pluginId || pluginChatCard !== cardId) return;
    resetChat();
    card.lastChatId = lastChatId || null;
    state.current = card;
    $('chat-title').textContent = `Ask about "${card.front}"`;
    $('chat-hint').textContent = `${correct ? 'Right' : 'Missed'} in the exercise · ${card.front} = ${card.back}. Follow-ups, or anything else.`;
    $('chat-box').hidden = false;
    loadPrior(card);
    await loadExplanation(card.id);
  } catch (err) { toast(err.message); }
}
function hidePlugin() { pluginLive = null; pluginChatCard = null; const h = $('plugin-host'); if (!h.hidden) { h.hidden = true; $('plugin-frame-wrap').innerHTML = ''; } }

async function showPlugin(id) {
  const p = state.plugins.find((x) => x.id === id);
  if (!p || p.status !== 'kept') { state.mode = null; try { sessionStorage.removeItem('ll-mode'); } catch {} return showChooser(); }
  if (pluginLive === id && $('plugin-frame-wrap').firstChild) return;   // already open; the page re-rendering must not restart her round
  state.current = null; state.asking = null; pluginChatCard = null;
  resetChat();
  $('deck').hidden = true;
  for (const el of ['actions-front', 'actions-back', 'gesture-hint', 'explanation', 'diagnosis-box', 'chat-box']) $(el).hidden = true;
  const host = $('plugin-host');
  host.hidden = false;
  $('plugin-title').textContent = p.title;
  $('plugin-foot').textContent = 'Loading…';
  pluginLive = id;
  try {
    const r = await api(`/api/plugins/${id}/run`);
    if (pluginLive !== id) return;
    // A fresh element every time: an iframe that first loaded while its host was hidden never paints its content.
    $('plugin-frame-wrap').innerHTML = '';
    const frame = document.createElement('iframe');
    frame.id = 'plugin-frame'; frame.className = 'plugin-frame'; frame.title = p.title;
    frame.setAttribute('sandbox', 'allow-scripts');
    $('plugin-frame-wrap').appendChild(frame);
    frame.srcdoc = pluginSrcdoc(id, r.html, r.data);
    $('plugin-foot').textContent = 'Answers here count toward your notes, like any review. After each one, the chat opens on that card.';
  } catch (err) { $('plugin-foot').textContent = err.message; }
  $('btn-plugin-change').onclick = () => { location.hash = '#exercises'; setTimeout(() => exOpenChange(id), 80); };
}

// ---- the Exercises tab ----

const EX_CHIP = { spec: 'Plan', building: 'Building…', preview: 'Try it', kept: 'Kept', declined: 'Not buildable' };
const exBusy = {};   // pluginId -> what is happening to it right now
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function exCardHtml(p) {
  const busy = exBusy[p.id];
  const chip = busy ? busy : EX_CHIP[p.status] || p.status;
  const actions = busy ? '' : {
    spec: `<button type="button" class="btn primary" data-ex-act="build">Build it</button><button type="button" class="btn" data-ex-act="change">Change the plan…</button><button type="button" class="btn ghost danger" data-ex-act="discard">Discard</button>`,
    preview: `<button type="button" class="btn good" data-ex-act="keep">Keep it</button><button type="button" class="btn" data-ex-act="change">Change & rebuild…</button><button type="button" class="btn ghost danger" data-ex-act="discard">Discard</button>`,
    kept: `<button type="button" class="btn primary" data-ex-act="open">Open</button><button type="button" class="btn" data-ex-act="change">Change & rebuild…</button>${p.publishedId ? '<span class="ex-chip">Shared</span>' : '<button type="button" class="btn ghost" data-ex-act="publish">Share</button>'}<button type="button" class="btn ghost danger" data-ex-act="discard">Remove</button>`,
    declined: `<button type="button" class="btn" data-ex-act="change">Ask differently…</button><button type="button" class="btn ghost danger" data-ex-act="discard">Discard</button>`,
  }[p.status] || '';
  const changeLabel = p.status === 'spec' || p.status === 'declined' ? 'What should be different? The plan is rewritten with your correction.' : 'What should be different? The plan is rewritten and the exercise rebuilt; the old version is kept in the log.';
  return `<div class="ex-card ${esc(p.status)}" data-ex-id="${esc(p.id)}">
    <div class="ex-top"><span class="ex-title">${esc(p.title)}</span><span class="ex-chip">${esc(chip)}</span></div>
    <div class="ex-req">“${esc(p.request)}”</div>
    ${p.spec ? `<div class="ex-spec">${specHtml(p.spec)}</div>` : ''}
    ${p.status === 'declined' || p.status === 'spec' ? `<div class="ex-reply">${esc(p.reply)}</div>` : ''}
    ${p.concepts?.length ? `<div class="ex-concepts">${p.concepts.map(gpill).join('')}</div>` : ''}
    ${p.status === 'preview' && !busy ? `<iframe class="ex-frame" sandbox="allow-scripts" data-ex="${esc(p.id)}" title="${esc(p.title)} preview"></iframe><div class="ex-meta">A preview on your real cards. Answers here are not counted until you keep it.</div>` : ''}
    ${busy ? `<div class="ex-busy">${esc(busy)}</div>` : p.status === 'building' ? `<div class="ex-busy">Building since ${esc(clock(p.buildStartedAt))}. It will appear here when it is done.</div>` : ''}
    ${p.buildError && !busy && p.status !== 'building' ? `<div class="ex-reply">${esc(p.buildError)}</div>` : ''}
    <div class="ex-actions">${actions}</div>
    <div class="ex-change" data-ex-change hidden><textarea rows="2" placeholder="${esc(changeLabel)}"></textarea><div class="row"><button type="button" class="btn primary tiny" data-ex-act="send-change">Send</button><button type="button" class="btn ghost tiny" data-ex-act="cancel-change">Cancel</button></div></div>
    <div class="ex-meta">${p.built ? `version ${p.version + 1}` : 'not built yet'}${p.uses ? ` · opened ${p.uses}×` : ''}${p.source === 'adopted' ? ' · adopted from the library' : ''}</div>
  </div>`;
}

function exLibraryHtml(e) {
  const state_ = e.mine ? 'Yours' : e.adopted ? 'In your exercises' : '';
  return `<div class="ex-card library" data-lib-id="${esc(e.id)}">
    <div class="ex-top"><span class="ex-title">${esc(e.title)}</span><span class="ex-chip">${esc(state_ || `${e.adopters} adopted`)}</span></div>
    <div class="ex-req">by ${esc(e.author)}</div>
    <div class="ex-spec">${specHtml(e.spec)}</div>
    ${e.concepts?.length ? `<div class="ex-concepts">${e.concepts.map(gpill).join('')}</div>` : ''}
    <div class="ex-actions">${e.mine || e.adopted ? '' : '<button type="button" class="btn primary" data-lib-act="adopt">Adopt it</button>'}</div>
  </div>`;
}

// A build this page is not waiting on (started on another device, or one
// whose request dropped while the server carried on) is still "building":
// look again every few seconds and redraw when it lands or is given up on.
let exWatchTimer = null;
function exWatch() {
  clearTimeout(exWatchTimer);
  const waiting = state.plugins.filter((p) => p.status === 'building' && !exBusy[p.id]);
  if (!waiting.length || state.tab !== 'exercises') return;
  exWatchTimer = setTimeout(async () => {
    try {
      const r = await api('/api/plugins');
      if (waiting.some((w) => (r.plugins || []).find((p) => p.id === w.id)?.status !== 'building')) return renderExercises();
    } catch {}
    exWatch();
  }, 5000);
}

async function renderExercises() {
  try { const r = await api('/api/plugins'); state.plugins = r.plugins || []; state.library = r.library || []; } catch {}
  const grid = $('ex-grid');
  const items = state.plugins.filter((p) => p.status !== 'discarded');
  grid.innerHTML = items.length ? items.map(exCardHtml).join('') : '<p class="muted ex-empty">Nothing yet. Describe an exercise above, or ask for one in any card chat.</p>';
  grid.querySelectorAll('[data-ex-act]').forEach((btn) => { btn.onclick = () => exAction(btn.closest('.ex-card').dataset.exId, btn.dataset.exAct, btn); });
  for (const p of items.filter((x) => x.status === 'preview' && !exBusy[x.id])) {
    const f = grid.querySelector(`iframe[data-ex="${CSS.escape(p.id)}"]`);
    if (f) api(`/api/plugins/${p.id}/run?preview=1`).then((r) => { f.srcdoc = pluginSrcdoc(p.id, r.html, r.data); }).catch(() => {});
  }
  const lib = $('ex-library');
  lib.innerHTML = state.library.length ? state.library.map(exLibraryHtml).join('') : '<p class="muted ex-empty">Nothing shared yet. Keep an exercise and press Share.</p>';
  lib.querySelectorAll('[data-lib-act]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try { await api(`/api/plugins/library/${btn.closest('.ex-card').dataset.libId}/adopt`, { method: 'POST' }); toast('Adopted. It is in your exercises and on Review.'); await renderExercises(); }
      catch (e) { toast(e.message); btn.disabled = false; }
    };
  });
  exWatch();
}

function exOpenChange(id) {
  const card = document.querySelector(`.ex-card[data-ex-id="${CSS.escape(id)}"]`);
  if (!card) return;
  const box = card.querySelector('[data-ex-change]');
  box.hidden = false;
  box.querySelector('textarea').focus();
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function exAction(id, act, btn) {
  const card = btn.closest('.ex-card');
  if (act === 'change') return exOpenChange(id);
  if (act === 'cancel-change') { card.querySelector('[data-ex-change]').hidden = true; return; }
  if (act === 'open') { state.mode = `plugin:${id}`; try { sessionStorage.setItem('ll-mode', state.mode); } catch {} logUi('mode_chosen', { mode: state.mode, via: 'exercises' }); location.hash = '#review'; return; }
  const p = state.plugins.find((x) => x.id === id);
  const run = async (label, fn, done) => {
    exBusy[id] = label;
    await renderExercises();
    const started = Date.now();
    const tick = setInterval(() => { const el = document.querySelector(`.ex-card[data-ex-id="${CSS.escape(id)}"] .ex-busy`); if (el) el.textContent = `${label} ${Math.round((Date.now() - started) / 1000)}s`; }, 1000);
    try { await fn(); if (done) toast(done); }
    catch (e) { toast(e.message); }
    finally { clearInterval(tick); delete exBusy[id]; await renderExercises(); }
  };
  if (act === 'build') return run('Building. Usually about a minute.', () => api(`/api/plugins/${id}/build`, { method: 'POST' }), 'Built. Try it below.');
  if (act === 'keep') return run('Keeping…', () => api(`/api/plugins/${id}/keep`, { method: 'POST' }), 'Kept. It is now a way to review.');
  if (act === 'publish') return run('Sharing…', () => api(`/api/plugins/${id}/publish`, { method: 'POST' }), 'Shared to the library.');
  if (act === 'discard') {
    if (!btn.classList.contains('armed')) { btn.classList.add('armed'); btn.textContent = p?.status === 'kept' ? 'Remove?' : 'Discard?'; setTimeout(() => { if (btn.isConnected) { btn.classList.remove('armed'); btn.textContent = p?.status === 'kept' ? 'Remove' : 'Discard'; } }, 4000); return; }
    return run('Removing…', () => api(`/api/plugins/${id}/discard`, { method: 'POST' }).then(() => { if (state.mode === `plugin:${id}`) state.mode = null; }));
  }
  if (act === 'send-change') {
    const feedback = card.querySelector('[data-ex-change] textarea').value.trim();
    if (!feedback) return;
    const rebuild = p && (p.status === 'preview' || p.status === 'kept');
    return run(rebuild ? 'Rewriting the plan and rebuilding. Usually about a minute.' : 'Rewriting the plan. About 10 seconds.',
      () => api(`/api/plugins/${id}/${rebuild ? 'revise' : 'spec'}`, { method: 'POST', body: { feedback } }), rebuild ? 'Rebuilt.' : 'Plan rewritten.');
  }
}

$('ex-form').onsubmit = async (e) => {
  e.preventDefault();
  const input = $('ex-input'), btn = $('btn-ex-ask'), status = $('ex-status');
  const text = input.value.trim();
  if (text.length < 8) { toast('Say a little more about the exercise you want.'); return; }
  btn.disabled = true; input.disabled = true;
  const started = Date.now();
  status.textContent = 'Drafting a plan. About 10 seconds.';
  const tick = setInterval(() => { status.textContent = `Drafting a plan… ${Math.round((Date.now() - started) / 1000)}s`; }, 1000);
  try {
    const p = await api('/api/plugins', { method: 'POST', body: { text } });
    input.value = '';
    toast(p.status === 'declined' ? 'That one cannot be built here. See why below.' : 'Plan drafted. Read it, correct it, or build it.');
    await renderExercises();
  } catch (err) { toast(err.message); }
  clearInterval(tick);
  status.textContent = '';
  btn.disabled = false; input.disabled = false;
};


// ---------- songs: lyrics she pastes, one card per word, walked in the order they are sung ----------
//
// A song (lib/songs.js) is a list of distinct lines in first-appearance order (a chorus is one set of cards),
// each pointing at a card: the deck's own card when the word was already
// there, otherwise one the tutor glossed for this line. Each ready song is a
// review mode (song:<id>): the cards come in sung order, once each per pass,
// and the pass ends with a score.

const readySongs = () => state.songs.filter((s) => s.status === 'ready');
// unit: 'line' (one card per line), or 'word' for a song made before lines, which still walks word by word.
const songUnits = (s, n = s.items.length) => `${n} ${s.unit === 'word' ? (n === 1 ? 'word' : 'words') : (n === 1 ? 'line' : 'lines')}`;
const songModes = () => readySongs().map((s) => ({ id: `song:${s.id}`, name: `♪ ${s.title}`, blurb: `${s.artist ? s.artist + ' · ' : ''}${songUnits(s)}, in the order they are sung${s.lang === 'en' ? `, each in ${LANG().name}` : ''}.`, song: s.id }));
const cardById = (id) => state.cards.find((c) => c.id === id);

// How the song is going: lines she has got right on her last try, and ones she missed.
function songProgress(song) {
  const cards = song.items.map((w) => cardById(w.cardId)).filter(Boolean);
  return { n: song.items.length, got: cards.filter((c) => c.lastResult === 'got').length, missed: cards.filter((c) => c.lastResult === 'missed').length, seen: cards.filter((c) => c.reviews).length };
}
function songCount(id) {
  const s = state.songs.find((x) => x.id === id);
  if (!s || s.status !== 'ready') return { n: 0, text: 'not ready' };
  const p = songProgress(s);
  return { n: p.n, text: songUnits(s) + (p.seen ? ` · ${p.got} right so far` : '') };
}
// Where the card on the table sits in the song being walked, or null outside a song.
function songPosition(card) {
  if (!state.songRun || state.focusSet || !card) return null;
  const s = state.songs.find((x) => x.id === state.songRun.songId);
  const i = s ? s.items.findIndex((w) => w.cardId === card.id) : -1;
  return i < 0 ? null : { i: i + 1, n: s.items.length, song: s };
}

function renderSongStrip() {
  const el = $('song-strip');
  const s = state.songRun && !state.focusSet && state.mode === `song:${state.songRun.songId}` ? state.songs.find((x) => x.id === state.songRun.songId) : null;
  el.hidden = !s;
  if (!s) return;
  const graded = Object.keys(state.songRun.graded).length;
  const got = Object.values(state.songRun.graded).filter((r) => r === 'got').length;
  el.innerHTML = `<span>♪</span><span class="grow"><b>${esc(s.title)}</b>${s.artist ? ` · ${esc(s.artist)}` : ''}</span><span class="song-pos">${graded} of ${s.items.length} graded${graded ? ` · ${got} right` : ''}</span><button type="button" class="btn tiny" id="btn-song-restart">Start over</button>`;
  $('btn-song-restart').onclick = async () => {
    if (grading) return;
    state.songRun = { songId: s.id, graded: {} };
    state.current = null;
    fileChatQuietly();
    await nextCard();
  };
}

// Every word graded this pass: the score, and whether to go round again.
function showSongDone(song) {
  const run = state.songRun;
  const ids = song.items.map((w) => w.cardId);
  const got = ids.filter((id) => run.graded[id] === 'got').length;
  const missed = ids.filter((id) => run.graded[id] === 'missed');
  state.current = null; state.asking = null;
  $('flash').hidden = true;
  for (const id of ['actions-front', 'actions-back', 'gesture-hint', 'explanation', 'diagnosis-box', 'chat-box']) $(id).hidden = true;
  const card = $('flash-ask');
  card.hidden = false;
  card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
  $('ask-label').textContent = `♪ ${song.title}`;
  $('ask-body').innerHTML = `<div class="ask-q"><b>${got} of ${ids.length}</b> ${song.unit === 'word' ? 'words' : 'lines'} right, first to last.</div><div class="muted small">${missed.length ? (missed.length === 1 ? 'The one you missed comes back sooner on its own, and under Recently missed.' : `The ${missed.length} you missed come back sooner on their own, and under Recently missed.`) : 'Every word of it. The cards stay in your deck and come round as they are due.'}</div>`;
  $('ask-actions').innerHTML = `${missed.length ? '<button type="button" class="btn primary" data-go="missed">Just the ones I missed</button>' : ''}<button type="button" class="btn ${missed.length ? '' : 'primary'}" data-go="again">Go again</button><button type="button" class="btn ghost" data-go="songs">All songs</button>`;
  card.querySelectorAll('[data-go]').forEach((btn) => {
    btn.onclick = async () => {
      const go = btn.dataset.go;
      if (go === 'songs') { card.hidden = true; location.hash = '#songs'; return; }
      // "Just the missed ones": the right answers stay graded, so only the misses come round.
      state.songRun = { songId: song.id, graded: go === 'missed' ? Object.fromEntries(Object.entries(run.graded).filter(([, r]) => r === 'got')) : {} };
      renderSongStrip();
      await nextCard();
    };
  });
  renderSongStrip();
  logUi('song_finished', { songId: song.id, got, total: ids.length });
}

// ---- the Songs tab ----

// The lyrics with each card's line coloured by her last result; a repeated line (the chorus) is the same card each time.
function songLinesHtml(song) {
  const lineKey = (l) => l.toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const byCard = new Map(song.items.map((w) => [w.key, cardById(w.cardId)]));
  if (song.unit !== 'word') return song.lines.map((line) => {
    const c = byCard.get(lineKey(line));
    if (!c) return `<span class="lw skip">${esc(line)}</span>`;
    const cls = c.lastResult === 'got' ? ' got' : c.lastResult === 'missed' ? ' missed' : '';
    return `<span class="lw deckword${cls}" data-card="${esc(c.id)}" title="${esc(c.back)}">${esc(line)}</span>`;
  }).join('\n');
  return song.lines.map((line) => esc(line).replace(/[\p{L}\p{N}'’-]+/gu, (tok) => {
    const key = tok.replace(/[’‘]/g, "'").replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '').toLowerCase();
    const c = byCard.get(key);
    if (!c) return tok;
    const cls = c.lastResult === 'got' ? ' got' : c.lastResult === 'missed' ? ' missed' : '';
    return `<span class="lw deckword${cls}" data-card="${esc(c.id)}" title="${esc(c.back)}">${tok}</span>`;
  })).join('\n');
}

function songCardHtml(s) {
  const p = songProgress(s);
  const ready = s.status === 'ready';
  const pct = p.n ? Math.round((p.got / p.n) * 100) : 0;
  return `<div class="song-card ${esc(s.status)}" data-song-id="${esc(s.id)}">
    <div class="ex-top"><span class="song-title"><i>♪</i>${esc(s.title)}</span><span class="ex-chip ${ready ? 'ready' : ''}">${ready ? 'Ready' : 'Not glossed yet'}</span></div>
    <div class="song-artist">${s.artist ? `${esc(s.artist)} · ` : ''}${s.lang === 'en' ? `English song: the ${LANG().name} ${s.unit === 'word' ? 'word' : 'line'} on the front, the English one as sung on the back` : `${LANG().name} song`}</div>
    ${ready ? `<div class="song-prog"><span>${songUnits(s)}${s.unit === 'word' ? ` · ${s.lines.length} lines` : s.lines.length > p.n ? ` · ${s.lines.length} sung, repeats once` : ''}${s.reused ? ` · ${s.reused} already in your deck` : ''}${s.skipped?.length ? ` · no card for ${s.skipped.join(', ')}` : ''}${p.seen ? ` · ${p.got} right, ${p.missed} missed, ${p.n - p.seen} not seen yet` : ' · not started'}</span><div class="song-bar"><i style="width:${pct}%"></i></div></div>`
      : `<div class="song-err">${esc(s.error ? `Couldn't translate the lines: ${s.error}` : 'Translating the lines…')}</div>`}
    <details class="song-lyrics"><summary>Lyrics${ready && p.seen ? ` · green you got, orange you missed; click a ${s.unit === 'word' ? 'word' : 'line'} to open its card` : ''}</summary><div class="song-lines">${ready ? songLinesHtml(s) : esc(s.lines.join('\n'))}</div></details>
    <div class="ex-actions">${ready
      ? '<button type="button" class="btn primary" data-song-act="review">Review this song</button>'
      : '<button type="button" class="btn primary" data-song-act="build">Try again</button>'}<button type="button" class="btn ghost danger" data-song-act="remove">Remove</button></div>
  </div>`;
}

async function renderSongs() {
  try { const r = await api('/api/songs'); state.songs = r.songs || []; } catch {}
  const grid = $('song-grid');
  grid.innerHTML = state.songs.length ? state.songs.map(songCardHtml).join('') : '<p class="muted song-empty">No songs yet. Paste the words of one above.</p>';
  grid.querySelectorAll('[data-song-act]').forEach((btn) => { btn.onclick = () => songAction(btn.closest('.song-card').dataset.songId, btn.dataset.songAct, btn); });
}

async function songAction(id, act, btn) {
  if (act === 'review') {
    state.mode = `song:${id}`;
    state.songRun = { songId: id, graded: {} };
    try { sessionStorage.setItem('ll-mode', state.mode); } catch {}
    logUi('mode_chosen', { mode: state.mode, via: 'songs' });
    leaveSet(); state.current = null; state.asking = null;
    location.hash = '#review';
    return;
  }
  if (act === 'remove') {
    if (!btn.classList.contains('armed')) { btn.classList.add('armed'); btn.textContent = 'Remove it and its unreviewed cards?'; setTimeout(() => { if (btn.isConnected) { btn.classList.remove('armed'); btn.textContent = 'Remove'; } }, 4000); return; }
    btn.disabled = true;
    try {
      const r = await api(`/api/songs/${id}`, { method: 'DELETE' });
      if (state.mode === `song:${id}`) { state.mode = null; state.songRun = null; try { sessionStorage.removeItem('ll-mode'); } catch {} }
      toast(r.cardsRemoved ? `Removed, with ${r.cardsRemoved} ${r.cardsRemoved === 1 ? 'card' : 'cards'} you had not reviewed yet.` : 'Removed. Its cards stay in your deck.');
      await refresh();
    } catch (e) { toast(e.message); btn.disabled = false; }
    return;
  }
  if (act === 'build') {
    btn.disabled = true;
    busy.start('Translating the lines…', ['Reading the lyrics', 'Translating each line, with the whole song for context', 'Making the cards']);
    try {
      const r = await api(`/api/songs/${id}/build`, { method: 'POST' });
      toast(r.error ? `Still couldn't: ${r.error}` : 'Ready. It is on the Review tab.');
      await refresh();
    } catch (e) { toast(e.message); }
    finally { busy.done(); }
  }
}

$('song-form').onsubmit = async (e) => {
  e.preventDefault();
  const title = $('song-title').value.trim(), artist = $('song-artist').value.trim(), lyrics = $('song-lyrics').value.trim(), lang = $('song-lang').value;
  if (!lyrics) { toast('Paste the lyrics first.'); $('song-lyrics').focus(); return; }
  const btn = $('btn-song-add');
  btn.disabled = true;
  busy.start('Making the cards…', ['Reading the lyrics', 'Translating each line, with the whole song for context', 'Making the cards']);
  try {
    const r = await api('/api/songs', { method: 'POST', body: { title, artist, lyrics, lang } });
    $('song-title').value = ''; $('song-artist').value = ''; $('song-lyrics').value = ''; $('song-lang').value = '';
    toast(r.error ? `Saved, but the lines could not be translated: ${r.error}` : `${songUnits(r.song)}, ${r.song.created} new cards. Find it on the Review tab.`);
    await refresh();
  } catch (err) { toast(err.message); }
  finally { busy.done(); btn.disabled = false; }
};

// ---- The "You" sheet of a hosted copy is in hosted/ui.js. ----
