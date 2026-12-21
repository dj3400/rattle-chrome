'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const $ = (id) => document.getElementById(id);
  const listEl = $('bmList');
  const summaryEl = $('bmSummary');
  const headingEl = $('bmHeading');
  const searchInput = $('bmSearch');
  const addBtn = $('bmAddBtn');
  const modal = $('bmModal');
  const modalTitle = $('bmModalTitle');
  const form = $('bmForm');
  const nameInput = $('bmName');
  const urlInput = $('bmUrl');
  const cancelBtn = $('bmCancel');
  const errorEl = $('bmError');
  const rootButtons = [...document.querySelectorAll('.bm-folder[data-folder]')];
  const counts = {
    'Bookmarks bar': $('bmBarCount'),
    'Other bookmarks': $('bmOtherCount'),
    'Mobile bookmarks': $('bmMobileCount'),
  };
  const subContainers = {
    'Bookmarks bar': $('bmBarFolders'),
    'Other bookmarks': $('bmOtherFolders'),
    'Mobile bookmarks': $('bmMobileFolders'),
  };

  // Keep in sync with sanitizeUrl() in src/main/store.js.
  const BOOKMARK_SCHEMES = ['http', 'https', 'file', 'rattle', 'view-source'];
  const ROOTS = ['Bookmarks bar', 'Other bookmarks', 'Mobile bookmarks'];

  let data = { bookmarks: [] };
  let query = '';
  let editingId = null;
  let activeFolder = 'Bookmarks bar';
  const requestedFavicons = new Set();

  function canonicalFolderPath(value) {
    let folder = String(value || 'Bookmarks bar').replace(/\\/g, '/').replace(/\/+/g, '/').trim().replace(/^\/+|\/+$/g, '');
    if (!folder) return 'Bookmarks bar';
    for (const root of ROOTS) {
      if (folder.toLowerCase() === root.toLowerCase()) return root;
      if (folder.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return root + folder.slice(root.length);
    }
    return `Bookmarks bar/${folder}`;
  }

  function folderName(path) {
    return path.slice(path.lastIndexOf('/') + 1);
  }

  function parentFolder(path) {
    const index = path.lastIndexOf('/');
    if (index < 0) return '';
    return path.slice(0, index);
  }

  function collectFolders(all) {
    const folders = new Set(ROOTS);
    for (const item of all) {
      const parts = canonicalFolderPath(item.folder).split('/');
      let current = parts[0];
      for (let i = 1; i < parts.length; i += 1) {
        current += `/${parts[i]}`;
        folders.add(current);
      }
    }
    return folders;
  }

  function countUnder(all, folder) {
    return all.filter((item) => {
      const path = canonicalFolderPath(item.folder);
      return path === folder || path.startsWith(`${folder}/`);
    }).length;
  }

  function childFoldersOf(folders, parent) {
    return [...folders]
      .filter((folder) => parentFolder(folder) === parent)
      .sort((a, b) => folderName(a).localeCompare(folderName(b), undefined, { sensitivity: 'base' }));
  }

  function requestMissingFavicons() {
    if (!bridge.action) return;
    const urls = [];
    for (const item of data.bookmarks || []) {
      const host = P.faviconHost(item.url);
      if (!host || requestedFavicons.has(host) || P.faviconData(item.url, data.favicons)) continue;
      requestedFavicons.add(host);
      urls.push(item.url);
    }
    if (urls.length) bridge.action('favicons.ensure', { urls }).catch(() => {});
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }

  function bookmarkErrorMessage(result) {
    if (result.reason === 'empty') return 'Enter a URL to bookmark.';
    if (result.reason === 'scheme') {
      return `Links starting with “${result.scheme}:” can’t be bookmarked. Use an http, https, file, rattle, or view-source link.`;
    }
    return 'Enter a valid URL, for example https://example.com.';
  }

  function filteredBookmarks() {
    const q = query.trim().toLowerCase();
    const items = [...(data.bookmarks || [])].sort((a, b) => b.dateAdded - a.dateAdded);
    if (!q) return items;
    const tokens = q.split(/\s+/).filter(Boolean);
    return items.filter((item) => tokens.every((token) =>
      String(item.title || '').toLowerCase().includes(token) || String(item.url || '').toLowerCase().includes(token)));
  }

  function selectFolder(path) {
    activeFolder = path;
    query = '';
    searchInput.value = '';
    render();
  }

  function appendSubfolders(container, parent, folders, all, depth) {
    for (const child of childFoldersOf(folders, parent)) {
      const button = P.el('button', `bm-folder bm-sub depth-${Math.min(depth, 3)}`);
      button.type = 'button';
      button.dataset.folder = child;
      button.innerHTML = P.icon('folder', 16);
      button.appendChild(P.el('span', '', folderName(child)));
      button.appendChild(P.el('em', '', String(countUnder(all, child))));
      button.classList.toggle('active', activeFolder === child && !query.trim());
      button.addEventListener('click', () => selectFolder(child));
      container.appendChild(button);
      appendSubfolders(container, child, folders, all, depth + 1);
    }
  }

  function renderSidebar(folders, all) {
    for (const root of ROOTS) {
      if (counts[root]) counts[root].textContent = String(countUnder(all, root));
      if (subContainers[root]) {
        subContainers[root].textContent = '';
        appendSubfolders(subContainers[root], root, folders, all, 1);
      }
    }
    for (const button of rootButtons) {
      button.classList.toggle('active', activeFolder === button.dataset.folder && !query.trim());
    }
  }

  function render() {
    const all = data.bookmarks || [];
    const folders = collectFolders(all);
    if (!folders.has(activeFolder)) activeFolder = 'Bookmarks bar';
    renderSidebar(folders, all);

    const q = query.trim().toLowerCase();
    let items;
    let childFolders = [];
    if (q) {
      headingEl.textContent = 'Search results';
      items = filteredBookmarks();
      summaryEl.textContent = `${items.length} ${items.length === 1 ? 'result' : 'results'}`;
    } else {
      headingEl.textContent = activeFolder;
      items = all
        .filter((item) => canonicalFolderPath(item.folder) === activeFolder)
        .sort((a, b) => {
          const ap = Number.isFinite(Number(a.chromePosition)) && Number(a.chromePosition) >= 0 ? Number(a.chromePosition) : null;
          const bp = Number.isFinite(Number(b.chromePosition)) && Number(b.chromePosition) >= 0 ? Number(b.chromePosition) : null;
          if (ap !== null && bp !== null) return ap - bp;
          if (ap !== null) return -1;
          if (bp !== null) return 1;
          return b.dateAdded - a.dateAdded;
        });
      childFolders = childFoldersOf(folders, activeFolder);
      const parts = [];
      if (childFolders.length) parts.push(`${childFolders.length} ${childFolders.length === 1 ? 'folder' : 'folders'}`);
      parts.push(`${items.length} ${items.length === 1 ? 'bookmark' : 'bookmarks'}`);
      summaryEl.textContent = parts.join(', ');
    }

    requestMissingFavicons();
    listEl.textContent = '';

    if (items.length === 0 && childFolders.length === 0) {
      const empty = P.el('div', 'empty');
      empty.innerHTML = P.icon('bookmark', 56);
      if (all.length === 0) {
        empty.appendChild(P.el('h2', '', 'Bookmarks you add appear here'));
        empty.appendChild(P.el('p', '', 'Click the star in the address bar or use “Add new bookmark” to save pages you want to revisit.'));
      } else if (q) {
        empty.appendChild(P.el('h2', '', 'No bookmarks found'));
        empty.appendChild(P.el('p', '', 'Try a different search term.'));
      } else {
        empty.appendChild(P.el('h2', '', 'No bookmarks in this folder'));
        empty.appendChild(P.el('p', '', 'Add a bookmark here or choose another folder on the left.'));
      }
      listEl.appendChild(empty);
      return;
    }

    const card = P.el('div', 'card');
    for (const folder of childFolders) {
      const row = P.el('div', 'row bm-folder-row');
      const iconWrap = P.el('span', 'row-icon');
      iconWrap.innerHTML = P.icon('folder', 20);
      row.appendChild(iconWrap);
      const main = P.el('div', 'row-main');
      const title = P.el('button', 'row-title', folderName(folder));
      title.type = 'button';
      title.title = folder;
      title.addEventListener('click', () => selectFolder(folder));
      main.appendChild(title);
      const count = countUnder(all, folder);
      main.appendChild(P.el('div', 'row-sub', `${count} ${count === 1 ? 'bookmark' : 'bookmarks'}`));
      row.appendChild(main);
      card.appendChild(row);
    }
    for (const bookmark of items) {
      const row = P.el('div', 'row');
      row.appendChild(P.faviconIcon(bookmark.url, data.favicons));

      const main = P.el('div', 'row-main');
      const title = P.el('button', 'row-title', bookmark.title || bookmark.url);
      title.type = 'button';
      title.title = bookmark.url;
      title.addEventListener('click', () => bridge.openUrl(bookmark.url));
      main.appendChild(title);
      const subtitle = q ? `${canonicalFolderPath(bookmark.folder)} · ${bookmark.url}` : bookmark.url;
      main.appendChild(P.el('div', 'row-sub', subtitle));
      row.appendChild(main);

      const actions = P.el('div', 'row-actions');
      const edit = P.el('button', 'btn icon');
      edit.type = 'button';
      edit.title = 'Edit bookmark';
      edit.setAttribute('aria-label', `Edit ${bookmark.title || bookmark.url}`);
      edit.innerHTML = P.icon('settings', 18);
      edit.addEventListener('click', () => openModal(bookmark));
      actions.appendChild(edit);

      const remove = P.el('button', 'btn icon danger');
      remove.type = 'button';
      remove.title = 'Delete bookmark';
      remove.setAttribute('aria-label', `Delete ${bookmark.title || bookmark.url}`);
      remove.innerHTML = P.icon('trash', 18);
      remove.addEventListener('click', async () => {
        const updated = await bridge.action('bookmarks.remove', { id: bookmark.id });
        if (updated) {
          data = updated;
          render();
        }
      });
      actions.appendChild(remove);
      row.appendChild(actions);
      card.appendChild(row);
    }
    listEl.appendChild(card);
  }

  function openModal(bookmark = null) {
    editingId = bookmark ? bookmark.id : null;
    modalTitle.textContent = bookmark ? 'Edit bookmark' : 'Add bookmark';
    nameInput.value = bookmark ? bookmark.title || '' : '';
    urlInput.value = bookmark ? bookmark.url || '' : '';
    clearError();
    modal.hidden = false;
    setTimeout(() => nameInput.focus(), 0);
  }

  function closeModal() {
    modal.hidden = true;
    editingId = null;
    clearError();
  }

  for (const button of rootButtons) {
    button.addEventListener('click', () => selectFolder(button.dataset.folder));
  }
  addBtn.addEventListener('click', () => openModal());
  cancelBtn.addEventListener('click', closeModal);
  modal.addEventListener('mousedown', (event) => {
    if (event.target === modal) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.hidden) closeModal();
  });
  nameInput.addEventListener('input', clearError);
  urlInput.addEventListener('input', clearError);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearError();
    const result = P.parseUrlInput(urlInput.value, BOOKMARK_SCHEMES);
    if (!result.ok) {
      showError(bookmarkErrorMessage(result));
      urlInput.focus();
      return;
    }
    const url = result.url;
    const editing = editingId;
    const title = nameInput.value.trim() || P.hostOf(url) || url;
    try {
      const updated = editing
        ? await bridge.action('bookmarks.update', { id: editing, patch: { title, url } })
        : await bridge.action('bookmarks.add', { title, url, folder: activeFolder });
      if (!updated) {
        showError(editing
          ? 'This bookmark no longer exists. It may have been removed.'
          : 'Couldn’t save this bookmark. Please try again.');
        return;
      }
      data = updated;
      render();
      closeModal();
    } catch {
      showError('Couldn’t save this bookmark. Check the URL and try again.');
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
      render();
    }
  });

  (async () => {
    try {
      const requestedFolder = new URLSearchParams(location.search).get('folder');
      if (requestedFolder) activeFolder = canonicalFolderPath(requestedFolder);
    } catch { /* ignore */ }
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
