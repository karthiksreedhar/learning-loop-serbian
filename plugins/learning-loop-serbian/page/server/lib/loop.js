// lib/loop.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/loop.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const { structured } = require('./llm');
const grammar = require('./grammar');
const language = require('./language');
const L = () => language.current();
const store = require('./store');
const cards = require('./cards');
const explain = require('./explain');
const later = require('./later');
const touch = require('./touch');

// ---------- diagnosis ----------

const diagnoseSchema = () => ({
  type: 'object',
  additionalProperties: false,
  required: ['action', 'question', 'options', 'grammar_point', 'statement', 'confidence', 'card_issue', 'card_note'],
  properties: {
    action: { type: 'string', enum: ['probe', 'diagnose'] },
    question: { type: 'string', description: 'probe only: ONE short question that separates the candidate grammar points. Empty string when diagnosing.' },
    options: { type: 'array', items: { type: 'string' }, description: 'probe only: 2 to 4 short answer options the learner can tap, never more than 4. Empty when diagnosing.' },
    grammar_point: { type: 'string', enum: grammar.ids, description: 'The grammar point the gap is about. When probing, the most likely one.' },
    statement: { type: 'string', description: 'diagnose only: one sentence, max 30 words, addressed to the learner as "you", stating specifically what they currently do wrong, checkable against the rule. Empty when probing.' },
    confidence: { type: 'number', description: 'Between 0 and 1.' },
    card_issue: { type: 'boolean', description: 'true when the learner\'s reason indicates the card itself is ambiguous, wrong, or badly phrased.' },
    card_note: { type: 'string', description: 'When card_issue: what is wrong with the card, one sentence. Else empty.' },
  },
});

const diagnoseSystem = () => `You are the learner-model step of a tutoring loop for a learner of ${L().name}.

The learner pressed "I don't get this" on a flashcard and wrote a reason. Treat the decline as information about the gap between the card and the learner, or about the card itself. Never treat it as a failure of the learner. No praise, no reassurance, no moralizing.

Decide between two actions:
- DIAGNOSE when the reason, together with the card's grammar tags, makes the gap clear. Produce one belief: the grammar point, a one-sentence statement of what the learner currently gets wrong (specific enough that the learner could say "no, that's not it"), and your confidence.
- PROBE only when the reason is genuinely ambiguous between two or more grammar points. Ask ONE short question, with 2-4 tappable options, that would separate them. You get one probe per decline. If you already asked and the answer is still unclear, diagnose with lower confidence.

If the reason says the card is confusing, wrong, or ambiguous, set card_issue true and say what is wrong in card_note. A card issue and a learner gap can both be true.

Grammar points, use these ids only:
${grammar.promptList()}`;

function contextBlock(st) {
  const items = (st.context || []).filter((c) => c.text);
  if (!items.length) return '';
  return 'About the learner, in their own words (treat as fixed facts; let them shape which forms matter, e.g. ${L().contextPrompt}):\n' + items.map((c) => `- ${c.text}`).join('\n') + '\n\n';
}

function modelSummary(st) {
  const active = st.beliefs.filter((b) => b.status === 'active');
  const ctx = contextBlock(st);
  if (!active.length) return ctx + 'Learner model: empty so far.';
  return ctx + 'Learner model so far:\n' + active.map((b) => `- [${b.grammarPoint}] ${b.statement} (confidence ${b.confidence.toFixed(2)})`).join('\n');
}

function listContext() {
  return (store.load().context || []).slice();
}

function setContext(items) {
  const st = store.load();
  const clean = (Array.isArray(items) ? items : []).map((t) => String(t?.text ?? t).trim()).filter(Boolean).slice(0, 12)
    .map((text) => ({ text: text.slice(0, 200), at: store.now() }));
  const before = (st.context || []).map((c) => c.text);
  st.context = clean;
  store.save();
  store.log('context_edited', { before, after: clean.map((c) => c.text) });
  return clean;
}

function cardBlock(card) {
  return `Card:\n  front: ${card.front}\n  back: ${card.back}${card.note ? `\n  note: ${card.note}` : ''}\n  tags: ${card.tags.join(', ') || 'none'}\n  history: ${card.reviews} reviews, ${card.lapses} misses`;
}

async function decline(cardId, reason) {
  const st = store.load();
  const card = st.cards.find((c) => c.id === cardId);
  if (!card) throw new Error('Unknown card.');
  const clean = String(reason || '').trim().slice(0, 600);
  if (clean.length < 2) throw new Error('Say a few words about what is unclear.');

  store.log('decline', { cardId, reason: clean, tags: card.tags });

  const user = `${cardBlock(card)}\n\nLearner's reason for declining: "${clean}"\n\n${modelSummary(st)}`;
  const res = await structured({ system: diagnoseSystem(), user, schema: diagnoseSchema() });

  if (res.action === 'probe' && res.question) {
    const probeId = store.newId();
    st.probes[probeId] = { cardId, reason: clean, question: res.question, options: res.options || [], candidate: res.grammar_point, at: store.now() };
    store.save();
    store.log('probe', { probeId, cardId, question: res.question, options: res.options, candidate: res.grammar_point });
    return { kind: 'probe', probeId, question: res.question, options: res.options || [] };
  }
  return { kind: 'diagnosis', ...file(st, card, res, { reason: clean }) };
}

async function answerProbe(probeId, answer) {
  const st = store.load();
  const probe = st.probes[probeId];
  if (!probe) throw new Error('Unknown probe.');
  const card = st.cards.find((c) => c.id === probe.cardId);
  const clean = String(answer || '').trim().slice(0, 400);
  store.log('probe_answer', { probeId, cardId: probe.cardId, answer: clean });

  const user = `${cardBlock(card)}\n\nLearner's reason for declining: "${probe.reason}"\n\nYou already asked one probe. Question: "${probe.question}"\nLearner's answer: "${clean}"\n\nYou may not probe again. Diagnose now.\n\n${modelSummary(st)}`;
  const res = await structured({ system: diagnoseSystem(), user, schema: diagnoseSchema() });
  delete st.probes[probeId];
  if (res.action === 'probe' || !res.statement) {
    res.statement = res.statement || `You are unsure about ${grammar.byId[res.grammar_point]?.name || res.grammar_point} on cards like "${card.front}".`;
    res.confidence = Math.min(res.confidence || 0.4, 0.5);
  }
  return { kind: 'diagnosis', ...file(st, card, res, { reason: probe.reason, probe: { question: probe.question, answer: clean } }) };
}

// Turn a diagnosis into a belief in the learner model (new or merged).
function file(st, card, res, { reason, probe = null }) {
  const evidence = { type: 'decline', cardId: card.id, cardFront: card.front, reason, probe, at: store.now() };
  let belief = null;
  if (!res.card_issue || res.statement) {
    belief = st.beliefs.find((b) => b.grammarPoint === res.grammar_point && ['active', 'proposed'].includes(b.status));
    if (belief) {
      belief.statement = res.confidence >= belief.confidence ? res.statement : belief.statement;
      belief.confidence = Math.min(0.95, Math.max(belief.confidence, res.confidence) + 0.05);
      belief.status = 'active';
      belief.source = belief.source === 'inferred' ? 'both' : belief.source;
      belief.evidence.push(evidence);
      belief.updatedAt = store.now();
      store.log('belief_reinforced', { beliefId: belief.id, grammarPoint: belief.grammarPoint, confidence: belief.confidence });
    } else {
      belief = {
        id: store.newId(),
        grammarPoint: res.grammar_point,
        statement: res.statement,
        confidence: res.confidence,
        status: 'active',
        source: 'explicit',
        evidence: [evidence],
        createdAt: store.now(),
        updatedAt: store.now(),
      };
      st.beliefs.push(belief);
      store.log('belief_created', { beliefId: belief.id, grammarPoint: belief.grammarPoint, statement: belief.statement, confidence: belief.confidence });
    }
  }
  if (res.card_issue) {
    card.issue = res.card_note || 'Flagged as unclear.';
    store.log('card_issue', { cardId: card.id, note: card.issue });
  }
  store.save();
  return {
    belief: belief ? publicBelief(belief) : null,
    cardIssue: res.card_issue ? res.card_note : null,
    grammar: grammar.byId[res.grammar_point] || null,
  };
}

// ---------- learner model edits (the "open" in open learner model) ----------

function publicBelief(b) {
  return { ...b, kind: b.kind || 'gap', grammar: grammar.byId[b.grammarPoint] || null };
}

function listBeliefs() {
  const st = store.load();
  return st.beliefs
    .map(publicBelief)
    .sort((a, b) => rank(b) - rank(a));
}

const rank = (b) => ({ active: 3, proposed: 2, resolved: 1, rejected: 0 }[b.status] * 10 + b.confidence);

function updateBelief(id, patch) {
  const st = store.load();
  const b = st.beliefs.find((x) => x.id === id);
  if (!b) throw new Error('Unknown belief.');
  const before = { statement: b.statement, status: b.status, grammarPoint: b.grammarPoint };
  if (typeof patch.statement === 'string' && patch.statement.trim()) b.statement = patch.statement.trim().slice(0, 300);
  if (patch.grammarPoint && grammar.byId[patch.grammarPoint]) b.grammarPoint = patch.grammarPoint;
  if (['active', 'resolved', 'rejected', 'proposed'].includes(patch.status)) {
    b.status = patch.status;
    if (patch.status === 'active' && b.source === 'inferred') b.confidence = Math.max(b.confidence, 0.6);
    // Any status decision answers a pending "mark it done?" one way or the other.
    delete b.resolveSuggested;
  }
  b.updatedAt = store.now();
  b.evidence.push({ type: 'user_edit', before, after: { statement: b.statement, status: b.status, grammarPoint: b.grammarPoint }, at: b.updatedAt });
  store.save();
  // `via` says where she decided: a card in the review deck or the Focus tab.
  store.log('belief_edited', { beliefId: id, before, after: { statement: b.statement, status: b.status, grammarPoint: b.grammarPoint }, via: typeof patch.via === 'string' ? patch.via.slice(0, 20) : 'focus' });
  return publicBelief(b);
}

// The learner states a gap directly. No model call; it is her claim about
// herself, filed at moderate confidence so practice can target it.
// She writes the belief; the grammar point is optional. Left blank, the
// model files it under the closest point on the list, 'other' if that fails.
const pickPointSchema = () => ({
  type: 'object', additionalProperties: false, required: ['grammar_point'],
  properties: { grammar_point: { type: 'string', enum: grammar.ids } },
});
async function pickGrammarPoint(text) {
  try {
    const res = await structured({
      system: `A learner of ${L().name} describes something they keep getting wrong. Pick the one grammar point on this list it is about:\n${grammar.GRAMMAR_POINTS.map((g) => `- ${g.id}: ${g.rule}`).join('\n')}`,
      user: text, schema: pickPointSchema(), maxTokens: 200, effort: 'low',
    });
    return grammar.byId[res.grammar_point] ? res.grammar_point : 'other';
  } catch { return 'other'; }
}

async function createBelief({ statement, grammarPoint }) {
  const text = String(statement || '').trim().slice(0, 300);
  if (text.length < 5) throw new Error('Say what you keep getting wrong, in a sentence.');
  const g = grammar.byId[grammarPoint] ? grammarPoint : await pickGrammarPoint(text);
  const st = store.load();
  const belief = {
    id: store.newId(),
    grammarPoint: g,
    statement: text,
    confidence: 0.6,
    status: 'active',
    source: 'self',
    evidence: [{ type: 'self_report', at: store.now() }],
    createdAt: store.now(),
    updatedAt: store.now(),
  };
  st.beliefs.push(belief);
  store.save();
  store.log('belief_self_reported', { beliefId: belief.id, grammarPoint: g, statement: text });
  return publicBelief(belief);
}

function deleteBelief(id) {
  const st = store.load();
  const i = st.beliefs.findIndex((x) => x.id === id);
  if (i < 0) throw new Error('Unknown belief.');
  const [b] = st.beliefs.splice(i, 1);
  store.tombstone(b.id);
  // Its practice goes with it: the cards leave the deck, the sets stay listed as dismissed for the record.
  const sets = st.practice.filter((p) => p.beliefId === id && p.status !== 'dismissed');
  for (const p of sets) {
    for (const c of st.cards.filter((x) => x.practiceSetId === p.id)) store.tombstone(c.id);
    st.cards = st.cards.filter((x) => x.practiceSetId !== p.id);
    p.status = 'dismissed'; p.decidedAt = store.now(); p.updatedAt = p.decidedAt; p.decidedBy = 'belief_deleted';
  }
  store.save();
  store.log('belief_deleted', { beliefId: id, grammarPoint: b.grammarPoint, statement: b.statement, sets: sets.map((p) => p.id) });
}

// ---------- inference from behaviour (the silent channel, for contrast) ----------

// Deterministic: if two or more cards sharing a grammar point have each been
// missed twice and were missed last time, propose a belief. It is only a
// proposal until the learner confirms it. No model call.
function inferFromLapses() {
  const st = store.load();
  const byPoint = {};
  for (const c of st.cards) {
    if (c.lapses >= 2 && c.lastResult === 'missed') for (const g of c.tags) (byPoint[g] ||= []).push(c);
  }
  const created = [];
  for (const [g, cards] of Object.entries(byPoint)) {
    if (cards.length < 2 || g === 'vocabulary' || g === 'other') continue;
    if (st.beliefs.some((b) => b.grammarPoint === g && ['active', 'proposed', 'rejected'].includes(b.status))) continue;
    const belief = {
      id: store.newId(),
      grammarPoint: g,
      statement: `You keep missing cards on ${grammar.byId[g].name.toLowerCase()} (${cards.map((c) => `"${c.front}"`).join(', ')}).`,
      confidence: 0.4,
      status: 'proposed',
      source: 'inferred',
      evidence: cards.map((c) => ({ type: 'lapse', cardId: c.id, cardFront: c.front, lapses: c.lapses, at: store.now() })),
      createdAt: store.now(),
      updatedAt: store.now(),
    };
    st.beliefs.push(belief);
    created.push(belief);
    store.log('belief_inferred', { beliefId: belief.id, grammarPoint: g, cards: cards.map((c) => c.id) });
  }
  if (created.length) store.save();
  return created.map(publicBelief);
}

// Close the loop: when the practice cards for a belief have been answered
// correctly five times in a row, the note is done. Nobody is asked: the tutor
// marks it resolved itself, and the set's cards are mastered, so they stay
// in the deck but come round half as often. She can reopen it from Focus.
function resolveFromPractice() {
  const st = store.load();
  const resolved = [];
  for (const b of st.beliefs.filter((x) => x.status === 'active')) {
    const since = Date.parse(b.resolveDeclinedAt || 0);
    const recent = st.reviews.filter((r) => r.beliefId === b.id && Date.parse(r.at) > since).slice(-5);
    if (recent.length === 5 && recent.every((r) => r.result === 'got')) {
      const basis = '5 correct practice reviews in a row';
      b.status = 'resolved';
      b.updatedAt = store.now();
      delete b.resolveSuggested;
      b.evidence.push({ type: 'auto_resolved', basis, at: b.updatedAt });
      const ids = new Set(st.cards.filter((c) => c.beliefId === b.id).map((c) => c.id));
      cards.masterCards(st, ids);
      resolved.push(publicBelief(b));
      store.log('auto_resolved', { beliefId: b.id, grammarPoint: b.grammarPoint, basis, cards: [...ids] });
    }
  }
  if (resolved.length) store.save();
  return resolved;
}

// "Not yet": keep the belief active and ask again only after five more.
// (Kept for the old route; nothing in the app sends it any more.)
function declineResolve(id) {
  const st = store.load();
  const b = st.beliefs.find((x) => x.id === id);
  if (!b) throw new Error('Unknown belief.');
  delete b.resolveSuggested;
  b.resolveDeclinedAt = store.now();
  b.updatedAt = b.resolveDeclinedAt;
  store.save();
  store.log('resolve_declined', { beliefId: id, grammarPoint: b.grammarPoint });
  return publicBelief(b);
}

// ---------- proactive practice ----------

const practiceSchema = () => ({
  type: 'object',
  additionalProperties: false,
  required: ['rule_summary', 'cards'],
  properties: {
    rule_summary: { type: 'string', description: 'Two sentences, max 50 words: the rule the learner is missing, stated as a rule, with the contrast that matters.' },
    cards: {
      type: 'array',
      description: 'Exactly 5 cards.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['front', 'back', 'note', 'tests'],
        properties: {
          front: { type: 'string', description: `${L().name}, ${L().script}. A phrase or short sentence that isolates the point.` },
          back: { type: 'string', description: 'English meaning.' },
          note: { type: 'string', description: `Max 12 words naming the rule at work in this card, e.g. ${L().noteExample}.` },
          tests: { type: 'string', description: cards.testsDesc() },
        },
      },
    },
  },
});

const practiceSystem = () => `You write targeted practice for a learner of ${L().name}, aimed at exactly one belief in their learner model.

Make 5 flashcards that isolate that grammar point, ordered from easiest to hardest. Where the belief is a confusion between two forms, include cards on both sides of the contrast so the learner has to choose. Do not duplicate cards they already have. ${L().script}. Natural ${L().name}. Each note names the rule in a few words so the card is linked to the grammar, not floating. Each card's "tests" says exactly what that one card checks, both sides of the choice named, so the learner knows what is being tested before they see the explanation.`;

// Beliefs with a model call in flight. Two overlapping requests (two tabs, a
// reload, proactive overlapping a "More practice" click) once wrote two
// identical sets 2.6 s apart; the second now waits or is refused.
const writing = new Set();

async function generatePractice(beliefId, { proactive: isProactive = false } = {}) {
  if (writing.has(beliefId)) throw new Error('Already writing practice for this.');
  writing.add(beliefId);
  try { return await writePractice(beliefId, isProactive); }
  finally { writing.delete(beliefId); }
}

async function writePractice(beliefId, isProactive) {
  const st = store.load();
  const b = st.beliefs.find((x) => x.id === beliefId);
  if (!b) throw new Error('Unknown belief.');
  const g = grammar.byId[b.grammarPoint];
  const triggers = b.evidence.filter((e) => e.cardFront).map((e) => `- ${e.cardFront}${e.reason ? ` (learner said: "${e.reason}")` : ''}`).join('\n') || '- none recorded';
  const existing = st.cards.filter((c) => c.tags.includes(b.grammarPoint)).map((c) => c.front).slice(0, 40).join(' | ');
  const kindLine = (b.kind || 'gap') === 'pattern'
    ? `This is a PATTERN the learner discovered, not a gap. Write cards that let them apply the pattern to new words, drawing on words from their own deck where possible.\nPattern: ${b.statement}`
    : `Belief: ${b.statement}`;
  const user = `${contextBlock(st)}${kindLine}\nGrammar point: ${g.name}. Rule: ${g.rule} Example: ${g.example}\n\nCards that triggered this belief:\n${triggers}\n\nCards the learner already has on this point (do not duplicate): ${existing || 'none'}`;
  const res = await structured({ system: practiceSystem(), user, schema: practiceSchema() });
  // The state may have moved while the model wrote: another instance may
  // have covered this belief. Proactive writing yields; an explicit
  // "More practice" is her call and goes ahead.
  const now = store.load();
  if (isProactive) {
    const already = now.practice.find((p) => p.beliefId === b.id);
    if (already) return withGrammar(already);
  }
  const set = {
    id: store.newId(),
    beliefId: b.id,
    grammarPoint: b.grammarPoint,
    statement: b.statement,
    ruleSummary: res.rule_summary,
    cards: res.cards,
    status: 'proposed',
    from: 'belief',
    createdAt: store.now(),
  };
  now.practice.push(set);
  // Written without being asked: saved for later where that is on (later.js).
  // "More practice" is her asking, so those cards go in.
  if (isProactive && later.on()) shelve(set);
  else materialize(now, set, { by: isProactive ? 'auto' : 'learner' });
  store.save();
  store.log('practice_generated', { setId: set.id, beliefId: b.id, grammarPoint: b.grammarPoint, count: set.cards.length, proactive: isProactive, ...(set.status === 'later' ? { later: true } : {}) });
  return withGrammar(set);
}

const frontKey = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/[.!?…]+$/, '').trim();

// Of a saved set's cards, the ones that would be new to her deck: a front that
// already reads the same as a card she has, or as an earlier card of the set,
// is the same card. One chat can save the same sentence under two points.
function fresh(st, set) {
  const seen = new Set(st.cards.map((c) => frontKey(c.front)));
  return set.cards.filter((c) => {
    const k = frontKey(c.front);
    if (!k) return true;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function materialize(st, set, { by = 'auto' } = {}) {
  if (st.cards.some((c) => c.practiceSetId === set.id)) { set.status = 'accepted'; return set; }
  const at = store.now();
  const hers = by === 'learner' && later.on();
  // Coming off the shelf, a set brings only what her deck does not have yet.
  // With nothing new to bring it is closed as covered: its cards are in her reviews already.
  if (set.status === 'later') {
    const add = fresh(st, set);
    if (!add.length) {
      set.status = 'dismissed';
      set.covered = true;
      set.decidedAt = at;
      set.decidedBy = hers ? 'learner' : 'auto';
      set.updatedAt = at;
      return set;
    }
    set.cards = add;
  }
  const cards = set.cards.map((c) => ({
    id: store.newId(),
    front: c.front, back: c.back, note: c.note, tags: [set.grammarPoint],
    ...(c.tests ? { tests: String(c.tests).replace(/\s+/g, ' ').trim().slice(0, 200) } : {}),   // what this one card checks, shown ahead of its explanation
    source: 'practice', beliefId: set.beliefId || null, practiceSetId: set.id,
    reviews: 0, lapses: 0, streak: 0, lastResult: null, lastReviewedAt: null,
    createdAt: at,
    ...(hers ? { wantedAt: at } : {}),
  }));
  st.cards.push(...cards);
  explain.warm(cards.map((c) => c.id));   // written before she opens the set
  set.status = 'accepted';
  set.decidedAt = at;
  set.decidedBy = hers ? 'learner' : 'auto';
  if (later.on()) set.updatedAt = at;   // a set coming off the shelf must win the merge with a stale copy (store.js)
  return set;
}

// Saved for later: the set is kept and listed on Focus, its cards are not in
// the deck. Nothing is asked of her; "Add to reviews" materializes it.
// The second touch, after the fact (lib/touch.js): cards saved for later from
// a chat about a point she has now missed a card on go into the reviews, one
// set per miss, oldest first. Only sets the system shelved, never one she
// shelved or removed herself; and only on a real point, not "vocabulary".
function promoteOnMiss(card) {
  if (!later.on() || !card || card.lastResult !== 'missed') return null;
  const points = (card.tags || []).filter(touch.isPoint);
  if (!points.length) return null;
  const st = store.load();
  const set = st.practice
    .filter((p) => p.status === 'later' && p.from === 'chat' && p.decidedBy === 'auto' && points.includes(p.grammarPoint) && fresh(st, p).length)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  if (!set) return null;
  materialize(st, set, { by: 'auto' });
  set.touch = [...(set.touch || []), 'missed'];
  set.promotedBy = { cardId: card.id, cardFront: card.front, at: set.decidedAt };
  store.save();
  store.log('practice_promoted', { setId: set.id, grammarPoint: set.grammarPoint, count: set.cards.length, cardId: card.id, reason: 'missed' });
  return withGrammar(set);
}

function shelve(set) {
  set.status = 'later';
  set.decidedAt = store.now();
  set.updatedAt = set.decidedAt;
  set.decidedBy = 'auto';
  return set;
}

// `waiting`: saved for later and still asking for her yes (later.waiting). Worked out here, never stored.
const withGrammar = (s) => ({ ...s, grammar: grammar.byId[s.grammarPoint] || null, waiting: later.waiting(s) });

function listPractice() {
  return store.load().practice.map(withGrammar).reverse();
}

// The proactive step: hand the learner practice for the belief that most
// needs it, without being asked. Returns a pending set if one exists.
async function proactive() {
  const st = store.load();
  const covered = new Set(st.practice.map((p) => p.beliefId));
  // A topic that already has an unstudied set waits: no piling sets onto one point.
  // A set saved for later is unstudied too.
  const backlog = new Set(
    st.practice
      .filter((p) => p.status === 'later' || (p.status === 'accepted' && st.cards.filter((c) => c.practiceSetId === p.id && c.reviews === 0).length >= 3))
      .map((p) => p.grammarPoint),
  );
  const target = st.beliefs
    .filter((b) => b.status === 'active' && !covered.has(b.id) && !writing.has(b.id) && !backlog.has(b.grammarPoint))
    .sort((a, b) => b.confidence - a.confidence || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  if (!target) return null;
  return generatePractice(target.id, { proactive: true });
}

// `asking`: with 'later', the set goes back to waiting for her yes rather than
// being shelved as hers. That is what undoing an "Add" on Focus does: the set
// is where it was, still asking, its two weeks still counted from when it was written.
function decidePractice(setId, decision, { asking = false } = {}) {
  const st = store.load();
  const set = st.practice.find((p) => p.id === setId);
  if (!set) throw new Error('Unknown practice set.');
  // Back to the shelf is for a set she has not started; one she has studied is removed instead, knowingly.
  if (decision === 'later') {
    if (!later.on()) throw new Error('Unknown decision.');
    if (st.cards.some((c) => c.practiceSetId === set.id && c.reviews > 0)) throw new Error('You have already studied these. Remove the set instead.');
  }
  const had = st.cards.length;
  if (decision === 'accept') {
    materialize(st, set, { by: 'learner' });
  } else {
    // Out of the rotation: its cards leave the deck (tombstoned so a stale
    // instance cannot merge them back), the set stays listed as dismissed,
    // or as saved for later.
    if (decision === 'later') keepDeckWording(st, set);
    for (const c of st.cards.filter((x) => x.practiceSetId === set.id)) store.tombstone(c.id);
    st.cards = st.cards.filter((x) => x.practiceSetId !== set.id);
    set.status = decision === 'later' ? 'later' : 'dismissed';
    delete set.covered;
  }
  const added = decision === 'accept' ? st.cards.length - had : 0;
  set.decidedAt = store.now();
  set.updatedAt = set.decidedAt;
  set.decidedBy = decision === 'later' && asking ? 'auto' : 'learner';
  store.save();
  store.log('practice_decided', { setId, beliefId: set.beliefId, decision, ...(decision === 'accept' ? { added } : {}), ...(decision === 'later' && asking ? { undo: true } : {}) });
  return decision === 'accept' ? { ...withGrammar(set), added } : withGrammar(set);
}

// A set going back to the shelf takes its cards as they now read: anything
// she corrected on a card (cards.editCard) is on the deck's copy, not the set's.
function keepDeckWording(st, set) {
  const own = st.cards.filter((c) => c.practiceSetId === set.id);
  if (own.length) set.cards = own.map((c) => ({ front: c.front, back: c.back, note: c.note || '', ...(c.tests ? { tests: c.tests } : {}) }));
}

// The sets the tutor put into her reviews on its own, before save-for-later,
// that she has not started: none of their cards reviewed, and neither asked
// for nor put there by her. Focus offers to save them all for later at once.
function untouchedAuto(st) {
  return st.practice.filter((p) => p.status === 'accepted' && p.decidedBy !== 'learner' && p.from !== 'chat_request'
    && st.cards.some((c) => c.practiceSetId === p.id) && !st.cards.some((c) => c.practiceSetId === p.id && c.reviews > 0));
}
function untouchedCount() {
  if (!later.on()) return null;
  const st = store.load();
  const ids = new Set(untouchedAuto(st).map((p) => p.id));
  return { sets: ids.size, cards: st.cards.filter((c) => ids.has(c.practiceSetId)).length };
}
// Her one press for all of them. Each set stays on its note, where it can be added back on its own.
function shelveUntouched() {
  if (!later.on()) throw new Error('Unknown decision.');
  const st = store.load();
  const sets = untouchedAuto(st);
  const ids = new Set(sets.map((p) => p.id));
  const at = store.now();
  let cards = 0;
  for (const set of sets) {
    keepDeckWording(st, set);
    set.status = 'later';
    set.decidedAt = at;
    set.updatedAt = at;
    set.decidedBy = 'learner';
  }
  for (const c of st.cards.filter((x) => ids.has(x.practiceSetId))) { store.tombstone(c.id); cards += 1; }
  st.cards = st.cards.filter((x) => !ids.has(x.practiceSetId));
  if (sets.length) store.save();
  store.log('practice_shelved', { sets: [...ids], cards });
  return { sets: sets.length, cards };
}


const SAVED_GAP_MS = 2 * 60 * 60 * 1000;   // what was saved within the sitting she is in is not "last time" yet
const SAVED_OFFERS = 2;                     // visits a set is listed on the opening card before it is left to the count
const SAVED_MAX = 10;                       // cards on the opening card; whole chats, so the first may run over

// What Review shows: `groups`, one per chat, newest first, each card named by
// its set and its place in it; `open` on the groups the opening card lists;
// `own`, the practice the tutor wrote unasked, a row a set; `mine`, how many
// sets she put back on the shelf herself (those stay on Focus).
// A front that repeats an earlier one, or a card already in her deck, is not
// listed: it goes when the list is answered.
function savedView(st = store.load(), nowMs = Date.now()) {
  if (!later.on()) return null;
  const waiting = st.practice.filter((p) => p.status === 'later');
  const fromChats = waiting.filter((p) => p.from === 'chat' && p.decidedBy !== 'learner')
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const seen = new Set(st.cards.map((c) => frontKey(c.front)));
  const byKey = new Map();
  for (const p of fromChats) {
    const key = p.chatId || p.id;
    if (!byKey.has(key)) {
      const on = p.cardId ? st.cards.find((c) => c.id === p.cardId) : null;
      byKey.set(key, { key, about: on ? on.front : null, at: p.createdAt, sets: [], items: [], offers: 0 });
    }
    const g = byKey.get(key);
    g.sets.push(p.id);
    if (Date.parse(p.createdAt) > Date.parse(g.at)) g.at = p.createdAt;
    g.offers = Math.max(g.offers, p.offers || 0);
    p.cards.forEach((c, i) => {
      const k = frontKey(c.front);
      if (!k || seen.has(k)) return;
      seen.add(k);
      g.items.push({ setId: p.id, i, front: c.front, back: c.back, point: p.grammarPoint });
    });
  }
  const groups = [...byKey.values()].filter((g) => g.items.length).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  let listed = 0, full = false;
  for (const g of groups) {
    const due = g.offers < SAVED_OFFERS && Date.parse(g.at) <= nowMs - SAVED_GAP_MS;
    if (due && listed > 0 && listed + g.items.length > SAVED_MAX) full = true;   // the next one does not fit: older ones wait their turn
    g.open = due && !full;
    if (g.open) listed += g.items.length;
  }
  const own = waiting.filter((p) => p.from !== 'chat' && p.decidedBy !== 'learner')
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((p) => ({ id: p.id, cards: p.cards.length, grammarPoint: p.grammarPoint, statement: p.statement, at: p.createdAt }));
  return { groups, own, mine: waiting.filter((p) => p.decidedBy === 'learner').length };
}

const idList = (v) => [...new Set((Array.isArray(v) ? v : []).slice(0, 300).map(String))];

// Her answer to a list. `sets` is every set the list showed, `add` the cards
// she ticked ({ setId, i }). A set with a ticked card goes into her reviews
// with only those cards; a set with none is dismissed. What each set held is
// kept on it (`asOffered`) so the answer can be undone.
function decideSaved({ sets: shown, add, via } = {}) {
  if (!later.on()) throw new Error('Unknown decision.');
  const st = store.load();
  const at = store.now();
  const want = new Map();
  for (const a of (Array.isArray(add) ? add : []).slice(0, 600)) {
    const id = String(a?.setId || ''), i = Number(a?.i);
    if (!id || !Number.isInteger(i) || i < 0) continue;
    if (!want.has(id)) want.set(id, new Set());
    want.get(id).add(i);
  }
  const done = [];
  let added = 0, dropped = 0;
  for (const id of idList(shown)) {
    const set = st.practice.find((p) => p.id === id);
    if (!set || set.status !== 'later') continue;   // answered somewhere else meanwhile: it stands as it is
    const all = set.cards;
    const picked = all.filter((_, i) => want.get(id)?.has(i));
    set.asOffered = { cards: all, decidedAt: set.decidedAt || null, decidedBy: set.decidedBy || null };
    let went = 0;
    if (picked.length) {
      const had = st.cards.length;
      set.cards = picked;
      materialize(st, set, { by: 'learner' });
      went = st.cards.length - had;   // a ticked card her deck has gained since the list was drawn is not added twice
    } else {
      set.status = 'dismissed';
      set.decidedAt = at;
      set.decidedBy = 'learner';
    }
    set.updatedAt = at;
    added += went;
    dropped += all.length - went;
    done.push({ setId: id, added: went, dropped: all.length - went });
  }
  if (done.length) store.save();
  store.log('saved_decided', { via: String(via || '').slice(0, 20), added, dropped, sets: done });
  return { sets: done.map((d) => d.setId), added, dropped };
}

// Undo that answer: the sets go back to saved, whole. A set she has already
// studied a card of stays where it is.
function undoSaved({ sets: ids } = {}) {
  if (!later.on()) throw new Error('Unknown decision.');
  const st = store.load();
  const at = store.now();
  const back = [];
  for (const id of idList(ids)) {
    const set = st.practice.find((p) => p.id === id);
    if (!set?.asOffered || st.cards.some((c) => c.practiceSetId === id && c.reviews > 0)) continue;
    for (const c of st.cards.filter((x) => x.practiceSetId === id)) store.tombstone(c.id);
    st.cards = st.cards.filter((x) => x.practiceSetId !== id);
    set.cards = set.asOffered.cards;
    set.status = 'later';
    set.decidedAt = set.asOffered.decidedAt || at;
    set.decidedBy = set.asOffered.decidedBy || 'auto';
    set.updatedAt = at;
    delete set.asOffered;
    delete set.covered;
    back.push(id);
  }
  if (back.length) store.save();
  store.log('saved_undone', { sets: back });
  return { sets: back };
}

// The opening card listed these and she went on to review without answering.
function offeredSaved({ sets: ids } = {}) {
  if (!later.on()) throw new Error('Unknown decision.');
  const st = store.load();
  const at = store.now();
  const seen = [];
  for (const id of idList(ids)) {
    const set = st.practice.find((p) => p.id === id);
    if (!set || set.status !== 'later') continue;
    set.offers = (set.offers || 0) + 1;
    set.offeredAt = at;
    set.updatedAt = at;
    seen.push(id);
  }
  if (seen.length) store.save();
  store.log('saved_offered', { sets: seen, cards: seen.reduce((n, id) => n + st.practice.find((p) => p.id === id).cards.length, 0) });
  return { sets: seen };
}

// A set written in a chat before the chat filed a belief: tie it to that
// belief so its cards count toward "five in a row" and the proactive step
// does not write a second set for the same conversation.
function linkPracticeToBelief(st, set, belief) {
  set.beliefId = belief.id;
  set.updatedAt = store.now();
  for (const c of st.cards) if (c.practiceSetId === set.id) c.beliefId = belief.id;
  store.log('practice_linked', { setId: set.id, beliefId: belief.id, grammarPoint: set.grammarPoint });
}

// The learner opened a tab: whatever was new there has been seen.
function markSeen(tab) {
  const st = store.load();
  st.seen = st.seen || {};
  st.seen[tab] = store.now();
  store.save();
  return st.seen;
}

module.exports = {
  promoteOnMiss,
  materialize, markSeen, linkPracticeToBelief,
  decline, answerProbe,
  listBeliefs, createBelief, updateBelief, deleteBelief, declineResolve,
  listContext, setContext,
  inferFromLapses, resolveFromPractice,
  generatePractice, listPractice, proactive, decidePractice, shelve, untouchedCount, shelveUntouched,
  savedView, decideSaved, undoSaved, offeredSaved,
};

});
