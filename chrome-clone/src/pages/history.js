'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const listEl = document.getElementById('historyList');
  const summaryEl = document.getElementById('historySummary');
  const searchInput = document.getElementById('historySearch');
  const clearDataBtn = document.getElementById('clearDataBtn');
  const closedSection = document.getElementById('closedSection');
  const closedCard = document.getElementById('closedCard');

  let data = { history: [] };
  let query = '';
  const requestedFavicons = new Set();
  let sortedEntries = null;
  let sortedSource = null;
  let sortedSourceLength = -1;
  let sortedFirstId = null;
  let sortedLastId = null;
  // Rows are cached by entry id + content signature so filtering/searching and
  // data refreshes reuse existing nodes instead of rebuilding hundreds of rows
  // (and their favicons) on every keystroke.
  const rowCache = new Map();

  // Windowed rendering: profiles can hold thousands of history entries and
  // building a DOM row for every one blocked the page for hundreds of ms
  // (measured 674ms longtask with 8000 entries). Render the first chunk,
  // then append more as the sentinel nears the viewport while scrolling —
  // the same lazy pattern Chrome uses. Filtering still runs over the full
  // set; only DOM construction is windowed.
  const PAGE_SIZE = 100;
  let visibleEntries = [];
  let renderedCount = 0;
  let currentDayKey = '';
  let currentCard = null;
  const sentinel = P.el('div', 'history-sentinel');
  sentinel.setAttribute('aria-hidden', 'true');
  if (listEl.parentNode) listEl.after(sentinel);
  const sentinelObserver = typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver((observed) => {
        if (observed.some((entry) => entry.isIntersecting)) renderMore();
      }, { rootMargin: '800px 0px' })
    : null;
  if (sentinelObserver) sentinelObserver.observe(sentinel);

  function renderMore() {
    if (renderedCount >= visibleEntries.length) return;
    const end = Math.min(visibleEntries.length, renderedCount + PAGE_SIZE);
    const fragment = document.createDocumentFragment();
    for (let i = renderedCount; i < end; i++) {
      const entry = visibleEntries[i];
      const key = P.dayKey(entry.lastVisitTime);
      if (key !== currentDayKey) {
        currentDayKey = key;
        currentCard = P.el('div', 'card');
        currentCard.appendChild(P.el('div', 'card-title', P.dayLabel(entry.lastVisitTime)));
        fragment.appendChild(currentCard);
      }
      currentCard.appendChild(historyRow(entry));
    }
    listEl.appendChild(fragment);
    renderedCount = end;
  }

  function historyRow(entry) {
    const fav = P.faviconData(entry.url, data.favicons);
    const signature = `${entry.id}|${entry.title || ''}|${entry.url || ''}|${entry.lastVisitTime || 0}|${entry.visitCount || 0}|${fav ? `${fav.length}:${fav.slice(0, 24)}` : ''}`;
    const cached = rowCache.get(entry.id);
    if (cached && cached._rattleSignature === signature) return cached;
    const row = P.el('div', 'row');
    row._rattleSignature = signature;
    // Chrome's history rows are single-line: time, favicon, title, URL.
    row.appendChild(P.el('span', 'row-time', P.formatTime(entry.lastVisitTime)));
    row.appendChild(P.faviconIcon(entry.url, data.favicons));

    const main = P.el('div', 'row-main');
    const title = P.el('button', 'row-title', entry.title || entry.url);
    title.type = 'button';
    title.title = entry.url;
    title.dataset.historyUrl = entry.url;
    P.bindMiddleClick(title, entry.url);
    main.appendChild(title);
    let hostPath;
    try { const u = new URL(entry.url); hostPath = u.hostname + (u.pathname && u.pathname !== '/' ? u.pathname : ''); } catch { hostPath = entry.url; }
    main.appendChild(P.el('div', 'row-sub', `${hostPath}${entry.visitCount > 1 ? ` · ${entry.visitCount} visits` : ''}`));
    row.appendChild(main);

    const actions = P.el('div', 'row-actions');
    const remove = P.el('button', 'btn icon');
    remove.type = 'button';
    remove.title = 'Remove from history';
    remove.setAttribute('aria-label', `Remove ${entry.title || entry.url} from history`);
    remove.innerHTML = P.icon('close', 18);
    remove.dataset.historyRemove = entry.id;
    actions.appendChild(remove);
    row.appendChild(actions);
    rowCache.set(entry.id, row);
    return row;
  }

  function closedRow(entry) {
    const row = P.el('div', 'row');
    row.appendChild(P.faviconIcon(entry.url, data.favicons));
    const main = P.el('div', 'row-main');
    const title = P.el('button', 'row-title', entry.title || entry.url);
    title.type = 'button';
    title.title = entry.url;
    title.dataset.closedRestore = entry.index;
    main.appendChild(title);
    let hostPath;
    try { const u = new URL(entry.url); hostPath = u.hostname + (u.pathname && u.pathname !== '/' ? u.pathname : ''); } catch { hostPath = entry.url; }
    main.appendChild(P.el('div', 'row-sub', hostPath));
    row.appendChild(main);
    const actions = P.el('div', 'row-actions');
    const restore = P.el('button', 'btn icon');
    restore.type = 'button';
    restore.title = 'Restore tab';
    restore.setAttribute('aria-label', `Restore ${(entry.title || entry.url)}`);
    restore.innerHTML = P.icon('history', 18);
    restore.dataset.closedRestore = entry.index;
    actions.appendChild(restore);
    const remove = P.el('button', 'btn icon');
    remove.type = 'button';
    remove.title = 'Remove from recently closed';
    remove.setAttribute('aria-label', `Remove ${entry.title || entry.url} from recently closed`);
    remove.innerHTML = P.icon('close', 18);
    remove.dataset.closedRemove = entry.index;
    actions.appendChild(remove);
    row.appendChild(actions);
    return row;
  }

  closedCard.addEventListener('click', async (event) => {
    const target = event.target && event.target.closest ? event.target.closest('[data-closed-restore],[data-closed-remove]') : null;
    if (!target) return;
    if (target.dataset.closedRestore != null) {
      await bridge.action('history.closed-restore', { index: Number(target.dataset.closedRestore) });
    } else if (target.dataset.closedRemove != null) {
      await bridge.action('history.closed-remove', { index: Number(target.dataset.closedRemove) });
    }
  });

  listEl.addEventListener('click', async (event) => {
    const target = event.target && event.target.closest ? event.target.closest('[data-history-url],[data-history-remove]') : null;
    if (!target) return;
    if (target.dataset.historyUrl) {
      bridge.openUrl(target.dataset.historyUrl);
      return;
    }
    if (target.dataset.historyRemove) {
      const updated = await bridge.action('history.remove', { ids: [target.dataset.historyRemove] });
      if (updated) {
        data = updated;
        render();
      }
    }
  });

  function requestMissingFavicons() {
    if (!bridge.action) return;
    const urls = [];
    for (const entry of data.history || []) {
      const host = P.faviconHost(entry.url);
      if (!host || requestedFavicons.has(host) || P.faviconData(entry.url, data.favicons)) continue;
      requestedFavicons.add(host);
      urls.push(entry.url);
    }
    if (urls.length) bridge.action('favicons.ensure', { urls }).catch(() => {});
  }

  function filteredHistory() {
    const q = query.trim().toLowerCase();
    const source = data.history || [];
    // History only changes when the data push delivers a new array; cache the
    // sorted view instead of copying and sorting every entry on each keystroke.
    if (sortedSource !== source || sortedSourceLength !== source.length || sortedFirstId !== (source[0] && source[0].id) || sortedLastId !== (source[source.length - 1] && source[source.length - 1].id)) {
      sortedSource = source;
      sortedSourceLength = source.length;
      sortedFirstId = source[0] && source[0].id;
      sortedLastId = source[source.length - 1] && source[source.length - 1].id;
      sortedEntries = [...source].sort((a, b) => b.lastVisitTime - a.lastVisitTime);
    }
    const entries = sortedEntries;
    if (!q) return entries;
    const tokens = q.split(/\s+/).filter(Boolean);
    return entries.filter((entry) => tokens.every((token) =>
      String(entry.title || '').toLowerCase().includes(token) || String(entry.url || '').toLowerCase().includes(token)));
  }

  function renderClosed() {
    const closed = data.closedTabs || [];
    closedSection.hidden = closed.length === 0;
    if (!closed.length) return;
    closedCard.textContent = '';
    for (const entry of closed) closedCard.appendChild(closedRow(entry));
  }

  function render() {
    renderClosed();
    const all = data.history || [];
    const entries = filteredHistory();
    summaryEl.textContent = all.length === 0
      ? 'Pages you visit appear here.'
      : `${all.length} ${all.length === 1 ? 'entry' : 'entries'}`;
    clearDataBtn.disabled = all.length === 0;

    listEl.textContent = '';
    if (entries.length === 0) {
      const empty = P.el('div', 'empty');
      empty.innerHTML = P.icon('history', 56);
      empty.appendChild(P.el('h2', '', all.length === 0 ? 'Your browsing history will appear here' : 'No history entries found'));
      empty.appendChild(P.el('p', '', all.length === 0
        ? 'Pages you visit and searches you make are saved here so you can pick up where you left off.'
        : 'Try a different search term.'));
      listEl.appendChild(empty);
      return;
    }

    // Chrome groups visits under a card-title header inside the card.
    // Only the first window is built now; renderMore() appends the rest
    // as the user scrolls (see sentinel above).
    visibleEntries = entries;
    renderedCount = 0;
    currentDayKey = '';
    currentCard = null;
    renderMore();
    // Drop cached rows that no longer exist (history cleared/trimmed).
    if (rowCache.size > all.length * 2 + 32) {
      const live = new Set(all.map((entry) => entry.id));
      for (const id of [...rowCache.keys()]) if (!live.has(id)) rowCache.delete(id);
    }
  }

  searchInput.addEventListener('input', P.debounce(() => {
    query = searchInput.value;
    render();
  }, 50));

  // The shell owns the clear-data confirmation dialog for every entry point.
  clearDataBtn.addEventListener('click', () => {
    bridge.action('clear-browsing-data', {});
  });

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
