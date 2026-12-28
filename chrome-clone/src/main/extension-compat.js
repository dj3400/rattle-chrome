'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { webNavigationEventFilterMatches } = require('./web-navigation-filter');

const SHIM_FILES = {
  'rattle-sw-shim.js': `/* Rattle extension compatibility shim */
(function () {
  const chromeApi = (typeof chrome !== 'undefined') ? chrome : (globalThis.chrome = {});
  const webNavigationEventFilterMatches = ${webNavigationEventFilterMatches.toString()};
  const makeEvent = (filterMatcher, onEmit) => {
    const listeners = new Set();
    const filters = new Map();
    const api = {
      addListener (fn, filter) {
        if (typeof fn !== 'function') return;
        if (!listeners.has(fn)) {
          listeners.add(fn);
          filters.set(fn, filter);
        }
      },
      removeListener (fn) { listeners.delete(fn); filters.delete(fn); },
      hasListener (fn) { return listeners.has(fn); },
      _emit (...args) {
        if (typeof onEmit === 'function') {
          try { onEmit(...args); } catch (error) { console.error('[rattle-compat] event tracking failed:', error); }
        }
        for (const fn of [...listeners]) {
          const filter = filters.get(fn);
          if (filterMatcher && filter && !filterMatcher(filter, ...args)) continue;
          try { fn(...args); } catch (error) { console.error('[rattle-compat]', error); }
        }
      },
      _listeners: listeners,
    };
    return api;
  };

  // Keep only frame details supplied by the navigation relay. Electron does
  // not expose Chromium's process IDs or document UUIDs, so do not invent them.
  const webNavigationFrames = new Map();
  const webNavigationFrameKey = (tabId, frameId) => String(tabId) + ':' + String(frameId);
  const trackWebNavigationFrame = (name, details) => {
    if (!details || typeof details.tabId !== 'number' || typeof details.frameId !== 'number') return;
    const key = webNavigationFrameKey(details.tabId, details.frameId);
    if (name === 'onCommitted' && details.frameId === 0) {
      const prefix = String(details.tabId) + ':';
      for (const existing of [...webNavigationFrames.keys()]) {
        if (existing.startsWith(prefix)) webNavigationFrames.delete(existing);
      }
    }
    if (name === 'onBeforeNavigate' || name === 'onCreatedNavigationTarget') return;
    const previous = webNavigationFrames.get(key) || {};
    const next = { ...previous, ...details, errorOccurred: name === 'onErrorOccurred' };
    webNavigationFrames.set(key, next);
  };
  const webNavigationEvent = (name) => makeEvent(
    webNavigationEventFilterMatches,
    (details) => trackWebNavigationFrame(name, details),
  );
  const webNavigationResponse = (value, callback) => {
    if (typeof callback === 'function') {
      setTimeout(() => {
        try { callback(value); } catch (error) { console.error('[rattle-compat] frame callback failed:', error); }
      }, 0);
      return undefined;
    }
    return Promise.resolve(value);
  };
  const getWebNavigationFrame = (details, callback) => {
    const query = details && typeof details === 'object' ? details : {};
    const hasTab = typeof query.tabId === 'number';
    const hasFrame = typeof query.frameId === 'number';
    const hasDocument = query.documentId !== undefined;
    if (!hasTab && !hasFrame && !hasDocument) return webNavigationResponse(null, callback);
    let frames = [...webNavigationFrames.values()];
    if (hasTab) frames = frames.filter((item) => item.tabId === query.tabId);
    if (hasFrame) frames = frames.filter((item) => item.frameId === query.frameId);
    else if (hasTab && !hasDocument) frames = frames.filter((item) => item.frameId === 0);
    if (hasDocument) frames = frames.filter((item) => item.documentId === query.documentId);
    const frame = frames[0] || null;
    return webNavigationResponse(frame ? { ...frame } : null, callback);
  };
  const getAllWebNavigationFrames = (details, callback) => {
    const tabId = details && details.tabId;
    if (typeof tabId !== 'number') return webNavigationResponse([], callback);
    const frames = [...webNavigationFrames.values()]
      .filter((item) => item.tabId === tabId)
      .sort((a, b) => a.frameId - b.frameId)
      .map((item) => ({ ...item }));
    return webNavigationResponse(frames, callback);
  };

  // Content <-> service-worker message bus. Electron delivers runtime.sendMessage
  // from a content script to the worker, but async sendResponse()/promise
  // replies never reach the content script, so extension requests such as
  // AdGuard's GetCosmeticData hang forever. chrome.runtime.connect ports do
  // support two-way messaging, so content scripts route sendMessage() through
  // a private port handled here and dispatched to the extension's own
  // onMessage listeners (with the real MessageSender from port.sender).
  const rattleInternalMessageListeners = new Set();
  const rattleExtensionMessageListeners = new Set();
  let rattlePendingNavCount = 0;
  const rattleNavWaiters = new Set();
  const settleRattleNav = () => {
    rattlePendingNavCount = Math.max(0, rattlePendingNavCount - 1);
    if (rattlePendingNavCount === 0) {
      for (const fn of [...rattleNavWaiters]) { try { fn(); } catch {} }
      rattleNavWaiters.clear();
    }
  };
  const waitForRattleNav = () => (rattlePendingNavCount === 0 ? Promise.resolve() : new Promise((resolve) => { rattleNavWaiters.add(resolve); }));
  const addRattleInternalListener = (fn) => {
    if (typeof fn === 'function') rattleInternalMessageListeners.add(fn);
  };
  try {
    const nativeOnMessage = chromeApi.runtime && chromeApi.runtime.onMessage ? chromeApi.runtime.onMessage : null;
    const nativeOnConnect = chromeApi.runtime && chromeApi.runtime.onConnect ? chromeApi.runtime.onConnect : null;
    const rattleOnConnectListeners = new Set();
    if (chromeApi.runtime && nativeOnMessage) {
      const wrappedOnMessage = {
        addListener (fn) {
          if (typeof fn !== 'function') return;
          rattleExtensionMessageListeners.add(fn);
          try { if (typeof nativeOnMessage.addListener === 'function') nativeOnMessage.addListener(fn); } catch {}
        },
        removeListener (fn) {
          rattleExtensionMessageListeners.delete(fn);
          try { if (typeof nativeOnMessage.removeListener === 'function') nativeOnMessage.removeListener(fn); } catch {}
        },
        hasListener (fn) { return rattleExtensionMessageListeners.has(fn); },
        _listeners: rattleExtensionMessageListeners,
      };
      try { chromeApi.runtime.onMessage = wrappedOnMessage; } catch {}
    }
    if (chromeApi.runtime && nativeOnConnect) {
      const wrappedOnConnect = {
        addListener (fn) { if (typeof fn === 'function') rattleOnConnectListeners.add(fn); },
        removeListener (fn) { rattleOnConnectListeners.delete(fn); },
        hasListener (fn) { return rattleOnConnectListeners.has(fn); },
        _listeners: rattleOnConnectListeners,
      };
      try { chromeApi.runtime.onConnect = wrappedOnConnect; } catch {}
      try {
        nativeOnConnect.addListener((port) => {
          try {
            if (!port) return;
            if (port.name === '__rattle_msg_port') {
              if (!port.onMessage) return;
              port.onMessage.addListener((req) => {
                try {
                  if (!req || req.__rattlePortMsg !== 1) return;
                  const msg = req.message;
                  const isInternal = msg && typeof msg === 'object' && typeof msg.__rattleCompat === 'string';
                  let sender = port.sender && typeof port.sender === 'object' ? port.sender : {};
                  if (!sender.url && req.url) sender = Object.assign({}, sender, { url: req.url });
                  if (!sender.tab || !sender.tab.id) {
                    const fallbackTab = req.sender && req.sender.tab ? req.sender.tab : null;
                    if (fallbackTab) sender = Object.assign({}, sender, { tab: fallbackTab });
                  }
                  if (typeof sender.frameId !== 'number' && req.frameId != null) sender = Object.assign({}, sender, { frameId: Number(req.frameId) || 0 });
                  let settled = false;
                  const reply = (ok, response, error) => {
                    if (settled) return;
                    settled = true;
                    try { port.postMessage({ __rattlePortResp: 1, id: req.id, ok: Boolean(ok), response: ok ? response : undefined, error: ok ? undefined : String(error || 'message failed') }); } catch {}
                  };
                  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
                  const dispatchOnce = (listeners) => new Promise((resolve) => {
                    let done = false;
                    let pending = 0;
                    const finish = (responded, value) => {
                      if (done) return;
                      done = true;
                      resolve({ responded, value });
                    };
                    const idle = () => { if (!done && pending === 0) finish(false, undefined); };
                    for (const fn of [...listeners]) {
                      if (done) break;
                      let result;
                      try { result = fn(msg, sender, (response) => { finish(true, response); }); } catch (error) { continue; }
                      if (result === true) {
                        pending += 1;
                      } else if (result && typeof result.then === 'function') {
                        pending += 1;
                        result.then((value) => {
                          if (value !== undefined) finish(true, value);
                          else { pending = Math.max(0, pending - 1); idle(); }
                        }, () => { pending = Math.max(0, pending - 1); idle(); });
                      } else if (result !== undefined) {
                        finish(true, result);
                      }
                    }
                    idle();
                  });
                  const handle = async () => {
                    // Electron ports from content scripts often lack
                    // sender.tab. Blockers key all per-tab state (frame
                    // contexts, cosmetic data) off sender.tab.id and bail
                    // when it is missing, so resolve the tab by URL here.
                    if ((!sender.tab || !sender.tab.id) && sender.url) {
                      try {
                        const allTabs = await invokeFallback('tabs.query', [{}], []);
                        const hit = Array.isArray(allTabs) ? allTabs.find((t) => t && t.url === sender.url) : null;
                        if (hit && hit.id != null) sender = Object.assign({}, sender, { tab: { id: hit.id, url: hit.url } });
                      } catch {}
                    }
                    if (isInternal) {
                      if (!rattleInternalMessageListeners.size) { reply(false, undefined, 'Could not establish connection. Receiving end does not exist.'); return; }
                      const info = await dispatchOnce(rattleInternalMessageListeners);
                      reply(true, info.value, null);
                      return;
                    }
                    await waitForRattleNav();
                    let waited = 0;
                    while (!rattleExtensionMessageListeners.size && waited < 10000) {
                      await sleep(50);
                      waited += 50;
                    }
                    if (!rattleExtensionMessageListeners.size) {
                      reply(false, undefined, 'Could not establish connection. Receiving end does not exist.');
                      return;
                    }
                    const isCosmeticQuery = msg && typeof msg === 'object' && msg.handlerName === 'tsWebExtension'
                      && (msg.type === 'getCosmeticData' || msg.type === 'getScriptletData' || msg.type === 'getContentScriptData' || msg.type === 'getCookieRules');
                    let info = await dispatchOnce(rattleExtensionMessageListeners);
                    // The extension worker can register its message listener before
                    // its filter engine finishes initializing (AdGuard answers
                    // undefined until started). Retry cosmetic queries briefly.
                    if (isCosmeticQuery && (!info.responded || info.value === undefined)) {
                      for (let attempt = 0; attempt < 80; attempt += 1) {
                        await sleep(100);
                        if (!rattleExtensionMessageListeners.size) continue;
                        const again = await dispatchOnce(rattleExtensionMessageListeners);
                        if (again.responded && again.value !== undefined) { info = again; break; }
                      }
                    }
                    reply(true, info.value, null);
                  };
                  handle().catch((error) => reply(false, undefined, error && error.message ? error.message : String(error)));
                } catch (error) {
                  try { port.postMessage({ __rattlePortResp: 1, id: req && req.id, ok: false, error: String(error && error.message ? error.message : error) }); } catch {}
                }
              });
              return;
            }
            for (const fn of [...rattleOnConnectListeners]) {
              try { fn(port); } catch (error) { console.error('[rattle-compat]', error); }
            }
          } catch {}
        });
      } catch {}
    }
  } catch {}

  // Service-worker preloads expose the bridge through Electron's
  // contextBridge. Depending on the Chromium version the isolated-world
  // global is the worker global itself or a separate preload global, so also
  // accept the preload IPC path via a tiny request/response shim when present.
  const extBridge = (() => {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.__rattleExtBridge) return globalThis.__rattleExtBridge;
    } catch {}
    try {
      if (typeof self !== 'undefined' && self.__rattleExtBridge) return self.__rattleExtBridge;
    } catch {}
    return null;
  })();
  const invokeFallback = (method, args, fallback) => {
    if (!extBridge) return Promise.resolve(fallback);
    try { return extBridge.invoke(method, ...args).catch(() => fallback); }
    catch { return Promise.resolve(fallback); }
  };
  const invokeCall = (method, args, callback, fallback, preserveErrors = false) => {
    let promise;
    if (preserveErrors && extBridge) {
      try { promise = extBridge.invoke(method, ...args); }
      catch (error) { promise = Promise.reject(error); }
    } else {
      promise = invokeFallback(method, args, fallback);
    }
    if (typeof callback === 'function') {
      promise.then((value) => {
        try { callback(value); } catch (error) { console.error('[rattle-compat] callback failed:', method, error); }
      }, () => {});
      return undefined;
    }
    return promise;
  };
  const bridgeEvent = (eventName) => {
    const event = makeEvent();
    if (extBridge) {
      try { extBridge.on(eventName, (...args) => event._emit(...args)); } catch {}
    }
    return event;
  };

  // webNavigation (missing in Electron for extensions)
  if (!chromeApi.webNavigation) {
    chromeApi.webNavigation = {
      onCommitted: webNavigationEvent('onCommitted'),
      onCompleted: webNavigationEvent('onCompleted'),
      onDOMContentLoaded: webNavigationEvent('onDOMContentLoaded'),
      onBeforeNavigate: webNavigationEvent('onBeforeNavigate'),
      onHistoryStateUpdated: webNavigationEvent('onHistoryStateUpdated'),
      onErrorOccurred: webNavigationEvent('onErrorOccurred'),
      onReferenceFragmentUpdated: webNavigationEvent('onReferenceFragmentUpdated'),
      onCreatedNavigationTarget: webNavigationEvent('onCreatedNavigationTarget'),
      getFrame: getWebNavigationFrame,
      getAllFrames: getAllWebNavigationFrames,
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

  // scripting: bridge to the real tab webContents when the worker bridge is
  // available (Electron's native scripting API does not know Rattle's tab ids),
  // otherwise keep native or safe async stubs. Registered content scripts are
  // kept in-memory and injected on navigation from the main process.
  if (!chromeApi.scripting) {
    chromeApi.scripting = {
      executeScript (details, callback) { if (typeof callback === 'function') setTimeout(() => callback([]), 0); return Promise.resolve([]); },
      insertCSS (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      removeCSS (details, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      getRegisteredContentScripts (filter, callback) {
        const cb = typeof filter === 'function' ? filter : callback;
        if (typeof cb === 'function') { setTimeout(() => cb([]), 0); return undefined; }
        return Promise.resolve([]);
      },
      registerContentScripts (scripts, callback) {
        if (typeof callback === 'function') { setTimeout(callback, 0); return undefined; }
        return Promise.resolve();
      },
      unregisterContentScripts (filter, callback) {
        if (typeof callback === 'function') { setTimeout(callback, 0); return undefined; }
        return Promise.resolve();
      },
      updateContentScripts (scripts, callback) {
        if (typeof callback === 'function') { setTimeout(callback, 0); return undefined; }
        return Promise.resolve();
      },
    };
  }
  if (extBridge && chromeApi.scripting) {
    const scriptingApi = chromeApi.scripting;
    const serializeInjection = (details) => {
      const src = { target: (details && details.target) || {} };
      if (!details || typeof details !== 'object') return src;
      if (typeof details.css === 'string') src.css = details.css;
      if (Array.isArray(details.files)) src.files = details.files.slice();
      if (typeof details.func === 'function') src.funcSource = String(details.func);
      if (Array.isArray(details.args)) {
        try { src.args = JSON.parse(JSON.stringify(details.args)); } catch { src.args = []; }
      }
      if (details.world) src.world = details.world;
      if (typeof details.injectImmediately === 'boolean') src.injectImmediately = details.injectImmediately;
      return src;
    };
    try {
      scriptingApi.executeScript = function (details, callback) {
        return invokeCall('scripting.executeScript', [serializeInjection(details)], callback, [], true);
      };
      scriptingApi.insertCSS = function (details, callback) {
        return invokeCall('scripting.insertCSS', [serializeInjection(details)], callback, undefined, true);
      };
      scriptingApi.removeCSS = function (details, callback) {
        return invokeCall('scripting.removeCSS', [serializeInjection(details)], callback, undefined, true);
      };
      scriptingApi.getRegisteredContentScripts = function (filter, callback) {
        let f = filter;
        let cb = callback;
        if (typeof filter === 'function') { cb = filter; f = {}; }
        return invokeCall('scripting.getRegisteredContentScripts', [f || {}], cb, []);
      };
      scriptingApi.registerContentScripts = function (scripts, callback) {
        return invokeCall('scripting.registerContentScripts', [Array.isArray(scripts) ? scripts : []], callback, undefined);
      };
      scriptingApi.unregisterContentScripts = function (filter, callback) {
        let f = filter;
        let cb = callback;
        if (typeof filter === 'function') { cb = filter; f = {}; }
        return invokeCall('scripting.unregisterContentScripts', [f || {}], cb, undefined);
      };
      scriptingApi.updateContentScripts = function (scripts, callback) {
        return invokeCall('scripting.updateContentScripts', [Array.isArray(scripts) ? scripts : []], callback, undefined);
      };
    } catch { /* keep native scripting */ }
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
    const alarms = new Map();
    const onAlarm = makeEvent();
    const scheduleAlarm = (name, info) => {
      const existing = alarms.get(name);
      if (existing && existing._timer) clearTimeout(existing._timer);
      const infoObj = info || {};
      let delayMs = 60000;
      if (typeof infoObj.when === 'number') delayMs = Math.max(0, infoObj.when - Date.now());
      else if (typeof infoObj.delayInMinutes === 'number') delayMs = Math.max(0, infoObj.delayInMinutes) * 60000;
      const period = typeof infoObj.periodInMinutes === 'number' && infoObj.periodInMinutes > 0 ? infoObj.periodInMinutes : undefined;
      const alarm = { name, scheduledTime: Date.now() + delayMs, periodInMinutes: period };
      const fire = (current) => {
        if (alarms.get(name) !== current) return;
        try { onAlarm._emit({ name, scheduledTime: current.scheduledTime, periodInMinutes: current.periodInMinutes }); } catch {}
        if (current.periodInMinutes) {
          const next = { name, scheduledTime: Date.now() + current.periodInMinutes * 60000, periodInMinutes: current.periodInMinutes };
          alarms.set(name, next);
          next._timer = setTimeout(() => fire(next), current.periodInMinutes * 60000);
        } else {
          alarms.delete(name);
        }
      };
      alarm._timer = setTimeout(() => fire(alarm), delayMs);
      alarms.set(name, alarm);
    };
    const publicAlarm = (alarm) => ({ name: alarm.name, scheduledTime: alarm.scheduledTime, periodInMinutes: alarm.periodInMinutes });
    const finishAlarm = (callback, value) => {
      if (typeof callback === 'function') { setTimeout(() => { try { callback(value); } catch {} }, 0); return undefined; }
      return Promise.resolve(value);
    };
    chromeApi.alarms = {
      create (nameOrInfo, maybeInfo, callback) {
        const hasName = typeof nameOrInfo === 'string';
        const name = hasName ? nameOrInfo : '';
        const info = hasName ? (maybeInfo || {}) : (nameOrInfo || {});
        const cb = hasName ? callback : maybeInfo;
        scheduleAlarm(name, info);
        return finishAlarm(cb, undefined);
      },
      clear (name, callback) {
        const existing = alarms.get(name);
        if (existing && existing._timer) clearTimeout(existing._timer);
        const existed = alarms.delete(name);
        return finishAlarm(callback, existed);
      },
      clearAll (callback) {
        let existed = false;
        for (const alarm of alarms.values()) { existed = true; if (alarm._timer) clearTimeout(alarm._timer); }
        alarms.clear();
        return finishAlarm(callback, existed);
      },
      get (name, callback) {
        const alarm = alarms.get(name);
        return finishAlarm(callback, alarm ? publicAlarm(alarm) : undefined);
      },
      getAll (callback) {
        return finishAlarm(callback, [...alarms.values()].map(publicAlarm));
      },
      onAlarm,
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
          if (extBridge) return invokeCall('storage.session.get', [keys], callback, {});
          const result = pickKeys(keys);
          if (typeof callback === 'function') { setTimeout(() => callback(result), 0); return undefined; }
          return Promise.resolve(result);
        },
        set (items, callback) {
          if (extBridge) return invokeCall('storage.session.set', [items], callback, undefined);
          if (items && typeof items === 'object') Object.assign(sessionStore, items);
          if (typeof callback === 'function') { setTimeout(callback, 0); return undefined; }
          return Promise.resolve();
        },
        remove (keys, callback) {
          if (extBridge) return invokeCall('storage.session.remove', [keys], callback, undefined);
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete sessionStore[key];
          if (typeof callback === 'function') { setTimeout(callback, 0); return undefined; }
          return Promise.resolve();
        },
        clear (callback) {
          if (extBridge) return invokeCall('storage.session.clear', [], callback, undefined);
          for (const key of Object.keys(sessionStore)) delete sessionStore[key];
          if (typeof callback === 'function') { setTimeout(callback, 0); return undefined; }
          return Promise.resolve();
        },
        getBytesInUse (keys, callback) {
          if (extBridge) return invokeCall('storage.session.getBytesInUse', [keys], callback, 0);
          const bytes = JSON.stringify(pickKeys(keys)).length;
          if (typeof callback === 'function') { setTimeout(() => callback(bytes), 0); return undefined; }
          return Promise.resolve(bytes);
        },
      };
    } catch { /* keep native session storage */ }
  }

  // tabs: Electron omits chrome.tabs in extension service workers. Bridge the
  // real Rattle tab model when the main-process bridge is available, with safe
  // local fallbacks otherwise.
  if (!chromeApi.tabs) chromeApi.tabs = {};
  {
    const tabsApi = chromeApi.tabs;
    const fallbackTab = (properties) => ({
      id: -1, index: 0, windowId: 1, active: true, highlighted: true, pinned: false,
      url: properties && properties.url, title: properties && properties.url, status: 'complete', groupId: -1,
    });
    tabsApi.query = function (queryInfo, callback) {
      let query = {};
      let cb = callback;
      if (typeof queryInfo === 'function') cb = queryInfo;
      else if (queryInfo && typeof queryInfo === 'object') query = queryInfo;
      return invokeCall('tabs.query', [query], cb, []);
    };
    tabsApi.get = function (tabId, callback) {
      return invokeCall('tabs.get', [tabId], callback, undefined);
    };
    tabsApi.getCurrent = function (callback) {
      return invokeCall('tabs.getCurrent', [], callback, undefined);
    };
    tabsApi.create = function (properties, callback) {
      return invokeCall('tabs.create', [properties || {}], callback, fallbackTab(properties));
    };
    tabsApi.update = function (tabId, updateProperties, callback) {
      return invokeCall('tabs.update', [tabId, updateProperties || {}], callback, undefined);
    };
    tabsApi.remove = function (tabIds, callback) {
      return invokeCall('tabs.remove', [tabIds], callback, undefined);
    };
    tabsApi.reload = function (tabId, reloadProperties, callback) {
      let props = {};
      let cb = callback;
      if (typeof reloadProperties === 'function') cb = reloadProperties;
      else if (reloadProperties && typeof reloadProperties === 'object') props = reloadProperties;
      return invokeCall('tabs.reload', [tabId, props], cb, undefined);
    };
    tabsApi.goBack = function (tabId, callback) {
      return invokeCall('tabs.goBack', [tabId], callback, undefined);
    };
    tabsApi.goForward = function (tabId, callback) {
      return invokeCall('tabs.goForward', [tabId], callback, undefined);
    };
    tabsApi.duplicate = function (tabId, callback) {
      return invokeCall('tabs.duplicate', [tabId], callback, fallbackTab({}));
    };
    tabsApi.highlight = function (highlightInfo, callback) {
      return invokeCall('tabs.highlight', [highlightInfo || {}], callback, undefined);
    };
    tabsApi.move = function (tabIds, moveProperties, callback) {
      return invokeCall('tabs.move', [tabIds, moveProperties || {}], callback, undefined);
    };
    tabsApi.discard = function (tabId, callback) {
      return invokeCall('tabs.discard', [tabId], callback, undefined);
    };
    tabsApi.captureVisibleTab = function (windowId, options, callback) {
      let window = windowId;
      let opts = options;
      let cb = callback;
      if (typeof windowId === 'function') {
        cb = windowId;
        window = undefined;
        opts = {};
      } else if (windowId && typeof windowId === 'object') {
        cb = typeof options === 'function' ? options : callback;
        opts = windowId;
        window = undefined;
      } else if (typeof options === 'function') {
        cb = options;
        opts = {};
      }
      return invokeCall('tabs.captureVisibleTab', [window, opts || {}], cb, undefined, true);
    };
    for (const [method, value] of [['sendMessage', undefined], ['executeScript', undefined], ['insertCSS', undefined], ['removeCSS', undefined]]) {
      if (typeof tabsApi[method] !== 'function') {
        tabsApi[method] = function (arg1, arg2, callback) {
          const cb = typeof arg2 === 'function' ? arg2 : callback;
          if (typeof cb === 'function') { setTimeout(() => cb(value), 0); return undefined; }
          return Promise.resolve(value);
        };
      }
    }
    if (typeof tabsApi.connect !== 'function') {
      tabsApi.connect = function () {
        return { name: '', postMessage () {}, disconnect () {}, onMessage: makeEvent(), onDisconnect: makeEvent() };
      };
    }
    for (const eventName of ['onCreated', 'onUpdated', 'onRemoved', 'onActivated', 'onMoved', 'onDetached', 'onAttached', 'onHighlighted', 'onReplaced', 'onZoomChange']) {
      try { tabsApi[eventName] = bridgeEvent('tabs.' + eventName); } catch {
        if (!tabsApi[eventName]) tabsApi[eventName] = makeEvent();
      }
    }
  }

  // windows
  if (!chromeApi.windows) chromeApi.windows = {};
  {
    const windowsApi = chromeApi.windows;
    windowsApi.getAll = function (query, callback) {
      let q = {};
      let cb = callback;
      if (typeof query === 'function') cb = query;
      else if (query && typeof query === 'object') q = query;
      return invokeCall('windows.getAll', [q], cb, []);
    };
    windowsApi.get = function (windowId, query, callback) {
      let q = {};
      let cb = callback;
      if (typeof query === 'function') cb = query;
      else if (query && typeof query === 'object') q = query;
      return invokeCall('windows.get', [windowId, q], cb, undefined);
    };
    windowsApi.getCurrent = function (query, callback) {
      let q = {};
      let cb = callback;
      if (typeof query === 'function') cb = query;
      else if (query && typeof query === 'object') q = query;
      return invokeCall('windows.getCurrent', [q], cb, undefined);
    };
    windowsApi.getLastFocused = function (query, callback) {
      let q = {};
      let cb = callback;
      if (typeof query === 'function') cb = query;
      else if (query && typeof query === 'object') q = query;
      return invokeCall('windows.getLastFocused', [q], cb, undefined);
    };
    windowsApi.create = function (createData, callback) {
      return invokeCall('windows.create', [createData || {}], callback, undefined);
    };
    windowsApi.update = function (windowId, updateInfo, callback) {
      return invokeCall('windows.update', [windowId, updateInfo || {}], callback, undefined);
    };
    windowsApi.remove = function (windowId, callback) {
      return invokeCall('windows.remove', [windowId], callback, undefined);
    };
    for (const eventName of ['onCreated', 'onRemoved', 'onFocusChanged', 'onBoundsChanged']) {
      try { windowsApi[eventName] = bridgeEvent('windows.' + eventName); } catch {
        if (!windowsApi[eventName]) windowsApi[eventName] = makeEvent();
      }
    }
  }

  // downloads: Electron omits the extension downloads API in service workers.
  if (!chromeApi.downloads) chromeApi.downloads = {};
  {
    const downloadsApi = chromeApi.downloads;
    downloadsApi.download = function (options, callback) { return invokeCall('downloads.download', [options || {}], callback, undefined); };
    downloadsApi.search = function (query, callback) {
      let q = {};
      let cb = callback;
      if (typeof query === 'function') cb = query;
      else if (query && typeof query === 'object') q = query;
      return invokeCall('downloads.search', [q], cb, []);
    };
    downloadsApi.cancel = function (id, callback) { return invokeCall('downloads.cancel', [id], callback, undefined); };
    downloadsApi.pause = function (id, callback) { return invokeCall('downloads.pause', [id], callback, undefined); };
    downloadsApi.resume = function (id, callback) { return invokeCall('downloads.resume', [id], callback, undefined); };
    downloadsApi.erase = function (query, callback) { return invokeCall('downloads.erase', [query || {}], callback, []); };
    downloadsApi.show = function (id, callback) { return invokeCall('downloads.show', [id], callback, undefined); };
    downloadsApi.open = function (id, callback) { return invokeCall('downloads.open', [id], callback, undefined); };
    downloadsApi.removeFile = function (id, callback) { return invokeCall('downloads.removeFile', [id], callback, undefined); };
    downloadsApi.acceptDanger = function (id, callback) { return invokeCall('downloads.acceptDanger', [id], callback, undefined); };
    downloadsApi.setShelfEnabled = function (enabled) { invokeFallback('downloads.setShelfEnabled', [enabled], undefined); };
    downloadsApi.getFileIcon = function (id, options, callback) {
      let opts = {};
      let cb = callback;
      if (typeof options === 'function') cb = options;
      else if (options && typeof options === 'object') opts = options;
      return invokeCall('downloads.getFileIcon', [id, opts], cb, '');
    };
    for (const eventName of ['onCreated', 'onChanged', 'onErased', 'onDeterminingFilename']) {
      try { downloadsApi[eventName] = bridgeEvent('downloads.' + eventName); } catch {
        if (!downloadsApi[eventName]) downloadsApi[eventName] = makeEvent();
      }
    }
  }

  const cookieManifest = (() => {
    try { return chromeApi.runtime && typeof chromeApi.runtime.getManifest === 'function' ? chromeApi.runtime.getManifest() : null; }
    catch { return null; }
  })();
  const cookiesApi = chromeApi.cookies || {};
  const rattleDeclaredPermissions = typeof globalThis !== 'undefined' && Array.isArray(globalThis.__rattleDeclaredPermissions)
    ? globalThis.__rattleDeclaredPermissions : [];
  const cookiePermissions = new Set([
    ...(cookieManifest && Array.isArray(cookieManifest.permissions) ? cookieManifest.permissions : []),
    ...rattleDeclaredPermissions,
  ]);
  const downloadPermissions = new Set([
    ...(cookieManifest && Array.isArray(cookieManifest.permissions) ? cookieManifest.permissions : []),
    ...rattleDeclaredPermissions,
  ]);
  const scriptingPermissions = new Set([
    ...(cookieManifest && Array.isArray(cookieManifest.permissions) ? cookieManifest.permissions : []),
    ...rattleDeclaredPermissions,
  ]);
  if (extBridge && (!cookieManifest || !scriptingPermissions.has('scripting'))) {
    try { chromeApi.scripting = undefined; } catch {}
  }
  if (extBridge && (!cookieManifest || !downloadPermissions.has('downloads'))) {
    try { chromeApi.downloads = undefined; } catch {}
  }
  if (extBridge && (!cookieManifest || !cookiePermissions.has('webNavigation'))) {
    try { chromeApi.webNavigation = undefined; } catch {}
  }
  if (extBridge && (!cookieManifest || !cookiePermissions.has('cookies'))) {
    try { chromeApi.cookies = undefined; } catch {}
  } else if (extBridge) {
    cookiesApi.get = (details, callback) => invokeCall('cookies.get', [details], callback, null, true);
    cookiesApi.getAll = (details, callback) => invokeCall('cookies.getAll', [details], callback, [], true);
    cookiesApi.set = (details, callback) => invokeCall('cookies.set', [details], callback, null, true);
    cookiesApi.remove = (details, callback) => invokeCall('cookies.remove', [details], callback, null, true);
    try { cookiesApi.onChanged = bridgeEvent('cookies.onChanged'); } catch { cookiesApi.onChanged = makeEvent(); }
    chromeApi.cookies = cookiesApi;
  } else if (!chromeApi.cookies) {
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
  if (extBridge && (!cookieManifest || !cookiePermissions.has('notifications'))) {
    try { chromeApi.notifications = undefined; } catch {}
  }

  if (!chromeApi.sidePanel) {
    chromeApi.sidePanel = {
      open (options, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setOptions (options, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      setPanelBehavior (behavior, callback) { if (typeof callback === 'function') setTimeout(callback, 0); return Promise.resolve(); },
      getOptions (options, callback) { if (typeof callback === 'function') setTimeout(() => callback({}), 0); return Promise.resolve({}); },
    };
  }
  if (extBridge && (!cookieManifest || !cookiePermissions.has('sidePanel'))) {
    try { chromeApi.sidePanel = undefined; } catch {}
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
  if (extBridge && (!cookieManifest || !cookiePermissions.has('debugger'))) {
    try { chromeApi.debugger = undefined; } catch {}
  }

  // Relay navigation events from content scripts to the service worker.
  // Content blockers (AdGuard) build their per-tab frame context and cosmetic
  // ruleset in webNavigation.onBeforeNavigate and then apply CSS/scriptlets in
  // onCommitted; emitting only onCommitted left their frame context empty so
  // cosmetic filtering and YouTube scriptlets never ran.
  if (chromeApi.runtime) {
    addRattleInternalListener((message, sender, sendResponse) => {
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
        const hasWebNavListeners = () => {
          const names = ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onHistoryStateUpdated', 'onCompleted'];
          for (const name of names) {
            const ev = webNav[name];
            if (ev && ev._listeners && ev._listeners.size) return true;
          }
          return false;
        };
        rattlePendingNavCount += 1;
        return new Promise((resolve) => {
          let attempts = 0;
          const flush = () => {
            try {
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
              try { globalThis.__rattleLastNav = { kind, tabId: details.tabId, frameId: details.frameId, url: details.url, at: Date.now() }; globalThis.__rattleNavCount = (globalThis.__rattleNavCount || 0) + 1; } catch {}
              // Blockers register webNavigation listeners late (after their
              // filter engines compile). If this first flush raced that
              // registration, their frame context stays empty and cosmetic
              // CSS is never applied. Re-emit the committed pair once the
              // listeners exist; their same-frame dedupe window (100ms)
              // has long passed, so this recalculates cleanly.
              if (kind !== 'history' && kind !== 'completed') {
                setTimeout(() => {
                  try {
                    if (!hasWebNavListeners()) return;
                    const again = { ...details, timeStamp: Date.now() };
                    emit('onBeforeNavigate', again);
                    emit('onCommitted', again);
                  } catch {}
                }, 2000);
              }
            } finally {
              settleRattleNav();
              resolve(undefined);
            }
          };
          const check = () => {
            if (hasWebNavListeners() || attempts >= 240) { flush(); return; }
            attempts += 1;
            setTimeout(check, 50);
          };
          check();
        });
      } catch (error) {
        console.error('[rattle-compat]', error);
      }
      return undefined;
    });
  }

  // Relay chrome.storage calls from content scripts (Electron omits the
  // storage API in content scripts) to the extension's real storage backend.
  if (chromeApi.runtime) {
    addRattleInternalListener((message, sender, sendResponse) => {
      try {
        if (!message || message.__rattleCompat !== 'rattle-storage') return undefined;
        const area = String(message.area || 'local');
        const op = String(message.op || '');
        const store = chromeApi.storage && chromeApi.storage[area];
        if (!store || typeof store[op] !== 'function') {
          try { sendResponse({ ok: false, error: 'storage area unavailable: ' + area }); } catch {}
          return false;
        }
        const args = Array.isArray(message.args) ? message.args : [];
        let result;
        try {
          result = store[op](...args);
        } catch (error) {
          try { sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }); } catch {}
          return false;
        }
        if (result && typeof result.then === 'function') {
          result.then((value) => {
            try { sendResponse({ ok: true, result: value }); } catch {}
          }, (error) => {
            try { sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }); } catch {}
          });
          return true;
        }
        try { sendResponse({ ok: true, result }); } catch {}
        return false;
      } catch (error) {
        try { sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }); } catch {}
        return false;
      }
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
      const runInstallGuard = () => {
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
      };
      setTimeout(() => {
        if (chromeApi.runtime.id) {
          invokeCall('runtime.isRestored', [chromeApi.runtime.id], undefined, false)
            .then((restored) => { if (!restored) runInstallGuard(); });
        } else {
          runInstallGuard();
        }
      }, 120);
    } catch {}
  }

  // declarativeNetRequest: Electron exposes the API but does not enforce rules.
  // Notify the main-process DNR engine whenever rules change so it can refresh
  // its compiled snapshot (the actual rules live in Electron's extension store).
  if (chromeApi.declarativeNetRequest) {
    const dnrBridge = globalThis.__rattleDnrBridge || null;
    // Cache the last state provider result for this worker. Heavily bundled
    // blockers expose 10k+ dynamic rules (10+ MB); re-reading and serializing
    // them on every refresh request blocked the main process and extension
    // worker during page loads. The cache is invalidated by the wrapped rule
    // update methods below.
    let dnrStateCache = null;
    let dnrMetaCache = null;
    const notifyDnr = (kind, detail) => {
      dnrStateCache = null;
      dnrMetaCache = null;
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
        const base64UrlBytes = (bytes) => {
          const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
          let out = '';
          for (let i = 0; i < bytes.length; i += 3) {
            const b0 = bytes[i];
            const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
            const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
            const n = (b0 << 16) | (b1 << 8) | b2;
            out += chars[(n >> 18) & 63] + chars[(n >> 12) & 63];
            if (i + 1 < bytes.length) out += chars[(n >> 6) & 63];
            if (i + 2 < bytes.length) out += chars[n & 63];
          }
          return out;
        };
        // SHA-1 over the serialized rules with the same framing as the main
        // process's runtimeRulesFingerprint(). The worker computes it off the
        // browser main thread, so waking a 10k-rule blocker no longer ships
        // 10+ MB of rules to the main process or blocks it while hashing when
        // nothing changed.
        const fingerprintRules = async (kind, rules) => {
          if (!Array.isArray(rules) || rules.length === 0) return '';
          try {
            const subtle = globalThis.crypto && globalThis.crypto.subtle;
            if (!subtle || typeof subtle.digest !== 'function' || typeof TextEncoder !== 'function') return '';
            const payload = JSON.stringify(rules);
            const data = new TextEncoder().encode(kind + ':' + rules.length + ':' + payload);
            const digest = await subtle.digest('SHA-1', data);
            return kind + ':' + rules.length + ':' + base64UrlBytes(new Uint8Array(digest));
          } catch {
            return '';
          }
        };
        dnrBridge.registerStateProvider(async (options) => {
          if (!dnrStateCache) {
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
            dnrStateCache = {
              enabled: Array.isArray(enabled) ? enabled : [],
              dynamicRules: Array.isArray(dynamicRules) ? dynamicRules : [],
              sessionRules: Array.isArray(sessionRules) ? sessionRules : [],
              touched,
              disabledByRuleset,
            };
            dnrMetaCache = null;
          }
          if (options && options.full === true) return dnrStateCache;
          if (!dnrMetaCache) {
            const dynamicFingerprint = await fingerprintRules('dynamic', dnrStateCache.dynamicRules);
            const sessionFingerprint = await fingerprintRules('session', dnrStateCache.sessionRules);
            dnrMetaCache = {
              meta: true,
              enabled: dnrStateCache.enabled,
              disabledByRuleset: dnrStateCache.disabledByRuleset,
              touched: dnrStateCache.touched,
              dynamicCount: dnrStateCache.dynamicRules.length,
              sessionCount: dnrStateCache.sessionRules.length,
              dynamicFingerprint,
              sessionFingerprint,
            };
          }
          return dnrMetaCache;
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
    addRattleInternalListener((message, sender, sendResponse) => {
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

  // In Electron's isolated world chrome.runtime exists but onMessage is
  // often undefined; blockers (AdGuard's MessageHandler.init) call
  // runtime.onMessage.addListener() at startup and die when it is missing.
  try {
    if (!chromeApi.runtime || typeof chromeApi.runtime !== 'object') chromeApi.runtime = {};
    if (!chromeApi.runtime.onMessage || typeof chromeApi.runtime.onMessage.addListener !== 'function') chromeApi.runtime.onMessage = makeEvent();
    if (!chromeApi.runtime.onConnect || typeof chromeApi.runtime.onConnect.addListener !== 'function') chromeApi.runtime.onConnect = makeEvent();
  } catch (e) {}

  // Electron's native runtime.sendMessage from content scripts is one-way
  // (responses never come back). Route it over a runtime.connect port to the
  // service-worker shim, which dispatches to the extension's onMessage
  // listeners and returns their asynchronous sendResponse() result.
  if (chromeApi.runtime && chromeApi.runtime.id && typeof chromeApi.runtime.connect === 'function') {
    try {
      let rattlePort = null;
      let rattleSeq = 0;
      const pendingMessages = new Map();
      const failPending = (message) => {
        for (const entry of [...pendingMessages.values()]) {
          try { entry.fail(new Error(message)); } catch (e) {}
        }
        pendingMessages.clear();
      };
      const openPort = () => {
        let port = null;
        try { port = chromeApi.runtime.connect({ name: '__rattle_msg_port' }); } catch (e) { port = null; }
        if (!port) return null;
        rattlePort = port;
        try {
          port.onMessage.addListener((response) => {
            try {
              if (!response || response.__rattlePortResp !== 1) return;
              const entry = pendingMessages.get(response.id);
              if (!entry) return;
              pendingMessages.delete(response.id);
              if (response.ok) entry.resolve(response.response);
              else entry.fail(new Error(response.error || 'Could not establish connection. Receiving end does not exist.'));
            } catch (e) {}
          });
          port.onDisconnect.addListener(() => {
            try { void chromeApi.runtime.lastError; } catch (e) {}
            if (rattlePort === port) rattlePort = null;
            failPending('Could not establish connection. Receiving end does not exist.');
          });
        } catch (e) {}
        return port;
      };
      // At document_start the extension's service worker may still be booting
      // (Electron does not queue runtime.connect until it is ready). Retry
      // briefly instead of dropping AdGuard's storage/cosmetic/navigation calls.
      const ensurePort = async () => {
        if (rattlePort) return rattlePort;
        for (let attempt = 0; attempt < 120; attempt += 1) {
          if (rattlePort) return rattlePort;
          const port = openPort();
          if (port) return port;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return null;
      };
      const sendThroughPort = (message) => new Promise((resolve, reject) => {
        ensurePort().then((port) => {
          if (!port) { reject(new Error('Could not establish connection. Receiving end does not exist.')); return; }
          const id = ++rattleSeq;
          let timer = null;
          const cleanup = () => { if (timer) { clearTimeout(timer); timer = null; } };
          const entry = {
            resolve: (value) => { cleanup(); if (pendingMessages.get(id) === entry) pendingMessages.delete(id); resolve(value); },
            fail: (error) => { cleanup(); if (pendingMessages.get(id) === entry) pendingMessages.delete(id); reject(error); },
          };
          pendingMessages.set(id, entry);
          timer = setTimeout(() => {
            if (pendingMessages.get(id) === entry) {
              pendingMessages.delete(id);
              cleanup();
              reject(new Error('The message port closed before a response was received.'));
            }
          }, 30000);
          try {
            port.postMessage({ __rattlePortMsg: 1, id, message, url: location.href });
          } catch (error) {
            pendingMessages.delete(id);
            cleanup();
            if (rattlePort === port) rattlePort = null;
            reject(error);
          }
        }).catch(reject);
      });
      const wrappedSendMessage = function (...args) {
        const list = args.slice();
        let callback = null;
        if (list.length && typeof list[list.length - 1] === 'function') callback = list.pop();
        let message;
        if (list.length >= 2 && typeof list[0] === 'string') message = list[1];
        else message = list[0];
        const promise = sendThroughPort(message);
        if (typeof callback === 'function') {
          promise.then((value) => {
            try { delete chromeApi.runtime.lastError; } catch (e) {}
            try { callback(value); } catch (error) { console.error('[rattle-compat]', error); }
          }, (error) => {
            try { chromeApi.runtime.lastError = { message: error && error.message ? error.message : String(error) }; } catch (e) {}
            try { callback(undefined); } catch (e) {}
            try { delete chromeApi.runtime.lastError; } catch (e) {}
          });
          return undefined;
        }
        return promise;
      };
      try { chromeApi.runtime.sendMessage = wrappedSendMessage; } catch (e) {}
    } catch (e) {}
  }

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

  // Electron gives content scripts chrome.runtime but omits chrome.storage.
  // Content scripts of real blockers (AdGuard's cosmetic engine, storage-backed
  // toggles in Dark Mode/others) read storage.local at startup; without this
  // proxy they throw immediately and cosmetic filtering never initializes.
  // Relay storage calls to the service-worker compatibility shim, which has
  // the real extension storage API.
  if (chromeApi.runtime && typeof chromeApi.runtime.sendMessage === 'function' && chromeApi.runtime.id) {
    try {
      const needsStorage = !chromeApi.storage || !chromeApi.storage.local || typeof chromeApi.storage.local.get !== 'function';
      if (needsStorage) {
        const storageRequest = (area, op, args) => new Promise((resolve, reject) => {
          try {
            chromeApi.runtime.sendMessage({ __rattleCompat: 'rattle-storage', area, op, args }, (response) => {
              const lastError = chromeApi.runtime.lastError;
              if (lastError) { reject(new Error(lastError.message || String(lastError))); return; }
              if (!response) { reject(new Error('storage bridge unavailable')); return; }
              if (!response.ok) { reject(new Error(response.error || 'storage error')); return; }
              resolve(response.result);
            });
          } catch (error) { reject(error); }
        });
        const makeArea = (area) => {
          const call = (op, args, callback) => {
            const promise = storageRequest(area, op, args);
            if (typeof callback === 'function') {
              promise.then((value) => { try { callback(value); } catch (error) { console.error('[rattle-compat]', error); } }, (error) => {
                try { chromeApi.runtime.lastError = { message: error && error.message ? error.message : String(error) }; callback(undefined); } catch (e) {}
                try { delete chromeApi.runtime.lastError; } catch (e) {}
              });
              return undefined;
            }
            return promise;
          };
          return {
            get (keys, callback) { return call('get', keys === undefined ? [] : [keys], typeof keys === 'function' ? keys : callback); },
            set (items, callback) { return call('set', [items], callback); },
            remove (keys, callback) { return call('remove', [keys], callback); },
            clear (callback) { return call('clear', [], callback); },
            getBytesInUse (keys, callback) { return call('getBytesInUse', [keys == null ? null : keys], typeof keys === 'function' ? keys : callback); },
          };
        };
        const storageObj = chromeApi.storage && typeof chromeApi.storage === 'object' ? chromeApi.storage : {};
        if (!storageObj.local) storageObj.local = makeArea('local');
        if (!storageObj.sync) storageObj.sync = makeArea('sync');
        if (!storageObj.session) storageObj.session = makeArea('session');
        if (!storageObj.onChanged) storageObj.onChanged = makeEvent();
        try { chromeApi.storage = storageObj; } catch (e) {}
      }
    } catch (e) {}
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

const PERMISSIONS_FILE = 'rattle-permissions.js';
const PERMISSIONS_GLOBAL = '__rattleDeclaredPermissions';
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

function isHostPermission (value) {
  return typeof value === 'string' && (value === '<all_urls>' || /^[a-z][a-z0-9+.-]*:\/\//i.test(value));
}

function readPermissionDetails (dir) {
  const manifest = readManifest(dir);
  const metadata = readMetadata(dir);
  const manifestPermissions = manifest && Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const savedPermissions = metadata && Array.isArray(metadata.declaredPermissions) ? metadata.declaredPermissions : [];
  const legacyPermissions = manifest && Array.isArray(manifest.__rattle_permissions) ? manifest.__rattle_permissions : [];
  const permissions = [...new Set([...manifestPermissions, ...savedPermissions, ...legacyPermissions])];
  const hostPermissions = [...new Set([
    ...(manifest && Array.isArray(manifest.host_permissions) ? manifest.host_permissions : []),
    ...manifestPermissions.filter(isHostPermission),
    ...savedPermissions.filter(isHostPermission),
    ...legacyPermissions.filter(isHostPermission),
  ])];
  return { permissions, hostPermissions };
}

function readDeclaredPermissions (dir) {
  return readPermissionDetails(dir).permissions;
}

function hostPermissionMatches (pattern, url) {
  const text = String(pattern || '');
  const value = String(url || '');
  if (text === '<all_urls>') return /^(https?|file|ftp):/i.test(value);
  const match = /^(\*|https?|file|ftp):\/\/([^/]*)(\/.*)?$/.exec(text);
  if (!match) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (match[1] === '*' ? !['http:', 'https:'].includes(parsed.protocol) : parsed.protocol !== `${match[1]}:`) return false;
  const hostname = parsed.hostname.toLowerCase();
  const patternHost = match[2].toLowerCase();
  let hostMatches = false;
  if (patternHost === '*') hostMatches = true;
  else if (patternHost.startsWith('*.')) {
    const base = patternHost.slice(2);
    hostMatches = hostname === base || hostname.endsWith(`.${base}`);
  } else hostMatches = hostname === patternHost;
  if (!hostMatches) return false;
  const pathPart = match[3] || '/*';
  const escape = (part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  try {
    const pathRegex = new RegExp(`^${pathPart.split('*').map(escape).join('.*')}$`, 'i');
    return pathRegex.test(`${parsed.pathname || '/'}${parsed.search}`);
  } catch { return false; }
}

function cookieDomainUrl (cookie) {
  if (!cookie || typeof cookie.domain !== 'string' || !cookie.domain) return '';
  const domain = cookie.domain.replace(/^\./, '');
  const scheme = cookie.secure ? 'https' : 'http';
  try { return new URL(`${scheme}://${domain}/`).href; } catch { return ''; }
}

function cookieHasHostPermission (hostPermissions, cookie) {
  const url = cookieDomainUrl(cookie);
  if (!url) return false;
  return Array.from(hostPermissions || []).some((pattern) => hostPermissionMatches(pattern, url));
}

function writeDeclaredPermissions (dir, permissions) {
  const source = `/* Rattle extension permission declarations. */\nglobalThis.${PERMISSIONS_GLOBAL} = ${JSON.stringify(permissions)};\n`;
  const file = path.join(dir, PERMISSIONS_FILE);
  try {
    let current = null;
    try { current = fs.readFileSync(file, 'utf8'); } catch { /* missing */ }
    if (current !== source) fs.writeFileSync(file, source, 'utf8');
  } catch { /* best effort; main-process authorization still uses metadata */ }
}

function originalPathFromWrapper (wrapperSource) {
  const generated = (name) => name === PERMISSIONS_FILE || name === 'rattle-sw-shim.js'
    || /^rattle-sw(?:\.[0-9a-f]+)?\.js$/.test(name);
  const moduleMatches = [...wrapperSource.matchAll(/import\s+['"]\.\/([^'"]+)['"]\s*;/g)]
    .map((match) => match[1].replace(/^\.\//, '')).filter((name) => !generated(name));
  if (moduleMatches.length) return moduleMatches[moduleMatches.length - 1];
  const classicMatches = [...wrapperSource.matchAll(/importScripts\(['"]([^'"]+)['"]\);/g)]
    .map((match) => match[1].replace(/^\.\//, '')).filter((name) => !generated(name));
  if (classicMatches.length) return classicMatches[classicMatches.length - 1];
  return null;
}

function prepareExtension (dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const manifest = readManifest(dir);
  if (!manifest || !manifest.manifest_version) return false;
  const metadata = readMetadata(dir);
  let changed = false;
  // Electron/Chromium does not recognize the cookies manifest permission.
  // Preserve Chrome's declaration in compatibility metadata and a generated
  // script, while keeping the native manifest limited to permissions Chromium
  // knows about. The sidecar migrates older __rattle_permissions manifests.
  const declaredPermissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const preservedPermissions = Array.isArray(manifest.__rattle_permissions) ? manifest.__rattle_permissions : [];
  const savedPermissions = Array.isArray(metadata.declaredPermissions) ? metadata.declaredPermissions : [];
  const allDeclaredPermissions = [...new Set([...savedPermissions, ...declaredPermissions, ...preservedPermissions])];
  if (JSON.stringify(metadata.declaredPermissions || []) !== JSON.stringify(allDeclaredPermissions)) {
    metadata.declaredPermissions = allDeclaredPermissions;
    saveMetadata(dir, metadata);
  }
  if (declaredPermissions.includes('cookies')) {
    manifest.permissions = declaredPermissions.filter((permission) => permission !== 'cookies');
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(manifest, '__rattle_permissions')) {
    delete manifest.__rattle_permissions;
    changed = true;
  }
  writeDeclaredPermissions(dir, allDeclaredPermissions);
  writeShimFiles(dir);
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
    const permissionsRel = path.posix.relative(originalDir === '.' ? '.' : originalDir, PERMISSIONS_FILE);
    const shimSpec = shimRel.startsWith('.') ? shimRel : `./${shimRel}`;
    const permissionsSpec = permissionsRel.startsWith('.') ? permissionsRel : `./${permissionsRel}`;
    const originalSpec = `./${path.posix.basename(original)}`;
    const permissionHash = crypto.createHash('sha1').update(JSON.stringify(allDeclaredPermissions)).digest('hex').slice(0, 10);
    const load = (spec) => type === 'module' ? `import '${spec}';` : `importScripts('${spec}');`;
    const wrapper = `${[permissionsSpec, shimSpec, originalSpec].map(load).join('\n')}\n// rattle-shim:${SHIM_FINGERPRINT}:${permissionHash}\n`;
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
    const originalScripts = manifest.background.scripts.filter((entry) => entry !== PERMISSIONS_FILE && entry !== 'rattle-sw-shim.js');
    const nextScripts = [PERMISSIONS_FILE, 'rattle-sw-shim.js', ...originalScripts];
    if (JSON.stringify(nextScripts) !== JSON.stringify(manifest.background.scripts)) {
      manifest.background.scripts = nextScripts;
      changed = true;
    }
  }

  // Background page (best-effort injection)
  if (manifest.background && typeof manifest.background.page === 'string') {
    const pagePath = path.join(dir, manifest.background.page);
    if (fs.existsSync(pagePath)) {
      const html = fs.readFileSync(pagePath, 'utf8');
      const permissionsTag = `<script src="/${PERMISSIONS_FILE}"></script>`;
      const shimTag = '<script src="/rattle-sw-shim.js"></script>';
      let nextHtml = html;
      if (!nextHtml.includes(PERMISSIONS_FILE)) {
        if (nextHtml.includes('rattle-sw-shim.js')) {
          nextHtml = nextHtml.replace(/(<script[^>]*src=["']\/rattle-sw-shim\.js["'][^>]*><\/script>)/i, `${permissionsTag}$1`);
        } else {
          nextHtml = nextHtml.replace(/<head([^>]*)>/i, `<head$1>${permissionsTag}${shimTag}`);
          if (!nextHtml.includes('rattle-sw-shim.js')) nextHtml = `${permissionsTag}${shimTag}` + nextHtml;
        }
        if (!nextHtml.includes(PERMISSIONS_FILE)) nextHtml = permissionsTag + nextHtml;
      }
      if (nextHtml !== html) {
        fs.writeFileSync(pagePath, nextHtml, 'utf8');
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
  readDeclaredPermissions,
  readPermissionDetails,
  hostPermissionMatches,
  cookieDomainUrl,
  cookieHasHostPermission,
  SHIM_FILES,
};
