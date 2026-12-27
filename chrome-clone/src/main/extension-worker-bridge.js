'use strict';

// Bridges extension service-worker API calls (chrome.tabs, windows, downloads,
// storage.session, ...) to the main browser process. Electron's extension
// runtime omits several of these APIs in service workers; this keeps extension
// workers talking to real Rattle Chrome state instead of inert fallbacks.

class ExtensionWorkerBridge {
  constructor(options = {}) {
    this.handlers = options.handlers || {};
    this.installedSessions = new WeakSet();
    this.session = null;
    this.workersByVersion = new Map();
    this.workerByRuntime = new Map();
    this.storageSession = new Map();
    this.debug = process.env.RATTLE_EXT_BRIDGE_DEBUG === '1';
  }

  setHandlers(handlers) {
    this.handlers = handlers || {};
  }

  install(session) {
    if (!session || this.installedSessions.has(session)) return;
    this.installedSessions.add(session);
    this.session = session;
    try {
      session.serviceWorkers.on('running-status-changed', (details) => this.onWorkerStatus(details));
      session.serviceWorkers.on('registration-completed', () => this.scanRunningWorkers());
      this.scanRunningWorkers();
    } catch { /* service worker tracking unavailable */ }
  }

  scanRunningWorkers() {
    if (!this.session) return;
    try {
      const running = this.session.serviceWorkers.getAllRunning();
      for (const versionId of Object.keys(running)) this.attachWorker(Number(versionId));
    } catch { /* ignore */ }
  }

  onWorkerStatus(details) {
    const raw = details && (details.details || details);
    if (!raw) return;
    const versionId = Number(raw.versionId);
    if (!Number.isFinite(versionId)) return;
    if (raw.runningStatus === 'running' || raw.runningStatus === 'starting') this.attachWorker(versionId);
    else if (raw.runningStatus === 'stopped') this.detachWorker(versionId);
  }

  attachWorker(versionId) {
    if (!this.session) return null;
    let worker = null;
    try { worker = this.session.serviceWorkers.getWorkerFromVersionID(versionId); } catch { worker = null; }
    if (!worker) return null;
    const existing = this.workersByVersion.get(versionId);
    if (existing && existing.worker === worker) return existing;
    if (existing) this.detachWorker(versionId);
    const scope = String(worker.scope || '');
    const match = /^chrome-extension:\/\/([^/]+)\//.exec(scope);
    if (!match) return null;
    const runtimeId = match[1];
    const previous = this.workerByRuntime.get(runtimeId);
    if (previous && previous !== existing) this.detachWorker(previous.versionId);
    const state = { versionId, worker, runtimeId, ipcListeners: [] };
    if (this.debug) console.log(`[ext-bridge] ${new Date().toISOString().slice(11, 23)} attached worker ${runtimeId.slice(0, 8)} version=${versionId} scope=${scope.slice(0, 100)}`);
    this.workersByVersion.set(versionId, state);
    this.workerByRuntime.set(runtimeId, state);
    const onRequest = (_event, message) => this.handleRequest(state, message);
    try {
      worker.ipc.on('rattle-ext-api-request', onRequest);
      state.ipcListeners.push(['rattle-ext-api-request', onRequest]);
    } catch { /* ignore */ }
    return state;
  }

  detachWorker(versionId) {
    const state = this.workersByVersion.get(versionId);
    if (!state) return;
    state.detached = true;
    this.workersByVersion.delete(versionId);
    if (this.workerByRuntime.get(state.runtimeId) === state) this.workerByRuntime.delete(state.runtimeId);
    for (const [name, listener] of state.ipcListeners) {
      try { state.worker.ipc.removeListener(name, listener); } catch { /* ignore */ }
    }
    state.ipcListeners.length = 0;
  }

  async handleRequest(state, message) {
    if (state.detached || !message || !Number.isFinite(Number(message.id))) return;
    const id = message.id;
    const method = String(message.method || '');
    const args = Array.isArray(message.args) ? message.args : [];
    const handler = Object.prototype.hasOwnProperty.call(this.handlers, method) ? this.handlers[method] : null;
    if (typeof handler !== 'function') {
      this.respond(state, { id, error: `Unsupported extension API method: ${method}` });
      return;
    }
    const startedAt = Date.now();
    try {
      let result;
      if (method.startsWith('storage.session.')) {
        result = await this.handleSessionStorage(state.runtimeId, method, args);
      } else {
        result = await handler(state.runtimeId, ...args);
      }
      if (this.debug) console.log(`[ext-bridge] ${new Date().toISOString().slice(11, 23)} ${state.runtimeId.slice(0, 8)} ${method} ${Date.now() - startedAt}ms`, JSON.stringify(args).slice(0, 160), '->', JSON.stringify(result === undefined ? null : result).slice(0, 200));
      this.respond(state, { id, result });
    } catch (error) {
      if (this.debug) console.log(`[ext-bridge] ${state.runtimeId.slice(0, 8)} ${method} ERROR`, error && error.message ? error.message : String(error));
      this.respond(state, { id, error: error && error.message ? error.message : String(error) });
    }
  }

  async handleSessionStorage(runtimeId, method, args) {
    let store = this.storageSession.get(runtimeId);
    if (!store) { store = new Map(); this.storageSession.set(runtimeId, store); }
    const action = method.slice('storage.session.'.length);
    if (action === 'get') {
      const keys = args[0];
      const out = {};
      if (keys == null) {
        for (const [key, value] of store) out[key] = value;
        return out;
      }
      if (typeof keys === 'string') {
        if (store.has(keys)) out[keys] = store.get(keys);
        return out;
      }
      if (Array.isArray(keys)) {
        for (const key of keys) if (store.has(key)) out[key] = store.get(key);
        return out;
      }
      if (typeof keys === 'object') {
        for (const [key, fallback] of Object.entries(keys)) out[key] = store.has(key) ? store.get(key) : fallback;
      }
      return out;
    }
    if (action === 'set') {
      const items = args[0];
      if (items && typeof items === 'object') {
        for (const [key, value] of Object.entries(items)) store.set(key, value);
      }
      return undefined;
    }
    if (action === 'remove') {
      const list = Array.isArray(args[0]) ? args[0] : [args[0]];
      for (const key of list) store.delete(key);
      return undefined;
    }
    if (action === 'clear') {
      store.clear();
      return undefined;
    }
    if (action === 'getBytesInUse') {
      let bytes = 0;
      try { bytes = JSON.stringify([...store]).length; } catch { /* ignore */ }
      return bytes;
    }
    throw new Error(`Unsupported storage.session method: ${action}`);
  }

  respond(state, payload) {
    if (state.detached) return;
    try { state.worker.send('rattle-ext-api-response', payload); } catch { /* worker gone */ }
  }

  broadcast(channel, ...args) {
    this.broadcastFiltered(channel, null, ...args);
  }

  broadcastFiltered(channel, predicate, ...args) {
    const seen = new Set();
    for (const state of this.workersByVersion.values()) {
      if (seen.has(state.worker)) continue;
      if (typeof predicate === 'function' && !predicate(state.runtimeId)) continue;
      seen.add(state.worker);
      try { state.worker.send('rattle-ext-event', { channel, args }); } catch { /* worker gone */ }
    }
  }

  sendToExtension(runtimeId, channel, ...args) {
    const state = this.workerByRuntime.get(String(runtimeId || ''));
    if (!state) return false;
    try { state.worker.send('rattle-ext-event', { channel, args }); return true; } catch { return false; }
  }

  clearRuntimeState(runtimeId) {
    const id = String(runtimeId || '');
    for (const [versionId, state] of [...this.workersByVersion]) {
      if (state.runtimeId === id) this.detachWorker(versionId);
    }
    const current = this.workerByRuntime.get(id);
    if (current) this.detachWorker(current.versionId);
    this.workerByRuntime.delete(id);
    this.storageSession.delete(id);
  }
}

module.exports = { ExtensionWorkerBridge };
