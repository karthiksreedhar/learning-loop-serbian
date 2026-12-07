// Loaded after app.js. The parts of the page that are different in a hosted copy:
// the "You" sheet (no sign-in, no API key), the exports (saved through Claude, not downloaded
// from a server), a line about saving, and a redraw when another device changed the data.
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
