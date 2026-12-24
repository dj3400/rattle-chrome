'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SHIM_FILES = {
  'rattle-sw-shim.js': `/* Rattle extension compatibility shim */
(function () {
  const chromeApi = (typeof chrome !== 'undefined') ? chrome : (globalThis.chrome = {});
  const makeEvent = () => {
    const listeners = new Set();
    const api = {
      addListener (fn) { if (typeof fn === 'function') listeners.add(fn); },
      removeListener (fn) { listeners.delete(fn); },
      hasListener (fn) { return listeners.has(fn); },
      _emit (...args) { for (const fn of [...listeners]) { try { fn(...args); } catch (error) { console.error('[rattle-compat]', error); } } },
      _listeners: listeners,
    };
    return api;
  };

  // webNavigation (missing in Electron for extensions)
  if (!chromeApi.webNavigation) {
    chromeApi.webNavigation = {
      onCommitted: makeEvent(),
      onCompleted: makeEvent(),
      onDOMContentLoaded: makeEvent(),
      onBeforeNavigate: makeEvent(),
      onHistoryStateUpdated: makeEvent(),
      onErrorOccurred: makeEvent(),
      onReferenceFragmentUpdated: makeEvent(),
      onCreatedNavigationTarget: makeEvent(),
      getFrame () { return Promise.resolve(null); },
      getAllFrames () { return Promise.resolve([]); },
    };
  } else if (!chromeApi.webNavigation.onCreatedNavigationTarget) {
    chromeApi.webNavigation.onCreatedNavigationTarget = makeEvent();
  }

  // contextMenus (missing in Electron for extensions)
  if (!chromeApi.contextMenus) {
    const menus = new Map();
    const onClicked = makeEvent();
    chromeApi.contextMenus = {
      create (options, callback) { menus.set(options && (options.id || String(menus.size + 1)), options); if (typeof callback === 'function') setTimeout(callback, 0); return options && options.id; },
      update (id, options, callback) { menus.set(id, { ...(menus.get(id) || {}), ...(options || {}) }); if (typeof callback === 'function') setTimeout(callback, 0); },
      remove (id, callback) { menus.delete(id); if (typeof callback === 'function') setTimeout(callback, 0); },
      removeAll (callback) { menus.clear(); if (typeof callback === 'function') setTimeout(callback, 0); },
      onClicked,
    };
  }

  // tabs stubs missing in Electron
  if (chromeApi.tabs) {
    if (typeof chromeApi.tabs.create !== 'function') {
      chromeApi.tabs.create = function (properties, callback) {
        const tab = { id: -1, index: 0, windowId: 1, active: true, pinned: false, url: properties && properties.url, title: properties && properties.url, status: 'loading' };
        if (typeof callback === 'function') setTimeout(() => callback(tab), 0);
        return Promise.resolve(tab);
      };
    }
    if (typeof chromeApi.tabs.remove !== 'function') {
      chromeApi.tabs.remove = function (tabIds, callback) { if (typeof callback === 'function') setTimeout(callback, 0); };
    }
    if (typeof chromeApi.tabs.duplicate !== 'function') {
      chromeApi.tabs.duplicate = function (tabId, callback) { if (typeof callback === 'function') setTimeout(() => callback({ id: tabId }), 0); };
    }
    if (typeof chromeApi.tabs.executeScript !== 'function') {
      chromeApi.tabs.executeScript = function (tabId, details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); };
    }
    if (typeof chromeApi.tabs.insertCSS !== 'function') {
      chromeApi.tabs.insertCSS = function (tabId, details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); };
    }
    if (typeof chromeApi.tabs.captureVisibleTab !== 'function') {
      chromeApi.tabs.captureVisibleTab = function (windowId, options, callback) { if (typeof callback === 'function') setTimeout(callback, 0); };
    }
  }

  // windows stubs
  if (!chromeApi.windows) {
    chromeApi.windows = {
      create (createData, callback) { const win = { id: 1, tabs: [{ id: -1, url: createData && createData.url }], focused: true }; if (typeof callback === 'function') setTimeout(() => callback(win), 0); return Promise.resolve(win); },
      get (windowId, query, callback) { const win = { id: windowId || 1, focused: true }; if (typeof callback === 'function') setTimeout(() => callback(win), 0); return Promise.resolve(win); },
      getAll (query, callback) { const wins = [{ id: 1, focused: true }]; if (typeof callback === 'function') setTimeout(() => callback(wins), 0); return Promise.resolve(wins); },
      getLastFocused (query, callback) { const win = { id: 1, focused: true }; if (typeof callback === 'function') setTimeout(() => callback(win), 0); return Promise.resolve(win); },
      update (windowId, updateInfo, callback) { if (typeof callback === 'function') setTimeout(callback, 0); },
      remove (windowId, callback) { if (typeof callback === 'function') setTimeout(callback, 0); },
      onCreated: makeEvent(),
      onFocusChanged: makeEvent(),
      onRemoved: makeEvent(),
    };
  }

  if (!chromeApi.cookies) {
    chromeApi.cookies = {
      get (details, callback) { if (typeof callback === 'function') setTimeout(() => callback(null), 0); return Promise.resolve(null); },
      getAll (details, callback) { if (typeof callback === 'function') setTimeout(() => callback([]), 0); return Promise.resolve([]); },
      set (details, callback) { if (typeof callback === 'function') setTimeout(() => callback(details || null), 0); return Promise.resolve(details || null); },
      remove (details, callback) { if (typeof callback === 'function') setTimeout(() => callback(details || null), 0); return Promise.resolve(details || null); },
      onChanged: makeEvent(),
    };
  }

  if (!chromeApi.notifications) {
    chromeApi.notifications = {
      create (idOrOptions, options, callback) {
        const id = typeof idOrOptions === 'string' ? idOrOptions : String(Date.now());
        if (typeof callback === 'function') setTimeout(() => callback(id), 0);
        return id;
      },
      update (id, options, callback) { if (typeof callback === 'function') setTimeout(() => callback(true), 0); },
      clear (id, callback) { if (typeof callback === 'function') setTimeout(() => callback(true), 0); },
      getAll (callback) { if (typeof callback === 'function') setTimeout(() => callback({}), 0); return Promise.resolve({}); },
      onClicked: makeEvent(),
      onClosed: makeEvent(),
      onButtonClicked: makeEvent(),
    };
  }

  if (!chromeApi.sidePanel) {
    chromeApi.sidePanel = {
      open (options, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setOptions (options, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setPanelBehavior (behavior, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      getOptions (options, callback) { if (typeof callback === 'function') setTimeout(() => callback({}), 0); return Promise.resolve({}); },
    };
  }

  // permissions: Electron rejects optional permissions it does not know (for
  // example "privacy"), which breaks extensions like AdGuard. Wrap the calls so
  // unknown permissions resolve to a safe fallback instead of throwing.
  if (chromeApi.permissions) {
    const fallbackFor = (method, perms) => {
      const list = (perms && Array.isArray(perms.permissions)) ? perms.permissions : [];
      if (method === 'contains') return list.length === 0;
      if (method === 'getAll') return { permissions: [], origins: [] };
      return false;
    };
    for (const method of ['contains', 'request', 'remove']) {
      const original = chromeApi.permissions[method];
      if (typeof original !== 'function') continue;
      chromeApi.permissions[method] = function (perms, callback) {
        const fallback = fallbackFor(method, perms);
        const finish = (value) => {
          if (typeof callback === 'function') { setTimeout(() => callback(value), 0); return undefined; }
          return Promise.resolve(value);
        };
        try {
          const result = original.call(chromeApi.permissions, perms);
          if (result && typeof result.then === 'function') {
            const safe = result.catch(() => fallback);
            return typeof callback === 'function' ? safe.then((value) => callback(value)) : safe;
          }
          return finish(result === undefined ? fallback : result);
        } catch (error) {
          return finish(fallback);
        }
      };
    }
    const originalGetAll = chromeApi.permissions.getAll;
    if (typeof originalGetAll === 'function') {
      chromeApi.permissions.getAll = function (callback) {
        const fallback = { permissions: [], origins: [] };
        const finish = (value) => {
          if (typeof callback === 'function') { setTimeout(() => callback(value), 0); return undefined; }
          return Promise.resolve(value);
        };
        try {
          const result = originalGetAll.call(chromeApi.permissions);
          if (result && typeof result.then === 'function') {
            const safe = result.catch(() => fallback);
            return typeof callback === 'function' ? safe.then((value) => callback(value)) : safe;
          }
          return finish(result === undefined ? fallback : result);
        } catch (error) {
          return finish(fallback);
        }
      };
    }
  }

  // action: keep object (if present) but neutralize unsupported Electron calls.
  // Always replace onClicked with our own event so Rattle can dispatch clicks.
  if (chromeApi.action) {
    for (const name of ['setIcon', 'setTitle', 'setBadgeText', 'setBadgeBackgroundColor', 'setBadgeTextColor', 'enable', 'disable', 'setPopup']) {
      if (typeof chromeApi.action[name] !== 'function') {
        chromeApi.action[name] = function (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); };
      }
    }
    chromeApi.action.onClicked = makeEvent();
  } else {
    chromeApi.action = {
      setIcon (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setTitle (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setBadgeText (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setBadgeBackgroundColor (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setPopup (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      onClicked: makeEvent(),
    };
  }

  // Relay navigation events from content scripts to the service worker.
  // Content blockers (AdGuard) build their per-tab frame context and cosmetic
  // ruleset in webNavigation.onBeforeNavigate and then apply CSS/scriptlets in
  // onCommitted; emitting only onCommitted left their frame context empty so
  // cosmetic filtering and YouTube scriptlets never ran.
  if (chromeApi.runtime && chromeApi.runtime.onMessage) {
    chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
      try {
        if (!message || message.__rattleCompat !== 'nav') return undefined;
        const webNav = chromeApi.webNavigation || {};
        const emit = (name, details) => {
          const ev = webNav[name];
          if (ev && typeof ev._emit === 'function') {
            try { ev._emit(details); } catch (error) { console.error('[rattle-compat]', name, error); }
          }
        };
        const kind = message.kind || 'committed';
        const frameId = (sender && typeof sender.frameId === 'number') ? sender.frameId : 0;
        const details = {
          tabId: sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : 0,
          frameId,
          url: message.url || (sender && sender.url) || '',
          transitionType: frameId === 0 ? 'link' : 'auto_subframe',
          transitionQualifiers: [],
          timeStamp: Date.now(),
          documentId: '',
          parentDocumentId: undefined,
          parentFrameId: frameId === 0 ? -1 : 0,
          documentLifecycle: 'active',
        };
        if (kind === 'history') {
          emit('onHistoryStateUpdated', { ...details, transitionType: 'link' });
        } else if (kind === 'completed') {
          emit('onDOMContentLoaded', details);
          emit('onCompleted', details);
        } else {
          emit('onBeforeNavigate', details);
          emit('onCommitted', details);
          emit('onDOMContentLoaded', details);
        }
      } catch (error) {
        console.error('[rattle-compat]', error);
      }
      return undefined;
    });
  }

  // Electron exposes a partial global browser alias in some extension contexts.
  // Prefer removing it so webextension-polyfill wraps chrome normally; when it
  // cannot be removed, copy our missing APIs onto it.
  // Simulate runtime.onInstalled once so extensions initialize their default
  // storage values (Electron does not fire onInstalled for loadExtension).
  if (chromeApi.runtime) {
    try {
      const installedEvent = makeEvent();
      chromeApi.runtime.onInstalled = installedEvent;
      setTimeout(() => {
        try {
          chromeApi.storage.local.get(['__rattle_oninstalled__'], (result) => {
            if (result && result.__rattle_oninstalled__) return;
            try { chromeApi.storage.local.set({ __rattle_oninstalled__: true }); } catch {}
            try { installedEvent._emit({ reason: 'install', previousVersion: undefined }); } catch (error) { console.error('[rattle-compat]', error); }
            // Make the Dark Mode extension usable out of the box: its fresh-install
            // defaults leave every theme and the master switch off, so nothing happens
            // until a theme is picked in its options page. Choose its built-in native
            // dark theme once; the user can still toggle it off normally afterward.
            try {
              const manifest = chromeApi.runtime.getManifest();
              if (manifest && manifest.name === 'Dark Mode') {
                setTimeout(() => {
                  try {
                    chromeApi.storage.local.get(['__rattle_dark_default__', 'state', 'dark_41'], (current) => {
                      if (current && current.__rattle_dark_default__) return;
                      const patch = { __rattle_dark_default__: true };
                      if (!current || current.state !== 'dark') {
                        patch.state = 'dark';
                        patch.dark_41 = true;
                      }
                      chromeApi.storage.local.set(patch);
                    });
                  } catch {}
                }, 500);
              }
            } catch {}
          });
        } catch {}
      }, 120);
    } catch {}
  }

  // declarativeNetRequest: Electron exposes the API but does not enforce rules.
  // Notify the main-process DNR engine whenever rules change so it can refresh
  // its compiled snapshot (the actual rules live in Electron's extension store).
  if (chromeApi.declarativeNetRequest) {
    const dnrBridge = globalThis.__rattleDnrBridge || null;
    const notifyDnr = (kind, detail) => {
      try {
        if (dnrBridge && typeof dnrBridge.notifyChanged === 'function') {
          dnrBridge.notifyChanged(kind, detail || null);
          return;
        }
        if (!chromeApi.runtime || typeof chromeApi.runtime.sendMessage !== 'function') return;
        chromeApi.runtime.sendMessage({ __rattleCompat: 'dnr-changed', kind, detail: detail || null }, () => {
          try { void chromeApi.runtime.lastError; } catch {}
        });
      } catch {}
    };
    const markEnabledTouched = () => {
      try {
        if (chromeApi.storage && chromeApi.storage.local && typeof chromeApi.storage.local.set === 'function') {
          chromeApi.storage.local.set({ __rattle_dnr_enabled_touched__: true });
        }
      } catch {}
    };
    if (dnrBridge && typeof dnrBridge.registerStateProvider === 'function') {
      try {
        dnrBridge.registerStateProvider(async () => {
          const dnrApi = chromeApi.declarativeNetRequest;
          const safe = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };
          const enabled = await safe(() => dnrApi.getEnabledRulesets(), []);
          const dynamicRules = await safe(() => dnrApi.getDynamicRules(), []);
          const sessionRules = await safe(() => dnrApi.getSessionRules(), []);
          let touched = false;
          try {
            if (chromeApi.storage && chromeApi.storage.local) {
              const stored = await chromeApi.storage.local.get('__rattle_dnr_enabled_touched__');
              touched = Boolean(stored && stored.__rattle_dnr_enabled_touched__);
            }
          } catch {}
          const disabledByRuleset = {};
          if (typeof dnrApi.getDisabledRuleIds === 'function') {
            for (const id of (Array.isArray(enabled) ? enabled : [])) {
              const ids = await safe(() => dnrApi.getDisabledRuleIds({ rulesetId: id }), []);
              if (Array.isArray(ids) && ids.length) disabledByRuleset[id] = ids;
            }
          }
          return {
            enabled: Array.isArray(enabled) ? enabled : [],
            dynamicRules: Array.isArray(dynamicRules) ? dynamicRules : [],
            sessionRules: Array.isArray(sessionRules) ? sessionRules : [],
            touched,
            disabledByRuleset,
          };
        });
      } catch {}
    }
    const wrapDnr = (name, kind) => {
      const original = chromeApi.declarativeNetRequest[name];
      if (typeof original !== 'function' || original.__rattleWrapped) return;
      const wrapped = function (...args) {
        let detail = null;
        if (kind === 'enabled-changed') {
          const options = args[0] || {};
          detail = {
            enableRulesetIds: Array.isArray(options.enableRulesetIds) ? options.enableRulesetIds.map(String) : [],
            disableRulesetIds: Array.isArray(options.disableRulesetIds) ? options.disableRulesetIds.map(String) : [],
          };
        }
        let result;
        try {
          result = original.apply(this, args);
        } catch (error) {
          throw error;
        }
        const after = () => {
          if (kind === 'enabled-changed') markEnabledTouched();
          notifyDnr(kind, detail);
        };
        if (result && typeof result.then === 'function') {
          result.then(after, () => {});
        } else {
          setTimeout(after, 30);
        }
        return result;
      };
      wrapped.__rattleWrapped = true;
      try {
        chromeApi.declarativeNetRequest[name] = wrapped;
      } catch {}
    };
    wrapDnr('updateEnabledRulesets', 'enabled-changed');
    wrapDnr('updateDynamicRules', 'rules-changed');
    wrapDnr('updateSessionRules', 'rules-changed');
    wrapDnr('updateStaticRules', 'rules-changed');
  }

  try {
    const browserApi = globalThis.browser;
    if (browserApi && browserApi !== chromeApi) {
      let removed = false;
      try {
        const desc = Object.getOwnPropertyDescriptor(globalThis, 'browser');
        if (!desc || desc.configurable) {
          delete globalThis.browser;
          removed = typeof globalThis.browser === 'undefined';
        }
      } catch {}
      if (!removed) {
        const merged = {};
        const keys = new Set([...Object.keys(browserApi), ...Object.keys(chromeApi)]);
        for (const key of keys) {
          const value = browserApi[key] !== undefined ? browserApi[key] : chromeApi[key];
          if (value !== undefined) merged[key] = value;
        }
        for (const key of ['webNavigation', 'contextMenus', 'windows', 'cookies', 'notifications', 'sidePanel', 'permissions', 'action']) {
          if (chromeApi[key] !== undefined) merged[key] = chromeApi[key];
        }
        const mergedTabs = Object.assign({}, browserApi.tabs || {}, chromeApi.tabs || {});
        merged.tabs = mergedTabs;
        try {
          Object.defineProperty(globalThis, 'browser', { value: merged, configurable: true, writable: true });
        } catch {}
      }
    }
  } catch {}

  // Action click relay support.
  if (chromeApi.action && chromeApi.action.onClicked && chromeApi.action.onClicked._emit) {
    chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
      try {
        if (!message || message.__rattleCompat !== 'action-click') return undefined;
        const tab = sender && sender.tab ? sender.tab : { id: sender && sender.tab ? sender.tab.id : 0, url: message.url || '' };
        chromeApi.action.onClicked._emit(tab);
      } catch (error) {
        console.error('[rattle-compat]', error);
      }
      return undefined;
    });
  }
})();`,
  'rattle-compat-page.html': `<!doctype html><html><head><meta charset="utf-8"><title>Rattle Extension Bridge</title></head><body></body></html>\n`,
  'rattle-content-shim.js': `/* Rattle extension content-script compatibility shim */
(function () {
  try {
    if (globalThis.__rattleCompatContentShim) return;
    globalThis.__rattleCompatContentShim = true;
  } catch (e) {}
  const chromeApi = (typeof chrome !== 'undefined') ? chrome : (globalThis.chrome = {});
  const makeEvent = () => {
    const listeners = new Set();
    return {
      addListener (fn) { if (typeof fn === 'function') listeners.add(fn); },
      removeListener (fn) { listeners.delete(fn); },
      hasListener (fn) { return listeners.has(fn); },
      _emit (...args) { for (const fn of [...listeners]) { try { fn(...args); } catch (e) { console.error('[rattle-compat]', e); } } },
      _listeners: listeners,
    };
  };

  if (!chromeApi.webNavigation) {
    chromeApi.webNavigation = {
      onCommitted: makeEvent(),
      onCompleted: makeEvent(),
      onDOMContentLoaded: makeEvent(),
      onBeforeNavigate: makeEvent(),
      onHistoryStateUpdated: makeEvent(),
      onErrorOccurred: makeEvent(),
      onReferenceFragmentUpdated: makeEvent(),
      getFrame () { return Promise.resolve(null); },
      getAllFrames () { return Promise.resolve([]); },
    };
  }

  // Sub-frames also relay committed/completed so extensions (AdGuard's cosmetic
  // frame processor, dark mode, etc.) see iframe navigations with their real
  // frameId. History patching and action relays stay top-frame only to keep
  // sub-frame overhead negligible.
  let isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  const report = (kind) => {
    try {
      if (chromeApi.runtime && typeof chromeApi.runtime.sendMessage === 'function') {
        chromeApi.runtime.sendMessage({ __rattleCompat: 'nav', kind, url: location.href }, () => { void chromeApi.runtime.lastError; });
      }
    } catch (e) {}
  };

  const emitLocal = (kind) => {
    if (!isTopFrame) return;
    try {
      const ev = kind === 'history' ? chromeApi.webNavigation.onHistoryStateUpdated : chromeApi.webNavigation.onCommitted;
      if (ev && ev._emit) ev._emit({ tabId: 0, frameId: 0, url: location.href, transitionType: 'auto_subframe', transitionQualifiers: [], timeStamp: Date.now(), documentId: '', parentFrameId: -1 });
    } catch (e) {}
  };

  report('committed');
  emitLocal('committed');
  let completedReported = false;
  const onReady = () => {
    if (completedReported) return;
    completedReported = true;
    report('completed');
    emitLocal('completed');
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
  } else {
    setTimeout(onReady, 0);
  }
  window.addEventListener('load', onReady, { once: true });
  if (isTopFrame) {
    window.addEventListener('popstate', () => {
      report('history');
      emitLocal('history');
    });
    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;
    history.pushState = function (...args) {
      const result = origPushState.apply(this, args);
      report('history');
      emitLocal('history');
      return result;
    };
    history.replaceState = function (...args) {
      const result = origReplaceState.apply(this, args);
      report('history');
      emitLocal('history');
      return result;
    };

    // Action click relay from page (optional)
    window.addEventListener('message', (event) => {
      try {
        if (!event || event.source !== window || !event.data || event.data.__rattleCompat !== 'action-click') return;
        if (chromeApi.runtime && typeof chromeApi.runtime.sendMessage === 'function') {
          chromeApi.runtime.sendMessage({ __rattleCompat: 'action-click', url: location.href }, () => { void chromeApi.runtime.lastError; });
        }
      } catch (e) {}
    });
  }
})();
`,
};

const SHIM_MARKER = '.rattle-shim-version';
const SHIM_FINGERPRINT = crypto.createHash('sha1')
  .update(Object.keys(SHIM_FILES).sort().map((name) => `${name}\0${SHIM_FILES[name]}`).join('\0'))
  .digest('hex');

function writeShimFiles (dir) {
  const marker = path.join(dir, SHIM_MARKER);
  try {
    if (fs.readFileSync(marker, 'utf8') === SHIM_FINGERPRINT) {
      let present = true;
      for (const name of Object.keys(SHIM_FILES)) {
        if (!fs.existsSync(path.join(dir, name))) { present = false; break; }
      }
      if (present) return;
    }
  } catch { /* missing/unreadable marker: write the shims */ }
  let ok = true;
  for (const [name, source] of Object.entries(SHIM_FILES)) {
    try {
      const file = path.join(dir, name);
      let current = null;
      try { current = fs.readFileSync(file, 'utf8'); } catch { /* missing */ }
      if (current !== source) fs.writeFileSync(file, source, 'utf8');
    } catch {
      ok = false;
    }
  }
  if (ok) {
    try { fs.writeFileSync(marker, SHIM_FINGERPRINT, 'utf8'); } catch { /* best effort */ }
  }
}

function readManifest (dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { return null; }
}

function writeManifest (dir, manifest) {
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

function saveMetadata (dir, metadata) {
  try { fs.writeFileSync(path.join(dir, '.rattle-compat.json'), JSON.stringify(metadata, null, 2) + '\n', 'utf8'); } catch {}
}

function readMetadata (dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, '.rattle-compat.json'), 'utf8')); } catch { return {}; }
}

function originalPathFromWrapper (wrapperSource) {
  const moduleMatch = wrapperSource.match(/import ['"]\.\/([^'"]+)['"];\s*$/m);
  if (moduleMatch) return moduleMatch[1];
  const classicMatch = wrapperSource.match(/importScripts\(['"]([^'"]+)['"]\);\s*$/m);
  if (classicMatch) return classicMatch[1];
  return null;
}

function prepareExtension (dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const manifest = readManifest(dir);
  if (!manifest || !manifest.manifest_version) return false;
  writeShimFiles(dir);
  let changed = false;
  const metadata = readMetadata(dir);

  // Background service worker. The wrapper is written next to the original
  // worker so relative importScripts() calls inside the extension keep resolving
  // against the same directory. The filename includes a shim fingerprint:
  // Chromium only re-fetches a service worker when the top-level worker script
  // changes, and importScripts() dependencies (our shim) are cached with it.
  // A versioned wrapper path forces a fresh worker after every shim update.
  if (manifest.background && typeof manifest.background.service_worker === 'string') {
    const wrapperNamePattern = /^rattle-sw(?:\.[0-9a-f]+)?\.js$/;
    const currentSw = manifest.background.service_worker.replace(/\\/g, '/').replace(/^\.\//, '');
    const currentBase = path.posix.basename(currentSw);
    let original = metadata.originalServiceWorker;
    if (!original) {
      if (wrapperNamePattern.test(currentBase)) {
        const wrapperAbsKnown = path.join(dir, ...currentSw.split('/'));
        try {
          original = originalPathFromWrapper(fs.readFileSync(wrapperAbsKnown, 'utf8')) || currentSw;
        } catch { original = currentSw; }
      } else {
        original = currentSw;
      }
    }
    original = original.replace(/^\.\//, '');
    const type = metadata.backgroundType || (manifest.background.type === 'module' ? 'module' : 'classic');
    const originalDir = path.posix.dirname(original);
    const tag = SHIM_FINGERPRINT.slice(0, 10);
    const wrapperRel = originalDir === '.' ? `rattle-sw.${tag}.js` : `${originalDir}/rattle-sw.${tag}.js`;
    const shimRel = path.posix.relative(originalDir === '.' ? '.' : originalDir, 'rattle-sw-shim.js');
    const shimSpec = shimRel.startsWith('.') ? shimRel : `./${shimRel}`;
    const originalSpec = `./${path.posix.basename(original)}`;
    const wrapper = `${type === 'module' ? `import '${shimSpec}';\nimport '${originalSpec}';\n` : `importScripts('${shimSpec}');\nimportScripts('${originalSpec}');\n`}// rattle-shim:${SHIM_FINGERPRINT}\n`;
    const wrapperAbs = path.join(dir, ...wrapperRel.split('/'));
    if (metadata.originalServiceWorker !== original || metadata.wrapperPath !== wrapperRel || metadata.backgroundType !== type) {
      metadata.originalServiceWorker = original;
      metadata.backgroundType = type;
      metadata.wrapperPath = wrapperRel;
      saveMetadata(dir, metadata);
    }
    try {
      const existing = fs.readFileSync(wrapperAbs, 'utf8');
      if (existing !== wrapper) fs.writeFileSync(wrapperAbs, wrapper, 'utf8');
    } catch {
      fs.mkdirSync(path.dirname(wrapperAbs), { recursive: true });
      fs.writeFileSync(wrapperAbs, wrapper, 'utf8');
    }
    // Remove stale versioned wrappers from earlier shim revisions.
    try {
      const wrapperDirAbs = originalDir === '.' ? dir : path.join(dir, ...originalDir.split('/'));
      for (const entry of fs.readdirSync(wrapperDirAbs)) {
        if (entry !== path.posix.basename(wrapperRel) && wrapperNamePattern.test(entry)) {
          try { fs.unlinkSync(path.join(wrapperDirAbs, entry)); } catch {}
        }
      }
    } catch {}
    if (manifest.background.service_worker !== wrapperRel) {
      manifest.background = { ...manifest.background, service_worker: wrapperRel };
      if (type === 'classic') delete manifest.background.type;
      changed = true;
    }
  }

  // Background scripts (MV2-style)
  if (manifest.background && Array.isArray(manifest.background.scripts)) {
    if (manifest.background.scripts[0] !== 'rattle-sw-shim.js') {
      manifest.background.scripts = ['rattle-sw-shim.js', ...manifest.background.scripts];
      changed = true;
    }
  }

  // Background page (best-effort injection)
  if (manifest.background && typeof manifest.background.page === 'string') {
    const pagePath = path.join(dir, manifest.background.page);
    if (fs.existsSync(pagePath)) {
      let html = fs.readFileSync(pagePath, 'utf8');
      if (!html.includes('rattle-sw-shim.js')) {
        html = html.replace(/<head([^>]*)>/i, `<head$1><script src="/rattle-sw-shim.js"></script>`);
        if (!html.includes('rattle-sw-shim.js')) html = `<script src="/rattle-sw-shim.js"></script>` + html;
        fs.writeFileSync(pagePath, html, 'utf8');
        changed = true;
      }
    }
  }

  // Content scripts: only extensions that actually request webNavigation need
  // the navigation relay shim. Previously every extension with <all_urls> host
  // access (including ad blockers and Dark Mode) got this script injected into
  // every page and frame, sending messages that woke its service worker on
  // every navigation. Normalize existing prepared extensions too so upgrades
  // remove the old shim injections.
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const needsWebNav = permissions.includes('webNavigation');
  const isSyntheticShim = (entry) => Boolean(
    entry && Array.isArray(entry.js) && entry.js.length === 1 && entry.js[0] === 'rattle-content-shim.js'
    && Array.isArray(entry.matches) && entry.matches.length === 1 && entry.matches[0] === '<all_urls>'
    && entry.run_at === 'document_start' && entry.all_frames === true
    && Object.keys(entry).sort().join(',') === 'all_frames,js,matches,run_at'
  );
  const hadContentScripts = Array.isArray(manifest.content_scripts);
  const nextContentScripts = [];
  let hasBroadContentScript = false;
  if (hadContentScripts) {
    for (const entry of manifest.content_scripts) {
      if (!entry || !Array.isArray(entry.js)) { nextContentScripts.push(entry); continue; }
      if (isSyntheticShim(entry)) continue;
      const baseJs = entry.js.filter((file) => file !== 'rattle-content-shim.js');
      const nextJs = needsWebNav ? ['rattle-content-shim.js', ...baseJs] : baseJs;
      const nextEntry = { ...entry, js: nextJs };
      if (Array.isArray(entry.matches) && entry.matches.includes('<all_urls>')) hasBroadContentScript = true;
      if (JSON.stringify(nextEntry) !== JSON.stringify(entry)) changed = true;
      nextContentScripts.push(nextEntry);
    }
  }
  if (manifest.background && manifest.background.service_worker && needsWebNav && Array.isArray(manifest.host_permissions)) {
    const hostPerms = manifest.host_permissions.join(' ');
    const broad = /<all_urls>|\*:\/\/\*\/\*|http:\/\/\*\/\*|https:\/\/\*\/\*/.test(hostPerms);
    if (broad && !hasBroadContentScript) {
      nextContentScripts.push({ matches: ['<all_urls>'], js: ['rattle-content-shim.js'], run_at: 'document_start', all_frames: true });
    }
  }
  if (hadContentScripts || nextContentScripts.length > 0) {
    if (nextContentScripts.length > 0) {
      if (JSON.stringify(nextContentScripts) !== JSON.stringify(manifest.content_scripts)) {
        manifest.content_scripts = nextContentScripts;
        changed = true;
      }
    } else if (manifest.content_scripts !== undefined) {
      delete manifest.content_scripts;
      changed = true;
    }
  }

  if (changed) writeManifest(dir, manifest);
  return true;
}

function extensionManifest (dir) {
  return readManifest(dir);
}

module.exports = {
  prepareExtension,
  readManifest: extensionManifest,
  SHIM_FILES,
};
