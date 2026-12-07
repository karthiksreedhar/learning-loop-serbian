// lib/later.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/later.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const store = require('./store');

const ids = () => String(process.env.LATER_LEARNERS ?? 'default').split(',').map((s) => s.trim()).filter(Boolean);
const on = () => ids().includes(store.learner());

// How many cards a proposal may carry. `card` is the card the chat is about.
const tutorMade = (card) => ['practice', 'chat'].includes(card?.source);
const proposalSize = (card) => (on() ? { min: 1, max: tutorMade(card) ? 1 : 3 } : { min: 3, max: 5 });

// Did she put this card in herself? Cards she asked for one at a time, wrote by
// hand or switched on in a story, a set she asked for in a chat, a set she added or put back.
function wanted(card, setsById) {
  if (card.wantedAt) return true;
  if (card.source === 'chat' || card.source === 'hand' || card.source === 'story') return true;
  const set = card.practiceSetId ? setsById.get(card.practiceSetId) : null;
  return !!set && (set.from === 'chat_request' || set.decidedBy === 'learner');
}
const wantedAt = (card) => Date.parse(card.wantedAt || card.createdAt || 0) || 0;

const WAIT_DAYS = 14;
const waiting = (set, nowMs = Date.now()) => on() && set.status === 'later' && set.decidedBy !== 'learner'
  && nowMs - (Date.parse(set.createdAt || set.decidedAt) || 0) < WAIT_DAYS * 24 * 60 * 60 * 1000;

module.exports = { on, proposalSize, tutorMade, wanted, wantedAt, waiting, WAIT_DAYS };

});
