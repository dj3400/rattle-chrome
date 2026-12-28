'use strict';

// Main-process enforcement for extension declarativeNetRequest rules.
//
// Electron exposes the chrome.declarativeNetRequest extension API, but its
// network stack does not apply extension DNR rulesets (neither static
// rule_resources nor dynamic/session rules). This engine reads each enabled
// extension's rules (static rule files + runtime dynamic/session rules via a
// service-worker preload bridge), compiles them with dnr-filter.js and enforces
// the result from webRequest.onBeforeRequest.

const fs = require('node:fs');
const path = require('node:path');
const { BrowserWindow, ipcMain, app } = require('electron');
const dnr = require('./dnr-filter');

const DNR_WORKER_PENDING = Symbol('dnrWorkerPending');
const DNR_WORKER_PENDING_WINDOW_MS = 15000;

const DNR_PERMISSIONS = new Set([
  'declarativeNetRequest',
  'declarativeNetRequestWithHostAccess',
  'declarativeNetRequestFeedback',
]);

const DEBUG = process.env.RATTLE_DNR_DEBUG === '1';
const HITCH_DEBUG = process.env.RATTLE_HITCH_DEBUG === '1';

// Compile a ruleset in a worker thread and rebuild the matcher on the main
// thread from the transferred data. Static files are read in the worker; runtime
// rules arrive as JSON-like objects. Both paths keep multi-hundred-ms parse,
// fingerprint and compile work off the browser process.
let dnrCompileWorkerSeq = 0;
function compileRulesetOffThread(workerData, label) {
  // Kill switch for A/B benchmarking and debugging: RATTLE_DNR_MAIN_COMPILE=1
  // forces the legacy sliced main-thread compile path.
  if (process.env.RATTLE_DNR_MAIN_COMPILE === '1') {
    return Promise.reject(new Error('RATTLE_DNR_MAIN_COMPILE=1 forces main-thread compile'));
  }
  const { Worker } = require('node:worker_threads');
  const workerFile = path.join(__dirname, 'dnr-compile-worker.js');
  const id = ++dnrCompileWorkerSeq;
  const tWorkerStart = HITCH_DEBUG ? performance.now() : 0;
  return new Promise((resolve, reject) => {
    let worker;
    let timeout;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { worker.terminate(); } catch { /* ignore */ }
      if (error) reject(error);
      else resolve(value);
    };
    try {
      worker = new Worker(workerFile, { workerData });
    } catch (error) {
      reject(error);
      return;
    }
    timeout = setTimeout(() => finish(new Error(`dnr compile worker ${id} timed out`)), 60000);
    if (timeout.unref) timeout.unref();
    worker.once('message', (message) => {
      if (!message || !message.ok) {
        finish(new Error(message && message.error ? message.error : 'worker compile failed'));
        return;
      }
      try {
        const tDeserialize = HITCH_DEBUG ? performance.now() : 0;
        const compiled = new dnr.CompiledRuleSet(message.options);
        if (HITCH_DEBUG) hitchLogDnr('workerDeserialize', { file: label, deserializeMs: Math.round(performance.now() - tDeserialize), workerTotalMs: Math.round(performance.now() - tWorkerStart) });
        finish(null, { compiled, fingerprint: message.fingerprint || '' });
      } catch (error) {
        finish(error);
      }
    });
    worker.once('error', (error) => finish(error));
    worker.once('exit', (code) => {
      if (code !== 0) finish(new Error(`dnr compile worker ${id} exited ${code}`));
      else finish(new Error(`dnr compile worker ${id} exited without a result`));
    });
  });
}

function compileStaticRulesetOffThread(file, meta, disabledRuleIds) {
  return compileRulesetOffThread(
    { file, meta, disabledRuleIds },
    path.basename(String(file)),
  ).then((result) => result.compiled);
}

function compileRuntimeRulesetOffThread(kind, rawRules, meta, fingerprint) {
  return compileRulesetOffThread(
    { rules: rawRules, kind, meta, fingerprint: fingerprint || '' },
    `runtime:${kind}`,
  );
}

function debugLog(...args) {
  if (!DEBUG) return;
  try { console.log('[adblock:debug]', ...args); } catch { /* ignore */ }
}
function hitchLogDnr(event, data) {
  if (process.env.RATTLE_HITCH_DEBUG !== '1') return;
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'hitch-debug.log'), `${(performance.now() / 1000).toFixed(3)} ${event} ${JSON.stringify(data)}\n`);
  } catch { /* debug only */ }
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function manifestHasDnr(manifest) {
  if (!manifest || typeof manifest !== 'object') return false;
  if (manifest.declarative_net_request && Array.isArray(manifest.declarative_net_request.rule_resources)) return true;
  if (Array.isArray(manifest.permissions) && manifest.permissions.some((perm) => DNR_PERMISSIONS.has(perm))) return true;
  return false;
}

function readManifest(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { return null; }
}

function findExtensionPage(dir, manifest) {
  const candidates = ['rattle-compat-page.html'];
  if (manifest) {
    if (manifest.options_ui && typeof manifest.options_ui.page === 'string') candidates.push(manifest.options_ui.page);
    if (typeof manifest.options_page === 'string') candidates.push(manifest.options_page);
    if (manifest.action && typeof manifest.action.default_popup === 'string') candidates.push(manifest.action.default_popup);
    if (manifest.browser_action && typeof manifest.browser_action.default_popup === 'string') candidates.push(manifest.browser_action.default_popup);
  }
  for (const rel of candidates) {
    try {
      const full = path.join(dir, rel.replace(/^\//, ''));
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return rel.replace(/^\/+/, '');
    } catch { /* try next */ }
  }
  return null;
}

function pageUrlFor(runtimeId, relPath) {
  return `chrome-extension://${runtimeId}/${relPath.split('/').map(encodeURIComponent).join('/')}`;
}

const runtimeRulesFingerprint = dnr.runtimeRulesFingerprint;

class DnrEngine {
  constructor(options) {
    this.partition = options.partition;
    this.preloadPath = options.preloadPath;
    this.session = null;
    this.extensions = new Map();
    this.activeSets = [];
    this.hasModifyRequest = false;
    this.hasModifyResponse = false;
    this.allowAll = new Map();
    // Same request id reaches onBeforeRequest, onBeforeSendHeaders and
    // onHeadersReceived with identical URL/method/resourceType/initiator.
    // Cache its parsed context briefly so header phases do not construct a
    // second URL object for every request.
    this.requestContexts = new Map();
    this.installedSessions = new WeakSet();
    this.preloadSessions = new WeakSet();
    this.bridgeByWebContents = new Map();
    this.workersByVersion = new Map();
    this.workerStateByRuntime = new Map();
    this.workerWaiters = new Map();
    this.ipcBound = false;
    this.webContentsHookBound = false;
    this.rulesetState = null;
    this.rulesetStateDirty = false;
    this.rulesetStateTimer = null;
    this.heavyCompiles = 0;
    this.refreshGate = null;
    this.stats = {
      requests: 0,
      blocked: 0,
      redirected: 0,
      allowedByRule: 0,
      allowAllFrames: 0,
      ruleSetsLoaded: 0,
      workerQueries: 0,
      lastBlock: null,
    };
  }

  beginHeavyCompile() {
    this.heavyCompiles += 1;
  }

  endHeavyCompile() {
    this.heavyCompiles = Math.max(0, this.heavyCompiles - 1);
    // NOTE: no forced GC here anymore. Parse/compile peaks (tens of MB of raw
    // JSON rule objects) inflate V8's committed heap, but a forced major GC
    // on this heap stalls the main thread for 150-250ms — and it kept landing
    // seconds after compiles finished, i.e. right in the middle of page
    // loads (measured as main-process lag spikes during YouTube loads).
    // V8 reclaims the space on its own schedule under memory pressure;
    // responsiveness matters more than returning pages to the OS promptly.
  }

  rulesetStatePath() {
    try { return path.join(app.getPath('userData'), 'dnr-ruleset-state.json'); } catch { return ''; }
  }

  loadRulesetState() {
    if (this.rulesetState) return this.rulesetState;
    this.rulesetState = {};
    const file = this.rulesetStatePath();
    if (!file) return this.rulesetState;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') this.rulesetState = parsed;
    } catch { /* first run or unreadable */ }
    return this.rulesetState;
  }

  persistRulesetState() {
    if (this.rulesetStateTimer) return;
    this.rulesetStateTimer = setTimeout(() => {
      this.rulesetStateTimer = null;
      const file = this.rulesetStatePath();
      if (!file) return;
      try { fs.writeFileSync(file, JSON.stringify(this.rulesetState || {}), 'utf8'); } catch { /* ignore */ }
    }, 250);
    if (this.rulesetStateTimer.unref) this.rulesetStateTimer.unref();
  }

  savedEnabledRulesets(ext) {
    const state = this.loadRulesetState();
    const entry = state && state[ext.id];
    if (!entry || !Array.isArray(entry.enabled)) return null;
    const valid = [];
    for (const id of entry.enabled) {
      const key = String(id);
      if (ext.manifestRuleResources.has(key)) valid.push(key);
    }
    return valid;
  }

  applyEnabledDetail(ext, detail) {
    const enable = detail && Array.isArray(detail.enableRulesetIds) ? detail.enableRulesetIds : [];
    const disable = detail && Array.isArray(detail.disableRulesetIds) ? detail.disableRulesetIds : [];
    for (const rawId of enable) {
      const id = String(rawId);
      if (ext.manifestRuleResources.has(id)) ext.enabledRulesetIds.add(id);
    }
    for (const rawId of disable) ext.enabledRulesetIds.delete(String(rawId));
    ext.detailTracked = true;
    ext.enabledRulesetsTouched = true;
    const state = this.loadRulesetState();
    state[ext.id] = { enabled: [...ext.enabledRulesetIds], updatedAt: Date.now() };
    this.persistRulesetState();
  }

  bindIpc() {
    if (this.ipcBound || !ipcMain) return;
    this.ipcBound = true;
    ipcMain.on('rattle:extension-dnr-changed', (event, payload) => {
      try {
        const entry = this.bridgeByWebContents.get(event.sender.id);
        if (!entry) return;
        const ext = this.extensions.get(entry.runtimeId);
        if (!ext) return;
        const kind = payload && payload.kind ? String(payload.kind) : '';
        if (kind === 'enabled-changed') {
          ext.enabledRulesetsTouched = true;
          if (payload && payload.detail) this.applyEnabledDetail(ext, payload.detail);
        }
        this.scheduleRefresh(ext, 60);
      } catch (error) {
        console.warn('[adblock] bridge notification failed:', error && error.message ? error.message : error);
      }
    });
  }

  install(session) {
    if (!session || this.installedSessions.has(session)) return;
    this.installedSessions.add(session);
    this.session = session;
    this.bindIpc();
    if (!this.webContentsHookBound && app && typeof app.on === 'function') {
      this.webContentsHookBound = true;
      try {
        app.on('web-contents-created', (_event, wc) => {
          try {
            if (wc && typeof wc.once === 'function') {
              const wcId = wc.id;
              wc.once('destroyed', () => this.forgetWebContents(wcId));
            }
          } catch { /* ignore */ }
        });
      } catch { /* ignore */ }
    }
    // Expose the DNR bridge to extension service workers without creating extra
    // hidden renderer windows. The preload only runs code in the SW's isolated
    // preload scope and exposes a small contextBridge API to the SW itself.
    if (!this.preloadSessions.has(session)) {
      try {
        session.registerPreloadScript({
          id: 'rattle-dnr-sw-bridge',
          type: 'service-worker',
          filePath: this.preloadPath,
          matches: ['chrome-extension://*/*'],
        });
        this.preloadSessions.add(session);
        debugLog('registered service-worker preload', this.preloadPath);
      } catch (error) {
        console.warn('[adblock] could not register service-worker bridge:', error && error.message ? error.message : error);
      }
    }
    try {
      session.serviceWorkers.on('running-status-changed', (details) => this.onWorkerStatus(details));
      session.serviceWorkers.on('registration-completed', () => this.scanRunningWorkers());
      this.scanRunningWorkers();
    } catch (error) {
      console.warn('[adblock] service worker tracking unavailable:', error && error.message ? error.message : error);
    }
    try {
      session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
        let decision = null;
        try {
          decision = this.decide(details);
        } catch (error) {
          try { console.warn('[adblock] request match failed:', error && error.message ? error.message : error); } catch { /* ignore */ }
        }
        if (!decision) {
          callback({});
          return;
        }
        if (decision.redirectURL) {
          callback({ redirectURL: decision.redirectURL });
          return;
        }
        if (decision.cancel) {
          callback({ cancel: true });
          return;
        }
        callback({});
      });
    } catch (error) {
      console.warn('[adblock] could not install request hook:', error && error.message ? error.message : error);
    }
    try {
      const completionFilter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
      const clear = (details) => this.clearRequestContext(details);
      if (typeof session.webRequest.onCompleted === 'function') {
        session.webRequest.onCompleted(completionFilter, clear);
      }
      if (typeof session.webRequest.onErrorOccurred === 'function') {
        session.webRequest.onErrorOccurred(completionFilter, clear);
      }
    } catch (error) {
      console.warn('[adblock] could not install request cleanup hooks:', error && error.message ? error.message : error);
    }
  }

  scanRunningWorkers() {
    if (!this.session) return;
    try {
      const running = this.session.serviceWorkers.getAllRunning();
      for (const versionId of Object.keys(running)) {
        this.attachWorker(Number(versionId));
      }
    } catch { /* ignore */ }
  }

  onWorkerStatus(details) {
    const raw = details && (details.details || details);
    if (!raw) return;
    const versionId = Number(raw.versionId);
    const status = raw.runningStatus;
    if (!Number.isFinite(versionId)) return;
    if (status === 'running' || status === 'starting') {
      this.attachWorker(versionId);
    } else if (status === 'stopped') {
      this.detachWorker(versionId);
    }
  }

  attachWorker(versionId) {
    if (!this.session) return null;
    let worker = null;
    try { worker = this.session.serviceWorkers.getWorkerFromVersionID(versionId); } catch { worker = null; }
    if (!worker) return null;
    const existing = this.workersByVersion.get(versionId);
    if (existing && existing.worker === worker) return existing;
    if (existing) this.detachWorker(existing.versionId, { resolveWaiters: false });
    const scope = String(worker.scope || '');
    const match = /^chrome-extension:\/\/([^/]+)\//.exec(scope);
    if (!match) return null;
    const runtimeId = match[1];
    const ext = this.extensions.get(runtimeId);
    if (!ext) {
      if (!this.unregisteredWorkerLog) this.unregisteredWorkerLog = new Set();
      if (!this.unregisteredWorkerLog.has(runtimeId)) {
        this.unregisteredWorkerLog.add(runtimeId);
        debugLog('worker running for unregistered extension', runtimeId);
      }
      return null;
    }
    const previousRuntimeState = this.workerStateByRuntime.get(runtimeId);
    if (previousRuntimeState && previousRuntimeState !== existing) {
      this.detachWorker(previousRuntimeState.versionId, { resolveWaiters: false });
    }
    debugLog('attached worker', runtimeId, versionId);
    ext.workerBroken = false;
    ext.dormant = false;
    const state = {
      runtimeId,
      versionId,
      worker,
      pending: new Map(),
      nextId: 1,
      registered: false,
      ipcListeners: [],
    };
    this.workersByVersion.set(versionId, state);
    this.workerStateByRuntime.set(runtimeId, state);
    ext.workerState = state;
    try {
      const onRegistered = () => {
        const current = this.extensions.get(runtimeId);
        if (!current || current.workerState !== state || this.workerStateByRuntime.get(runtimeId) !== state) return;
        state.registered = true;
        this.scheduleRefresh(current, 30);
        this.resolveWorkerWaiters(runtimeId, state);
      };
      const onChanged = (_event, kind, detail) => {
        const current = this.extensions.get(runtimeId);
        if (!current || current.workerState !== state || this.workerStateByRuntime.get(runtimeId) !== state) return;
        if (kind === 'enabled-changed') {
          current.enabledRulesetsTouched = true;
          if (detail && (Array.isArray(detail.enableRulesetIds) || Array.isArray(detail.disableRulesetIds))) {
            this.applyEnabledDetail(current, detail);
          }
        }
        this.scheduleRefresh(current, 60);
      };
      const onResponse = (_event, message) => {
        if (!message) return;
        const id = message.id;
        const pending = state.pending.get(id);
        if (!pending) return;
        state.pending.delete(id);
        pending(message.result);
      };
      worker.ipc.on('rattle-dnr-registered', onRegistered);
      worker.ipc.on('rattle-dnr-changed', onChanged);
      worker.ipc.on('rattle-dnr-response', onResponse);
      state.ipcListeners.push(
        ['rattle-dnr-registered', onRegistered],
        ['rattle-dnr-changed', onChanged],
        ['rattle-dnr-response', onResponse],
      );
    } catch (error) {
      console.warn('[adblock] could not listen to extension worker:', error && error.message ? error.message : error);
    }
    this.resolveWorkerWaiters(runtimeId, state);
    this.scheduleRefresh(ext, 60);
    return state;
  }

  detachWorker(versionId, options = {}) {
    const state = this.workersByVersion.get(versionId);
    if (!state) return;
    this.workersByVersion.delete(versionId);
    if (Array.isArray(state.ipcListeners)) {
      for (const [eventName, listener] of state.ipcListeners) {
        try { state.worker.ipc.removeListener(eventName, listener); } catch { /* ignore */ }
      }
      state.ipcListeners.length = 0;
    }
    for (const [, resolve] of state.pending) {
      try { resolve(null); } catch { /* ignore */ }
    }
    state.pending.clear();
    if (this.workerStateByRuntime.get(state.runtimeId) === state) {
      this.workerStateByRuntime.delete(state.runtimeId);
    }
    const ext = this.extensions.get(state.runtimeId);
    if (ext && ext.workerState === state) ext.workerState = null;
    if (options.resolveWaiters !== false) this.resolveWorkerWaiters(state.runtimeId, null);
  }

  resolveWorkerWaiters(runtimeId, state) {
    const waiters = this.workerWaiters.get(runtimeId);
    if (!waiters) return;
    this.workerWaiters.delete(runtimeId);
    for (const resolve of waiters) {
      try { resolve(state); } catch { /* ignore */ }
    }
  }

  waitForWorker(ext, timeoutMs) {
    const existing = this.workerStateByRuntime.get(ext.runtimeId);
    if (existing) return Promise.resolve(existing);
    if (this.session) {
      try { this.scanRunningWorkers(); } catch { /* ignore */ }
      const scanned = this.workerStateByRuntime.get(ext.runtimeId);
      if (scanned) return Promise.resolve(scanned);
      if (ext.manifest && ext.manifest.background && typeof ext.manifest.background.service_worker === 'string') {
        try {
          const started = this.session.serviceWorkers.startWorkerForScope(`chrome-extension://${ext.runtimeId}/`);
          if (started && typeof started.catch === 'function') started.catch(() => {});
        } catch { /* worker may not be registered yet */ }
      }
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const waiters = this.workerWaiters.get(ext.runtimeId);
        if (waiters) {
          waiters.delete(done);
          // Do not retain an empty set (or accidentally clear a newer set)
          // after this waiter times out.
          if (waiters.size === 0 && this.workerWaiters.get(ext.runtimeId) === waiters) {
            this.workerWaiters.delete(ext.runtimeId);
          }
        }
        resolve(value);
      };
      const timer = setTimeout(() => done(this.workerStateByRuntime.get(ext.runtimeId) || null), timeoutMs);
      if (timer.unref) timer.unref();
      let waiters = this.workerWaiters.get(ext.runtimeId);
      if (!waiters) {
        waiters = new Set();
        this.workerWaiters.set(ext.runtimeId, waiters);
      }
      waiters.add(done);
    });
  }

  async sendWorkerQuery(ext, timeoutMs, options) {
    const state = ext.workerState || this.workerStateByRuntime.get(ext.runtimeId);
    if (!state || !state.worker) return undefined;
    const id = state.nextId;
    state.nextId += 1;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.pending.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      if (timer.unref) timer.unref();
      state.pending.set(id, finish);
      try {
        state.worker.send('rattle-dnr-query', { id, options: options || {} });
      } catch {
        finish(undefined);
      }
    });
  }

  async queryWorkerState(ext, options) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return null;
    if (!ext.manifest || !ext.manifest.background || typeof ext.manifest.background.service_worker !== 'string') return null;
    if (ext.workerBroken) return null;
    const booting = Date.now() - (ext.loadedAt || 0) < DNR_WORKER_PENDING_WINDOW_MS;
    const state = await this.waitForWorker(ext, booting ? 1000 : 1500);
    if (this.extensions.get(ext.runtimeId) !== ext) return null;
    if (!state) return booting ? DNR_WORKER_PENDING : null;
    // The shim registers its state provider as soon as the worker script runs.
    // Right after boot the worker's IPC channel may not be ready yet (heavy
    // content-blocker workers parse their bundles for several seconds), so
    // retry or defer rather than spinning up a hidden fallback bridge window.
    const maxAttempts = booting ? 2 : 5;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.extensions.get(ext.runtimeId) !== ext) return null;
      if (!this.workerStateByRuntime.has(ext.runtimeId)) return booting ? DNR_WORKER_PENDING : null;
      const result = await this.sendWorkerQuery(ext, 1200, options);
      if (this.extensions.get(ext.runtimeId) !== ext) return null;
      this.stats.workerQueries += 1;
      debugLog('worker query', ext.id, 'attempt', attempt, result === undefined ? 'timeout' : result === null ? 'null' : result && result.error ? `error ${result.error}` : `enabled=${(result.enabled || []).length} dynamic=${Array.isArray(result.dynamicRules) ? result.dynamicRules.length : (result.dynamicCount || 0)} session=${Array.isArray(result.sessionRules) ? result.sessionRules.length : (result.sessionCount || 0)} meta=${Boolean(result.meta)}`);
      if (result && !result.error) return result;
      if (result !== undefined && result !== null && result.error) return null;
      if (this.extensions.get(ext.runtimeId) !== ext) return null;
      if (!this.workerStateByRuntime.has(ext.runtimeId)) return booting ? DNR_WORKER_PENDING : null;
      await delay(attempt === 0 ? 180 : 320);
      if (this.extensions.get(ext.runtimeId) !== ext) return null;
    }
    if (booting) return DNR_WORKER_PENDING;
    ext.workerBroken = true;
    return null;
  }

  extensionFor(extOrId) {
    if (!extOrId) return null;
    if (typeof extOrId === 'object') {
      for (const candidate of [extOrId.runtimeId, extOrId.id]) {
        if (candidate && this.extensions.has(candidate)) return this.extensions.get(candidate);
      }
      return null;
    }
    return this.extensions.get(String(extOrId)) || null;
  }

  hasActiveRules() {
    return this.activeSets.length > 0;
  }

  rebuildActiveSets() {
    const sets = [];
    let hasModifyRequest = false;
    let hasModifyResponse = false;
    for (const ext of this.extensions.values()) {
      const active = ext.activeRuleSets;
      if (!active) continue;
      for (let i = 0; i < active.length; i += 1) {
        const set = active[i];
        sets.push(set);
        const modify = set.modifyRules;
        if (modify && modify.length) {
          for (let j = 0; j < modify.length; j += 1) {
            if (modify[j].requestHeaders) hasModifyRequest = true;
            if (modify[j].responseHeaders) hasModifyResponse = true;
          }
        }
      }
    }
    this.activeSets = sets;
    this.hasModifyRequest = hasModifyRequest;
    this.hasModifyResponse = hasModifyResponse;
  }

  hasModifyRequestRules() { return this.hasModifyRequest; }
  hasModifyResponseRules() { return this.hasModifyResponse; }

  clearRequestContext(details) {
    const id = details && details.id;
    if (id != null && id !== '') this.requestContexts.delete(id);
  }

  // Apply declarativeNetRequest modifyHeaders actions to Electron's header
  // objects. Returns true when any operation touched the headers so callers can
  // return the modified object to Electron's webRequest callback.
  contextForRequest(details) {
    const id = details && details.id;
    const url = String(details && details.url ? details.url : '');
    if (id != null && id !== '') {
      const cached = this.requestContexts.get(id);
      if (cached && cached.url === url) return cached;
    }
    const ctx = dnr.createContext(details);
    if (ctx && id != null && id !== '') {
      if (this.requestContexts.size >= 1024) {
        const oldest = this.requestContexts.keys().next().value;
        if (oldest !== undefined) this.requestContexts.delete(oldest);
      }
      this.requestContexts.set(id, ctx);
    }
    return ctx;
  }

  filterHeaders(details, headers, direction) {
    if (!headers) return false;
    if (direction === 'request' ? !this.hasModifyRequest : !this.hasModifyResponse) return false;
    const sets = this.activeSets;
    if (!sets.length) return false;
    const ctx = this.contextForRequest(details);
    if (!ctx) return false;
    let matched = null;
    for (let i = 0; i < sets.length; i += 1) {
      const set = sets[i];
      if (!set.modifyRules || !set.modifyRules.length) continue;
      const rules = set.matchModifyRules(ctx, direction);
      if (!rules) continue;
      if (!matched) matched = [];
      for (let r = 0; r < rules.length; r += 1) matched.push(rules[r]);
    }
    if (!matched) return false;
    matched.sort((a, b) => (a.priority - b.priority) || (a.id - b.id));
    const isResponse = direction === 'response';
    const lowerMap = new Map();
    for (const key of Object.keys(headers)) lowerMap.set(key.toLowerCase(), key);
    let changed = false;
    const keyFor = (name) => lowerMap.get(name.toLowerCase()) || null;
    for (let i = 0; i < matched.length; i += 1) {
      const ops = isResponse ? matched[i].responseHeaders : matched[i].requestHeaders;
      if (!ops) continue;
      for (let j = 0; j < ops.length; j += 1) {
        const op = ops[j];
        const lower = op.header.toLowerCase();
        const existingKey = keyFor(lower);
        if (op.operation === 'remove') {
          if (existingKey !== null) {
            delete headers[existingKey];
            lowerMap.delete(lower);
            changed = true;
          }
          continue;
        }
        if (op.operation === 'set') {
          const targetKey = existingKey || op.header;
          if (existingKey && existingKey !== targetKey) {
            delete headers[existingKey];
            lowerMap.delete(lower);
          }
          headers[targetKey] = isResponse ? [op.value] : op.value;
          lowerMap.set(lower, targetKey);
          changed = true;
          continue;
        }
        // append
        if (existingKey === null) {
          const targetKey = op.header;
          headers[targetKey] = isResponse ? [op.value] : op.value;
          lowerMap.set(lower, targetKey);
          changed = true;
          continue;
        }
        const current = headers[existingKey];
        if (Array.isArray(current)) current.push(op.value);
        else if (typeof current === 'string' && current.length) {
          headers[existingKey] = isResponse ? [current, op.value] : `${current}, ${op.value}`;
        } else {
          headers[existingKey] = isResponse ? [op.value] : op.value;
        }
        changed = true;
      }
    }
    return changed;
  }

  async registerExtension(dir, loaded, storeExtension) {
    const runtimeId = (loaded && loaded.id) || (storeExtension && (storeExtension.runtimeId || storeExtension.id));
    if (!runtimeId || !dir) return;
    // Heavy extensions are pre-registered from disk before loadExtension so
    // their DNR protection is active without starting their worker. When the
    // extension is finally loaded for a page navigation, keep the already
    // compiled rule sets and just rescan for the newly started worker.
    const existing = this.extensions.get(runtimeId);
    if (existing) {
      let sameDir = false;
      try { sameDir = path.resolve(existing.dir) === path.resolve(dir); } catch { /* ignore */ }
      if (sameDir && (existing.preRegistered || !loaded)) {
        existing.preRegistered = !loaded ? true : false;
        existing.loadedAt = Date.now();
        this.scanRunningWorkers();
        this.scheduleRefresh(existing, 60);
        return;
      }
    }
    // A reload replaces any previous state for this extension id.
    for (const [key, existing] of this.extensions) {
      if (key === runtimeId || (storeExtension && existing.id && existing.id === storeExtension.id) || (existing.dir && path.resolve(existing.dir) === path.resolve(dir))) {
        this.unregisterById(key);
      }
    }
    const manifest = readManifest(dir);
    if (!manifest || !manifestHasDnr(manifest)) return;
    const page = findExtensionPage(dir, manifest);
    const ext = {
      id: (storeExtension && storeExtension.id) || runtimeId,
      runtimeId,
      dir,
      manifest,
      page,
      bridge: null,
      bridgeReady: null,
      bridgeWebContentsId: 0,
      enabledRulesetsTouched: false,
      detailTracked: false,
      manifestRuleResources: new Map(),
      enabledRulesetIds: new Set(),
      disabledRulesetIds: new Map(),
      staticRuleSets: new Map(),
      dynamicRuleSet: null,
      dynamicFingerprint: '',
      sessionRuleSet: null,
      sessionFingerprint: '',
      activeRuleSets: [],
      refreshTimer: null,
      refreshRunning: false,
      refreshAgain: false,
      compiledReady: false,
      workerState: null,
      workerBroken: false,
      dormant: false,
      deferSwStartup: false,
      preRegistered: !loaded,
      persistedDynamicStat: '',
      loadedAt: Date.now(),
    };
    let resources = manifest.declarative_net_request && Array.isArray(manifest.declarative_net_request.rule_resources)
      ? manifest.declarative_net_request.rule_resources
      : [];
    // prepareExtension() rewrites the manifest copies that Chromium loads to
    // tiny stub rulesets (saving native DNR compile time/memory) and keeps the
    // real rule file paths in .rattle-compat.json. Enforce the original files.
    try {
      const compat = JSON.parse(fs.readFileSync(path.join(dir, '.rattle-compat.json'), 'utf8'));
      if (compat && Array.isArray(compat.dnrRuleResources) && compat.dnrRuleResources.length) {
        resources = compat.dnrRuleResources;
      }
      if (compat && compat.deferSwStartup === true) ext.deferSwStartup = true;
    } catch { /* use manifest resources */ }
    for (const resource of resources) {
      if (!resource || typeof resource.id !== 'string' || typeof resource.path !== 'string') continue;
      ext.manifestRuleResources.set(resource.id, {
        id: resource.id,
        path: resource.path,
        enabled: resource.enabled === true,
      });
    }
    for (const resource of ext.manifestRuleResources.values()) {
      if (resource.enabled) ext.enabledRulesetIds.add(resource.id);
    }
    const saved = this.savedEnabledRulesets(ext);
    if (saved) {
      ext.enabledRulesetIds = new Set(saved);
      ext.detailTracked = true;
      ext.enabledRulesetsTouched = true;
    }
    this.extensions.set(runtimeId, ext);
    // Attach to an already-running worker (for example if the extension's
    // service worker booted before this registration completed).
    this.scanRunningWorkers();
    // Query the extension asynchronously so extension restore never blocks on
    // filter compilation.
    this.scheduleRefresh(ext, 60);
    const lateTimer = setTimeout(() => {
      const current = this.extensions.get(runtimeId);
      if (current === ext) this.scheduleRefresh(current, 0);
    }, 3000);
    if (lateTimer.unref) lateTimer.unref();
  }

  unregisterById(runtimeId) {
    const ext = this.extensions.get(runtimeId);
    if (!ext) return;
    if (ext.refreshTimer) {
      clearTimeout(ext.refreshTimer);
      ext.refreshTimer = null;
    }
    try { if (ext.bridge && !ext.bridge.isDestroyed()) ext.bridge.destroy(); } catch { /* ignore */ }
    if (ext.bridge) ext.bridge = null;
    ext.bridgeReady = null;
    if (ext.bridgeWebContentsId) this.bridgeByWebContents.delete(ext.bridgeWebContentsId);
    ext.bridgeWebContentsId = 0;
    for (const [vid, st] of [...this.workersByVersion]) {
      if (st.runtimeId === runtimeId) this.detachWorker(vid, { resolveWaiters: false });
    }
    const workerState = this.workerStateByRuntime.get(runtimeId);
    if (workerState) this.detachWorker(workerState.versionId, { resolveWaiters: false });
    const waiters = this.workerWaiters.get(runtimeId);
    if (waiters) {
      this.workerWaiters.delete(runtimeId);
      for (const resolve of waiters) {
        try { resolve(null); } catch { /* ignore */ }
      }
    }
    this.extensions.delete(runtimeId);
    this.rebuildActiveSets();
    for (const [key, entry] of [...this.allowAll]) {
      if (key.startsWith(`${runtimeId}:`) || (entry && entry.extensionId === ext.id)) this.allowAll.delete(key);
    }
    const rulesetState = this.rulesetState;
    if (rulesetState && (rulesetState[runtimeId] || (ext.id && rulesetState[ext.id]))) {
      delete rulesetState[runtimeId];
      if (ext.id) delete rulesetState[ext.id];
      this.persistRulesetState();
    }
  }

  clearAllowAllForWebContents(wcId) {
    if (!wcId || this.allowAll.size === 0) return;
    const suffix = `:${wcId}`;
    for (const key of [...this.allowAll.keys()]) {
      if (key.endsWith(suffix)) this.allowAll.delete(key);
    }
  }

  forgetWebContents(wcId) {
    this.clearAllowAllForWebContents(wcId);
    for (const ext of this.extensions.values()) {
      const bridgeId = ext.bridgeWebContentsId;
      if (bridgeId && bridgeId === wcId) {
        ext.bridge = null;
        ext.bridgeReady = null;
        ext.bridgeWebContentsId = 0;
      }
    }
    for (const [key, entry] of [...this.bridgeByWebContents]) {
      if (key === wcId || !entry) this.bridgeByWebContents.delete(key);
    }
  }

  unregisterExtension(extOrId) {
    const targets = new Set();
    if (typeof extOrId === 'object' && extOrId) {
      if (extOrId.runtimeId) targets.add(extOrId.runtimeId);
      if (extOrId.id) targets.add(extOrId.id);
    } else if (extOrId) {
      targets.add(String(extOrId));
    }
    for (const [key, ext] of [...this.extensions]) {
      if (targets.has(key) || targets.has(ext.id) || targets.has(ext.runtimeId)) this.unregisterById(key);
    }
  }

  scheduleRefresh(ext, delayMs = 120) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return;
    if (ext.refreshTimer) clearTimeout(ext.refreshTimer);
    const run = () => {
      ext.refreshTimer = null;
      // Extension service workers wake up precisely because a navigation is
      // happening, so their refreshes land in the middle of page loads:
      // full-state queries and (re)compiles then compete with the loading
      // page for the main thread. While any tab is loading, defer the
      // refresh in short steps (bounded, so rule updates are never lost);
      // already-active static rulesets keep enforcing meanwhile.
      // The extension may have been unloaded and re-registered while this
      // timer was waiting. Never refresh or reschedule a stale instance.
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      if (this.refreshGate && !this.refreshGate()) {
        const now = Date.now();
        if (!ext.refreshDeferUntil || ext.refreshDeferUntil < now) ext.refreshDeferUntil = now + 6000;
        if (now < ext.refreshDeferUntil) {
          ext.refreshTimer = setTimeout(run, 250);
          if (ext.refreshTimer.unref) ext.refreshTimer.unref();
          return;
        }
        ext.refreshDeferUntil = 0;
      }
      this.refreshExtension(ext).catch((error) => {
        console.warn('[adblock] refresh failed:', error && error.message ? error.message : error);
      });
    };
    ext.refreshTimer = setTimeout(run, Math.max(0, delayMs));
    if (ext.refreshTimer.unref) ext.refreshTimer.unref();
  }

  async ensureBridge(ext) {
    if (ext.bridge && !ext.bridge.isDestroyed()) return ext.bridge;
    if (!ext.page) return null;
    if (ext.bridgeReady) return ext.bridgeReady;
    let readyPromise = null;
    let settled = false;
    let timeout = null;
    let win = null;
    let wc = null;
    let wcId = 0;
    readyPromise = new Promise((resolve) => {
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timeout) {
          clearTimeout(timeout);
          timeout = null;
        }
        if (!value) {
          if (ext.bridge === win) ext.bridge = null;
          if (ext.bridgeReady === readyPromise) ext.bridgeReady = null;
          if (wcId) {
            this.bridgeByWebContents.delete(wcId);
            if (ext.bridgeWebContentsId === wcId) ext.bridgeWebContentsId = 0;
          }
          if (win) {
            try { if (!win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
          }
        }
        resolve(value);
      };
      try {
        win = new BrowserWindow({
          show: false,
          width: 320,
          height: 320,
          skipTaskbar: true,
          webPreferences: {
            partition: this.partition,
            contextIsolation: true,
            sandbox: true,
            preload: this.preloadPath,
            backgroundThrottling: false,
          },
        });
      } catch (error) {
        console.warn('[adblock] bridge window unavailable:', error && error.message ? error.message : error);
        finish(null);
        return;
      }
      ext.bridge = win;
      wc = win.webContents;
      wcId = wc.id;
      ext.bridgeWebContentsId = wcId;
      this.bridgeByWebContents.set(wcId, { runtimeId: ext.runtimeId });
      wc.on('did-finish-load', async () => {
        try {
          await wc.executeJavaScript(`(() => {
            if (window.__rattleDnrBridgeInstalled) return true;
            window.__rattleDnrBridgeInstalled = true;
            try {
              chrome.runtime.onMessage.addListener((message) => {
                if (!message || message.__rattleCompat !== 'dnr-changed') return;
                try {
                  if (window.__rattleDnrBridge && window.__rattleDnrBridge.notifyDnrChanged) {
                    window.__rattleDnrBridge.notifyDnrChanged(message.kind || '', message.detail || null);
                  }
                } catch (error) {}
              });
            } catch (error) {}
            return true;
          })()`, true);
        } catch { /* listener is best effort */ }
        if (!settled) finish(win);
      });
      wc.on('did-fail-load', () => finish(null));
      wc.on('destroyed', () => {
        if (ext.bridge === win) ext.bridge = null;
        if (ext.bridgeReady === readyPromise) ext.bridgeReady = null;
        if (wcId) {
          this.bridgeByWebContents.delete(wcId);
          if (ext.bridgeWebContentsId === wcId) ext.bridgeWebContentsId = 0;
        }
        finish(null);
      });
      win.loadURL(pageUrlFor(ext.runtimeId, ext.page)).catch(() => finish(null));
      timeout = setTimeout(() => finish(null), 4000);
      if (timeout.unref) timeout.unref();
    });
    ext.bridgeReady = settled && !ext.bridge ? null : readyPromise;
    return readyPromise;
  }

  async queryExtensionState(ext) {
    const bridge = await this.ensureBridge(ext);
    if (!bridge || bridge.isDestroyed()) return null;
    try {
      return await bridge.webContents.executeJavaScript(`(async () => {
        const dnrApi = chrome.declarativeNetRequest;
        if (!dnrApi) return null;
        const safe = async (fn, fallback) => { try { return await fn(); } catch (error) { return fallback; } };
        const enabled = await safe(() => dnrApi.getEnabledRulesets(), []);
        const dynamicRules = await safe(() => dnrApi.getDynamicRules(), []);
        const sessionRules = await safe(() => dnrApi.getSessionRules(), []);
        let touched = false;
        if (chrome.storage && chrome.storage.local) {
          const stored = await safe(() => chrome.storage.local.get('__rattle_dnr_enabled_touched__'), {});
          touched = Boolean(stored && stored.__rattle_dnr_enabled_touched__);
        }
        const disabledByRuleset = {};
        if (typeof dnrApi.getDisabledRuleIds === 'function') {
          for (const id of (enabled || [])) {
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
      })()`, true);
    } catch (error) {
      return null;
    }
  }

  staticFingerprint(ext, rulesetId, disabledIds) {
    const resource = ext.manifestRuleResources.get(rulesetId);
    if (!resource) return '';
    try {
      const full = path.join(ext.dir, resource.path);
      const stat = fs.statSync(full);
      const disabledSig = disabledIds && disabledIds.size ? [...disabledIds].sort((a, b) => a - b).join(',') : '';
      return `${resource.path}:${stat.size}:${stat.mtimeMs}:${disabledSig}`;
    } catch {
      return '';
    }
  }

  async compileStaticRuleset(ext, resource, disabledIds, fingerprint) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return null;
    const startedAt = Date.now();
    const tStart = HITCH_DEBUG ? performance.now() : 0;
    let heavy = false;
    try {
      const full = path.join(ext.dir, resource.path);
      if (!fs.existsSync(full)) return null;
      if (fs.statSync(full).size > 1024 * 1024) heavy = true;
      if (heavy) this.beginHeavyCompile();
      const compiled = await compileStaticRulesetOffThread(full, {
        extensionId: ext.id,
        runtimeId: ext.runtimeId,
        source: `static:${resource.id}`,
      }, disabledIds ? [...disabledIds] : []);
      if (this.extensions.get(ext.runtimeId) !== ext) return null;
      if (HITCH_DEBUG) hitchLogDnr('staticCompile', { id: ext.id, resource: resource.id, ms: Math.round(performance.now() - tStart), worker: true, total: Math.round(performance.now() - tStart) });
      compiled.fingerprint = fingerprint || '';
      compiled.sourceKind = 'static';
      compiled.rulesetId = resource.id;
      this.stats.ruleSetsLoaded += 1;
      debugLog('compiled static', ext.id, resource.id, 'rules', compiled.stats.compiled, 'ms', Date.now() - startedAt);
      return compiled;
    } catch (error) {
      // Fall back to the sliced main-thread compile if the worker path is
      // unavailable for any reason (worker_threads blocked, decode issue).
      try {
        const full = path.join(ext.dir, resource.path);
        if (!fs.existsSync(full)) return null;
        const tRead = HITCH_DEBUG ? performance.now() : 0;
        const source = await fs.promises.readFile(full, 'utf8');
        if (HITCH_DEBUG) hitchLogDnr('staticRead', { id: ext.id, resource: resource.id, bytes: source.length, ms: Math.round(performance.now() - tRead) });
        if (this.extensions.get(ext.runtimeId) !== ext) return null;
        if (source.length > 1024 * 1024) {
          heavy = true;
          this.beginHeavyCompile();
        }
        const tParse = HITCH_DEBUG ? performance.now() : 0;
        const raw = JSON.parse(source);
        if (HITCH_DEBUG) hitchLogDnr('staticParse', { id: ext.id, resource: resource.id, count: Array.isArray(raw) ? raw.length : 0, ms: Math.round(performance.now() - tParse) });
        let rules = raw;
        if (disabledIds && disabledIds.size) rules = raw.filter((rule) => !rule || !disabledIds.has(rule.id));
        const tCompile = HITCH_DEBUG ? performance.now() : 0;
        const compiled = await dnr.compileRuleSetAsync(rules, {
          extensionId: ext.id,
          runtimeId: ext.runtimeId,
          source: `static:${resource.id}`,
        }, { sliceMs: 10 });
        if (this.extensions.get(ext.runtimeId) !== ext) return null;
        if (HITCH_DEBUG) hitchLogDnr('staticCompile', { id: ext.id, resource: resource.id, ms: Math.round(performance.now() - tCompile), total: Math.round(performance.now() - startedAt) });
        compiled.fingerprint = fingerprint || '';
        compiled.sourceKind = 'static';
        compiled.rulesetId = resource.id;
        this.stats.ruleSetsLoaded += 1;
        debugLog('compiled static', ext.id, resource.id, 'rules', compiled.stats.compiled, 'ms', Date.now() - startedAt);
        return compiled;
      } catch (fallbackError) {
        console.warn(`[adblock] could not compile ruleset ${resource.id} for ${ext.id}:`, fallbackError && fallbackError.message ? fallbackError.message : fallbackError);
        return null;
      }
    } finally {
      if (heavy) this.endHeavyCompile();
    }
  }

  async compileRuntimeRuleset(ext, kind, rawRules, fingerprint) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return null;
    if (!Array.isArray(rawRules) || rawRules.length === 0) return null;
    const startedAt = Date.now();
    hitchLogDnr('runtimeCompileStart', { id: ext.id, kind, count: rawRules.length });
    const heavy = rawRules.length > 2000;
    if (heavy) this.beginHeavyCompile();
    const meta = {
      extensionId: ext.id,
      runtimeId: ext.runtimeId,
      source: kind,
    };
    let effectiveFingerprint = fingerprint || '';
    const compileOnMainThread = async () => {
      const compiled = await dnr.compileRuleSetAsync(rawRules, meta, { sliceMs: 10 });
      if (!effectiveFingerprint) effectiveFingerprint = runtimeRulesFingerprint(kind, rawRules);
      return compiled;
    };
    try {
      let compiled;
      if (heavy) {
        try {
          const result = await compileRuntimeRulesetOffThread(kind, rawRules, meta, fingerprint);
          compiled = result.compiled;
          effectiveFingerprint = result.fingerprint || effectiveFingerprint;
        } catch (workerError) {
          debugLog('runtime worker compile failed; using main-thread fallback', workerError && workerError.message);
          if (this.extensions.get(ext.runtimeId) !== ext) return null;
          compiled = await compileOnMainThread();
        }
      } else {
        compiled = await compileOnMainThread();
      }
      if (this.extensions.get(ext.runtimeId) !== ext) return null;
      compiled.sourceKind = kind;
      compiled.fingerprint = effectiveFingerprint;
      this.stats.ruleSetsLoaded += 1;
      debugLog('compiled', kind, ext.id, 'rules', compiled.stats.compiled, 'ms', Date.now() - startedAt);
      return compiled;
    } catch (error) {
      console.warn(`[adblock] could not compile ${kind} rules for ${ext.id}:`, error && error.message ? error.message : error);
      return null;
    } finally {
      if (heavy) this.endHeavyCompile();
    }
  }

  async syncStaticRuleSets(ext) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return;
    const next = new Map();
    for (const id of ext.enabledRulesetIds) {
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      const resource = ext.manifestRuleResources.get(id);
      if (!resource) continue;
      const disabled = ext.disabledRulesetIds.get(id);
      const fingerprint = this.staticFingerprint(ext, id, disabled);
      const existing = ext.staticRuleSets.get(id);
      if (existing && fingerprint && existing.fingerprint === fingerprint) {
        next.set(id, existing);
        continue;
      }
      const computed = await this.compileStaticRuleset(ext, resource, disabled, fingerprint);
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      if (computed) {
        next.set(id, computed);
        // Activate each ruleset as soon as it finishes so a large filter list
        // never leaves the browser unprotected until everything compiles.
        ext.staticRuleSets = new Map(next);
        this.rebuildActive(ext);
      }
    }
    if (this.extensions.get(ext.runtimeId) !== ext) return;
    ext.staticRuleSets = next;
    this.rebuildActive(ext);
  }

  persistedDynamicRulesPath(ext) {
    if (ext.persistedRulesPath) return ext.persistedRulesPath;
    try {
      if (this._persistedRulesDir === undefined) {
        const partition = String(this.partition || '');
        const name = partition.startsWith('persist:') ? partition.slice('persist:'.length) : '';
        this._persistedRulesDir = name
          ? path.join(app.getPath('userData'), 'Partitions', name, 'DNR Extension Rules')
          : '';
      }
      if (!this._persistedRulesDir) return '';
      const file = path.join(this._persistedRulesDir, ext.runtimeId, 'rules.json');
      ext.persistedRulesPath = file;
      return file;
    } catch { return ''; }
  }

  // Heavy extensions keep their service worker asleep during app launch. Their
  // dynamic DNR rules are still persisted by Chromium, so load them straight
  // from the extension's DNR store for immediate network protection without
  // booting the worker (which later wakes on the first page and reuses the same
  // compiled snapshot because the rule fingerprint matches).
  async syncPersistedDynamicRules(ext) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return;
    const file = this.persistedDynamicRulesPath(ext);
    if (!file) return;
    let stat;
    try { stat = await fs.promises.stat(file); } catch { return; }
    const statKey = `${stat.size}:${stat.mtimeMs}`;
    if (ext.persistedDynamicStat === statKey) return;
    let rules = [];
    try {
      const text = await fs.promises.readFile(file, 'utf8');
      const parsed = JSON.parse(text);
      rules = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rules) ? parsed.rules : []);
    } catch { return; }
    if (this.extensions.get(ext.runtimeId) !== ext) return;
    ext.persistedDynamicStat = statKey;
    // The first large compile can compute its fingerprint in the worker. Once
    // a snapshot exists, use the existing main-thread check to avoid work.
    const fingerprint = rules.length && ext.dynamicRuleSet
      ? runtimeRulesFingerprint('dynamic', rules)
      : '';
    if (rules.length) {
      if (!ext.dynamicRuleSet || ext.dynamicFingerprint !== fingerprint) {
        const compiled = await this.compileRuntimeRuleset(ext, 'dynamic', rules, fingerprint);
        if (this.extensions.get(ext.runtimeId) !== ext) return;
        ext.dynamicRuleSet = compiled;
        ext.dynamicFingerprint = compiled ? compiled.fingerprint : fingerprint;
      }
    } else {
      ext.dynamicRuleSet = null;
      ext.dynamicFingerprint = '';
    }
    if (this.extensions.get(ext.runtimeId) !== ext) return;
    this.rebuildActive(ext);
  }

  rebuildActive(ext) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return;
    const active = [];
    for (const id of ext.enabledRulesetIds) {
      const set = ext.staticRuleSets.get(id);
      if (set) active.push(set);
    }
    if (ext.dynamicRuleSet) active.push(ext.dynamicRuleSet);
    if (ext.sessionRuleSet) active.push(ext.sessionRuleSet);
    ext.activeRuleSets = active;
    this.rebuildActiveSets();
  }

  async refreshExtension(ext) {
    if (!ext || this.extensions.get(ext.runtimeId) !== ext) return;
    if (ext.refreshRunning) {
      ext.refreshAgain = true;
      return;
    }
    ext.refreshRunning = true;
    const tRefresh = HITCH_DEBUG ? performance.now() : 0;
    hitchLogDnr('refreshStart', { id: ext.id });
    try {
      if (ext.dormant && ext.workerBroken && !ext.enabledRulesetsTouched) return;
      // Activate manifest-default static rulesets immediately; ads should not
      // slip through while the extension's service worker boots.
      await this.syncStaticRuleSets(ext);
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      let state;
      if (ext.deferSwStartup) {
        // Don't force-start heavy blocker workers at launch. If one is already
        // running (for example after the first page navigation), query it;
        // otherwise enforce its persisted dynamic rules directly and wait for
        // the worker's registered/changed events to trigger a refresh.
        this.scanRunningWorkers();
        if (this.workerStateByRuntime.has(ext.runtimeId)) {
          state = await this.queryWorkerState(ext);
        } else {
          await this.syncPersistedDynamicRules(ext);
          if (this.extensions.get(ext.runtimeId) !== ext) return;
          ext.compiledReady = true;
          return;
        }
      } else {
        state = await this.queryWorkerState(ext);
      }
      if (state === DNR_WORKER_PENDING) {
        // Worker is still booting; manifest-default static rulesets are already
        // active. Check back shortly instead of creating a hidden bridge window
        // (which spawns another renderer and competes for CPU at startup).
        this.scheduleRefresh(ext, 1600);
        return;
      }
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      let usedBridge = false;
      if (!state) {
        debugLog('falling back to bridge window for', ext.id);
        usedBridge = true;
        state = await this.queryExtensionState(ext);
      }
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      if (!state || state.error) return;
      let enabledIds;
      if (ext.detailTracked) {
        enabledIds = new Set(ext.enabledRulesetIds);
      } else {
        // Electron's getEnabledRulesets() reports rulesets changed through
        // updateEnabledRulesets() but omits manifest-default enabled rulesets.
        // Merge both until we observe the extension's explicit calls.
        enabledIds = new Set();
        for (const resource of ext.manifestRuleResources.values()) {
          if (resource.enabled) enabledIds.add(resource.id);
        }
        if (Array.isArray(state.enabled)) {
          for (const id of state.enabled) {
            if (typeof id === 'string' && ext.manifestRuleResources.has(id)) enabledIds.add(id);
          }
        }
      }
      ext.enabledRulesetIds = enabledIds;
      ext.disabledRulesetIds = new Map();
      for (const [id, ids] of Object.entries(state.disabledByRuleset || {})) {
        if (Array.isArray(ids) && ids.length) ext.disabledRulesetIds.set(id, new Set(ids));
      }
      await this.syncStaticRuleSets(ext);
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      const hasInlineRules = Array.isArray(state.dynamicRules) || Array.isArray(state.sessionRules);
      const metaDynamic = typeof state.dynamicFingerprint === 'string' ? state.dynamicFingerprint : null;
      const metaSession = typeof state.sessionFingerprint === 'string' ? state.sessionFingerprint : null;
      if (!hasInlineRules) {
        // New worker shims answer with a tiny metadata payload (fingerprints
        // computed off the main thread). Only pull the full 10+ MB rule arrays
        // when something actually changed; an unchanged wake-up costs almost
        // nothing and cannot hitch the page load.
        const dynamicSame = metaDynamic !== null && metaDynamic === (ext.dynamicFingerprint || '');
        const sessionSame = metaSession !== null && metaSession === (ext.sessionFingerprint || '');
        hitchLogDnr('dnrMeta', { id: ext.id, meta: Boolean(state.meta), dynamicSame, sessionSame, metaDynamic, metaSession, existingDynamic: ext.dynamicFingerprint || '', existingSession: ext.sessionFingerprint || '', dynamicCount: state.dynamicCount, sessionCount: state.sessionCount });
        if (!dynamicSame || !sessionSame) {
          const tFull = performance.now();
          const fullState = await this.queryWorkerState(ext, { full: true });
          if (this.extensions.get(ext.runtimeId) !== ext) return;
          hitchLogDnr('dnrFullQuery', { id: ext.id, ms: Math.round(performance.now() - tFull), hasDynamic: Boolean(fullState && Array.isArray(fullState.dynamicRules)), hasSession: Boolean(fullState && Array.isArray(fullState.sessionRules)) });
          if (fullState === DNR_WORKER_PENDING) {
            this.scheduleRefresh(ext, 1600);
            return;
          }
          if (!fullState || fullState.error) return;
          state = fullState;
        }
      }
      if (Array.isArray(state.dynamicRules) || Array.isArray(state.sessionRules)) {
        const dynamicRules = Array.isArray(state.dynamicRules) ? state.dynamicRules : [];
        const tFp = performance.now();
        const dynamicFingerprint = dynamicRules.length
          ? (typeof state.dynamicFingerprint === 'string' && state.dynamicFingerprint
            ? state.dynamicFingerprint
            : (ext.dynamicRuleSet ? runtimeRulesFingerprint('dynamic', dynamicRules) : ''))
          : '';
        hitchLogDnr('dnrFingerprint', { id: ext.id, kind: 'dynamic', count: dynamicRules.length, ms: Math.round(performance.now() - tFp) });
        if (dynamicRules.length) {
          if (!ext.dynamicRuleSet || ext.dynamicFingerprint !== dynamicFingerprint) {
            const compiled = await this.compileRuntimeRuleset(ext, 'dynamic', dynamicRules, dynamicFingerprint);
            if (this.extensions.get(ext.runtimeId) !== ext) return;
            ext.dynamicRuleSet = compiled;
            ext.dynamicFingerprint = compiled ? compiled.fingerprint : dynamicFingerprint;
          }
        } else {
          ext.dynamicRuleSet = null;
          ext.dynamicFingerprint = '';
        }
        const sessionRules = Array.isArray(state.sessionRules) ? state.sessionRules : [];
        const tFpS = performance.now();
        const sessionFingerprint = sessionRules.length
          ? (typeof state.sessionFingerprint === 'string' && state.sessionFingerprint
            ? state.sessionFingerprint
            : (ext.sessionRuleSet ? runtimeRulesFingerprint('session', sessionRules) : ''))
          : '';
        hitchLogDnr('dnrFingerprint', { id: ext.id, kind: 'session', count: sessionRules.length, ms: Math.round(performance.now() - tFpS) });
        if (sessionRules.length) {
          if (!ext.sessionRuleSet || ext.sessionFingerprint !== sessionFingerprint) {
            const compiled = await this.compileRuntimeRuleset(ext, 'session', sessionRules, sessionFingerprint);
            if (this.extensions.get(ext.runtimeId) !== ext) return;
            ext.sessionRuleSet = compiled;
            ext.sessionFingerprint = compiled ? compiled.fingerprint : sessionFingerprint;
          }
        } else {
          ext.sessionRuleSet = null;
          ext.sessionFingerprint = '';
        }
      }
      if (this.extensions.get(ext.runtimeId) !== ext) return;
      this.rebuildActive(ext);
      ext.compiledReady = true;
      // An extension with no static rulesets and no runtime rules whose worker
      // could not be queried (e.g. a broken worker) has nothing to enforce;
      // tear down the fallback renderer and stop polling it until it restarts.
      const hasAnyRules = ext.activeRuleSets.length > 0;
      if (!hasAnyRules && usedBridge && ext.workerBroken && ext.manifestRuleResources.size === 0) {
        ext.dormant = true;
        try { if (ext.bridge && !ext.bridge.isDestroyed()) ext.bridge.destroy(); } catch { /* ignore */ }
        ext.bridge = null;
        ext.bridgeReady = null;
      }
    } finally {
      ext.refreshRunning = false;
      if (HITCH_DEBUG) hitchLogDnr('refreshDone', { id: ext.id, ms: Math.round(performance.now() - tRefresh), again: Boolean(ext.refreshAgain) });
      if (ext.refreshAgain) {
        ext.refreshAgain = false;
        this.scheduleRefresh(ext, 80);
      }
    }
  }

  static betterRule(current, candidate) {
    if (!current) return candidate;
    if (!candidate) return current;
    if (candidate.priority > current.priority) return candidate;
    if (candidate.priority < current.priority) return current;
    if ((dnr.ACTION_RANK[candidate.action] || 0) > (dnr.ACTION_RANK[current.action] || 0)) return candidate;
    return current;
  }

  // Returns { cancel?: boolean, redirectURL?: string } or null to allow.
  decide(details) {
    const sets = this.activeSets;
    if (sets.length === 0) return null;
    const ctx = this.contextForRequest(details);
    if (!ctx) return null;
    this.stats.requests += 1;
    const isFrameRequest = ctx.resourceType === 'mainFrame' || ctx.resourceType === 'subFrame';
    const wcId = ctx.webContentsId;
    const allowAllKey = wcId || 0;
    // A fresh top-level navigation ends any previous page's allowAllRequests.
    if (ctx.resourceType === 'mainFrame' && this.allowAll.size > 0) {
      this.clearAllowAllForWebContents(allowAllKey);
    }
    const hasAllowAll = this.allowAll.size > 0;
    let best = null;
    for (let i = 0; i < sets.length; i += 1) {
      const rule = sets[i].match(ctx);
      if (rule) best = DnrEngine.betterRule(best, rule);
    }
    if (hasAllowAll && !isFrameRequest) {
      for (const ext of this.extensions.values()) {
        const activeAllow = this.allowAll.get(`${ext.runtimeId}:${allowAllKey}`);
        if (activeAllow) best = DnrEngine.betterRule(best, activeAllow.rule);
      }
    }
    if (!best) return null;
    if (best.action === 'allowAllRequests') {
      if (isFrameRequest) {
        this.allowAll.set(`${best.runtimeId}:${allowAllKey}`, {
          rule: best,
          priority: best.priority,
          extensionId: best.runtimeId,
        });
        this.stats.allowAllFrames += 1;
      }
      this.stats.allowedByRule += 1;
      return null;
    }
    if (best.action === 'allow') {
      this.stats.allowedByRule += 1;
      return null;
    }
    if (best.action === 'block') {
      this.stats.blocked += 1;
      this.stats.lastBlock = { url: ctx.url, ruleId: best.id, extensionId: best.runtimeId, action: best.action, at: Date.now() };
      debugLog('block', ctx.resourceType, best.runtimeId, best.id, String(ctx.url).slice(0, 160));
      return { cancel: true };
    }
    if (best.action === 'redirect') {
      const target = dnr.resolveRedirect(best, ctx);
      if (target) {
        this.stats.redirected += 1;
        return { redirectURL: target };
      }
      return null;
    }
    if (best.action === 'upgradeScheme') {
      const target = dnr.resolveUpgrade(best, ctx);
      if (target) {
        this.stats.redirected += 1;
        return { redirectURL: target };
      }
      return null;
    }
    return null;
  }
}

module.exports = { DnrEngine, manifestHasDnr, findExtensionPage, runtimeRulesFingerprint };
