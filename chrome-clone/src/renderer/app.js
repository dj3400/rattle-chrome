'use strict';

(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const $ = (id) => document.getElementById(id);

  const params = new URLSearchParams(window.location.search);
  const isDemo = !window.browserAPI;
  const api = window.browserAPI || createDemoApi();

  // ---------------------------------------------------------------------
  // DOM references
  // ---------------------------------------------------------------------
  const titlebar = $('titlebar');
  const tabstrip = $('tabstrip');
  const newTabBtn = $('newTabBtn');
  const tabSearchBtn = $('tabSearchBtn');
  const tabScrollLeftBtn = $('tabScrollLeftBtn');
  const tabScrollRightBtn = $('tabScrollRightBtn');
  const tabSearchUse = tabSearchBtn.querySelector('use');
  const restorePrompt = $('restorePrompt');
  const restoreTabsBtn = $('restoreTabsBtn');
  const restorePromptClose = $('restorePromptClose');
  const backBtn = $('backBtn');
  const forwardBtn = $('forwardBtn');
  const reloadBtn = $('reloadBtn');
  const reloadIcon = $('reloadIcon');
  const stopIcon = $('stopIcon');
  const homeBtn = $('homeBtn');
  const splitCloseBtn = $('splitCloseBtn');
  const splitDivider = $('splitDivider');
  let splitDragRatio = null;
  let splitDragRaf = 0;
  function sendSplitResize(ratio) {
    try { Promise.resolve(api.command({ type: 'split:resize', ratio })).catch(() => {}); } catch { /* ignore */ }
  }
  function syncSplitDivider() {
    if (!splitDivider) return;
    if (!state.splitPartnerTabId) { splitDivider.hidden = true; return; }
    const ratio = splitDragRatio != null ? splitDragRatio : (Number(state.splitRatio) || 0.5);
    const chromeEl = document.getElementById('chrome');
    const top = chromeEl ? chromeEl.getBoundingClientRect().bottom : 0;
    splitDivider.hidden = false;
    splitDivider.style.top = `${top}px`;
    splitDivider.style.left = `${ratio * window.innerWidth}px`;
  }
  if (splitDivider) {
    const clampSplitRatio = (clientX) => Math.min(0.8, Math.max(0.2, clientX / Math.max(1, window.innerWidth)));
    splitDivider.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      try { splitDivider.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      splitDivider.classList.add('dragging');
      splitDragRatio = clampSplitRatio(event.clientX);
      syncSplitDivider();
    });
    splitDivider.addEventListener('pointermove', (event) => {
      if (splitDragRatio == null) return;
      splitDragRatio = clampSplitRatio(event.clientX);
      syncSplitDivider();
      if (!splitDragRaf) {
        splitDragRaf = requestAnimationFrame(() => {
          splitDragRaf = 0;
          if (splitDragRatio != null) sendSplitResize(splitDragRatio);
        });
      }
    });
    const endSplitDrag = () => {
      if (splitDragRatio == null) return;
      const ratio = splitDragRatio;
      splitDragRatio = null;
      splitDivider.classList.remove('dragging');
      sendSplitResize(ratio);
      syncSplitDivider();
    };
    splitDivider.addEventListener('pointerup', endSplitDrag);
    splitDivider.addEventListener('pointercancel', endSplitDrag);
    window.addEventListener('resize', syncSplitDivider);
  }
  const omnibox = $('omnibox');
  const omniboxInput = $('omniboxInput');
  const omniboxDropdown = $('omniboxDropdown');
  const siteControlsBtn = $('siteControlsBtn');
  const securityIcon = $('securityIcon');
const securityUse = securityIcon ? securityIcon.querySelector('use') : null;
  const installPageBtn = $('installPageBtn');
  const extensionsBtn = $('extensionsBtn');
  const toolbarDivider = $('toolbarDivider');
  const mediaBtn = $('mediaBtn');
  const mediaBubble = $('mediaBubble');
  const zoomChip = $('zoomChip');
  const translateBtn = $('translateBtn');
  const translateBubble = $('translateBubble');
  const translateLang = $('translateLang');
  const translateStatus = $('translateStatus');
  const translateGo = $('translateGo');
  const translateRestore = $('translateRestore');
  const bookmarkStar = $('bookmarkStar');
  const bookmarkStarIcon = $('bookmarkStarIcon');
  const downloadsBtn = $('downloadsBtn');
  const downloadsBadge = $('downloadsBadge');
  const profileBtn = $('profileBtn');
  const profileAvatar = $('profileAvatar');
  const profileLabel = $('profileLabel');
  const omniAiModeBtn = $('omniAiModeBtn');
  const menuBtn = $('menuBtn');
  const extensionsMenu = $('extensionsMenu');
  const menu = $('menu');
  const downloadsBubble = $('downloadsBubble');
  const siteInfoPanel = $('siteInfoPanel');
  const bookmarksBar = $('bookmarksBar');
  const bookmarksAppsBtn = $('bookmarksAppsBtn');
  const bookmarksItems = $('bookmarksItems');
  const allBookmarksBtn = $('allBookmarksBtn');
  const bookmarksOverflowBtn = $('bookmarksOverflowBtn');
  const bookmarkOverflowMenu = $('bookmarkOverflowMenu');
  const tabSearchPanel = $('tabSearchPanel');
  const tabSearchInput = $('tabSearchInput');
  const tabSearchList = $('tabSearchList');
  const tabContextMenu = $('tabContextMenu');
  const toast = $('toast');
  const mockPage = $('mockPage');
  const pageSnapshot = $('contentSnapshot');
  const permissionPrompt = $('permissionPrompt');
  const permissionTitle = $('permissionTitle');
  const permissionBlock = $('permissionBlock');
  const permissionAllow = $('permissionAllow');
  const screenSharePicker = $('screenSharePicker');
  const screenShareTitle = $('screenShareTitle');
  const screenShareDetail = $('screenShareDetail');
  const screenShareScreens = $('screenShareScreens');
  const screenShareWindows = $('screenShareWindows');
  const screenShareTabs = $('screenShareTabs');
  const screenShareAudioLabel = $('screenShareAudioLabel');
  const screenShareAudio = $('screenShareAudio');
  const screenShareStop = $('screenShareStop');
  const screenShareConfirm = $('screenShareConfirm');
  const screenShareCancel = $('screenShareCancel');
  let screenShareRequest = null;
  let screenShareSelected = null;
  const dangerPrompt = $('dangerPrompt');
  const clearDataPrompt = $('clearDataPrompt');
  const createShortcutPrompt = $('createShortcutPrompt');
  const qrCodePrompt = $('qrCodePrompt');
  const qrCodeImage = $('qrCodeImage');
  const qrCodeUrl = $('qrCodeUrl');
  const groupEditPrompt = $('groupEditPrompt');
  const groupEditName = $('groupEditName');
  const groupEditColors = $('groupEditColors');
  let groupEditId = null;
  let groupEditColor = 'grey';
  const createShortcutName = $('createShortcutName');
  const createShortcutUrl = $('createShortcutUrl');
  const clearDataRange = $('clearDataRange');
  const clearDataHistory = $('clearDataHistory');
  const clearDataCookies = $('clearDataCookies');
  const clearDataCache = $('clearDataCache');
  const dangerDetail = $('dangerDetail');
  const dangerDiscard = $('dangerDiscard');
  const dangerKeep = $('dangerKeep');

  // ---------------------------------------------------------------------
  // Mutable UI state
  // ---------------------------------------------------------------------
  let state = null;
  let omniboxFocused = false;
  let omniboxReclaimGuardUntil = 0;
  let dropdownOpen = false;
  let suggestionItems = [];
  let selectedSuggestion = 0;
  let suggestionSeq = 0;
  let suggestionTimer = null;
  let suggestionText = '';
  let suggestionsStale = false;

  let menuOpen = false;
  let menuStack = [];
  let extensionsMenuOpen = false;
  let downloadsOpen = false;
  let mediaOpen = false;
  let tabSearchOpen = false;
  let tabSearchSelected = 0;
  let contextMenuOpen = false;
  let contextMenuMode = '';
  let siteInfoOpen = false;
  let bookmarkOverflowOpen = false;
  let overflowBookmarks = [];
  let draggedTabId = null;
  let crossWindowDropTarget = null;
  let tabLayoutKey = '';
  let accountSignature = null;
  let extensionActionsSignature = null;
  let mediaBubbleSignature = null;
  let mediaBubbleWidth = 0;
  let snapshotTopValue = null;
  let dropdownSignature = null;
  let remoteSuggestTimer = null;
  let menuSignature = null;
  let extensionsMenuSignature = null;
  let downloadsBubbleSignature = null;
  let tabSearchListSignature = null;
  let translateResetSignature = null;
  let translateTabId = null;
  let bookmarksSignature = null;
  let bookmarkBarCacheRef = null;
  let bookmarkBarCacheVersion = -1;
  let bookmarkBarCacheList = [];
  let bookmarkBarSigBase = '';
  let toastTimer = null;
  let lastActiveTabId = null;
  let lastActiveUrl = null;
  let overlayActive = false;
  let overlaySeq = 0;
  let permissionRequest = null;
  let dangerRequest = null;
  let translateOpen = false;
  let translateBusy = false;
  let restorePromptDismissed = false;
  const TRANSLATE_LANGS = {
    en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese',
    ru: 'Russian', ja: 'Japanese', ko: 'Korean', 'zh-CN': 'Chinese (Simplified)', ar: 'Arabic', hi: 'Hindi',
  };

  // ---------------------------------------------------------------------
  // Small DOM helpers
  // ---------------------------------------------------------------------
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function svgIcon(name, className = 'icon') {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', `#${name}`);
    svg.appendChild(use);
    return svg;
  }

  function activeTab() {
    if (!state) return null;
    // In split view the toolbar follows the focused pane; the strip's
    // active tab (and its highlight) stays the host.
    const pane = state.splitFocusedTabId
      ? state.tabs.find((tab) => tab.id === state.splitFocusedTabId)
      : null;
    return pane || state.tabs.find((tab) => tab.id === state.activeTabId) || null;
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return String(url || '');
    }
  }

  function tabAgo(timestamp) {
    const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
    if (seconds < 60) return `${seconds} sec${seconds === 1 ? '' : 's'} ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} hr${hours === 1 ? '' : 's'} ago`;
    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
  }

  function internalIconFor(tab) {
    const match = /^rattle:\/\/([^/?#]+)/i.exec(tab.actualUrl || '');
    if (!match) return null;
    const host = match[1].toLowerCase();
    const map = {
      newtab: 'i-chrome-logo',
      history: 'i-history',
      downloads: 'i-download',
      bookmarks: 'i-bookmark',
      settings: 'i-settings',
      extensions: 'i-puzzle',
      version: 'i-info',
      error: 'i-warning',
      unknown: 'i-info',
      'safe-browsing': 'i-warning',
      'ai-mode': 'i-sparkle',
      'password-manager': 'i-key',
      passwords: 'i-key',
    };
    return map[host] || 'i-info';
  }

  // Chrome-like site icon fallback: when a site or dead bookmark has no
  // cached favicon, show a crisp coloured initial tile instead of a grey
  // outline globe. The colour is deterministic per host so icons stay stable.
  const FALLBACK_FAVICON_COLORS = ['#1a73e8', '#d93025', '#188038', '#e37400', '#9334e6', '#007b83', '#c5221f', '#3949ab', '#00897b', '#6d4c41'];
  function fallbackFaviconColor(seed) {
    let hash = 0;
    for (let i = 0; i < seed.length; i += 1) hash = (Math.imul(hash, 31) + seed.charCodeAt(i)) >>> 0;
    return FALLBACK_FAVICON_COLORS[hash % FALLBACK_FAVICON_COLORS.length];
  }
  function firstFaviconLetter(value) {
    for (const ch of Array.from(String(value || '').trim())) {
      if (/[\p{L}\p{N}]/u.test(ch)) return ch.toUpperCase();
    }
    return '';
  }
  function fallbackFaviconLetter(text, url, extraClass = '') {
    const host = hostOf(url || '').replace(/^www\./i, '');
    const seed = host || String(text || '?');
    const letter = firstFaviconLetter(seed) || firstFaviconLetter(text) || '?';
    const badge = el('span', `favicon-letter${extraClass ? ` ${extraClass}` : ''}`, letter);
    badge.style.backgroundColor = fallbackFaviconColor(seed);
    badge.setAttribute('aria-hidden', 'true');
    badge.title = '';
    return badge;
  }

  function faviconFor(tab, wrapClass) {
    const wrap = el('span', wrapClass);
    const fallback = () => {
      wrap.textContent = '';
      if (tab.isInternal) {
        wrap.appendChild(svgIcon(internalIconFor(tab) || 'i-info', wrapClass === 'tab-favicon' ? 'icon icon-16' : 'icon'));
      } else {
        wrap.appendChild(fallbackFaviconLetter(tab.title, tab.actualUrl || tab.url));
      }
    };
    if (tab.favicon) {
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.src = tab.favicon;
      img.addEventListener('error', fallback, { once: true });
      wrap.appendChild(img);
    } else {
      fallback();
    }
    return wrap;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function downloadStatusText(item) {
    if (item.state === 'completed') return item.danger ? 'Done — kept' : 'Done';
    if (item.state === 'blocked') return 'Blocked — dangerous file';
    if (item.state === 'cancelled') return 'Cancelled';
    if (item.state === 'interrupted') return 'Failed';
    if (item.state === 'progressing') {
      if (item.paused) return 'Paused';
      if (item.totalBytes > 0) {
        const pct = Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100));
        return `${pct}% of ${formatBytes(item.totalBytes)}`;
      }
      return `${formatBytes(item.receivedBytes)} downloaded`;
    }
    return item.state || '';
  }

  function showToast(text) {
    if (!text) return;
    toast.textContent = text;
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 2400);
  }

  // ---------------------------------------------------------------------
  // Popups vs. native tab view
  // ---------------------------------------------------------------------
  // The active tab is a native WebContentsView layered above this document, so
  // HTML popups that extend past the browser chrome would be covered by it.
  // While any popup is open, the main process hides the tab view and returns a
  // snapshot of the page; the snapshot sits underneath the popup so it looks
  // exactly like Chrome's overlays. Closing the last popup restores the live view.

  function popupVisible() {
    return !menu.hidden || !extensionsMenu.hidden || !omniboxDropdown.hidden || !downloadsBubble.hidden
      || !mediaBubble.hidden || !tabSearchPanel.hidden || !tabContextMenu.hidden || !siteInfoPanel.hidden || !permissionPrompt.hidden
      || !dangerPrompt.hidden || !clearDataPrompt.hidden || !createShortcutPrompt.hidden || !qrCodePrompt.hidden || !groupEditPrompt.hidden || !translateBubble.hidden || !bookmarkOverflowMenu.hidden
      || Boolean(restorePrompt && !restorePrompt.hidden);
  }

  // ----- Translate bubble -----

  function setTranslateStatus(text, busy) {
    translateStatus.textContent = text || '';
    translateBusy = Boolean(busy);
    translateGo.disabled = translateBusy;
    translateRestore.disabled = translateBusy;
  }

  function resetTranslateForTab(tab) {
    if (translateBusy && tab && translateTabId === tab.id) return;
    const signature = `${tab ? tab.id : ''}|${tab && tab.translatedLang ? tab.translatedLang : ''}`;
    if (signature === translateResetSignature) return;
    translateResetSignature = signature;
    const translated = tab && tab.translatedLang;
    translateGo.hidden = Boolean(translated);
    translateRestore.hidden = !translated;
    if (translated) {
      if (translateLang.querySelector(`option[value="${tab.translatedLang}"]`)) translateLang.value = tab.translatedLang;
      setTranslateStatus(`Translated to ${TRANSLATE_LANGS[tab.translatedLang] || tab.translatedLang}`, false);
    } else {
      setTranslateStatus('', false);
    }
  }

  function toggleTranslateBubble() {
    if (translateOpen) {
      translateOpen = false;
      translateBubble.hidden = true;
      return;
    }
    closePopups('translate');
    closeDropdown();
    translateOpen = true;
    translateTabId = activeTab() ? activeTab().id : null;
    translateResetSignature = null;
    updateSnapshotPosition();
    resetTranslateForTab(activeTab());
    translateBubble.hidden = false;
  }

  function updateSnapshotPosition() {
    if (!pageSnapshot) return;
    const top = state && state.bookmarksBar ? 120 : 86;
    if (snapshotTopValue === top) return;
    snapshotTopValue = top;
    pageSnapshot.style.top = `${top}px`;
    if (permissionPrompt) permissionPrompt.style.top = `${top + 8}px`;
    if (dangerPrompt) dangerPrompt.style.top = `${top + 8}px`;
    if (clearDataPrompt) clearDataPrompt.style.top = `${top + 8}px`;
    if (restorePrompt) restorePrompt.style.top = `${top + 8}px`;
  }

  function renderRestorePrompt() {
    if (!restorePrompt) return;
    const available = Boolean(state && !state.incognito && state.canRestoreTabs && Number(state.restoreTabsCount) > 0);
    if (!available) {
      restorePromptDismissed = false;
      restorePrompt.hidden = true;
      if (restoreTabsBtn) restoreTabsBtn.disabled = false;
      return;
    }
    if (restorePromptDismissed) {
      restorePrompt.hidden = true;
      return;
    }
    if (restorePrompt.hidden && restoreTabsBtn) restoreTabsBtn.disabled = false;
    restorePrompt.hidden = false;
    updateSnapshotPosition();
  }

  function dismissRestorePrompt() {
    if (isDemo || !restorePrompt || restorePrompt.hidden) return;
    restorePromptDismissed = true;
    restorePrompt.hidden = true;
    if (restoreTabsBtn) restoreTabsBtn.disabled = false;
    api.command({ type: 'session:restore-dismiss' });
  }

  // ----- Dangerous download confirmation (Safe Browsing) -----

  async function answerDanger(keep) {
    if (!dangerRequest) return;
    const id = dangerRequest.id;
    dangerDiscard.disabled = true;
    dangerKeep.disabled = true;
    try {
      await api.dangerDecision(id, keep);
    } catch {
      showToast('Couldn’t record the download decision');
    } finally {
      dangerDiscard.disabled = false;
      dangerKeep.disabled = false;
    }
  }

  function showDangerPrompt(prompt) {
    dangerRequest = prompt || null;
    if (!prompt) {
      dangerPrompt.hidden = true;
      dangerDetail.textContent = '';
      return;
    }
    dangerDetail.textContent = `${prompt.filename} can harm your device. Discard it unless you trust the source and want to keep it.`;
    dangerDiscard.disabled = false;
    dangerKeep.disabled = false;
    updateSnapshotPosition();
    dangerPrompt.hidden = false;
  }

  // ----- Chrome-style in-browser permission chip -----

  async function answerPermission(allow) {
    if (!permissionRequest) return;
    const id = permissionRequest.id;
    permissionBlock.disabled = true;
    permissionAllow.disabled = true;
    try {
      await api.permissionDecision(id, allow);
    } catch {
      showToast('Couldn’t record the permission decision');
    } finally {
      permissionBlock.disabled = false;
      permissionAllow.disabled = false;
    }
  }

  function showPermissionPrompt(prompt) {
    permissionRequest = prompt || null;
    if (!prompt) {
      permissionPrompt.hidden = true;
      permissionTitle.textContent = '';
      return;
    }
    permissionTitle.textContent = `${prompt.origin} wants to ${prompt.action}`;
    permissionBlock.disabled = false;
    permissionAllow.disabled = false;
    updateSnapshotPosition();
    permissionPrompt.hidden = false;
  }

  // ----- Screen-share picker -----

  function renderPickerSource(listEl, item, kind) {
    const row = document.createElement('div');
    row.className = 'screen-share-source';
    row.setAttribute('role', 'radio');
    row.setAttribute('aria-checked', 'false');
    row.dataset.kind = kind;
    row.dataset.id = item.id;
    let thumb = document.createElement('img');
    thumb.className = 'screen-share-source-thumb';
    thumb.alt = item.name || '';
    if (item.thumbnail) {
      thumb.src = item.thumbnail;
    } else {
      const placeholder = document.createElement('div');
      placeholder.className = 'screen-share-source-thumb empty';
      placeholder.textContent = kind === 'tab' ? 'Tab' : (kind === 'window' ? 'Window' : 'Screen');
      placeholder.setAttribute('aria-hidden', 'true');
      thumb.replaceWith(placeholder);
      thumb = placeholder;
    }
    const meta = document.createElement('div');
    meta.className = 'screen-share-source-meta';
    const name = document.createElement('div');
    name.className = 'screen-share-source-name';
    name.textContent = item.name || item.title || 'Source';
    const type = document.createElement('div');
    type.className = 'screen-share-source-type';
    type.textContent = kind === 'tab' ? 'Browser tab' : (kind === 'window' ? 'Window' : 'Screen');
    meta.appendChild(name);
    meta.appendChild(type);
    row.appendChild(thumb);
    row.appendChild(meta);
    row.addEventListener('click', () => selectScreenShareSource(kind, item));
    listEl.appendChild(row);
  }

  function selectScreenShareSource(kind, item) {
    screenShareSelected = {
      type: kind,
      sourceId: kind === 'tab' ? null : item.id,
      sourceName: kind === 'tab' ? null : item.name,
      tabId: kind === 'tab' ? item.tabId : null,
    };
    screenShareConfirm.disabled = false;
    screenSharePicker.querySelectorAll('.screen-share-source').forEach((node) => {
      const selected = node.dataset.id === item.id;
      node.classList.toggle('selected', selected);
      node.setAttribute('aria-checked', selected ? 'true' : 'false');
    });
  }

  function showScreenSharePicker(picker) {
    const newId = picker ? picker.id : null;
    // An update for the same request (screen/window sources arriving after the
    // tabs-only picker was shown) must not wipe the user's selection.
    const sameRequest = Boolean(newId && screenShareRequest && screenShareRequest.id === newId);
    screenShareRequest = picker || null;
    if (!sameRequest) {
      screenShareSelected = null;
      screenShareConfirm.disabled = true;
    }
    screenShareConfirm.hidden = false;
    screenShareStop.hidden = true;
    screenShareScreens.parentElement.hidden = false;
    screenShareWindows.parentElement.hidden = false;
    screenShareTabs.parentElement.hidden = false;
    screenShareAudioLabel.hidden = !(picker && picker.audioRequested);
    if (screenShareAudio) screenShareAudio.checked = true;
    if (!picker) {
      screenSharePicker.hidden = true;
      return;
    }
    screenShareTitle.textContent = 'Share your screen';
    screenShareDetail.textContent = picker.origin ? `${picker.origin} wants to share` : 'Choose what to share';
    screenShareScreens.textContent = '';
    screenShareWindows.textContent = '';
    screenShareTabs.textContent = '';
    const sources = Array.isArray(picker.sources) ? picker.sources : [];
    const tabs = Array.isArray(picker.tabs) ? picker.tabs : [];
    for (const src of sources) {
      if (src.type === 'screen') renderPickerSource(screenShareScreens, src, 'screen');
      else if (src.type === 'window') renderPickerSource(screenShareWindows, src, 'window');
    }
    for (const tab of tabs) {
      renderPickerSource(screenShareTabs, { id: tab.id, name: tab.title || tab.url || 'Tab', tabId: tab.tabId }, 'tab');
    }
    // Re-apply the user's selection highlight after the list is rebuilt.
    if (screenShareSelected) {
      const selectedId = screenShareSelected.type === 'tab' ? `tab:${screenShareSelected.tabId}` : screenShareSelected.sourceId;
      screenSharePicker.querySelectorAll('.screen-share-source').forEach((node) => {
        const selected = node.dataset.id === selectedId;
        node.classList.toggle('selected', selected);
        node.setAttribute('aria-checked', selected ? 'true' : 'false');
      });
      screenShareConfirm.disabled = !screenShareSelected;
    }
    screenShareScreens.parentElement.style.display = screenShareScreens.childElementCount ? '' : 'none';
    screenShareWindows.parentElement.style.display = screenShareWindows.childElementCount ? '' : 'none';
    screenShareTabs.parentElement.style.display = screenShareTabs.childElementCount ? '' : 'none';
    screenSharePicker.hidden = false;
  }

  function hideScreenSharePicker() {
    screenSharePicker.hidden = true;
    screenShareRequest = null;
    screenShareSelected = null;
  }

  async function confirmScreenShare() {
    if (!screenShareRequest || !screenShareSelected) return;
    const id = screenShareRequest.id;
    const selected = screenShareSelected;
    const audio = screenShareAudio ? screenShareAudio.checked : false;
    const choice = {
      type: selected.type,
      sourceId: selected.sourceId,
      sourceName: selected.sourceName,
      tabId: selected.tabId,
      audio,
    };
    screenShareConfirm.disabled = true;
    try {
      await api.displayMediaDecision(id, choice);
    } catch {
      showToast('Couldn’t share your screen');
    }
    // Keep the picker open in a "sharing" state so the user can stop the share.
    screenShareTitle.textContent = 'Screen sharing';
    screenShareDetail.textContent = selected.type === 'tab'
      ? `Sharing tab: ${selected.sourceName || selected.tabId || 'tab'}`
      : `Sharing ${selected.type}: ${selected.sourceName || 'screen'}`;
    screenShareConfirm.hidden = true;
    screenShareStop.hidden = false;
    screenShareAudioLabel.hidden = true;
    screenShareScreens.parentElement.hidden = true;
    screenShareWindows.parentElement.hidden = true;
    screenShareTabs.parentElement.hidden = true;
    screenShareSelected = { ...selected, sharing: true };
  }

  async function cancelScreenShare() {
    // Only cancel while the picker is in the initial state; once sharing is
    // active, the cancel button is disabled and only "Stop sharing" is offered.
    if (!screenShareRequest || (screenShareSelected && screenShareSelected.sharing)) {
      hideScreenSharePicker();
      return;
    }
    const id = screenShareRequest.id;
    try {
      await api.displayMediaDecision(id, null);
    } catch { /* ignore */ }
    hideScreenSharePicker();
  }

  if (screenShareCancel) screenShareCancel.addEventListener('click', () => { cancelScreenShare(); });
  if (screenShareConfirm) screenShareConfirm.addEventListener('click', () => { confirmScreenShare(); });
  if (screenShareStop) screenShareStop.addEventListener('click', async () => {
    try { await api.stopScreenShare(); } catch { /* ignore */ }
    hideScreenSharePicker();
  });

  async function syncPageOverlay() {
    if (isDemo) return;
    const shouldShow = popupVisible();
    if (shouldShow === overlayActive) {
      if (shouldShow) updateSnapshotPosition();
      return;
    }
    overlayActive = shouldShow;
    const seq = ++overlaySeq;
    if (!shouldShow) {
      pageSnapshot.hidden = true;
      pageSnapshot.removeAttribute('src');
      try { await api.setOverlay(false); } catch { /* ignore */ }
      return;
    }
    updateSnapshotPosition();
    let dataUrl = null;
    try { dataUrl = await api.setOverlay(true); } catch { dataUrl = null; }
    if (seq !== overlaySeq || !overlayActive) return;
    if (dataUrl) {
      pageSnapshot.src = dataUrl;
      pageSnapshot.hidden = false;
      updateSnapshotPosition();
    }
  }

  // ---------------------------------------------------------------------
  // Receiving state
  // ---------------------------------------------------------------------
  function applyState(next, initial = false) {
    if (!next) return;
    const previousActive = state ? state.tabs.find((tab) => tab.id === state.activeTabId) : null;
    const previousActiveId = state ? state.activeTabId : null;
    const previousActiveUrl = previousActive ? previousActive.actualUrl : null;
    const previousBookmarks = state ? state.bookmarks : [];
    const previousFavicons = state ? state.favicons : {};
    state = next;
    // Main only resends bookmarks/favicons when the collections version
    // changes; keep the last copy for regular tab/navigation state updates.
    if (!Object.prototype.hasOwnProperty.call(state, 'bookmarks')) state.bookmarks = previousBookmarks;
    if (!Object.prototype.hasOwnProperty.call(state, 'favicons')) state.favicons = previousFavicons;

    document.documentElement.dataset.theme = state.theme;
    document.body.classList.toggle('incognito', Boolean(state.incognito));

    if (tabSearchUse) tabSearchUse.setAttribute('href', state.incognito ? '#i-incognito' : '#i-chevron-down');
    tabSearchBtn.title = state.incognito ? 'Incognito' : 'Tab search';

    renderTabs();
    renderBookmarksBar();
    renderToolbar();
    renderExtensionActions();
    renderAccount();
    updateSnapshotPosition();
    renderRestorePrompt();
    if (translateOpen) resetTranslateForTab(activeTab());

    const active = activeTab();
    const activeChanged = previousActiveId !== state.activeTabId;
    const navigated = previousActiveUrl !== (active ? active.actualUrl : null);

    if (activeChanged) {
      closePopups();
      closeDropdown();
      if (!omniboxFocused) syncOmniboxFromActive();
    } else if (navigated && !omniboxFocused) {
      syncOmniboxFromActive();
    }

    if (initial || activeChanged) {
      lastActiveTabId = state.activeTabId;
      lastActiveUrl = active ? active.actualUrl : null;
    }

    if (menuOpen) renderMenu();
    if (extensionsMenuOpen) renderExtensionsMenu();
    if (downloadsOpen) renderDownloadsBubble();
    if (tabSearchOpen) renderTabSearchList();

    if (isDemo) setupMockPage();
  }

  function renderExtensionActions() {
    const host = $('extensionActions');
    if (!host) return;
    const exts = state && Array.isArray(state.extensions) ? state.extensions : [];
    const signature = exts.map((ext) => `${ext && ext.id}~${ext && ext.enabled ? 1 : 0}~${ext && ext.hasAction ? 1 : 0}~${ext && ext.actionTitle || ''}~${ext && ext.actionIcon || ''}`).join('|');
    if (signature === extensionActionsSignature) return;
    extensionActionsSignature = signature;
    host.textContent = '';
    for (const ext of exts) {
      if (!ext || !ext.enabled || !ext.hasAction || !ext.actionIcon) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-btn extension-action-btn';
      btn.title = ext.actionTitle || ext.name || 'Extension';
      btn.setAttribute('aria-label', btn.title);
      const img = document.createElement('img');
      img.src = ext.actionIcon;
      img.alt = '';
      img.width = 18;
      img.height = 18;
      img.draggable = false;
      btn.appendChild(img);
      btn.addEventListener('click', () => {
        api.command({ type: 'internal:action', action: 'extensions.action', payload: { id: ext.id } });
      });
      host.appendChild(btn);
    }
  }

  function renderAccount() {
    if (!profileAvatar) return;
    const account = state && !state.incognito ? state.account : null;
    const signature = state && state.incognito
      ? 'incognito'
      : account
        ? `in~${account.name || ''}~${account.email || ''}~${account.picture || ''}`
        : 'out';
    if (signature === accountSignature) return;
    accountSignature = signature;
    const fallback = () => {
      profileAvatar.textContent = '';
      if (account) {
        profileAvatar.textContent = String(account.name || account.email || '?').slice(0, 1).toUpperCase();
      } else {
        profileAvatar.appendChild(svgIcon('i-profile', 'icon icon-18'));
      }
    };
    profileAvatar.textContent = '';
    if (state && state.incognito) {
      fallback();
      profileBtn.title = 'Incognito window';
      profileBtn.classList.remove('signed-out', 'signed-in');
      if (profileLabel) profileLabel.textContent = '';
      profileBtn.setAttribute('aria-label', 'Incognito window');
    } else if (account) {
      const label = account.name || account.email || 'Google account';
      profileBtn.title = `${account.name || 'Google account'} (${account.email})`;
      profileBtn.classList.remove('signed-out');
      profileBtn.classList.add('signed-in');
      if (profileLabel) profileLabel.textContent = '';
      profileBtn.setAttribute('aria-label', label);
      if (account.picture && /^https?:\/\//i.test(account.picture)) {
        const img = document.createElement('img');
        img.alt = '';
        img.draggable = false;
        img.src = account.picture;
        img.addEventListener('error', fallback, { once: true });
        profileAvatar.appendChild(img);
      } else {
        fallback();
      }
    } else {
      fallback();
      profileBtn.title = 'Sign in to Chrome';
      profileBtn.classList.remove('signed-in');
      profileBtn.classList.add('signed-out');
      if (profileLabel) profileLabel.textContent = 'Sign in to Chrome?';
      profileBtn.setAttribute('aria-label', 'Sign in to Chrome');
    }
  }

  // ---------------------------------------------------------------------
  // Tab strip
  // ---------------------------------------------------------------------
  // Chrome shrinks unpinned tabs down to ~46px before the strip starts
  // scrolling; pinned tabs keep their fixed 48px width.
  const TAB_MAX_WIDTH = 240;
  const TAB_MIN_WIDTH = 46;
  const TAB_MARGIN = 2;
  const PINNED_SLOT = 48 + TAB_MARGIN;
  const TITLEBAR_RESERVED = 200;

  // Chrome shows edge scroll chevrons (with fading strip edges) only once
  // tabs have compressed to their minimum and the strip actually
  // overflows; a chevron is disabled at its scroll end.
  function updateTabStripOverflow() {
    if (!tabstrip) return;
    const overflow = tabstrip.scrollWidth > tabstrip.clientWidth + 1;
    if (tabScrollLeftBtn) tabScrollLeftBtn.hidden = !overflow;
    if (tabScrollRightBtn) tabScrollRightBtn.hidden = !overflow;
    const maxScroll = Math.max(0, tabstrip.scrollWidth - tabstrip.clientWidth);
    const canLeft = tabstrip.scrollLeft > 1;
    const canRight = tabstrip.scrollLeft < maxScroll - 1;
    if (tabScrollLeftBtn) tabScrollLeftBtn.disabled = !canLeft;
    if (tabScrollRightBtn) tabScrollRightBtn.disabled = !canRight;
    tabstrip.classList.toggle('fade-left', overflow && canLeft);
    tabstrip.classList.toggle('fade-right', overflow && canRight);
  }

  function updateTabWidths() {
    if (!state) return;
    const tabs = state.tabs || [];
    const pinned = tabs.filter((tab) => tab.isPinned).length;
    const unpinned = tabs.length - pinned;
    let width = TAB_MAX_WIDTH;
    if (unpinned > 0) {
      const available = Math.max(0, (titlebar ? titlebar.clientWidth : window.innerWidth) - TITLEBAR_RESERVED - 4);
      const full = pinned * PINNED_SLOT + unpinned * (TAB_MAX_WIDTH + TAB_MARGIN);
      if (full > available) {
        const perTab = Math.floor((available - pinned * PINNED_SLOT) / unpinned) - TAB_MARGIN;
        width = Math.max(TAB_MIN_WIDTH, Math.min(TAB_MAX_WIDTH, perTab));
      }
    }
    const value = `${width}px`;
    if (tabstrip.style.getPropertyValue('--tab-width') !== value) {
      tabstrip.style.setProperty('--tab-width', value);
    }
    // Keep the active tab in view once the strip actually overflows.
    const activeNode = tabstrip.querySelector('.tab.active');
    if (activeNode) {
      const nodeLeft = activeNode.offsetLeft;
      const nodeRight = nodeLeft + activeNode.offsetWidth;
      if (nodeLeft < tabstrip.scrollLeft) tabstrip.scrollLeft = nodeLeft;
      else if (nodeRight > tabstrip.scrollLeft + tabstrip.clientWidth) {
        tabstrip.scrollLeft = nodeRight - tabstrip.clientWidth;
      }
    }
    updateTabStripOverflow();
  }

  function tabFaviconKey(tab) {
    if (tab.isLoading && !tab.isPinned) return 'loading';
    return `${tab.isInternal ? tab.actualUrl || '' : ''}|${tab.favicon || ''}`;
  }

  function tabFaviconElement(tab) {
    if (tab.isLoading && !tab.isPinned) {
      const wrap = el('span', 'tab-favicon');
      wrap.appendChild(el('span', 'loading-ring'));
      return wrap;
    }
    return faviconFor(tab, 'tab-favicon');
  }

  function syncTabFavicon(node, tab) {
    const key = tabFaviconKey(tab);
    if (node._rattleFaviconKey === key) return;
    node._rattleFaviconKey = key;
    const wrap = tabFaviconElement(tab);
    const previous = node.querySelector(':scope > .tab-favicon');
    if (previous) previous.replaceWith(wrap);
    else node.insertBefore(wrap, node.firstChild);
  }

  function syncTabNode(node, tab) {
    const url = tab.actualUrl || tab.url || '';
    const titleText = tab.title || '';
    if (node.dataset.url !== url) node.dataset.url = url;
    const selected = tab.active ? 'true' : 'false';
    if (node.getAttribute('aria-selected') !== selected) node.setAttribute('aria-selected', selected);
    node.classList.toggle('active', Boolean(tab.active));
    node.classList.toggle('pinned', Boolean(tab.isPinned));
    node.classList.toggle('audible', Boolean(tab.isAudible));
    node.classList.toggle('muted', Boolean(tab.muted));
    syncTabGroup(node, tab);
    if (node.title !== titleText) node.title = titleText;
    if (!tab.isPinned) {
      const displayTitle = titleText || hostOf(tab.url) || 'New Tab';
      if (node._titleEl && node._titleEl.textContent !== displayTitle) node._titleEl.textContent = displayTitle;
      if (node._closeEl) {
        const closeLabel = `Close ${titleText || 'tab'}`;
        if (node._closeEl.getAttribute('aria-label') !== closeLabel) node._closeEl.setAttribute('aria-label', closeLabel);
      }
    }
    syncTabFavicon(node, tab);
  }

  // --- Tab hover card (Chrome shows favicon + title + domain on hover) ---
  let tabHoverTimer = null;
  let tabHoverCard = null;
  const tabHoverThumbCache = new Map();
  function hideTabHoverCard() {
    if (tabHoverTimer) { clearTimeout(tabHoverTimer); tabHoverTimer = null; }
    if (tabHoverCard) tabHoverCard.hidden = true;
  }
  function showTabHoverCard(tabId, anchorNode) {
    tabHoverTimer = null;
    if (!state || !anchorNode.isConnected) return;
    const tab = (state.tabs || []).find((t) => t.id === tabId);
    if (!tab || tab.id === state.activeTabId) return;
    if (!tabHoverCard) {
      tabHoverCard = el('div', 'tab-hover-card');
      tabHoverCard.setAttribute('role', 'tooltip');
      tabHoverCard.hidden = true;
      document.body.appendChild(tabHoverCard);
    }
    const card = tabHoverCard;
    card.textContent = '';
    const icon = faviconFor(tab, 'tab-hover-favicon');
    if (icon) card.appendChild(icon);
    const texts = el('span', 'tab-hover-texts');
    const titleText = tab.title || tab.url || '';
    texts.appendChild(el('span', 'tab-hover-title', titleText));
    const domain = hostOf(tab.actualUrl || tab.url || '');
    if (domain && domain !== titleText) texts.appendChild(el('span', 'tab-hover-domain', domain));
    card.appendChild(texts);
    const rect = anchorNode.getBoundingClientRect();
    card.hidden = false;
    card.dataset.tabId = tab.id;
    const cardWidth = card.offsetWidth || 300;
    const left = Math.max(4, Math.min(rect.left, window.innerWidth - cardWidth - 4));
    card.style.left = `${left}px`;
    card.style.top = `${rect.bottom + 4}px`;
    // Chrome's card also carries a live page thumbnail. Fetch it async and
    // append only if this card is still showing the same tab.
    if (typeof api.captureThumbnail === 'function') {
      const cacheKey = `${tab.id}|${tab.actualUrl || tab.url || ''}`;
      const cached = tabHoverThumbCache.get(cacheKey);
      const applyThumb = (dataUrl) => {
        if (!dataUrl || card.hidden || card.dataset.tabId !== tab.id) return;
        if (!card.querySelector('.tab-hover-thumb')) {
          const img = document.createElement('img');
          img.className = 'tab-hover-thumb';
          img.alt = '';
          img.src = dataUrl;
          card.appendChild(img);
        }
      };
      if (cached) applyThumb(cached);
      else api.captureThumbnail(tab.id).then((dataUrl) => {
        if (dataUrl) {
          tabHoverThumbCache.set(cacheKey, dataUrl);
          if (tabHoverThumbCache.size > 24) tabHoverThumbCache.delete(tabHoverThumbCache.keys().next().value);
        }
        applyThumb(dataUrl);
      }).catch(() => {});
    }
  }

  // Chrome-style group state on a tab node: a colored top stripe, plus a title
  // pill on the first tab of each group. `group-first` is set by renderTabs.
  const GROUP_COLORS = {
    grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#f9ab00', green: '#1e8e3e',
    pink: '#d01884', purple: '#9334e6', cyan: '#007b83', orange: '#fa903e',
  };

  function syncTabGroup(node, tab) {
    const group = tab.group && !tab.isPinned ? tab.group : null;
    node.classList.toggle('grouped', Boolean(group));
    if (group) {
      const color = GROUP_COLORS[group.color] || GROUP_COLORS.grey;
      if (node.style.getPropertyValue('--group-color') !== color) node.style.setProperty('--group-color', color);
      node.dataset.group = String(group.id);
    } else {
      node.style.removeProperty('--group-color');
      delete node.dataset.group;
    }
    if (node._groupTitleEl) {
      const text = group ? (group.title || '') : '';
      if (node._groupTitleEl.textContent !== text) node._groupTitleEl.textContent = text;
    }
  }

  function buildTabNode(tab) {
    const tabId = tab.id;
    const node = el('div', 'tab');
    node.dataset.id = tabId;
    node.dataset.pinned = tab.isPinned ? '1' : '0';
    node.setAttribute('role', 'tab');
    node.draggable = true;
    node._rattleFaviconKey = null;

    node.appendChild(tabFaviconElement(tab));
    node._rattleFaviconKey = tabFaviconKey(tab);
    const groupTitle = el('span', 'tab-group-title');
    node.appendChild(groupTitle);
    node._groupTitleEl = groupTitle;

    if (!tab.isPinned) {
      const titleEl = el('span', 'tab-title', tab.title || hostOf(tab.url) || 'New Tab');
      node.appendChild(titleEl);
      node._titleEl = titleEl;
      const audio = el('span', 'tab-audio');
      audio.appendChild(svgIcon('i-volume', 'icon icon-14'));
      node.appendChild(audio);
      const close = el('button', 'tab-close');
      close.type = 'button';
      close.title = 'Close tab';
      close.setAttribute('aria-label', `Close ${tab.title || 'tab'}`);
      close.appendChild(svgIcon('i-close', 'icon icon-14'));
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        api.command({ type: 'tab:close', id: tabId });
      });
      close.addEventListener('dblclick', (event) => event.stopPropagation());
      node.appendChild(close);
      node._closeEl = close;
    }

    node.addEventListener('click', () => {
      hideTabHoverCard();
      if (tabId !== state.activeTabId) {
        closePopups();
        api.command({ type: 'tab:activate', id: tabId });
      }
    });
    // Chrome tab hover card: after a short hover on an inactive tab, show
    // its favicon, title and domain below the tab.
    node.addEventListener('mouseenter', () => {
      hideTabHoverCard();
      tabHoverTimer = setTimeout(() => showTabHoverCard(tabId, node), 600);
    });
    node.addEventListener('mouseleave', hideTabHoverCard);
    node.addEventListener('auxclick', (event) => {
      if (event.button === 1) {
        event.preventDefault();
        api.command({ type: 'tab:close', id: tabId });
      }
    });
    node.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openTabContextMenu(tabId, event.clientX, event.clientY);
    });
    node.addEventListener('dragstart', (event) => {
      hideTabHoverCard();
      draggedTabId = tabId;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', tabId);
      // Let main poll the OS cursor so the drop can land in another window.
      api.command({ type: 'tab:drag-start', id: tabId });
      setTimeout(() => node.classList.add('dragging'), 0);
    });
    node.addEventListener('dragover', (event) => {
      if (!draggedTabId || draggedTabId === tabId) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      clearDropIndicators();
      const rect = node.getBoundingClientRect();
      node.classList.add(event.clientX < rect.left + rect.width / 2 ? 'drop-before' : 'drop-after');
    });
    node.addEventListener('drop', (event) => {
      if (!draggedTabId || draggedTabId === tabId) return;
      event.preventDefault();
      const after = node.classList.contains('drop-after');
      completeTabDrop(tabId, after);
    });
    node.addEventListener('dragend', (event) => {
      node.classList.remove('dragging');
      clearDropIndicators();
      const wasDragging = draggedTabId;
      draggedTabId = null;
      // Chrome tear-off: releasing the tab outside the strip (dropEffect
      // 'none' — no drop target accepted it) ends the cross-window drag in
      // main, which moves it to the window under the cursor or a new window.
      // Pinned tabs cannot be torn off.
      if (wasDragging === tabId) {
        // A drop in another BrowserWindow does not run this renderer's
        // dragover/drop handlers. Chromium can still report effectAllowed's
        // move value, so always give main the final cursor position for an
        // unpinned tab; completed in-window drops have already cleared
        // draggedTabId and never reach this branch.
        if (!tab.isPinned) api.command({ type: 'tab:drag-end', id: tabId });
        else api.command({ type: 'tab:drag-cancel', id: tabId });
      }
    });

    syncTabNode(node, tab);
    return node;
  }

  function renderTabs() {
    if (!state) return;
    // Split partners live in the right pane, never in the strip.
    const tabs = (state.tabs || []).filter((tab) => !tab.isSplitPartner);
    // Reconcile tab nodes in place instead of rebuilding the strip. Title,
    // favicon, loading and audible updates now only touch the changed tab,
    // which removes flicker/stutter during page loads and tab switching.
    const existing = new Map();
    for (const child of Array.from(tabstrip.children)) {
      const id = child.dataset && child.dataset.id;
      if (id) existing.set(id, child);
      else child.remove();
    }
    const seen = new Set();
    for (let index = 0; index < tabs.length; index += 1) {
      const tab = tabs[index];
      seen.add(tab.id);
      const previousGroupId = index > 0 && tabs[index - 1].group && !tabs[index - 1].isPinned ? tabs[index - 1].group.id : null;
      const groupFirst = Boolean(tab.group && !tab.isPinned && tab.group.id !== previousGroupId);
      let node = existing.get(tab.id) || null;
      const pinnedMatches = node && (node.dataset.pinned === '1') === Boolean(tab.isPinned);
      if (!node || !pinnedMatches) {
        const fresh = buildTabNode(tab);
        if (node && node.parentNode === tabstrip) node.replaceWith(fresh);
        node = fresh;
      } else {
        syncTabNode(node, tab);
      }
      node.classList.toggle('group-first', groupFirst);
      const current = tabstrip.children[index] || null;
      if (current !== node) tabstrip.insertBefore(node, current);
    }
    for (const [id, node] of existing) {
      if (!seen.has(id) && node.parentNode === tabstrip) node.remove();
    }
    // Width/scroll geometry only depends on tab order, pinning, active tab and
    // window width. Skip forced layout reads while titles/favicons/audio change.
    const layoutKey = `${window.innerWidth}|${state.activeTabId}|${tabs.map((tab) => `${tab.id}:${tab.isPinned ? 1 : 0}:${tab.group ? tab.group.id : 0}:${tab.group && tab.group.collapsed ? 1 : 0}`).join(',')}`;
    if (layoutKey !== tabLayoutKey) {
      tabLayoutKey = layoutKey;
      updateTabWidths();
    }
    if (crossWindowDropTarget) renderCrossWindowDropIndicator();
  }

  function clearDropIndicators() {
    crossWindowDropTarget = null;
    for (const node of tabstrip.querySelectorAll('.drop-before, .drop-after, .dragging')) {
      node.classList.remove('drop-before', 'drop-after', 'dragging');
    }
    tabstrip.classList.remove('drop-empty');
  }

  function renderCrossWindowDropIndicator() {
    for (const node of tabstrip.querySelectorAll('.drop-before, .drop-after')) {
      node.classList.remove('drop-before', 'drop-after');
    }
    tabstrip.classList.remove('drop-empty');
    const target = crossWindowDropTarget;
    if (!target || !state) return;
    let node = target.targetId
      ? Array.from(tabstrip.querySelectorAll('.tab')).find((item) => item.dataset.id === target.targetId)
      : null;
    if (!node && Number.isInteger(target.index)) node = tabstrip.children[target.index] || null;
    if (node) {
      node.classList.add(target.after ? 'drop-after' : 'drop-before');
    } else if (!state.tabs.length) {
      tabstrip.classList.add('drop-empty');
    } else {
      const last = tabstrip.lastElementChild;
      if (last) last.classList.add('drop-after');
    }
  }

  function showTabDropIndicator(target) {
    crossWindowDropTarget = target || null;
    renderCrossWindowDropIndicator();
  }

  function completeTabDrop(targetId, after) {
    const from = state.tabs.findIndex((tab) => tab.id === draggedTabId);
    const target = state.tabs.findIndex((tab) => tab.id === targetId);
    clearDropIndicators();
    if (from < 0 || target < 0) return;
    let to = target + (after ? 1 : 0);
    if (from < to) to -= 1;
    to = Math.max(0, Math.min(to, state.tabs.length - 1));
    const id = draggedTabId;
    const dragged = state.tabs[from];
    const targetTab = state.tabs[target];
    // Chrome: dropping an unpinned tab onto the pinned region (or before
    // the first tab) pins it; the follow-up move keeps the exact drop
    // position among the pinned tabs (main clamps pinned moves there).
    const intoPinned = Boolean(dragged && !dragged.isPinned && (targetTab.isPinned || to === 0));
    api.command({ type: 'tab:drag-cancel', id });
    draggedTabId = null;
    if (intoPinned) {
      api.command({ type: 'tab:pin', id, pinned: true });
      if (to !== from) api.command({ type: 'tab:move', id, index: to });
    } else if (to !== from) api.command({ type: 'tab:move', id, index: to });
  }

  // Chrome scrolls the tab strip horizontally on mouse-wheel over it once
  // tabs have compressed to their minimum width and the strip overflows.
  tabstrip.addEventListener('scroll', () => updateTabStripOverflow(), { passive: true });
  if (tabScrollLeftBtn) tabScrollLeftBtn.addEventListener('click', () => {
    tabstrip.scrollBy({ left: -Math.round(tabstrip.clientWidth * 0.8), behavior: 'smooth' });
  });
  if (tabScrollRightBtn) tabScrollRightBtn.addEventListener('click', () => {
    tabstrip.scrollBy({ left: Math.round(tabstrip.clientWidth * 0.8), behavior: 'smooth' });
  });

  tabstrip.addEventListener('wheel', (event) => {
    if (tabstrip.scrollWidth <= tabstrip.clientWidth) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    event.preventDefault();
    tabstrip.scrollLeft += delta;
  }, { passive: false });

  tabstrip.addEventListener('dragover', (event) => {
    // Links dragged from<web>page content onto the strip open in a new tab.
    if (!draggedTabId && event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('text/uri-list')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'link';
      return;
    }
    if (!draggedTabId || event.target !== tabstrip) return;
    event.preventDefault();
    clearDropIndicators();
    const last = tabstrip.lastElementChild;
    if (last) last.classList.add('drop-after');
  });

  tabstrip.addEventListener('drop', (event) => {
    if (!draggedTabId) {
      const uriList = event.dataTransfer ? event.dataTransfer.getData('text/uri-list') : '';
      const url = (uriList || (event.dataTransfer ? event.dataTransfer.getData('text/plain') : '')).split(/\r?\n/).filter((line) => line && !line.startsWith('#'))[0];
      if (url && /^https?:\/\//i.test(url.trim())) {
        event.preventDefault();
        api.command({ type: 'tab:open-url', url: url.trim(), background: true });
      }
      return;
    }
    if (event.target !== tabstrip) return;
    event.preventDefault();
    const last = state.tabs[state.tabs.length - 1];
    if (last && last.id !== draggedTabId) completeTabDrop(last.id, true);
  });

  // ---------------------------------------------------------------------
  // Toolbar / omnibox decorations
  // ---------------------------------------------------------------------
  function renderToolbar() {
    const tab = activeTab();
    backBtn.disabled = !(tab && tab.canGoBack);
    forwardBtn.disabled = !(tab && tab.canGoForward);

    const loading = Boolean(tab && tab.isLoading);
    reloadIcon.toggleAttribute('hidden', loading);
    stopIcon.toggleAttribute('hidden', !loading);
    reloadBtn.title = loading ? 'Stop loading (Esc)' : 'Reload (Ctrl+R)';
    reloadBtn.setAttribute('aria-label', loading ? 'Stop loading' : 'Reload');
    reloadBtn.dataset.mode = loading ? 'stop' : 'reload';
    homeBtn.hidden = !(state.settings && state.settings.showHomeButton === true);
    if (splitCloseBtn) splitCloseBtn.hidden = !state.splitPartnerTabId;
    syncSplitDivider();
    translateBtn.hidden = !(tab && tab.canTranslate);

    if (!omniboxFocused) syncOmniboxFromActive();
    else updateOmniboxDecorations();

    // Chrome only shows the Extensions puzzle button when extensions are
    // installed, and only shows the media controls button while media is
    // playing. Keep the toolbar identical to Chrome's default layout.
    const extensions = Array.isArray(state.extensions) ? state.extensions.filter(Boolean) : [];
    const hasExtensions = extensions.length > 0;
    extensionsBtn.hidden = !hasExtensions;
    const hasMedia = Array.isArray(state.tabs) && state.tabs.some((item) => item && item.isAudible);
    mediaBtn.hidden = !hasMedia;
    if (toolbarDivider) toolbarDivider.hidden = !(hasExtensions || hasMedia);
    if (!hasMedia && mediaOpen) {
      mediaOpen = false;
      mediaBubble.hidden = true;
    } else if (mediaOpen) {
      renderMediaBubble();
    }

    const hasDownloads = state.downloads && state.downloads.length > 0;
    downloadsBtn.hidden = !hasDownloads;
    if (hasDownloads && state.activeDownloads > 0) {
      downloadsBadge.hidden = false;
      downloadsBadge.textContent = String(state.activeDownloads);
    } else {
      downloadsBadge.hidden = true;
    }

    const windowTitle = tab ? `${tab.title || 'New Tab'} - Rattle Chrome` : 'Rattle Chrome';
    if (document.title !== windowTitle) document.title = windowTitle;
  }

  function syncOmniboxFromActive() {
    // If the user is editing the address bar, a late state update (for example
    // the active tab finishing its New Tab load) must never overwrite their
    // text or leave the focus flags out of sync.
    if (document.activeElement === omniboxInput) {
      if (!omniboxFocused) {
        omniboxFocused = true;
        omnibox.classList.add('focused');
      }
      updateOmniboxDecorations();
      updatePlaceholder();
      return;
    }
    const tab = activeTab();
    const value = tab && !tab.isNewTab ? tab.url : '';
    if (omniboxInput.value !== value) omniboxInput.value = value;
    updateOmniboxDecorations();
    updatePlaceholder();
  }

  function updatePlaceholder() {
    const tab = activeTab();
    let placeholder;
    if (omniboxFocused && tab && tab.isNewTab && omniboxInput.value === '') {
      placeholder = 'Press Tab then enter to ask AI Mode';
    } else {
      const names = { google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo', yahoo: 'Yahoo', ecosia: 'Ecosia', brave: 'Brave' };
      const engine = (state.settings && state.settings.searchEngine) || 'google';
      placeholder = `Search ${names[engine] || 'Google'} or type a URL`;
    }
    if (omniboxInput.placeholder !== placeholder) omniboxInput.placeholder = placeholder;
  }

  function updateOmniboxDecorations() {
    const tab = activeTab();
    if (!tab) return;

    // Chrome swaps the tune/site-controls glyph for the coloured Google "G"
    // while the omnibox is focused on an empty New Tab page, and shows the
    // "AI Mode" chip inside the pill at the same time.
    const showGoogle = Boolean(tab.isNewTab && omniboxFocused);
    const iconHref = showGoogle ? '#i-google-g' : '#i-tune';
    if (securityUse && securityUse.getAttribute('href') !== iconHref) securityUse.setAttribute('href', iconHref);
    securityIcon.classList.toggle('google-g', showGoogle);
    securityIcon.style.color = !showGoogle && /^http:/i.test(tab.url) ? 'var(--text-secondary)' : '';
    if (omniAiModeBtn) {
      omniAiModeBtn.hidden = !(showGoogle && omniboxInput.value === '');
    }

    installPageBtn.hidden = !(tab.canBookmark && !tab.isNewTab && /^https:/i.test(tab.url));

    if (tab.canBookmark && !tab.isNewTab) {
      bookmarkStar.hidden = false;
      bookmarkStar.classList.toggle('bookmarked', Boolean(tab.isBookmarked));
      bookmarkStarIcon.setAttribute('href', tab.isBookmarked ? '#i-star-filled' : '#i-star');
      bookmarkStar.title = tab.isBookmarked ? 'Edit bookmark (Ctrl+D)' : 'Bookmark this tab (Ctrl+D)';
    } else {
      bookmarkStar.hidden = true;
    }

    const zoom = tab.zoom || 1;
    zoomChip.hidden = zoom === 1;
    zoomChip.textContent = `${Math.round(zoom * 100)}%`;
  }

  // ---------------------------------------------------------------------
  // Omnibox suggestions
  // ---------------------------------------------------------------------
  function looksLikeUrlInput(text) {
    if (/\s/.test(text)) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return true;
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text)) return true;
    const authority = text.split(/[/?#]/, 1)[0];
    if (authority.includes('@')) return false;
    return /^[^/?#:]+\.[a-z]{2,63}(:\d+)?$/i.test(authority);
  }

  function buildSuggestionItems(result, text) {
    const items = [];
    const lowered = text.toLowerCase();
    const urlLike = looksLikeUrlInput(text);

    if (urlLike) {
      items.push({ type: 'url', primary: text, secondary: 'Open URL', value: text });
    }

    // Rich entities (calculator result, weather card) sit right under what
    // you typed, mirroring Chrome's entity rows.
    for (const entity of result.entities || []) {
      if (!entity || !entity.primary) continue;
      items.push({
        type: 'entity', kind: entity.entity || '', primary: entity.primary,
        secondary: entity.secondary || '', value: entity.value, action: entity.action || 'open',
      });
    }

    const seenSearches = new Set();
    for (const suggestion of result.searches || []) {
      const key = String(suggestion).toLowerCase();
      if (seenSearches.has(key)) continue;
      seenSearches.add(key);
      items.push({
        type: 'search',
        primary: suggestion,
        secondary: suggestion.toLowerCase() === lowered ? 'Google Search' : '',
        value: suggestion,
      });
      if (items.length >= (urlLike ? 5 : 6)) break;
    }
    if ((!result.searches || result.searches.length === 0) && !urlLike) {
      items.push({ type: 'search', primary: text, secondary: 'Google Search', value: text });
    }

    const seenUrls = new Set(items.filter((item) => item.type === 'url').map((item) => String(item.value).toLowerCase()));
    // The main process supplies one ranked local list. Retain the old arrays
    // as a fallback for older preload/demo hosts and for API compatibility.
    const localEntries = Array.isArray(result.local)
      ? result.local
      : [...(result.history || []).map((entry) => ({ ...entry, source: 'history' })), ...(result.bookmarks || []).map((entry) => ({ ...entry, source: 'bookmark' }))];
    for (const entry of localEntries) {
      const key = String(entry.url || '').toLowerCase();
      if (!key || seenUrls.has(key)) continue;
      seenUrls.add(key);
      const type = entry.source === 'bookmark' ? 'bookmark' : 'history';
      items.push({ type, primary: entry.title || entry.url, secondary: entry.url, url: entry.url, favicon: entry.favicon || '' });
    }
    return items.slice(0, 10);
  }

  // Chrome bolds the typed match inside each suggestion's primary text.
  function appendMatchedText(parent, text, needle) {
    const hay = String(text == null ? '' : text);
    const q = String(needle == null ? '' : needle).trim().toLowerCase();
    if (!q || !hay) {
      parent.appendChild(document.createTextNode(hay));
      return;
    }
    const lower = hay.toLowerCase();
    let at = 0;
    let idx = lower.indexOf(q, at);
    if (idx === -1) {
      parent.appendChild(document.createTextNode(hay));
      return;
    }
    while (idx !== -1 && at < hay.length) {
      if (idx > at) parent.appendChild(document.createTextNode(hay.slice(at, idx)));
      const strong = el('strong', 'row-match');
      strong.textContent = hay.slice(idx, idx + q.length);
      parent.appendChild(strong);
      at = idx + q.length;
      idx = lower.indexOf(q, at);
    }
    if (at < hay.length) parent.appendChild(document.createTextNode(hay.slice(at)));
  }

  function renderDropdown() {
    if (!dropdownOpen || suggestionItems.length === 0) {
      omniboxDropdown.textContent = '';
      dropdownSignature = null;
      omniboxDropdown.hidden = true;
      omniboxInput.setAttribute('aria-expanded', 'false');
      return;
    }
    omniboxDropdown.hidden = false;
    omniboxDropdown.classList.toggle('stale', suggestionsStale);
    omniboxInput.setAttribute('aria-expanded', 'true');
    if (!suggestionsStale) omniboxInput.setAttribute('aria-activedescendant', `omni-row-${selectedSuggestion}`);
    const signature = `${suggestionsStale ? 1 : 0}|${selectedSuggestion}|${suggestionItems.map((item) => `${item.type}~${item.primary}~${item.secondary || ''}~${item.value || item.url || ''}~${item.favicon ? 1 : 0}`).join('|')}`;
    if (signature === dropdownSignature) return;
    dropdownSignature = signature;
    omniboxDropdown.textContent = '';

    suggestionItems.forEach((item, index) => {
      const row = el('button', 'omni-row');
      row.type = 'button';
      row.id = `omni-row-${index}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', index === selectedSuggestion ? 'true' : 'false');
      if (index === selectedSuggestion) row.classList.add('selected');

      const leading = el('span', 'row-leading');
      const iconName = item.type === 'search' ? 'i-search'
        : item.type === 'url' ? 'i-globe'
          : item.type === 'history' ? 'i-history' : 'i-bookmark';
      if ((item.type === 'history' || item.type === 'bookmark') && item.favicon) {
        const img = document.createElement('img');
        img.className = 'row-favicon';
        img.src = item.favicon;
        img.alt = '';
        leading.appendChild(img);
      } else {
        leading.appendChild(svgIcon(iconName, 'icon icon-18'));
      }
      row.appendChild(leading);

      const textWrap = el('span', 'row-text');
      const primarySpan = el('span', 'row-primary');
      appendMatchedText(primarySpan, item.primary, suggestionText);
      textWrap.appendChild(primarySpan);
      if (item.secondary) textWrap.appendChild(el('span', 'row-secondary', item.secondary));
      row.appendChild(textWrap);

      if (item.type === 'history') row.appendChild(el('span', 'row-type', 'History'));
      else if (item.type === 'bookmark') row.appendChild(el('span', 'row-type', 'Bookmark'));

      row.addEventListener('mousedown', (event) => event.preventDefault());
      row.addEventListener('mouseenter', () => {
        if (suggestionsStale) return;
        selectedSuggestion = index;
        updateSelectedRow();
      });
      row.addEventListener('click', () => {
        if (suggestionsStale || suggestionText !== omniboxInput.value.trim()) return;
        chooseSuggestion(item);
      });
      omniboxDropdown.appendChild(row);
    });
  }

  function updateSelectedRow() {
    const rows = omniboxDropdown.querySelectorAll('.omni-row');
    rows.forEach((row, index) => {
      row.classList.toggle('selected', index === selectedSuggestion);
      row.setAttribute('aria-selected', index === selectedSuggestion ? 'true' : 'false');
    });
    const selected = rows[selectedSuggestion];
    if (selected) selected.scrollIntoView({ block: 'nearest' });
    omniboxInput.setAttribute('aria-activedescendant', `omni-row-${selectedSuggestion}`);
  }

  function closeDropdown() {
    if (remoteSuggestTimer) { clearTimeout(remoteSuggestTimer); remoteSuggestTimer = null; }
    dropdownOpen = false;
    dropdownSignature = null;
    suggestionItems = [];
    selectedSuggestion = 0;
    suggestionsStale = false;
    omniboxDropdown.hidden = true;
    omniboxDropdown.classList.remove('stale');
    omniboxInput.setAttribute('aria-expanded', 'false');
    omniboxInput.removeAttribute('aria-activedescendant');
  }

  // Chrome-style inline autocomplete: when the top history/bookmark match's
  // URL starts with what was typed, append the remainder as a selected
  // suffix (typing "gith" shows "github.com" with "ub.com" selected).
  let omniboxComposing = false;
  function applyInlineCompletion(text) {
    const typed = String(text || '').trim();
    if (!typed || /\s/.test(typed) || omniboxComposing) return;
    if (!omniboxFocused || document.activeElement !== omniboxInput) return;
    if (omniboxInput.value !== typed) return;
    if (omniboxInput.selectionStart !== typed.length || omniboxInput.selectionEnd !== typed.length) return;
    for (const item of suggestionItems) {
      if (item.type !== 'history' && item.type !== 'bookmark') continue;
      const candidate = String(item.url || '').replace(/^https?:\/\//i, '').replace(/\/$/, '');
      if (candidate.length > typed.length && candidate.toLowerCase().startsWith(typed.toLowerCase())) {
        const completed = typed + candidate.slice(typed.length);
        omniboxInput.value = completed;
        try { omniboxInput.setSelectionRange(typed.length, completed.length); } catch { /* ignore */ }
        return;
      }
    }
  }

  async function requestSuggestions(text) {
    const seq = ++suggestionSeq;
    suggestionText = text;
    let result = { history: [], bookmarks: [], searches: [] };
    try {
      result = await api.suggest(text);
    } catch {
      result = { history: [], bookmarks: [], searches: [] };
    }
    if (seq !== suggestionSeq) return;
    if (!omniboxFocused) return;
    if (omniboxInput.value.trim() !== text.trim()) return;
    suggestionItems = buildSuggestionItems(result, text);
    selectedSuggestion = 0;
    suggestionsStale = false;
    dropdownOpen = suggestionItems.length > 0;
    renderDropdown();
    applyInlineCompletion(text);
    // Fetch Google's live suggestions after the local rows are already on
    // screen; debounce so fast typing issues one request instead of one per
    // keystroke. When they arrive, merge them without resetting the user's
    // current arrow-key selection.
    if (remoteSuggestTimer) { clearTimeout(remoteSuggestTimer); remoteSuggestTimer = null; }
    if (typeof api.remoteSuggest === 'function' && (result.searches || []).length > 0) {
      remoteSuggestTimer = setTimeout(() => {
        remoteSuggestTimer = null;
        if (seq !== suggestionSeq || !omniboxFocused) return;
        if (omniboxInput.value.trim() !== text.trim()) return;
        api.remoteSuggest(text).then((remote) => {
          if (seq !== suggestionSeq || !omniboxFocused) return;
          if (omniboxInput.value.trim() !== text.trim()) return;
          const extra = Array.isArray(remote) ? remote : [];
          if (!extra.length) return;
          // Remote rows are plain search strings, except rich entity objects
          // (weather) which merge into the entities list instead.
          const extraSearches = extra.filter((item) => typeof item === 'string');
          const extraEntities = extra.filter((item) => item && typeof item === 'object');
          const merged = {
            history: result.history || [],
            bookmarks: result.bookmarks || [],
            local: result.local,
            searches: [...(result.searches || []), ...extraSearches],
            entities: [...(result.entities || []), ...extraEntities],
          };
          suggestionItems = buildSuggestionItems(merged, text);
          if (selectedSuggestion >= suggestionItems.length) selectedSuggestion = 0;
          dropdownOpen = suggestionItems.length > 0;
          renderDropdown();
        }).catch(() => {});
      }, 110);
    }
  }

  function scheduleSuggestions(text) {
    const trimmed = text.trim();
    if (suggestionTimer) clearTimeout(suggestionTimer);
    if (remoteSuggestTimer) { clearTimeout(remoteSuggestTimer); remoteSuggestTimer = null; }
    // Keep the dropdown/overlay open while typing. Hiding and reopening it on
    // every keystroke re-attached the native tab view and re-captured a page
    // screenshot each character, which made omnibox typing visibly stutter.
    // Rows from the previous query are marked stale and ignored until the new
    // local suggestions arrive (~15 ms), and Enter submits the typed text.
    suggestionSeq += 1;
    if (dropdownOpen) {
      suggestionsStale = true;
      omniboxDropdown.classList.add('stale');
      omniboxInput.setAttribute('aria-expanded', 'false');
      omniboxInput.removeAttribute('aria-activedescendant');
    }
    if (!trimmed) {
      suggestionTimer = null;
      suggestionText = '';
      closeDropdown();
      return;
    }
    suggestionTimer = setTimeout(() => {
      suggestionTimer = null;
      requestSuggestions(trimmed);
    }, 15);
  }

  function chooseSuggestion(item) {
    closeDropdown();
    omniboxInput.blur();
    if (item.type === 'entity') {
      if (item.action === 'copy') api.command({ type: 'omnibox:copy-result', text: item.value });
      else api.command({ type: 'nav:go', input: item.value });
    } else if (item.type === 'search') {
      api.command({ type: 'nav:search', query: item.value });
    } else if (item.type === 'url') {
      api.command({ type: 'nav:go', input: item.value });
    } else {
      api.command({ type: 'nav:go', input: item.url });
    }
  }

  function submitRawInput() {
    const raw = omniboxInput.value;
    if (!raw.trim()) {
      omniboxInput.blur();
      return;
    }
    closeDropdown();
    omniboxInput.blur();
    api.command({ type: 'nav:go', input: raw });
  }

  function focusOmnibox(select = true, query = null) {
    closePopups();
    const tab = activeTab();
    if (query != null) omniboxInput.value = query;
    else if (!omniboxFocused) omniboxInput.value = tab && !tab.isNewTab ? tab.url : '';
    omniboxFocused = true;
    omnibox.classList.add('focused');
    omniboxInput.focus();
    if (select) omniboxInput.select();
    updatePlaceholder();
    updateOmniboxDecorations();
    if (omniboxInput.value.trim()) {
      requestSuggestions(omniboxInput.value.trim());
    } else {
      closeDropdown();
    }
  }

  omniboxInput.addEventListener('focus', () => {
    omniboxFocused = true;
    omnibox.classList.add('focused');
    updatePlaceholder();
    updateOmniboxDecorations();
    const value = omniboxInput.value;
    if (value) {
      setTimeout(() => {
        if (document.activeElement === omniboxInput) omniboxInput.select();
      }, 0);
      requestSuggestions(value.trim());
    }
  });

  function releaseOmniboxFocus() {
    if (!omniboxFocused) return;
    omniboxFocused = false;
    omnibox.classList.remove('focused');
    if (suggestionTimer) clearTimeout(suggestionTimer);
    suggestionSeq += 1;
    closeDropdown();
    syncOmniboxFromActive();
  }

  omniboxInput.addEventListener('blur', releaseOmniboxFocus);

  // Chromium's network-change notifier fires `online` in the shell when Wi-Fi
  // or Ethernet comes back. Ask main to reload tabs parked on transient
  // network error pages instead of leaving stale error pages after a dropout.
  window.addEventListener('online', () => {
    try { window.browserAPI.command({ type: 'network:online' }); } catch { /* ignore */ }
  });

  // Moving focus into a tab's WebContentsView (for example clicking the New Tab
  // search box) blurs the shell window without firing a DOM blur on the input.
  // Treat that like Chrome treats leaving the omnibox: drop focus state and show
  // the active tab's current URL again.
  window.addEventListener('blur', () => {
    // A newly opened tab can steal native focus for a moment while its
    // WebContentsView becomes ready. The main process reclaims the omnibox in
    // that window; ignore the transient blur so typed text is never discarded.
    if (Date.now() < omniboxReclaimGuardUntil) return;
    if (document.activeElement === omniboxInput) omniboxInput.blur();
    releaseOmniboxFocus();
  });

  omniboxInput.addEventListener('input', () => {
    updatePlaceholder();
    updateOmniboxDecorations();
    selectedSuggestion = 0;
    scheduleSuggestions(omniboxInput.value);
  });
  omniboxInput.addEventListener('compositionstart', () => { omniboxComposing = true; });
  omniboxInput.addEventListener('compositionend', () => { omniboxComposing = false; });

  omniboxInput.addEventListener('keydown', (event) => {
    const key = event.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (suggestionsStale) return;
      if (!dropdownOpen || suggestionItems.length === 0) {
        if (key === 'ArrowDown' && omniboxInput.value.trim()) {
          event.preventDefault();
          requestSuggestions(omniboxInput.value.trim());
        }
        return;
      }
      event.preventDefault();
      // Revert any inline completion suffix before moving the selection,
      // matching Chrome (the input shows the typed text while browsing rows).
      if (omniboxInput.selectionStart < omniboxInput.selectionEnd) {
        omniboxInput.value = omniboxInput.value.slice(0, omniboxInput.selectionStart);
      }
      const delta = key === 'ArrowDown' ? 1 : -1;
      selectedSuggestion = (selectedSuggestion + delta + suggestionItems.length) % suggestionItems.length;
      updateSelectedRow();
      return;
    }
    if (key === 'Enter') {
      event.preventDefault();
      const currentText = omniboxInput.value.trim();
      if (!suggestionsStale && dropdownOpen && suggestionItems[selectedSuggestion]
        && suggestionText === currentText) {
        chooseSuggestion(suggestionItems[selectedSuggestion]);
      } else {
        submitRawInput();
      }
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      if (suggestionTimer) clearTimeout(suggestionTimer);
      suggestionSeq += 1;
      closeDropdown();
      omniboxInput.blur();
      return;
    }
    if (key === 'Tab') {
      const tab = activeTab();
      // Chrome 159 shows an AI Mode hint on an empty New Tab omnibox; Tab there
      // merely leaves the address bar in this prototype.
      if (suggestionsStale || !dropdownOpen || suggestionItems.length === 0) {
        if (tab && tab.isNewTab && omniboxInput.value === '') {
          event.preventDefault();
          omniboxInput.blur();
        }
        return;
      }
      event.preventDefault();
      const delta = event.shiftKey ? -1 : 1;
      selectedSuggestion = (selectedSuggestion + delta + suggestionItems.length) % suggestionItems.length;
      updateSelectedRow();
    }
  });

  // ---------------------------------------------------------------------
  // Toolbar buttons
  // ---------------------------------------------------------------------
  newTabBtn.addEventListener('click', () => api.command({ type: 'tab:new' }));
  if (restoreTabsBtn) {
    restoreTabsBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!state || !state.canRestoreTabs || restoreTabsBtn.disabled) return;
      restoreTabsBtn.disabled = true;
      api.command({ type: 'session:restore' });
    });
  }
  if (restorePromptClose) {
    restorePromptClose.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      dismissRestorePrompt();
    });
  }
  backBtn.addEventListener('click', () => api.command({ type: 'nav:back' }));
  forwardBtn.addEventListener('click', () => api.command({ type: 'nav:forward' }));
  reloadBtn.addEventListener('click', () => {
    if (reloadBtn.dataset.mode === 'stop') api.command({ type: 'nav:stop' });
    else api.command({ type: 'nav:reload' });
  });
  homeBtn.addEventListener('click', () => api.command({ type: 'nav:home' }));
  if (splitCloseBtn) splitCloseBtn.addEventListener('click', () => api.command({ type: 'split:close' }));

  siteControlsBtn.addEventListener('mousedown', (event) => event.preventDefault());
  siteControlsBtn.addEventListener('click', () => {
    if (siteInfoOpen) {
      siteInfoOpen = false;
      siteInfoPanel.hidden = true;
      return;
    }
    closePopups('site-info');
    showSiteInfo();
  });

  if (omniAiModeBtn) {
    omniAiModeBtn.addEventListener('mousedown', (event) => event.preventDefault());
    omniAiModeBtn.addEventListener('click', () => {
      closePopups();
      api.command({ type: 'ai:open' });
    });
  }
  installPageBtn.addEventListener('click', () => {
    closePopups();
    showToast('This page can’t be installed as an app yet.');
  });
  extensionsBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (extensionsMenuOpen) {
      closePopups();
      return;
    }
    closePopups('extensions');
    extensionsMenuOpen = true;
    renderExtensionsMenu();
  });
  function renderMediaBubble() {
    if (!mediaOpen || !state) {
      mediaBubble.hidden = true;
      mediaBubbleSignature = null;
      mediaBubbleWidth = 0;
      return;
    }
    const tabs = (state.tabs || []).filter((tab) => tab && tab.isAudible);
    if (tabs.length === 0) {
      mediaOpen = false;
      mediaBubble.hidden = true;
      mediaBubbleSignature = null;
      mediaBubbleWidth = 0;
      return;
    }
    const tabsSignature = tabs.map((tab) => `${tab.id}~${tab.title || ''}~${tab.favicon || ''}~${tab.muted ? 1 : 0}~${tab.isInternal ? tab.actualUrl || '' : ''}`).join('|');
    mediaBubble.hidden = false;
    if (tabsSignature === mediaBubbleSignature && mediaBubbleWidth === window.innerWidth) return;
    let right = 8;
    try {
      const rect = mediaBtn.getBoundingClientRect();
      right = Math.max(8, Math.round(window.innerWidth - rect.right));
    } catch { /* ignore */ }
    mediaBubbleSignature = tabsSignature;
    mediaBubbleWidth = window.innerWidth;
    mediaBubble.textContent = '';
    mediaBubble.style.right = `${right}px`;
    const head = el('div', 'media-head');
    head.appendChild(el('span', '', 'Media controls'));
    mediaBubble.appendChild(head);
    for (const tab of tabs) {
      const row = el('div', 'media-row');
      const art = el('span', 'media-art');
      const mediaFallback = () => {
        art.textContent = '';
        if (tab.isInternal) art.appendChild(svgIcon(internalIconFor(tab) || 'i-media', 'icon icon-20'));
        else art.appendChild(fallbackFaviconLetter(tab.title, tab.actualUrl || tab.url));
      };
      if (tab.favicon) {
        const img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.src = tab.favicon;
        img.addEventListener('error', mediaFallback, { once: true });
        art.appendChild(img);
      } else {
        mediaFallback();
      }
      row.appendChild(art);
      const meta = el('div', 'media-meta');
      meta.appendChild(el('div', 'media-title', tab.title || tab.url || 'Media'));
      meta.appendChild(el('div', 'media-host', hostOf(tab.actualUrl || tab.url || '')));
      row.appendChild(meta);
      const actions = el('div', 'media-actions');
      const mute = el('button', 'icon-btn media-action-btn');
      mute.type = 'button';
      mute.title = tab.muted ? 'Unmute site' : 'Mute site';
      mute.setAttribute('aria-label', mute.title);
      mute.appendChild(svgIcon('i-volume', 'icon icon-18'));
      mute.addEventListener('click', (event) => {
        event.stopPropagation();
        api.command({ type: 'tab:mute', id: tab.id });
      });
      actions.appendChild(mute);
      const toggle = el('button', 'icon-btn media-action-btn');
      toggle.type = 'button';
      toggle.title = 'Pause';
      toggle.setAttribute('aria-label', 'Pause');
      toggle.appendChild(svgIcon('i-pause', 'icon icon-18'));
      toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        api.command({ type: 'media:toggle', id: tab.id });
      });
      actions.appendChild(toggle);
      row.appendChild(actions);
      row.addEventListener('click', () => {
        closePopups();
        api.command({ type: 'tab:activate', id: tab.id });
      });
      mediaBubble.appendChild(row);
    }
  }

  mediaBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (mediaOpen) {
      closePopups();
      return;
    }
    if (!state || !state.tabs.some((tab) => tab && tab.isAudible)) {
      showToast('No media is playing');
      return;
    }
    closePopups('media');
    mediaOpen = true;
    renderMediaBubble();
  });

  permissionBlock.addEventListener('click', () => { answerPermission(false); });
  permissionAllow.addEventListener('click', () => { answerPermission(true); });
  dangerDiscard.addEventListener('click', () => { answerDanger(false); });
  dangerKeep.addEventListener('click', () => { answerDanger(true); });
  $('clearDataClose').addEventListener('click', () => closeClearDataPrompt());
  $('clearDataCancel').addEventListener('click', () => closeClearDataPrompt());
  $('clearDataConfirm').addEventListener('click', () => confirmClearData());
  $('qrCodeClose').addEventListener('click', () => closeQrCodePrompt());
  $('createShortcutClose').addEventListener('click', () => closeCreateShortcutPrompt());
  $('createShortcutCancel').addEventListener('click', () => closeCreateShortcutPrompt());
  $('createShortcutConfirm').addEventListener('click', () => confirmCreateShortcut());
  $('groupEditClose').addEventListener('click', () => closeGroupEditPrompt());
  $('groupEditCancel').addEventListener('click', () => closeGroupEditPrompt());
  $('groupEditConfirm').addEventListener('click', () => confirmGroupEdit());
  groupEditName.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      confirmGroupEdit();
    }
  });
  for (const input of [createShortcutName, createShortcutUrl]) {
    if (!input) continue;
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        confirmCreateShortcut();
      }
    });
  }
  translateBtn.addEventListener('mousedown', (event) => event.preventDefault());
  translateBtn.addEventListener('click', () => toggleTranslateBubble());
  translateGo.addEventListener('click', () => {
    if (translateBusy) return;
    translateGo.hidden = true;
    translateRestore.hidden = true;
    setTranslateStatus('Translating…', true);
    api.command({ type: 'translate:run', lang: translateLang.value });
  });
  translateRestore.addEventListener('click', () => {
    if (translateBusy) return;
    setTranslateStatus('Showing original…', true);
    api.command({ type: 'translate:restore' });
  });
  bookmarkStar.addEventListener('click', () => api.command({ type: 'bookmark:toggle' }));
  zoomChip.addEventListener('click', () => api.command({ type: 'zoom:reset' }));
  profileBtn.addEventListener('click', () => {
    closePopups();
    api.command({ type: 'nav:go', input: 'chrome://settings/' });
  });
  allBookmarksBtn.addEventListener('click', () => {
    closePopups();
    api.command({ type: 'nav:go', input: 'chrome://bookmarks/' });
  });
  bookmarksAppsBtn.addEventListener('click', () => {
    const rect = bookmarksAppsBtn.getBoundingClientRect();
    showContextMenuAt(rect.left, rect.bottom + 4, [
      { label: 'Gmail', icon: 'i-globe', action: () => api.command({ type: 'nav:go', input: 'https://mail.google.com/' }) },
      { label: 'Drive', icon: 'i-globe', action: () => api.command({ type: 'nav:go', input: 'https://drive.google.com/' }) },
      { label: 'YouTube', icon: 'i-globe', action: () => api.command({ type: 'nav:go', input: 'https://www.youtube.com/' }) },
      { label: 'Maps', icon: 'i-globe', action: () => api.command({ type: 'nav:go', input: 'https://maps.google.com/' }) },
      { sep: true },
      { label: 'Search', icon: 'i-search', action: () => api.command({ type: 'nav:go', input: 'https://www.google.com/' }) },
    ], 'apps');
  });
  bookmarksOverflowBtn.addEventListener('click', () => {
    if (bookmarkOverflowOpen) {
      hideBookmarkOverflow();
      return;
    }
    openBookmarkOverflow();
  });

  // ---------------------------------------------------------------------
  // Bookmarks bar
  // ---------------------------------------------------------------------
  function bookmarkOrderValue(bookmark) {
    const position = Number(bookmark && bookmark.chromePosition);
    return Number.isFinite(position) && position >= 0 ? position : null;
  }

  function barBookmarkFavicon(bookmark) {
    const wrap = el('span', 'bookmark-favicon');
    const host = hostOf(bookmark.url).toLowerCase();
    const data = state.favicons && typeof state.favicons[host] === 'string'
      ? state.favicons[host]
      : '';
    const fallback = () => {
      wrap.textContent = '';
      wrap.appendChild(fallbackFaviconLetter(bookmark.title, bookmark.url));
    };
    if (/^data:image\//i.test(data)) {
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.src = data;
      img.addEventListener('error', fallback, { once: true });
      wrap.appendChild(img);
    } else {
      fallback();
    }
    return wrap;
  }

  function createBookmarkChip(bookmark) {
    const chip = el('button', 'bookmark-chip');
    chip.type = 'button';
    chip.title = `${bookmark.title}\n${bookmark.url}`;
    chip.appendChild(barBookmarkFavicon(bookmark));
    chip.appendChild(el('span', '', bookmark.title || bookmark.url));
    chip.addEventListener('click', () => {
      closePopups();
      api.command({ type: 'nav:go', input: bookmark.url });
    });
    chip.addEventListener('auxclick', (event) => {
      if (event.button === 1) {
        event.preventDefault();
        api.command({ type: 'tab:new', url: bookmark.url, background: true });
      }
    });
    chip.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openBookmarkContextMenu(bookmark, event.clientX, event.clientY);
    });
    return chip;
  }

  function hideBookmarkOverflow() {
    bookmarkOverflowOpen = false;
    bookmarkOverflowMenu.hidden = true;
    bookmarkOverflowMenu.textContent = '';
  }

  function openBookmarkOverflow() {
    if (!overflowBookmarks.length) return;
    closePopups('overflow');
    bookmarkOverflowMenu.textContent = '';
    for (const bookmark of overflowBookmarks) {
      const item = el('button', 'bookmark-overflow-item');
      item.type = 'button';
      item.title = bookmark.url;
      item.appendChild(barBookmarkFavicon(bookmark));
      item.appendChild(el('span', '', bookmark.title || bookmark.url));
      item.addEventListener('click', () => {
        closePopups();
        api.command({ type: 'nav:go', input: bookmark.url });
      });
      item.addEventListener('auxclick', (event) => {
        if (event.button === 1) {
          event.preventDefault();
          closePopups();
          api.command({ type: 'tab:new', url: bookmark.url, background: true });
        }
      });
      item.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        openBookmarkContextMenu(bookmark, event.clientX, event.clientY);
      });
      bookmarkOverflowMenu.appendChild(item);
    }
    bookmarkOverflowMenu.hidden = false;
    bookmarkOverflowOpen = true;
    const anchor = bookmarksOverflowBtn.getBoundingClientRect();
    const rect = bookmarkOverflowMenu.getBoundingClientRect();
    const left = Math.max(4, Math.min(anchor.left, window.innerWidth - rect.width - 6));
    const top = Math.max(4, Math.min(anchor.bottom + 3, window.innerHeight - rect.height - 6));
    bookmarkOverflowMenu.style.left = `${left}px`;
    bookmarkOverflowMenu.style.top = `${top}px`;
  }

  function renderBookmarksBar(force = false) {
    const visible = Boolean(state.bookmarksBar);
    bookmarksBar.hidden = !visible;
    if (!visible) {
      if (bookmarkOverflowOpen) hideBookmarkOverflow();
      bookmarksOverflowBtn.hidden = true;
      return;
    }

    // Bookmark data only changes when collectionsVersion bumps, so avoid
    // filtering/sorting the whole bookmark list on every tab/title/loading
    // state update (profiles can hold thousands of bookmarks).
    let barBookmarks;
    if (bookmarkBarCacheVersion === state.collectionsVersion && bookmarkBarCacheList) {
      barBookmarks = bookmarkBarCacheList;
    } else {
      const folderOf = (item) => String(item.folder || 'Bookmarks bar').replace(/\\/g, '/').trim() || 'Bookmarks bar';
      barBookmarks = state.bookmarks
        .filter((item) => folderOf(item) === 'Bookmarks bar')
        .sort((a, b) => {
          const ap = bookmarkOrderValue(a);
          const bp = bookmarkOrderValue(b);
          if (ap !== null && bp !== null) return ap - bp;
          if (ap !== null) return -1;
          if (bp !== null) return 1;
          return (Number(b.dateAdded) || 0) - (Number(a.dateAdded) || 0);
        });
      bookmarkBarCacheRef = state.bookmarks;
      bookmarkBarCacheVersion = state.collectionsVersion;
      bookmarkBarCacheList = barBookmarks;
      bookmarkBarSigBase = barBookmarks.map((item) => `${item.id}~${item.title}~${item.url}~${item.folder}`).join('|');
    }
    const faviconSig = Number.isFinite(state.collectionsVersion) && Number.isFinite(state.faviconsVersion)
      ? `c${state.collectionsVersion}f${state.faviconsVersion}`
      : Object.keys(state.favicons || {})
        .sort()
        .map((key) => `${key}:${String(state.favicons[key] || '').length}`)
        .join(',');
    const signature = `${bookmarkBarSigBase}#${faviconSig}`;
    if (!force && signature === bookmarksSignature) return;
    bookmarksSignature = signature;
    if (bookmarkOverflowOpen) hideBookmarkOverflow();
    bookmarksItems.textContent = '';
    overflowBookmarks = [];

    if (barBookmarks.length === 0) {
      bookmarksOverflowBtn.hidden = true;
      bookmarksItems.appendChild(el('span', 'bookmarks-empty', 'For quick access, place your bookmarks here on the bookmarks bar.'));
      return;
    }

    const gap = 2;
    const barStyle = getComputedStyle(bookmarksBar);
    const padding = (parseFloat(barStyle.paddingLeft) || 0) + (parseFloat(barStyle.paddingRight) || 0);
    const allWidth = Math.ceil(allBookmarksBtn.getBoundingClientRect().width) || 112;
    const fixedWidth = bookmarksAppsBtn.getBoundingClientRect().width + 4 + 12 + 12 + allWidth;
    const maxAll = bookmarksBar.clientWidth - padding - fixedWidth - 4;
    const overflowAvailable = bookmarksBar.clientWidth - padding - fixedWidth - 30 - 8;
    // Measure only as many chips as can actually fit instead of building and
    // laying out a DOM node for every bookmark in large profiles (hundreds of
    // bookmarks otherwise cost a layout pass during startup).
    const measure = el('div', 'bookmarks-measure');
    document.body.appendChild(measure);
    const chips = [];
    const widths = [];
    let totalWidth = 0;
    let exceedsAll = false;
    let cutoff = 0;
    const computeCutoff = () => {
      let used = 0;
      let count = 0;
      for (const width of widths) {
        const add = width + (count ? gap : 0);
        if (count === 0 || used + add <= overflowAvailable) {
          used += add;
          count += 1;
        } else {
          break;
        }
      }
      return count;
    };
    // Append/measure in small batches: one forced layout per batch instead of
    // one forced layout per bookmark.
    const MEASURE_BATCH = 32;
    for (let start = 0; start < barBookmarks.length && !(exceedsAll && cutoff < widths.length); start += MEASURE_BATCH) {
      const batchEnd = Math.min(barBookmarks.length, start + MEASURE_BATCH);
      const batchChips = [];
      for (let i = start; i < batchEnd; i += 1) {
        const chip = createBookmarkChip(barBookmarks[i]);
        measure.appendChild(chip);
        batchChips.push(chip);
      }
      const batchWidths = batchChips.map((chip) => Math.ceil(chip.getBoundingClientRect().width) || 28);
      for (let i = 0; i < batchChips.length; i += 1) {
        const width = batchWidths[i];
        chips.push(batchChips[i]);
        widths.push(width);
        totalWidth += width + (widths.length > 1 ? gap : 0);
        if (totalWidth > maxAll) exceedsAll = true;
        if (exceedsAll) {
          cutoff = computeCutoff();
          if (cutoff < widths.length) break;
        }
      }
    }
    measure.remove();
    const visibleCount = exceedsAll ? Math.max(1, cutoff) : barBookmarks.length;
    for (let i = 0; i < visibleCount; i += 1) bookmarksItems.appendChild(chips[i]);
    overflowBookmarks = barBookmarks.slice(visibleCount);
    bookmarksOverflowBtn.hidden = overflowBookmarks.length === 0;
  }

  // ---------------------------------------------------------------------
  // Popup management
  // ---------------------------------------------------------------------
  function openClearDataPrompt() {
    if (!clearDataPrompt) return;
    closePopups('clear-data');
    closeDropdown();
    updateSnapshotPosition();
    clearDataPrompt.hidden = false;
    clearDataRange.focus();
  }

  function closeClearDataPrompt() {
    if (clearDataPrompt) clearDataPrompt.hidden = true;
  }

  function openCreateShortcutPrompt() {
    if (!createShortcutPrompt) return;
    const tab = activeTab();
    let name = tab && tab.title ? tab.title : '';
    let url = tab && tab.url ? tab.url : '';
    if (url && !/^https?:\/\//i.test(url)) {
      url = url === 'chrome://newtab/' ? '' : url;
    }
    if (!name && url) {
      try { name = new URL(url).hostname.replace(/^www\./, ''); } catch { name = ''; }
    }
    closePopups('create-shortcut');
    closeDropdown();
    updateSnapshotPosition();
    createShortcutName.value = name;
    createShortcutUrl.value = url;
    createShortcutPrompt.hidden = false;
    createShortcutName.focus();
    createShortcutName.select();
  }

  function openQrCodePrompt(payload) {
    if (!qrCodePrompt || !payload) return;
    closePopups('qr-code');
    closeDropdown();
    updateSnapshotPosition();
    qrCodeImage.innerHTML = typeof payload.svg === 'string' ? payload.svg : '';
    qrCodeUrl.textContent = payload.url || '';
    qrCodePrompt.hidden = false;
    $('qrCodeClose').focus();
  }

  function closeQrCodePrompt() {
    if (qrCodePrompt) qrCodePrompt.hidden = true;
  }

  function closeCreateShortcutPrompt() {
    if (createShortcutPrompt) createShortcutPrompt.hidden = true;
  }

  // Rename a tab group and pick its color. Saves through tab:group-update.
  function openGroupEditPrompt(group) {
    if (!groupEditPrompt || !group) return;
    closePopups('group-edit');
    closeDropdown();
    updateSnapshotPosition();
    groupEditId = group.id;
    groupEditColor = GROUP_COLORS[group.color] ? group.color : 'grey';
    groupEditName.value = group.title || '';
    groupEditColors.textContent = '';
    for (const name of Object.keys(GROUP_COLORS)) {
      const swatch = el('button', 'group-edit-swatch');
      swatch.type = 'button';
      swatch.dataset.color = name;
      swatch.title = name;
      swatch.setAttribute('aria-label', name);
      swatch.setAttribute('role', 'radio');
      swatch.style.setProperty('--swatch', GROUP_COLORS[name]);
      swatch.addEventListener('click', () => selectGroupEditColor(name));
      groupEditColors.appendChild(swatch);
    }
    selectGroupEditColor(groupEditColor);
    groupEditPrompt.hidden = false;
    groupEditName.focus();
    groupEditName.select();
  }

  function selectGroupEditColor(name) {
    groupEditColor = name;
    for (const swatch of groupEditColors.children) {
      const selected = swatch.dataset.color === name;
      swatch.classList.toggle('selected', selected);
      swatch.setAttribute('aria-checked', String(selected));
    }
  }

  function closeGroupEditPrompt() {
    if (groupEditPrompt) groupEditPrompt.hidden = true;
    groupEditId = null;
  }

  function confirmGroupEdit() {
    if (groupEditId === null) return closeGroupEditPrompt();
    api.command({ type: 'tab:group-update', groupId: groupEditId, title: groupEditName.value, color: groupEditColor });
    closeGroupEditPrompt();
  }

  function confirmCreateShortcut() {
    const title = createShortcutName.value.trim();
    let raw = createShortcutUrl.value.trim();
    if (raw && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = `https://${raw}`;
    let url = '';
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') url = parsed.href;
    } catch { url = ''; }
    if (!url) {
      createShortcutUrl.focus();
      showToast('Enter a valid web address');
      return;
    }
    closeCreateShortcutPrompt();
    api.command({ type: 'internal:action', action: 'shortcuts.add', payload: { title: title || undefined, url } });
    showToast('Shortcut created');
  }

  function confirmClearData() {
    const options = {
      range: clearDataRange.value,
      history: clearDataHistory.checked,
      cookies: clearDataCookies.checked,
      cache: clearDataCache.checked,
    };
    closeClearDataPrompt();
    api.command({ type: 'clear-browsing-data:confirm', ...options });
  }

  function closePopups(except = '') {
    if (except !== 'menu' && menuOpen) {
      menuOpen = false;
      menuStack = [];
      menu.hidden = true;
    }
    if (except !== 'extensions' && extensionsMenuOpen) {
      extensionsMenuOpen = false;
      extensionsMenu.hidden = true;
    }
    if (except !== 'downloads' && downloadsOpen) {
      downloadsOpen = false;
      downloadsBubble.hidden = true;
    }
    if (except !== 'media' && mediaOpen) {
      mediaOpen = false;
      mediaBubble.hidden = true;
    }
    if (except !== 'tab-search' && tabSearchOpen) {
      tabSearchOpen = false;
      tabSearchPanel.hidden = true;
    }
    if (except !== 'context' && contextMenuOpen) {
      hideContextMenu();
    }
    if (except !== 'site-info' && siteInfoOpen) {
      siteInfoOpen = false;
      siteInfoPanel.hidden = true;
    }
    if (except !== 'overflow' && bookmarkOverflowOpen) hideBookmarkOverflow();
    if (except !== 'translate' && translateOpen) {
      translateOpen = false;
      translateBubble.hidden = true;
    }
  }

  function hideContextMenu() {
    contextMenuOpen = false;
    contextMenuMode = '';
    tabContextMenu.hidden = true;
    tabContextMenu.textContent = '';
    tabContextMenu.classList.remove('site-info-context');
  }

  // ---------------------------------------------------------------------
  // Main menu
  // ---------------------------------------------------------------------
  function submenuModels() {
    const incognito = Boolean(state && state.incognito);
    return {
      history: [
        { label: 'History', icon: 'i-history', shortcut: 'Ctrl+H', action: 'history' },
        { label: 'Recently closed', icon: 'i-window', action: 'reopen' },
        { label: 'Tabs from other devices', icon: 'i-globe', disabled: true },
        { sep: true },
        { label: 'Clear browsing data…', icon: 'i-trash', shortcut: 'Ctrl+Shift+Del', action: 'clear-data' },
      ],
      bookmarks: [
        { label: 'Bookmark this tab', icon: 'i-star', shortcut: 'Ctrl+D', action: 'bookmark-tab' },
        { label: 'Bookmark all tabs', icon: 'i-bookmark', shortcut: 'Ctrl+Shift+D', action: 'bookmark-all' },
        { sep: true },
        { label: 'Bookmark manager', icon: 'i-folder', shortcut: 'Ctrl+Shift+O', action: 'bookmarks' },
        { label: 'Reading list', icon: 'i-bookmark', action: 'reading-list' },
        { label: 'Add tab to reading list', icon: 'i-bookmark', action: 'reading-list-add-tab' },
      ],
      share: [
        { label: 'Save page as…', icon: 'i-download', shortcut: 'Ctrl+S', action: 'save-page' },
        { label: 'Create QR Code for this page', icon: 'i-share', action: 'qr-code' },
      ],
      'more-tools': [
        { label: 'Save page as…', icon: 'i-download', shortcut: 'Ctrl+S', action: 'save-page' },
        { label: 'Translate…', icon: 'i-translate', action: 'translate' },
        { label: 'AI Mode', icon: 'i-sparkle', action: 'ai-mode' },
        { label: 'Create shortcut…', icon: 'i-window', action: 'create-shortcut' },
        { label: 'Clear browsing data…', icon: 'i-trash', shortcut: 'Ctrl+Shift+Del', action: 'clear-data' },
        { sep: true },
        { label: 'Developer tools', icon: 'i-code', shortcut: 'Ctrl+Shift+I', action: 'devtools' },
        { label: 'Task Manager', icon: 'i-tune', action: 'task-manager' },
      ],
      edit: [
        { label: 'Undo', icon: 'i-reload', shortcut: 'Ctrl+Z', action: 'edit-undo' },
        { label: 'Redo', icon: 'i-reload', shortcut: 'Ctrl+Y', action: 'edit-redo' },
        { sep: true },
        { label: 'Cut', icon: 'i-cut', shortcut: 'Ctrl+X', action: 'edit-cut' },
        { label: 'Copy', icon: 'i-copy', shortcut: 'Ctrl+C', action: 'edit-copy' },
        { label: 'Paste', icon: 'i-paste', shortcut: 'Ctrl+V', action: 'edit-paste' },
        { label: 'Delete', icon: 'i-trash', action: 'edit-delete' },
        { sep: true },
        { label: 'Select all', icon: 'i-window', shortcut: 'Ctrl+A', action: 'edit-select-all' },
      ],
      help: [
        { label: 'Chrome help', icon: 'i-help', action: 'help' },
        { label: 'About Rattle Chrome', icon: 'i-info', action: 'about' },
      ],
    };
  }

  function rootMenuModel() {
    const incognito = Boolean(state && state.incognito);
    return [
      { kind: 'profile' },
      { sep: true },
      { label: 'New tab', icon: 'i-plus', shortcut: 'Ctrl+T', action: 'new-tab' },
      { label: 'New window', icon: 'i-window', shortcut: 'Ctrl+N', action: 'new-window' },
      { label: 'New Incognito window', icon: 'i-incognito', shortcut: 'Ctrl+Shift+N', action: 'new-incognito' },
      { sep: true },
      { label: 'History', icon: 'i-history', submenu: 'history' },
      { label: 'Downloads', icon: 'i-download', shortcut: 'Ctrl+J', action: 'downloads' },
      { label: 'Bookmarks and lists', icon: 'i-bookmark', submenu: 'bookmarks' },
      { label: 'Extensions', icon: 'i-puzzle', submenu: 'extensions' },
      { label: 'Password Manager', icon: 'i-key', action: 'passwords' },
      { sep: true },
      { kind: 'zoom' },
      { label: 'Print…', icon: 'i-print', shortcut: 'Ctrl+P', action: 'print' },
      { label: 'Cast, save, and share', icon: 'i-share', submenu: 'share' },
      { label: 'More tools', icon: 'i-tools', submenu: 'more-tools' },
      { label: 'Edit', icon: 'i-copy', submenu: 'edit' },
      { sep: true },
      { label: 'Help', icon: 'i-help', submenu: 'help' },
      { label: 'Settings', icon: 'i-settings', action: 'settings' },
      { label: incognito ? 'Exit Incognito' : 'Exit', icon: 'i-exit', action: incognito ? 'close-window' : 'exit' },
    ];
  }

  function buildMenuItem(item) {
    const node = el('div', 'menu-item');
    node.setAttribute('role', 'menuitem');
    if (item.disabled) node.classList.add('disabled');
    node.appendChild(svgIcon(item.icon || 'i-info', 'icon'));
    node.appendChild(el('span', 'menu-label', item.label));
    if (item.shortcut) node.appendChild(el('span', 'menu-shortcut', item.shortcut));
    if (item.submenu) node.appendChild(svgIcon('i-chevron-right', 'menu-sub-arrow'));
    node.addEventListener('click', () => {
      if (item.disabled) return;
      if (item.submenu) {
        menuStack.push({ key: item.submenu, label: item.label });
        renderMenu();
        return;
      }
      handleMenuAction(item.action);
    });
    return node;
  }

  function renderExtensionsMenu() {
    if (!extensionsMenuOpen) {
      extensionsMenu.hidden = true;
      extensionsMenuSignature = null;
      return;
    }
    const exts = (state && Array.isArray(state.extensions) ? state.extensions : []).filter(Boolean);
    const signature = `${window.innerWidth}|${exts.map((ext) => `${ext.id}~${ext.enabled ? 1 : 0}~${ext.name || ''}~${ext.actionTitle || ''}~${ext.optionsPage || ''}~${ext.hasAction ? 1 : 0}~${ext.actionIcon || ''}`).join('|')}`;
    extensionsMenu.hidden = false;
    if (signature === extensionsMenuSignature) return;
    extensionsMenuSignature = signature;
    extensionsMenu.textContent = '';
    // Anchor the bubble under the puzzle button, like Chrome's extensions menu.
    try {
      const rect = extensionsBtn.getBoundingClientRect();
      extensionsMenu.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
    } catch { /* ignore */ }
    if (exts.length === 0) {
      const empty = el('div', 'extensions-menu-empty');
      empty.appendChild(svgIcon('i-puzzle', 'icon icon-18'));
      empty.appendChild(el('span', '', 'No extensions installed'));
      extensionsMenu.appendChild(empty);
    } else {
      for (const ext of exts) {
        const row = el('div', 'extensions-menu-row');
        if (!ext.enabled) row.classList.add('disabled');
        row.setAttribute('role', 'menuitem');
        row.title = ext.enabled ? (ext.actionTitle || ext.name || 'Extension') : `Enable ${ext.name || 'extension'}`;
        const icon = el('span', 'extensions-menu-icon');
        if (ext.actionIcon) {
          const img = document.createElement('img');
          img.src = ext.actionIcon;
          img.alt = '';
          img.width = 20;
          img.height = 20;
          icon.appendChild(img);
        } else {
          icon.appendChild(svgIcon('i-puzzle', 'icon icon-18'));
        }
        row.appendChild(icon);
        const nameWrap = el('span', 'extensions-menu-name-wrap');
        nameWrap.appendChild(el('span', 'extensions-menu-name', ext.name || ext.actionTitle || 'Extension'));
        row.appendChild(nameWrap);
        if (ext.enabled && ext.optionsPage) {
          const options = document.createElement('button');
          options.type = 'button';
          options.className = 'extensions-menu-option-btn';
          options.title = `${ext.name || 'Extension'} options`;
          options.setAttribute('aria-label', `${ext.name || 'Extension'} options`);
          options.appendChild(svgIcon('i-settings', 'icon icon-16'));
          options.addEventListener('click', (event) => {
            event.stopPropagation();
            closePopups();
            api.command({ type: 'internal:action', action: 'extensions.options', payload: { id: ext.id } });
          });
          row.appendChild(options);
        }
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'extensions-menu-toggle';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', ext.enabled ? 'true' : 'false');
        toggle.setAttribute('aria-label', `${ext.enabled ? 'Disable' : 'Enable'} ${ext.name || 'extension'}`);
        toggle.title = ext.enabled ? 'Turn off' : 'Turn on';
        toggle.addEventListener('click', (event) => {
          event.stopPropagation();
          toggle.disabled = true;
          api.command({ type: 'internal:action', action: 'extensions.toggle', payload: { id: ext.id } });
        });
        row.appendChild(toggle);
        row.addEventListener('click', () => {
          if (!ext.enabled) return;
          closePopups();
          if (ext.hasAction) {
            api.command({ type: 'internal:action', action: 'extensions.action', payload: { id: ext.id } });
          } else if (ext.optionsPage) {
            api.command({ type: 'internal:action', action: 'extensions.options', payload: { id: ext.id } });
          } else {
            api.command({ type: 'nav:go', input: 'chrome://extensions/' });
          }
        });
        extensionsMenu.appendChild(row);
      }
    }
    extensionsMenu.appendChild(el('div', 'menu-separator'));
    extensionsMenu.appendChild(buildMenuItem({ label: 'Manage Extensions', icon: 'i-puzzle', action: 'extensions' }));
    extensionsMenu.appendChild(buildMenuItem({ label: 'Visit Chrome Web Store', icon: 'i-globe', action: 'webstore' }));
  }

  function renderMenu() {
    if (!menuOpen) {
      menu.hidden = true;
      menuSignature = null;
      return;
    }
    const menuAccount = state.incognito ? null : state.account;
    const signature = `${menuStack.map((entry) => entry.key).join('/')}|${state.incognito ? 1 : 0}|${menuAccount ? `${menuAccount.name || ''}~${menuAccount.email || ''}` : ''}|${state.activeZoom || 1}|${state.window && state.window.fullScreen ? 1 : 0}`;
    menu.hidden = false;
    if (signature === menuSignature) return;
    menuSignature = signature;
    menu.textContent = '';

    if (menuStack.length > 0) {
      const top = menuStack[menuStack.length - 1];
      const back = el('div', 'menu-item');
      back.appendChild(svgIcon('i-chevron-left', 'icon'));
      back.appendChild(el('span', 'menu-label', top.label));
      back.addEventListener('click', () => {
        menuStack.pop();
        renderMenu();
      });
      menu.appendChild(back);
      menu.appendChild(el('div', 'menu-separator'));
      const models = submenuModels();
      const extensionMenu = [
        { label: 'Manage Extensions', icon: 'i-puzzle', action: 'extensions' },
        { label: 'Visit Chrome Web Store', icon: 'i-globe', action: 'webstore' },
      ];
      const items = top.key === 'extensions' ? extensionMenu : (models[top.key] || []);
      for (const item of items) {
        if (item.sep) menu.appendChild(el('div', 'menu-separator'));
        else menu.appendChild(buildMenuItem(item));
      }
      return;
    }

    for (const item of rootMenuModel()) {
      if (item.sep) {
        menu.appendChild(el('div', 'menu-separator'));
        continue;
      }
      if (item.kind === 'profile') {
        const profile = el('div', 'menu-profile');
        const avatar = el('span', 'menu-profile-avatar');
        const account = state.incognito ? null : state.account;
        avatar.appendChild(svgIcon(state.incognito ? 'i-incognito' : 'i-profile', 'icon icon-20'));
        profile.appendChild(avatar);
        const textWrap = el('span', 'menu-profile-text');
        const profileTitle = state.incognito ? 'You’re browsing privately' : (account ? (account.name || 'Your Google account') : 'Your Chrome');
        const profileSub = state.incognito ? 'Incognito window' : (account ? account.email : 'Sign in to Chrome');
        textWrap.appendChild(el('span', 'menu-profile-title', profileTitle));
        textWrap.appendChild(el('span', 'menu-profile-sub', profileSub));
        profile.appendChild(textWrap);
        profile.appendChild(svgIcon('i-chevron-right', 'menu-sub-arrow'));
        profile.addEventListener('click', () => handleMenuAction('settings'));
        menu.appendChild(profile);
        continue;
      }
      if (item.kind === 'zoom') {
        const row = el('div', 'menu-zoom');
        const minus = el('button', 'zoom-btn', '−');
        minus.type = 'button';
        minus.title = 'Zoom out';
        minus.addEventListener('click', (event) => {
          event.stopPropagation();
          api.command({ type: 'zoom:out' });
        });
        const value = el('span', 'zoom-value', `${Math.round((state.activeZoom || 1) * 100)}%`);
        const plus = el('button', 'zoom-btn', '+');
        plus.type = 'button';
        plus.title = 'Zoom in';
        plus.addEventListener('click', (event) => {
          event.stopPropagation();
          api.command({ type: 'zoom:in' });
        });
        const full = el('button', 'zoom-full');
        full.type = 'button';
        full.title = state.window && state.window.fullScreen ? 'Exit full screen' : 'Full screen';
        full.appendChild(svgIcon('i-fullscreen', 'icon icon-18'));
        full.addEventListener('click', (event) => {
          event.stopPropagation();
          api.command({ type: 'window:fullscreen' });
        });
        const reset = el('button', 'zoom-btn', '0');
        reset.hidden = true;
        row.append(minus, value, plus, full, reset);
        menu.appendChild(row);
        continue;
      }
      menu.appendChild(buildMenuItem(item));
    }
  }

  function handleMenuAction(action) {
    switch (action) {
      case 'new-tab': closePopups(); api.command({ type: 'tab:new' }); return;
      case 'new-window': closePopups(); api.command({ type: 'window:new' }); return;
      case 'new-incognito': closePopups(); api.command({ type: 'window:incognito' }); return;
      case 'history': closePopups(); api.command({ type: 'nav:go', input: 'chrome://history/' }); return;
      case 'downloads': closePopups(); api.command({ type: 'nav:go', input: 'chrome://downloads/' }); return;
      case 'bookmarks': closePopups(); api.command({ type: 'nav:go', input: 'chrome://bookmarks/' }); return;
      case 'reading-list': closePopups(); api.command({ type: 'nav:go', input: 'chrome://reading-list/' }); return;
      case 'extensions': closePopups(); api.command({ type: 'nav:go', input: 'chrome://extensions/' }); return;
      case 'passwords': closePopups(); api.command({ type: 'nav:go', input: 'chrome://password-manager/' }); return;
      case 'translate':
        closePopups();
        if (activeTab() && activeTab().canTranslate) toggleTranslateBubble();
        return;
      case 'ai-mode': closePopups(); api.command({ type: 'ai:open' }); return;
      case 'settings': closePopups(); api.command({ type: 'nav:go', input: 'chrome://settings/' }); return;
      case 'about': closePopups(); api.command({ type: 'nav:go', input: 'chrome://version/' }); return;
      case 'help': closePopups(); api.command({ type: 'nav:go', input: 'https://support.google.com/chrome' }); return;
      case 'webstore': closePopups(); api.command({ type: 'nav:go', input: 'https://chromewebstore.google.com/' }); return;
      case 'print': closePopups(); api.command({ type: 'window:print' }); return;
      case 'save-page': closePopups(); api.command({ type: 'window:save-page' }); return;
      case 'create-shortcut': api.command({ type: 'page:create-shortcut' }); return;
      case 'qr-code': api.command({ type: 'page:qr-code' }); return;
      case 'clear-data': closePopups(); api.command({ type: 'page:clear-data' }); return;
      case 'devtools': closePopups(); api.command({ type: 'window:devtools' }); return;
      case 'bookmark-tab': closePopups(); api.command({ type: 'bookmark:toggle' }); return;
      case 'bookmark-all': closePopups(); api.command({ type: 'bookmark:all' }); return;
      case 'reading-list-add-tab': closePopups(); api.command({ type: 'reading-list:add' }); return;
      case 'reopen': closePopups(); api.command({ type: 'tab:reopen' }); return;
      case 'edit-cut': closePopups(); api.command({ type: 'edit:cut' }); return;
      case 'edit-copy': closePopups(); api.command({ type: 'edit:copy' }); return;
      case 'edit-paste': closePopups(); api.command({ type: 'edit:paste' }); return;
      case 'edit-select-all': closePopups(); api.command({ type: 'edit:select-all' }); return;
      case 'edit-undo': closePopups(); api.command({ type: 'edit:undo' }); return;
      case 'edit-redo': closePopups(); api.command({ type: 'edit:redo' }); return;
      case 'edit-delete': closePopups(); api.command({ type: 'edit:delete' }); return;
      case 'task-manager': closePopups(); api.command({ type: 'nav:go', input: 'chrome://task-manager/' }); return;
      case 'exit': closePopups(); api.command({ type: 'window:exit' }); return;
      case 'close-window': closePopups(); api.command({ type: 'window:close' }); return;
      default: closePopups();
    }
  }

  menuBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (menuOpen) {
      closePopups();
      return;
    }
    closePopups('menu');
    menuOpen = true;
    menuStack = [];
    renderMenu();
  });

  // ---------------------------------------------------------------------
  // Downloads bubble
  // ---------------------------------------------------------------------
  function renderDownloadsBubble() {
    if (!downloadsOpen) {
      downloadsBubble.hidden = true;
      downloadsBubbleSignature = null;
      return;
    }
    downloadsBubble.hidden = false;
    const downloads = state.downloads || [];
    const signature = downloads.slice(0, 5).map((item) => `${item.id}~${item.filename || ''}~${item.url || ''}~${item.path || ''}~${item.state || ''}~${item.receivedBytes || 0}~${item.totalBytes || 0}~${item.paused ? 1 : 0}~${item.startTime || 0}~${item.endTime || 0}`).join('|');
    if (signature === downloadsBubbleSignature) return;
    downloadsBubbleSignature = signature;
    downloadsBubble.textContent = '';

    const head = el('div', 'downloads-head');
    head.appendChild(el('span', '', 'Recent download history'));
    const clear = el('button', 'downloads-close', '');
    clear.type = 'button';
    clear.title = 'Close';
    clear.setAttribute('aria-label', 'Close downloads bubble');
    clear.appendChild(svgIcon('i-close', 'icon icon-18'));
    clear.addEventListener('click', () => closePopups());
    head.appendChild(clear);
    downloadsBubble.appendChild(head);

    if (downloads.length === 0) {
      downloadsBubble.appendChild(el('div', 'downloads-empty', 'Files you download will appear here.'));
      return;
    }

    for (const item of downloads.slice(0, 5)) {
      const row = el('div', 'download-row');
      const icon = el('span', 'download-icon');
      icon.appendChild(svgIcon('i-file', 'icon icon-18'));
      row.appendChild(icon);

      const meta = el('div', 'download-meta');
      const name = el('div', 'download-name', item.filename);
      name.title = item.path || item.filename;
      if (item.state === 'completed' && item.path) {
        name.style.cursor = 'pointer';
        name.addEventListener('click', () => api.command({ type: 'downloads:open', id: item.id }));
      }
      meta.appendChild(name);
      const received = formatBytes(item.receivedBytes || 0);
      meta.appendChild(el('div', 'download-status', `${received} • ${downloadStatusText(item)}`));
      if (item.state === 'progressing') {
        const progress = el('div', 'download-progress');
        const bar = el('i');
        const pct = item.totalBytes > 0 ? Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)) : 12;
        bar.style.width = `${pct}%`;
        progress.appendChild(bar);
        meta.appendChild(progress);
      }
      row.appendChild(meta);

      downloadsBubble.appendChild(row);
    }

    const more = el('button', 'downloads-more');
    more.type = 'button';
    more.appendChild(el('span', '', 'Full download history'));
    more.appendChild(svgIcon('i-open-in-new', 'icon icon-18'));
    more.addEventListener('click', () => {
      closePopups();
      api.command({ type: 'nav:go', input: 'chrome://downloads/' });
    });
    downloadsBubble.appendChild(more);
  }

  downloadsBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (downloadsOpen) {
      closePopups();
      return;
    }
    closePopups('downloads');
    downloadsOpen = true;
    renderDownloadsBubble();
  });

  // ---------------------------------------------------------------------
  // Tab search panel
  // ---------------------------------------------------------------------
  function renderTabSearchList() {
    if (!tabSearchOpen || !state) {
      tabSearchPanel.hidden = true;
      tabSearchListSignature = null;
      return;
    }
    tabSearchPanel.hidden = false;
    const query = tabSearchInput.value.trim().toLowerCase();
    const tabs = state.tabs.filter((tab) => {
      if (!query) return true;
      return `${tab.title} ${tab.url}`.toLowerCase().includes(query);
    });
    if (tabSearchSelected >= tabs.length) tabSearchSelected = Math.max(0, tabs.length - 1);
    const tabsSignature = tabs.map((tab) => `${tab.id}~${tab.title || ''}~${tab.url || ''}~${tab.favicon || ''}~${tab.lastActiveAt || 0}~${tab.isInternal ? 1 : 0}~${tab.id === state.activeTabId ? 1 : 0}`).join('|');
    const signature = `${query}|${tabsSignature}`;
    if (signature === tabSearchListSignature) {
      updateTabSearchSelection();
      return;
    }
    tabSearchListSignature = signature;

    tabSearchList.textContent = '';
    tabSearchList.appendChild(el('div', 'tab-search-section', 'Open Tabs'));
    if (tabs.length === 0) {
      tabSearchList.appendChild(el('div', 'tab-search-empty', 'No tabs found'));
      return;
    }
    tabs.forEach((tab, index) => {
      const row = el('button', 'tab-search-row');
      row.type = 'button';
      if (index === tabSearchSelected) row.classList.add('selected');
      const iconWrap = el('span', 'tab-search-favicon');
      const tabSearchFallback = () => {
        if (tab.isInternal) iconWrap.replaceChildren(svgIcon(internalIconFor(tab) || 'i-info', 'icon icon-16'));
        else iconWrap.replaceChildren(fallbackFaviconLetter(tab.title, tab.actualUrl || tab.url));
      };
      if (tab.favicon) {
        const img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.src = tab.favicon;
        img.addEventListener('error', tabSearchFallback, { once: true });
        iconWrap.appendChild(img);
      } else if (tab.isInternal) {
        iconWrap.appendChild(svgIcon(internalIconFor(tab) || 'i-info', 'icon icon-16'));
      } else {
        iconWrap.appendChild(fallbackFaviconLetter(tab.title, tab.actualUrl || tab.url));
      }
      const text = el('span', 'tab-search-text');
      text.appendChild(el('span', 'tab-search-title', tab.title || tab.url));
      const url = tab.actualUrl || tab.url || '';
      const subtitle = [hostOf(url), tab.lastActiveAt ? tabAgo(tab.lastActiveAt) : ''].filter(Boolean).join(' • ');
      text.appendChild(el('span', 'tab-search-sub', subtitle));
      const close = el('span', 'tab-search-close');
      close.setAttribute('role', 'button');
      close.title = 'Close';
      close.appendChild(svgIcon('i-close', 'icon icon-16'));
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        api.command({ type: 'tab:close', id: tab.id });
      });
      row.appendChild(iconWrap);
      row.appendChild(text);
      row.appendChild(close);
      row.addEventListener('mouseenter', () => {
        tabSearchSelected = index;
        updateTabSearchSelection();
      });
      row.addEventListener('click', () => {
        closePopups();
        api.command({ type: 'tab:activate', id: tab.id });
      });
      tabSearchList.appendChild(row);
    });
  }

  function updateTabSearchSelection() {
    const rows = tabSearchList.querySelectorAll('.tab-search-row');
    rows.forEach((row, index) => row.classList.toggle('selected', index === tabSearchSelected));
    const selected = rows[tabSearchSelected];
    if (selected) selected.scrollIntoView({ block: 'nearest' });
  }

  function visibleTabSearchTabs() {
    const query = tabSearchInput.value.trim().toLowerCase();
    return state.tabs.filter((tab) => !query || `${tab.title} ${tab.url}`.toLowerCase().includes(query));
  }

  function openTabSearch() {
    closePopups('tab-search');
    tabSearchOpen = true;
    tabSearchInput.value = '';
    tabSearchSelected = 0;
    renderTabSearchList();
    tabSearchInput.focus();
  }

  tabSearchBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (tabSearchOpen) {
      closePopups();
      return;
    }
    openTabSearch();
  });

  tabSearchInput.addEventListener('input', () => {
    tabSearchSelected = 0;
    renderTabSearchList();
  });

  tabSearchInput.addEventListener('keydown', (event) => {
    const tabs = visibleTabSearchTabs();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!tabs.length) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      tabSearchSelected = (tabSearchSelected + delta + tabs.length) % tabs.length;
      updateTabSearchSelection();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = tabs[tabSearchSelected];
      if (target) {
        closePopups();
        api.command({ type: 'tab:activate', id: target.id });
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePopups();
    }
  });

  // ---------------------------------------------------------------------
  // Context menus (tabs, bookmarks, site information)
  // ---------------------------------------------------------------------
  function showContextMenuAt(x, y, specs, mode = '') {
    closePopups('context');
    hideContextMenu();
    contextMenuMode = mode;

    for (const spec of specs) {
      if (spec.sep) {
        tabContextMenu.appendChild(el('div', 'context-separator'));
        continue;
      }
      if (spec.header) {
        tabContextMenu.appendChild(el('div', 'context-header', spec.header));
        continue;
      }
      if (spec.text) {
        tabContextMenu.appendChild(el('div', 'context-text', spec.text));
        continue;
      }
      const item = el('div', 'context-item');
      if (spec.disabled) item.classList.add('disabled');
      if (spec.checked) item.appendChild(el('span', 'context-check', '✓'));
      if (spec.icon) item.appendChild(svgIcon(spec.icon, 'icon icon-16'));
      item.appendChild(el('span', '', spec.label));
      item.addEventListener('click', () => {
        if (spec.disabled) return;
        hideContextMenu();
        spec.action();
      });
      tabContextMenu.appendChild(item);
    }

    tabContextMenu.hidden = false;
    contextMenuOpen = true;
    const rect = tabContextMenu.getBoundingClientRect();
    const left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 6));
    const top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 6));
    tabContextMenu.style.left = `${left}px`;
    tabContextMenu.style.top = `${top}px`;
  }

  function openTabContextMenu(tabId, x, y) {
    if (!state) return;
    const index = state.tabs.findIndex((tab) => tab.id === tabId);
    const tab = state.tabs[index];
    if (!tab) return;
    const command = (message) => () => api.command(message);
    const specs = [
      { label: 'New tab to the right', icon: 'i-plus', action: command({ type: 'tab:new', index: index + 1 }) },
      { sep: true },
      { label: 'Reload', icon: 'i-reload', action: command({ type: 'nav:reload', id: tabId }) },
      { label: 'Duplicate', icon: 'i-copy', action: command({ type: 'tab:duplicate', id: tabId }) },
      { label: tab.isPinned ? 'Unpin' : 'Pin', icon: 'i-bookmark', action: command({ type: 'tab:pin', id: tabId, pinned: !tab.isPinned }) },
      { label: tab.muted ? 'Unmute site' : 'Mute site', icon: 'i-volume', action: command({ type: 'tab:mute', id: tabId }) },
      { label: 'Move tab to new window', icon: 'i-window', action: command({ type: 'tab:detach', id: tabId, allowPinned: true }) },
      { label: 'Add tab to new group', icon: 'i-plus', action: command({ type: 'tab:group-new', id: tabId }), disabled: tab.isPinned || Boolean(tab.group) },
      ...(state.groups || []).filter((group) => !tab.group || group.id !== tab.group.id).map((group) => ({
        label: `Add tab to ${group.title || 'group'}`,
        icon: 'i-plus',
        action: command({ type: 'tab:group-add', id: tabId, groupId: group.id }),
        disabled: tab.isPinned,
      })),
      { label: 'Remove from group', icon: 'i-close', action: command({ type: 'tab:group-remove', id: tabId }), disabled: !tab.group },
      ...(tab.group ? [{ label: 'Edit group', icon: 'i-tune', action: () => openGroupEditPrompt(tab.group) }] : []),
      ...(tab.group ? [{ label: tab.group.collapsed ? 'Expand group' : 'Collapse group', icon: 'i-chevron-down', action: command({ type: 'tab:group-update', groupId: tab.group.id, collapsed: !tab.group.collapsed }) }] : []),
      { label: 'Send to your devices', icon: 'i-share', disabled: true },
      { sep: true },
      { label: 'Close', icon: 'i-close', action: command({ type: 'tab:close', id: tabId }) },
      { label: 'Close other tabs', action: command({ type: 'tab:close-others', id: tabId }), disabled: !state.tabs.some((item) => item.id !== tabId && !item.isPinned) },
      { label: 'Close tabs to right', action: command({ type: 'tab:close-right', id: tabId }), disabled: !state.tabs.slice(index + 1).some((item) => !item.isPinned) },
      { sep: true },
      { label: 'Reopen closed tab', action: command({ type: 'tab:reopen' }) },
    ];
    showContextMenuAt(x, y, specs, 'tab');
  }

  function openBookmarkContextMenu(bookmark, x, y) {
    showContextMenuAt(x, y, [
      { label: 'Open in new tab', icon: 'i-window', action: () => api.command({ type: 'tab:new', url: bookmark.url, background: true }) },
      { label: 'Open in new window', icon: 'i-window', action: () => api.command({ type: 'window:new-url', url: bookmark.url }) },
      { sep: true },
      { label: 'Remove', icon: 'i-trash', action: () => api.command({ type: 'bookmark:remove', id: bookmark.id }) },
    ], 'bookmark');
  }

  function siteInfoOrigin(tab) {
    const url = tab.actualUrl || tab.url || '';
    try {
      const parsed = new URL(url);
      return parsed.host;
    } catch {
      return url || 'This site';
    }
  }

  function openSiteSettings(section = 'privacy') {
    closePopups();
    api.command({ type: 'nav:go', input: `chrome://settings/#${section}` });
  }

  function siteInfoRow(label, icon, trailing, action) {
    const row = el('button', 'site-info-row');
    row.type = 'button';
    row.appendChild(svgIcon(icon, 'icon icon-18'));
    row.appendChild(el('span', 'site-info-row-label', label));
    row.appendChild(svgIcon(trailing, 'icon icon-16 site-info-row-trailing'));
    row.addEventListener('click', () => {
      siteInfoOpen = false;
      siteInfoPanel.hidden = true;
      action();
    });
    return row;
  }

  function positionSiteInfoPanel() {
    const rect = siteControlsBtn.getBoundingClientRect();
    if (!siteInfoPanel.style.left) siteInfoPanel.style.left = `${Math.max(4, rect.left - 4)}px`;
    if (!siteInfoPanel.style.top) siteInfoPanel.style.top = `${Math.max(4, rect.bottom + 2)}px`;
    const panelRect = siteInfoPanel.getBoundingClientRect();
    const left = Math.max(4, Math.min(Number.parseFloat(siteInfoPanel.style.left) || rect.left, window.innerWidth - panelRect.width - 6));
    const top = Math.max(4, Math.min(Number.parseFloat(siteInfoPanel.style.top) || rect.bottom + 2, window.innerHeight - panelRect.height - 6));
    siteInfoPanel.style.left = `${left}px`;
    siteInfoPanel.style.top = `${top}px`;
  }

  function siteInfoHead(tab, title, onBack) {
    const head = el('div', 'site-info-head');
    if (onBack) {
      const back = el('button', 'site-info-back');
      back.type = 'button';
      back.title = 'Back';
      back.setAttribute('aria-label', 'Back to site information');
      back.appendChild(svgIcon('i-chevron-left', 'icon icon-18'));
      back.addEventListener('click', onBack);
      head.appendChild(back);
    }
    head.appendChild(el('span', 'site-info-origin', title || siteInfoOrigin(tab)));
    const close = el('button', 'site-info-close');
    close.type = 'button';
    close.title = 'Close';
    close.setAttribute('aria-label', 'Close site information');
    close.appendChild(svgIcon('i-close', 'icon icon-18'));
    close.addEventListener('click', () => {
      siteInfoOpen = false;
      siteInfoPanel.hidden = true;
    });
    head.appendChild(close);
    return head;
  }

  function siteInfoField(label, value, badge) {
    const field = el('div', 'site-info-field');
    field.appendChild(el('span', 'site-info-field-label', label));
    field.appendChild(el('span', 'site-info-field-value', String(value == null ? '' : value)));
    if (badge) field.appendChild(el('span', 'site-info-badge', badge));
    return field;
  }

  function siteInfoNavRow(label, icon, trailing, action) {
    const row = el('button', 'site-info-row');
    row.type = 'button';
    row.appendChild(svgIcon(icon, 'icon icon-18'));
    row.appendChild(el('span', 'site-info-row-label', label));
    row.appendChild(svgIcon(trailing, 'icon icon-16 site-info-row-trailing'));
    row.addEventListener('click', action);
    return row;
  }

  function siteInfoStillCurrent(tab) {
    const active = activeTab();
    return siteInfoOpen && active && active.id === tab.id;
  }

  async function showCertificateView(tab, url) {
    siteInfoPanel.textContent = '';
    siteInfoPanel.appendChild(siteInfoHead(tab, 'Certificate', () => showSiteInfo()));
    siteInfoPanel.appendChild(el('div', 'site-info-note', 'Loading certificate…'));
    positionSiteInfoPanel();
    const cert = (await api.siteCertificate(url).catch(() => null)) || {};
    if (!siteInfoStillCurrent(tab)) return;
    siteInfoPanel.textContent = '';
    siteInfoPanel.appendChild(siteInfoHead(tab, 'Certificate', () => showSiteInfo()));
    if (cert.error) {
      siteInfoPanel.appendChild(el('div', 'site-info-note', `Certificate unavailable: ${cert.error}`));
      positionSiteInfoPanel();
      return;
    }
    const now = Date.now();
    const from = Date.parse(cert.validFrom);
    const to = Date.parse(cert.validTo);
    let badge = '';
    if (Number.isFinite(to) && now > to) badge = 'Expired';
    else if (Number.isFinite(from) && now < from) badge = 'Not yet valid';
    siteInfoPanel.appendChild(siteInfoField('Issued to', [cert.subjectCN, cert.subjectO].filter(Boolean).join(' ') || '(unknown)'));
    siteInfoPanel.appendChild(siteInfoField('Issued by', [cert.issuerCN, cert.issuerO].filter(Boolean).join(' ') || '(unknown)'));
    siteInfoPanel.appendChild(siteInfoField('Valid from', cert.validFrom));
    siteInfoPanel.appendChild(siteInfoField('Valid until', cert.validTo, badge));
    if (cert.subjectAltName) siteInfoPanel.appendChild(siteInfoField('Subject alternative names', cert.subjectAltName.replace(/DNS:/g, '').trim()));
    if (cert.fingerprint256) siteInfoPanel.appendChild(siteInfoField('SHA-256 fingerprint', cert.fingerprint256));
    if (cert.protocol) siteInfoPanel.appendChild(siteInfoField('TLS protocol', cert.protocol));
    const trust = cert.authorized
      ? 'This certificate is trusted by the system store.'
      : `The certificate chain could not be fully verified${cert.authorizationError ? ` (${cert.authorizationError})` : ''}.`;
    siteInfoPanel.appendChild(el('div', 'site-info-note', trust));
    if (cert.source === 'browser-connection') {
      siteInfoPanel.appendChild(el('div', 'site-info-note', 'Shown from the certificate this browser connection presented for this site.'));
    } else if (cert.source === 'fresh-connection') {
      siteInfoPanel.appendChild(el('div', 'site-info-note', 'Shown from a fresh TLS connection to this site (no browser connection certificate recorded yet).'));
    }
    positionSiteInfoPanel();
  }

  async function showCookiesView(tab) {
    siteInfoPanel.textContent = '';
    siteInfoPanel.appendChild(siteInfoHead(tab, 'Cookies and site data', () => showSiteInfo()));
    siteInfoPanel.appendChild(el('div', 'site-info-note', 'Loading cookies…'));
    positionSiteInfoPanel();
    const render = async () => {
      const cookies = await api.siteCookies(tab.id).catch(() => []);
      if (!siteInfoStillCurrent(tab)) return;
      siteInfoPanel.textContent = '';
      siteInfoPanel.appendChild(siteInfoHead(tab, 'Cookies and site data', () => showSiteInfo()));
      if (!cookies.length) {
        siteInfoPanel.appendChild(el('div', 'site-info-note', 'No cookies for this site.'));
      } else {
        for (const cookie of cookies) {
          const row = el('div', 'site-info-cookie-row');
          const main = el('div', 'site-info-cookie-main');
          main.appendChild(el('div', 'site-info-cookie-name', cookie.name));
          main.appendChild(el('div', 'site-info-cookie-meta', `${cookie.domain}${cookie.path || ''}${cookie.httpOnly ? ' · HttpOnly' : ''}${cookie.secure ? ' · Secure' : ''}`));
          row.appendChild(main);
          const remove = el('button', 'site-info-cookie-remove');
          remove.type = 'button';
          remove.title = `Remove ${cookie.name}`;
          remove.setAttribute('aria-label', `Remove cookie ${cookie.name}`);
          remove.appendChild(svgIcon('i-close', 'icon icon-16'));
          remove.addEventListener('click', async () => {
            await api.siteCookieRemove({ tabId: tab.id, name: cookie.name, domain: cookie.domain, path: cookie.path, secure: cookie.secure }).catch(() => {});
            render();
          });
          row.appendChild(remove);
          siteInfoPanel.appendChild(row);
        }
        const clearAll = el('button', 'site-info-row');
        clearAll.type = 'button';
        clearAll.appendChild(svgIcon('i-cookie', 'icon icon-18'));
        clearAll.appendChild(el('span', 'site-info-row-label', `Delete all ${cookies.length} cookie${cookies.length === 1 ? '' : 's'} for this site`));
        clearAll.addEventListener('click', async () => {
          for (const cookie of cookies) {
            await api.siteCookieRemove({ tabId: tab.id, name: cookie.name, domain: cookie.domain, path: cookie.path, secure: cookie.secure }).catch(() => {});
          }
          render();
        });
        siteInfoPanel.appendChild(clearAll);
      }
      positionSiteInfoPanel();
    };
    render();
  }

  async function showPermissionsView(tab) {
    siteInfoPanel.textContent = '';
    siteInfoPanel.appendChild(siteInfoHead(tab, 'Site settings', () => showSiteInfo()));
    siteInfoPanel.appendChild(el('div', 'site-info-note', 'Loading site settings…'));
    positionSiteInfoPanel();
    const rows = await api.sitePermissions(tab.id).catch(() => []);
    if (!siteInfoStillCurrent(tab)) return;
    siteInfoPanel.textContent = '';
    siteInfoPanel.appendChild(siteInfoHead(tab, 'Site settings', () => showSiteInfo()));
    for (const row of rows) {
      const line = el('div', 'site-info-perm-row');
      line.appendChild(el('span', 'site-info-perm-label', row.label));
      const select = document.createElement('select');
      select.className = 'site-info-perm-select';
      for (const [value, label] of [['ask', 'Ask'], ['allow', 'Allow'], ['block', 'Block']]) {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = label;
        if (value === row.value) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', () => {
        api.sitePermissionSet({ tabId: tab.id, permission: row.permission, value: select.value }).catch(() => {});
      });
      line.appendChild(select);
      siteInfoPanel.appendChild(line);
    }
    if (!rows.length) siteInfoPanel.appendChild(el('div', 'site-info-note', 'Site settings are not available for this page.'));
    positionSiteInfoPanel();
  }

  function showSiteInfo() {
    const tab = activeTab();
    if (!tab) return;
    const url = tab.actualUrl || tab.url || '';
    const secure = /^https:/i.test(url);
    const insecure = /^http:/i.test(url);
    const webPage = secure || insecure;
    siteInfoPanel.textContent = '';
    siteInfoPanel.appendChild(siteInfoHead(tab));

    if (webPage) {
      if (insecure) {
        const warning = el('div', 'site-info-warning');
        warning.appendChild(svgIcon('i-warning-filled', 'icon icon-18 site-info-warning-icon'));
        const copy = el('div', 'site-info-warning-copy');
        copy.appendChild(el('div', 'site-info-warning-title', 'Your connection to this site is not secure'));
        copy.appendChild(el('div', 'site-info-warning-body', 'You should not enter any sensitive information on this site (for example, passwords or credit cards), because it could be stolen by attackers.'));
        const learn = el('a', 'site-info-learn-more', 'Learn more');
        learn.href = 'https://support.google.com/chrome/answer/95617';
        learn.target = '_blank';
        learn.rel = 'noreferrer';
        learn.addEventListener('click', (event) => event.stopPropagation());
        copy.appendChild(learn);
        warning.appendChild(copy);
        siteInfoPanel.appendChild(warning);
      } else {
        siteInfoPanel.appendChild(siteInfoNavRow('Connection is secure', 'i-lock', 'i-chevron-right', () => showCertificateView(tab, url)));
      }
      siteInfoPanel.appendChild(siteInfoNavRow('Cookies and site data', 'i-cookie', 'i-chevron-right', () => showCookiesView(tab)));
      siteInfoPanel.appendChild(siteInfoNavRow('Site settings', 'i-settings', 'i-chevron-right', () => showPermissionsView(tab)));
    } else if (/^chrome:\/\//i.test(url) || /^rattle:\/\//i.test(url)) {
      siteInfoPanel.appendChild(el('div', 'site-info-note', 'This page is built into Rattle Chrome and does not load from the web.'));
    } else {
      siteInfoPanel.appendChild(el('div', 'site-info-note', 'This file is stored on your computer.'));
    }

    siteInfoPanel.classList.toggle('site-info-insecure', insecure);
    siteInfoPanel.style.left = '';
    siteInfoPanel.style.top = '';
    siteInfoPanel.hidden = false;
    siteInfoOpen = true;
    positionSiteInfoPanel();
  }

  // ---------------------------------------------------------------------
  // Outside-click, resize, global keys
  // ---------------------------------------------------------------------
  document.addEventListener('mousedown', (event) => {
    const target = event.target;
    if (menuOpen && !menu.contains(target) && !menuBtn.contains(target)) {
      menuOpen = false;
      menuStack = [];
      menu.hidden = true;
    }
    if (extensionsMenuOpen && !extensionsMenu.contains(target) && !extensionsBtn.contains(target)) {
      extensionsMenuOpen = false;
      extensionsMenu.hidden = true;
    }
    if (downloadsOpen && !downloadsBubble.contains(target) && !downloadsBtn.contains(target)) {
      downloadsOpen = false;
      downloadsBubble.hidden = true;
    }
    if (mediaOpen && !mediaBubble.contains(target) && !mediaBtn.contains(target)) {
      mediaOpen = false;
      mediaBubble.hidden = true;
    }
    if (tabSearchOpen && !tabSearchPanel.contains(target) && !tabSearchBtn.contains(target)) {
      tabSearchOpen = false;
      tabSearchPanel.hidden = true;
    }
    if (contextMenuOpen && !tabContextMenu.contains(target)) hideContextMenu();
    if (siteInfoOpen && !siteInfoPanel.contains(target) && !siteControlsBtn.contains(target)) {
      siteInfoOpen = false;
      siteInfoPanel.hidden = true;
    }
    if (bookmarkOverflowOpen && !bookmarkOverflowMenu.contains(target) && !bookmarksOverflowBtn.contains(target)) {
      hideBookmarkOverflow();
    }
    if (translateOpen && !translateBubble.contains(target) && !translateBtn.contains(target)) {
      translateOpen = false;
      translateBubble.hidden = true;
    }
    if (restorePrompt && !restorePrompt.hidden && !restorePrompt.contains(target)) {
      dismissRestorePrompt();
    }
    if (clearDataPrompt && !clearDataPrompt.hidden && !clearDataPrompt.contains(target)) {
      closeClearDataPrompt();
    }
    if (createShortcutPrompt && !createShortcutPrompt.hidden && !createShortcutPrompt.contains(target)) {
      closeCreateShortcutPrompt();
    }
    if (qrCodePrompt && !qrCodePrompt.hidden && !qrCodePrompt.contains(target)) {
      closeQrCodePrompt();
    }
    if (groupEditPrompt && !groupEditPrompt.hidden && !groupEditPrompt.contains(target)) {
      closeGroupEditPrompt();
    }
  }, true);

  let resizeFrame = 0;
  let resizeBookmarksTimer = null;
  window.addEventListener('resize', () => {
    if (contextMenuOpen) hideContextMenu();
    if (siteInfoOpen) {
      siteInfoOpen = false;
      siteInfoPanel.hidden = true;
    }
    if (bookmarkOverflowOpen) hideBookmarkOverflow();
    if (!state) return;
    // Coalesce the tab-width pass to one animation frame so live window
    // resizing doesn't force a synchronous layout on every native resize event.
    if (!resizeFrame) {
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        if (!state) return;
        tabLayoutKey = '';
        updateTabWidths();
      });
    }
    // Rebuilding/measuring every bookmark chip on every resize event made
    // dragging the window edge stutter. Wait until resizing pauses briefly.
    if (resizeBookmarksTimer) clearTimeout(resizeBookmarksTimer);
    resizeBookmarksTimer = setTimeout(() => {
      resizeBookmarksTimer = null;
      if (state) renderBookmarksBar(true);
    }, 110);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (event.target === omniboxInput || event.target === tabSearchInput) return;
    const anyPopup = menuOpen || downloadsOpen || mediaOpen || tabSearchOpen || contextMenuOpen || siteInfoOpen || translateOpen || bookmarkOverflowOpen;
    if (anyPopup) {
      closePopups();
      event.preventDefault();
      return;
    }
    const tab = activeTab();
    if (tab && tab.isLoading) {
      api.command({ type: 'nav:stop' });
      event.preventDefault();
    }
  });

  window.addEventListener('blur', () => {
    // Dropdowns from native menus behave like Chrome's: they close when the
    // window loses focus.
    if (contextMenuOpen) hideContextMenu();
    if (siteInfoOpen) {
      siteInfoOpen = false;
      siteInfoPanel.hidden = true;
    }
    if (bookmarkOverflowOpen) hideBookmarkOverflow();
  });

  // ---------------------------------------------------------------------
  // Demo / html_preview support
  // ---------------------------------------------------------------------
  function createDemoApi() {
    return {
      ready() {},
      command() {},
      async setOverlay() { return null; },
      async permissionDecision() { return true; },
      async dangerDecision() { return true; },
      async displayMediaDecision() { return true; },
      async stopScreenShare() { return true; },
      async captureThumbnail() { return null; },
      async suggest(text) {
        const q = String(text || '').trim();
        if (!q) return { history: [], bookmarks: [], searches: [] };
        const urlLike = /^[a-z]+:\/\//i.test(q) || /^[^ ]+\.[a-z]{2,}/i.test(q);
        return {
          history: urlLike ? [] : [
            { title: `${q} - search results`, url: `https://www.google.com/search?q=${encodeURIComponent(q)}` },
          ],
          bookmarks: [],
          searches: urlLike ? [] : [q, `${q} tutorial`, `${q} examples`, `${q} documentation`],
        };
      },
      onState() { return () => {}; },
      onCommand() { return () => {}; },
    };
  }

  function demoState() {
    const theme = params.get('theme') === 'light' ? 'light' : 'dark';
    return {
      theme,
      incognito: false,
      activeTabId: 't1',
      tabs: [
        {
          id: 't1', title: 'New Tab', url: 'chrome://newtab/', actualUrl: 'rattle://newtab/', favicon: '',
          isLoading: false, canGoBack: false, canGoForward: false, isPinned: false, muted: false, isAudible: false,
          zoom: 1, hasError: false, isInternal: true, isNewTab: true, isBookmarked: false, canBookmark: false, active: true,
        },
        {
          id: 't2', title: 'GitHub - anthropics/rattle', url: 'https://github.com/anthropics/rattle', actualUrl: 'https://github.com/anthropics/rattle',
          favicon: '', isLoading: false, canGoBack: true, canGoForward: false, isPinned: false, muted: false, isAudible: false,
          zoom: 1, hasError: false, isInternal: false, isNewTab: false, isBookmarked: false, canBookmark: true, active: false,
        },
        {
          id: 't3', title: 'Downloads', url: 'chrome://downloads/', actualUrl: 'rattle://downloads/', favicon: '',
          isLoading: false, canGoBack: true, canGoForward: true, isPinned: false, muted: false, isAudible: false,
          zoom: 1, hasError: false, isInternal: true, isNewTab: false, isBookmarked: false, canBookmark: false, active: false,
        },
      ],
      bookmarksBar: params.get('bookmarks') !== '0',
      bookmarks: [
        { id: 'b1', title: 'GitHub', url: 'https://github.com/' },
        { id: 'b2', title: 'MDN Web Docs', url: 'https://developer.mozilla.org/' },
        { id: 'b3', title: 'Hacker News', url: 'https://news.ycombinator.com/' },
      ],
      favicons: {},
      downloads: [],
      activeDownloads: 0,
      canRestoreTabs: false,
      restoreTabsCount: 0,
      settings: { theme: 'system', bookmarksBar: true, homepage: 'chrome://newtab/', restoreTabs: false, startup: 'newtab' },
      window: { maximized: false, fullScreen: false, focused: true },
      find: { open: false, query: '', matches: 0, activeMatch: 0 },
      activeZoom: 1,
      version: { app: '0.1.0', chrome: 'preview', electron: 'preview' },
      core: { executable: false },
    };
  }

  function setupMockPage() {
    if (!isDemo) return;
    const show = params.get('page') || 'newtab';
    if (show === 'blank') {
      mockPage.hidden = true;
      return;
    }
    mockPage.hidden = false;
    mockPage.style.top = `${state.bookmarksBar ? 120 : 86}px`;
    if (!mockPage.querySelector('.mock-wordmark')) {
      mockPage.textContent = '';
      const word = el('div', 'mock-wordmark');
      for (const ch of 'Google') word.appendChild(el('span', '', ch));
      mockPage.appendChild(word);
      const search = el('div', 'mock-search');
      search.appendChild(el('span', '', 'Search Google or type a URL'));
      mockPage.appendChild(search);
    }
  }

  // ---------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------
  const popupObserver = new MutationObserver(() => { syncPageOverlay(); });
  for (const node of [menu, extensionsMenu, omniboxDropdown, downloadsBubble, siteInfoPanel, mediaBubble, tabSearchPanel, tabContextMenu, permissionPrompt, dangerPrompt, clearDataPrompt, createShortcutPrompt, qrCodePrompt, groupEditPrompt, translateBubble, bookmarkOverflowMenu, restorePrompt]) {
    if (node) popupObserver.observe(node, { attributes: true, attributeFilter: ['hidden'] });
  }

  api.onState((next) => applyState(next));
  api.onCommand((message) => {
    if (!message) return;
    if (message.type === 'ui:focus-omnibox') {
      omniboxReclaimGuardUntil = Date.now() + (message.reclaim ? 400 : 900);
      if (message.reclaim) {
        // Main already moved native focus back to the shell. If the user has
        // already focused or typed in the omnibox, never reset their text.
        if (document.activeElement === omniboxInput || omniboxInput.value.trim() || omniboxFocused) {
          omniboxFocused = true;
          omnibox.classList.add('focused');
          if (document.activeElement !== omniboxInput) omniboxInput.focus();
          return;
        }
      }
      focusOmnibox(message.select !== false, message.query == null ? null : message.query);
    } else if (message.type === 'ui:toast') {
      showToast(message.text);
    } else if (message.type === 'ui:close-popups') {
      dismissRestorePrompt();
      closePopups();
      closeDropdown();
    } else if (message.type === 'ui:tab-drop-indicator') {
      showTabDropIndicator(message.target || null);
    } else if (message.type === 'ui:open-tab-search') {
      closePopups('tab-search');
      tabSearchOpen = true;
      tabSearchInput.value = '';
      tabSearchSelected = 0;
      renderTabSearchList();
      tabSearchInput.focus();
    } else if (message.type === 'ui:open-menu') {
      if (menuOpen) {
        closePopups();
      } else {
        closePopups('menu');
        menuOpen = true;
        menuStack = [];
        renderMenu();
      }
    } else if (message.type === 'ui:blur-omnibox') {
      omniboxReclaimGuardUntil = 0;
      if (document.activeElement === omniboxInput) omniboxInput.blur();
      releaseOmniboxFocus();
    } else if (message.type === 'ui:permission-prompt') {
      showPermissionPrompt(message.prompt || null);
    } else if (message.type === 'ui:display-media-picker') {
      showScreenSharePicker(message.picker || null);
    } else if (message.type === 'ui:screen-share-stopped') {
      hideScreenSharePicker();
    } else if (message.type === 'ui:danger-prompt') {
      showDangerPrompt(message.prompt || null);
    } else if (message.type === 'ui:clear-data-open') {
      openClearDataPrompt();
    } else if (message.type === 'ui:create-shortcut-open') {
      openCreateShortcutPrompt();
    } else if (message.type === 'ui:qr-code-open') {
      openQrCodePrompt(message);
    } else if (message.type === 'ui:translate-state') {
      const info = message.state || {};
      translateResetSignature = null;
      if (info.status === 'working') {
        translateTabId = activeTab() ? activeTab().id : translateTabId;
        translateGo.hidden = true;
        translateRestore.hidden = true;
        setTranslateStatus('Translating…', true);
      } else if (info.status === 'translated') {
        translateGo.hidden = true;
        translateRestore.hidden = false;
        if (translateLang.querySelector(`option[value="${info.lang}"]`)) translateLang.value = info.lang;
        setTranslateStatus(`Translated to ${info.language || info.lang}`, false);
      } else if (info.status === 'error') {
        translateGo.hidden = false;
        translateRestore.hidden = true;
        setTranslateStatus(info.message || 'Translation failed.', false);
        translateResetSignature = `${translateTabId || ''}|`;
      } else if (info.status === 'idle') {
        translateGo.hidden = false;
        translateRestore.hidden = true;
        setTranslateStatus('', false);
        translateResetSignature = `${translateTabId || ''}|`;
      }
    }
  });

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (restorePrompt && !restorePrompt.hidden) {
      event.preventDefault();
      event.stopPropagation();
      dismissRestorePrompt();
      return;
    }
    if (clearDataPrompt && !clearDataPrompt.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeClearDataPrompt();
      return;
    }
    if (createShortcutPrompt && !createShortcutPrompt.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeCreateShortcutPrompt();
      return;
    }
    if (groupEditPrompt && !groupEditPrompt.hidden) {
      event.preventDefault();
      closeGroupEditPrompt();
      return;
    }
    if (qrCodePrompt && !qrCodePrompt.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeQrCodePrompt();
      return;
    }
    if (dangerRequest && !dangerPrompt.hidden) {
      event.preventDefault();
      event.stopPropagation();
      answerDanger(false);
    } else if (permissionRequest && !permissionPrompt.hidden) {
      event.preventDefault();
      event.stopPropagation();
      answerPermission(false);
    }
  }, true);

  api.ready();

  if (isDemo) {
    applyState(demoState(), true);
  }
})();
