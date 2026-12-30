'use strict';

(() => {
  const bridge = window.chromeClone;
  const $ = (id) => document.getElementById(id);
  const titleEl = $('printTitle');
  const metaEl = $('printMeta');
  const statusEl = $('printStatus');
  const embedEl = $('printPreviewEmbed');
  const emptyEl = $('printPreviewEmpty');
  const destEl = $('printDestination');
  const rangeInput = $('printRange');
  const copiesInput = $('printCopies');
  const runBtn = $('printRunBtn');
  const sourceInfoEl = $('printSourceInfo');

  function setStatus(text) { if (statusEl) statusEl.textContent = text || ''; }
  function collectOptions() {
    const mode = document.querySelector('input[name="pagesMode"]:checked');
    return {
      pagesMode: mode ? mode.value : 'all',
      pageRange: rangeInput ? rangeInput.value : '',
      copies: Math.max(1, Math.min(999, Number(copiesInput && copiesInput.value) || 1)),
      orientation: ($('printOrientation') || {}).value || 'portrait',
      paper: ($('printPaper') || {}).value || 'Letter',
      color: ($('printColor') || {}).value || 'color',
      margins: ($('printMargins') || {}).value || 'default',
      duplex: ($('printDuplex') || {}).value || 'single',
      headersFooters: Boolean($('printHeadersFooters') && $('printHeadersFooters').checked),
      background: Boolean($('printBackground') && $('printBackground').checked),
    };
  }
  function updateRunLabel() {
    if (!runBtn) return;
    runBtn.textContent = destEl && destEl.value === 'pdf' ? 'Save as PDF' : 'Print';
    // Duplex is a printer setting; it has no meaning for Save as PDF.
    const duplexEl = $('printDuplex');
    if (duplexEl) {
      const isPdf = !destEl || destEl.value === 'pdf';
      duplexEl.disabled = isPdf;
      duplexEl.title = isPdf ? 'Two-sided printing applies to a printer destination' : '';
    }
  }

  let refreshTimer = 0;
  async function refreshPreview() {
    setStatus('Updating preview…');
    try {
      const res = await bridge.action('print.preview', { options: collectOptions() });
      if (res && res.actionError) { setStatus(res.actionError); return; }
      const out = (res && res.actionResult) || {};
      if (out.pdfBase64 && embedEl) {
        embedEl.src = `data:application/pdf;base64,${out.pdfBase64}`;
        embedEl.hidden = false;
        if (emptyEl) emptyEl.hidden = true;
      }
      if (metaEl) metaEl.textContent = out.pages ? `${out.pages} page${out.pages === 1 ? '' : 's'}` : '';
      setStatus('');
    } catch {
      setStatus('Preview failed to load.');
    }
  }
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshPreview, 450);
  }

  async function closePreview() {
    try { await bridge.action('print.close', {}); } catch { /* ignore */ }
  }

  async function runPrint() {
    if (!runBtn) return;
    runBtn.disabled = true;
    setStatus('Working…');
    try {
      const res = await bridge.action('print.run', {
        destination: destEl ? destEl.value : 'pdf',
        options: collectOptions(),
      });
      if (res && res.actionError) {
        setStatus(res.actionError);
        runBtn.disabled = false;
        return;
      }
      const out = (res && res.actionResult) || {};
      if (out.saved) setStatus(`Saved to ${out.path || 'your downloads folder'}`);
      else if (out.printed) setStatus('Sent to printer.');
      else if (out.cancelled) { setStatus(''); runBtn.disabled = false; return; }
      // Chrome returns to the page after printing/saving.
      setTimeout(closePreview, 600);
    } catch {
      setStatus('Printing failed.');
      runBtn.disabled = false;
    }
  }

  function bindEvents() {
    for (const id of ['printOrientation', 'printPaper', 'printColor', 'printMargins', 'printBackground', 'printHeadersFooters']) {
      const el = $(id);
      if (el) el.addEventListener('change', scheduleRefresh);
    }
    if (rangeInput) rangeInput.addEventListener('input', scheduleRefresh);
    document.querySelectorAll('input[name="pagesMode"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        if (rangeInput) rangeInput.disabled = radio.value !== 'range' || !radio.checked;
        scheduleRefresh();
      });
    });
    if (destEl) destEl.addEventListener('change', updateRunLabel);
    if (runBtn) runBtn.addEventListener('click', runPrint);
    const cancel = $('printCancelBtn');
    const cancel2 = $('printCancelBtn2');
    if (cancel) cancel.addEventListener('click', closePreview);
    if (cancel2) cancel2.addEventListener('click', closePreview);
  }

  (async () => {
    bindEvents();
    try {
      const res = await bridge.action('print.source', {});
      const out = (res && res.actionResult) || {};
      if (!out.url) {
        document.body.dataset.printExpired = 'true';
        if (titleEl) titleEl.textContent = 'Print preview expired';
        if (emptyEl) emptyEl.textContent = 'This print preview is no longer available. Go back to the page and press Ctrl+P again.';
        setStatus('');
        return;
      }
      if (titleEl) titleEl.textContent = out.title ? `Print — ${out.title}` : 'Print';
      if (sourceInfoEl) sourceInfoEl.textContent = out.url;
      if (destEl) {
        const labelFor = (value) => {
          if (value === 'pdf') return 'Save as PDF';
          const printer = (out.printers || []).find((p) => p.name === value);
          return printer && printer.isDefault ? `${printer.name} (default)` : value;
        };
        // Chrome groups recently used destinations at the top and
        // preselects the last one used.
        const recents = Array.isArray(out.recents) ? out.recents : [];
        if (recents.length) {
          const group = document.createElement('optgroup');
          group.label = 'Recent';
          for (const value of recents) {
            const opt = document.createElement('option');
            opt.value = value;
            opt.textContent = labelFor(value);
            group.appendChild(opt);
          }
          destEl.appendChild(group);
        }
        const pdfOpt = document.createElement('option');
        pdfOpt.value = 'pdf';
        pdfOpt.textContent = 'Save as PDF';
        destEl.appendChild(pdfOpt);
        for (const printer of out.printers || []) {
          const opt = document.createElement('option');
          opt.value = printer.name;
          opt.textContent = printer.isDefault ? `${printer.name} (default)` : printer.name;
          if (printer.isDefault) opt.selected = true;
          destEl.appendChild(opt);
        }
        if (recents.length && Array.from(destEl.options).some((o) => o.value === recents[0])) {
          destEl.value = recents[0];
        }
        if (!destEl.value) destEl.value = 'pdf';
      }
      updateRunLabel();
      await refreshPreview();
    } catch {
      if (emptyEl) emptyEl.textContent = 'Could not load print preview.';
    }
  })();
})();
