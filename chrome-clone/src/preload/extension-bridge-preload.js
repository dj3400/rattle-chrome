'use strict';

// Preload injected into extension service workers (and, when loaded in a hidden
// bridge window, extension pages). It bridges the extension's DNR API surface to
// the main-process DNR engine without spawning extra renderer processes for
// MV3 extensions.

const { contextBridge, ipcRenderer } = require('electron');

let stateProvider = null;
let frameIdCounter = 0;
const extApiPending = new Map();
const extApiListeners = new Map();
let extApiSeq = 1;

ipcRenderer.on('rattle-ext-api-response', (_event, message) => {
  if (!message) return;
  const pending = extApiPending.get(message.id);
  if (!pending) return;
  extApiPending.delete(message.id);
  if (message.error) pending.reject(new Error(String(message.error)));
  else pending.resolve(message.result);
});

ipcRenderer.on('rattle-ext-event', (_event, message) => {
  if (!message || !message.channel) return;
  const listeners = extApiListeners.get(message.channel);
  if (!listeners) return;
  const args = Array.isArray(message.args) ? message.args : [];
  for (const listener of [...listeners]) {
    try { listener(...args); } catch { /* extension listener error */ }
  }
});

ipcRenderer.on('rattle-dnr-query', async (_event, payload) => {
  let result = null;
  try {
    if (typeof stateProvider === 'function') {
      result = await stateProvider(payload && payload.options ? payload.options : {});
    }
  } catch (error) {
    result = { error: error && error.message ? error.message : String(error) };
  }
  try {
    ipcRenderer.send('rattle-dnr-response', { id: payload && payload.id, result });
  } catch { /* worker is shutting down */ }
});

contextBridge.exposeInMainWorld('__rattleExtBridge', {
  invoke(method, ...args) {
    return new Promise((resolve, reject) => {
      const id = extApiSeq;
      extApiSeq += 1;
      // Service-worker preloads run in a minimal isolated scope where DOM
      // timer globals are not guaranteed to exist.
      let timer = null;
      const clearTimer = () => {
        if (timer == null) return;
        try { clearTimeout(timer); } catch { /* no timer scope */ }
        timer = null;
      };
      try {
        if (typeof setTimeout === 'function') {
          timer = setTimeout(() => {
            timer = null;
            if (!extApiPending.has(id)) return;
            extApiPending.delete(id);
            reject(new Error(`Extension API bridge timeout: ${method}`));
          }, 10000);
          if (timer && timer.unref) timer.unref();
        }
      } catch { timer = null; }
      extApiPending.set(id, {
        resolve: (value) => { clearTimer(); resolve(value); },
        reject: (error) => { clearTimer(); reject(error); },
      });
      try {
        ipcRenderer.send('rattle-ext-api-request', { id, method: typeof method === 'string' ? method : '', args });
      } catch (error) {
        clearTimer();
        extApiPending.delete(id);
        reject(error);
      }
    });
  },
  on(channel, listener) {
    if (typeof channel !== 'string' || typeof listener !== 'function') return;
    let listeners = extApiListeners.get(channel);
    if (!listeners) { listeners = new Set(); extApiListeners.set(channel, listeners); }
    listeners.add(listener);
  },
  off(channel, listener) {
    const listeners = extApiListeners.get(channel);
    if (listeners) listeners.delete(listener);
  },
});

contextBridge.exposeInMainWorld('__rattleDnrBridge', {
  registerStateProvider(fn) {
    if (typeof fn !== 'function') return;
    stateProvider = fn;
    try { ipcRenderer.send('rattle-dnr-registered'); } catch { /* ignore */ }
  },
  notifyChanged(kind, detail) {
    try {
      ipcRenderer.send('rattle-dnr-changed', typeof kind === 'string' ? kind : '', detail || null);
    } catch { /* ignore */ }
  },
  // Used by the hidden bridge-window fallback (MV2 background pages / external
  // extensions without our service-worker shim).
  notifyDnrChanged(kind, detail) {
    try {
      frameIdCounter += 1;
      ipcRenderer.send('rattle:extension-dnr-changed', {
        kind: typeof kind === 'string' ? kind : '',
        detail: detail || null,
        bridgeFrame: frameIdCounter,
      });
    } catch { /* ignore */ }
  },
});
