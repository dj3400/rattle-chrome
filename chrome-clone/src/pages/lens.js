'use strict';

(() => {
  const bridge = window.chromeClone;
  const $ = (id) => document.getElementById(id);
  const img = $('lensImg');
  const stage = $('lensStage');
  const crop = $('lensCrop');
  const loading = $('lensLoading');
  const statusEl = $('lensStatus');
  const sourceEl = $('lensSource');
  const searchBtn = $('lensSearchBtn');
  const fullBtn = $('lensFullSearchBtn');
  const backBtn = $('lensBackBtn');

  // Crop state in fractions of the stage (0..1), or null = whole image.
  let cropRect = null;
  let dragStart = null;
  let dragCurrent = null;
  let imageUrl = '';

  function setStatus(text) { if (statusEl) statusEl.textContent = text || ''; }

  function clamp01(v) { return Math.min(1, Math.max(0, v)); }

  function renderCrop() {
    if (!crop || !stage) return;
    if (!cropRect) { crop.hidden = true; return; }
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (!w || !h) { crop.hidden = true; return; }
    crop.hidden = false;
    crop.style.left = `${cropRect.x * w}px`;
    crop.style.top = `${cropRect.y * h}px`;
    crop.style.width = `${Math.max(2, cropRect.w * w)}px`;
    crop.style.height = `${Math.max(2, cropRect.h * h)}px`;
  }

  function setWholeImage() {
    cropRect = null;
    dragStart = null;
    dragCurrent = null;
    renderCrop();
  }

  function posFromEvent(event) {
    const r = stage.getBoundingClientRect();
    if (!r.width || !r.height) return { x: 0, y: 0 };
    return {
      x: clamp01((event.clientX - r.left) / r.width),
      y: clamp01((event.clientY - r.top) / r.height),
    };
  }

  function rectFrom(a, b) {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return { x, y, w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  }

  stage.addEventListener('pointerdown', (event) => {
    if (!img || !img.complete || !img.naturalWidth) return;
    event.preventDefault();
    stage.setPointerCapture(event.pointerId);
    const p = posFromEvent(event);
    dragStart = p;
    dragCurrent = p;
    cropRect = rectFrom(p, p);
    renderCrop();
  });
  stage.addEventListener('pointermove', (event) => {
    if (!dragStart) return;
    dragCurrent = posFromEvent(event);
    cropRect = rectFrom(dragStart, dragCurrent);
    renderCrop();
  });
  function endDrag(event) {
    if (!dragStart) return;
    dragStart = null;
    // A tiny drag (<1% either way) counts as a click: back to whole image.
    if (cropRect && (cropRect.w < 0.01 || cropRect.h < 0.01)) setWholeImage();
  }
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setWholeImage();
  });
  window.addEventListener('resize', renderCrop);

  async function search() {
    if (!imageUrl) { setStatus('This Lens search has expired. Right-click the image and choose Search image with Google Lens again.'); return; }
    searchBtn.disabled = true;
    setStatus('');
    try {
      const res = await bridge.action('lens.search', { rect: cropRect ? { ...cropRect } : null });
      if (res && res.actionError) { setStatus(res.actionError); searchBtn.disabled = false; return; }
      setStatus('Opening Google Lens…');
    } catch {
      setStatus('Could not open Google Lens. Please try again.');
      searchBtn.disabled = false;
    }
  }

  (async () => {
    if (searchBtn) searchBtn.addEventListener('click', search);
    if (fullBtn) fullBtn.addEventListener('click', () => { setWholeImage(); search(); });
    if (backBtn) backBtn.addEventListener('click', async () => {
      try { await bridge.action('lens.close', {}); } catch { /* ignore */ }
    });
    try {
      const res = await bridge.action('lens.info', {});
      const out = (res && res.actionResult) || {};
      if (!out.url) {
        if (loading) loading.textContent = 'This Lens search has expired. Go back and right-click the image again.';
        if (searchBtn) searchBtn.disabled = true;
        if (fullBtn) fullBtn.disabled = true;
        return;
      }
      imageUrl = out.url;
      if (sourceEl) sourceEl.textContent = out.sourceUrl ? `From ${out.sourceUrl}` : out.url;
      img.addEventListener('load', () => {
        if (loading) loading.hidden = true;
        if (searchBtn) searchBtn.disabled = false;
        renderCrop();
      });
      img.addEventListener('error', () => {
        if (loading) loading.textContent = 'Could not load this image. Go back and try again.';
      });
      img.src = out.url;
    } catch {
      if (loading) loading.textContent = 'Could not load Lens.';
    }
  })();
})();
