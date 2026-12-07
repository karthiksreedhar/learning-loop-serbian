// Stands in for lib/tts.js in the hosted copy. Source: hosted/tts.js in the Learning Loop repository.
__llDefine("/app/lib/tts.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// Spoken cards and story lines, in Claude's own voice. Replaces lib/tts.js.
//
// On the server this made an mp3 with Azure's Serbian voice and the page
// played it. A published page cannot call Azure (its network is closed) and
// needs no key: Claude speaks text for the page through the `tts` capability.
// There are no bytes to send, so the "clip" these functions return is a
// description of what to say; the voice routes in server.js send it as JSON
// and the page's player (hosted/boot.js, HostedPlayer) has Claude say it.
// With no voice in this view, enabled() is false and the page falls back to
// the browser's voices, as it always did without a key.

const language = require('./language');

const P = () => window.llPlatform.state;

const enabled = () => !!P().tts;
const voice = (gender) => (gender === 'male' ? 'claude-voice-male' : 'claude-voice');

// gender: 'male' for a story a man tells; the page passes it on, and Claude's voice is the viewer's own choice either way.
async function speech(text, { gender = null } = {}) {
  if (!enabled()) throw new Error('No voice in this view.');
  text = String(text || '').trim();
  if (!text) throw new Error('Nothing to say.');
  const clip = { say: text, lang: language.current().code, gender: gender === 'male' ? 'male' : null, length: text.length };
  // `cached: true` keeps the routes from logging every play as a clip that was paid for.
  return { mp3: clip, cached: true, voice: voice(gender) };
}

module.exports = { enabled, voice, speech, isCached: async () => true, cacheId: (text) => String(text || '').trim(), cachedIds: async () => new Set() };

});
