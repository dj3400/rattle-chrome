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

  // commands: Electron lacks commands.onCommand in extension service workers.
  if (!chromeApi.commands) {
    chromeApi.commands = {
      onCommand: makeEvent(),
      getAll (callback) {
        if (typeof callback === 'function') setTimeout(() => callback([]), 0);
        return Promise.resolve([]);
      },
    };
  } else if (!chromeApi.commands.onCommand) {
    try { chromeApi.commands.onCommand = makeEvent(); } catch {}
  }

  // scripting: keep native if present, otherwise provide safe async stubs.
  if (!chromeApi.scripting) {
    chromeApi.scripting = {
      executeScript (details, callback) { if (typeof callback === 'function') setTimeout(() => callback([]), 0); return Promise.resolve([]); },
      insertCSS (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      removeCSS (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
    };
  }

  // offscreen / identity / idle: permissions Claude and others expect at boot.
  if (!chromeApi.offscreen) {
    chromeApi.offscreen = {
      createDocument (options, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      closeDocument (callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      hasDocument (callback) { if (typeof callback === 'function') setTimeout(() => callback(false), 0); return Promise.resolve(false); },
    };
  }
  if (!chromeApi.identity) {
    chromeApi.identity = {
      getAuthToken (options, callback) {
        const cb = typeof options === 'function' ? options : callback;
        if (typeof cb === 'function') setTimeout(() => cb(undefined), 0);
        return Promise.resolve(undefined);
      },
      getProfileUserInfo (options, callback) {
        const cb = typeof options === 'function' ? options : callback;
        const info = { id: '', email: '' };
        if (typeof cb === 'function') setTimeout(() => cb(info), 0);
        return Promise.resolve(info);
      },
      clearAllCachedAuthTokens (callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      removeCachedAuthToken (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      launchWebAuthFlow (details, callback) { if (typeof callback === 'function') setTimeout(() => callback(undefined), 0); return Promise.resolve(undefined); },
    };
  }
  if (!chromeApi.idle) {
    chromeApi.idle = {
      queryState (interval, callback) { if (typeof callback === 'function') setTimeout(() => callback('active'), 0); return Promise.resolve('active'); },
      setDetectionInterval () {},
      onStateChanged: makeEvent(),
    };
  }
  if (!chromeApi.alarms) {
    chromeApi.alarms = {
      create () {},
      clear () { return Promise.resolve(false); },
      clearAll () { return Promise.resolve(false); },
      get () { return Promise.resolve(null); },
      getAll () { return Promise.resolve([]); },
      onAlarm: makeEvent(),
    };
  }
  if (chromeApi.storage && !chromeApi.storage.session) {
    try {
      const sessionStore = {};
      const pickKeys = (keys) => {
        if (keys == null) return { ...sessionStore };
        if (typeof keys === 'string') return Object.prototype.hasOwnProperty.call(sessionStore, keys) ? { [keys]: sessionStore[keys] } : {};
        if (Array.isArray(keys)) {
          const out = {};
          for (const key of keys) if (Object.prototype.hasOwnProperty.call(sessionStore, key)) out[key] = sessionStore[key];
          return out;
        }
        if (typeof keys === 'object') {
          const out = {};
          for (const key of Object.keys(keys)) out[key] = Object.prototype.hasOwnProperty.call(sessionStore, key) ? sessionStore[key] : keys[key];
          return out;
        }
        return {};
      };
      chromeApi.storage.session = {
        get (keys, callback) {
          const result = pickKeys(keys);
          if (typeof callback === 'function') setTimeout(() => callback(result), 0);
          return Promise.resolve(result);
        },
        set (items, callback) {
          if (items && typeof items === 'object') Object.assign(sessionStore, items);
          if (typeof callback === 'function') setTimeout(callback, 0);
          return Promise.resolve();
        },
        remove (keys, callback) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete sessionStore[key];
          if (typeof callback === 'function') setTimeout(callback, 0);
          return Promise.resolve();
        },
        clear (callback) {
          for (const key of Object.keys(sessionStore)) delete sessionStore[key];
          if (typeof callback === 'function') setTimeout(callback, 0);
          return Promise.resolve();
        },
      };
    } catch { /* keep native session storage */ }
  }

  // tabs stubs missing in Electron (Electron omits chrome.tabs in extension
  // service workers; extensions such as Claude call tabs.onCreated at startup).
  if (!chromeApi.tabs) chromeApi.tabs = {};
  {
    const tabsApi = chromeApi.tabs;
    const asyncTabMethod = (value, callback) => {
      if (typeof callback === 'function') setTimeout(() => callback(value), 0);
      return Promise.resolve(value);
    };
    if (typeof tabsApi.create !== 'function') {
      tabsApi.create = function (properties, callback) {
        const tab = { id: -1, index: 0, windowId: 1, active: true, pinned: false, url: properties && properties.url, title: properties && properties.url, status: 'loading' };
        return asyncTabMethod(tab, callback);
      };
    }
    for (const [method, value] of [['remove', undefined], ['reload', undefined], ['goBack', undefined], ['goForward', undefined], ['highlight', undefined], ['move', undefined], ['update', null], ['get', null], ['getCurrent', null], ['query', []], ['sendMessage', undefined], ['executeScript', undefined], ['insertCSS', undefined], ['removeCSS', undefined], ['captureVisibleTab', undefined], ['discard', undefined]]) {
      if (typeof tabsApi[method] !== 'function') {
        tabsApi[method] = function (arg1, arg2, callback) {
          const cb = typeof arg2 === 'function' ? arg2 : callback;
          return asyncTabMethod(value, cb);
        };
      }
    }
    if (typeof tabsApi.duplicate !== 'function') {
      tabsApi.duplicate = function (tabId, callback) {
        if (typeof callback === 'function') setTimeout(() => callback({ id: tabId }), 0);
        return Promise.resolve({ id: tabId });
      };
    }
    if (typeof tabsApi.connect !== 'function') {
      tabsApi.connect = function () {
        const port = { name: '', postMessage () {}, disconnect () {}, onMessage: makeEvent(), onDisconnect: makeEvent() };
        return port;
      };
    }
    for (const eventName of ['onCreated', 'onUpdated', 'onRemoved', 'onActivated', 'onMoved', 'onDetached', 'onAttached', 'onHighlighted', 'onReplaced', 'onZoomChange']) {
      if (!tabsApi[eventName]) {
        try { tabsApi[eventName] = makeEvent(); } catch {}
      }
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
      onBoundsChanged: makeEvent(),
    };
  } else {
    for (const eventName of ['onCreated', 'onFocusChanged', 'onRemoved', 'onBoundsChanged']) {
      if (!chromeApi.windows[eventName]) {
        try { chromeApi.windows[eventName] = makeEvent(); } catch {}
      }
    }
  }

  // downloads: Electron omits the extension downloads API in service workers.
  if (!chromeApi.downloads) {
    const emptyAsyncDownload = (value, callback) => {
      if (typeof callback === 'function') setTimeout(() => callback(value), 0);
      return Promise.resolve(value);
    };
    chromeApi.downloads = {
      download (options, callback) { return emptyAsyncDownload(1, callback); },
      search (query, callback) { return emptyAsyncDownload([], callback); },
      cancel (id, callback) { return emptyAsyncDownload(undefined, callback); },
      pause (id, callback) { return emptyAsyncDownload(undefined, callback); },
      resume (id, callback) { return emptyAsyncDownload(undefined, callback); },
      erase (query, callback) { return emptyAsyncDownload([], callback); },
      show (id, callback) { return emptyAsyncDownload(undefined, callback); },
      open (id, callback) { return emptyAsyncDownload(undefined, callback); },
      removeFile (id, callback) { return emptyAsyncDownload(undefined, callback); },
      acceptDanger (id, callback) { return emptyAsyncDownload(undefined, callback); },
      setShelfEnabled (enabled) {},
      getFileIcon (id, options, callback) { return emptyAsyncDownload('', typeof options === 'function' ? options : callback); },
      onCreated: makeEvent(),
      onChanged: makeEvent(),
      onErased: makeEvent(),
      onDeterminingFilename: makeEvent(),
    };
  } else if (!chromeApi.downloads.onCreated) {
    try { chromeApi.downloads.onCreated = makeEvent(); } catch {}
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

  // tabGroups: Electron exposes only part of the API; extensions such as Claude
  // read tabGroups.Color at service-worker startup and fail to register if the
  // enum is missing. Provide the Chrome enum values and safe async stubs.
  try {
    const tabGroupColors = {
      GREY: 'grey', BLUE: 'blue', RED: 'red', YELLOW: 'yellow', GREEN: 'green',
      PINK: 'pink', PURPLE: 'purple', CYAN: 'cyan', ORANGE: 'orange',
    };
    if (!chromeApi.tabGroups) {
      const emptyAsync = () => Promise.resolve(undefined);
      chromeApi.tabGroups = {
        TAB_GROUP_ID_NONE: -1,
        Color: tabGroupColors,
        query: () => Promise.resolve([]),
        get: () => Promise.resolve(null),
        update: emptyAsync,
        move: emptyAsync,
        onCreated: makeEvent(),
        onUpdated: makeEvent(),
        onMoved: makeEvent(),
        onRemoved: makeEvent(),
      };
    } else if (!chromeApi.tabGroups.Color) {
      chromeApi.tabGroups.Color = tabGroupColors;
    }
  } catch { /* keep native tabGroups */ }

  // debugger: Electron does not expose the full extension debugger event API;
  // Claude's service worker registers debugger.onEvent/onDetach at startup.
  try {
    if (!chromeApi.debugger) chromeApi.debugger = {};
    if (!chromeApi.debugger.onEvent) chromeApi.debugger.onEvent = makeEvent();
    if (!chromeApi.debugger.onDetach) chromeApi.debugger.onDetach = makeEvent();
    for (const method of ['attach', 'detach', 'sendCommand', 'getTargets']) {
      if (typeof chromeApi.debugger[method] !== 'function') {
        chromeApi.debugger[method] = () => Promise.resolve(method === 'getTargets' ? [] : undefined);
      }
    }
  } catch { /* keep native debugger */ }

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
  // about:blank / data / blob iframes cannot match URL filters and are very
  // common on media/news pages; skip relaying them to keep worker wakes low.
  try {
    const protocol = String(window.location.protocol || '');
    if (protocol !== 'http:' && protocol !== 'https:') return;
  } catch (e) { return; }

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
  // Heavy ad-block extensions bundle multi-megabyte static rulesets and build
  // large in-worker filter engines at startup. Electron executes every loaded
  // extension's service worker script immediately on loadExtension, so these
  // extensions are registered with the native DNR engine up front and their
  // loadExtension is deferred until a web page navigation needs them. Flagged
  // here so dnr-engine can read their already-compiled rules from disk without
  // forcing a worker wake.
  const compatResources = Array.isArray(metadata.dnrRuleResources) && metadata.dnrRuleResources.length
    ? metadata.dnrRuleResources
    : (manifest.declarative_net_request && Array.isArray(manifest.declarative_net_request.rule_resources)
      ? manifest.declarative_net_request.rule_resources
      : []);
  let originalRuleBytes = 0;
  for (const resource of compatResources) {
    if (!resource || typeof resource.path !== 'string' || resource.path.startsWith('rattle-dnr-native/')) continue;
    try { originalRuleBytes += fs.statSync(path.join(dir, ...resource.path.replace(/\\/g, '/').split('/'))).size; } catch { /* missing */ }
  }
  const deferSwStartup = originalRuleBytes > 2 * 1024 * 1024;
  if (metadata.deferSwStartup !== deferSwStartup) {
    metadata.deferSwStartup = deferSwStartup;
    saveMetadata(dir, metadata);
  }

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
    // Remove the temporary lazy-startup config from earlier builds.
    try {
      const staleConfig = path.join(dir, ...(originalDir === '.' ? ['rattle-sw-config.js'] : [...originalDir.split('/'), 'rattle-sw-config.js']));
      if (fs.existsSync(staleConfig)) fs.unlinkSync(staleConfig);
    } catch { /* ignore */ }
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

  // Declarative Net Request static rulesets: Chromium/Electron natively parses and
  // compiles every rule in manifest.declarative_net_request.rule_resources into
  // its own browser-process index, even though Electron does not enforce those
  // rules on requests. Rattle enforces the same files from its main-process DNR
  // engine, so loading the large rule JSON twice wastes seconds of CPU and
  // hundreds of MB at startup (AdGuard ruleset_2 80k rules, Ghost rule sets).
  // Keep every ruleset id/flag in the manifest (so the extension API and
  // updateEnabledRulesets() keep working) but point the native copies at a tiny
  // valid no-op ruleset. The original paths are preserved in .rattle-compat.json
  // for dnr-engine.js to compile and enforce.
  if (manifest.declarative_net_request && Array.isArray(manifest.declarative_net_request.rule_resources)) {
    const resources = manifest.declarative_net_request.rule_resources;
    const isNativeStub = (res) => Boolean(res && typeof res.path === 'string' && res.path.startsWith('rattle-dnr-native/'));
    const looksOriginal = resources.some((res) => res && typeof res.id === 'string' && typeof res.path === 'string' && !isNativeStub(res));
    if (looksOriginal) {
      const snapshot = [];
      for (const res of resources) {
        if (!res || typeof res.id !== 'string' || typeof res.path !== 'string') continue;
        snapshot.push({ id: res.id, path: res.path, enabled: res.enabled === true });
      }
      if (snapshot.length) {
        metadata.dnrRuleResources = snapshot;
        saveMetadata(dir, metadata);
      }
    }
    const stubSource = '[{"id":1,"priority":1,"action":{"type":"allow"},"condition":{"urlFilter":"rattle-native-disabled.invalid"}}]\n';
    const nextResources = [];
    for (const res of resources) {
      if (!res || typeof res !== 'object' || typeof res.id !== 'string') { nextResources.push(res); continue; }
      const stubRel = `rattle-dnr-native/${crypto.createHash('sha1').update(res.id).digest('hex').slice(0, 16)}.json`;
      if (res.path !== stubRel) {
        nextResources.push({ ...res, path: stubRel });
      } else {
        nextResources.push(res);
      }
      try {
        const stubAbs = path.join(dir, ...stubRel.split('/'));
        if (!fs.existsSync(stubAbs)) {
          fs.mkdirSync(path.dirname(stubAbs), { recursive: true });
          fs.writeFileSync(stubAbs, stubSource, 'utf8');
        }
      } catch { /* best effort: dnr engine still compiles the original file */ }
    }
    if (JSON.stringify(nextResources) !== JSON.stringify(resources)) {
      manifest.declarative_net_request = { ...manifest.declarative_net_request, rule_resources: nextResources };
      changed = true;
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
  // Older pass-12 builds stored a webNavRelay flag that mis-detected extensions
  // which register webNavigation listeners from imported modules (Ghost,
  // Claude). The permission is the reliable signal; drop the stale field.
  if (metadata && Object.prototype.hasOwnProperty.call(metadata, 'webNavRelay')) {
    delete metadata.webNavRelay;
    saveMetadata(dir, metadata);
  }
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
