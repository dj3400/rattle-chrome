'use strict';

(() => {
  const bridge = window.chromeClone;
  const P = window.Pages;
  const $ = (id) => document.getElementById(id);

  const main = $('settingsMain');
  const searchInput = $('settingsSearch');
  const noResults = $('noResults');
  const themeCards = [...document.querySelectorAll('.theme-card')];
  const startupRows = [...document.querySelectorAll('.choice-row')];
  const bookmarksToggle = $('bookmarksToggle');
  const homeButtonToggle = $('homeButtonToggle');
  const homepageInput = $('homepageInput');
  const homepageSaveBtn = $('homepageSaveBtn');
  const homepageNote = $('homepageNote');
  const pageZoomSelect = $('pageZoomSelect');
  const navItems = [...document.querySelectorAll('.settings-nav-item')];
  const blocks = [...document.querySelectorAll('.settings-block')];
  const privacyNote = $('privacyNote');
  const safetyCheckNote = $('safetyCheckNote');
  const resetModal = $('resetModal');
  const downloadPath = $('downloadPath');
  const profileAvatar = $('profileAvatar');
  const signInBtn = $('signInBtn');
  const defaultAvatarMarkup = profileAvatar ? profileAvatar.innerHTML : '';
  const syncToggle = $('syncToggle');
  const syncWriteToggle = $('syncWriteToggle');
  const syncStatus = $('syncStatus');
  const syncFolderPath = $('syncFolderPath');
  const syncNowBtn = $('syncNowBtn');
  const syncNotice = $('syncNotice');
  const chromeImportBtn = $('chromeImportBtn');
  const chromeImportResult = $('chromeImportResult');
  const searchEngineSelect = $('searchEngineSelect');
  const safeBrowsingSelect = $('safeBrowsingSelect');
  const languageSelect = $('languageSelect');
  const paymentsToggle = $('paymentsToggle');
  const savePasswordsToggle = $('savePasswordsToggle');
  const addressesToggle = $('addressesToggle');
  const dntToggle = $('dntToggle');
  const memorySaverToggle = $('memorySaverToggle');
  const energySaverToggle = $('energySaverToggle');
  const translateToggle = $('translateToggle');
  const askWhereToggle = $('askWhereToggle');
  const hardwareToggle = $('hardwareToggle');
  const hardwareNote = $('hardwareNote');
  const defaultBrowserStatus = $('defaultBrowserStatus');
  const makeDefaultBtn = $('makeDefaultBtn');
  const defaultBrowserNote = $('defaultBrowserNote');
  const startupPagesPanel = $('startupPagesPanel');
  const startupPagesList = $('startupPagesList');
  const startupPageInput = $('startupPageInput');
  const addStartupPageBtn = $('addStartupPageBtn');
  const startupPagesNote = $('startupPagesNote');

  let data = { settings: {}, system: {} };
  let bootInfo = null;
  let currentQuery = '';
  let initialHardwareAcceleration = null;
  let homepageNoteTimer = null;
  // Search haystacks are built once per render instead of scanning the text
  // content of every settings section on each search keystroke.
  const filterHaystacks = new Map();
  let filterHaystacksDirty = true;

  function invalidateFilterCache() {
    filterHaystacksDirty = true;
  }

  function setToggle(el, value) {
    if (!el) return;
    el.setAttribute('aria-checked', value ? 'true' : 'false');
  }

  function toggleOn(el) {
    return Boolean(el && el.getAttribute('aria-checked') === 'true');
  }

  function setSelect(select, value, fallback) {
    if (!select) return;
    const wanted = String(value == null ? '' : value);
    const exists = [...select.options].some((option) => option.value === wanted);
    select.value = exists ? wanted : String(fallback);
  }

  function showInlineNote(el, text, kind = '') {
    if (!el) return;
    el.textContent = text;
    if (kind) el.dataset.kind = kind;
    else el.removeAttribute('data-kind');
    el.hidden = !text;
    invalidateFilterCache();
  }

  function applyFilter() {
    if (filterHaystacksDirty) {
      filterHaystacks.clear();
      for (const block of blocks) {
        filterHaystacks.set(block, `${block.textContent} ${block.dataset.keywords || ''}`.toLowerCase());
      }
      filterHaystacksDirty = false;
    }
    const q = currentQuery.trim().toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);
    let anyVisible = false;
    for (const block of blocks) {
      const haystack = filterHaystacks.get(block) || '';
      const visible = tokens.length === 0 || tokens.every((token) => haystack.includes(token));
      block.hidden = !visible;
      if (visible) anyVisible = true;
    }
    noResults.hidden = anyVisible;
  }

  function renderStartupPages(settings) {
    if (!startupPagesList) return;
    startupPagesList.textContent = '';
    const pages = Array.isArray(settings.startupPages) ? settings.startupPages : [];
    if (!pages.length) {
      startupPagesList.appendChild(P.el('div', 'startup-pages-empty', 'No pages added yet. Add a page below and it will open every time Rattle Chrome starts.'));
      return;
    }
    pages.forEach((url, index) => {
      const row = P.el('div', 'startup-page-row');
      row.appendChild(P.el('span', 'startup-page-index', String(index + 1)));
      const urlEl = P.el('span', 'startup-page-url', url);
      urlEl.title = url;
      row.appendChild(urlEl);
      const remove = P.el('button', 'startup-page-remove', '×');
      remove.type = 'button';
      remove.title = 'Remove page';
      remove.setAttribute('aria-label', `Remove ${url}`);
      remove.addEventListener('click', () => {
        const next = pages.filter((_, i) => i !== index);
        act('settings.update', { patch: { startup: 'pages', restoreTabs: false, startupPages: next } });
      });
      row.appendChild(remove);
      startupPagesList.appendChild(row);
    });
  }

  function render() {
    invalidateFilterCache();
    const settings = data.settings || {};

    for (const card of themeCards) {
      const selected = card.dataset.themeValue === (settings.theme || 'system');
      card.classList.toggle('selected', selected);
      card.setAttribute('aria-checked', selected ? 'true' : 'false');
    }

    setToggle(bookmarksToggle, Boolean(settings.bookmarksBar));
    setToggle(homeButtonToggle, settings.showHomeButton === true);
    if (homepageInput && document.activeElement !== homepageInput) {
      homepageInput.value = settings.homepage || '';
    }
    setSelect(pageZoomSelect, settings.defaultZoom == null ? '1' : Number(settings.defaultZoom), '1');
    setSelect($('a11yZoomSelect'), settings.defaultZoom == null ? '1' : Number(settings.defaultZoom), '1');
    setToggle($('reduceMotionToggle'), settings.reduceMotion === true);
    setToggle($('aiEnabledToggle'), settings.aiEnabled !== false);
    setSelect(searchEngineSelect, settings.searchEngine || 'google', 'google');

    setToggle(savePasswordsToggle, settings.offerToSavePasswords !== false);
    setToggle(paymentsToggle, settings.autofillPayments !== false);
    setToggle(addressesToggle, settings.autofillAddresses !== false);
    setToggle(dntToggle, settings.doNotTrack === true);
    setSelect(safeBrowsingSelect, settings.safeBrowsing === false ? 'off' : 'standard', 'standard');
    setToggle(memorySaverToggle, settings.memorySaver !== false);
    setToggle(energySaverToggle, settings.energySaver === true);
    setToggle(translateToggle, settings.offerToTranslate !== false);
    setToggle($('spellcheckToggle'), settings.spellCheckerEnabled !== false);
    setSelect(languageSelect, settings.language || 'en', 'en');
    setToggle(askWhereToggle, settings.askWhereToSave === true);
    setToggle(hardwareToggle, settings.hardwareAcceleration !== false);

    const hardwareNow = settings.hardwareAcceleration !== false;
    if (initialHardwareAcceleration === null) initialHardwareAcceleration = hardwareNow;
    if (hardwareNote) hardwareNote.hidden = hardwareNow === initialHardwareAcceleration;

    const system = data.system || {};
    if (defaultBrowserStatus) {
      if (system.defaultBrowser) {
        defaultBrowserStatus.textContent = 'Rattle Chrome is your default browser.';
        makeDefaultBtn.textContent = 'Default browser';
        makeDefaultBtn.disabled = true;
      } else {
        defaultBrowserStatus.textContent = 'Rattle Chrome isn’t your default browser.';
        makeDefaultBtn.textContent = 'Make default';
        makeDefaultBtn.disabled = false;
      }
    }

    const startup = ['continue', 'newtab', 'pages'].includes(settings.startup) ? settings.startup : 'newtab';
    for (const row of startupRows) {
      const selected = row.dataset.startup === startup;
      row.classList.toggle('selected', selected);
      row.setAttribute('aria-checked', selected ? 'true' : 'false');
    }
    if (startupPagesPanel) startupPagesPanel.hidden = startup !== 'pages';
    renderStartupPages(settings);

    downloadPath.textContent = settings.downloadDirectory || 'Downloads (default folder)';
    downloadPath.title = settings.downloadDirectory || '';

    if (bootInfo) {
      const version = bootInfo.version || {};
      $('versionTitle').textContent = `Rattle Chrome ${version.app || ''}`.trim();
      $('versionDesc').textContent = `Chromium ${version.chrome || '?'} · Electron ${version.electron || '?'} · Rattle-dialect core ${bootInfo.coreExecutable ? 'available' : 'not built'}`;
    }

    const account = !(bootInfo && bootInfo.incognito) && data.account ? data.account : null;
    if (profileAvatar) {
      if (account) {
        profileAvatar.textContent = '';
        if (account.picture) {
          const img = document.createElement('img');
          img.className = 'profile-avatar-img';
          img.alt = '';
          img.referrerPolicy = 'no-referrer';
          img.src = account.picture;
          img.addEventListener('error', () => {
            img.remove();
            profileAvatar.textContent = (account.name || account.email || '?').slice(0, 1).toUpperCase();
          }, { once: true });
          profileAvatar.appendChild(img);
        } else {
          profileAvatar.textContent = (account.name || account.email || '?').slice(0, 1).toUpperCase();
        }
      } else {
        profileAvatar.innerHTML = defaultAvatarMarkup;
      }
    }

    if (bootInfo && bootInfo.incognito) {
      $('profileSub').textContent = 'You’re browsing in an Incognito window. Signing in is unavailable in Incognito.';
      signInBtn.textContent = 'Sign in';
      signInBtn.disabled = true;
    } else if (account) {
      $('profileSub').textContent = `Signed in as ${account.email}. Bookmarks and extensions stay mirrored directly with your installed Google Chrome profile.`;
      signInBtn.textContent = 'Sign out';
      signInBtn.disabled = false;
      signInBtn.title = `Sign out ${account.email}`;
    } else {
      $('profileSub').textContent = 'You’re not signed in. Sign in with your Google account in this browser.';
      signInBtn.textContent = 'Sign in';
      signInBtn.disabled = false;
      signInBtn.title = 'Sign in with Google';
    }

    const incognito = Boolean(bootInfo && bootInfo.incognito);
    const syncState = data.sync || {};
    const syncOn = syncState.enabled !== false;
    const syncing = Boolean(syncState.syncing);
    syncToggle.setAttribute('aria-checked', syncOn ? 'true' : 'false');
    syncToggle.disabled = incognito;
    if (syncWriteToggle) {
      const writeOn = Boolean(data.settings && data.settings.chromeSyncWriteEnabled);
      syncWriteToggle.setAttribute('aria-checked', writeOn ? 'true' : 'false');
      syncWriteToggle.disabled = incognito;
      syncWriteToggle.title = incognito
        ? 'Chrome bookmark write-back is unavailable in Incognito'
        : (writeOn ? 'Turn Chrome bookmark write-back off' : 'Turn Chrome bookmark write-back on');
    }
    syncToggle.title = incognito
      ? 'Chrome profile sync is unavailable in Incognito'
      : (syncOn ? 'Turn Chrome profile sync off' : 'Turn Chrome profile sync on');
    let statusText = '';
    if (incognito) statusText = 'Chrome profile sync is unavailable in Incognito.';
    else if (!syncOn) statusText = 'Chrome profile sync is off for this profile.';
    else if (syncing) statusText = 'Checking your Chrome profile…';
    else if (syncState.error) statusText = syncState.error;
    else {
      statusText = syncState.lastResult || ('Importing bookmarks and extensions from your installed Chrome profile (read-only).' + (data.settings && data.settings.chromeSyncWriteEnabled ? ' Bookmark changes also write back to Chrome.' : ''));
      if (syncState.chromeLastSyncAt) {
        statusText += ` Last checked ${new Date(syncState.chromeLastSyncAt).toLocaleString()}.`;
      }
      if (syncState.chromePendingWrite) {
        statusText += ' Close Google Chrome to finish writing the queued bookmark changes.';
      }
    }
    syncStatus.textContent = statusText;
    syncFolderPath.textContent = syncState.chromeProfilePath || '';
    syncFolderPath.title = syncState.chromeProfilePath || '';
    syncNowBtn.disabled = incognito || !syncOn || syncing;
    syncNowBtn.textContent = syncing ? 'Checking…' : 'Sync now';

    applyFilter();
  }

  async function act(action, payload) {
    try {
      const updated = await bridge.action(action, payload || {});
      if (updated) {
        data = updated;
        render();
      }
      return updated;
    } catch {
      return null;
    }
  }

  // Theme cards
  for (const card of themeCards) {
    card.addEventListener('click', () => act('settings.update', { patch: { theme: card.dataset.themeValue } }));
  }

  // Startup choices
  for (const row of startupRows) {
    row.addEventListener('click', () => {
      const startup = row.dataset.startup;
      act('settings.update', { patch: { startup, restoreTabs: startup === 'continue' } });
      if (startup === 'pages' && startupPageInput) {
        requestAnimationFrame(() => {
          try { startupPageInput.focus(); } catch { /* ignore */ }
        });
      }
    });
  }

  function addStartupPage() {
    const raw = startupPageInput ? startupPageInput.value.trim() : '';
    if (!raw) {
      showInlineNote(startupPagesNote, 'Enter a web address to add.');
      return;
    }
    const parsed = P.parseUrlInput(raw, ['http', 'https', 'file', 'chrome', 'rattle']);
    if (!parsed.ok) {
      showInlineNote(startupPagesNote, 'Enter a valid web address, for example https://www.google.com.');
      return;
    }
    const pages = Array.isArray(data.settings && data.settings.startupPages) ? data.settings.startupPages : [];
    if (pages.includes(parsed.url)) {
      showInlineNote(startupPagesNote, 'That page is already in your startup list.');
      return;
    }
    startupPageInput.value = '';
    showInlineNote(startupPagesNote, '');
    act('settings.update', {
      patch: { startup: 'pages', restoreTabs: false, startupPages: [...pages, parsed.url].slice(0, 20) },
    });
  }

  addStartupPageBtn.addEventListener('click', addStartupPage);
  startupPageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addStartupPage();
    }
  });

  bookmarksToggle.addEventListener('click', () => {
    act('settings.update', { patch: { bookmarksBar: !toggleOn(bookmarksToggle) } });
  });

  function bindToggle(el, key) {
    if (!el) return;
    el.addEventListener('click', () => {
      if (el.disabled) return;
      act('settings.update', { patch: { [key]: !toggleOn(el) } });
    });
  }

  bindToggle(homeButtonToggle, 'showHomeButton');
  bindToggle(savePasswordsToggle, 'offerToSavePasswords');
  bindToggle(paymentsToggle, 'autofillPayments');
  bindToggle(addressesToggle, 'autofillAddresses');
  bindToggle(dntToggle, 'doNotTrack');
  bindToggle(memorySaverToggle, 'memorySaver');
  bindToggle(energySaverToggle, 'energySaver');
  bindToggle(translateToggle, 'offerToTranslate');
  bindToggle($('spellcheckToggle'), 'spellCheckerEnabled');
  bindToggle(askWhereToggle, 'askWhereToSave');
  bindToggle(hardwareToggle, 'hardwareAcceleration');
  bindToggle($('reduceMotionToggle'), 'reduceMotion');
  bindToggle($('aiEnabledToggle'), 'aiEnabled');
  const a11yZoomSelect = $('a11yZoomSelect');
  if (a11yZoomSelect) a11yZoomSelect.addEventListener('change', () => {
    const zoom = Number(a11yZoomSelect.value);
    if (Number.isFinite(zoom)) act('settings.update', { patch: { defaultZoom: zoom } });
  });
  const openAiModeBtn = $('openAiModeBtn');
  if (openAiModeBtn) openAiModeBtn.addEventListener('click', () => bridge.openUrl('rattle://ai-mode/'));

  homepageSaveBtn.addEventListener('click', async () => {
    const raw = homepageInput.value.trim();
    let value = raw || 'chrome://newtab/';
    if (raw) {
      const parsed = P.parseUrlInput(raw, ['http', 'https', 'file', 'chrome', 'rattle']);
      if (!parsed.ok) {
        showInlineNote(homepageNote, 'Enter a valid web address, for example https://www.google.com, or chrome://newtab/.', 'error');
        return;
      }
      value = parsed.url;
    }
    await act('settings.update', { patch: { homepage: value } });
    homepageInput.value = value;
    showInlineNote(homepageNote, 'Homepage saved.');
    if (homepageNoteTimer) clearTimeout(homepageNoteTimer);
    homepageNoteTimer = setTimeout(() => showInlineNote(homepageNote, ''), 2600);
  });

  pageZoomSelect.addEventListener('change', () => {
    const zoom = Number(pageZoomSelect.value);
    if (Number.isFinite(zoom)) act('settings.update', { patch: { defaultZoom: zoom } });
  });

  searchEngineSelect.addEventListener('change', () => {
    act('settings.update', { patch: { searchEngine: searchEngineSelect.value } });
  });

  safeBrowsingSelect.addEventListener('change', () => {
    act('settings.update', { patch: { safeBrowsing: safeBrowsingSelect.value !== 'off' } });
  });

  languageSelect.addEventListener('change', () => {
    act('settings.update', { patch: { language: languageSelect.value } });
  });

  signInBtn.addEventListener('click', () => {
    if (bootInfo && bootInfo.incognito) return;
    if (data.account) {
      act('account.signout', {});
      return;
    }
    bridge.action('new-tab', {
      url: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmyaccount.google.com%2F',
    });
  });

  syncToggle.addEventListener('click', () => {
    if (syncToggle.disabled) return;
    const next = syncToggle.getAttribute('aria-checked') !== 'true';
    act('settings.update', { patch: { chromeSyncEnabled: next } });
  });

  if (syncWriteToggle) {
    syncWriteToggle.addEventListener('click', () => {
      if (syncWriteToggle.disabled) return;
      const next = syncWriteToggle.getAttribute('aria-checked') !== 'true';
      act('settings.update', { patch: { chromeSyncWriteEnabled: next } });
    });
  }

  if (chromeImportBtn) {
    chromeImportBtn.addEventListener('click', async () => {
      if (chromeImportBtn.disabled) return;
      chromeImportBtn.disabled = true;
      if (chromeImportResult) {
        chromeImportResult.hidden = false;
        chromeImportResult.dataset.kind = '';
        chromeImportResult.textContent = 'Importing from your Chrome profile…';
      }
      const checked = (id) => { const el = $(id); return Boolean(el && el.checked); };
      const passwords = checked('impPasswords');
      const updated = await act('chrome.import', {
        include: {
          bookmarks: checked('impBookmarks'),
          history: checked('impHistory'),
          readingList: checked('impReadingList'),
          preferences: checked('impPreferences'),
          extensions: checked('impExtensions'),
          passwords,
        },
        consentPasswords: passwords,
      });
      chromeImportBtn.disabled = false;
      if (!chromeImportResult) return;
      if (!updated) {
        chromeImportResult.textContent = 'Import failed: could not reach the browser process.';
        chromeImportResult.dataset.kind = 'error';
        return;
      }
      if (updated.actionError) {
        chromeImportResult.textContent = `Import failed: ${updated.actionError}`;
        chromeImportResult.dataset.kind = 'error';
        return;
      }
      const result = updated.actionResult || {};
      const lines = [result.summary || 'Import complete.'];
      if (result.passwordsNote) lines.push(result.passwordsNote);
      if (result.passwordsSkipped) lines.push(`${result.passwordsSkipped} password(s) could not be migrated (Chrome app-bound encryption).`);
      if (Array.isArray(result.warnings)) for (const w of result.warnings) lines.push(w);
      chromeImportResult.innerHTML = lines.map((l) => `<div>${l.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</div>`).join('');
      chromeImportResult.dataset.kind = '';
    });
  }

  syncNowBtn.addEventListener('click', async () => {
    if (syncNowBtn.disabled) return;
    if (syncNotice) {
      syncNotice.hidden = true;
      syncNotice.textContent = '';
      syncNotice.removeAttribute('data-kind');
    }
    const updated = await act('sync.run', {});
    if (!syncNotice) return;
    invalidateFilterCache();
    if (!updated) {
      syncNotice.textContent = 'Sync failed: could not reach the browser process.';
      syncNotice.dataset.kind = 'error';
      syncNotice.hidden = false;
      return;
    }
    if (updated.actionError) {
      syncNotice.textContent = `Sync failed: ${updated.actionError}`;
      syncNotice.dataset.kind = 'error';
      syncNotice.hidden = false;
      return;
    }
    const summary = updated.actionResult && updated.actionResult.summary ? updated.actionResult.summary : 'Chrome profile checked';
    const stamp = new Date().toLocaleTimeString();
    syncNotice.textContent = `Sync complete at ${stamp} — ${summary}.`;
    syncNotice.removeAttribute('data-kind');
    syncNotice.hidden = false;
  });

  $('safetyCheckBtn').addEventListener('click', async () => {
    const button = $('safetyCheckBtn');
    button.disabled = true;
    showInlineNote(safetyCheckNote, 'Checking your safety settings…');
    const updated = await act('safety.check', {});
    button.disabled = false;
    if (!updated) {
      showInlineNote(safetyCheckNote, 'Could not run Safety Check right now.', 'error');
      return;
    }
    if (updated.actionError) {
      showInlineNote(safetyCheckNote, updated.actionError, 'error');
      return;
    }
    const result = updated.actionResult || {};
    showInlineNote(safetyCheckNote, result.summary || 'Safety Check complete.');
  });

  $('privacyGuideBtn').addEventListener('click', () => {
    bridge.action('new-tab', { url: 'https://myactivity.google.com/privacy-guide?hl=en' });
  });

  $('openPasswordsBtn').addEventListener('click', () => bridge.openUrl('rattle://passwords/'));
  $('customizeBtn').addEventListener('click', () => bridge.openUrl('rattle://newtab/'));

  $('clearDataBtn').addEventListener('click', async () => {
    // The shell owns the confirmation dialog and performs the clear.
    bridge.openUrl('rattle://settings/#privacy');
    bridge.action('clear-browsing-data', {});
  });

  makeDefaultBtn.addEventListener('click', async () => {
    if (makeDefaultBtn.disabled) return;
    const updated = await act('system.make-default', {});
    if (!updated) {
      showInlineNote(defaultBrowserNote, 'Could not open default browser settings.', 'error');
      return;
    }
    if (updated.actionError) {
      showInlineNote(defaultBrowserNote, updated.actionError, 'error');
      return;
    }
    showInlineNote(defaultBrowserNote, 'Choose Rattle Chrome as your web browser in Windows Default apps settings.');
  });

  $('proxyBtn').addEventListener('click', () => act('system.open-proxy-settings', {}));
  $('relaunchBtn').addEventListener('click', () => act('app.relaunch', {}));

  $('changeDownloadBtn').addEventListener('click', () => act('choose-download-dir', {}));
  $('openDownloadsBtn').addEventListener('click', () => bridge.openUrl('rattle://downloads/'));
  $('aboutBtn').addEventListener('click', () => bridge.openUrl('rattle://version/'));
  $('manageExtensionsBtn').addEventListener('click', () => bridge.openUrl('rattle://extensions/'));
  $('webStoreBtn').addEventListener('click', () => {
    bridge.action('new-tab', { url: 'https://chromewebstore.google.com/' });
  });
  $('topExtensions').addEventListener('click', () => bridge.openUrl('rattle://extensions/'));
  $('topProfile').addEventListener('click', () => navigateToBlock('you'));

  // Reset settings modal
  $('resetBtn').addEventListener('click', () => { resetModal.hidden = false; });
  $('resetCancel').addEventListener('click', () => { resetModal.hidden = true; });
  resetModal.addEventListener('mousedown', (event) => {
    if (event.target === resetModal) resetModal.hidden = true;
  });
  $('resetConfirm').addEventListener('click', async () => {
    resetModal.hidden = true;
    await act('reset-settings', {});
  });

  // Sidebar navigation
  function setActiveNav(target) {
    for (const item of navItems) item.classList.toggle('active', item.dataset.target === target);
  }

  function navigateToBlock(target, instant = false) {
    const node = document.getElementById(target);
    if (!node) return;
    if (node.hidden) {
      searchInput.value = '';
      currentQuery = '';
      applyFilter();
    }
    node.scrollIntoView(instant ? { block: 'start' } : { behavior: 'smooth', block: 'start' });
    setActiveNav(target);
  }

  function applyHashTarget(instant = false) {
    const hash = (location.hash || '').replace(/^#/, '');
    const path = (location.pathname || '').replace(/^\/+/, '').replace(/\/+$/, '');
    const id = hash || path;
    if (!id) return;
    try {
      const decoded = decodeURIComponent(id);
      if (document.getElementById(decoded)) navigateToBlock(decoded, instant);
    } catch { /* ignore malformed deep-link target */ }
  }

  window.addEventListener('hashchange', () => applyHashTarget(false));

  for (const item of navItems) {
    item.addEventListener('click', () => navigateToBlock(item.dataset.target));
  }

  let scrollScheduled = false;
  window.addEventListener('scroll', () => {
    if (scrollScheduled) return;
    scrollScheduled = true;
    requestAnimationFrame(() => {
      scrollScheduled = false;
      let current = 'you';
      for (const block of blocks) {
        if (block.hidden) continue;
        if (block.getBoundingClientRect().top <= 120) current = block.id;
      }
      setActiveNav(current);
    });
  }, { passive: true });

  // Settings search
  searchInput.addEventListener('input', P.debounce(() => {
    currentQuery = searchInput.value;
    applyFilter();
  }, 40));

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !resetModal.hidden) resetModal.hidden = true;
  });

  bridge.onData((message) => {
    if (!message) return;
    if (message.theme) P.setTheme(message.theme);
    if (message.data) {
      data = message.data;
      render();
    }
  });

  // ---- Autofill profiles & payment methods ----
  const apListEl = $('autofillProfilesList');
  const cardListEl = $('autofillCardsList');
  const apNoteEl = $('apNote');
  const cardNoteEl = $('cardNote');
  const escHtml = (s) => String(s == null ? '' : s)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  async function refreshAutofill() {
    try {
      const pres = await bridge.action('autofill.profiles.list', {});
      const profiles = (pres && pres.actionResult && pres.actionResult.profiles) || [];
      if (apListEl) {
        apListEl.innerHTML = profiles.length
          ? profiles.map((p) => `<div class="settings-line"><div class="settings-line-text">
              <div class="settings-line-title">${escHtml(p.label || p.name || 'Address')}</div>
              <div class="settings-line-desc">${escHtml([p.street, p.city, p.state, p.zip].filter(Boolean).join(', '))}</div>
            </div><div class="settings-line-control">
              <button class="btn" type="button" data-ap-delete="${escHtml(p.id)}">Delete</button>
            </div></div>`).join('')
          : 'No saved addresses yet. Add one below and it will be offered when you fill address forms.';
      }
    } catch { /* keep placeholder text */ }
    try {
      const cres = await bridge.action('autofill.cards.list', {});
      const cards = (cres && cres.actionResult && cres.actionResult.cards) || [];
      if (cardListEl) {
        cardListEl.innerHTML = cards.length
          ? cards.map((c) => `<div class="settings-line"><div class="settings-line-text">
              <div class="settings-line-title">${escHtml(c.label)}</div>
              <div class="settings-line-desc">${escHtml(c.brand)} •••• ${escHtml(c.last4)} · expires ${String(c.expMonth).padStart(2, '0')}/${c.expYear}</div>
            </div><div class="settings-line-control">
              <button class="btn" type="button" data-card-delete="${escHtml(c.id)}">Delete</button>
            </div></div>`).join('')
          : 'No saved payment methods yet.';
      }
    } catch { /* keep placeholder text */ }
  }
  document.addEventListener('click', async (event) => {
    const apBtn = event.target.closest && event.target.closest('[data-ap-delete]');
    const cardBtn = event.target.closest && event.target.closest('[data-card-delete]');
    if (apBtn) {
      await bridge.action('autofill.profiles.remove', { id: apBtn.getAttribute('data-ap-delete') });
      await refreshAutofill();
    } else if (cardBtn) {
      await bridge.action('autofill.cards.remove', { id: cardBtn.getAttribute('data-card-delete') });
      await refreshAutofill();
    }
  });
  const apAddBtn = $('apAddBtn');
  if (apAddBtn) apAddBtn.addEventListener('click', async () => {
    const val = (id) => { const el = $(id); return el ? el.value.trim() : ''; };
    const res = await bridge.action('autofill.profiles.add', {
      label: val('apLabel'), name: val('apName'), street: val('apStreet'), street2: val('apStreet2'),
      city: val('apCity'), state: val('apState'), zip: val('apZip'), country: val('apCountry'),
      email: val('apEmail'), phone: val('apPhone'),
    });
    if (apNoteEl) apNoteEl.textContent = (res && res.actionError) || 'Address saved.';
    await refreshAutofill();
  });
  const cardAddBtn = $('cardAddBtn');
  if (cardAddBtn) cardAddBtn.addEventListener('click', async () => {
    const val = (id) => { const el = $(id); return el ? el.value.trim() : ''; };
    const res = await bridge.action('autofill.cards.add', {
      label: val('cardLabel'), number: val('cardNumber'), nameOnCard: val('cardName'),
      expMonth: Number(val('cardExpMonth')), expYear: Number(val('cardExpYear')),
    });
    if (cardNoteEl) cardNoteEl.textContent = (res && res.actionError) || 'Card saved (number encrypted on this device).';
    if (!(res && res.actionError)) {
      const numEl = $('cardNumber');
      if (numEl) numEl.value = '';
    }
    await refreshAutofill();
  });

  (async () => {
    try {
      bootInfo = await bridge.getBootstrap();
      P.setTheme(bootInfo.theme);
      data = bootInfo.data || data;
      render();
    } catch {
      render();
    }
    refreshAutofill().catch(() => {});
    try {
      const aiCfg = (bootInfo && bootInfo.data && bootInfo.data.ai) || {};
      const aiInfo = $('aiProviderInfo');
      if (aiInfo) aiInfo.textContent = aiCfg.provider
        ? `${aiCfg.provider}${aiCfg.model ? ` \u00b7 ${aiCfg.model}` : ''} \u2014 configure providers inside AI mode.`
        : 'Not configured yet \u2014 open AI mode to add a provider.';
    } catch { /* keep static hint */ }
    // Deep links such as rattle://settings/privacy and rattle://settings/#privacy
    // open scrolled to the matching section once the page has rendered.
    requestAnimationFrame(() => applyHashTarget(true));
  })();
})();
