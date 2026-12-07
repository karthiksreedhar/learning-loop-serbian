// Loaded after app.js. The parts of the page that are different in a hosted copy:
// the "You" sheet (no sign-in, no API key), the exports (saved through Claude, not downloaded
// from a server), a line about saving, a redraw when another device changed the data, the cards
// Claude sent, and bringing in a whole backup from another Learning Loop.
// app.js is a plain script, so its functions ($, esc, toast, openSheet, copyText, refresh) are in reach here.

(function () {
  'use strict';
  const platform = window.llPlatform;

  // ---------- where things stand: "Saving…", a failure, or "nothing is kept on this visit" ----------

  const pill = document.createElement('div');
  pill.id = 'll-status';
  pill.hidden = true;
  pill.setAttribute('role', 'status');
  document.body.appendChild(pill);
  let slow = null;
  function show({ kind, message }) {
    clearTimeout(slow);
    if (kind === 'saved') { pill.hidden = true; return; }
    // A write that lands at once is not worth a flicker: "Saving…" only shows when it takes a while.
    // A long one (a backup being brought in) says how far it has got, and that shows straight away.
    if (kind === 'saving' && message) { pill.className = 'saving'; pill.textContent = message; pill.hidden = false; return; }
    if (kind === 'saving') { slow = setTimeout(() => { pill.className = 'saving'; pill.textContent = 'Saving…'; pill.hidden = false; }, 1500); return; }
    pill.className = kind;
    pill.textContent = message || (kind === 'unsaved' ? 'Nothing you do on this visit is kept.' : 'Could not save.');
    pill.hidden = false;
  }
  window.addEventListener('ll:status', (e) => show(e.detail));
  if (platform.lastStatus()) show(platform.lastStatus());

  // Another device wrote while this page was in the background (hosted/store.js checkRemote): draw what is there now.
  window.addEventListener('ll:remote-change', () => { refresh().then(() => toast('Updated with what you did on another device.'), () => {}); });

  // ---------- the "You" sheet ----------

  $('btn-account').hidden = false;
  $('btn-account').onclick = () => openSheet((panel) => {
    const s = platform.state, last = platform.lastStatus();
    const kept = s.db && s.owner && !(last && last.kind === 'unsaved');
    panel.setAttribute('aria-label', 'About this copy');
    panel.innerHTML = `
    <div class="sheet-head">
      <h3>${s.owner ? 'Your copy' : 'Someone else\'s copy'}</h3>
      <div class="sheet-meta">${s.owner ? 'Learning Loop for Serbian, running as a page in your Claude account.' : 'Learning Loop for Serbian, on a page someone shared with you.'}</div>
      <button type="button" class="btn tiny ghost sheet-close" data-close aria-label="Close">✕</button>
    </div>
    <div class="sheet-body">
      <div class="sheet-section">
        <div class="sheet-label">Your cards and notes</div>
        <p class="muted small">${kept
    ? 'Kept with this page, in your Claude account. Only you can open them, even if the link is shared by mistake.'
    : esc((last && last.message) || 'Nothing you do on this visit is kept.')}</p>
      </div>
      <div class="sheet-section">
        <div class="sheet-label">The tutor</div>
        <p class="muted small">${s.sample
    ? 'Explanations, chat, stories, songs and exercises are written by Claude on your own plan, so they count toward your usage. The first one on a visit asks your permission.'
    : 'Claude is not available in this view, so explanations, chat, stories and exercises are off. Reviewing your cards still works.'}</p>
      </div>
      <div class="sheet-section">
        <div class="sheet-label">The voice</div>
        <p class="muted small">${s.tts
    ? 'Cards and stories are read aloud in Claude\'s voice. If it is switched off, this device\'s own voices are used.'
    : 'Claude\'s voice is not available in this view, so cards are read with this device\'s own voices.'}</p>
      </div>
      <div class="sheet-section">
        <div class="sheet-label">Changing the app</div>
        <p class="muted small">${s.owner
    ? 'This copy is yours to change. In Claude, ask for what you want (another tab, a different card, a new way to practise) and it edits this page; your cards stay where they are.'
    : 'Only the person whose page this is can change how it works. To have a copy of your own to change, ask them for the Learning Loop plugin.'}</p>
      </div>
    </div>`;
  });

  // ---------- cards Claude sent ----------
  //
  // In a conversation, Claude can put cards in the page's inbox (collection `inbox`, one document per batch:
  // { cards: [{ front, back, note }] }). The page adds them through its own import, so they are tagged and
  // de-duplicated like any pasted cards, and then removes the document. Looked at when the page opens and
  // each time the learner comes back to it.

  const csv = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\s+/g, ' ').trim()}"`;
  let taking = false;
  async function takeInbox() {
    const { db, owner } = platform.state;
    if (!db || !owner || taking) return;
    taking = true;
    try {
      const snap = await db.collection('inbox').limit(20).get();
      let added = 0, got = 0;
      for (const d of snap.docs) {
        const body = d.data() || {};
        const cards = (Array.isArray(body.cards) ? body.cards : []).filter((c) => c && c.front && c.back).slice(0, 500);
        if (cards.length) {
          const text = cards.map((c) => [csv(c.front), csv(c.back), csv(c.note)].join(',')).join('\n');
          const r = await api('/api/import', { method: 'POST', body: { text, skipModel: true, source: 'claude' } });
          added += r.added || 0; got += cards.length;
          await window.__llRequire('/app/lib/store.js').settle();   // in the deck for good before the batch is thrown away
        }
        await db.collection('inbox').doc(d.id).delete();
      }
      if (got) { await refresh(); toast(added ? `Added ${added} card${added === 1 ? '' : 's'} Claude sent.` : 'The cards Claude sent were already in your deck.'); }
    } catch (e) { console.error('Learning Loop: the inbox could not be read.', e); }
    finally { taking = false; }
  }
  platform.ready.then(() => setTimeout(takeInbox, 1200));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') takeInbox(); });

  // ---------- a whole backup ----------
  //
  // Someone who used Learning Loop before brings everything with one file (hosted/store.js, restore()): cards
  // with their explanations, the review history, the tutor's notes, practice sets, chats, stories, songs and
  // exercises. The file is chosen on the Cards tab, described before anything changes, and replaces this copy.

  const store = () => window.__llRequire('/app/lib/store.js');
  const many = (k, one, more) => `${Number(k).toLocaleString('en-US')} ${k === 1 ? one : more}`;
  const listed = (parts) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts.join(''));

  if (platform.state.owner !== false && $('import-form')) {
    const fold = document.createElement('details');
    fold.className = 'settled import-help';
    fold.id = 'll-backup';
    fold.innerHTML = `
      <summary>Bring everything from a Learning Loop backup</summary>
      <div class="import-help-body">
        <p>Used Learning Loop before? If you were given a backup file (its name ends in <code>.json</code>), choose it here. It brings your cards with their explanations, your review history, the tutor's notes, practice sets, chats, stories, songs and exercises, and it replaces whatever is in this copy.</p>
        <div class="row">
          <label class="btn" for="ll-backup-file">Choose the backup file…</label>
          <input type="file" id="ll-backup-file" accept=".json,application/json" hidden>
          <span class="muted small" id="ll-backup-status" role="status"></span>
        </div>
        <div id="ll-backup-confirm" hidden>
          <p class="import-summary" id="ll-backup-summary"></p>
          <div class="row">
            <button type="button" class="btn primary" id="ll-backup-go">Bring it in</button>
            <button type="button" class="btn ghost" id="ll-backup-cancel">Cancel</button>
          </div>
        </div>
      </div>`;
    $('import-form').appendChild(fold);

    const input = $('ll-backup-file'), box = $('ll-backup-confirm'), go = $('ll-backup-go'), cancel = $('ll-backup-cancel');
    const say = (text) => { $('ll-backup-status').textContent = text; };
    let chosen = null;
    const forget = () => { chosen = null; box.hidden = true; input.value = ''; };

    input.onchange = async () => {
      const file = input.files && input.files[0];
      forget();
      if (!file) return;
      say('Reading the file…');
      try {
        let backup;
        try { backup = JSON.parse(await file.text()); } catch { throw new Error('That is not a Learning Loop backup file.'); }
        await store().init();
        const look = store().inspect(backup);
        if (look.error) throw new Error(look.error);
        const c = look.counts;
        const holds = [
          `${many(c.cards, 'card', 'cards')}${c.explanations ? ` (${c.explanations.toLocaleString('en-US')} with explanations)` : ''}`,
          c.reviews && many(c.reviews, 'review', 'reviews'), c.notes && many(c.notes, 'tutor note', 'tutor notes'),
          c.practice && many(c.practice, 'practice set', 'practice sets'), c.chats && many(c.chats, 'chat', 'chats'),
          c.stories && many(c.stories, 'story', 'stories'), c.songs && many(c.songs, 'song', 'songs'), c.exercises && many(c.exercises, 'exercise', 'exercises'),
        ].filter(Boolean);
        const when = look.exportedAt && !Number.isNaN(Date.parse(look.exportedAt)) ? `, saved on ${new Date(look.exportedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}` : '';
        const full = look.here.cards || look.here.reviews;
        $('ll-backup-summary').textContent = `This backup holds ${listed(holds)}${when}.`
          + (full ? ` It replaces everything in this copy: ${listed([many(look.here.cards, 'card', 'cards'), look.here.reviews && many(look.here.reviews, 'review', 'reviews')].filter(Boolean))}.` : '')
          + (look.kept ? '' : ' Nothing is kept on this visit, so it would be here only until you close the page.');
        go.textContent = full ? 'Replace this copy with the backup' : 'Bring it in';
        chosen = backup;
        box.hidden = false;
        say('');
      } catch (e) { forget(); say(e.message || 'That file could not be read.'); }
    };
    cancel.onclick = () => { forget(); say(''); };
    go.onclick = async () => {
      if (!chosen) return;
      const backup = chosen;
      go.disabled = cancel.disabled = input.disabled = true;
      say('Bringing it in. This can take a minute or two: keep this page open.');
      try {
        const r = await store().restore(backup);
        forget();
        state.current = null;
        await refresh();
        const done = !r.kept ? `${many(r.cards, 'card', 'cards')} and their history are here for this visit only.`
          : r.saved ? `Done: ${many(r.cards, 'card', 'cards')} and their history are in this copy.`
            : 'Your backup is here and still being saved. Keep this page open until the note at the bottom left is gone.';
        say(done);
        toast(done);
      } catch (e) { say(e.message || 'The backup could not be brought in.'); }
      finally { go.disabled = cancel.disabled = input.disabled = false; }
    };

    // The first screen of an empty copy points here too.
    const first = $('review-empty');
    if (first) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.innerHTML = 'Used Learning Loop before? <a href="#cards" id="ll-backup-link">Bring a backup</a> to carry on where you left off.';
      first.appendChild(p);
      $('ll-backup-link').onclick = () => { fold.open = true; setTimeout(() => fold.scrollIntoView({ block: 'center' }), 120); };
    }

    // A backup that an earlier visit started and did not finish (the page was closed while it was saving).
    platform.ready.then(() => store().init()).then(() => {
      if (!store().interrupted()) return;
      fold.open = true;
      say('A backup was only partly brought in last time. Choose the file again to finish.');
      platform.status('error', 'A backup was only partly brought in last time. On the Cards tab, choose the file again to finish.');
    }).catch(() => {});
  }

  // ---------- exports ----------

  async function exportFile(url, filename, button) {
    button.disabled = true;
    try {
      const res = await fetch(url);
      const text = await res.text();
      if (!res.ok) throw new Error('Could not build the export.');
      if (!text.trim()) return toast('Nothing to export yet.');
      const downloads = platform.state.downloads;
      if (downloads) {
        try { await downloads.save({ filename, data: text }); return; }
        catch (e) { if (e && e.code === 'declined') return; }   // any other refusal: offer the text another way
      }
      await copyText(text);
      toast('Copied. Paste it into a text file to import it elsewhere.');
    } catch (e) { toast(e.message || 'Could not export.'); }
    finally { button.disabled = false; }
  }
  const duo = $('btn-export-duocards'), anki = $('btn-export-anki');
  if (duo) duo.onclick = () => exportFile('/api/export.csv', 'learning-loop-duocards.csv', duo);
  if (anki) anki.onclick = () => exportFile('/api/export.tsv', 'learning-loop-anki.txt', anki);   // tab-separated; Anki imports .txt
})();
