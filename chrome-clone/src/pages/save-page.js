'use strict';

(() => {
  const bridge = window.chromeClone;
  const $ = (id) => document.getElementById(id);
  const formatEl = $('saveFormat');
  const filenameEl = $('saveFilename');
  const statusEl = $('saveStatus');
  const runBtn = $('saveRunBtn');
  const infoEl = $('saveSourceInfo');

  let baseName = 'page';
  const extFor = (format) => (format === 'single' ? '.mhtml' : '.html');
  function syncFilename(keepStem) {
    if (!filenameEl) return;
    const stem = keepStem
      ? filenameEl.value.replace(/\.(html?|mhtml|mht)$/i, '')
      : baseName;
    filenameEl.value = `${stem || 'page'}${extFor(formatEl ? formatEl.value : 'complete')}`;
  }
  function setStatus(text) { if (statusEl) statusEl.textContent = text || ''; }

  async function close() {
    try { await bridge.action('savepage.close', {}); } catch { /* ignore */ }
  }

  async function run() {
    if (!runBtn) return;
    runBtn.disabled = true;
    setStatus('Saving…');
    try {
      const res = await bridge.action('savepage.run', {
        format: formatEl ? formatEl.value : 'complete',
        filename: filenameEl ? filenameEl.value : '',
      });
      if (res && res.actionError) {
        setStatus(res.actionError);
        runBtn.disabled = false;
        return;
      }
      const out = (res && res.actionResult) || {};
      if (out.saved) {
        setStatus(`Saved to ${out.path || 'your downloads folder'}`);
        setTimeout(close, 700);
      } else {
        setStatus('Could not save page.');
        runBtn.disabled = false;
      }
    } catch {
      setStatus('Could not save page.');
      runBtn.disabled = false;
    }
  }

  (async () => {
    if (formatEl) formatEl.addEventListener('change', () => syncFilename(true));
    if (runBtn) runBtn.addEventListener('click', run);
    const cancel = $('saveCancelBtn');
    if (cancel) cancel.addEventListener('click', close);
    try {
      const res = await bridge.action('savepage.info', {});
      const out = (res && res.actionResult) || {};
      if (!out.url) {
        if (infoEl) infoEl.textContent = 'This save dialog has expired. Go back and press Ctrl+S again.';
        if (runBtn) runBtn.disabled = true;
        return;
      }
      baseName = out.defaultName || 'page';
      if (infoEl) infoEl.textContent = `${out.title ? `${out.title} — ` : ''}${out.url}`;
      syncFilename(false);
      if (filenameEl) filenameEl.focus();
    } catch {
      if (infoEl) infoEl.textContent = 'Could not load save dialog.';
    }
  })();
})();
