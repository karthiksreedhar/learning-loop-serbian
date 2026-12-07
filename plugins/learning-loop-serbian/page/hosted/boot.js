// Loaded before app.js. Puts the page's own server behind fetch('/api/...'), and gives app.js the few
// browser features a published page does not have, under the names scripts/build-hosted.js swaps in.

(function () {
  'use strict';

  // ---------- fetch('/api/...') is answered here, by the app's server code running in the page ----------

  let app = null;
  function server() {
    return app || (app = (async () => {
      await window.llPlatform.ready;
      return window.__llRequire('/app/server.js');
    })());
  }

  const networkFetch = window.fetch.bind(window);
  window.fetch = async function (input, init = {}) {
    const url = typeof input === 'string' ? input : input && input.url;
    if (typeof url !== 'string' || !url.startsWith('/api/')) return networkFetch(input, init);
    let body = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch {} }   // JSON as the page sends it; anything else (a pasted deck) stays text
    const r = await (await server()).handle(String(init.method || 'GET').toUpperCase(), url, body);
    return new Response(r.body, { status: r.status, headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, String(v)])) });
  };

  // ---------- sound: Claude's voice in place of an mp3 ----------
  //
  // app.js plays a card through one audio element: set src, play(), hear about the end through onended / onerror.
  // This has the same shape. The src is one of the voice routes; here it answers with what to say, and Claude says it.
  // If Claude cannot (no voice in this view, the viewer turned it off), onerror fires and app.js uses the browser's voice.

  const QUIET = new Set(['busy', 'rate_limited', 'not_granted']);
  let namedLanguage = true;   // whether the voice takes a language tag: found out the first time it refuses one
  let began = false;          // whether the clip being said has started to sound
  let listening = false;

  async function say(tts, clip, current) {
    const text = String(clip.say || '').replace(/_{2,}/g, '…');   // a blank is a pause, not "underscore"
    const options = { rate: 0.9 };
    if (namedLanguage && clip.lang) options.language = clip.lang;
    if (!listening) { listening = true; try { tts.onState(({ state }) => { if (state === 'speaking') began = true; }); } catch {} }
    began = false;
    try { await tts.speak(text, options); }
    catch (e) {
      // Refused before a sound was made, on a page the viewer has already touched: perhaps the voice does not know the
      // language tag. It is asked once more without one, and if that works the tag is left off from then on. A clip that
      // had started (the viewer stopped it, another replaced it) is never said again.
      const untouched = navigator.userActivation && !navigator.userActivation.hasBeenActive;
      if (!options.language || began || untouched || QUIET.has(e && e.code) || !current()) throw e;
      await tts.speak(text, { rate: 0.9 });
      namedLanguage = false;
    }
  }

  class HostedPlayer {
    constructor() { this.src = ''; this.onended = null; this.onerror = null; this.turn = 0; }
    pause() {
      this.turn += 1;
      try { window.llPlatform.state.tts?.stop(); } catch {}
    }
    play() {
      const turn = (this.turn += 1), src = this.src, current = () => turn === this.turn;
      if (!src || src.startsWith('data:')) return Promise.resolve();   // the silent clip that unlocks sound on iOS: nothing to do here
      const tts = window.llPlatform.state.tts;
      if (!tts) return Promise.reject(Object.assign(new Error('No voice in this view.'), { name: 'NotSupportedError' }));
      return fetch(src).then((res) => (res.ok ? res.json() : Promise.reject(new Error('Nothing to say.')))).then((clip) => {
        if (!current()) return;
        say(tts, clip, current).then(
          () => { if (current() && this.onended) this.onended(); },
          (e) => { if (current() && this.onerror) this.onerror(e); },
        );
      });
    }
  }
  window.HostedPlayer = HostedPlayer;

  // ---------- confirm(): a published page has no dialogs ----------
  //
  // The question is shown in the toast and the same press, made again within a few seconds, is the yes.
  // Nothing destructive happens on one press.
  let asked = { message: '', at: 0 };
  window.llConfirm = function (message) {
    if (asked.message === message && Date.now() - asked.at < 7000) { asked = { message: '', at: 0 }; return true; }
    asked = { message, at: Date.now() };
    if (typeof window.toast === 'function') window.toast(`${message} Press again to confirm.`);   // app.js's own toast
    return false;
  };

  // history.replaceState with a ?card= query: allowed in a browser tab, refused in some frames. Never worth failing over.
  window.llReplaceState = function (...args) { try { history.replaceState(...args); } catch {} };

  // The page fetches the next card's explanation while the learner reads this one. Each is a call on their Claude plan,
  // and the first asks their permission, so that only starts once they have used the tutor themselves on this visit.
  window.llTutorReady = () => !!window.llPlatform.state.tutorOk;
})();
