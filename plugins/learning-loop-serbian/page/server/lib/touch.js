// lib/touch.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/touch.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const grammar = require('./grammar');

const BROAD = new Set(['vocabulary', 'other']);
const isPoint = (g) => !!g && !BROAD.has(g);
const name = (g) => (grammar.byId[g]?.name || g).toLowerCase();
const day = (iso) => String(iso || '').slice(0, 10);

// What counts as the point having been met before this chat. `chat` is the
// live chat (its own messages are not evidence of a second touch).
function touches(st, card, grammarPoint, chat) {
  const why = [];
  if (card?.id && card.lapses > 0) why.push({ kind: 'missed', text: `you have missed this card ${card.lapses === 1 ? 'once' : `${card.lapses}×`}` });
  if (chat?.trigger === 'decline') why.push({ kind: 'decline', text: 'you said you don\'t get this card' });
  if (isPoint(grammarPoint)) {
    const byId = new Map(st.cards.map((c) => [c.id, c]));
    // Earlier chats by identity, not by clock: two things written in the same
    // millisecond must still sort out as this chat and not this chat.
    const earlier = Object.values(st.chats || {})
      .filter((c) => c.id !== chat?.id && c.messages?.length && c.status !== 'discarded')
      .filter((c) => (byId.get(c.cardId)?.tags || []).includes(grammarPoint)
        || c.messages.some((m) => m.followUp && m.followUp.status !== 'discarded' && m.followUp.grammarPoint === grammarPoint))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    if (earlier.length) {
      const e = earlier[0];
      why.push({ kind: 'asked', text: `you asked about ${name(grammarPoint)} before${e.cardId !== card?.id ? `, on "${e.cardFront}"` : ''} (${day(e.createdAt)})`, chatId: e.id });
    }
    // A note this same chat filed (she pressed Keep a message ago) is not a second touch.
    const note = (st.beliefs || [])
      .filter((b) => b.grammarPoint === grammarPoint && ['active', 'proposed'].includes(b.status))
      .filter((b) => !(b.evidence || []).some((e) => e.chatId && e.chatId === chat?.id))
      .sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt))[0];
    if (note) why.push({ kind: 'note', text: `the tutor already has a note on ${name(grammarPoint)}`, beliefId: note.id });
  }
  return { second: why.length > 0, why };
}

// One line for the learner: why the cards go in now.
const explain = (touch) => (touch?.why?.length ? touch.why.map((w) => w.text).join('; ') : '');

module.exports = { touches, explain, isPoint };

});
