'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const $ = (id) => document.getElementById(id);
  const listEl = $('rlList');
  const emptyEl = $('rlEmpty');
  const summaryEl = $('rlSummary');
  const searchInput = $('rlSearch');
  const addBtn = $('rlAddBtn');
  const modal = $('rlModal');
  const form = $('rlForm');
  const nameInput = $('rlName');
  const urlInput = $('rlUrl');
  const cancelBtn = $('rlCancel');
  const errorEl = $('rlError');

  // Keep in sync with sanitizeUrl() in src/main/store.js.
  const READING_SCHEMES = ['http', 'https', 'file', 'rattle', 'view-source'];

  let data = { readingList: [], favicons: {} };
  let query = '';
  const requestedFavicons = new Set();

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }

  function matches(item, q) {
    if (!q) return true;
    const needle = q.toLowerCase();
    return String(item.title || '').toLowerCase().includes(needle)
      || String(item.url || '').toLowerCase().includes(needle);
  }

  function requestMissingFavicons() {
    if (!bridge.action) return;
    const urls = [];
    for (const item of data.readingList || []) {
      const host = P.faviconHost(item.url);
      if (!host || requestedFavicons.has(host) || P.faviconData(item.url, data.favicons)) continue;
      requestedFavicons.add(host);
      urls.push(item.url);
    }
    if (urls.length) bridge.action('favicons.ensure', { urls }).catch(() => {});
  }

  function row(item) {
    const r = P.el('div', 'row' + (item.read ? ' rl-read' : ''));
    r.appendChild(P.faviconIcon(item.url, data.favicons));

    const main = P.el('div', 'row-main');
    const title = P.el('button', 'row-title', item.title || item.url);
    title.type = 'button';
    title.title = item.url;
    title.addEventListener('click', () => bridge.openUrl(item.url));
    P.bindMiddleClick(title, item.url);
    main.appendChild(title);
    main.appendChild(P.el('div', 'row-sub', item.url));
    r.appendChild(main);

    const actions = P.el('div', 'row-actions');
    const toggle = P.el('button', 'btn small');
    toggle.type = 'button';
    toggle.textContent = item.read ? 'Mark unread' : 'Mark read';
    toggle.addEventListener('click', async () => {
      const updated = await bridge.action('reading-list.update', { id: item.id, patch: { read: !item.read } });
      if (updated) { data = updated; render(); }
    });
    actions.appendChild(toggle);

    const remove = P.el('button', 'btn icon danger');
    remove.type = 'button';
    remove.title = 'Remove from reading list';
    remove.setAttribute('aria-label', `Remove ${item.title || item.url}`);
    remove.innerHTML = P.icon('trash', 18);
    remove.addEventListener('click', async () => {
      const updated = await bridge.action('reading-list.remove', { id: item.id });
      if (updated) { data = updated; render(); }
    });
    actions.appendChild(remove);
    r.appendChild(actions);
    return r;
  }

  function render() {
    const items = data.readingList || [];
    const visible = items.filter((item) => matches(item, query));
    listEl.replaceChildren(...visible.map(row));
    emptyEl.hidden = items.length !== 0;
    listEl.hidden = items.length === 0;
    const unread = items.filter((item) => !item.read).length;
    summaryEl.textContent = items.length
      ? `${unread} unread · ${items.length} ${items.length === 1 ? 'item' : 'items'}`
      : '';
  }

  function openModal() {
    clearError();
    form.reset();
    modal.hidden = false;
    nameInput.focus();
  }

  function closeModal() {
    modal.hidden = true;
  }

  addBtn.addEventListener('click', openModal);
  cancelBtn.addEventListener('click', closeModal);
  modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(); });
  window.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !modal.hidden) closeModal(); });
  nameInput.addEventListener('input', clearError);
  urlInput.addEventListener('input', clearError);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearError();
    const result = P.parseUrlInput(urlInput.value, READING_SCHEMES);
    if (!result.ok) {
      showError('Enter a valid http or https address.');
      urlInput.focus();
      return;
    }
    const title = nameInput.value.trim() || P.hostOf(result.url) || result.url;
    try {
      const updated = await bridge.action('reading-list.add', { url: result.url, title });
      if (!updated || updated.actionError) {
        showError('Couldn’t add this page. Please try again.');
        return;
      }
      data = updated;
      requestMissingFavicons();
      render();
      closeModal();
    } catch {
      showError('Couldn’t add this page. Please try again.');
    }
  });

  searchInput.addEventListener('input', P.debounce(() => {
    query = searchInput.value;
    render();
  }, 50));

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) P.setTheme(message.theme);
    if (message.data) {
      data = message.data;
      requestMissingFavicons();
      render();
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
      data = boot.data || data;
      requestMissingFavicons();
      render();
    } catch {
      render();
    }
  })();
})();
