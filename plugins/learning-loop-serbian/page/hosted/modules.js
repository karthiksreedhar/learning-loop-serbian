// Learning Loop, hosted: the app's own server code runs inside this page.
//
// The files under server/ are the app's Node modules as they are (server.js
// and lib/*.js), each wrapped in a function by scripts/build-hosted.js. This
// file gives them what Node gave them: require(), a few built-in modules cut
// down to what the app uses, and a small stand-in for express whose routes
// are called directly instead of over the network (hosted/boot.js sends every
// fetch('/api/...') here).
//
// Five modules are replaced rather than wrapped, because they are the ones
// that touched the outside world: lib/store.js (the database), lib/llm.js
// (the model), lib/tts.js (the voice), lib/settings.js (the API key) and
// lib/profiles.js (sign-in). Their replacements are the files of the same
// names in hosted/.

(function () {
  'use strict';

  const defs = new Map();    // path → wrapped module
  const cache = new Map();   // path → { exports }

  // ---------- path ----------
  const norm = (p) => {
    const out = [];
    for (const s of String(p).split('/')) { if (!s || s === '.') continue; if (s === '..') out.pop(); else out.push(s); }
    return '/' + out.join('/');
  };
  const path = {
    sep: '/',
    join: (...a) => norm(a.join('/')),
    resolve: (...a) => norm(a.join('/')),
    basename: (p) => String(p).split('/').filter(Boolean).pop() || '',
    dirname: (p) => norm(String(p) + '/..'),
  };

  // ---------- fs: the few files that ship with the page (starter decks), held in memory ----------
  const files = new Map();
  const missing = (p) => Object.assign(new Error(`ENOENT: no such file or directory, ${p}`), { code: 'ENOENT' });
  const fs = {
    existsSync: (p) => { p = norm(p); return files.has(p) || [...files.keys()].some((f) => f.startsWith(p + '/')); },
    readdirSync: (p) => {
      const dir = norm(p) + '/', names = new Set();
      for (const f of files.keys()) if (f.startsWith(dir)) names.add(f.slice(dir.length).split('/')[0]);
      if (!names.size) throw missing(p);
      return [...names].sort();
    },
    readFileSync: (p) => { p = norm(p); if (!files.has(p)) throw missing(p); return files.get(p); },
    writeFileSync: (p, data) => { files.set(norm(p), String(data)); },
    appendFileSync: (p, data) => { p = norm(p); files.set(p, (files.get(p) || '') + String(data)); },
    mkdirSync: () => {},
    unlinkSync: (p) => { files.delete(norm(p)); },
  };

  // ---------- crypto: random ids only ----------
  const unavailable = (what) => () => { throw new Error(`${what} is not available in the hosted page.`); };
  const crypto = {
    randomBytes: (n) => {
      const b = new Uint8Array(n);
      window.crypto.getRandomValues(b);
      return { toString: () => [...b].map((x) => x.toString(16).padStart(2, '0')).join('') };
    },
    createHash: unavailable('crypto.createHash'),
    createHmac: unavailable('crypto.createHmac'),
    timingSafeEqual: unavailable('crypto.timingSafeEqual'),
  };

  // ---------- express: routes registered as on the server, called in the page ----------
  function express() {
    const layers = [];
    const compile = (pattern) => {
      const keys = [];
      const source = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:([A-Za-z_]\w*)/g, (_, k) => { keys.push(k); return '([^/]+)'; });
      return { re: new RegExp(`^${source}/?$`), keys };
    };
    const route = (method) => (pattern, ...fns) => { layers.push({ method, ...compile(pattern), fn: fns[fns.length - 1] }); return app; };
    const app = {
      set: () => app,
      listen: () => app,
      use(a, b) {
        const fn = typeof a === 'function' ? a : b;
        if (typeof fn === 'function') layers.push({ prefix: typeof a === 'string' ? a : '', fn });
        return app;
      },
      get: route('GET'), post: route('POST'), put: route('PUT'), patch: route('PATCH'), delete: route('DELETE'),

      // One request, start to finish. Resolves { status, headers, body } where body is a string.
      handle(method, url, body) {
        const u = new URL(url, 'http://app.local');
        return new Promise((resolve) => {
          let sent = false;
          const finish = (status, headers, payload) => {
            if (sent) return;
            sent = true; res.headersSent = true;
            resolve({ status, headers, body: payload });
          };
          const req = { method, url, path: u.pathname, query: Object.fromEntries(u.searchParams), params: {}, body, headers: {}, secure: true };
          const res = {
            statusCode: 200, headers: {}, headersSent: false,
            status(c) { res.statusCode = c; return res; },
            set(k, v) { if (k && typeof k === 'object') Object.assign(res.headers, k); else res.headers[k] = v; return res; },
            setHeader(k, v) { res.headers[k] = v; return res; },
            type(t) { res.headers['Content-Type'] = t; return res; },
            json(b) { finish(res.statusCode, { ...res.headers, 'Content-Type': 'application/json' }, JSON.stringify(b === undefined ? null : b)); return res; },
            // An object is JSON (the voice routes send a description of the clip, not bytes); anything else is text.
            send(b) { if (b && typeof b === 'object') return res.json(b); finish(res.statusCode, res.headers, String(b ?? '')); return res; },
            redirect() { finish(404, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Not here.' })); return res; },
            sendFile() { finish(404, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Not here.' })); return res; },
          };
          const fail = (e) => { console.error(e); finish(500, { 'Content-Type': 'application/json' }, JSON.stringify({ error: e?.message || String(e) })); };
          let i = 0;
          const next = (err) => {
            if (err) return fail(err);
            while (i < layers.length) {
              const L = layers[i++];
              if (L.re) {
                if (L.method !== method) continue;
                const m = L.re.exec(req.path);
                if (!m) continue;
                req.params = Object.fromEntries(L.keys.map((k, j) => [k, decodeURIComponent(m[j + 1])]));
              } else if (L.prefix && !(req.path === L.prefix || req.path.startsWith(L.prefix + '/'))) continue;
              try {
                const r = L.fn(req, res, next);
                if (r && typeof r.catch === 'function') r.catch(fail);
              } catch (e) { fail(e); }
              return;
            }
            finish(404, { 'Content-Type': 'application/json' }, JSON.stringify({ error: `No route for ${method} ${req.path}` }));
          };
          next();
        });
      },
    };
    return app;
  }
  const passThrough = () => (req, res, next) => next();
  express.json = express.text = express.urlencoded = express.static = passThrough;

  // ---------- process ----------
  let zone = 'America/New_York';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || zone; } catch {}
  const process = {
    env: {
      LANGUAGE: 'sr',          // this copy teaches Serbian (lib/language.js)
      EXPLAIN_AHEAD: '0',      // an explanation is written when a card is first revealed, never in the background (each one is a call on the learner's Claude plan)
      LEARNER_TZ: zone,        // "today" is the learner's own day (lib/cards.js)
    },
    nextTick: (fn, ...a) => Promise.resolve().then(() => fn(...a)),
  };
  const later = (fn, ...a) => setTimeout(fn, 0, ...a);

  // The Anthropic SDK is not here: lib/llm.js is replaced by hosted/llm.js, which asks Claude through the page.
  class Anthropic { constructor() { throw new Error('The Anthropic SDK is not available in the hosted page.'); } }
  Anthropic.AuthenticationError = class AuthenticationError extends Error {};

  const builtins = {
    fs, path, crypto, express,
    '@vercel/functions': { waitUntil() {} },
    '@anthropic-ai/sdk': Anthropic,
  };

  function makeRequire(from) {
    return function require(spec) {
      if (builtins[spec]) return builtins[spec];
      let p = spec.startsWith('.') ? path.join(path.dirname(from), spec) : spec.startsWith('/') ? norm(spec) : null;
      if (!p) throw new Error(`Module "${spec}" is not available in the hosted page (asked for by ${from}).`);
      if (!defs.has(p) && defs.has(p + '.js')) p += '.js';
      if (!defs.has(p)) throw new Error(`Unknown module "${spec}" (asked for by ${from}).`);
      if (cache.has(p)) return cache.get(p).exports;
      const module = { id: p, exports: {} };
      cache.set(p, module);
      try {
        defs.get(p).call(module.exports, makeRequire(p), module, module.exports, path.dirname(p), p, process, undefined, later);
      } catch (e) { cache.delete(p); throw e; }
      return module.exports;
    };
  }

  window.__llDefine = (name, fn) => { defs.set(norm(name), fn); };
  window.__llRequire = makeRequire('/app/boot.js');
  window.__llFiles = files;
  window.__llProcess = process;
})();
