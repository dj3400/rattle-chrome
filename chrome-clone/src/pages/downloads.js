'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const listEl = document.getElementById('downloadsList');
  const summaryEl = document.getElementById('downloadsSummary');
  const searchInput = document.getElementById('downloadsSearch');
  const clearBtn = document.getElementById('clearDownloadsBtn');

  let data = { downloads: [] };
  let query = '';
  const rowCache = new Map();

  function extensionOf(filename) {
    const match = /\.([a-z0-9]{1,8})$/i.exec(String(filename || ''));
    return match ? match[1].toLowerCase() : '';
  }

  function fileBadge(filename) {
    const ext = extensionOf(filename);
    const badge = P.el('span', `dl-file-icon${ext ? ` ext-${ext}` : ''}`);
    badge.textContent = ext ? ext.slice(0, 4) : 'FILE';
    return badge;
  }

  function statusLine(item) {
    if (item.state === 'completed') {
      const parts = [];
      if (item.url) {
        try { const host = new URL(item.url).hostname; if (host) parts.push(host); } catch { /* ignore */ }
      }
      parts.push(P.formatBytes(item.totalBytes || item.receivedBytes));
      if (item.endTime) parts.push(`${P.dayLabel(item.endTime)}, ${P.formatTime(item.endTime)}`);
      return parts.join(' · ');
    }
    if (item.state === 'blocked') return 'Blocked — dangerous file (Safe Browsing)';
    if (item.state === 'cancelled') return 'Cancelled';
    if (item.state === 'interrupted') return 'Failed — network or file error';
    if (item.state === 'progressing') {
      if (item.paused) return `Paused · ${P.formatBytes(item.receivedBytes)} of ${P.formatBytes(item.totalBytes)}`;
      if (item.totalBytes > 0) {
        const pct = Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100));
        return `${pct}% · ${P.formatBytes(item.receivedBytes)} of ${P.formatBytes(item.totalBytes)}`;
      }
      return `${P.formatBytes(item.receivedBytes)} downloaded`;
    }
    return item.state || '';
  }

  function filtered() {
    const q = query.trim().toLowerCase();
    const items = [...(data.downloads || [])].sort((a, b) => b.startTime - a.startTime);
    if (!q) return items;
    const tokens = q.split(/\s+/).filter(Boolean);
    return items.filter((item) => tokens.every((token) =>
      String(item.filename || '').toLowerCase().includes(token) || String(item.url || '').toLowerCase().includes(token)));
  }

  function iconButton(iconName, title, handler, danger = false) {
    const button = P.el('button', `btn icon${danger ? ' danger' : ''}`);
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = P.icon(iconName, 18);
    button.addEventListener('click', handler);
    return button;
  }

  function downloadRow(item) {
    const signature = `${item.id}|${item.filename || ''}|${item.url || ''}|${item.path || ''}|${item.state || ''}|${item.receivedBytes || 0}|${item.totalBytes || 0}|${item.paused ? 1 : 0}|${item.startTime || 0}|${item.endTime || 0}`;
    const cached = rowCache.get(item.id);
    if (cached && cached._rattleSignature === signature) return cached;
    const row = P.el('div', 'row');
    row._rattleSignature = signature;
    if (item.state === 'completed' && item.path) {
      // Chrome parity: drag a finished download out to Explorer/desktop.
      row.draggable = true;
      row.title = 'Drag to move this file out of the browser';
      row.addEventListener('dragstart', () => {
        bridge.action('downloads.start-drag', { id: item.id });
      });
    }
    row.appendChild(fileBadge(item.filename));

    const main = P.el('div', 'row-main');
    const title = P.el('button', 'row-title', item.filename);
    title.type = 'button';
    title.title = item.path || item.filename;
    title.addEventListener('click', () => {
      if (item.state === 'completed') bridge.action('downloads.open', { id: item.id });
    });
    main.appendChild(title);
    main.appendChild(P.el('div', 'row-sub', statusLine(item)));

    if (item.state === 'progressing') {
      const bar = document.createElement('progress');
      bar.className = 'dl-progress';
      bar.max = 100;
      bar.value = item.totalBytes > 0 ? Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)) : 12;
      main.appendChild(bar);
    }
    row.appendChild(main);

    const actions = P.el('div', 'row-actions');
    if (item.state === 'progressing') {
      if (item.paused) {
        actions.appendChild(iconButton('play', 'Resume', () => bridge.action('downloads.resume', { id: item.id })));
      } else {
        actions.appendChild(iconButton('pause', 'Pause', () => bridge.action('downloads.pause', { id: item.id })));
      }
      actions.appendChild(iconButton('close', 'Cancel', () => bridge.action('downloads.cancel', { id: item.id }), true));
    } else {
      if (item.state === 'completed') {
        actions.appendChild(iconButton('folderOpen', 'Show in folder', () => bridge.action('downloads.show', { id: item.id })));
      }
      actions.appendChild(iconButton('close', 'Remove from Chrome', () => bridge.action('downloads.remove', { id: item.id }), true));
    }
    row.appendChild(actions);
    rowCache.set(item.id, row);
    return row;
  }

  function render() {
    const all = data.downloads || [];
    const items = filtered();
    const active = all.filter((item) => item.state === 'progressing').length;
    summaryEl.textContent = all.length === 0
      ? 'Files you download appear here.'
      : `${all.length} ${all.length === 1 ? 'file' : 'files'}${active ? ` · ${active} in progress` : ''}`;
    clearBtn.disabled = !all.some((item) => item.state !== 'progressing');

    listEl.textContent = '';
    if (items.length === 0) {
      const empty = P.el('div', 'empty');
      empty.innerHTML = P.icon('download', 56);
      empty.appendChild(P.el('h2', '', all.length === 0 ? 'No downloads yet' : 'No downloads found'));
      empty.appendChild(P.el('p', '', all.length === 0
        ? 'Files you download from the web will show up here. You can open them or find them in their folder.'
        : 'Try a different search term.'));
      listEl.appendChild(empty);
      return;
    }

    let currentKey = '';
    let card = null;
    for (const item of items) {
      const key = P.dayKey(item.startTime);
      if (key !== currentKey) {
        currentKey = key;
        listEl.appendChild(P.el('div', 'group-label', P.dayLabel(item.startTime)));
        card = P.el('div', 'card dl-card');
        listEl.appendChild(card);
      }
      card.appendChild(downloadRow(item));
    }
    if (rowCache.size > all.length * 2 + 32) {
      const live = new Set(all.map((item) => item.id));
      for (const id of [...rowCache.keys()]) if (!live.has(id)) rowCache.delete(id);
    }
  }

  searchInput.addEventListener('input', P.debounce(() => {
    query = searchInput.value;
    render();
  }, 50));

  clearBtn.addEventListener('click', async () => {
    const updated = await bridge.action('downloads.clear', {});
    if (updated) {
      data = updated;
      render();
    }
  });

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) P.setTheme(message.theme);
    if (message.data) {
      data = message.data;
      render();
    }
  });

  (async () => {
    try {
      const boot = await bridge.getBootstrap();
      P.setTheme(boot.theme);
      data = boot.data || data;
      render();
    } catch {
      render();
    }
  })();
})();
