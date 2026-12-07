// What Claude gives this page: a database, the viewer's id, the model, a voice, file saving.
//
// Each is asked for once, here. Any of them can be missing (the page opened
// outside Claude, a viewer who is signed out, a feature the viewer turned
// off), so everything that uses one checks llPlatform.state first:
//
//   state.db + state.owner the learner's cards and notes are saved (hosted/store.js): only the
//                          page's owner has a database here
//   state.sample           the tutor can answer (hosted/llm.js)
//   state.tts              cards and stories are read aloud in Claude's voice (hosted/tts.js)
//   state.downloads        exports are saved as files (hosted/ui.js)
//
// `ready` resolves when all of that is known and the files that ship with the
// page (starter decks) are in memory.

window.llPlatform = (function () {
  'use strict';

  const state = { db: null, user: null, uid: null, owner: true, sample: null, tts: null, downloads: null, tutorOk: false };

  const use = async (name) => {
    try { return window.claude && typeof window.claude.use === 'function' ? await window.claude.use(name) : null; }
    catch { return null; }
  };

  // Starter decks: decks/index.json lists the files beside it; each is read into the page's
  // in-memory file system at /app/data/decks/, where the app's own "Import deck" finds them.
  // In the one-file page that is published, they are in the page itself (scripts/loop.py puts them in #ll-decks).
  async function shipped() {
    const built = document.getElementById('ll-decks');
    if (built) {
      try { for (const [name, text] of Object.entries(JSON.parse(built.textContent))) window.__llFiles.set(`/app/data/decks/${name}`, String(text)); } catch {}
      return;
    }
    try {
      const names = await (await fetch('decks/index.json')).json();
      await Promise.all(names.map(async (name) => {
        const res = await fetch(`decks/${encodeURIComponent(name)}`);
        if (res.ok) window.__llFiles.set(`/app/data/decks/${name}`, await res.text());
      }));
    } catch {}
  }

  const ready = (async () => {
    const [db, user, sample, tts, downloads] = await Promise.all(['db', 'user', 'sample', 'tts', 'downloads'].map(use));
    Object.assign(state, { db, user, sample, tts, downloads });
    try { state.uid = user ? await user.id() : null; } catch { state.uid = null; }
    // Whether this viewer is the one whose page it is (only they can have it changed). Unknown counts as yes.
    try { if (user) state.owner = (await user.isOwner()) !== false; } catch {}
    await shipped();
    return state;
  })();

  // One line the page can show about where things stand: hosted/ui.js listens for it.
  //   kind: 'saving' | 'saved' | 'error' | 'unsaved' (nothing is being kept this visit)
  let last = null;
  function status(kind, message = '') {
    last = { kind, message };
    window.dispatchEvent(new CustomEvent('ll:status', { detail: last }));
  }

  return { state, ready, status, lastStatus: () => last };
})();
