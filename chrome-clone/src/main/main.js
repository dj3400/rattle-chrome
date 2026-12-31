'use strict';

const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  protocol,
  net,
  session,
  shell,
  nativeTheme,
  dialog,
  Menu,
  clipboard,
  safeStorage,
  components,
  screen,
  desktopCapturer,
  nativeImage,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const https = require('node:https');
const tls = require('node:tls');
const { execFile, execFileSync } = require('node:child_process');

const { Store } = require('./store');
const { buildBookmarksHtml, parseBookmarksHtml } = require('./bookmarks-transfer');
const urlTools = require('../shared/url');
const calculator = require('../shared/calculator');
const { rankLocalSuggestions } = require('../shared/omnibox');
const { parseCoreOutput, isCoreInputCacheable } = require('../shared/core-protocol');
const IPC = require('../shared/protocol');
const safetyTools = require('./safety');
const { PasswordVault, normalizeOrigin: normalizePasswordOrigin } = require('./password-vault');
const { checkPasswordBreach, sha1Hex: breachSha1Hex } = require('./breach-check');
const { mapPrintOptions } = require('./print-options');
const crypto = require('node:crypto');
// Certificates Chromium presented on real TLS connections (hostname ->
// summary), filled by the certificate observer in registerIpc().
const observedCertificates = new Map();
const { PaymentVault } = require('./payment-vault');
const aiTools = require('./ai-service');
const googleAccountTools = require('./google-account');
const { registerDefaultProtocols, registerWebFileAssociations, registerWindowsBrowserCapabilities, isWindowsDefaultBrowser } = require('./default-browser');
const { createBoundedPromiseCache } = require('./bounded-promise-cache');
const { createLruCache } = require('./lru-cache');
const { calculateTabDropTarget } = require('../shared/tab-drop');
const { googleSuggest: requestGoogleSuggest } = require('./google-suggest');
const { readBoundedResponseBuffer, captureImageDataUrl } = require('./image-utils');
const { readManifestForShell, extensionIconDataUrl } = require('./extension-shell-metadata');
const { RattleBrowserCore, TabIdPool } = require('./rattle-browser-core');

// Feature modules that are not needed to open the first window are loaded on
// first use so startup does not parse/compile ~80 KB of optional code.
let _translateTools = null;
const getTranslateTools = () => _translateTools || (_translateTools = require('./translate'));
let _crxTools = null;
const getCrxTools = () => _crxTools || (_crxTools = require('./crx'));
let _updateTools = null;
const getUpdateTools = () => _updateTools || (_updateTools = require('./update-service'));
let _chromeImportTools = null;
const getChromeImportTools = () => _chromeImportTools || (_chromeImportTools = require('./chrome-import'));
let _chromeSyncTools = null;
const getChromeSyncTools = () => _chromeSyncTools || (_chromeSyncTools = require('./chrome-sync'));
let _extensionCompat = null;
const getExtensionCompat = () => _extensionCompat || (_extensionCompat = require('./extension-compat'));
let _savePageTools = null;
let _qrCodeTools = null;
const getQrCodeTools = () => _qrCodeTools || (_qrCodeTools = require('qrcode'));
const getSavePageTools = () => _savePageTools || (_savePageTools = require('./save-page'));

// ---------------------------------------------------------------------------
// Constants and paths
// ---------------------------------------------------------------------------

const APP_ROOT = path.join(__dirname, '..', '..');
const HITCH_DEBUG = process.env.RATTLE_HITCH_DEBUG === '1';
function hitchLog(event, data) {
  if (!HITCH_DEBUG) return;
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'hitch-debug.log'), `${(performance.now() / 1000).toFixed(3)} ${event} ${JSON.stringify(data)}\n`);
  } catch { /* debug only */ }
}

// In-process event-loop lag sampler: measures how long the main event loop
// actually blocks (independent of CDP round-trip noise). Writes drift spikes
// to the same hitch-debug.log so startup hitches can be quantified directly.
function startLoopLagSampler() {
  const INTERVAL_MS = 50;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const drift = now - last - INTERVAL_MS;
    last = now;
    if (drift > 50) hitchLog('loopLag', { ms: Math.round(drift), at: Math.round(now / 100) / 10 });
  }, INTERVAL_MS);
  timer.unref();
}
const ASSETS_DIR = path.join(APP_ROOT, 'assets');
const PAGES_DIR = path.join(APP_ROOT, 'src', 'pages');
const RENDERER_DIR = path.join(APP_ROOT, 'src', 'renderer');
const PRELOAD_DIR = path.join(APP_ROOT, 'src', 'preload');
const PERSIST_PARTITION = 'persist:rattle-chrome';

// Google sign-in rejects embedded browsers that identify as Electron in the
// HTTP User-Agent or in User-Agent Client Hints. Present a desktop Google
// Chrome identity across navigation headers, navigator.userAgent,
// navigator.userAgentData and the small window.chrome surface normal web pages
// expect. The claimed version must agree across the UA string, Client Hints,
// high-entropy hints and JavaScript APIs, and must match the installed Chrome
// this build mirrors (159.0.8154.113, measured byte-identical on the wire:
// UA, sec-ch-ua brands and GREASE spelling). Claiming the bundled engine's
// older major (156) while the UI mirrors Chrome 159 is a detectable version
// divergence: services such as Netflix serve their legacy fallback sign-in
// (email link instead of sign-in code) to older majors. When the bundled
// Chromium reaches major >= 159 its real version is claimed instead, so the
// identity never trails the engine. RATTLE_CHROME_COMPAT_VERSION overrides
// the full version (used to verify against a specific Chrome build).
const CHROME_COMPAT_FLOOR_FULL = '159.0.8154.113';
const engineChromeFull = String(process.versions.chrome || '');
const engineChromeMajor = Number(engineChromeFull.split('.')[0] || 0);
const CHROME_COMPAT_FULL = String(
  process.env.RATTLE_CHROME_COMPAT_VERSION
  || (engineChromeMajor >= 159 ? engineChromeFull : CHROME_COMPAT_FLOOR_FULL),
);
const CHROME_COMPAT_MAJOR = CHROME_COMPAT_FULL.split('.')[0] || '159';
// The GREASE brand string rotates per Chromium major; match the value real
// Chrome emits for the claimed major so Client Hints stay self-consistent.
const CHROME_COMPAT_GREASE = Number(CHROME_COMPAT_MAJOR) >= 159 ? 'Not/A)Brand' : 'Not:A-Brand';
function detectWindowsPlatformVersion() {
  if (process.platform !== 'win32') return '15.0.0';
  try {
    const parts = String(os.release() || '').split('.');
    const build = Number(parts[2] || 0);
    // Chromium's UA-CH platformVersion mapping for Windows.
    if (build >= 26100) return '19.0.0'; // Windows 11 24H2/25H2
    if (build >= 22000) return '15.0.0'; // Windows 11 21H2-23H2
    if (build > 0) return '10.0.0'; // Windows 10
  } catch { /* fall through */ }
  return '15.0.0';
}
const CHROME_COMPAT_PLATFORM_VERSION = detectWindowsPlatformVersion();
const CHROME_COMPAT_DEVICE_MEMORY = (() => {
  let gb = os.totalmem() / (1024 * 1024 * 1024);
  let bucket = 0.25;
  while (bucket < gb && bucket < 32) bucket *= 2;
  return String(bucket);
})();
// Brand list/order and GREASE brand must match what real Chrome generates
// for the claimed major version ("Not/A)Brand";v="8" on Chrome 159,
// "Not:A-Brand";v="8" below it). A stale "Not_A Brand";v="24" list made the spoofed Chrome
// identity on documents/scripts contradict the native Chromium hints the same
// browser sent on images, fonts and pings, which fingerprinting sites (e.g.
// Amazon sign-in) can detect.
const CHROME_COMPAT_BRANDS = [
  { brand: 'Google Chrome', version: CHROME_COMPAT_MAJOR },
  { brand: CHROME_COMPAT_GREASE, version: '8' },
  { brand: 'Chromium', version: CHROME_COMPAT_MAJOR },
];
const CHROME_COMPAT_FULL_BRANDS = [
  { brand: 'Google Chrome', version: CHROME_COMPAT_FULL },
  { brand: CHROME_COMPAT_GREASE, version: '8.0.0.0' },
  { brand: 'Chromium', version: CHROME_COMPAT_FULL },
];
const CHROME_COMPAT_SEC_CH_UA = CHROME_COMPAT_BRANDS.map((item) => `"${item.brand}";v="${item.version}"`).join(', ');
const CHROME_COMPAT_SEC_CH_UA_FULL = CHROME_COMPAT_FULL_BRANDS.map((item) => `"${item.brand}";v="${item.version}"`).join(', ');

const CHROME_COMPAT_PAGE_SCRIPT = `(() => {
  try {
    const brands = ${JSON.stringify(CHROME_COMPAT_BRANDS)};
    const fullVersionList = ${JSON.stringify(CHROME_COMPAT_FULL_BRANDS)};
    const uaFullVersion = ${JSON.stringify(CHROME_COMPAT_FULL)};
    const platform = 'Windows';
    const platformVersion = ${JSON.stringify(CHROME_COMPAT_PLATFORM_VERSION)};
    const data = {
      brands,
      mobile: false,
      platform,
      getHighEntropyValues: async (hints) => {
        const out = { brands, mobile: false, platform };
        const wanted = new Set(Array.isArray(hints) ? hints : []);
        if (wanted.has('architecture')) out.architecture = 'x86';
        if (wanted.has('bitness')) out.bitness = '64';
        if (wanted.has('brands')) out.brands = brands;
        if (wanted.has('fullVersionList')) out.fullVersionList = fullVersionList;
        if (wanted.has('model')) out.model = '';
        if (wanted.has('platformVersion')) out.platformVersion = platformVersion;
        if (wanted.has('uaFullVersion')) out.uaFullVersion = uaFullVersion;
        if (wanted.has('wow64')) out.wow64 = false;
        if (wanted.has('formFactors')) out.formFactors = ['Desktop'];
        return out;
      },
      toJSON() { return { brands, mobile: false, platform }; },
    };
    Object.defineProperty(Navigator.prototype, 'userAgentData', {
      configurable: true,
      enumerable: true,
      get() { return data; },
    });
    const languages = Object.freeze(['en-US', 'en']);
    Object.defineProperty(Navigator.prototype, 'languages', {
      configurable: true,
      enumerable: true,
      get() { return languages; },
    });
    const chrome = window.chrome || {};
    // Key order matches real Chrome's window.chrome surface
    // (Object.keys -> [loadTimes, csi, app], measured against Chrome 159).
    if (!chrome.loadTimes) {
      // Key order measured against Chrome 159: requestTime first, then
      // load progression, navigationType, spdy/npn, connectionInfo last.
      chrome.loadTimes = () => ({
        requestTime: Date.now() / 1000,
        startLoadTime: Date.now() / 1000,
        commitLoadTime: Date.now() / 1000,
        finishDocumentLoadTime: 0,
        finishLoadTime: 0,
        firstPaintTime: 0,
        firstPaintAfterLoadTime: 0,
        navigationType: 'Other',
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
        npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false,
        connectionInfo: 'h2',
      });
    }
    if (!chrome.csi) chrome.csi = () => ({ startE: Date.now(), onloadT: Date.now(), pageT: 0, tran: 15 });
    if (!chrome.app) {
      chrome.app = {
        isInstalled: false,
        getDetails: () => null,
        getIsInstalled: () => false,
        installState: () => 'not_installed',
        runningState: () => 'cannot_run',
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
      };
    }
    window.chrome = chrome;
    // Permissions.query / Notification.permission parity: Electron's boolean
    // permission-check handler can only answer granted/denied, so undecided
    // permissions reported "denied" where real Chrome reports "prompt"
    // (Notification.permission "default"). Report the persisted per-origin
    // decision injected by the main process, defaulting to "prompt".
    try {
      const PERM_STATES = __RATTLE_PERM_STATES__;
      if (navigator.permissions && typeof navigator.permissions.query === 'function') {
        const nativeQuery = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = (descriptor) => {
          try {
            const name = descriptor && descriptor.name;
            if (name && Object.prototype.hasOwnProperty.call(PERM_STATES, name)) {
              return Promise.resolve({ name, state: PERM_STATES[name], onchange: null });
            }
          } catch { /* fall through to native */ }
          return nativeQuery(descriptor);
        };
      }
      if (window.Notification && PERM_STATES.notifications) {
        const np = PERM_STATES.notifications === 'allow' ? 'granted'
          : PERM_STATES.notifications === 'deny' ? 'denied' : 'default';
        try { Object.defineProperty(window.Notification, 'permission', { value: np, configurable: true }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  } catch { /* page may have frozen navigator */ }
})();`;

const TAB_STRIP_HEIGHT = 40;
const TOOLBAR_HEIGHT = 46;
const BOOKMARKS_BAR_HEIGHT = 34;
// Memory Saver: background tabs are discarded after two minutes idle, or
// sooner when total private memory exceeds the soft budget.
const TAB_DISCARD_IDLE_MS = Math.max(15000, Number(process.env.RATTLE_TAB_DISCARD_MS) || 120000);
const TAB_MEDIA_IDLE_MS = Math.max(TAB_DISCARD_IDLE_MS, Number(process.env.RATTLE_TAB_MEDIA_DISCARD_MS) || 10 * 60 * 1000);
const TAB_MEMORY_SWEEP_MS = Math.max(1000, Number(process.env.RATTLE_MEMORY_SWEEP_MS) || 20000);
// Video sites are expensive to wake (player script + media manifest + buffer);
// keeping a paused YouTube/Netflix tab warm for 10 minutes avoids a ~1.5-3 s
// reload snag when the user switches back. Memory pressure still evicts them.
function isMediaTabUrl(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
    return /(^|\.)(youtube\.com|youtu\.be|netflix\.com|primevideo\.com|hulu\.com|disneyplus\.com|spotify\.com|twitch\.tv|max\.com|peacocktv\.com)$/.test(host);
  } catch { return false; }
}
// Chat, meeting and collaboration sites hold a live WebSocket/WebRTC session.
// Discarding their background tab closes that session, so the user drops out
// of Discord (or a call) whenever they use another tab. Never discard these.
function isLiveConnectionTabUrl(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
    return /(^|\.)(discord\.com|discordapp\.com|discord\.gg|slack\.com|web\.whatsapp\.com|messenger\.com|meet\.google\.com|teams\.microsoft\.com|zoom\.us|web\.telegram\.org)$/.test(host);
  } catch { return false; }
}
// Scale the soft memory budget with installed RAM instead of discarding tabs
// at a fixed 560 MB forever. On a 32 GB machine a 560 MB cap made Memory Saver
// reload every background tab during normal browsing (the tab-switch reload
// looked like a slow page load); 8% of RAM capped at 1.5 GB still keeps Rattle
// lighter than Chrome while leaving enough headroom to keep recent tabs warm.
const TAB_MEMORY_PRESSURE_BYTES = (() => {
  const overrideMb = Number(process.env.RATTLE_TAB_MEMORY_LIMIT_MB);
  if (Number.isFinite(overrideMb) && overrideMb > 0) {
    return Math.max(128 * 1024 * 1024, overrideMb * 1024 * 1024);
  }
  let totalBytes = 0;
  try { totalBytes = os.totalmem(); } catch { totalBytes = 0; }
  const adaptive = totalBytes > 0 ? Math.round(totalBytes * 0.08) : 560 * 1024 * 1024;
  return Math.max(640 * 1024 * 1024, Math.min(1536 * 1024 * 1024, adaptive));
})();

const INTERNAL_PAGE_FILES = {
  newtab: 'newtab.html',
  'new-tab-page': 'newtab.html',
  history: 'history.html',
  downloads: 'downloads.html',
  bookmarks: 'bookmarks.html',
  settings: 'settings.html',
  extensions: 'extensions.html',
  version: 'version.html',
  error: 'error.html',
  unknown: 'unknown.html',
  'password-manager': 'passwords.html',
  passwords: 'passwords.html',
  'safe-browsing': 'safe-browsing.html',
  'ai-mode': 'ai-mode.html',
  'reading-list': 'reading-list.html',
  print: 'print.html',
  'save-page': 'save-page.html',
  lens: 'lens.html',
  'task-manager': 'task-manager.html',
};

const PAGES = Object.values(INTERNAL_PAGE_FILES);

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'rattle',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let store = null;
let passwordVault = null;
// Session cache for breach checks: full SHA-1 hex -> breach count.
const breachCheckCache = new Map();
let paymentVault = null;
let aiConfig = aiTools.DEFAULT_CONFIG;
let aiApiKey = '';
let accountRefreshTimer = null;
let accountRefreshInFlight = null;
let aiKeyEncrypted = false;
let threatList = safetyTools.emptyThreatList();
const pendingDangerousDownloads = new Map(); // download record id -> request
let nextWindowId = 0;
const controllers = new Set();
let triggerStartupExtensions = null;
const controllerByShell = new Map();
const controllerByWindow = new Map();
const tabRegistry = new Map(); // webContents.id -> { controller, tab }

// Cross-window tab drag support. HTML5 drag events never reach another
// BrowserWindow, so while a tab drag is in flight the main process polls
// the OS cursor position; on dragend it can then tell which window (if
// any) the tab was dropped over.
let tabDragTransfer = null;
function clearTabDragTarget(drag) {
  if (!drag || (!drag.targetController && !drag.target)) return;
  if (drag.targetController) {
    drag.targetController.sendToShell({ type: 'ui:tab-drop-indicator', target: null });
  }
  drag.target = null;
  drag.targetController = null;
  drag.targetKey = '';
}
function sameScreenPoint(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y);
}
async function updateTabDragTarget(drag) {
  if (tabDragTransfer !== drag) return;
  let point;
  try { point = screen.getCursorScreenPoint(); drag.point = point; } catch { return; }
  const query = (drag.querySequence || 0) + 1;
  drag.querySequence = query;
  if (drag.queryInFlight) return;
  const hit = controllerAtScreenPoint(point, drag.controller);
  if (!hit || Boolean(hit.controller.incognito) !== Boolean(drag.controller.incognito)) {
    clearTabDragTarget(drag);
    return;
  }
  const targetController = hit.controller;
  drag.queryInFlight = true;
  try {
    const target = await targetController.tabDropTargetAtScreenPoint(point, { minIndex: targetController.pinnedCount() });
    if (tabDragTransfer !== drag || drag.querySequence !== query || !sameScreenPoint(point, drag.point)) return;
    if (!target) {
      clearTabDragTarget(drag);
      return;
    }
    const key = JSON.stringify(target);
    if (drag.targetController === targetController && drag.targetKey === key) return;
    if (drag.targetController && drag.targetController !== targetController) {
      drag.targetController.sendToShell({ type: 'ui:tab-drop-indicator', target: null });
    }
    drag.target = target;
    drag.targetController = targetController;
    drag.targetKey = key;
    targetController.sendToShell({ type: 'ui:tab-drop-indicator', target });
  } catch { /* the target shell may be closing or navigating */ } finally {
    drag.queryInFlight = false;
  }
}
function beginTabDragTransfer(controller, tabId) {
  endTabDragTransfer();
  const drag = {
    controller, tabId, point: null, target: null, targetController: null, targetKey: '',
    querySequence: 0, queryInFlight: false, timer: null, deadline: null,
  };
  try { drag.point = screen.getCursorScreenPoint(); } catch { /* ignore */ }
  drag.timer = setInterval(() => { updateTabDragTarget(drag).catch(() => {}); }, 40);
  if (drag.timer.unref) drag.timer.unref();
  drag.deadline = setTimeout(() => { if (tabDragTransfer === drag) endTabDragTransfer(); }, 60000);
  if (drag.deadline.unref) drag.deadline.unref();
  tabDragTransfer = drag;
  updateTabDragTarget(drag).catch(() => {});
}
function endTabDragTransfer() {
  const drag = tabDragTransfer;
  tabDragTransfer = null;
  if (drag) {
    if (drag.timer) clearInterval(drag.timer);
    if (drag.deadline) clearTimeout(drag.deadline);
    drag.querySequence = (drag.querySequence || 0) + 1;
    clearTabDragTarget(drag);
  }
  return drag;
}
function controllerAtScreenPoint(point, exclude) {
  if (!point) return null;
  for (const candidate of controllers) {
    if (candidate === exclude || !candidate.win || candidate.win.isDestroyed()) continue;
    let bounds;
    try { bounds = candidate.win.getBounds(); } catch { continue; }
    if (point.x >= bounds.x && point.x < bounds.x + bounds.width
      && point.y >= bounds.y && point.y < bounds.y + bounds.height) {
      return { controller: candidate, bounds };
    }
  }
  return null;
}
const configuredSessions = new WeakSet();
let dnrEngineInstance = null;
const extensionPermissionCache = new Map();

function refreshExtensionPermissions(dir, ...ids) {
  let details = { permissions: [], hostPermissions: [] };
  try { details = getExtensionCompat().readPermissionDetails(dir); } catch { /* unreadable manifest/metadata */ }
  const permissions = new Set(details.permissions);
  const hostPermissions = new Set(details.hostPermissions);
  const resolvedDir = dir ? path.resolve(dir) : '';
  for (const raw of ids) {
    const id = String(raw || '');
    if (id) extensionPermissionCache.set(id, { dir: resolvedDir, permissions, hostPermissions });
  }
}

function clearExtensionPermissions(...ids) {
  for (const raw of ids) {
    const id = String(raw || '');
    if (id) extensionPermissionCache.delete(id);
  }
}

function extensionPermissionState(runtimeId) {
  const id = String(runtimeId || '');
  if (!id) return null;
  const ext = store && Array.isArray(store.data.extensions)
    ? store.data.extensions.find((item) => item && (item.id === id || item.runtimeId === id))
    : null;
  if (ext && ext.enabled === false) return null;
  let cached = extensionPermissionCache.get(id);
  if (cached && ext && typeof ext.path === 'string' && cached.dir !== path.resolve(ext.path)) cached = null;
  if (!cached && ext && typeof ext.path === 'string') {
    refreshExtensionPermissions(ext.path, id, ext.id, ext.runtimeId);
    cached = extensionPermissionCache.get(id);
  }
  return cached || null;
}

function extensionHasPermission(runtimeId, permission) {
  const state = extensionPermissionState(runtimeId);
  return Boolean(state && state.permissions && state.permissions.has(permission));
}

function requireExtensionPermission(runtimeId, permission) {
  if (!extensionHasPermission(runtimeId, permission)) {
    throw new Error(`Extension does not have the "${permission}" permission`);
  }
}

function extensionHasHostPermissionForUrl(runtimeId, url) {
  const state = extensionPermissionState(runtimeId);
  if (!state) return false;
  const hostPermissions = state.hostPermissions || new Set();
  return [...hostPermissions].some((pattern) => getExtensionCompat().hostPermissionMatches(pattern, url));
}

function requireExtensionCookiePermission(runtimeId, url) {
  requireExtensionPermission(runtimeId, 'cookies');
  if (url !== undefined && !extensionHasHostPermissionForUrl(runtimeId, url)) {
    throw new Error(`Extension does not have host permission for the "${url}" URL`);
  }
}

function extensionCaptureUrl(tab) {
  if (!tab) return '';
  try {
    if (tab.wc && !tab.wc.isDestroyed()) {
      const current = tab.wc.getURL();
      if (current) return current;
    }
  } catch { /* tab is going away */ }
  return tab.actualUrl || tab.targetUrl || tab.url || '';
}

function extensionActiveTabOrigin(tab) {
  try {
    const parsed = new URL(extensionCaptureUrl(tab));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch { return ''; }
}

function grantExtensionActiveTab(runtimeId, tab) {
  const id = String(runtimeId || '');
  if (!id || !tab || !extensionHasPermission(id, 'activeTab')) return false;
  const origin = extensionActiveTabOrigin(tab);
  if (!origin) return false;
  if (!tab.__rattleActiveTabGrants) tab.__rattleActiveTabGrants = new Map();
  tab.__rattleActiveTabGrants.set(id, origin);
  return true;
}

function extensionHasActiveTabGrant(runtimeId, tab) {
  const id = String(runtimeId || '');
  const grants = tab && tab.__rattleActiveTabGrants;
  const grantedOrigin = grants && grants.get(id);
  if (!grantedOrigin) return false;
  if (extensionActiveTabOrigin(tab) !== grantedOrigin) {
    grants.delete(id);
    return false;
  }
  return true;
}

function clearExtensionActiveTabGrants(runtimeId) {
  const id = String(runtimeId || '');
  if (!id) return;
  for (const controller of controllers) {
    for (const tab of controller.tabs.values()) {
      if (tab && tab.__rattleActiveTabGrants) tab.__rattleActiveTabGrants.delete(id);
    }
  }
}

function extensionHasHostPermission(runtimeId, tab) {
  return extensionHasHostPermissionForUrl(runtimeId, extensionCaptureUrl(tab));
}

function extensionHasCapturePermission(runtimeId, tab) {
  if (!extensionPermissionState(runtimeId)) return false;
  return extensionHasHostPermission(runtimeId, tab) || extensionHasActiveTabGrant(runtimeId, tab);
}

function ensureDnrEngine() {
  if (!dnrEngineInstance) {
    const { DnrEngine } = require('./dnr-engine');
    dnrEngineInstance = new DnrEngine({
      partition: PERSIST_PARTITION,
      preloadPath: path.join(PRELOAD_DIR, 'extension-bridge-preload.js'),
    });
    // Defer DNR refreshes while any tab is loading: extension workers wake
    // on navigation, and their state queries/compiles landing mid-load made
    // pages (YouTube especially) feel slower than in Chrome.
    dnrEngineInstance.refreshGate = () => {
      for (const controller of controllers) {
        for (const tab of controller.tabs.values()) {
          if (tab && tab.isLoading) return false;
        }
      }
      return true;
    };
  }
  return dnrEngineInstance;
}

function dnrDisabledByEnv() {
  return process.env.RATTLE_DISABLE_DNR === '1';
}

function dnrRegisterExtension(dir, loaded, meta) {
  refreshExtensionPermissions(dir, meta && meta.id, meta && meta.runtimeId, loaded && loaded.id);
  if (dnrDisabledByEnv()) return;
  try {
    const engine = ensureDnrEngine();
    const ses = session.fromPartition(PERSIST_PARTITION);
    engine.install(ses);
    installExtensionWorkerBridge(ses);
    engine.registerExtension(dir, loaded, meta).catch((error) => {
      console.warn('[adblock] extension registration failed:', error && error.message ? error.message : error);
    });
  } catch (error) {
    console.warn('[adblock] extension registration failed:', error && error.message ? error.message : error);
  }
}

function dnrUnregisterExtension(...ids) {
  clearExtensionPermissions(...ids);
  if (dnrDisabledByEnv()) return;
  try {
    const engine = ensureDnrEngine();
    for (const id of ids) {
      if (id) engine.unregisterExtension(id);
    }
  } catch (error) {
    console.warn('[adblock] extension unregistration failed:', error && error.message ? error.message : error);
  }
}

// ---------------------------------------------------------------------------
// Extension API bridge (service worker -> real browser state)
// ---------------------------------------------------------------------------
// Electron's extension runtime omits several chrome.* APIs inside extension
// service workers. The service-worker preload exposes __rattleExtBridge and
// the compatibility shim forwards tabs/windows/downloads/storage.session calls
// here so extensions operate on the real Rattle Chrome tab/window model.

const extTabIdByObject = new WeakMap();
const extTabRefs = new Map(); // numeric extension tab id -> { controller, tabId }
let extTabSeq = 0;
const extDownloadIds = new Map(); // store download id -> numeric extension download id
const extDownloadRecords = new Map(); // numeric id -> store download id
let extDownloadSeq = 0;
const pendingExtensionDownloadRequests = new Map(); // webContents id -> pending extension downloads
let extensionWorkerBridgeInstance = null;
const extensionInsertedCss = new Map(); // numerical tab id -> [{ css, key }]
const extensionRegisteredScripts = new Map(); // runtimeId -> [{ id, matches, excludeMatches, js, css, runAt, allFrames }]
const extensionScriptInjectTimers = new Map(); // `${tabId}|idle|${url}` -> timeout
const extensionScriptInjectedKeys = new Set(); // `${tabId}|${runtimeId}|${scriptId}|${url}`
const extensionUrlPatternRegexCache = new Map();
const extensionInjectionFileCache = createLruCache(512, {
  maxBytes: 16 * 1024 * 1024,
  byteSize: (entry) => entry.bytes,
});
const extensionDirRuntimeCache = createLruCache(64);
const restoredExtensionIds = new Set();

function setExtensionRestored(ext, restored) {
  for (const id of [ext && ext.id, ext && ext.runtimeId]) {
    if (!id) continue;
    if (restored) restoredExtensionIds.add(String(id));
    else restoredExtensionIds.delete(String(id));
  }
}

function ensureExtensionWorkerBridge() {
  if (!extensionWorkerBridgeInstance) {
    const { ExtensionWorkerBridge } = require('./extension-worker-bridge');
    extensionWorkerBridgeInstance = new ExtensionWorkerBridge({
      handlers: buildExtensionWorkerHandlers(),
    });
  }
  return extensionWorkerBridgeInstance;
}

function installExtensionWorkerBridge(ses) {
  try {
    const bridge = ensureExtensionWorkerBridge();
    // The constructor owns the stable handler set. Rebuilding it for every
    // extension registration only allocates another large closure graph.
    bridge.install(ses);
  } catch (error) {
    console.warn('[extensions] API bridge unavailable:', error && error.message ? error.message : error);
  }
}

function hasExtensionWorkerListeners() {
  return Boolean(extensionWorkerBridgeInstance
    && extensionWorkerBridgeInstance.workersByVersion
    && extensionWorkerBridgeInstance.workersByVersion.size > 0);
}

function broadcastExtensionEvent(channel, ...args) {
  if (!hasExtensionWorkerListeners()) return;
  try {
    extensionWorkerBridgeInstance.broadcast(channel, ...args);
  } catch { /* no listeners yet */ }
}

const extensionCookieChangeCauses = {
  inserted: 'explicit',
  'inserted-no-change-overwrite': 'overwrite',
  'inserted-no-value-change-overwrite': 'overwrite',
  explicit: 'explicit',
  overwrite: 'overwrite',
  expired: 'expired',
  evicted: 'evicted',
  'expired-overwrite': 'expired',
};

function extensionCookieFor(cookie) {
  if (!cookie) return null;
  const result = {
    name: String(cookie.name || ''),
    value: String(cookie.value || ''),
    domain: String(cookie.domain || ''),
    path: String(cookie.path || '/'),
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    session: Boolean(cookie.session),
  };
  if (Number.isFinite(cookie.expirationDate)) result.expirationDate = cookie.expirationDate;
  if (typeof cookie.hostOnly === 'boolean') result.hostOnly = cookie.hostOnly;
  if (cookie.sameSite && cookie.sameSite !== 'unspecified') result.sameSite = cookie.sameSite;
  return result;
}

function extensionCookieChangeCause(cause) {
  return extensionCookieChangeCauses[cause] || 'explicit';
}

function extensionCookieVisibleToExtension(runtimeId, cookie) {
  const state = extensionPermissionState(runtimeId);
  return Boolean(state && state.permissions && state.permissions.has('cookies')
    && getExtensionCompat().cookieHasHostPermission(state.hostPermissions, cookie));
}

function broadcastExtensionCookieEvent(change) {
  if (!hasExtensionWorkerListeners()) return;
  try {
    extensionWorkerBridgeInstance.broadcastFiltered(
      'cookies.onChanged',
      (runtimeId) => extensionCookieVisibleToExtension(runtimeId, change && change.cookie),
      change,
    );
  } catch { /* no listeners yet */ }
}

function broadcastExtensionDownloadEvent(channel, ...args) {
  if (!hasExtensionWorkerListeners()) return;
  try {
    extensionWorkerBridgeInstance.broadcastFiltered(
      channel,
      (runtimeId) => extensionHasPermission(runtimeId, 'downloads'),
      ...args,
    );
  } catch { /* no listeners yet */ }
}

function allocateFallbackExtensionTabId(controller, tab) {
  // A discarded tab has no WebContents id yet. Reserve live ids as well as
  // existing extension ids so a later fallback cannot collide with a tab that
  // is about to be queried or restored.
  const reserved = new Set(extTabRefs.keys());
  for (const entry of tabRegistry.values()) {
    const wc = entry && entry.tab && entry.tab.wc;
    if (wc) reserved.add(Number(wc.id) || 0);
  }
  let id;
  do { id = ++extTabSeq; } while (reserved.has(id));
  extTabIdByObject.set(tab, id);
  extTabRefs.set(id, { controller, tabId: tab.id, tab });
  return id;
}

function getExtensionTabId(controller, tab) {
  if (!tab) return -1;
  // Chromium reports sender.tab.id to content scripts / service workers as the
  // tab WebContents' id. Extension APIs (scripting.insertCSS/executeScript,
  // tabs.*, webNavigation relays) must use the same numeric id or a blocker's
  // cosmetic CSS lands in the wrong tab. Keep the id derived from the live
  // WebContents and refresh the lookup whenever a discarded tab gets a new one.
  let liveWcId = 0;
  try {
    if (tab.wc && !tab.wc.isDestroyed()) liveWcId = Number(tab.wc.id) || 0;
  } catch { liveWcId = 0; }
  let id = extTabIdByObject.get(tab);
  if (liveWcId) {
    if (id !== liveWcId) {
      // If this live id was temporarily used as a discarded tab's fallback,
      // move that tab to a fresh fallback instead of creating duplicate ids.
      const liveRef = extTabRefs.get(liveWcId);
      if (liveRef && liveRef.tab && liveRef.tab !== tab) {
        allocateFallbackExtensionTabId(liveRef.controller, liveRef.tab);
      }
      const previousRef = id ? extTabRefs.get(id) : null;
      if (previousRef && previousRef.tab === tab) extTabRefs.delete(id);
      id = liveWcId;
      extTabIdByObject.set(tab, id);
      extTabRefs.set(id, { controller, tabId: tab.id, tab });
    }
    return id;
  }
  if (!id) return allocateFallbackExtensionTabId(controller, tab);
  return id;
}

function removeExtensionTabMapping(tab) {
  if (!tab) return;
  const id = extTabIdByObject.get(tab);
  if (id) {
    extTabIdByObject.delete(tab);
    const ref = extTabRefs.get(id);
    // Never remove another tab's mapping if an old stale id was reused.
    if (ref && ref.tab === tab) extTabRefs.delete(id);
  }
}

function findExtensionTab(numericId) {
  const ref = extTabRefs.get(Number(numericId));
  if (!ref) return null;
  const controller = ref.controller;
  if (!controllers.has(controller) || !controller.win || controller.win.isDestroyed()) {
    extTabRefs.delete(Number(numericId));
    return null;
  }
  const tab = controller.tabs.get(ref.tabId);
  if (!tab) {
    extTabRefs.delete(Number(numericId));
    return null;
  }
  return { controller, tab };
}

function focusedBrowserController() {
  try {
    const win = BrowserWindow.getFocusedWindow();
    if (win && controllerByWindow.has(win.id)) return controllerByWindow.get(win.id);
  } catch { /* fall through */ }
  for (const controller of controllers) {
    if (!controller.incognito && controller.win && !controller.win.isDestroyed()) return controller;
  }
  for (const controller of controllers) {
    if (controller.win && !controller.win.isDestroyed()) return controller;
  }
  return null;
}

function extensionTabFor(controller, tab, runtimeId) {
  if (!controller || !tab) return undefined;
  const id = getExtensionTabId(controller, tab);
  let url = '';
  const actual = tab.actualUrl || tab.targetUrl || '';
  if (actual && !/^rattle:\/\//i.test(actual)) url = actual;
  else if (tab.url && !/^rattle:\/\//i.test(tab.url)) url = tab.url;
  else url = actual || tab.url || '';
  let index = controller.tabOrder.indexOf(tab.id);
  if (index < 0) index = 0;
  const active = controller.activeTabId === tab.id;
  const status = tab.isLoading ? 'loading' : 'complete';
  const info = {
    id,
    index,
    windowId: controller.id,
    active,
    highlighted: active,
    selected: active,
    pinned: Boolean(tab.isPinned),
    audible: Boolean(tab.isAudible),
    mutedInfo: { muted: Boolean(tab.muted) },
    discarded: Boolean(tab.discarded),
    autoDiscardable: true,
    groupId: typeof tab.groupId === 'number' ? tab.groupId : -1,
    incognito: Boolean(controller.incognito),
    status,
    title: tab.title || '',
    url,
    lastAccessed: Number(tab.lastActiveAt) || 0,
  };
  if (tab.favicon && /^(https?:|data:image\/)/i.test(tab.favicon) && tab.favicon.length <= 4096) info.favIconUrl = tab.favicon;
  if (status === 'loading') info.pendingUrl = url;
  if (!runtimeId || !extensionHasTabMetadataPermission(runtimeId, tab)) {
    delete info.title;
    delete info.url;
    delete info.pendingUrl;
    delete info.favIconUrl;
  }
  return info;
}

function extensionHasTabMetadataPermission(runtimeId, tab) {
  if (!extensionPermissionState(runtimeId)) return false;
  if (extensionHasPermission(runtimeId, 'tabs')) return true;
  return extensionHasHostPermission(runtimeId, tab) || extensionHasActiveTabGrant(runtimeId, tab);
}

function extensionWindowFor(controller, populate = false, runtimeId) {
  if (!controller || !controller.win || controller.win.isDestroyed()) return undefined;
  let bounds = { x: 0, y: 0, width: 1280, height: 860 };
  try { bounds = controller.win.getBounds(); } catch { /* ignore */ }
  let focused = false;
  try { focused = controller.win.isFocused(); } catch { /* ignore */ }
  let state = 'normal';
  try {
    if (controller.win.isMinimized()) state = 'minimized';
    else if (controller.win.isFullScreen()) state = 'fullscreen';
    else if (controller.win.isMaximized()) state = 'maximized';
  } catch { /* ignore */ }
  const win = {
    id: controller.id,
    focused,
    top: bounds.y,
    left: bounds.x,
    width: bounds.width,
    height: bounds.height,
    incognito: Boolean(controller.incognito),
    type: 'normal',
    state,
  };
  if (populate) {
    win.tabs = controller.tabOrder
      .map((tabId) => controller.tabs.get(tabId))
      .filter(Boolean)
      .map((tab) => extensionTabFor(controller, tab, runtimeId))
      .filter(Boolean);
  }
  return win;
}

function matchExtensionUrlPattern(pattern, url) {
  if (!pattern) return true;
  const text = String(pattern);
  const value = String(url || '');
  if (text === '<all_urls>') return /^(https?|file|ftp):/i.test(value);
  if (!text.includes('://')) return value.includes(text.replace(/\*/g, ''));
  const match = /^(\*|https?|file|ftp):\/\/([^/]*)(\/.*)?$/.exec(text);
  if (!match) return value.startsWith(text.replace(/\*/g, ''));
  const scheme = match[1] === '*' ? 'https?' : match[1];
  let host = match[2] || '';
  const pathPart = match[3] || '/*';
  let hostRegex = '';
  if (host === '*') hostRegex = '[^/]+';
  else if (host.startsWith('*.')) hostRegex = '(?:[^/]+\\.)?' + host.slice(2).replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  else hostRegex = host.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const pathRegex = pathPart.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*').replace(/\*/g, '.*');
  const cacheKey = text;
  let compiled = extensionUrlPatternRegexCache.get(cacheKey);
  if (compiled === undefined) {
    try {
      compiled = new RegExp('^' + scheme + '://' + hostRegex + pathRegex + '$', 'i');
    } catch {
      compiled = null;
    }
    if (extensionUrlPatternRegexCache.size >= 512) extensionUrlPatternRegexCache.clear();
    extensionUrlPatternRegexCache.set(cacheKey, compiled);
  }
  return compiled ? compiled.test(value) : false;
}

function queryExtensionTabs(runtimeId, query = {}) {
  const current = focusedBrowserController();
  const results = [];
  const targetWindowId = query.windowId === -2 ? (current ? current.id : undefined) : query.windowId;
  const currentWindowOnly = Boolean(query.currentWindow);
  const lastFocusedOnly = Boolean(query.lastFocusedWindow);
  for (const controller of controllers) {
    if (!controller || controller.incognito) continue;
    if (!controller.win || controller.win.isDestroyed()) continue;
    if (query.windowType && query.windowType !== 'normal') continue;
    if (targetWindowId != null && controller.id !== targetWindowId) continue;
    if (query.windowId === -1) continue;
    if (currentWindowOnly && current && controller.id !== current.id) continue;
    if (lastFocusedOnly && current && controller.id !== current.id) continue;
    for (const tabId of controller.tabOrder) {
      const tab = controller.tabs.get(tabId);
      if (!tab) continue;
      const info = extensionTabFor(controller, tab, runtimeId);
      if (!info) continue;
      if (query.active != null && info.active !== Boolean(query.active)) continue;
      if (query.highlighted != null && info.highlighted !== Boolean(query.highlighted)) continue;
      if (query.pinned != null && info.pinned !== Boolean(query.pinned)) continue;
      if (query.audible != null && info.audible !== Boolean(query.audible)) continue;
      if (query.muted != null && Boolean(info.mutedInfo.muted) !== Boolean(query.muted)) continue;
      if (query.discarded != null && info.discarded !== Boolean(query.discarded)) continue;
      if (query.autoDiscardable != null && info.autoDiscardable !== Boolean(query.autoDiscardable)) continue;
      if (query.status != null && info.status !== query.status) continue;
      if (query.title != null && (!Object.prototype.hasOwnProperty.call(info, 'title') || !matchExtensionUrlPattern(query.title, info.title))) continue;
      if (query.url != null && (!Object.prototype.hasOwnProperty.call(info, 'url') || !matchExtensionUrlPattern(query.url, info.url))) continue;
      if (typeof query.index === 'number' && info.index !== query.index) continue;
      if (query.groupId != null && info.groupId !== Number(query.groupId)) continue;
      if (query.tabId != null && info.id !== Number(query.tabId)) continue;
      results.push(info);
    }
  }
  return results;
}

function extensionDownloadChromeState(state) {
  if (state === 'progressing') return 'in_progress';
  if (state === 'completed') return 'complete';
  if (state === 'cancelled' || state === 'blocked' || state === 'interrupted') return 'interrupted';
  return state || 'in_progress';
}

function extensionDownloadId(recordId) {
  const key = String(recordId || '');
  if (!extDownloadIds.has(key)) {
    const id = ++extDownloadSeq;
    extDownloadIds.set(key, id);
    extDownloadRecords.set(id, key);
  }
  return extDownloadIds.get(key);
}

function resolveExtensionDownloadRecordId(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && extDownloadRecords.has(numeric)) return extDownloadRecords.get(numeric);
  if (typeof value === 'string' && value) return value;
  return null;
}

function extensionDownloadRequestKey(webContents) {
  try { return webContents && !webContents.isDestroyed() ? String(webContents.id) : 'session'; } catch { return 'session'; }
}

function removePendingExtensionDownload(request) {
  if (!request) return;
  const list = pendingExtensionDownloadRequests.get(request.key);
  if (!list) return;
  const index = list.indexOf(request);
  if (index >= 0) list.splice(index, 1);
  if (!list.length) pendingExtensionDownloadRequests.delete(request.key);
}

function takePendingExtensionDownload(webContents, item) {
  let key = extensionDownloadRequestKey(webContents);
  let list = pendingExtensionDownloadRequests.get(key);
  let chain = [];
  let url = '';
  try { chain = item.getURLChain() || []; } catch { /* item may already be gone */ }
  try { url = item.getURL(); } catch { /* item may already be gone */ }
  const matches = (candidateList) => {
    if (!candidateList || !candidateList.length) return -1;
    return candidateList.findIndex((request) => request.url === url || chain.includes(request.url));
  };
  let index = matches(list);
  // A session-initiated download can have no WebContents. In that case only
  // correlate an unambiguous URL match; never steal an unrelated tab download.
  if (index < 0 && (!webContents || key === 'session')) {
    for (const [candidateKey, candidateList] of pendingExtensionDownloadRequests) {
      const candidateIndex = matches(candidateList);
      if (candidateIndex >= 0) {
        list = candidateList;
        key = candidateKey;
        index = candidateIndex;
        break;
      }
    }
  }
  if (!list || index < 0) return null;
  const [request] = list.splice(index, 1);
  if (!list.length) pendingExtensionDownloadRequests.delete(key);
  return request;
}

function validateExtensionDownloadFilename(filename) {
  if (path.isAbsolute(filename)) throw new Error('Download filename must be relative to the download directory');
  const normalized = filename.split('\\').join(path.sep).split('/').join(path.sep);
  if (normalized.split(path.sep).includes('..')) throw new Error('Download filename cannot leave the download directory');
}

function reserveExtensionDownloadPath(options, suggestedFilename) {
  const configuredDirectory = options.directory != null && String(options.directory)
    ? String(options.directory)
    : (store.settings.downloadDirectory || app.getPath('downloads'));
  const baseDir = path.resolve(configuredDirectory || app.getPath('downloads'));
  const requested = options.filename != null ? String(options.filename) : String(suggestedFilename || 'download');
  validateExtensionDownloadFilename(requested || 'download');
  const normalized = (requested || 'download').split('\\').join(path.sep).split('/').join(path.sep);
  const parts = normalized.split(path.sep).filter(Boolean).map((part) => (
    part.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'download'
  ));
  if (!parts.length) parts.push('download');
  const candidate = path.resolve(baseDir, ...parts);
  const relative = path.relative(baseDir, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Download filename cannot leave the download directory');
  }
  if (options.conflictAction === 'overwrite') {
    if (reservedDownloadPaths.has(candidate)) throw new Error('Download path is already reserved');
    reservedDownloadPaths.add(candidate);
    return candidate;
  }
  const ext = path.extname(candidate);
  const stem = candidate.slice(0, candidate.length - ext.length);
  let finalPath = candidate;
  let counter = 1;
  while (fs.existsSync(finalPath) || reservedDownloadPaths.has(finalPath)) {
    finalPath = `${stem} (${counter})${ext}`;
    counter += 1;
  }
  reservedDownloadPaths.add(finalPath);
  return finalPath;
}

function startExtensionDownload(runtimeId, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let parsed;
  try { parsed = new URL(String(opts.url || '')); } catch { throw new Error('Invalid download URL'); }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Unsupported download URL scheme');
  const method = String(opts.method || 'GET').toUpperCase();
  if (method !== 'GET') throw new Error(`Unsupported download method: ${method}`);
  if (opts.body != null && String(opts.body).length > 0) throw new Error('Download request bodies are not supported');
  const conflictAction = String(opts.conflictAction || 'uniquify');
  if (!['uniquify', 'overwrite', 'prompt'].includes(conflictAction)) throw new Error(`Invalid conflictAction: ${conflictAction}`);
  const headers = {};
  if (opts.headers && typeof opts.headers === 'object' && !Array.isArray(opts.headers)) {
    for (const [name, value] of Object.entries(opts.headers)) {
      if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(String(value))) throw new Error('Invalid download header');
      headers[name] = String(value);
    }
  }
  if (opts.filename != null) validateExtensionDownloadFilename(String(opts.filename));
  const controller = focusedBrowserController();
  if (!controller || controller.incognito) throw new Error('No normal browser window available');
  let tab = controller.activeTab();
  if (!tab && controller.tabOrder.length) tab = controller.tabs.get(controller.tabOrder[0]);
  if (!tab) tab = controller.createTab({ url: 'rattle://newtab/', activate: false, focusOmnibox: false });
  if (!tab.wc || tab.wc.isDestroyed()) controller.ensureTabView(tab, { initialLoad: false });
  const wc = tab.wc;
  if (!wc || wc.isDestroyed() || typeof wc.downloadURL !== 'function') throw new Error('No browser tab available for download');
  return new Promise((resolve, reject) => {
    const key = String(wc.id);
    const request = {
      key,
      url: parsed.href,
      runtimeId: String(runtimeId || ''),
      options: {
        filename: opts.filename != null ? String(opts.filename) : undefined,
        directory: opts.directory != null ? String(opts.directory) : undefined,
        saveAs: opts.saveAs === true,
        conflictAction,
      },
      settled: false,
      timedOut: false,
    };
    const list = pendingExtensionDownloadRequests.get(key) || [];
    list.push(request);
    pendingExtensionDownloadRequests.set(key, list);
    const cleanup = () => {
      clearTimeout(request.timer);
      clearTimeout(request.expireTimer);
    };
    request.resolve = (record) => {
      if (request.settled) return;
      request.settled = true;
      cleanup();
      removePendingExtensionDownload(request);
      resolve(extensionDownloadId(record.id));
    };
    request.fail = (error) => {
      if (request.settled) return;
      request.settled = true;
      cleanup();
      removePendingExtensionDownload(request);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    request.timer = setTimeout(() => {
      if (request.settled) return;
      request.settled = true;
      request.timedOut = true;
      reject(new Error('Download did not start before timeout'));
      // Keep a late will-download correlated just long enough to cancel it;
      // otherwise a timed-out extension request could save an unsolicited file.
      request.expireTimer = setTimeout(() => removePendingExtensionDownload(request), 15000);
      if (request.expireTimer.unref) request.expireTimer.unref();
    }, 8000);
    if (request.timer.unref) request.timer.unref();
    try {
      wc.downloadURL(parsed.href, Object.keys(headers).length ? { headers } : undefined);
    } catch (error) {
      request.fail(error);
    }
  });
}

function readExtensionDownloadMetadata(item) {
  const metadata = {};
  try {
    const chain = item.getURLChain();
    if (chain && chain.length) {
      metadata.url = chain[0] || '';
      metadata.finalUrl = chain[chain.length - 1] || '';
    }
  } catch { /* item may already be gone */ }
  try {
    const url = item.getURL();
    if (url) {
      if (!metadata.url) metadata.url = url;
      metadata.finalUrl = url;
    }
  } catch { /* item may already be gone */ }
  try { metadata.mime = item.getMimeType(); } catch { /* item may already be gone */ }
  try { metadata.canResume = item.canResume(); } catch { /* item may already be gone */ }
  return metadata;
}

function extensionDownloadDanger(record) {
  if (!record) return 'safe';
  if (record.dangerAccepted) return 'accepted';
  return record.danger ? 'file' : 'safe';
}

function extensionDownloadItem(record) {
  if (!record) return undefined;
  let exists = false;
  try { exists = Boolean(record.path && fs.existsSync(record.path)); } catch { exists = false; }
  return {
    id: extensionDownloadId(record.id),
    url: record.url || '',
    finalUrl: record.finalUrl || record.url || '',
    filename: record.path || record.filename || 'download',
    mime: record.mime || '',
    totalBytes: Number(record.totalBytes) || 0,
    receivedBytes: Number(record.receivedBytes) || 0,
    state: extensionDownloadChromeState(record.state),
    paused: Boolean(record.paused),
    canResume: Boolean(record.canResume),
    danger: extensionDownloadDanger(record),
    startTime: record.startTime ? new Date(record.startTime).toISOString() : new Date().toISOString(),
    endTime: record.endTime ? new Date(record.endTime).toISOString() : undefined,
    exists,
    byExtensionId: record.byExtensionId || '',
    byExtensionName: record.byExtensionName || '',
  };
}

function extensionDownloadPathKey(value) {
  const normalized = path.normalize(String(value || ''));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function extensionDownloadTime(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function extensionDownloadMatchesQuery(item, query = {}, record = null) {
  const q = query && typeof query === 'object' ? query : {};
  if (q.id != null) {
    const numeric = Number(q.id);
    const matches = Number.isFinite(numeric) ? item.id === numeric : false;
    if (!matches && !(record && String(record.id) === String(q.id))) return false;
  }
  if (q.filename != null && extensionDownloadPathKey(item.filename) !== extensionDownloadPathKey(q.filename)) return false;
  if (q.url != null && item.url !== String(q.url)) return false;
  if (q.finalUrl != null && item.finalUrl !== String(q.finalUrl)) return false;
  if (q.state != null && item.state !== q.state) return false;
  if (q.danger != null && item.danger !== q.danger) return false;
  if (q.mime != null && item.mime !== String(q.mime)) return false;
  if (q.byExtensionId != null && item.byExtensionId !== String(q.byExtensionId)) return false;
  if (q.byExtensionName != null && item.byExtensionName !== String(q.byExtensionName)) return false;
  if (q.exists != null && item.exists !== Boolean(q.exists)) return false;
  if (q.startTime != null) {
    const actual = extensionDownloadTime(item.startTime);
    const expected = extensionDownloadTime(q.startTime);
    if (actual == null || expected == null || actual !== expected) return false;
  }
  if (q.endTime != null) {
    const actual = extensionDownloadTime(item.endTime);
    const expected = extensionDownloadTime(q.endTime);
    if (actual == null || expected == null || actual !== expected) return false;
  }
  const inRange = (actualValue, boundValue, direction) => {
    if (boundValue == null) return true;
    const actual = extensionDownloadTime(actualValue);
    const bound = extensionDownloadTime(boundValue);
    if (actual == null || bound == null) return false;
    return direction === 'after' ? actual > bound : actual < bound;
  };
  if (!inRange(item.startTime, q.startedAfter, 'after')
    || !inRange(item.startTime, q.startedBefore, 'before')
    || !inRange(item.endTime, q.endedAfter, 'after')
    || !inRange(item.endTime, q.endedBefore, 'before')) return false;
  if (q.totalBytes != null && Number(item.totalBytes) !== Number(q.totalBytes)) return false;
  if (q.totalBytesGreater != null && !(Number(item.totalBytes) > Number(q.totalBytesGreater))) return false;
  if (q.totalBytesLess != null && !(Number(item.totalBytes) < Number(q.totalBytesLess))) return false;
  if (q.bytesReceived != null && Number(item.receivedBytes) !== Number(q.bytesReceived)) return false;
  const regexMatches = (pattern, value) => {
    if (pattern == null) return true;
    try { return new RegExp(String(pattern)).test(String(value || '')); } catch { return false; }
  };
  if (!regexMatches(q.filenameRegex, item.filename)
    || !regexMatches(q.urlRegex, item.url)
    || !regexMatches(q.finalUrlRegex, item.finalUrl)) return false;
  if (Array.isArray(q.query)) {
    const haystack = [item.filename, item.url, item.finalUrl].filter(Boolean).join('\n').toLowerCase();
    for (const rawTerm of q.query) {
      const term = String(rawTerm).toLowerCase();
      if (!term) continue;
      const negative = term[0] === '-';
      const needle = negative ? term.slice(1) : term;
      if (!needle) continue;
      const found = haystack.includes(needle);
      if (negative ? found : !found) return false;
    }
  }
  return true;
}

function sortExtensionDownloadItems(items, orderBy) {
  if (!Array.isArray(orderBy) || !orderBy.length) return items;
  const specs = orderBy.map((value) => String(value)).filter(Boolean).map((value) => ({
    key: value[0] === '-' ? value.slice(1) : value,
    descending: value[0] === '-',
  }));
  return items.map((item, index) => ({ item, index })).sort((a, b) => {
    for (const spec of specs) {
      const left = a.item[spec.key];
      const right = b.item[spec.key];
      let comparison = 0;
      if (left == null && right != null) comparison = 1;
      else if (left != null && right == null) comparison = -1;
      else if (left != null && right != null) {
        comparison = typeof left === 'number' && typeof right === 'number'
          ? left - right
          : String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: 'base' });
      }
      if (comparison) return spec.descending ? -comparison : comparison;
    }
    return a.index - b.index;
  }).map((entry) => entry.item);
}

function queryExtensionDownloads(data, query = {}) {
  const q = query && typeof query === 'object' ? query : {};
  const entries = data.map((record) => ({ record, item: extensionDownloadItem(record) }));
  let items = entries.filter((entry) => extensionDownloadMatchesQuery(entry.item, q, entry.record)).map((entry) => entry.item);
  items = sortExtensionDownloadItems(items, q.orderBy);
  const rawLimit = q.limit == null ? 1000 : Number(q.limit);
  if (!Number.isFinite(rawLimit) || rawLimit < 0) throw new Error('Invalid download query limit');
  const limit = Math.trunc(rawLimit);
  return limit > 0 ? items.slice(0, limit) : items;
}

function extensionDownloadDeltaKey(key) {
  if (key === 'receivedBytes') return 'bytesReceived';
  if (key === 'filename' || key === 'path') return 'file';
  if (['state', 'totalBytes', 'paused', 'danger', 'endTime', 'startTime', 'url', 'finalUrl', 'mime', 'canResume', 'byExtensionId', 'byExtensionName'].includes(key)) return key;
  return null;
}

function emitExtensionDownloadCreated(record) {
  if (!record) return;
  broadcastExtensionDownloadEvent('downloads.onCreated', extensionDownloadItem(record));
}

function emitExtensionDownloadChanged(previous, patch) {
  if (!previous || !previous.id || !patch) return;
  const delta = { id: extensionDownloadId(previous.id) };
  let hasField = false;
  const hasDangerPatch = Object.prototype.hasOwnProperty.call(patch, 'danger')
    || Object.prototype.hasOwnProperty.call(patch, 'dangerAccepted');
  if (hasDangerPatch) {
    const previousDanger = extensionDownloadDanger(previous);
    const nextDanger = extensionDownloadDanger({ ...previous, ...patch });
    if (previousDanger !== nextDanger) {
      delta.danger = { previous: previousDanger, current: nextDanger };
      hasField = true;
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'danger' || key === 'dangerAccepted') continue;
    const chromeKey = extensionDownloadDeltaKey(key);
    if (!chromeKey) continue;
    let prevValue = previous[key];
    let nextValue = value;
    if (key === 'state') {
      prevValue = extensionDownloadChromeState(previous.state);
      nextValue = extensionDownloadChromeState(value);
    } else if (key === 'filename' || key === 'path') {
      prevValue = previous.path || previous.filename;
      nextValue = value || previous.path || previous.filename;
    }
    delta[chromeKey] = { previous: prevValue, current: nextValue };
    hasField = true;
  }
  if (hasField) broadcastExtensionDownloadEvent('downloads.onChanged', delta);
}

function emitExtensionDownloadErased(record) {
  if (!record) return;
  broadcastExtensionDownloadEvent('downloads.onErased', extensionDownloadId(record.id));
}

function forgetExtensionDownloadId(recordId) {
  const key = String(recordId || '');
  const id = extDownloadIds.get(key);
  if (id === undefined) return;
  extDownloadIds.delete(key);
  extDownloadRecords.delete(id);
}

function broadcastExtensionTabPayload(channel, makePayload) {
  if (!hasExtensionWorkerListeners()) return;
  try {
    const seen = new Set();
    for (const state of extensionWorkerBridgeInstance.workersByVersion.values()) {
      if (seen.has(state.worker)) continue;
      seen.add(state.worker);
      let payload;
      try { payload = makePayload(state.runtimeId); } catch { continue; }
      try {
        state.worker.send('rattle-ext-event', { channel, args: Array.isArray(payload) ? payload : [payload] });
      } catch { /* worker gone */ }
    }
  } catch { /* no listeners yet */ }
}

function emitExtensionTabCreated(controller, tab) {
  broadcastExtensionTabPayload('tabs.onCreated', (runtimeId) => [extensionTabFor(controller, tab, runtimeId)]);
}

function emitExtensionWindowCreated(controller) {
  broadcastExtensionTabPayload('windows.onCreated', (runtimeId) => [extensionWindowFor(controller, true, runtimeId)]);
}

function extensionTabChangeInfoFor(runtimeId, tab, changeInfo) {
  const info = { ...changeInfo };
  if (!extensionHasTabMetadataPermission(runtimeId, tab)) {
    delete info.title;
    delete info.url;
    delete info.pendingUrl;
    delete info.favIconUrl;
  }
  return info;
}

function emitExtensionTabUpdated(controller, tab, changeInfo) {
  if (!controller || !tab || !changeInfo) return;
  if (!hasExtensionWorkerListeners()) return;
  // Chrome passes (tabId, changeInfo, tab). Sensitive fields must be
  // personalized because host and activeTab grants differ per extension.
  const tabId = getExtensionTabId(controller, tab);
  broadcastExtensionTabPayload('tabs.onUpdated', (runtimeId) => [
    tabId,
    extensionTabChangeInfoFor(runtimeId, tab, changeInfo),
    extensionTabFor(controller, tab, runtimeId),
  ]);
}

function extensionDirForRuntime(runtimeId) {
  const id = String(runtimeId || '');
  if (!id || !store || !Array.isArray(store.data.extensions)) return '';
  const cached = extensionDirRuntimeCache.get(id);
  if (cached && Date.now() - cached.at < 5000 && fs.existsSync(cached.path)) return cached.path;
  if (cached) extensionDirRuntimeCache.delete(id);
  let found = '';
  const ext = store.data.extensions.find((item) => item && (item.runtimeId === id || item.id === id));
  if (ext && ext.path && fs.existsSync(ext.path)) found = ext.path;
  else {
    const direct = path.join(app.getPath('userData'), 'extensions', id);
    if (fs.existsSync(direct)) found = direct;
  }
  if (found) extensionDirRuntimeCache.set(id, { path: found, at: Date.now() });
  else extensionDirRuntimeCache.delete(id);
  return found;
}

function readExtensionInjectionFiles(runtimeId, files) {
  const extDir = extensionDirForRuntime(runtimeId);
  if (!extDir || !Array.isArray(files)) return [];
  const base = path.resolve(extDir);
  const out = [];
  for (const rel of files) {
    if (!rel || typeof rel !== 'string') continue;
    const file = path.resolve(base, rel.replace(/^\/+/, ''));
    if (!file.startsWith(base + path.sep)) continue;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      const cached = extensionInjectionFileCache.get(file);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs
        && cached.size === stat.size && cached.ino === stat.ino) {
        out.push(cached.text);
      } else {
        extensionInjectionFileCache.delete(file);
        const text = fs.readFileSync(file, 'utf8');
        extensionInjectionFileCache.set(file, {
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          size: stat.size,
          ino: stat.ino,
          text,
          bytes: Buffer.byteLength(text, 'utf8'),
        });
        out.push(text);
      }
    } catch { /* missing file */ }
  }
  return out;
}

function clearExtensionRuntimeStateFor(runtimeIds) {
  for (const raw of runtimeIds || []) {
    const id = String(raw || '');
    if (!id) continue;
    clearExtensionPermissions(id);
    clearExtensionActiveTabGrants(id);
    extensionRegisteredScripts.delete(id);
    extensionDirRuntimeCache.delete(id);
    if (extensionWorkerBridgeInstance) {
      try { extensionWorkerBridgeInstance.clearRuntimeState(id); } catch { /* ignore */ }
    }
    for (const key of [...extensionScriptInjectedKeys]) {
      if (key.includes(`|${id}|`)) extensionScriptInjectedKeys.delete(key);
    }
  }
}

function framesForExtensionInjection(wc, target) {
  if (!wc || wc.isDestroyed()) return [];
  let frames = [];
  try { frames = wc.mainFrame && wc.mainFrame.framesInSubtree ? [...wc.mainFrame.framesInSubtree] : []; } catch { frames = []; }
  if (!frames.length) {
    try { if (wc.mainFrame) frames = [wc.mainFrame]; } catch { /* ignore */ }
  }
  if (!frames.length) return [];
  const main = frames[0];
  if (target && Array.isArray(target.frameIds)) {
    const wanted = new Set(target.frameIds.map((value) => Number(value)));
    // Chrome frame 0 is always the main frame; WebFrameMain's frameTreeNodeId
    // is a Chromium-internal counter (e.g. 2) and not the extension frameId.
    if (wanted.has(0)) return [main];
    const others = frames.slice(1).filter((frame) => wanted.has(Number(frame.frameTreeNodeId)) || wanted.has(Number(frame.routingId)));
    return others.length ? others : [main];
  }
  if (!(target && target.allFrames === true)) return [main];
  return frames.slice(0, 24);
}

function normalizeRegisteredContentScript(script) {
  if (!script || typeof script !== 'object') return null;
  const id = typeof script.id === 'string' ? script.id : '';
  if (!id) return null;
  const matches = Array.isArray(script.matches) ? script.matches.filter((item) => typeof item === 'string') : [];
  const excludeMatches = Array.isArray(script.excludeMatches) ? script.excludeMatches.filter((item) => typeof item === 'string') : [];
  const js = Array.isArray(script.js) ? script.js.filter((item) => typeof item === 'string') : [];
  const css = Array.isArray(script.css) ? script.css.filter((item) => typeof item === 'string') : [];
  const runAt = typeof script.runAt === 'string' ? script.runAt : (typeof script.run_at === 'string' ? script.run_at : 'document_idle');
  return {
    id,
    matches,
    excludeMatches,
    js,
    css,
    runAt,
    allFrames: script.allFrames === true || script.all_frames === true,
  };
}

function registeredScriptMatchesUrl(script, url) {
  if (!script || !script.matches.length) return false;
  const value = String(url || '');
  if (!/^https?:\/\//i.test(value)) return false;
  if (!script.matches.some((pattern) => matchExtensionUrlPattern(pattern, value))) return false;
  if (script.excludeMatches.some((pattern) => matchExtensionUrlPattern(pattern, value))) return false;
  return true;
}

function clearTabRegisteredScriptState(tabKey) {
  const prefix = `${tabKey}|`;
  for (const key of [...extensionScriptInjectedKeys]) {
    if (key.startsWith(prefix)) extensionScriptInjectedKeys.delete(key);
  }
  for (const [key, timer] of [...extensionScriptInjectTimers]) {
    if (key.startsWith(prefix)) { clearTimeout(timer); extensionScriptInjectTimers.delete(key); }
  }
}

function resetRegisteredScriptInjectionForUrl(tabKey, url) {
  const suffix = `|${url}`;
  for (const key of [...extensionScriptInjectedKeys]) {
    if (key.startsWith(`${tabKey}|`) && key.endsWith(suffix)) extensionScriptInjectedKeys.delete(key);
  }
}

async function injectRegisteredContentScripts(controller, tab, url, trigger = 'idle') {
  if (!controller || !tab || !tab.wc || tab.wc.isDestroyed()) return;
  if (!/^https?:\/\//i.test(String(url || ''))) return;
  const wc = tab.wc;
  const tabKey = getExtensionTabId(controller, tab);
  const isCurrentDocument = () => {
    try {
      return controller.tabs.get(tab.id) === tab && tab.wc === wc && !wc.isDestroyed() && wc.getURL() === url;
    } catch { return false; }
  };
  if (!isCurrentDocument()) return;
  for (const [runtimeId, scripts] of extensionRegisteredScripts) {
    if (!extensionHasPermission(runtimeId, 'scripting') || !extensionHasHostPermission(runtimeId, tab)) continue;
    for (const script of scripts) {
      if (!registeredScriptMatchesUrl(script, url)) continue;
      const wantsStart = script.runAt === 'document_start';
      const wantsEnd = script.runAt === 'document_end';
      const wantsIdle = !wantsStart && !wantsEnd;
      const shouldRun = trigger === 'start' ? wantsStart : trigger === 'end' ? wantsEnd : wantsIdle;
      if (!shouldRun) continue;
      if (!script.js.length && !script.css.length) continue;
      const injectKey = `${tabKey}|${runtimeId}|${script.id}|${url}`;
      if (extensionScriptInjectedKeys.has(injectKey)) continue;
      extensionScriptInjectedKeys.add(injectKey);
      try {
        const target = { tabId: tabKey, allFrames: script.allFrames };
        if (script.css.length) {
          const tCss = HITCH_DEBUG ? performance.now() : 0;
          const css = readExtensionInjectionFiles(runtimeId, script.css).join('\n');
          if (css) {
            if (wc.mainFrame) {
              const callStart = HITCH_DEBUG ? performance.now() : 0;
              const call = wc.insertCSS(css, { cssOrigin: 'user' });
              if (HITCH_DEBUG) {
                const callMs = performance.now() - callStart;
                if (callMs >= 8) hitchLog('injectCssCall', { runtimeId, bytes: css.length, callMs: Math.round(callMs), readMs: Math.round(callStart - tCss) });
              }
              await promiseWithTimeout(call, 2000, null);
              if (!isCurrentDocument()) return;
            }
          }
        }
        if (script.js.length) {
          const tRead = HITCH_DEBUG ? performance.now() : 0;
          const code = readExtensionInjectionFiles(runtimeId, script.js).join('\n;\n');
          if (code) {
            const readMs = HITCH_DEBUG ? performance.now() - tRead : 0;
            const frames = framesForExtensionInjection(wc, target);
            for (const frame of frames) {
              // Content-script injection is not a page user gesture: never pass
              // userGesture=true here, or pages get a false userActivation flag.
              try {
                const callStart = HITCH_DEBUG ? performance.now() : 0;
                const pending = frame.executeJavaScript(code);
                const callMs = HITCH_DEBUG ? performance.now() - callStart : 0;
                if (HITCH_DEBUG && (callMs >= 8 || readMs >= 8)) {
                  hitchLog('injectJsCall', { runtimeId, trigger, bytes: code.length, callMs: Math.round(callMs), readMs: Math.round(readMs) });
                }
                await promiseWithTimeout(pending, 2500, undefined);
                if (!isCurrentDocument()) return;
              } catch { /* frame gone */ }
            }
          }
        }
      } catch { /* injection is best effort */ }
    }
  }
}

function promiseWithTimeout(promise, ms, fallback) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.max(1, ms));
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function extensionDownloadAction(action, payload) {
  for (const controller of controllers) {
    if (controller && !controller.incognito && controller.win && !controller.win.isDestroyed()) {
      return controller.downloadAction(action, payload || {});
    }
  }
  return undefined;
}

function buildExtensionWorkerHandlers() {
  const findRecord = (numericId) => {
    const recordId = resolveExtensionDownloadRecordId(numericId);
    if (!recordId) return null;
    const data = store && store.data && store.data.downloads ? store.data.downloads : [];
    return data.find((entry) => entry.id === recordId) || null;
  };
  const findWindowController = (windowId) => {
    if (windowId === -2 || windowId == null) return focusedBrowserController();
    const numeric = Number(windowId);
    if (!Number.isFinite(numeric)) return null;
    for (const controller of controllers) {
      if (controller && !controller.incognito && controller.id === numeric && controller.win && !controller.win.isDestroyed()) return controller;
    }
    return null;
  };
  const extensionCookieStore = () => session.fromPartition(PERSIST_PARTITION).cookies;
  const extensionCookieFilter = (details = {}) => {
    const source = details && typeof details === 'object' ? details : {};
    const filter = {};
    for (const key of ['url', 'name', 'domain', 'path']) {
      if (typeof source[key] === 'string') filter[key] = source[key];
    }
    for (const key of ['secure', 'httpOnly', 'session']) {
      if (typeof source[key] === 'boolean') filter[key] = source[key];
    }
    return filter;
  };
  const handlers = {
    'runtime.isRestored': (runtimeId) => restoredExtensionIds.has(String(runtimeId || '')),
    'cookies.get': async (_runtimeId, details = {}) => {
      requireExtensionCookiePermission(_runtimeId);
      if (!details || typeof details.url !== 'string' || !details.url) throw new Error('Invalid URL');
      requireExtensionCookiePermission(_runtimeId, details.url);
      const cookies = await extensionCookieStore().get(extensionCookieFilter(details));
      return extensionCookieFor(cookies[0] || null);
    },
    'cookies.getAll': async (_runtimeId, details = {}) => {
      requireExtensionCookiePermission(_runtimeId);
      const cookies = await extensionCookieStore().get(extensionCookieFilter(details));
      return cookies
        .filter((cookie) => extensionCookieVisibleToExtension(_runtimeId, cookie))
        .map((cookie) => extensionCookieFor(cookie));
    },
    'cookies.set': async (_runtimeId, details = {}) => {
      requireExtensionCookiePermission(_runtimeId);
      if (!details || typeof details.url !== 'string' || !details.url) throw new Error('Invalid URL');
      requireExtensionCookiePermission(_runtimeId, details.url);
      const input = details && typeof details === 'object' ? details : {};
      const setDetails = {
        url: input.url,
        name: String(input.name || ''),
        value: String(input.value || ''),
      };
      for (const key of ['domain', 'path']) {
        if (typeof input[key] === 'string') setDetails[key] = input[key];
      }
      for (const key of ['secure', 'httpOnly']) {
        if (typeof input[key] === 'boolean') setDetails[key] = input[key];
      }
      if (Number.isFinite(input.expirationDate)) setDetails.expirationDate = input.expirationDate;
      if (['unspecified', 'no_restriction', 'lax', 'strict'].includes(input.sameSite)) setDetails.sameSite = input.sameSite;
      const store = extensionCookieStore();
      await store.set(setDetails);
      const cookies = await store.get({ url: setDetails.url, name: setDetails.name });
      const cookie = cookies.find((item) => (!setDetails.path || item.path === setDetails.path)
        && (!setDetails.domain || item.domain === setDetails.domain || item.domain === `.${setDetails.domain}`))
        || cookies[0];
      return extensionCookieFor(cookie || { ...setDetails, session: setDetails.expirationDate == null });
    },
    'cookies.remove': async (_runtimeId, details = {}) => {
      requireExtensionCookiePermission(_runtimeId);
      if (!details || typeof details.url !== 'string' || !details.url) throw new Error('Invalid URL');
      if (typeof details.name !== 'string') throw new Error('Invalid cookie name');
      requireExtensionCookiePermission(_runtimeId, details.url);
      const store = extensionCookieStore();
      const cookies = await store.get(extensionCookieFilter(details));
      await store.remove(details.url, details.name);
      return extensionCookieFor(cookies[0] || null);
    },
    'tabs.query': (runtimeId, query) => queryExtensionTabs(runtimeId, query || {}),
    'tabs.get': (_runtimeId, tabId) => {
      const hit = findExtensionTab(tabId);
      return hit ? extensionTabFor(hit.controller, hit.tab, _runtimeId) : undefined;
    },
    'tabs.getCurrent': () => undefined,
    'tabs.create': (_runtimeId, properties = {}) => {
      const controller = findWindowController(properties.windowId) || focusedBrowserController();
      if (!controller) throw new Error('No browser window available');
      const url = properties.url ? String(properties.url) : 'rattle://newtab/';
      const tab = controller.createTab({
        url,
        activate: properties.active !== false,
        background: properties.active === false,
        pinned: Boolean(properties.pinned),
        index: typeof properties.index === 'number' ? properties.index : null,
        focusOmnibox: false,
      });
      return extensionTabFor(controller, tab, _runtimeId);
    },
    'tabs.update': (_runtimeId, tabId, updateProperties = {}) => {
      const hit = findExtensionTab(tabId);
      if (!hit) throw new Error('No tab with id: ' + tabId);
      const { controller, tab } = hit;
      if (typeof updateProperties.pinned === 'boolean') controller.setPinned(tab.id, updateProperties.pinned);
      if (typeof updateProperties.muted === 'boolean' && tab.muted !== updateProperties.muted) {
        tab.muted = updateProperties.muted;
        if (tab.wc) { try { tab.wc.setAudioMuted(Boolean(tab.muted)); } catch { /* ignore */ } }
        emitExtensionTabUpdated(controller, tab, { mutedInfo: { muted: Boolean(tab.muted) } });
        controller.notifyState();
      }
      if (updateProperties.active === true) controller.activateTab(tab.id, { focusOmnibox: false });
      if (typeof updateProperties.url === 'string' && updateProperties.url) controller.navigateTab(tab, updateProperties.url);
      return extensionTabFor(controller, tab, _runtimeId);
    },
    'tabs.remove': (_runtimeId, tabIds) => {
      const list = Array.isArray(tabIds) ? tabIds : [tabIds];
      for (const numericId of list) {
        const hit = findExtensionTab(numericId);
        if (hit) hit.controller.closeTab(hit.tab.id);
      }
      return undefined;
    },
    'tabs.reload': (_runtimeId, tabId, reloadProperties = {}) => {
      const hit = findExtensionTab(tabId);
      if (hit) {
        if (reloadProperties && reloadProperties.bypassCache) {
          try { if (hit.tab.wc) hit.tab.wc.reloadIgnoringCache(); return undefined; } catch { /* fall through */ }
        }
        hit.controller.reloadTab(hit.tab);
      }
      return undefined;
    },
    'tabs.goBack': (_runtimeId, tabId) => {
      const hit = findExtensionTab(tabId);
      if (hit) hit.controller.goBack(hit.tab);
      return undefined;
    },
    'tabs.goForward': (_runtimeId, tabId) => {
      const hit = findExtensionTab(tabId);
      if (hit) hit.controller.goForward(hit.tab);
      return undefined;
    },
    'tabs.duplicate': (_runtimeId, tabId) => {
      const hit = findExtensionTab(tabId);
      if (!hit) throw new Error('No tab with id: ' + tabId);
      const { controller, tab } = hit;
      const index = controller.tabOrder.indexOf(tab.id) + 1;
      const created = controller.createTab({
        url: tab.error ? tab.error.url : tab.actualUrl,
        index,
        activate: true,
        blockAudibleAutoplay: true,
        focusOmnibox: false,
      });
      return extensionTabFor(controller, created, _runtimeId);
    },
    'tabs.highlight': (runtimeId, highlightInfo = {}) => {
      const controller = findWindowController(highlightInfo.windowId) || focusedBrowserController();
      if (!controller) throw new Error('No browser window available');
      const list = Array.isArray(highlightInfo.tabs) ? highlightInfo.tabs : (highlightInfo.tabIds || []);
      let activated = null;
      for (const numericId of list) {
        const hit = findExtensionTab(numericId);
        if (hit && hit.controller === controller) {
          controller.activateTab(hit.tab.id, { focusOmnibox: false });
          activated = hit.tab;
          break;
        }
      }
      if (activated) {
        broadcastExtensionEvent('tabs.onHighlighted', {
          windowId: controller.id,
          tabIds: list.map((numericId) => Number(numericId)).filter((numericId) => findExtensionTab(numericId)),
        });
      }
      return extensionWindowFor(controller, false, runtimeId);
    },
    'tabs.move': (_runtimeId, tabIds, moveProperties = {}) => {
      const list = Array.isArray(tabIds) ? tabIds : [tabIds];
      const moved = [];
      for (const numericId of list) {
        const hit = findExtensionTab(numericId);
        if (!hit) continue;
        let targetIndex = typeof moveProperties.index === 'number' ? moveProperties.index : 0;
        if (targetIndex === -1) targetIndex = hit.controller.tabOrder.length - 1;
        hit.controller.moveTab(hit.tab.id, targetIndex);
        const info = extensionTabFor(hit.controller, hit.tab, _runtimeId);
        if (info) moved.push(info);
      }
      return Array.isArray(tabIds) ? moved : moved[0];
    },
    'tabs.captureVisibleTab': async (_runtimeId, windowId, options = {}) => {
      if (windowId && typeof windowId === 'object') {
        options = windowId;
        windowId = undefined;
      }
      const controller = findWindowController(windowId);
      if (!controller) throw new Error('No browser window available');
      const tab = controller.activeTab();
      if (!tab || !tab.wc || tab.wc.isDestroyed() || typeof tab.wc.capturePage !== 'function') {
        throw new Error('No active tab available for capture');
      }
      if (!extensionHasCapturePermission(_runtimeId, tab)) {
        throw new Error('Extension does not have permission to capture this tab');
      }
      const image = await promiseWithTimeout(tab.wc.capturePage(), 5000, null);
      if (!image) throw new Error('Could not capture the active tab');
      return captureImageDataUrl(image, options);
    },
    'tabs.discard': (_runtimeId, tabId) => {
      const hit = findExtensionTab(tabId);
      if (hit) hit.controller.discardTabView(hit.tab, 'extension');
      return undefined;
    },
    'windows.getAll': (runtimeId, query = {}) => {
      const populate = Boolean(query && query.populate);
      const out = [];
      for (const controller of controllers) {
        if (!controller || controller.incognito) continue;
        if (!controller.win || controller.win.isDestroyed()) continue;
        const win = extensionWindowFor(controller, populate, runtimeId);
        if (win) out.push(win);
      }
      return out;
    },
    'windows.get': (runtimeId, windowId, query = {}) => {
      const controller = findWindowController(windowId);
      return controller ? extensionWindowFor(controller, Boolean(query && query.populate), runtimeId) : undefined;
    },
    'windows.getCurrent': (runtimeId, query = {}) => {
      const controller = focusedBrowserController();
      return controller ? extensionWindowFor(controller, Boolean(query && query.populate), runtimeId) : undefined;
    },
    'windows.getLastFocused': (runtimeId, query = {}) => {
      const controller = focusedBrowserController();
      return controller ? extensionWindowFor(controller, Boolean(query && query.populate), runtimeId) : undefined;
    },
    'windows.create': (runtimeId, createData = {}) => {
      const controller = createBrowserWindow({
        initialUrl: createData.url ? String(createData.url) : undefined,
        incognito: false,
      });
      try {
        const bounds = controller.win.getBounds();
        const patch = {};
        if (typeof createData.left === 'number') patch.x = createData.left;
        if (typeof createData.top === 'number') patch.y = createData.top;
        if (typeof createData.width === 'number') patch.width = createData.width;
        if (typeof createData.height === 'number') patch.height = createData.height;
        if (Object.keys(patch).length) controller.win.setBounds({ ...bounds, ...patch });
        if (createData.focused === true) { controller.win.show(); controller.win.focus(); }
        if (createData.state === 'maximized') controller.win.maximize();
        else if (createData.state === 'minimized') controller.win.minimize();
        else if (createData.state === 'fullscreen') controller.win.setFullScreen(true);
      } catch { /* bounds best effort */ }
      return extensionWindowFor(controller, true, runtimeId);
    },
    'windows.update': (runtimeId, windowId, updateInfo = {}) => {
      const controller = findWindowController(windowId);
      if (!controller) throw new Error('No window with id: ' + windowId);
      try {
        const patch = {};
        if (typeof updateInfo.left === 'number') patch.x = updateInfo.left;
        if (typeof updateInfo.top === 'number') patch.y = updateInfo.top;
        if (typeof updateInfo.width === 'number') patch.width = updateInfo.width;
        if (typeof updateInfo.height === 'number') patch.height = updateInfo.height;
        if (Object.keys(patch).length) {
          const bounds = controller.win.getBounds();
          controller.win.setBounds({ ...bounds, ...patch });
        }
        if (updateInfo.state === 'maximized') controller.win.maximize();
        else if (updateInfo.state === 'minimized') controller.win.minimize();
        else if (updateInfo.state === 'fullscreen') controller.win.setFullScreen(true);
        else if (updateInfo.state === 'normal') {
          if (controller.win.isMaximized()) controller.win.unmaximize();
          if (controller.win.isMinimized()) controller.win.restore();
          if (controller.win.isFullScreen()) controller.win.setFullScreen(false);
        }
        if (updateInfo.focused === true) { controller.win.show(); controller.win.focus(); }
      } catch { /* ignore */ }
      return extensionWindowFor(controller, false, runtimeId);
    },
    'windows.remove': (_runtimeId, windowId) => {
      const controller = findWindowController(windowId);
      if (!controller) throw new Error('No window with id: ' + windowId);
      try { controller.win.close(); } catch { /* ignore */ }
      return undefined;
    },
    'scripting.executeScript': async (runtimeId, injection = {}) => {
      const target = injection && injection.target ? injection.target : {};
      const hit = findExtensionTab(target.tabId);
      if (!hit || !hit.tab.wc || hit.tab.wc.isDestroyed()) return [];
      const wc = hit.tab.wc;
      let code = '';
      const isFunc = typeof injection.funcSource === 'string' && Boolean(injection.funcSource);
      if (isFunc) {
        let argsJson = '[]';
        try { argsJson = JSON.stringify(Array.isArray(injection.args) ? injection.args : []); } catch { argsJson = '[]'; }
        code = '(' + injection.funcSource + ').apply(null, ' + argsJson + ')';
      } else if (Array.isArray(injection.files) && injection.files.length) {
        const chunks = readExtensionInjectionFiles(runtimeId, injection.files);
        if (chunks.length) {
          // Extensions that inject their own content scripts via
          // scripting.executeScript (AdGuard does) bypass the declarative
          // shim prelude, so chrome.storage/tabs/scripting are undefined and
          // the script dies before it can ask for cosmetic rules. The shim
          // is idempotent (__rattleCompatContentShim guard), so prepending
          // it here is safe even when it already ran declaratively.
          const wantsMain = String(injection.world || '').toUpperCase() === 'MAIN';
          const hasShim = injection.files.some((f) => String(f).replace(/^\/+/, '').endsWith('rattle-content-shim.js'));
          const shimChunks = (!wantsMain && !hasShim) ? readExtensionInjectionFiles(runtimeId, ['rattle-content-shim.js']) : [];
          code = [...shimChunks, ...chunks].join('\n;\n');
        }
      }
      if (!code) return [];
      const frames = framesForExtensionInjection(wc, target);
      const results = [];
      const main = wc.mainFrame;
      // Chrome's default execution world is ISOLATED. Running every injection
      // in the page's MAIN world leaks helpers into the page and breaks
      // functions that expect extension-only globals (for example AdGuard's
      // keep-alive function calls chrome.runtime.connect). Explicit
      // world:'MAIN' scriptlets stay in the page world as requested.
      const explicitWorld = typeof injection.world === 'string' ? injection.world.toUpperCase() : '';
      const runInMainWorld = explicitWorld === 'MAIN';
      const isolatedPrelude = `(function(){try{var c=globalThis.chrome&&typeof globalThis.chrome==='object'?globalThis.chrome:(globalThis.chrome={});if(!c.runtime||typeof c.runtime.connect!=='function'){var ev=function(){return{addListener:function(){},removeListener:function(){},hasListener:function(){return false;}};};c.runtime={id:${JSON.stringify(String(runtimeId || ''))},connect:function(info){return{name:(info&&info.name)||'',onDisconnect:ev(),onMessage:ev(),postMessage:function(){},disconnect:function(){}};},sendMessage:function(){var a=arguments,cb=null;for(var i=0;i<a.length;i++){if(typeof a[i]==='function')cb=a[i];}if(cb){try{cb(undefined);}catch(e){}}return Promise.resolve(undefined);},getURL:function(p){return 'chrome-extension://'+${JSON.stringify(String(runtimeId || ''))}+'/'+String(p||'').replace(/^\\//,'');},getManifest:function(){return {};}};} }catch(e){}})();\n`;
      for (const frame of frames) {
        const frameId = (frame === main || (main && Number(frame.frameTreeNodeId) === Number(main.frameTreeNodeId))) ? 0 : (Number(frame.frameTreeNodeId) || 0);
        try {
          let pending;
          if (runInMainWorld) {
            pending = frame.executeJavaScript(code);
          } else if (frameId === 0 && typeof wc.executeJavaScriptInIsolatedWorld === 'function') {
            pending = wc.executeJavaScriptInIsolatedWorld(10891, [{ code: isolatedPrelude + code }]);
          } else if (frameId === 0 && typeof frame.executeJavaScriptInIsolatedWorld === 'function') {
            pending = frame.executeJavaScriptInIsolatedWorld(10891, [{ code: isolatedPrelude + code }]);
          } else {
            // Sub-frames have no isolated-world API on WebFrameMain; pass a
            // local chrome shim so extension helpers still run without
            // exposing them on the page's window.
            const shim = `{runtime:{id:${JSON.stringify(String(runtimeId || ''))},connect:function(info){var ev={addListener:function(){},removeListener:function(){},hasListener:function(){return false;}};return{name:(info&&info.name)||'',onDisconnect:ev,onMessage:ev,postMessage:function(){},disconnect:function(){}};},sendMessage:function(){return Promise.resolve(undefined);},getURL:function(p){return 'chrome-extension://'+${JSON.stringify(String(runtimeId || ''))}+'/'+String(p||'').replace(/^\\//,'');},getManifest:function(){return {};}}}`;
            pending = frame.executeJavaScript(`(function(chrome){${code}\n})( ${shim} );`);
          }
          const result = await promiseWithTimeout(pending, 3000, undefined);
          results.push({ frameId, result: result === undefined ? null : result });
        } catch {
          results.push({ frameId, result: null });
        }
      }
      return results;
    },
    'scripting.insertCSS': async (runtimeId, injection = {}) => {
      const target = injection && injection.target ? injection.target : {};
      const hit = findExtensionTab(target.tabId);
      if (!hit || !hit.tab.wc || hit.tab.wc.isDestroyed()) return undefined;
      const wc = hit.tab.wc;
      const parts = [];
      if (typeof injection.css === 'string' && injection.css) parts.push(injection.css);
      if (Array.isArray(injection.files) && injection.files.length) {
        parts.push(...readExtensionInjectionFiles(runtimeId, injection.files));
      }
      const css = parts.join('\n');
      if (!css) return undefined;
      const frames = framesForExtensionInjection(wc, target);
      const entries = [];
      for (const frame of frames) {
        const frameId = frame === wc.mainFrame ? 0 : (Number(frame.frameTreeNodeId) || 0);
        try {
          if (frame === wc.mainFrame) {
            const key = await promiseWithTimeout(wc.insertCSS(css, { cssOrigin: 'user' }), 2500, null);
            if (key) entries.push({ frameId, css, key });
          } else {
            const styleCode = '(function(){var s=document.createElement("style");s.setAttribute("data-rattle-ext-css","1");s.textContent=' + JSON.stringify(css) + ';(document.documentElement||document).appendChild(s);return "<style>";})()';
            const key = await promiseWithTimeout(frame.executeJavaScript(styleCode), 1500, null);
            if (key) entries.push({ frameId, css, key: null });
          }
        } catch { /* frame gone */ }
      }
      if (entries.length) {
        const tabKey = getExtensionTabId(hit.controller, hit.tab);
        let list = extensionInsertedCss.get(tabKey);
        if (!list) { list = []; extensionInsertedCss.set(tabKey, list); }
        list.push(...entries);
        if (list.length > 200) list.splice(0, list.length - 200);
      }
      return undefined;
    },
    'scripting.removeCSS': async (runtimeId, injection = {}) => {
      const target = injection && injection.target ? injection.target : {};
      const hit = findExtensionTab(target.tabId);
      if (!hit || !hit.tab.wc || hit.tab.wc.isDestroyed()) return undefined;
      const wc = hit.tab.wc;
      const parts = [];
      if (typeof injection.css === 'string' && injection.css) parts.push(injection.css);
      if (Array.isArray(injection.files) && injection.files.length) {
        parts.push(...readExtensionInjectionFiles(runtimeId, injection.files));
      }
      const css = parts.join('\n');
      const tabKey = getExtensionTabId(hit.controller, hit.tab);
      const list = extensionInsertedCss.get(tabKey) || [];
      const remaining = [];
      for (const entry of list) {
        const matches = !css || entry.css === css;
        if (!matches) { remaining.push(entry); continue; }
        try {
          if (entry.key) await promiseWithTimeout(wc.removeInsertedCSS(entry.key), 1500, undefined);
          else if (wc.mainFrame) {
            const code = '(function(){for(const s of document.querySelectorAll("style[data-rattle-ext-css]")){if(s.textContent===' + JSON.stringify(entry.css) + ')s.remove();}return true;})()';
            await promiseWithTimeout(wc.mainFrame.executeJavaScript(code), 1200, undefined);
          }
        } catch { /* ignore */ }
      }
      if (remaining.length) extensionInsertedCss.set(tabKey, remaining);
      else extensionInsertedCss.delete(tabKey);
      return undefined;
    },
    'scripting.getRegisteredContentScripts': (_runtimeId, filter = {}) => {
      const runtimeId = String(_runtimeId || '');
      const list = extensionRegisteredScripts.get(runtimeId) || [];
      const ids = filter && Array.isArray(filter.ids) ? new Set(filter.ids.map(String)) : null;
      return list.filter((script) => !ids || ids.has(script.id)).map((script) => ({ ...script }));
    },
    'scripting.registerContentScripts': (_runtimeId, scripts = []) => {
      const runtimeId = String(_runtimeId || '');
      const list = (extensionRegisteredScripts.get(runtimeId) || []).slice();
      for (const raw of scripts) {
        const script = normalizeRegisteredContentScript(raw);
        if (!script) continue;
        const index = list.findIndex((item) => item.id === script.id);
        if (index >= 0) list[index] = script;
        else list.push(script);
      }
      extensionRegisteredScripts.set(runtimeId, list);
      return undefined;
    },
    'scripting.unregisterContentScripts': (_runtimeId, filter = {}) => {
      const runtimeId = String(_runtimeId || '');
      let list = extensionRegisteredScripts.get(runtimeId) || [];
      const ids = filter && Array.isArray(filter.ids) ? new Set(filter.ids.map(String)) : null;
      if (ids) list = list.filter((script) => !ids.has(script.id));
      else list = [];
      if (list.length) extensionRegisteredScripts.set(runtimeId, list);
      else extensionRegisteredScripts.delete(runtimeId);
      return undefined;
    },
    'scripting.updateContentScripts': (_runtimeId, scripts = []) => {
      const runtimeId = String(_runtimeId || '');
      const list = (extensionRegisteredScripts.get(runtimeId) || []).slice();
      for (const raw of scripts) {
        const script = normalizeRegisteredContentScript(raw);
        if (!script) continue;
        const index = list.findIndex((item) => item.id === script.id);
        if (index >= 0) list[index] = script;
        else list.push(script);
      }
      extensionRegisteredScripts.set(runtimeId, list);
      return undefined;
    },
    'downloads.download': (runtimeId, options = {}) => startExtensionDownload(runtimeId, options),
    'downloads.search': (_runtimeId, query = {}) => {
      const data = store && store.data && store.data.downloads ? store.data.downloads : [];
      return queryExtensionDownloads(data, query);
    },
    'downloads.cancel': (_runtimeId, id) => {
      const record = findRecord(id);
      return record ? extensionDownloadAction('cancel', { id: record.id }) : undefined;
    },
    'downloads.pause': (_runtimeId, id) => {
      const record = findRecord(id);
      return record ? extensionDownloadAction('pause', { id: record.id }) : undefined;
    },
    'downloads.resume': (_runtimeId, id) => {
      const record = findRecord(id);
      return record ? extensionDownloadAction('resume', { id: record.id }) : undefined;
    },
    'downloads.open': (_runtimeId, id) => {
      const record = findRecord(id);
      return record ? extensionDownloadAction('open', { id: record.id }) : undefined;
    },
    'downloads.show': (_runtimeId, id) => {
      const record = findRecord(id);
      return record ? extensionDownloadAction('show', { id: record.id }) : undefined;
    },
    'downloads.removeFile': async (_runtimeId, id) => {
      const record = findRecord(id);
      if (record && record.path) { try { await fs.promises.unlink(record.path); } catch { /* ignore */ } }
      return undefined;
    },
    'downloads.acceptDanger': (_runtimeId, id) => {
      const record = findRecord(id);
      if (!record) return undefined;
      const request = [...pendingDangerousDownloads.values()].find((entry) => entry.record && entry.record.id === record.id);
      if (request) settleDangerousDownload(request, true);
      return undefined;
    },
    'downloads.erase': (_runtimeId, query = {}) => {
      const data = store && store.data && store.data.downloads ? store.data.downloads : [];
      const items = queryExtensionDownloads(data, query);
      const erased = [];
      for (const item of items) {
        const recordId = resolveExtensionDownloadRecordId(item.id);
        const entry = data.find((candidate) => String(candidate.id) === String(recordId));
        if (!entry || entry.state === 'progressing') continue;
        emitExtensionDownloadErased(entry);
        erased.push(item.id);
        if (store) store.removeDownload(entry.id);
      }
      return erased;
    },
    'downloads.setShelfEnabled': () => undefined,
    'downloads.getFileIcon': async (_runtimeId, id, options = {}) => {
      const record = findRecord(id);
      if (!record || !record.path || !fs.existsSync(record.path)) return '';
      const size = options && ['small', 'normal', 'large'].includes(options.size) ? options.size : 'large';
      try {
        const image = await app.getFileIcon(record.path, { size });
        const dataUrl = image && typeof image.toDataURL === 'function' ? image.toDataURL() : '';
        return typeof dataUrl === 'string' && /^data:image\//i.test(dataUrl) ? dataUrl : '';
      } catch {
        return '';
      }
    },
  };
  for (const [method, handler] of Object.entries(handlers)) {
    if (!method.startsWith('downloads.') || typeof handler !== 'function') continue;
    handlers[method] = (runtimeId, ...args) => {
      requireExtensionPermission(runtimeId, 'downloads');
      return handler(runtimeId, ...args);
    };
  }
  const scriptingInjectionMethods = new Set([
    'scripting.executeScript',
    'scripting.insertCSS',
    'scripting.removeCSS',
  ]);
  for (const [method, handler] of Object.entries(handlers)) {
    if (!method.startsWith('scripting.') || typeof handler !== 'function') continue;
    handlers[method] = (runtimeId, ...args) => {
      requireExtensionPermission(runtimeId, 'scripting');
      if (scriptingInjectionMethods.has(method)) {
        const target = args[0] && args[0].target;
        const hit = findExtensionTab(target && target.tabId);
        if (hit && !extensionHasCapturePermission(runtimeId, hit.tab)) {
          throw new Error('Extension does not have permission to access this tab');
        }
      }
      return handler(runtimeId, ...args);
    };
  }
  return handlers;
}
const activeDownloadItems = new Map(); // download record id -> Electron DownloadItem
const reservedDownloadPaths = new Set(); // save paths handed out this session (guards simultaneous same-name downloads)
const permissionDecisions = new Map(); // `${partition}|${origin}|${permission}` -> 'allow' | 'deny'
// Persisted site-permission decisions (Chrome keeps these across restarts).
// store.data.sitePermissions mirrors the Map; loaded lazily once, written
// through on every change.
const sessionPartitionKeys = new WeakMap(); // Electron Session -> partition key
let permissionDecisionsLoaded = false;
function loadPermissionDecisions() {
  if (permissionDecisionsLoaded) return;
  permissionDecisionsLoaded = true;
  try {
    const saved = (store && store.data && store.data.sitePermissions) || {};
    for (const [key, value] of Object.entries(saved)) {
      if (typeof key === 'string' && (value === 'allow' || value === 'deny')) {
        permissionDecisions.set(key, value);
      }
    }
  } catch { /* empty decisions are a safe default */ }
}
function persistPermissionDecisions() {
  try {
    if (!store || !store.data) return;
    loadPermissionDecisions();
    store.data.sitePermissions = Object.fromEntries(permissionDecisions);
    store.save();
  } catch { /* persistence is best-effort; in-memory decisions still apply */ }
}

// Sites the user chose "Never" on a save-password prompt (Chrome keeps
// these across restarts). store.data.passwordSaveDeclined mirrors the
// list; same write-through pattern as sitePermissions above.
function declinedPasswordOrigins() {
  try {
    const list = store && store.data && store.data.passwordSaveDeclined;
    return Array.isArray(list) ? list.filter((v) => typeof v === 'string' && v) : [];
  } catch { return []; }
}
function persistDeclinedPasswordOrigins(list) {
  try {
    if (!store || !store.data) return;
    store.data.passwordSaveDeclined = [...new Set(list)].slice(0, 256);
    store.save();
  } catch { /* persistence is best-effort */ }
}
// Recent print destinations (Chrome's Recent group in the destination
// picker): most-recent-first destination values ('pdf' or a printer
// name), persisted like the other small lists above.
function printDestinationRecents() {
  try {
    const list = store && store.data && store.data.printDestinations;
    return Array.isArray(list) ? list.filter((v) => typeof v === 'string' && v).slice(0, 5) : [];
  } catch { return []; }
}
function rememberPrintDestination(dest) {
  try {
    if (!store || !store.data || !dest) return;
    store.data.printDestinations = [dest, ...printDestinationRecents().filter((v) => v !== dest)].slice(0, 5);
    store.save();
  } catch { /* persistence is best-effort */ }
}
// printToPDF has no header/footer option (wc.print does), so the PDF
// path stamps fixed-position header/footer divs into the hidden render
// window; position:fixed repeats on every printed page. Calling with
// enabled=false removes any previous stamp.
async function stampPrintHeaderFooter(wc, enabled, title, url) {
  if (!wc || wc.isDestroyed()) return;
  const payload = JSON.stringify({ enabled: !!enabled, title: String(title || ''), url: String(url || '') })
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  try {
    await wc.executeJavaScript(`(() => {
      const s = ${payload};
      document.querySelectorAll('[data-rattle-print-hf]').forEach((el) => el.remove());
      if (!s.enabled) return true;
      const host = document.body || document.documentElement;
      const mk = (txt, isHeader) => {
        const d = document.createElement('div');
        d.setAttribute('data-rattle-print-hf', '');
        d.textContent = txt;
        d.style.cssText = 'position:fixed;' + (isHeader ? 'top:0;' : 'bottom:0;') + 'left:0;right:0;text-align:center;font:10px sans-serif;color:#444;z-index:2147483647;pointer-events:none;background:transparent;';
        host.appendChild(d);
      };
      if (s.title) mk(s.title, true);
      if (s.url) mk(s.url, false);
      return true;
    })()`, true);
  } catch { /* ignore: PDF still renders without furniture */ }
}
// Origin of the frame that sent a password action, from Electron's sender
// frame (never page-supplied data). Falls back to the tab's top URL for
// renderer-originated calls that carry no sender frame.
function senderOriginForPasswordAction(senderTab, senderFrameUrl) {
  try {
    return normalizePasswordOrigin(senderFrameUrl
      || (senderTab && senderTab.wc && senderTab.wc.getURL ? senderTab.wc.getURL() : ''));
  } catch { return ''; }
}

// Bookmark/history ownership lives in the Rattle browser-slice core: the
// JS store is its persisted projection (see the tripwire below and the
// Rattle-first mutation paths). No parallel mirror state is kept here.
// Hosts the user explicitly continued past a certificate warning this session
// (Chrome's "Proceed to site (unsafe)" behavior). Kept in memory only.
const certificateBypassHosts = new Set();
const MAX_PERMISSION_DECISIONS = 512;
const pendingPermissionRequests = new Map(); // request id -> { id, key, callbacks, controller, wcId, ... }
const pendingPermissionRequestsByKey = new Map(); // dedupe key -> request id
let nextPermissionRequestId = 0;
// Screen-share picker state. Mirrors the permission-request pattern: the web
// content's getDisplayMedia() call is held until the user chooses a source in
// the picker, or denies the request.
const pendingDisplayMediaRequests = new Map(); // request id -> { id, controller, wcId, request, callback }
let nextDisplayMediaRequestId = 0;
// Active screen shares, keyed by webContents id, for stop/restart control.
const activeScreenShares = new Map(); // wcId -> { sourceId, sourceType, controller, stop }

function rememberPermissionDecision(key, value) {
  if (!key) return;
  if (!permissionDecisions.has(key) && permissionDecisions.size >= MAX_PERMISSION_DECISIONS) {
    const oldest = permissionDecisions.keys().next().value;
    if (oldest) permissionDecisions.delete(oldest);
  }
  permissionDecisions.set(key, value);
  persistPermissionDecisions();
}

function findControllerForWebContents(wc) {
  if (!wc) return null;
  const entry = tabRegistry.get(wc.id);
  if (entry && entry.controller) return entry.controller;
  for (const controller of controllers) {
    if (controller.win && !controller.win.isDestroyed() && controller.win.webContents.id === wc.id) return controller;
    if (controller.findView && !controller.findView.webContents.isDestroyed() && controller.findView.webContents.id === wc.id) return controller;
  }
  const win = BrowserWindow.fromWebContents(wc);
  return win ? controllerByWindow.get(win.id) || null : null;
}

// WebFrameMain carries no webContents accessor in this Electron build, so the
// controller and the tab containing the requesting frame are found by matching
// the top frame's identity against the tabs.
function findControllerAndTabForFrame(frame) {
  if (!frame) return { controller: null, tab: null };
  const top = frame.top || frame;
  const topRoutingId = top && top.routingId != null ? Number(top.routingId) : null;
  if (topRoutingId == null) return { controller: null, tab: null };
  for (const controller of controllers) {
    if (!controller || !controller.win || controller.win.isDestroyed()) continue;
    for (const tab of (controller.tabs || new Map()).values()) {
      try {
        if (!tab || !tab.wc || tab.wc.isDestroyed() || !tab.wc.mainFrame) continue;
        if (Number(tab.wc.mainFrame.routingId) === topRoutingId) return { controller, tab };
      } catch { /* ignore */ }
    }
  }
  return { controller: null, tab: null };
}

// ----- Rattle tripwire -----
// The core owns tab/bookmark/history state and JS applies its replies, so
// --- Core seeding + crash recovery -----------------------------------------
// Seed a core client's bookmark/history sets from the persisted store
// projection and (re)reserve the tab-id pool it mints from. Used at boot
// and by crash recovery; the caller owns pool reset/burn-in ordering.
async function seedCoreFromStore(core) {
  tabIdPool.attach(core);
  const t0 = Date.now();
  const seedBookmarks = ((store.data && store.data.bookmarks) || []).filter((b) => b && b.url);
  const seedHistory = ((store.data && store.data.history) || []).filter((h) => h && h.url);
  // One batched pipe write for the whole projection: per-entry writes
  // cost ~1ms each on Windows, which blocked startup for seconds on
  // real profiles (thousands of history entries). Order is preserved
  // because the core is strictly sequential.
  await core.seedCollections(seedBookmarks, seedHistory).catch(() => {});
  const reserved = await tabIdPool.refill(512);
  if (reserved > 0) {
    console.log(`[core] Rattle authoritative: seeded ${seedBookmarks.length} bookmarks + ${seedHistory.length} history entries, reserved ${reserved} tab ids (${Date.now() - t0}ms)`);
  } else {
    console.warn('[core] RATTLE UNAVAILABLE: tab id reservation failed — JS fallback ids in use');
  }
}

let coreShuttingDown = false;
let coreRebuildPromise = null;
let coreRestartTimer = null;
function scheduleCoreRestart() {
  if (coreShuttingDown || coreRestartTimer) return;
  coreRestartTimer = setTimeout(() => {
    coreRestartTimer = null;
    rebuildRattleCore().catch(() => {});
  }, 400);
  if (coreRestartTimer.unref) coreRestartTimer.unref();
}

function tabHistoryForRebuild(tab) {
  try {
    if (tab.wc && !tab.wc.isDestroyed()) {
      const nav = tab.wc.navigationHistory;
      const entries = nav.getAllEntries().map((e) => e && e.url).filter(Boolean);
      if (entries.length) {
        const index = nav.getActiveIndex();
        return { entries, index: index >= 0 ? index : entries.length - 1 };
      }
    }
  } catch { /* fall through */ }
  if (tab.discardedHistory && Array.isArray(tab.discardedHistory.entries) && tab.discardedHistory.entries.length) {
    return {
      entries: tab.discardedHistory.entries.map((e) => e && e.url).filter(Boolean),
      index: Math.max(0, Number(tab.discardedHistory.index) || 0),
    };
  }
  const url = tab.actualUrl || '';
  return url ? { entries: [url], index: 0 } : { entries: [], index: 0 };
}

// Restart a dead browser-slice and rebuild its authoritative state:
// re-seed bookmark/history sets from the store projection, burn the fresh
// core's id counter past every live JS tab id (so pooled ids can never
// collide with tabs minted before the crash), then create every live tab
// in the new core with its existing id, title and history stack. Two
// reconcile passes absorb tabs created/closed during the outage itself.
async function rebuildRattleCore() {
  if (coreShuttingDown) return;
  if (coreRebuildPromise) return coreRebuildPromise;
  coreRebuildPromise = (async () => {
    const executable = getBrowserCoreExecutable();
    if (!executable) {
      console.warn('[core] RATTLE UNAVAILABLE: core died and no browser-slice executable exists to restart from. Continuing in degraded JS-only mode.');
      return;
    }
    console.warn('[core] RATTLE CORE LOST — restarting browser-slice and rebuilding authoritative state from the live tabs…');
    const client = new RattleBrowserCore(executable);
    client.onExit = () => scheduleCoreRestart();
    client.start();
    try {
      await client.state();
    } catch (error) {
      console.warn('[core] RATTLE UNAVAILABLE: restarted core did not answer:', error && error.message);
      return;
    }
    browserCore = client;
    tabIdPool.reset(client);
    await seedCoreFromStore(client).catch(() => {});
    let maxId = 0;
    for (const controller of controllers) {
      for (const tab of controller.tabs.values()) {
        const nid = rattleNumericTabId(tab);
        if (nid != null && nid > maxId) maxId = nid;
      }
    }
    if (maxId > 0) {
      try {
        await client.allocIds(maxId + 1);
        tabIdPool.reset(client);
        await tabIdPool.refill(512);
      } catch { /* pool refills lazily via allocTabId */ }
    }
    const reconcile = async () => {
      for (const controller of controllers) {
        await client.windowNew(controller.id).catch(() => {});
        const coreTabs = await client.tabsInWindow(controller.id).catch(() => []);
        const coreIds = new Set(coreTabs.map((t) => t.id));
        for (const tabId of controller.tabOrder) {
          const tab = controller.tabs.get(tabId);
          const nid = rattleNumericTabId(tab);
          if (!tab || nid == null || coreIds.has(nid)) continue;
          await client.createTab(nid, controller.id, tab.title || 'Tab').catch(() => {});
          const hist = tabHistoryForRebuild(tab);
          if (hist.entries.length) await client.seedTabHistory(nid, hist.entries, hist.index).catch(() => {});
          coreIds.add(nid);
        }
        for (const coreTab of coreTabs) {
          if (!controller.tabs.has(`t${coreTab.id}`)) await client.closeTab(coreTab.id).catch(() => {});
        }
        const activeId = rattleNumericTabId(controller.tabs.get(controller.activeTabId));
        if (activeId != null) await client.activateTab(activeId).catch(() => {});
      }
    };
    await reconcile();
    await reconcile();
    console.warn('[core] RATTLE CORE REBUILT: authoritative state restored from live tabs.');
    scheduleRattleTripwire();
  })();
  try { await coreRebuildPromise; } finally { coreRebuildPromise = null; }
}

// there is no mirror left to read back. What remains is a cheap tripwire:
// after state changes, compare COUNTS (tabs / bookmarks / history entries)
// between the core and the persisted projection. Any divergence means a
// mutation path bypassed the core — warn loudly (deduped per signature).
// This never fixes anything up; it only trips when ownership is violated.
let tripwireTimer = null;
let lastTripwireSignature = '';
function scheduleRattleTripwire() {
  if (!browserCore || !browserCore.isRunning()) return;
  if (tripwireTimer) clearTimeout(tripwireTimer);
  tripwireTimer = setTimeout(() => {
    tripwireTimer = null;
    rattleTripwire().catch(() => {});
  }, 250);
}

async function rattleTripwire() {
  if (!browserCore || !browserCore.isRunning()) return;
  const mismatches = [];
  try {
    const parsed = browserCore.parseState(await browserCore.state());
    let jsTabs = 0;
    for (const controller of controllers) jsTabs += controller.tabs ? controller.tabs.size : 0;
    if (parsed && parsed.tabs !== jsTabs) mismatches.push(`tabs rattle=${parsed.tabs} js=${jsTabs}`);
  } catch { /* transient: next mutation re-checks */ }
  try {
    const coreBookmarks = Number(await browserCore.bookmarkCount());
    const jsBookmarks = store && store.data && Array.isArray(store.data.bookmarks) ? store.data.bookmarks.length : null;
    if (jsBookmarks != null && coreBookmarks !== jsBookmarks) mismatches.push(`bookmarks rattle=${coreBookmarks} js=${jsBookmarks}`);
  } catch { /* transient */ }
  try {
    const jsHistory = store && store.data && Array.isArray(store.data.history) ? store.data.history : null;
    // The persisted projection caps at 5000 entries (oldest evicted); the
    // core set is uncapped, so counts legitimately diverge at the cap.
    if (jsHistory && jsHistory.length < 5000) {
      const coreHistory = Number(await browserCore.historyCount());
      if (coreHistory !== jsHistory.length) mismatches.push(`history rattle=${coreHistory} js=${jsHistory.length}`);
    }
  } catch { /* transient */ }
  const signature = mismatches.join('; ');
  if (mismatches.length) {
    if (signature !== lastTripwireSignature) {
      console.warn('[core] Rattle tripwire — core/projection divergence:', signature);
    }
  } else if (process.env.RATTLE_DEBUG_MIRROR) {
    console.log('[mirror-debug] tripwire ok');
  }
  lastTripwireSignature = signature;
}

function settlePermissionRequest(req, allow) {
  if (!req || !pendingPermissionRequests.has(req.id)) return;
  pendingPermissionRequests.delete(req.id);
  if (req.key) {
    rememberPermissionDecision(req.key, allow ? 'allow' : 'deny');
    if (pendingPermissionRequestsByKey.get(req.key) === req.id) pendingPermissionRequestsByKey.delete(req.key);
  }
  const controller = req.controller;
  if (controller && controller.activePermissionRequest === req) {
    controller.activePermissionRequest = null;
    controller.advancePermissionPrompt();
  } else if (controller && Array.isArray(controller.permissionQueue)) {
    controller.permissionQueue = controller.permissionQueue.filter((item) => item.id !== req.id);
  }
  for (const callback of req.callbacks) {
    try { callback(Boolean(allow)); } catch { /* renderer went away */ }
  }
}

function showDisplayMediaPicker(request, callback) {
  const frame = request && request.frame;
  // WebFrameMain carries no webContents accessor in this build; match by top frame.
  const { controller: frameController, tab: requestingTab } = findControllerAndTabForFrame(frame);
  const controller = frameController;
  if (!controller || !controller.win || controller.win.isDestroyed()) {
    try { callback(null); } catch { /* ignore */ }
    return;
  }
  const id = `display-media-${++nextDisplayMediaRequestId}`;
  const wcId = requestingTab && requestingTab.wc ? requestingTab.wc.id : null;
  const req = { id, request, callback, controller, wcId, settled: false };
  pendingDisplayMediaRequests.set(id, req);
  // If the requesting tab/window goes away while the picker is open, the
  // request must settle (deny) instead of leaking the pending entry and
  // the Electron callback forever. The settled flag makes this safe if
  // the user answers first; the 5-minute timer is a backstop.
  req._timeout = setTimeout(() => {
    if (!req.settled) settleDisplayMediaRequest(req, null);
  }, 5 * 60 * 1000);
  if (req._timeout.unref) req._timeout.unref();
  const origin = request.securityOrigin || '';
  const audioRequested = Boolean(request.audioRequested);
  const tabs = Array.from((controller.tabs || new Map()).values())
    .filter((t) => t && t.wc && !t.wc.isDestroyed())
    .map((t) => ({ id: `tab:${t.id}`, name: t.title || t.url || 'Tab', type: 'tab', title: t.title, url: t.url, tabId: t.id }));
  // Show the picker immediately with the tab sources. Screen/window enumeration
  // is slow (or unsupported) in some environments — the user must always get a
  // choice, and tabs are always available. Sources are added when enumeration
  // completes; if it fails or never completes, the picker stays open with tabs.
  controller.showDisplayMediaPicker(req, { id, origin, sources: [], tabs, audioRequested });
  // Capture sources with thumbnails so the picker can show what will be shared.
  desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 150, height: 150 } })
    .then((sources) => {
      if (req.settled) return;
      const screenSources = (sources || []).map((src) => ({
        id: src.id,
        name: src.name,
        type: src.type,
        thumbnail: src.thumbnail && src.thumbnail.isEmpty() ? null : (src.thumbnail ? src.thumbnail.toDataURL() : null),
      }));
      controller.updateDisplayMediaPickerSources(req, screenSources);
    })
    .catch(() => {
      // Screen/window enumeration failed — the picker stays open with tabs.
    });
}

function settleDisplayMediaRequest(req, choice) {
  if (!req || req.settled) return;
  req.settled = true;
  pendingDisplayMediaRequests.delete(req.id);
  if (req._timeout) { clearTimeout(req._timeout); req._timeout = null; }
  const controller = req.controller;
  if (controller && controller.activeDisplayMediaRequest === req) {
    if (choice) {
      // The share is now active — keep the picker in the sharing state (the
      // renderer shows the Stop button). It is advanced when the share ends,
      // not when the request settles.
    } else {
      controller.activeDisplayMediaRequest = null;
      controller.advanceDisplayMediaPicker();
    }
  } else if (controller && Array.isArray(controller.displayMediaQueue)) {
    controller.displayMediaQueue = controller.displayMediaQueue.filter((item) => item.req && item.req.id !== req.id);
  }
  if (controller && activeScreenShares.has(req.wcId)) {
    activeScreenShares.delete(req.wcId);
  }
  const request = req.request;
  const callback = req.callback;
  if (!choice) {
    try { callback(null); } catch { /* renderer went away */ }
    return;
  }
  // Build the stream object. Tab capture uses the frame of the tab's webContents;
  // screen/window capture uses the desktopCapturer source id.
  try {
    if (choice.type === 'tab') {
      const tab = controller.tabs && controller.tabs.get ? controller.tabs.get(choice.tabId) : null;
      if (!tab || !tab.wc || tab.wc.isDestroyed()) {
        try { callback(null); } catch { /* ignore */ }
        return;
      }
      const frame = tab.wc.mainFrame;
      if (!frame) {
        try { callback(null); } catch { /* ignore */ }
        return;
      }
      const streams = { video: frame };
      // Audio for a tab is captured from the same webContents.
      if (request && request.audioRequested) {
        streams.audio = frame;
        streams.enableLocalEcho = false;
      }
      try { callback(streams); } catch { /* ignore */ }
    } else {
      const streams = { video: { id: choice.sourceId, name: choice.sourceName } };
      // System audio capture is supported on Windows via 'loopback'.
      if (request && request.audioRequested && process.platform === 'win32') {
        streams.audio = 'loopback';
      }
      try { callback(streams); } catch { /* ignore */ }
    }
    if (controller) {
      activeScreenShares.set(req.wcId, {
        sourceId: choice.sourceId || choice.tabId,
        sourceType: choice.type,
        controller,
        request,
      });
    }
  } catch {
    try { callback(null); } catch { /* ignore */ }
  }
}

function cancelDisplayMediaRequests(predicate) {
  for (const req of [...pendingDisplayMediaRequests.values()]) {
    try {
      if (predicate(req)) settleDisplayMediaRequest(req, null);
    } catch { /* ignore */ }
  }
}

function cancelPermissionRequests(predicate) {
  for (const req of [...pendingPermissionRequests.values()]) {
    if (predicate(req)) settlePermissionRequest(req, false);
  }
}

function settleDangerousDownload(req, keep) {
  const entry = pendingDangerousDownloads.get(req.id);
  if (!entry) return;
  pendingDangerousDownloads.delete(req.id);
  const { controller, record, finalPath, quarantinePath } = entry;
  let kept = Boolean(keep);
  if (kept) {
    try {
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.renameSync(quarantinePath, finalPath);
    } catch {
      try {
        fs.copyFileSync(quarantinePath, finalPath);
        fs.rmSync(quarantinePath, { force: true });
      } catch {
        kept = false;
      }
    }
  }
  if (kept) {
    controller.updateDownload(record.id, {
      state: 'completed',
      path: finalPath,
      filename: path.basename(finalPath),
      danger: true,
      dangerAccepted: true,
      endTime: Date.now(),
    });
  } else {
    try { fs.rmSync(quarantinePath, { force: true }); } catch { /* ignore */ }
    controller.updateDownload(record.id, {
      state: 'blocked',
      path: '',
      danger: true,
      dangerAccepted: false,
      endTime: Date.now(),
    });
  }
  reservedDownloadPaths.delete(finalPath);
  if (controller.activeDangerousDownload === req) {
    controller.activeDangerousDownload = null;
    controller.advanceDangerousPrompt();
  } else if (Array.isArray(controller.dangerQueue)) {
    controller.dangerQueue = controller.dangerQueue.filter((item) => item.id !== req.id);
  }
}

function cancelDangerousDownloads(predicate) {
  for (const req of [...pendingDangerousDownloads.values()]) {
    if (predicate(req)) settleDangerousDownload(req, false);
  }
}

function threatListFilePath() {
  return path.join(app.getPath('userData'), 'threat-list.json');
}

function loadThreatListSync() {
  threatList = safetyTools.loadThreatList(threatListFilePath());
}

async function refreshThreatListIfStale() {
  if (process.env.RATTLE_DISABLE_THREAT_FEED === '1') return;
  if (!safetyTools.shouldRefresh(threatList)) return;
  try {
    const urls = await safetyTools.fetchThreatFeed({
      userAgent: userAgentForSession(),
      timeoutMs: 10000,
    });
    if (urls.length > 0) {
      threatList = safetyTools.saveThreatList(threatListFilePath(), { source: 'openphish', urls });
    }
  } catch (error) {
    console.warn('[safe-browsing] feed refresh failed:', error.message);
  }
}

function safetyThreatFor(url) {
  if (store && store.settings.safeBrowsing === false) return null;
  if (!/^https?:\/\//i.test(String(url || ''))) return null;
  return safetyTools.classifyUrl(url, threatList.index);
}

let defaultBrowserCheckedAt = 0;
let defaultBrowserCached = false;

function isDefaultBrowser() {
  const now = Date.now();
  if (now - defaultBrowserCheckedAt < 2000) return defaultBrowserCached;
  let value = false;
  const t0 = HITCH_DEBUG ? performance.now() : 0;
  try {
    value = process.platform === 'win32'
      ? isWindowsDefaultBrowser({ appRoot: APP_ROOT, executablePath: process.execPath, defaultApp: process.defaultApp })
      : app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https');
  } catch {
    value = false;
  }
  if (HITCH_DEBUG) {
    const ms = performance.now() - t0;
    if (ms >= 5) hitchLog('isDefaultBrowser', { ms: Math.round(ms), value });
  }
  defaultBrowserCheckedAt = now;
  defaultBrowserCached = value;
  return value;
}

// Default page zoom from Settings > Appearance. Per-site zoom overrides it.
function defaultZoomFactor() {
  const value = Number(store && store.settings ? store.settings.defaultZoom : 1);
  return Number.isFinite(value) && value >= 0.25 && value <= 5 ? value : 1;
}

function zoomForUrl(url, fallback = 1, allowStored = true) {
  const key = zoomKeyFor(url);
  if (allowStored && key && Object.prototype.hasOwnProperty.call(store.data.zoomLevels, key)) {
    const stored = Number(store.data.zoomLevels[key]);
    if (Number.isFinite(stored) && stored >= 0.25 && stored <= 5) return stored;
  }
  const def = defaultZoomFactor();
  return Number.isFinite(def) ? def : fallback;
}

function getCoreExecutable() {
  // The genuinely-compiled Rattle binary is preferred whenever it is present.
  // The Windows Rattle toolchain (v0.1.0-preview.4, x86_64-windows) compiles the
  // identical omnibox resolver code (rattle-core/rattle/src/{lib,main}.rt) into
  // a native Windows executable that runs natively in the Electron app. The
  // Linux toolchain (WSL2/Linux) produces a Linux x86_64 ELF (.rattle) that
  // runs on Linux only. The Rust stand-in binary (same code, compiled by rustc)
  // remains as a parity-tested fallback.
  const candidates = [];
  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'rattle-browser-core.rattle.exe'));
    candidates.push(path.join(process.resourcesPath, 'rattle-browser-core.rattle'));
    candidates.push(path.join(process.resourcesPath, 'rattle-browser-core.exe'));
  }
  candidates.push(path.join(APP_ROOT, '..', 'rattle-core', 'bin', 'rattle-browser-core.rattle.exe'));
  candidates.push(path.join(APP_ROOT, '..', 'rattle-core', 'bin', 'rattle-browser-core.rattle'));
  candidates.push(path.join(APP_ROOT, '..', 'rattle-core', 'bin', 'rattle-browser-core.exe'));
  candidates.push(path.join(APP_ROOT, 'rattle-core', 'bin', 'rattle-browser-core.rattle.exe'));
  candidates.push(path.join(APP_ROOT, 'rattle-core', 'bin', 'rattle-browser-core.rattle'));
  candidates.push(path.join(APP_ROOT, 'rattle-core', 'bin', 'rattle-browser-core.exe'));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const isRattleElf = candidate.endsWith('.rattle');
        const isRattleExe = candidate.endsWith('.rattle.exe');
        if (isRattleElf && process.platform !== 'linux') {
          // Linux ELF cannot execute natively on Windows; fall through.
          continue;
        }
        return candidate;
      }
    } catch { /* ignore */ }
  }
  return null;
}

function getBrowserCoreExecutable() {
  // The Rattle-compiled browser-slice binary is the authority for tab
  // identity/existence, per-window activation, navigation stacks, titles,
  // and the bookmark/history sets. JS consumes its replies and renders.
  // RATTLE_BROWSER_CORE_PATH overrides the search (tests use it to inject a
  // scripted fake core, proving the app depends on core replies).
  const candidates = [];
  if (process.env.RATTLE_BROWSER_CORE_PATH) candidates.push(process.env.RATTLE_BROWSER_CORE_PATH);
  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'browser_slice.exe'));
  }
  candidates.push(path.join(APP_ROOT, '..', 'browser-slice', 'bin', 'browser_slice.exe'));
  candidates.push(path.join(APP_ROOT, 'browser-slice', 'bin', 'browser_slice.exe'));
  candidates.push(path.join(APP_ROOT, '..', 'browser-slice', 'target', 'debug', 'browser_slice.exe'));
  candidates.push(path.join(APP_ROOT, 'browser-slice', 'target', 'debug', 'browser_slice.exe'));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

let coreExecutable = null;
let browserCore = null;
// Tab identity is owned by the Rattle browser-slice core: ids are allocated
// by the binary (alloc_ids) into a pre-reserved pool so synchronous callers
// can mint an id without awaiting IPC. The pool is attached and refilled at
// startup (awaited) and topped up in the background. If the core is absent
// the pool stays empty and ids fall back to a JS counter offset far above
// any core-allocated range — loudly, so a degraded session is visible.
// Ids are never persisted; session restore recreates tabs with fresh ids.
const tabIdPool = new TabIdPool(null);
let fallbackTabId = 1000000000;
let fallbackTabIdWarned = false;
function allocTabId() {
  const pooled = tabIdPool.alloc();
  if (pooled != null && Number.isFinite(pooled)) {
    if (tabIdPool.available() < 64) tabIdPool.refill(256).catch(() => {});
    return `t${pooled}`;
  }
  if (!fallbackTabIdWarned) {
    fallbackTabIdWarned = true;
    console.warn('[core] RATTLE UNAVAILABLE: tab id pool empty — JS fallback ids in use (offset 1e9). Tab identity is NOT core-allocated in this session.');
  }
  fallbackTabId += 1;
  return `t${fallbackTabId}`;
}
function rattleNumericTabId(tabOrId) {
  const raw = typeof tabOrId === 'string' ? tabOrId : (tabOrId && tabOrId.id);
  const n = Number(String(raw || '').replace(/^t/, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}
function rattleRunning() {
  return Boolean(browserCore && browserCore.isRunning());
}
function rattleSetTitle(tab, title) {
  const nid = rattleNumericTabId(tab);
  if (rattleRunning() && nid != null) browserCore.setTitle(nid, title).catch(() => {});
}
// Back/forward traversals must move the core index, not push. The flag is
// consumed by the did-start-navigation relay; the timeout clears it if the
// traversal never materializes (Chromium refused the navigation).
function rattleExpectBackForward(tab) {
  tab._rattleExpectBackForward = true;
  setTimeout(() => { if (tab && tab._rattleExpectBackForward) tab._rattleExpectBackForward = false; }, 1000);
}
const coreMismatchInputs = new Set();
const coreResolveCache = new Map(); // bounded cache of resolved inputs (including failures)
const coreVerifyInFlight = new Set();

function warnCoreMismatch(text, js, core) {
  if (!text || coreMismatchInputs.has(text)) return;
  if (js.kind !== core.kind || js.url !== core.url
    || js.displayUrl !== core.displayUrl || js.query !== core.query) {
    if (coreMismatchInputs.size >= 200) coreMismatchInputs.clear();
    coreMismatchInputs.add(text);
    console.warn('[core] JS/Rattle mismatch for input:', JSON.stringify(text), js, core);
  }
}

// Verify a fresh omnibox input against the Rattle-dialect core off the main
// thread. Spawning the helper synchronously on every Enter/URL open blocked the
// main process for tens of milliseconds before navigation even started. The JS
// twin is parity-tested against the core, so it answers immediately while the
// core result fills the cache and any divergence is logged.
function verifyInputWithCore(text) {
  if (!isCoreInputCacheable(text) || !coreExecutable || coreResolveCache.has(text) || coreVerifyInFlight.has(text)) return;
  if (coreVerifyInFlight.size >= 64) return;
  const executable = coreExecutable;
  coreVerifyInFlight.add(text);
  try {
    execFile(executable, ['resolve', text], { encoding: 'utf8', timeout: 1500, windowsHide: true }, (error, stdout) => {
      coreVerifyInFlight.delete(text);
      let parsed = null;
      try { parsed = error ? null : parseCoreOutput(stdout); } catch { parsed = null; }
      if (coreResolveCache.size >= 256) {
        const oldest = coreResolveCache.keys().next().value;
        coreResolveCache.delete(oldest);
      }
      coreResolveCache.set(text, parsed);
      if (parsed) {
        try { warnCoreMismatch(text, urlTools.resolveInput(text), parsed); } catch { /* best effort */ }
      }
    });
  } catch {
    coreVerifyInFlight.delete(text);
  }
}

/**
 * Resolve omnibox text. The parity-tested JS resolver answers synchronously so
 * navigation and suggestions are never blocked by a helper process; the
 * Rattle-dialect core verifies each new input asynchronously and cached core
 * results remain the source of truth for repeat requests.
 */
const SEARCH_ENGINE_TEMPLATES = {
  google: 'https://www.google.com/search?q=',
  bing: 'https://www.bing.com/search?q=',
  duckduckgo: 'https://duckduckgo.com/?q=',
  yahoo: 'https://search.yahoo.com/search?p=',
  ecosia: 'https://www.ecosia.org/search?q=',
  brave: 'https://search.brave.com/search?q=',
  youtube: 'https://www.youtube.com/results?search_query=',
  wikipedia: 'https://en.wikipedia.org/wiki/Special:Search?search=',
  amazon: 'https://www.amazon.com/s?k=',
};

// Chrome-style search-engine keywords (`youtube.com cats` searches YouTube)
// live in shared/url.js: keywordSearchResult(text, SEARCH_ENGINE_TEMPLATES).

function searchUrlFor(engine, query) {
  const template = SEARCH_ENGINE_TEMPLATES[engine] || SEARCH_ENGINE_TEMPLATES.google;
  return `${template}${encodeURIComponent(query)}`;
}

function resolveInput(input) {
  const text = String(input == null ? '' : input);
  const keywordResult = urlTools.keywordSearchResult(text, SEARCH_ENGINE_TEMPLATES);
  if (keywordResult) return keywordResult;
  // Chrome "what you typed" heuristic: a lone token matching the first label
  // of a visited host (`youtube`) navigates straight to that host.
  try {
    const trimmed = text.trim();
    if (trimmed && !/\s/.test(trimmed) && !trimmed.includes('.')) {
      const hostUrl = urlTools.exactHistoryHostUrl(trimmed, store.searchHistory(trimmed, 5));
      if (hostUrl) return { kind: 'url', page: '', url: hostUrl, displayUrl: trimmed, query: '' };
    }
  } catch { /* fall through to the shared resolver */ }
  let result = urlTools.resolveInput(text);
  const cacheable = isCoreInputCacheable(text);
  if (cacheable && coreResolveCache.has(text)) {
    const fromCore = coreResolveCache.get(text);
    if (fromCore) {
      try { warnCoreMismatch(text, result, fromCore); } catch { /* parity check is best effort */ }
      result = fromCore;
    }
  } else {
    verifyInputWithCore(text);
  }
  if (result.kind === 'search' && result.query != null) {
    const engine = store && store.settings ? store.settings.searchEngine : 'google';
    if (engine && SEARCH_ENGINE_TEMPLATES[engine]) {
      result = { ...result, url: searchUrlFor(engine, result.query) };
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Theme helpers
// ---------------------------------------------------------------------------

function currentTheme(controller) {
  if (controller && controller.incognito) return 'dark';
  const pref = store.settings.theme;
  if (pref === 'light' || pref === 'dark') return pref;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function chromePalette(theme, incognito) {
  if (theme === 'dark') {
    // Measured from the installed Chrome 159 dark New Tab capture
    // (chrome-newtab.png): frame/tab strip #1f2020, active tab and toolbar
    // #3c3c3c, with the #444746 divider underneath.
    return {
      tabStrip: '#1f2020',
      toolbar: '#3c3c3c',
      symbol: '#e8eaed',
      page: '#202124',
    };
  }
  return {
    tabStrip: '#d3e3fd',
    toolbar: '#ffffff',
    symbol: '#1f1f1f',
    page: '#ffffff',
  };
}

// Distinguish real popup windows (OAuth / "Sign in with Google", Apple, X
// identity flows) from ordinary target=_blank links. Popups need a real
// browser window with window.opener so the identity provider can post its
// credential back and close itself; turning them into tabs breaks sign-in.
function isPopupWindowRequest(disposition, features) {
  const value = String(features || '').trim();
  // A scripted window.open() without feature flags is still a real popup in
  // Chrome (it keeps window.opener, which OAuth/SSO providers require). A
  // target="_blank" link arrives as foreground-tab/background-tab instead.
  if (!value) return disposition === 'new-window';
  return /\b(?:popup|width|height|left|top|screenx|screeny|menubar|toolbar|location|status|resizable|scrollbars)\b/i.test(value);
}

function popupWindowOptions(controller, features) {
  const value = String(features || '');
  const read = (name, fallback) => {
    const match = new RegExp(`(?:^|,)\\s*${name}\\s*=\\s*(\\d+)`, 'i').exec(value);
    if (!match) return fallback;
    const n = Number(match[1]);
    return Number.isFinite(n) ? n : fallback;
  };
  const width = Math.max(360, Math.min(1200, read('width', 520)));
  const height = Math.max(360, Math.min(1000, read('height', 720)));
  const partition = controller.incognito ? `incognito:${controller.id}` : PERSIST_PARTITION;
  ensureSession(partition);
  const options = {
    width,
    height,
    minWidth: 360,
    minHeight: 420,
    autoHideMenuBar: true,
    show: true,
    backgroundColor: chromePalette(currentTheme(controller), controller.incognito).page,
    webPreferences: {
      preload: path.join(PRELOAD_DIR, 'tab-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: !(store && store.settings && store.settings.spellCheckerEnabled === false),
      partition,
      autoplayPolicy: 'no-user-gesture-required',
      additionalArguments: [
        `--rattle-platform-version=${CHROME_COMPAT_PLATFORM_VERSION}`,
        `--rattle-chrome-version=${CHROME_COMPAT_FULL}`,
      ],
    },
  };
  if (controller.win && !controller.win.isDestroyed()) options.parent = controller.win;
  return options;
}

function titleBarColorsFor(controller) {
  const theme = currentTheme(controller);
  const palette = chromePalette(theme, controller.incognito);
  return {
    color: palette.tabStrip,
    symbolColor: palette.symbol,
    height: TAB_STRIP_HEIGHT,
  };
}

function applyTitleBarColors(controller) {
  if (!controller || !controller.win || controller.win.isDestroyed()) return;
  try {
    controller.win.setTitleBarOverlay(titleBarColorsFor(controller));
  } catch { /* overlay unsupported on some Linux WMs */ }
  const palette = chromePalette(currentTheme(controller), controller.incognito);
  try {
    controller.win.setBackgroundColor(palette.tabStrip);
  } catch { /* ignore */ }
}

function userAgentForSession() {
  const platformToken = process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64';
  // Desktop Chrome sends a reduced User-Agent (major.0.0.0); the full build
  // version is only exposed through the high-entropy Client Hints. Sending the
  // full Chromium build in the UA contradicted navigator.userAgentData and
  // real Chrome on the same machine.
  const reducedVersion = `${CHROME_COMPAT_MAJOR}.0.0.0`;
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${reducedVersion} Safari/537.36`;
}

const CHROME_COMPAT_PROMPT_PERMISSIONS = ['camera', 'microphone', 'notifications', 'geolocation', 'midi', 'clipboard-read', 'push'];

function permissionStatesForOrigin(wc, rawUrl) {
  const states = {};
  for (const name of CHROME_COMPAT_PROMPT_PERMISSIONS) states[name] = 'prompt';
  let origin = '';
  try { origin = new URL(String(rawUrl || '')).origin; } catch { return states; }
  if (!origin || origin === 'null') return states;
  let partition = '';
  try { partition = sessionPartitionKeys.get(wc && wc.session) || ''; } catch { /* ignore */ }
  for (const name of CHROME_COMPAT_PROMPT_PERMISSIONS) {
    let decision = '';
    if (partition) decision = permissionDecisions.get(`${partition}|${origin}|${name}`) || '';
    if (!decision) {
      const suffix = `|${origin}|${name}`;
      for (const [key, value] of permissionDecisions) {
        if (key.endsWith(suffix)) decision = value; // last recorded wins
      }
    }
    if (decision === 'allow') states[name] = 'granted';
    else if (decision === 'deny') states[name] = 'denied';
  }
  return states;
}

function chromeCompatPageScriptFor(wc, rawUrl) {
  try {
    return CHROME_COMPAT_PAGE_SCRIPT.replace('__RATTLE_PERM_STATES__', JSON.stringify(permissionStatesForOrigin(wc, rawUrl)));
  } catch {
    return CHROME_COMPAT_PAGE_SCRIPT.replace('__RATTLE_PERM_STATES__', '{}');
  }
}

function injectChromeCompatIdentity(wc, options = {}) {
  if (!wc || wc.isDestroyed()) return;
  const current = wc.getURL();
  if (!/^https?:/i.test(current)) return;
  if (!options.skipMainFrame) {
    try {
      wc.executeJavaScript(chromeCompatPageScriptFor(wc, current)).catch(() => {});
    } catch { /* ignore */ }
  }
  try {
    const frames = wc.mainFrame ? wc.mainFrame.framesInSubtree : [];
    for (const frame of frames) {
      if (!frame || frame === wc.mainFrame) continue;
      if (!/^https?:/i.test(frame.url || '')) continue;
      try { frame.executeJavaScript(chromeCompatPageScriptFor(wc, frame.url)).catch(() => {}); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// rattle:// protocol and session setup
// ---------------------------------------------------------------------------

function resolveRattleFile(url) {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  const pathname = decodeURIComponent(parsed.pathname || '/');
  if (host === 'assets') {
    const name = path.basename(pathname);
    return path.join(ASSETS_DIR, name);
  }
  const base = path.basename(pathname);
  // Relative scripts/stylesheets on a rattle://<page>/ URL resolve against the
  // page host, so serve any file with an extension from the pages directory.
  if (base && path.extname(base)) {
    return path.join(PAGES_DIR, base);
  }
  const file = INTERNAL_PAGE_FILES[host];
  if (!file) return null;
  return path.join(PAGES_DIR, file);
}

const RATTLE_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};
// Internal pages use a small, fixed asset set. Bound the retained buffers so
// repeated navigation cannot grow the main process heap without limit.
const rattleAssetCache = createBoundedPromiseCache(64, (file) => fs.promises.readFile(file).then((buffer) => ({
  buffer,
  contentType: RATTLE_MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
})));

function readRattleAsset(file) {
  return rattleAssetCache.get(file);
}

async function handleRattleProtocol(request) {
  try {
    const file = resolveRattleFile(request.url);
    if (!file) {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    const { buffer, contentType } = await readRattleAsset(file);
    return new Response(buffer, {
      status: 200,
      headers: {
        'content-type': contentType,
        'cache-control': 'no-cache',
      },
    });
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    return new Response(`Bad request: ${error.message}`, { status: 400 });
  }
}

// Spell checking (Chromium hunspell): applied per session so the Settings
// toggle and preferred language take effect without a relaunch. The tab
// webPreferences also enable it; this session call is the runtime switch.
//
// Dictionaries are bundled (dictionaries/*.bdic, from the Electron
// hunspell_dictionaries release, licenses/ holds their COPYING files) and
// seeded into the profile's Dictionaries/Hunspell folders: in this build
// the default CDN download never fires, so without seeding hunspell has
// no dictionary to check against and silently marks nothing.
const SPELLCHECK_LANGUAGE_MAP = { en: 'en-US', es: 'es-ES', fr: 'fr-FR', de: 'de-DE', it: 'it-IT', pt: 'pt-PT', ru: 'ru-RU', ja: 'ja', 'zh-CN': 'zh-CN', ko: 'ko', ar: 'ar', hi: 'hi-IN' };
const SPELLCHECK_DICTIONARY_FILES = {
  'en-US': 'en-US-10-2.bdic', 'es-ES': 'es-ES-3-0.bdic', 'fr-FR': 'fr-FR-3-0.bdic',
  'de-DE': 'de-DE-3-0.bdic', 'it-IT': 'it-IT-3-0.bdic', 'pt-PT': 'pt-PT-3-0.bdic',
  'ru-RU': 'ru-RU-3-0.bdic', ko: 'ko-3-0.bdic', 'hi-IN': 'hi-IN-3-0.bdic',
};
function seedSpellCheckerDictionary(ses, lang) {
  try {
    const file = SPELLCHECK_DICTIONARY_FILES[lang];
    if (!file) return;
    const src = path.join(app.getAppPath(), 'dictionaries', file);
    if (!fs.existsSync(src)) return;
    // Partitioned sessions report a per-partition userData path, but the
    // hunspell service resolves dictionaries under the main profile dir;
    // seed both bases (and both folder names this build has used).
    const bases = new Set([app.getPath('userData')]);
    try { if (typeof ses.getUserDataPath === 'function') bases.add(ses.getUserDataPath()); } catch { /* main profile path only */ }
    const data = fs.readFileSync(src);
    for (const base of bases) {
      for (const dirName of ['Dictionaries', 'Hunspell']) {
        const dir = path.join(base, dirName);
        fs.mkdirSync(dir, { recursive: true });
        for (const name of [file, `${lang}.bdic`]) {
          const dest = path.join(dir, name);
          if (!fs.existsSync(dest)) fs.writeFileSync(dest, data);
        }
      }
    }
  } catch { /* dictionary seeding is best-effort */ }
}
function applySpellChecker(ses) {
  try {
    const settings = (store && store.data && store.data.settings) || {};
    const enabled = settings.spellCheckerEnabled !== false;
    ses.setSpellCheckerEnabled(enabled);
    if (!enabled) return;
    let lang = SPELLCHECK_LANGUAGE_MAP[settings.language || 'en'] || 'en-US';
    try {
      const avail = ses.availableSpellCheckerLanguages;
      if (Array.isArray(avail) && avail.length && !avail.includes(lang)) {
        lang = avail.includes('en-US') ? 'en-US' : avail[0];
      }
    } catch { /* keep mapped language */ }
    seedSpellCheckerDictionary(ses, lang);
    ses.setSpellCheckerLanguages([lang]);
  } catch { /* spellcheck is best-effort */ }
}
const spellcheckSessions = new Set();
function applySpellCheckerToAllSessions() {
  for (const ses of spellcheckSessions) applySpellChecker(ses);
}

function ensureSession(partition) {
  const ses = partition ? session.fromPartition(partition) : session.defaultSession;
  if (configuredSessions.has(ses)) return ses;
  configuredSessions.add(ses);
  loadPermissionDecisions();
  sessionPartitionKeys.set(ses, partition || 'default');
  try {
    ses.protocol.handle('rattle', handleRattleProtocol);
  } catch (error) {
    console.warn('[session] protocol registration failed:', error.message);
  }
  ses.setUserAgent(userAgentForSession(), 'en-US,en');
  spellcheckSessions.add(ses);
  applySpellChecker(ses);
  // Persist cookie rotations and site storage promptly. Netflix and other
  // sites rotate session cookies while browsing; if the app is closed or
  // restarted shortly afterwards, waiting for Chromium's periodic flush can
  // leave stale tokens on disk and sign the user out.
  if (partition === PERSIST_PARTITION) {
    if (!dnrDisabledByEnv()) {
      try {
        ensureDnrEngine().install(ses);
      } catch (error) {
        console.warn('[adblock] could not install DNR engine:', error && error.message ? error.message : error);
      }
    }
    installExtensionWorkerBridge(ses);
    let cookieFlushTimer = null;
    let lastCookieFlushAt = 0;
    let cookieFlushDirty = false;
    // Flush persistent cookie changes on a gentle cadence. Calling
    // flushStorageData()+flushStore() every 350 ms while sites rotate cookies
    // stalled the network service and made browsing feel sluggish. Graceful
    // quit still flushes unconditionally, so login sessions such as Netflix
    // are safely written before exit.
    const schedulePersistentFlush = () => {
      cookieFlushDirty = true;
      if (cookieFlushTimer) return;
      const sinceLast = Date.now() - lastCookieFlushAt;
      const delay = Math.max(1000, 15000 - sinceLast);
      cookieFlushTimer = setTimeout(() => {
        cookieFlushTimer = null;
        if (!cookieFlushDirty) return;
        cookieFlushDirty = false;
        lastCookieFlushAt = Date.now();
        try { ses.cookies.flushStore().catch(() => {}); } catch { /* ignore */ }
      }, delay);
      if (cookieFlushTimer.unref) cookieFlushTimer.unref();
    };
    try {
      ses.cookies.on('changed', (_event, cookie, cause, removed) => {
        broadcastExtensionCookieEvent({
          cookie: extensionCookieFor(cookie),
          cause: extensionCookieChangeCause(cause),
          removed: Boolean(removed),
        });
        // Session cookies are not persisted across restarts anyway; only
        // persistent login cookie rotations need an on-disk flush.
        if (cookie && cookie.session) return;
        schedulePersistentFlush();
      });
    } catch { /* ignore */ }
  }
  // Electron's network stack can keep the fallback Electron/... User-Agent and
  // Chromium-only Client Hints even after setUserAgent(). Rewrite the headers
  // on every outgoing request so Google and other embedded-browser checks see
  // a normal desktop Chrome identity.
  const chromeUa = userAgentForSession();
  const clientPlatform = process.platform === 'win32' ? '"Windows"' : process.platform === 'darwin' ? '"macOS"' : '"Linux"';
  // Precompute every header Chrome identity we rewrite so the onBeforeSendHeaders
  // hot path (runs for every request, including all subresources) allocates
  // nothing in the common case and only scans existing header names when a
  // differently-cased key needs to be replaced.
  const requiredIdentityHeaders = [
    ['User-Agent', chromeUa],
    ['Accept-Language', 'en-US,en;q=0.9'],
    ['sec-ch-ua', CHROME_COMPAT_SEC_CH_UA],
    ['sec-ch-ua-mobile', '?0'],
    ['sec-ch-ua-platform', clientPlatform],
  ];
  const highEntropyIdentityHeaders = [
    ['sec-ch-ua-full-version-list', CHROME_COMPAT_SEC_CH_UA_FULL],
    ['sec-ch-ua-full-version', `"${CHROME_COMPAT_FULL}"`],
    ['sec-ch-ua-arch', '"x86"'],
    ['sec-ch-ua-bitness', '"64"'],
    ['sec-ch-ua-platform-version', `"${CHROME_COMPAT_PLATFORM_VERSION}"`],
    ['sec-ch-ua-model', '""'],
    ['sec-ch-ua-wow64', '?0'],
    ['sec-ch-ua-form-factors', '"Desktop"'],
    ['sec-ch-device-memory', CHROME_COMPAT_DEVICE_MEMORY],
  ];
  const highEntropyHintNames = new Set(highEntropyIdentityHeaders.map(([name]) => name));
  // Electron's network stack does not persist Accept-CH opt-ins and therefore
  // never sends high-entropy Client Hints, unlike Chrome. Track Accept-CH per
  // origin and attach the requested values on subsequent requests so sites that
  // inspect UA-CH (Amazon sign-in, bot checks) see the same Chrome identity as
  // Chrome itself on documents, scripts and subresources.
  const clientHintOrigins = new Map();
  const rememberClientHints = (url, requested) => {
    let origin;
    try { origin = new URL(url).origin; } catch { return; }
    if (!origin || origin === 'null') return;
    const hints = clientHintOrigins.get(origin) || new Set();
    for (const hint of requested) hints.add(hint.toLowerCase());
    if (clientHintOrigins.has(origin)) clientHintOrigins.delete(origin);
    clientHintOrigins.set(origin, hints);
    while (clientHintOrigins.size > 2048) {
      const oldest = clientHintOrigins.keys().next();
      if (oldest.done) break;
      clientHintOrigins.delete(oldest.value);
    }
  };
  try {
    ses.webRequest.onHeadersReceived({
      urls: ['http://*/*', 'https://*/*'],
      types: ['mainFrame', 'subFrame'],
    }, (details, callback) => {
      try {
        const responseHeaders = details.responseHeaders || {};
        for (const key of Object.keys(responseHeaders)) {
          if (key.toLowerCase() !== 'accept-ch') continue;
          const values = Array.isArray(responseHeaders[key]) ? responseHeaders[key] : [responseHeaders[key]];
          for (const raw of values) {
            if (!raw) continue;
            const hints = String(raw).split(',').map((item) => item.trim()).filter(Boolean);
            if (hints.length) rememberClientHints(details.url, hints);
          }
        }
      } catch { /* ignore malformed headers */ }
      try {
        if (dnrEngineInstance && dnrEngineInstance.hasModifyResponseRules()) {
          const responseHeaders = details.responseHeaders || {};
          if (dnrEngineInstance.filterHeaders(details, responseHeaders, 'response')) {
            callback({ responseHeaders });
            return;
          }
        }
      } catch { /* ignore malformed header rules */ }
      callback({});
    });
  } catch (error) {
    console.warn('[session] client hints header hook failed:', error.message);
  }
  const fastOrigin = (rawUrl) => {
    const text = String(rawUrl || '');
    const scheme = text.indexOf('://');
    if (scheme < 0) return '';
    const hostStart = scheme + 3;
    const pathStart = text.indexOf('/', hostStart);
    const origin = pathStart < 0 ? text : text.slice(0, pathStart);
    return origin.toLowerCase();
  };
  const hasOwn = Object.prototype.hasOwnProperty;
  // Google first-party properties receive the full high-entropy Client Hints
  // set from Chrome itself (built-in critical-CH handling for Google), even on
  // a fresh profile with no Accept-CH opt-in stored. Without these the Web
  // Store backend classifies the browser as non-Chrome and serves the
  // "Switch to Chrome to install extensions and themes" banner with "Add to
  // Chrome" disabled (measured against a real Chrome capture).
  const GOOGLE_FIRST_PARTY_SUFFIXES = [
    '.google.com', '.youtube.com', '.gstatic.com', '.googleapis.com',
    '.googleusercontent.com', '.ytimg.com', '.ggpht.com', '.googlevideo.com',
    '.gvt1.com', '.gvt2.com', '.doubleclick.net', '.googlesyndication.com',
    '.googleadservices.com', '.googletagservices.com', '.withgoogle.com',
    '.google-analytics.com', '.googletagmanager.com', '.recaptcha.net',
    '.blogger.com', '.blogspot.com', '.g.co', '.goo.gl', '.google.com.br', '.google.co.uk',
  ];
  const isGoogleFirstPartyOrigin = (origin) => {
    try { return GOOGLE_FIRST_PARTY_SUFFIXES.some((suffix) => new URL(origin).hostname.endsWith(suffix)); } catch { return false; }
  };
  const buildLowerHeaderKeys = (headers) => {
    const map = Object.create(null);
    for (const key in headers) map[key.toLowerCase()] = key;
    return map;
  };
  // Rewrite the Chrome identity headers once per request. Kept outside the
  // request callback and branch-specialized so the common no-Accept-CH path
  // does no full header-name scans or per-request closure allocation.
  const rewriteIdentityHeaders = (details) => {
    const headers = details.requestHeaders || {};
    let lowerKeys = null;
    for (let i = 0; i < requiredIdentityHeaders.length; i += 1) {
      const name = requiredIdentityHeaders[i][0];
      const value = requiredIdentityHeaders[i][1];
      let key = hasOwn.call(headers, name) ? name : null;
      if (key === null) {
        if (!lowerKeys) lowerKeys = buildLowerHeaderKeys(headers);
        key = lowerKeys[name.toLowerCase()] || name;
      }
      if (headers[key] !== value) headers[key] = value;
    }
    let requestHints = null;
    const requestOrigin = fastOrigin(details.url);
    if (requestOrigin) {
      if (clientHintOrigins.size > 0) requestHints = clientHintOrigins.get(requestOrigin) || null;
      if (!requestHints && isGoogleFirstPartyOrigin(requestOrigin)) {
        requestHints = highEntropyHintNames;
      }
    }
    if (requestHints) {
      if (!lowerKeys) lowerKeys = buildLowerHeaderKeys(headers);
      for (let i = 0; i < highEntropyIdentityHeaders.length; i += 1) {
        const name = highEntropyIdentityHeaders[i][0];
        const value = highEntropyIdentityHeaders[i][1];
        const key = hasOwn.call(headers, name) ? name : (lowerKeys[name] || null);
        if (key !== null) {
          if (headers[key] !== value) headers[key] = value;
        } else if (requestHints.has(name)) {
          headers[name] = value;
        }
      }
    } else {
      // Electron does not persist Accept-CH opt-ins, so high-entropy hints are
      // typically absent. Still correct them if a native/extension request
      // added one with the canonical lowercase name.
      for (let i = 0; i < highEntropyIdentityHeaders.length; i += 1) {
        const name = highEntropyIdentityHeaders[i][0];
        if (hasOwn.call(headers, name) && headers[name] !== highEntropyIdentityHeaders[i][1]) {
          headers[name] = highEntropyIdentityHeaders[i][1];
        }
      }
    }
    if (store && store.settings.doNotTrack === true) {
      let dntKey = hasOwn.call(headers, 'DNT') ? 'DNT' : null;
      if (dntKey === null) {
        if (!lowerKeys) lowerKeys = buildLowerHeaderKeys(headers);
        dntKey = lowerKeys.dnt || 'DNT';
      }
      if (headers[dntKey] !== '1') headers[dntKey] = '1';
    }
    if (dnrEngineInstance && dnrEngineInstance.hasModifyRequestRules()) {
      try { dnrEngineInstance.filterHeaders(details, headers, 'request'); } catch { /* ignore malformed header rules */ }
    }
    return headers;
  };
  try {
    // User-Agent itself is already set natively via setUserAgent(); this hook
    // corrects the Client Hints brand list on every request type and fills in
    // high-entropy hints when the destination origin has opted in via Accept-CH.
    ses.webRequest.onBeforeSendHeaders({
      urls: ['http://*/*', 'https://*/*'],
      // Omit `types` so every resource type (documents, scripts, XHRs, images,
      // fonts, pings, media, etc.) receives the same Chrome Client Hints brand
      // list. Leaving image/font/ping out made Chromium send its native
      // Chromium-only sec-ch-ua on those requests while documents carried the
      // spoofed Google Chrome list, which fingerprinting sites can detect.
    }, (details, callback) => {
      try {
        callback({ cancel: false, requestHeaders: rewriteIdentityHeaders(details) });
      } catch {
        callback({ cancel: false, requestHeaders: details.requestHeaders });
      }
    });
  } catch (error) {
    console.warn('[session] request header hook failed:', error.message);
  }

  // Chrome prompts before a site may use the camera/microphone, notifications,
  // location, pointer lock, etc. Only capabilities that never need a prompt in
  // Chrome (fullscreen and sanitized clipboard writes) are granted silently.
  // Decisions are remembered per origin + permission and persisted in the
  // store projection (store.data.sitePermissions), like Chrome site settings.
  // Storage Access API requests happen during normal sign-in/embed flows on
  // sites like Google and Netflix. Chrome does not surface a prompt for these
  // in its default cookie mode, so grant them quietly instead of showing one.
  const silentPermissions = new Set([
    'fullscreen',
    'clipboard-sanitized-write',
    'storage-access',
    'top-level-storage-access',
    // Pointer lock (games/3D viewers): Chrome never prompts for it — the
    // request must arrive with transient user activation, which Chromium
    // enforces itself. Showing our chip held the Electron callback until
    // the answer arrived, by which time the activation had expired, so
    // the first post-Allow lock always failed with pointerlockerror.
    'pointerLock',
  ]);
  // Chrome's default notification setting is quiet: sites do not get a big
  // permission prompt just for calling Notification.requestPermission() and
  // are denied unless the user explicitly enables notifications for the site.
  const defaultBlockedPermissions = new Set(['notifications', 'push']);
  const permissionActions = {
    media: 'use your camera and microphone',
    audioCapture: 'use your microphone',
    videoCapture: 'use your camera',
    notifications: 'show notifications',
    pointerLock: 'control your pointer',
    'idle-detection': 'know when you are idle',
    'speaker-selection': 'use your speakers',
    geolocation: 'know your location',
    midiSysex: 'use your MIDI devices',
    'clipboard-read': 'see your clipboard',
    'display-capture': 'share your screen',
    'window-management': 'manage your windows',
    'local-fonts': 'use your local fonts',
    'storage-access': 'access site storage',
    'top-level-storage-access': 'access site storage',
  };
  const partitionKey = partition || 'default';
  // Normalise an origin for permission bookkeeping. Returns null for opaque
  // origins (data:, sandboxed frames, about:blank, ...) so unrelated opaque
  // contexts never share a cached decision.
  const normalizePermissionOrigin = (rawUrl) => {
    try {
      if (!rawUrl) return null;
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'file:') return 'file://';
      if (!parsed.origin || parsed.origin === 'null') return null;
      return parsed.origin;
    } catch {
      return null;
    }
  };
  const permissionOriginInfo = (wc, details) => {
    const directRaw = (details && (details.requestingUrl || details.securityOrigin)) || '';
    const direct = normalizePermissionOrigin(directRaw);
    if (direct) return { key: direct, label: direct };
    // Opaque requester (e.g. a sandboxed iframe or data: URL): describe it by
    // its top-level page when possible, but never cache a decision for it.
    const topRaw = (wc && wc.getURL()) || '';
    const top = normalizePermissionOrigin(topRaw);
    const host = (() => {
      try { return new URL(topRaw).protocol === 'data:' ? '' : new URL(topRaw).host; } catch { return ''; }
    })();
    if (top) return { key: null, label: host ? `${host} (embedded content)` : top };
    return { key: null, label: 'this site' };
  };
  const decidePermission = (wc, permission, details, callback) => {
    if (silentPermissions.has(permission)) {
      callback(true);
      return;
    }
    const originInfo = permissionOriginInfo(wc, details);
    const key = originInfo.key ? `${partitionKey}|${originInfo.key}|${permission}` : null;
    // An explicit remembered decision (prompt answer or site-settings
    // toggle) wins over the quiet default-deny for notifications.
    const remembered = key ? permissionDecisions.get(key) : null;
    if (remembered) {
      // A carried-over deny from the broken chip era must not lock the user
      // out of pointer lock forever — Chrome allows it with a fresh gesture
      // every time, and decidePermission's silent grant already handles the
      // allow path. Re-prompting here would just recreate the dead chip.
      if (permission === 'pointerLock' && remembered !== 'allow') {
        callback(true);
        return;
      }
      callback(remembered === 'allow');
      return;
    }
    if (defaultBlockedPermissions.has(permission)) {
      callback(false);
      return;
    }
    const controller = findControllerForWebContents(wc);
    if (!controller || !controller.win || controller.win.isDestroyed()) {
      callback(false);
      return;
    }
    if (key && pendingPermissionRequestsByKey.has(key)) {
      // A chip for this origin + permission is already showing; share it.
      const existing = pendingPermissionRequests.get(pendingPermissionRequestsByKey.get(key));
      if (existing) {
        existing.callbacks.push(callback);
        return;
      }
    }
    let displayOrigin = originInfo.label;
    if (originInfo.key === 'file://') displayOrigin = 'This file';
    else if (originInfo.key && /^https?:/i.test(originInfo.key)) {
      try { displayOrigin = new URL(originInfo.key).host; } catch { /* keep label */ }
    }
    const req = {
      id: `permission-${++nextPermissionRequestId}`,
      key,
      callbacks: [callback],
      controller,
      wcId: wc && wc.id,
      permission,
      action: permissionActions[permission] || `use ${permission}`,
      displayOrigin,
    };
    pendingPermissionRequests.set(req.id, req);
    if (key) pendingPermissionRequestsByKey.set(key, req.id);
    controller.showPermissionRequest(req);
  };
  ses.setPermissionRequestHandler((wc, permission, callback, details) => decidePermission(wc, permission, details, callback));
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    if (silentPermissions.has(permission) || permission === 'pointerLock') return true;
    const origin = normalizePermissionOrigin(requestingOrigin || (wc && wc.getURL()) || '');
    if (!origin) return false;
    const remembered = permissionDecisions.get(`${partitionKey}|${origin}|${permission}`);
    if (remembered) return remembered === 'allow';
    if (defaultBlockedPermissions.has(permission)) return false;
    return false;
  });

  // getDisplayMedia (Discord, Meet, Teams screen share) needs a handler that
  // shows a picker so the user chooses what to share. Without one Electron
  // rejects the request outright, which is why screen share silently fails on
  // web Discord. The site's own permission was already decided by the handlers
  // above; this only supplies the source the user allowed. The picker requires
  // an explicit user choice — it never silently selects a screen.
  ses.setDisplayMediaRequestHandler((request, callback) => {
    showDisplayMediaPicker(request, callback);
  }, { useSystemPicker: false });

  ses.on('will-download', (event, item, webContents) => {
    handleWillDownload(ses, event, item, webContents);
  });
  return ses;
}

function uniqueDownloadPath(filename) {
  const baseDir = store.settings.downloadDirectory || app.getPath('downloads');
  const safeName = path.basename(filename || 'download').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'download';
  const ext = path.extname(safeName);
  const stem = safeName.slice(0, safeName.length - ext.length);
  let candidate = path.join(baseDir, safeName);
  let counter = 1;
  while (fs.existsSync(candidate) || reservedDownloadPaths.has(candidate)) {
    candidate = path.join(baseDir, `${stem} (${counter})${ext}`);
    counter += 1;
  }
  reservedDownloadPaths.add(candidate);
  return candidate;
}

function handleWillDownload(ses, event, item, webContents) {
  const pendingRequest = takePendingExtensionDownload(webContents, item);
  if (pendingRequest && pendingRequest.timedOut) {
    try { item.cancel(); } catch { /* already finished */ }
    return;
  }
  const extensionOptions = pendingRequest ? pendingRequest.options : null;
  const entry = tabRegistry.get(webContents && webContents.id);
  const controller = entry ? entry.controller : null;
  const originalFilename = extensionOptions && extensionOptions.filename
    ? String(extensionOptions.filename)
    : item.getFilename();
  let finalPath;
  try {
    finalPath = extensionOptions
      ? reserveExtensionDownloadPath(extensionOptions, item.getFilename())
      : uniqueDownloadPath(originalFilename);
  } catch (error) {
    if (pendingRequest) pendingRequest.fail(error);
    try { item.cancel(); } catch { /* already finished */ }
    return;
  }
  // Safe Browsing download protection: executable file types are downloaded to
  // a quarantine folder first and only moved into Downloads if the user keeps
  // them in the in-browser warning prompt.
  const danger = Boolean(controller) && store.settings.safeBrowsing !== false && safetyTools.isDangerousFilename(originalFilename);
  let savePath = finalPath;
  if (danger) {
    const quarantineDir = path.join(app.getPath('userData'), 'quarantine');
    try { fs.mkdirSync(quarantineDir, { recursive: true }); } catch { /* ignore */ }
    const safeExt = path.extname(originalFilename).replace(/[^a-z0-9.]/gi, '') || '.bin';
    savePath = path.join(quarantineDir, `${Date.now()}-${Math.random().toString(16).slice(2, 10)}${safeExt}`);
  }
  const forcePrompt = Boolean(controller && controller.forceSaveDialogUrls && controller.forceSaveDialogUrls.delete(item.getURL()));
  const extensionPrompt = Boolean(extensionOptions && (extensionOptions.saveAs || extensionOptions.conflictAction === 'prompt'));
  const promptSave = !danger && (extensionPrompt || store.settings.askWhereToSave === true || forcePrompt);
  let chosenPath = savePath;
  if (promptSave) {
    try {
      item.setSaveDialogOptions({ title: 'Save file', defaultPath: finalPath });
    } catch {
      item.setSavePath(savePath);
    }
  } else {
    item.setSavePath(savePath);
  }
  const metadata = readExtensionDownloadMetadata(item);
  const originalUrl = metadata.url || item.getURL();
  const extension = pendingRequest && store && Array.isArray(store.data.extensions)
    ? store.data.extensions.find((entry) => entry && (entry.runtimeId === pendingRequest.runtimeId || entry.id === pendingRequest.runtimeId))
    : null;
  const base = {
    filename: path.basename(finalPath),
    url: originalUrl,
    finalUrl: metadata.finalUrl || originalUrl,
    mime: metadata.mime || '',
    canResume: Boolean(metadata.canResume),
    byExtensionId: extension && extension.id ? extension.id : (pendingRequest ? pendingRequest.runtimeId || '' : ''),
    byExtensionName: extension ? extension.name || '' : '',
    path: savePath,
    totalBytes: item.getTotalBytes(),
    danger,
  };
  const record = controller
    ? controller.registerDownload(base)
    : store.addDownload(base);
  if (!controller) emitExtensionDownloadCreated(record);
  const id = record.id;
  activeDownloadItems.set(id, item);
  const update = (patch = {}) => {
    const next = { ...readExtensionDownloadMetadata(item), ...patch };
    if (controller) controller.updateDownload(id, next);
    else {
      const before = store.data.downloads.find((entry) => entry.id === id);
      const snapshot = before ? { ...before } : null;
      store.updateDownload(id, next);
      if (snapshot) emitExtensionDownloadChanged(snapshot, next);
      broadcastState();
      broadcastInternalData();
    }
  };
  const syncChosenPath = () => {
    try {
      const current = item.getSavePath();
      if (current && current !== chosenPath) {
        chosenPath = current;
        update({ path: current });
      }
    } catch { /* dialog may still be open */ }
  };
  item.on('updated', (_event, state) => {
    syncChosenPath();
    update({
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes() || record.totalBytes,
      paused: item.isPaused(),
      state: state === 'interrupted' ? 'interrupted' : 'progressing',
    });
  });
  item.once('done', (_event, state) => {
    activeDownloadItems.delete(id);
    syncChosenPath();
    if (danger) {
      if (state === 'completed' && controller) {
        update({
          state: 'blocked',
          danger: true,
          receivedBytes: item.getReceivedBytes(),
          totalBytes: item.getTotalBytes() || record.totalBytes,
          endTime: Date.now(),
          paused: false,
        });
        const req = {
          id,
          wcId: webContents ? webContents.id : null,
          filename: path.basename(finalPath),
          controller,
          record,
          finalPath,
          quarantinePath: savePath,
        };
        pendingDangerousDownloads.set(id, req);
        controller.showDangerousDownloadPrompt(req);
        return;
      }
      // Cancelled or failed dangerous download: clean up the quarantine copy.
      try { fs.rmSync(savePath, { force: true }); } catch { /* ignore */ }
      reservedDownloadPaths.delete(finalPath);
      update({
        state,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes() || record.totalBytes,
        endTime: Date.now(),
        paused: false,
      });
      return;
    }
    // The file now exists on disk (or the download was cancelled), so the
    // in-memory reservation is no longer needed; existsSync handles collisions.
    reservedDownloadPaths.delete(savePath);
    reservedDownloadPaths.delete(chosenPath);
    update({
      path: chosenPath,
      state: state === 'completed' ? 'completed' : state,
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes() || record.totalBytes,
      endTime: Date.now(),
      paused: false,
    });
  });
  if (pendingRequest) pendingRequest.resolve(record);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return String(url || '');
  }
}

// ---------------------------------------------------------------------------
// Favicon cache (real site icons, cached locally; offline letter fallback)
// ---------------------------------------------------------------------------

const MAX_FAVICON_BYTES = 24 * 1024;
const faviconInFlight = new Map(); // host -> Promise
const faviconAttempted = new Set(); // hosts whose /favicon.ico was already tried

// Cached favicon (data URL) for a URL's host, for suggestion rows. Only
// already-fetched icons are returned — omnibox rows never trigger fetches.
function cachedFaviconFor(url) {
  const host = faviconHostFor(url);
  if (!host) return '';
  const hit = store.data.favicons && store.data.favicons[host];
  const data = hit && typeof hit.data === 'string' ? hit.data : '';
  return (/^(data:image\/|https:\/\/)/i.test(data) && data.length <= 65536) ? data : '';
}

function faviconHostFor(url) {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return '';
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    return /^[a-z0-9.-]+$/.test(host) ? host : '';
  } catch {
    return '';
  }
}

// Chrome remembers zoom per site (scheme + host + port).
function zoomKeyFor(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
    if (parsed.protocol === 'file:') return 'file://';
  } catch { /* ignore */ }
  return null;
}

function storeFaviconData(host, dataUrl) {
  if (!host || typeof dataUrl !== 'string') return false;
  if (!/^data:image\//i.test(dataUrl) || dataUrl.length > 32000) return false;
  const existing = store.data.favicons && store.data.favicons[host];
  if (existing && existing.data === dataUrl) return false;
  if (!store.setFavicon(host, dataUrl)) return false;
  broadcastInternalData();
  broadcastState();
  return true;
}

async function fetchFaviconAsDataUrl(url) {
  const tFetch = HITCH_DEBUG ? performance.now() : 0;
  try {
    const response = await net.fetch(url, {
      signal: AbortSignal.timeout(4000),
      headers: { 'User-Agent': userAgentForSession() },
    });
    if (HITCH_DEBUG) hitchLog('faviconFetchHeaders', { url: String(url).slice(0, 70), ms: Math.round(performance.now() - tFetch), ok: response.ok });
    if (!response.ok) return null;
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^image\/(png|jpeg|jpg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/.test(type)) return null;
    const buffer = await readBoundedResponseBuffer(response, MAX_FAVICON_BYTES);
    if (!buffer) return null;
    return `data:${type};base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

// Called from page-favicon-updated: cache the icon the page itself advertises.
function cacheFaviconFromPage(pageUrl, faviconUrl) {
  const host = faviconHostFor(pageUrl);
  if (!host || !faviconUrl) return;
  // The site already has a cached real icon: skip re-downloading it on every
  // visit (keeps page loads lighter and avoids needless profile writes).
  if (store.data.favicons && store.data.favicons[host]) return;
  if (HITCH_DEBUG) hitchLog('cacheFaviconFromPage', { host, favicon: String(faviconUrl).slice(0, 70) });
  if (/^data:image\//i.test(faviconUrl)) {
    storeFaviconData(host, faviconUrl);
    return;
  }
  if (!/^https?:/i.test(faviconUrl)) return;
  if (faviconInFlight.has(host)) return;
  const task = fetchFaviconAsDataUrl(faviconUrl)
    .then((data) => { if (data) storeFaviconData(host, data); })
    .catch(() => {})
    .finally(() => faviconInFlight.delete(host));
  faviconInFlight.set(host, task);
}

// Fetch <origin>/favicon.ico once for a site that has no cached icon yet (for
// bookmarks, shortcuts and history rows). Only the site's own origin is asked;
// unlike Chrome's old favicon service, no third party sees the hostname.
function ensureSiteFavicon(pageUrl) {
  const host = faviconHostFor(pageUrl);
  if (!host) return Promise.resolve(null);
  const cached = store.data.favicons[host];
  if (cached) return Promise.resolve(cached.data);
  if (faviconInFlight.has(host)) return faviconInFlight.get(host);
  if (faviconAttempted.has(host)) return Promise.resolve(null);
  if (faviconAttempted.size >= 1000) {
    const oldest = faviconAttempted.values().next().value;
    if (oldest) faviconAttempted.delete(oldest);
  }
  faviconAttempted.add(host);
  let origin;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return Promise.resolve(null);
  }
  if (!/^https?:/i.test(origin)) return Promise.resolve(null);
  const tFav = HITCH_DEBUG ? performance.now() : 0;
  const task = fetchFaviconAsDataUrl(`${origin}/favicon.ico`)
    .then((data) => {
      const t0 = HITCH_DEBUG ? performance.now() : 0;
      const stored = data && storeFaviconData(host, data);
      if (HITCH_DEBUG) {
        const ms = performance.now() - t0;
        if (ms >= 5 || performance.now() - tFav >= 200) hitchLog('faviconFetchDone', { host, ms: Math.round(ms), total: Math.round(performance.now() - tFav), stored, bytes: data ? data.length : 0 });
      }
      if (stored) return data;
      return data || null;
    })
    .catch(() => null)
    .finally(() => faviconInFlight.delete(host));
  faviconInFlight.set(host, task);
  return task;
}

function aiKeyFilePath() {
  return path.join(app.getPath('userData'), 'ai-key.enc');
}

function aiEncryptionAvailable() {
  try { return Boolean(safeStorage.isEncryptionAvailable()); } catch { return false; }
}

function loadAiSettings() {
  aiConfig = aiTools.sanitizeConfig(store.data.ai || {});
  aiApiKey = '';
  aiKeyEncrypted = false;
  try {
    const raw = JSON.parse(fs.readFileSync(aiKeyFilePath(), 'utf8'));
    if (raw && raw.encrypted && typeof raw.data === 'string' && aiEncryptionAvailable()) {
      const key = safeStorage.decryptString(Buffer.from(raw.data, 'base64')).trim();
      if (key) {
        aiApiKey = key;
        aiKeyEncrypted = true;
      }
    }
  } catch { /* no saved key */ }
}

function saveAiKeyToDisk() {
  if (!aiApiKey) {
    try { fs.rmSync(aiKeyFilePath(), { force: true }); } catch { /* ignore */ }
    aiKeyEncrypted = false;
    return;
  }
  if (!aiEncryptionAvailable()) {
    // Never write the key in plaintext; keep it for this session only.
    aiKeyEncrypted = false;
    return;
  }
  const encrypted = safeStorage.encryptString(aiApiKey);
  const tmp = `${aiKeyFilePath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, encrypted: true, data: Buffer.from(encrypted).toString('base64') }), 'utf8');
  fs.renameSync(tmp, aiKeyFilePath());
  aiKeyEncrypted = true;
}

function aiPublicConfig() {
  return {
    ...aiConfig,
    hasKey: Boolean(aiApiKey),
    encrypted: aiKeyEncrypted,
    encryptionAvailable: aiEncryptionAvailable(),
  };
}

// ---------------------------------------------------------------------------
// Google account session (sign-in state from the browser's own Google cookies)
// ---------------------------------------------------------------------------

const GOOGLE_LIST_ACCOUNTS_URL = 'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard';

async function refreshGoogleAccount() {
  if (!store) return null;
  if (accountRefreshInFlight) return accountRefreshInFlight;
  accountRefreshInFlight = (async () => {
    const tAcc = HITCH_DEBUG ? performance.now() : 0;
    const ses = session.fromPartition(PERSIST_PARTITION);
    try {
      const response = await ses.fetch(GOOGLE_LIST_ACCOUNTS_URL, {
        credentials: 'include',
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'en-US,en;q=0.9',
          'User-Agent': userAgentForSession(),
          'Origin': 'https://accounts.google.com',
          'Referer': 'https://accounts.google.com/',
        },
      });
      if (HITCH_DEBUG) hitchLog('accountFetchHeaders', { ms: Math.round(performance.now() - tAcc), ok: response.ok });
      if (!response.ok) return store.data.account || null;
      const body = await googleAccountTools.readListAccountsResponse(response);
      if (HITCH_DEBUG) hitchLog('accountFetchDone', { ms: Math.round(performance.now() - tAcc), bytes: body.bytes });
      const previous = store.data.account || null;
      // An oversized, non-streaming or otherwise unreadable response is a
      // transient fetch failure. Keep the saved account instead of treating it
      // as a confirmed signed-out response.
      if (!body.read) return previous;
      const detected = body.accounts[0] || null;

      if (detected) {
        const same = previous
          && previous.email === detected.email
          && previous.name === detected.name
          && previous.picture === detected.picture
          && previous.gaiaId === detected.gaiaId;
        if (!same) {
          const saved = store.setAccount({
            ...detected,
            signedInAt: previous && previous.email === detected.email ? previous.signedInAt : Date.now(),
            lastCheckedAt: Date.now(),
          });
          broadcastState();
          broadcastInternalData();
          return saved;
        }
      } else if (previous) {
        // ListAccounts can transiently return no account during network or
        // consent hiccups. Only clear the profile account when the Google
        // sign-in cookies are actually gone, so users are not signed out by a
        // temporary request failure.
        let hasGoogleLoginCookies = false;
        try {
          const cookies = await ses.cookies.get({});
          hasGoogleLoginCookies = cookies.some((cookie) => {
            const domain = String(cookie.domain || '').toLowerCase();
            const isGoogle = /(^|\.)google\.com$/.test(domain);
            const isLoginCookie = ['SID', 'HSID', 'SSID', 'LSID', 'APISID', 'SAPISID', '__Host-1PLSID', '__Host-3PLSID'].includes(cookie.name);
            return isGoogle && isLoginCookie && Boolean(cookie.value);
          });
        } catch {
          hasGoogleLoginCookies = true;
        }
        if (!hasGoogleLoginCookies) {
          store.setAccount(null);
          broadcastState();
          broadcastInternalData();
          return null;
        }
      }
      return previous;
    } catch {
      return store.data.account || null;
    }
  })().finally(() => { accountRefreshInFlight = null; });
  return accountRefreshInFlight;
}

function scheduleGoogleAccountRefresh(delay = 800) {
  if (!store) return;
  if (accountRefreshTimer) clearTimeout(accountRefreshTimer);
  accountRefreshTimer = setTimeout(() => {
    accountRefreshTimer = null;
    refreshGoogleAccount().catch(() => {});
  }, Math.max(0, delay));
  if (accountRefreshTimer.unref) accountRefreshTimer.unref();
}

async function signOutGoogleAccount() {
  if (!store) return;
  if (accountRefreshTimer) {
    clearTimeout(accountRefreshTimer);
    accountRefreshTimer = null;
  }
  const sessions = new Set([session.fromPartition(PERSIST_PARTITION)]);
  for (const controller of controllers) {
    for (const tab of controller.tabs.values()) {
      try {
        if (tab.wc && !tab.wc.isDestroyed()) sessions.add(tab.wc.session);
      } catch { /* tab is gone */ }
    }
  }
  for (const ses of sessions) {
    try {
      const cookies = await ses.cookies.get({});
      for (const cookie of cookies) {
        const domain = String(cookie.domain || '').toLowerCase();
        if (!/(^|\.)google\.com$/.test(domain)
          && !/(^|\.)googleusercontent\.com$/.test(domain)
          && !/(^|\.)gstatic\.com$/.test(domain)
          && !/(^|\.)youtube\.com$/.test(domain)) continue;
        const host = domain.replace(/^\./, '');
        const protocol = cookie.secure ? 'https' : 'http';
        const cookiePath = cookie.path || '/';
        try {
          await ses.cookies.remove(`${protocol}://${host}${cookiePath}`, cookie.name);
        } catch { /* cookie already gone */ }
      }
    } catch { /* session unavailable */ }
  }
  store.setAccount(null);
  broadcastState();
  broadcastInternalData();
}

// ---------------------------------------------------------------------------
// Chrome profile sync (direct mirror with the installed Google Chrome profile)
// ---------------------------------------------------------------------------

function syncPublicState() {
  const state = chromeSyncState || {};
  const chromeProfileDir = path.join(getChromeImportTools().defaultChromeUserDataDir(), 'Default');
  return {
    enabled: store ? store.settings.chromeSyncEnabled !== false : true,
    signedIn: Boolean(store && store.data.account),
    chromeLive: process.env.RATTLE_DISABLE_CHROME_WATCH !== '1',
    chromeProfilePath: chromeProfileDir,
    chromePendingWrite: Boolean(state.pendingChromeWrite),
    chromePendingChanges: Number(state.pendingChromeChanges) || 0,
    chromeLastSyncAt: Number(state.lastRunAt) || 0,
    lastSyncedAt: Number(state.lastRunAt) || 0,
    lastResult: state.lastResult || '',
    bookmarksTotal: store && Array.isArray(store.data.bookmarks) ? store.data.bookmarks.length : 0,
    extensionsTotal: store && Array.isArray(store.data.extensions) ? store.data.extensions.length : 0,
    syncing: Boolean(chromeSyncInFlight),
    error: state.error || '',
  };
}

function prepareExtensionForLoad(dir) {
  try {
    const managedRoot = path.resolve(app.getPath('userData'), 'extensions') + path.sep;
    if (path.resolve(dir).startsWith(managedRoot)) getExtensionCompat().prepareExtension(dir);
  } catch (error) {
    console.warn('[extensions] compatibility shim failed:', error && error.message ? error.message : error);
  }
}

// UI-facing extension metadata shared by the browser shell (toolbar actions and
// the extensions dropdown) and chrome://extensions. Shell state normally omits
// internal page data, so extensions must be included explicitly.
let extensionShellCacheSignature = '';
let extensionShellCacheList = [];
const extensionEntryCache = new Map();
let currentExtensionShellSignature = '';

function extensionShellSignature(extensions) {
  let signature = '';
  for (const ext of extensions) {
    if (!ext) continue;
    signature += `${ext.id || ''}|${ext.path || ''}|${ext.enabled ? 1 : 0}|${ext.runtimeId || ''}|${ext.updatedAt || 0}|${ext.name || ''};`;
  }
  return signature;
}

function extensionEntryKey(ext) {
  return `${ext.id || ''}|${ext.path || ''}|${ext.enabled ? 1 : 0}|${ext.runtimeId || ''}|${ext.updatedAt || 0}|${ext.name || ''}`;
}

function makeExtensionShellEntry(ext, manifest, actionIcon) {
  const optionsPage = manifest && (manifest.options_ui && manifest.options_ui.page ? manifest.options_ui.page : manifest.options_page);
  const rawActionTitle = manifest && manifest.action && manifest.action.default_title ? manifest.action.default_title : '';
  // Manifests often use __MSG_*__ placeholders; show the extension's real
  // name instead of the raw placeholder in toolbar tooltips.
  const actionTitle = rawActionTitle && !/^__MSG_/i.test(rawActionTitle) ? rawActionTitle : (ext.name || '');
  const actionPopup = manifest && manifest.action && manifest.action.default_popup ? manifest.action.default_popup : '';
  return {
    ...ext,
    optionsPage: optionsPage || '',
    actionTitle,
    actionPopup,
    actionIcon,
    hasAction: Boolean(manifest && manifest.action),
  };
}

function extensionShellList() {
  const extensions = store && store.data && Array.isArray(store.data.extensions) ? store.data.extensions : [];
  const signature = extensionShellSignature(extensions);
  currentExtensionShellSignature = signature;
  if (signature === extensionShellCacheSignature) return extensionShellCacheList;
  // Bound the per-entry cache: extensionIconDataUrl embeds data URLs, and
  // every install/update/uninstall otherwise kept its entry (icon bytes
  // included) alive for the whole session.
  if (extensionEntryCache.size > 256) {
    const keep = new Set(extensions.filter(Boolean).map((ext) => extensionEntryKey(ext)));
    for (const key of extensionEntryCache.keys()) {
      if (!keep.has(key)) extensionEntryCache.delete(key);
    }
  }
  const list = extensions.map((ext) => {
    if (!ext) return ext;
    const entryKey = extensionEntryKey(ext);
    const cached = extensionEntryCache.get(entryKey);
    if (cached) return cached;
    // Shell metadata only needs the manifest. Avoid loading the large
    // compatibility module until an extension is actually restored.
    const manifest = readManifestForShell(ext.path);
    const entry = makeExtensionShellEntry(ext, manifest, extensionIconDataUrl(ext, manifest));
    extensionEntryCache.set(entryKey, entry);
    return entry;
  });
  extensionShellCacheSignature = signature;
  extensionShellCacheList = list;
  return list;
}

const syncExtensionRuntime = {
  loadExtension: async (dir, id, runtimeId) => {
    setExtensionRestored({ id, runtimeId }, true);
    const ses = session.fromPartition(PERSIST_PARTITION);
    for (const candidate of [runtimeId, id]) {
      if (!candidate) continue;
      try { ses.removeExtension(candidate); } catch { /* not loaded */ }
      dnrUnregisterExtension(candidate);
    }
    prepareExtensionForLoad(dir);
    let loaded;
    try {
      loaded = await ses.loadExtension(dir, { allowFileAccess: true });
    } catch (error) {
      setExtensionRestored({ id, runtimeId }, false);
      throw error;
    }
    setExtensionRestored({ id, runtimeId: loaded && loaded.id ? loaded.id : runtimeId }, true);
    dnrRegisterExtension(dir, loaded, { id, runtimeId: loaded && loaded.id ? loaded.id : runtimeId });
    return loaded;
  },
  removeExtension: async (id, runtimeId) => {
    setExtensionRestored({ id, runtimeId }, false);
    const ses = session.fromPartition(PERSIST_PARTITION);
    for (const candidate of [runtimeId, id]) {
      if (!candidate) continue;
      try { ses.removeExtension(candidate); } catch { /* not loaded */ }
      dnrUnregisterExtension(candidate);
    }
  },
};

let chromeWindowCheckCache = { at: 0, promise: null };
function isChromeWindowOpen() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const now = Date.now();
  if (chromeWindowCheckCache.promise && now - chromeWindowCheckCache.at < 4000) {
    return chromeWindowCheckCache.promise;
  }
  const check = new Promise((resolve) => {
    // Cheapest check first: if Chrome is not running at all, no PowerShell
    // process is needed. Only when chrome.exe exists do we ask for a main
    // window handle (background Chrome processes do not block bookmark writes).
    execFile(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 1500, windowsHide: true },
      (_taskError, taskOut) => {
        if (!/chrome\.exe/i.test(String(taskOut || ''))) {
          resolve(false);
          return;
        }
        try {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', "if (Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }) { '1' } else { '0' }"],
            { encoding: 'utf8', timeout: 3000, windowsHide: true },
            (error, stdout) => resolve(!error && String(stdout || '').trim() === '1'),
          );
        } catch {
          resolve(false);
        }
      },
    );
  });
  chromeWindowCheckCache = { at: now, promise: check };
  return check;
}

let chromeSyncInFlight = null;
let chromeSyncState = { lastRunAt: 0, pendingChromeWrite: false, pendingChromeChanges: 0, lastResult: '', warnings: [], error: '' };
let chromeWatcherTimer = null;
let chromeWatcherBusy = false;
let chromeWatcherLastSyncAt = 0;
let chromeWatcherLastFullSyncAt = 0;
const CHROME_WATCH_MIN_INTERVAL_MS = 8000;
const CHROME_WATCH_PERIODIC_SYNC_MS = 5 * 60 * 1000;

async function syncChromeProfileNow(options = {}) {
  if (!store) return null;
  const showProgress = Boolean(options && options.showProgress);
  if (store.settings.chromeSyncEnabled === false) {
    return {
      disabled: true,
      changed: false,
      bookmarksChanged: 0,
      extensionsChanged: false,
      chromeBookmarksWritten: false,
      pendingChromeWrite: false,
      warnings: [],
    };
  }
  if (chromeSyncInFlight) {
    if (!showProgress) return chromeSyncInFlight;
    // Manual "Sync now" must read Chrome fresh: wait for any in-flight
    // background poll to finish instead of returning its older result.
    try { await chromeSyncInFlight; } catch { /* ignore */ }
    if (chromeSyncInFlight) return chromeSyncInFlight;
  }
  const run = (async () => {
    let needsFinalBroadcast = showProgress;
    try {
      const result = await getChromeSyncTools().syncChromeProfile({
        store,
        userDataDir: app.getPath('userData'),
        loadExtension: syncExtensionRuntime.loadExtension,
        removeExtension: syncExtensionRuntime.removeExtension,
        isChromeRunning: isChromeWindowOpen,
        writeToChrome: store.settings.chromeSyncWriteEnabled === true,
      });
      const pendingChanged = Boolean(result.pendingChromeWrite) !== Boolean(chromeSyncState.pendingChromeWrite);
      const bookmarksTotal = Array.isArray(store.data.bookmarks) ? store.data.bookmarks.length : 0;
      const extensionsTotal = Array.isArray(store.data.extensions) ? store.data.extensions.length : 0;
      const counts = `${bookmarksTotal} bookmark${bookmarksTotal === 1 ? '' : 's'}, ${extensionsTotal} extension${extensionsTotal === 1 ? '' : 's'}`;
      let lastResult = `Up to date with your Chrome profile (${counts})`;
      if (result.changed) {
        const parts = [];
        if (result.bookmarksChanged) parts.push(`${result.bookmarksChanged} bookmark change${result.bookmarksChanged === 1 ? '' : 's'}`);
        if (result.extensionsChanged) parts.push('extension changes');
        lastResult = `Mirrored ${parts.join(' and ') || 'changes'} from Chrome (${counts})`;
      } else if (result.chromeBookmarksWritten) {
        lastResult = `Wrote bookmark changes to Google Chrome (${counts})`;
      }
      if (result.pendingChromeWrite) {
        const pendingCount = Number(result.pendingChromeChanges) || 0;
        lastResult = `${pendingCount ? `${pendingCount} ` : ''}bookmark change${pendingCount === 1 ? '' : 's'} waiting for Chrome to close (${counts})`;
      }
      chromeSyncState = {
        lastRunAt: Date.now(),
        pendingChromeWrite: Boolean(result.pendingChromeWrite),
        pendingChromeChanges: Number(result.pendingChromeChanges) || 0,
        lastResult,
        warnings: result.warnings || [],
        error: '',
      };
      if (result.changed) {
        needsFinalBroadcast = true;
        broadcastState();
        console.log(`[chrome-profile-sync] bookmarks updated ${result.bookmarksChanged}, extensions updated ${result.extensionsChanged ? 'yes' : 'no'}`);
      }
      if (result.faviconsChanged) {
        needsFinalBroadcast = true;
        broadcastState();
      }
      if (result.chromeBookmarksWritten) {
        console.log('[chrome-profile-sync] wrote Rattle bookmark changes back to Google Chrome');
      }
      if (result.pendingChromeWrite && pendingChanged) {
        console.log('[chrome-profile-sync] Rattle bookmark changes pending until the Chrome window closes');
        needsFinalBroadcast = true;
      }
      if (result.warnings && result.warnings.length) {
        console.warn(`[chrome-profile-sync] ${result.warnings.join('; ')}`);
      }
      return result;
    } catch (error) {
      chromeSyncState = {
        ...chromeSyncState,
        lastRunAt: Date.now(),
        error: error && error.message ? error.message : 'Chrome profile sync failed.',
      };
      console.warn('[chrome-profile-sync] failed:', error && error.message ? error.message : error);
      needsFinalBroadcast = true;
      return null;
    } finally {
      // Clear the in-flight flag before broadcasting so the Settings page
      // always leaves the "Checking…" state and re-enables Sync now.
      chromeSyncInFlight = null;
      if (needsFinalBroadcast) broadcastInternalData();
    }
  })();
  chromeSyncInFlight = run;
  if (showProgress) broadcastInternalData();
  return run;
}

let chromeWatchSignature = '';
let chromePendingPolledAt = 0;

function chromeProfileWatchSignature() {
  try {
    // Poll the active/default Chrome profile directly instead of reading the
    // whole User Data directory every 2 s. Fall back to profile discovery only
    // when there is no Default profile.
    const root = getChromeImportTools().defaultChromeUserDataDir();
    let profileDir = path.join(root, 'Default');
    let exists = false;
    try { exists = fs.statSync(profileDir).isDirectory(); } catch { exists = false; }
    if (!exists) {
      const profiles = getChromeImportTools().listChromeProfiles(root);
      if (!profiles.length) return '';
      profileDir = profiles[0].dir;
    }
    // Favicons and Preferences are intentionally not watched live: Chrome
    // rewrites them constantly while browsing, and syncing on every change
    // blocked the main process for hundreds of milliseconds. Bookmarks and
    // extension state trigger immediate syncs; Preference-only/favicon changes
    // are picked up by the watcher's slow periodic reconciliation or Sync now.
    const files = ['AccountBookmarks', 'Bookmarks', 'Secure Preferences'];
    const parts = files.map((name) => {
      try {
        const stat = fs.statSync(path.join(profileDir, name));
        return `${name}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${name}:-`;
      }
    });
    return `${profileDir}|${parts.join('|')}`;
  } catch {
    return '';
  }
}

function startChromeWatcher() {
  if (chromeWatcherTimer || process.env.RATTLE_DISABLE_CHROME_WATCH === '1') return;
  chromeWatchSignature = chromeProfileWatchSignature();
  chromePendingPolledAt = Date.now();
  chromeWatcherLastSyncAt = chromePendingPolledAt;
  chromeWatcherLastFullSyncAt = chromePendingPolledAt;
  chromeWatcherTimer = setInterval(async () => {
    if (chromeWatcherBusy || !store || chromeSyncInFlight) return;
    if (store.settings.chromeSyncEnabled === false) return;
    const signature = chromeProfileWatchSignature();
    const now = Date.now();
    const pending = Boolean(chromeSyncState.pendingChromeWrite);
    if (signature === chromeWatchSignature) {
      // Nothing relevant in Chrome's profile changed. Re-check a pending
      // Rattle -> Chrome write at a low rate, and do a slow full reconciliation
      // every few minutes to pick up Preference-only changes/favicon updates.
      let periodicDue = now - chromeWatcherLastFullSyncAt >= CHROME_WATCH_PERIODIC_SYNC_MS;
      // Defer the slow periodic full reconciliation while the user is
      // actively browsing in Rattle (a focused window): it reads/parses
      // Chrome profile files on the main process and caused periodic
      // hitches mid-session. It runs as soon as no window is focused, or
      // unconditionally after 15 minutes.
      if (periodicDue && now - chromeWatcherLastFullSyncAt < 15 * 60 * 1000) {
        const anyFocused = [...controllers].some((c) => c && c.win && !c.win.isDestroyed() && c.win.isFocused());
        if (anyFocused) periodicDue = false;
      }
      const pendingDue = pending && now - chromePendingPolledAt >= 5000;
      if (!periodicDue && !pendingDue) return;
      if (periodicDue) chromeWatcherLastFullSyncAt = now;
      if (pendingDue) chromePendingPolledAt = now;
    } else {
      // Chrome rewrites profile files (especially Preferences/Favicons) often
      // while it is open; throttle background syncs so several writes collapse
      // into one pass instead of blocking the main process every few seconds.
      if (now - chromeWatcherLastSyncAt < CHROME_WATCH_MIN_INTERVAL_MS) return;
      chromeWatchSignature = signature;
      chromePendingPolledAt = now;
      chromeWatcherLastFullSyncAt = now;
    }
    chromeWatcherBusy = true;
    chromeWatcherLastSyncAt = Date.now();
    try {
      await syncChromeProfileNow();
    } catch { /* ignore */ } finally {
      chromeWatcherBusy = false;
    }
  }, 3000);
  if (chromeWatcherTimer.unref) chromeWatcherTimer.unref();
}

let heavyExtensionController = null;
let heavyExtensionsRequestedEarly = false;
const heavyExtensionIds = new Set();
// A broken/slow extension must never leave a navigation spinner hanging.
const EXTENSION_LOAD_TIMEOUT_MS = 4000;
const HEAVY_EXTENSION_WAIT_TIMEOUT_MS = 4500;
// Chromium net errors that are normally caused by a Wi-Fi/Ethernet dropout,
// packet loss or a network switch rather than a broken site.
const TRANSIENT_NET_ERROR_CODES = new Set([-7, -21, -100, -101, -102, -105, -106, -109, -118, -324]);
const TRANSIENT_RETRY_DELAYS_MS = [700, 1500, 3000];
// Screen-share-safe blur throttling: while the window is unfocused the active
// tab keeps painting (so Discord/OBS window captures stay live/non-black), but
// requestAnimationFrame is capped to ~60 fps first (occlusion-disabled Chromium
// otherwise spins it uncapped) and lowered to ~6.7 fps if the GPU process still
// burns over one full CPU core while hidden.
const BLUR_RAF_CAP_MS = 16;
const HEAVY_BLUR_RAF_CAP_MS = 150;
const BLUR_GPU_GUARD_CORES = 1.0;
const DEVTOOLS_DOCK_RATIO = 0.2;

function heavyExtensionsReady() {
  return Boolean(heavyExtensionController && heavyExtensionController.ready);
}

let heavyIdleTimer = null;
function cancelHeavyExtensionsIdleLoad() {
  if (heavyIdleTimer) {
    clearTimeout(heavyIdleTimer);
    heavyIdleTimer = null;
  }
}

// Loading a multi-megabyte blocker extension (AdGuard / Ad Block Ghost) makes
// Electron's native loadExtension + Chromium content-script registration block
// the main process for ~150-200 ms (and briefly boots both worker runtimes)
// and adds their content scripts to the page. Their network filtering rules
// are already active from the pre-registered DNR snapshot, so only boot the
// extension runtime when the browser is not focused/minimized (blur/minimize)
// or when the user explicitly opens the extension UI.
function scheduleHeavyExtensionsIdleLoad(delayMs = 1500) {
  const controller = heavyExtensionController;
  if (!controller || controller.ready) return;
  cancelHeavyExtensionsIdleLoad();
  heavyIdleTimer = setTimeout(() => {
    heavyIdleTimer = null;
    const current = heavyExtensionController;
    if (!current || current.ready) return;
    let loading = false;
    try {
      for (const ctl of controllers) {
        for (const tab of ctl.tabs.values()) {
          if (tab && tab.isLoading) { loading = true; break; }
        }
        if (loading) break;
      }
    } catch { /* ignore */ }
    if (loading || current.loading) { scheduleHeavyExtensionsIdleLoad(1500); return; }
    current.ensure('idle');
  }, Math.max(0, delayMs));
  if (heavyIdleTimer.unref) heavyIdleTimer.unref();
}

function ensureHeavyExtensionsLoaded(reason) {
  cancelHeavyExtensionsIdleLoad();
  if (heavyExtensionController) return heavyExtensionController.ensure(reason);
  heavyExtensionsRequestedEarly = true;
  return null;
}

function isHeavyExtensionTarget(targetUrl) {
  const target = String(targetUrl || '');
  // Every web page needs the blockers' cosmetic/scriptlet content scripts, so
  // load the deferred helper extensions before the first http(s) navigation
  // instead of waiting for the window to blur. Their network rules are already
  // active from the DNR snapshot; this only registers their content scripts.
  if (/^https?:\/\//i.test(target)) return true;
  return /^chrome-extension:\/\//i.test(target) && targetNeedsHeavyExtensions(target);
}

async function awaitHeavyExtensionsLoaded(reason, timeoutMs = HEAVY_EXTENSION_WAIT_TIMEOUT_MS) {
  let controller = heavyExtensionController;
  if (!controller) {
    // Extension restore begins shortly after the shell reports ready; wait
    // briefly so an early navigation/action still finds the controller.
    for (let i = 0; i < 24 && !controller; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      controller = heavyExtensionController;
    }
  }
  if (!controller) return false;
  let timer = null;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs));
      if (timer.unref) timer.unref();
    });
    const finished = Promise.resolve()
      .then(() => controller.ensure(reason))
      .then(() => true, (error) => {
        console.warn('[extensions] deferred extension load failed:', error && error.message ? error.message : error);
        return false;
      });
    const ready = await Promise.race([finished, timeout]);
    if (!ready) {
      console.warn('[extensions] deferred extensions did not finish in time; loading page anyway');
    }
    return Boolean(ready);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runAfterHeavyExtensions(reason, run) {
  // Always run the continuation, even if the extension promise rejects or
  // times out, so a page navigation can never be left stuck loading.
  return awaitHeavyExtensionsLoaded(reason).then(run, run);
}

function bumpTabNavToken(tab) {
  if (!tab) return 0;
  tab.navToken = (tab.navToken || 0) + 1;
  return tab.navToken;
}

function targetNeedsHeavyExtensions(targetUrl) {
  const target = String(targetUrl || '');
  if (/^https?:\/\//i.test(target)) return true;
  const extMatch = /^chrome-extension:\/\/([a-p]{32})\//i.exec(target);
  if (extMatch) {
    const id = extMatch[1];
    if (heavyExtensionIds.has(id)) return true;
    const ext = store && Array.isArray(store.data.extensions)
      ? store.data.extensions.find((item) => item && (item.runtimeId === id || item.id === id))
      : null;
    if (ext) {
      if (heavyExtensionIds.has(ext.runtimeId) || heavyExtensionIds.has(ext.id)) return true;
    }
  }
  return false;
}

function extensionStartupWeight(ext) {
  // AdGuard / Ghost-style content blockers compile tens of thousands of DNR
  // rules in their service worker on first boot. Electron executes every
  // extension service worker when loadExtension runs, so these extensions are
  // pre-registered with the native DNR engine and only loadExtension-ed on the
  // first web navigation or extension UI request, keeping cold launch light.
  try {
    const compat = JSON.parse(fs.readFileSync(path.join(ext.path, '.rattle-compat.json'), 'utf8'));
    if (compat && compat.deferSwStartup === true) return 100;
  } catch { /* no compat metadata yet */ }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(ext.path, 'manifest.json'), 'utf8'));
    let ruleBytes = 0;
    const resources = manifest && manifest.declarative_net_request && manifest.declarative_net_request.rule_resources;
    if (Array.isArray(resources)) {
      for (const resource of resources) {
        if (!resource || typeof resource.path !== 'string') continue;
        try { ruleBytes += fs.statSync(path.join(ext.path, resource.path)).size; } catch { /* missing */ }
      }
    }
    if (ruleBytes > 2 * 1024 * 1024) return 100;
    if (ruleBytes > 512 * 1024) return 10;
  } catch { /* fall through */ }
  const id = String(ext.runtimeId || ext.id || '');
  if (id === 'bgnkhhnnamicmpeenaelnjfhikgbkllg' || id === 'donodhjdnkockalocpljpfahelbfoacc') return 100;
  return 0;
}

function findChromeExtensionSource(id) {
  if (!id) return '';
  try {
    const root = path.join(getChromeImportTools().defaultChromeUserDataDir(), 'Default', 'Extensions', String(id));
    const versions = fs.readdirSync(root)
      .filter((name) => /^\d+(?:\.\d+)+/.test(name) && fs.existsSync(path.join(root, name, 'manifest.json')))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return versions.length ? path.join(root, versions[0]) : '';
  } catch {
    return '';
  }
}

// Verify the installed extension files before handing them to Electron. If a
// previous same-version Chrome update left a stale loader/script behind, repair
// the directory from Chrome's copy before loadExtension can fail to register
// the service worker.
function ensureExtensionFilesHealthy(ext) {
  try {
    const files = require('./extension-files');
    if (files.verifyExtensionFiles(ext.path)) return false;
    const source = findChromeExtensionSource(ext.id || ext.runtimeId);
    if (!source) return false;
    console.warn(`[extensions] repairing ${ext.name || ext.id} files from Chrome`);
    files.replaceDirFromSource(source, ext.path);
    const stamp = files.sourceDirStamp(source);
    if (stamp) ext.sourceStamp = stamp;
    return true;
  } catch (error) {
    console.warn('[extensions] file check failed:', error && error.message ? error.message : error);
    return false;
  }
}

async function restorePersistedExtensions() {
  if (!store) return;
  const ses = session.fromPartition(PERSIST_PARTITION);
  const enabled = (store.data.extensions || []).filter((ext) => ext && ext.enabled && ext.path && ext.id);
  for (const ext of enabled) setExtensionRestored(ext, true);
  const light = [];
  const heavy = [];
  for (const ext of enabled) {
    (extensionStartupWeight(ext) >= 100 ? heavy : light).push(ext);
  }
  if (HITCH_DEBUG) hitchLog('restoreStart', { total: enabled.length, heavy: heavy.map((e) => e.id), light: light.map((e) => e.id) });
  let changed = false;
  const loadOne = async (ext) => {
    let loadTimer = null;
    const tLoad = HITCH_DEBUG ? performance.now() : 0;
    let tStage = tLoad;
    try {
      if (!fs.existsSync(path.join(ext.path, 'manifest.json'))) throw new Error('manifest.json is missing');
      if (ensureExtensionFilesHealthy(ext)) changed = true;
      if (HITCH_DEBUG) hitchLog('loadOneStage', { id: ext.id, stage: 'healthy', ms: Math.round(performance.now() - tStage) });
      tStage = performance.now();
      prepareExtensionForLoad(ext.path);
      if (HITCH_DEBUG) hitchLog('loadOneStage', { id: ext.id, stage: 'prepare', ms: Math.round(performance.now() - tStage) });
      tStage = performance.now();
      // Chrome-profile sync may have loaded this extension while startup was
      // still restoring. Reuse the loaded instance instead of failing with a
      // duplicate load or starting its worker twice.
      let loaded = null;
      try {
        const current = ses.extensions && typeof ses.extensions.getAllExtensions === 'function'
          ? ses.extensions.getAllExtensions()
          : [];
        loaded = current.find((item) => item && (
          (ext.runtimeId && item.id === ext.runtimeId)
          || item.id === ext.id
          || (item.path && path.resolve(item.path) === path.resolve(ext.path))
        )) || null;
      } catch { loaded = null; }
      if (!loaded) {
        const loadPromise = ses.loadExtension(ext.path, { allowFileAccess: true });
        const timeout = new Promise((_, reject) => {
          loadTimer = setTimeout(() => {
            const error = new Error(`timed out after ${EXTENSION_LOAD_TIMEOUT_MS} ms`);
            error.rattleTimeout = true;
            reject(error);
          }, EXTENSION_LOAD_TIMEOUT_MS);
          if (loadTimer.unref) loadTimer.unref();
        });
        try {
          loaded = await Promise.race([loadPromise, timeout]);
        } catch (error) {
          if (error && error.rattleTimeout) {
            console.warn(`[extensions] could not restore ${ext.name || ext.id}: ${error.message}`);
            // Keep the extension enabled; let a late completion register its
            // rules instead of permanently disabling it for a slow disk/start.
            loadPromise.then((lateLoaded) => {
              if (!lateLoaded) return;
              try { dnrRegisterExtension(ext.path, lateLoaded, ext); } catch { /* ignore */ }
            }).catch(() => {});
            return;
          }
          throw error;
        }
      }
      if (loaded && loaded.id && ext.runtimeId !== loaded.id) {
        ext.runtimeId = loaded.id;
        changed = true;
      }
      setExtensionRestored(ext, true);
      if (HITCH_DEBUG) hitchLog('loadOneStage', { id: ext.id, stage: 'loadExtension', ms: Math.round(performance.now() - tStage), total: Math.round(performance.now() - tLoad) });
      dnrRegisterExtension(ext.path, loaded, ext);
    } catch (error) {
      console.warn(`[extensions] could not restore ${ext.name || ext.id}:`, error.message);
      setExtensionRestored(ext, false);
      ext.enabled = false;
      changed = true;
    } finally {
      if (loadTimer) clearTimeout(loadTimer);
    }
  };
  let lightLoadPromise = Promise.resolve();
  if (heavy.length) {
    // Register the native DNR rule data for heavy blockers before loading the
    // extension itself. This keeps ad/tracker blocking ready while their large
    // service-worker bundles stay unloaded until the first web page needs them.
    for (const ext of heavy) {
      try {
        if (!fs.existsSync(path.join(ext.path, 'manifest.json'))) throw new Error('manifest.json is missing');
        if (ensureExtensionFilesHealthy(ext)) changed = true;
        prepareExtensionForLoad(ext.path);
        dnrRegisterExtension(ext.path, null, ext);
        heavyExtensionIds.add(ext.runtimeId || ext.id);
      } catch (error) {
        console.warn(`[extensions] could not register ${ext.name || ext.id}:`, error.message);
        setExtensionRestored(ext, false);
        ext.enabled = false;
        changed = true;
      }
    }
    const usableHeavy = heavy.filter((ext) => ext.enabled);
    if (usableHeavy.length) {
      let started = false;
      let startPromise = null;
      const start = (reason) => {
        if (started) return startPromise;
        started = true;
        if (HITCH_DEBUG) hitchLog('heavyStart', { reason });
        if (heavyExtensionController) heavyExtensionController.loading = true;
        startPromise = (async () => {
          try {
            const toLoad = usableHeavy
              .map((ext) => (store.data.extensions || []).find((item) => item && item.id === ext.id) || ext)
              .filter((ext) => ext.enabled);
            for (const ext of toLoad) heavyExtensionIds.add(ext.runtimeId || ext.id);
            // Always stagger the heavy blockers: booting both large service
            // workers at once produced a 595 ms main-thread block on the first
            // navigation (measured). One at a time with a short gap keeps the
            // UI hitch-free while staying inside the heavy-extension wait
            // budget (3 heavy extensions must finish well under 4.5 s); their
            // DNR static rules are already enforced from startup via the
            // native registration path.
            const loadHeavy = async () => {
              for (let i = 0; i < toLoad.length; i += 1) {
                if (i > 0) await new Promise((resolve) => setTimeout(resolve, 350));
                await loadOne(toLoad[i]);
              }
            };
            await Promise.all([
              lightLoadPromise.catch(() => {}),
              loadHeavy(),
            ]);
            if (changed) store.save();
          } catch (error) {
            console.warn('[extensions] deferred extension load failed:', error && error.message ? error.message : error);
          } finally {
            if (heavyExtensionController) {
              heavyExtensionController.ready = true;
              heavyExtensionController.loading = false;
            }
          }
        })();
        return startPromise;
      };
      heavyExtensionController = {
        ready: false,
        loading: false,
        ensure: (reason) => start(reason),
        deferredIds: new Set(usableHeavy.flatMap((ext) => [ext.id, ext.runtimeId].filter(Boolean))),
      };
      // Load the lightweight extensions one at a time with a small gap.
      // Electron's native extension loader batches concurrent loadExtension
      // calls into a single multi-hundred-ms main-thread block (measured 852 ms
      // with five light extensions), which hitched the first page render.
      lightLoadPromise = loadExtensionsStaggered(light, loadOne);
      if (heavyExtensionsRequestedEarly) {
        heavyExtensionsRequestedEarly = false;
        start('early');
      }
      await lightLoadPromise;
      if (changed) store.save();
      // Heavy blockers are loaded when the browser loses focus/minimizes or
      // when their extension UI is opened, never during active browsing. Their
      // DNR static and persisted dynamic rules are already enforced from
      // startup, so auto-booting their large service workers after a fixed
      // idle delay only created 150-200 ms main-thread stalls while the user
      // was still using the app.
    } else {
      lightLoadPromise = loadExtensionsStaggered(light, loadOne);
      await lightLoadPromise;
      if (changed) store.save();
      heavyExtensionController = { ready: true, ensure: async () => {} };
    }
  } else {
    lightLoadPromise = loadExtensionsStaggered(light, loadOne);
    await lightLoadPromise;
    if (changed) store.save();
    heavyExtensionController = { ready: true, ensure: async () => {} };
  }
}

// Stagger extension loads sequentially with a small gap so the native loader
// never batches several manifests into one long main-thread block.
async function loadExtensionsStaggered(list, loadOne, gapMs = 120) {
  for (let i = 0; i < list.length; i += 1) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
    await loadOne(list[i]);
  }
}

function prewarmFavicons() {
  if (!store) return;
  const tPrewarm = HITCH_DEBUG ? performance.now() : 0;
  const position = (entry) => {
    const value = Number(entry && entry.chromePosition);
    return Number.isFinite(value) && value >= 0 ? value : Number.MAX_SAFE_INTEGER;
  };
  const barBookmarks = (store.data.bookmarks || [])
    .filter((entry) => String(entry.folder || 'Bookmarks bar').replace(/\\/g, '/').trim() === 'Bookmarks bar')
    .slice()
    .sort((a, b) => position(a) - position(b))
    .map((entry) => entry.url);
  const urls = [
    ...barBookmarks,
    ...(store.data.bookmarks || []).map((entry) => entry.url),
    ...(store.data.shortcuts || []).map((entry) => entry.url),
    ...[...store.data.history].sort((a, b) => b.lastVisitTime - a.lastVisitTime).slice(0, 30).map((entry) => entry.url),
  ];
  const seen = new Set();
  const queue = [];
  for (const url of urls) {
    const host = faviconHostFor(url);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    if (queue.length >= 32) break;
    queue.push(url);
  }
  // Keep startup network and memory pressure low: at most 4 small favicon
  // requests in flight, and only for the first 32 unique hosts.
  let index = 0;
  let active = 0;
  const pump = () => {
    while (active < 4 && index < queue.length) {
      const url = queue[index++];
      active += 1;
      Promise.resolve(ensureSiteFavicon(url)).catch(() => {}).finally(() => {
        active -= 1;
        pump();
      });
    }
  };
  pump();
  if (HITCH_DEBUG) hitchLog('prewarmFavicons', { ms: Math.round(performance.now() - tPrewarm), queued: queue.length });
}

function normalizeForLoad(targetUrl) {
  if (typeof targetUrl !== 'string' || !targetUrl) return 'rattle://newtab/';
  if (/^chrome:\/\//i.test(targetUrl)) return urlTools.toTargetUrl(targetUrl);
  if (/^about:newtab\/?$/i.test(targetUrl) || /^about:blank\/?$/i.test(targetUrl)) return 'rattle://newtab/';
  if (/^(https?:|file:|rattle:|view-source:|chrome-extension:)/i.test(targetUrl)) return targetUrl;
  return resolveInput(targetUrl).url;
}

// Per-tab back/forward history persisted with the session so restored and
// reopened tabs keep Chrome's navigation stack, not just the current URL.
// Only lightweight URL/title entries are stored (no pageState), capped like
// the in-memory discarded-tab history.
const SESSION_HISTORY_MAX = 40;
function snapshotNavigationHistory(wc) {
  if (!wc || wc.isDestroyed()) return null;
  try {
    const all = wc.navigationHistory.getAllEntries();
    if (!Array.isArray(all) || all.length < 2) return null;
    const start = Math.max(0, all.length - SESSION_HISTORY_MAX);
    const active = wc.navigationHistory.getActiveIndex();
    return sanitizeSessionHistory({
      entries: all.slice(start).map((entry) => ({ url: entry.url, title: entry.title || '' })),
      index: Math.max(0, Math.min(all.length - start - 1, active - start)),
    }, wc.getURL());
  } catch { return null; }
}
function sanitizeSessionHistory(history, target) {
  if (!history || !Array.isArray(history.entries)) return null;
  const entries = [];
  for (const entry of history.entries) {
    if (!entry || typeof entry.url !== 'string' || !entry.url || entry.url.length > 4096) continue;
    if (!/^(https?:|file:|rattle:|view-source:|chrome-extension:)/i.test(entry.url)) continue;
    entries.push({ url: normalizeForLoad(entry.url), title: typeof entry.title === 'string' ? entry.title.slice(0, 300) : '' });
    if (entries.length >= SESSION_HISTORY_MAX) break;
  }
  if (entries.length < 2) return null;
  if (entries.every((entry) => /^rattle:/i.test(entry.url))) return null;
  const wanted = normalizeForLoad(target || '');
  let index = Number(history.index);
  if (!Number.isInteger(index) || index < 0 || index >= history.entries.length || !entries[index] || entries[index].url !== wanted) {
    index = entries.findIndex((entry) => entry.url === wanted);
    if (index < 0) return null;
  }
  return { entries, index };
}

// Single navigation allowlist shared by window.open, will-navigate,
// will-redirect and the page context menu's link actions. Remote web content
// may open other web URLs, but rattle:// and file: targets are only reachable
// from pages that are themselves local (rattle: or file:).
function isAllowedUrlFrom(openerUrl, targetUrl) {
  const target = normalizeForLoad(targetUrl);
  const openerLocal = /^(rattle:|file:)/i.test(String(openerUrl || ''));
  return /^https?:/i.test(target)
    || (openerLocal && /^rattle:/i.test(target))
    || (openerLocal && /^file:/i.test(target));
}

function googleSuggest(query) {
  return requestGoogleSuggest(query, { userAgent: userAgentForSession() });
}

// Omnibox weather entity (Chrome shows a weather card for `weather <city>`).
// Data comes from Open-Meteo (no key); results are cached for 10 minutes and
// every failure path resolves to null so the dropdown simply omits the row.
function httpsGetJson(url, timeoutMs = 1800, userAgent = null) {
  return new Promise((resolve) => {
    let settled = false;
    let guard = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (guard) clearTimeout(guard);
      resolve(value);
    };
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': userAgent || userAgentForSession() } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 128 * 1024) { finish(null); req.destroy(); }
      });
      res.on('end', () => { try { finish(JSON.parse(body)); } catch { finish(null); } });
      res.on('error', () => finish(null));
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    guard = setTimeout(() => { finish(null); try { req.destroy(); } catch { /* ignore */ } }, timeoutMs + 400);
  });
}

const WEATHER_CODE_TEXT = new Map([
  [0, 'Clear'], [1, 'Mostly clear'], [2, 'Partly cloudy'], [3, 'Overcast'],
  [45, 'Fog'], [48, 'Fog'], [51, 'Light drizzle'], [53, 'Drizzle'], [55, 'Drizzle'],
  [56, 'Freezing drizzle'], [57, 'Freezing drizzle'], [61, 'Light rain'], [63, 'Rain'],
  [65, 'Heavy rain'], [66, 'Freezing rain'], [67, 'Freezing rain'], [71, 'Light snow'],
  [73, 'Snow'], [75, 'Heavy snow'], [77, 'Snow grains'], [80, 'Light showers'],
  [81, 'Showers'], [82, 'Heavy showers'], [85, 'Snow showers'], [86, 'Snow showers'],
  [95, 'Thunderstorm'], [96, 'Thunderstorm with hail'], [99, 'Thunderstorm with hail'],
]);
const weatherEntityCache = new Map(); // city -> { at, entity }

function weatherCityFromQuery(text) {
  const q = String(text || '').trim();
  let m = /^weather\s+(?:in\s+|for\s+)?(.{2,60})$/i.exec(q);
  if (m) return m[1].trim();
  m = /^(.{2,60}?)\s+weather$/i.exec(q);
  if (m) return m[1].trim();
  return null;
}

async function fetchWeatherEntity(city) {
  const key = city.toLowerCase();
  const cached = weatherEntityCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.entity;
  const geo = await httpsGetJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`);
  const place = geo && Array.isArray(geo.results) ? geo.results[0] : null;
  if (!place) return null;
  const unit = place.country_code === 'US' ? 'fahrenheit' : 'celsius';
  const forecast = await httpsGetJson(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,weather_code&temperature_unit=${unit}`);
  const current = forecast && forecast.current;
  if (!current || typeof current.temperature_2m !== 'number') return null;
  const condition = WEATHER_CODE_TEXT.get(current.weather_code) || 'Unknown';
  const symbol = unit === 'fahrenheit' ? '°F' : '°C';
  const placeName = [place.name, place.country_code].filter(Boolean).join(', ');
  const entity = {
    entity: 'weather',
    primary: `${Math.round(current.temperature_2m)}${symbol} ${condition} in ${placeName}`,
    secondary: 'Weather',
    value: `https://www.wttr.in/${encodeURIComponent(place.name)}`,
    action: 'open',
  };
  if (weatherEntityCache.size >= 20) weatherEntityCache.clear();
  weatherEntityCache.set(key, { at: Date.now(), entity });
  return entity;
}

// Finance entity (Chrome shows a quote card for tickers). Quotes come from
// Yahoo's public chart endpoint; cached for 60s, every failure is null.
const financeEntityCache = new Map(); // ticker -> { at, entity }
async function fetchFinanceEntity(ticker) {
  const cached = financeEntityCache.get(ticker);
  if (cached && Date.now() - cached.at < 60 * 1000) return cached.entity;
  const data = await httpsGetJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=1d&interval=1d`);
  const meta = data && data.chart && Array.isArray(data.chart.result) ? data.chart.result[0]?.meta : null;
  if (!meta || typeof meta.regularMarketPrice !== 'number') return null;
  const price = meta.regularMarketPrice;
  const prev = typeof meta.chartPreviousClose === 'number' ? meta.chartPreviousClose : null;
  let changeText = '';
  if (prev && prev > 0) {
    const pct = ((price - prev) / prev) * 100;
    changeText = ` (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
  }
  const currency = meta.currency || 'USD';
  const name = meta.longName || meta.shortName || ticker;
  const entity = {
    entity: 'finance',
    primary: `${ticker} $${price.toFixed(2)}${changeText}`,
    secondary: `${name} • ${meta.exchangeName || meta.fullExchangeName || currency}`,
    value: `https://finance.yahoo.com/quote/${encodeURIComponent(ticker)}`,
    action: 'open',
  };
  if (financeEntityCache.size >= 20) financeEntityCache.clear();
  financeEntityCache.set(ticker, { at: Date.now(), entity });
  return entity;
}

// Sports entity (Chrome shows scores in the omnibox). Data comes from ESPN's
// public scoreboard; cached 60s per query, failures resolve to no rows.
const SPORTS_LEAGUES = {
  nba: 'basketball/nba', wnba: 'basketball/wnba', nfl: 'football/nfl',
  mlb: 'baseball/mlb', nhl: 'hockey/nhl', 'eng.1': 'soccer/eng.1',
};
const sportsEntityCache = new Map();
function formatSportsEvent(event, leagueSlug) {
  const competition = Array.isArray(event.competitions) ? event.competitions[0] : null;
  const competitors = competition && Array.isArray(competition.competitors) ? competition.competitors : [];
  const away = competitors.find((c) => c.homeAway === 'away') || competitors[0];
  const home = competitors.find((c) => c.homeAway === 'home') || competitors[1];
  if (!away || !home) return null;
  const abbr = (c) => (c.team && (c.team.abbreviation || c.team.shortDisplayName)) || '?';
  const score = (c) => (c.score && typeof c.score.value === 'number' ? String(Math.round(c.score.value)) : (c.score?.displayValue || ''));
  const status = event.status && event.status.type ? event.status.type : {};
  const detail = status.shortDetail || status.detail || '';
  let primary;
  if (status.state === 'pre') {
    primary = `${abbr(away)} at ${abbr(home)}${detail ? ` · ${detail}` : ''}`;
  } else {
    const a = score(away); const h = score(home);
    primary = a && h ? `${abbr(away)} ${a} – ${abbr(home)} ${h}${detail ? ` · ${detail}` : ''}` : `${abbr(away)} at ${abbr(home)}`;
  }
  const leagueName = (SPORTS_LEAGUES[leagueSlug] || '').split('/').pop().toUpperCase();
  return {
    entity: 'sports',
    primary,
    secondary: leagueName,
    value: `https://www.espn.com/${leagueSlug}/game/_/gameId/${event.id}`,
    action: 'open',
  };
}
async function fetchSportsEntities(sportsQuery) {
  const key = `${sportsQuery.league || ''}|${sportsQuery.team || ''}`;
  const cached = sportsEntityCache.get(key);
  if (cached && Date.now() - cached.at < 60 * 1000) return cached.entities;
  const leagues = sportsQuery.league ? [sportsQuery.league] : Object.keys(SPORTS_LEAGUES);
  const needle = sportsQuery.team ? sportsQuery.team.toLowerCase() : null;
  const perLeague = await Promise.all(leagues.map(async (slug) => {
    const data = await httpsGetJson(`https://site.api.espn.com/apis/site/v2/sports/${SPORTS_LEAGUES[slug]}/scoreboard`, 2500);
    const events = data && Array.isArray(data.events) ? data.events : [];
    const matched = needle ? events.filter((event) => {
      const competition = Array.isArray(event.competitions) ? event.competitions[0] : null;
      const competitors = competition && Array.isArray(competition.competitors) ? competition.competitors : [];
      return competitors.some((c) => {
        const team = c.team || {};
        const hay = `${team.displayName || ''} ${team.shortDisplayName || ''} ${team.abbreviation || ''}`.toLowerCase();
        return hay.includes(needle);
      });
    }) : events;
    return matched.slice(0, needle ? 2 : 3).map((event) => formatSportsEvent(event, slug)).filter(Boolean);
  }));
  const entities = perLeague.flat().slice(0, 3);
  if (sportsEntityCache.size >= 20) sportsEntityCache.clear();
  sportsEntityCache.set(key, { at: Date.now(), entities });
  return entities;
}

// Knowledge entity (Chrome's entity card, here backed by Wikipedia): shown
// only when the top Wikipedia result title exactly matches the query.
const knowledgeEntityCache = new Map();
async function fetchKnowledgeEntity(query) {
  const key = query.toLowerCase();
  const cached = knowledgeEntityCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.entity;
  // Wikimedia throttles generic browser UAs (429); identify the client per
  // their robot policy instead.
  const wikiUa = 'RattleChrome/1.0 (omnibox entity fetches; https://github.com/dj3400/rattle-chrome)';
  const search = await httpsGetJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=1&format=json`, 1800, wikiUa);
  const top = search && search.query && Array.isArray(search.query.search) ? search.query.search[0] : null;
  if (!top || !urlTools.knowledgeTitleMatches(query, top.title)) return null;
  const summary = await httpsGetJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(top.title)}`, 1800, wikiUa);
  if (!summary || summary.type === 'disambiguation' || !summary.extract) return null;
  let snippet = String(summary.extract).replace(/\s+/g, ' ').trim();
  const sentenceEnd = snippet.search(/\.\s/);
  if (sentenceEnd > 40) snippet = snippet.slice(0, sentenceEnd + 1);
  if (snippet.length > 140) snippet = `${snippet.slice(0, 137)}...`;
  const entity = {
    entity: 'knowledge',
    primary: summary.title || top.title,
    secondary: summary.description || snippet,
    value: summary.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(top.title)}`,
    action: 'open',
  };
  if (knowledgeEntityCache.size >= 20) knowledgeEntityCache.clear();
  knowledgeEntityCache.set(key, { at: Date.now(), entity });
  return entity;
}

// Warm DNS/TCP/TLS before a navigation is committed. The first connection to
// a site is often the slowest part of opening a page; starting it while the
// window/shell is still loading hides most of that latency.
const preconnectedOrigins = new Map();
function preconnectForUrl(rawUrl, partition = PERSIST_PARTITION) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (!/^https?:$/.test(parsed.protocol)) return;
    const now = Date.now();
    const key = `${partition}|${parsed.origin}`;
    const last = preconnectedOrigins.get(key) || 0;
    if (now - last < 60000) return;
    if (preconnectedOrigins.size >= 128) preconnectedOrigins.clear();
    preconnectedOrigins.set(key, now);
    session.fromPartition(partition).preconnect({ url: parsed.href, numSockets: 2 });
  } catch { /* preconnect is best effort */ }
}

function warmStartupNetworking(initialUrls, restore) {
  try {
    const ses = session.fromPartition(PERSIST_PARTITION);
    let warmUrl = '';
    if (initialUrls.length > 0) {
      const first = urlTools.resolveInput(initialUrls[0]);
      if (first && first.kind === 'url') warmUrl = first.url;
      else if (first && first.kind === 'search') warmUrl = SEARCH_ENGINE_TEMPLATES.google;
    } else if (restore && store) {
      const settings = store.settings || {};
      const saved = store.data.session || {};
      const tabs = Array.isArray(saved.tabs) ? saved.tabs : [];
      if (settings.startup === 'continue' && settings.restoreTabs && tabs.length > 0) {
        const index = Math.max(0, Math.min(Number(saved.activeIndex) || 0, tabs.length - 1));
        const active = tabs[index];
        if (active) warmUrl = urlTools.normalizeTypedUrl(active.url);
      } else if (settings.startup === 'pages' && Array.isArray(settings.startupPages) && settings.startupPages.length > 0) {
        warmUrl = settings.startupPages[0];
      }
    }
    if (warmUrl) preconnectForUrl(warmUrl);
    if (!useDirectConnections) {
      // Resolve/cache the system proxy while the window is still rendering so
      // the first page request does not pay the full lookup latency.
      ses.resolveProxy(warmUrl || 'https://www.google.com').catch(() => {});
    }
  } catch { /* warming is optional */ }
}

const TAB_GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];

function isRestorableSessionTab(tab) {
  if (!tab || typeof tab.url !== 'string' || !tab.url) return false;
  return !/^rattle:\/\/(?:newtab|unknown)\/?/i.test(tab.url);
}

function formatErrorUrl({ url, code, description }) {
  const params = new URLSearchParams({
    url: url || '',
    code: String(code || 'ERR_FAILED'),
    description: description || 'Something went wrong',
  });
  return `rattle://error/?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// BrowserWindowController
// ---------------------------------------------------------------------------

class BrowserWindowController {
  constructor(options = {}) {
    this.id = ++nextWindowId;
    this.incognito = Boolean(options.incognito);
    this.tabs = new Map();
    this.tabOrder = [];
    this.tabGroups = new Map();
    this.tabGroupSeq = 0;
    this.activeTabId = null;
    this.splitFocusedId = null;
    const savedSplitRatio = Number(store && store.data && store.data.splitRatio);
    this.splitRatio = Number.isFinite(savedSplitRatio) ? Math.min(0.8, Math.max(0.2, savedSplitRatio)) : 0.5;
    this.closedTabs = [];
    this.closedTabsLoaded = false;
    this.restorableSession = null;
    this._startupNewTabId = null;
    this.incognitoDownloads = [];
    this.closingWindow = false;
    this.findOpen = false;
    this.findQuery = '';
    this.findResult = { matches: 0, active: 0 };
    this.findView = null;
    this.findReady = false;
    this.pendingFindOpen = false;
    this._sessionTimer = null;
    this._notifyTimer = null;
    this._lastSessionSignature = '';
    this._sentCollectionsVersion = -1;
    this._sentFaviconsVersion = -1;
    this._lastShellStateJson = '';
    this._pendingShellCommands = [];
    this._omniboxFocusWanted = false;
    this._omniboxReclaimTimer = null;
    this._omniboxReclaimGen = 0;
    this._memoryTimer = null;
    this._gpuGuardTimer = null;
    this._gpuGuardLastCpuSeconds = null;
    this._gpuGuardLastSampleAt = 0;
    this._gpuGuardHighSamples = 0;
    this._blurRafCapTabId = null;
    this._blurRafCapMs = 0;
    this.devtoolsView = null;
    this.devtoolsTabId = null;
    this.overlayOpen = false;
    this._overlayDesired = false;
    this._overlayToken = 0;
    this._overlayDetachedTabId = null;
    this._overlayFindWasAttached = false;
    this._overlaySnapshot = null;
    this.htmlFullscreenTabId = null;
    this._preHtmlFullscreenWindowFullScreen = false;
    this.permissionQueue = [];
    this.activePermissionRequest = null;
    this.dangerQueue = [];
    this.activeDangerousDownload = null;
    this.safetyBypass = new Set();
    this.forceSaveDialogUrls = new Set();

    const theme = currentTheme(this);
    const palette = chromePalette(theme, this.incognito);
    this.win = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 680,
      minHeight: 480,
      // Show the native window immediately (Chrome paints the frame before
      // content too); the opaque theme backgroundColor prevents a white flash
      // and ready-to-show below still focuses the active tab when painted.
      show: true,
      center: true,
      title: 'Rattle Chrome',
      backgroundColor: palette.tabStrip,
      titleBarStyle: 'hidden',
      titleBarOverlay: titleBarColorsFor(this),
      webPreferences: {
        preload: path.join(PRELOAD_DIR, 'shell-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        // Keep the window's compositor presenting frames while Rattle is
        // unfocused/covered by another app (Discord/OBS window shares). The
        // tiny shell stays unthrottled in addition to the active tab (see
        // applyTabThrottling / the CalculateNativeWinOcclusion disable below).
        backgroundThrottling: false,
        // Cache compiled shell JS so later windows and launches skip V8
        // parsing/compilation of the 100 KB renderer on every open.
        v8CacheOptions: 'bypassHeatCheck',
      },
    });

    controllers.add(this);
    // The core owns window membership: register this window before any tab
    // is created in it so create_tab lands in the right window.
    if (rattleRunning()) browserCore.windowNew(this.id).catch(() => {});
    controllerByShell.set(this.win.webContents.id, this);
    controllerByWindow.set(this.win.id, this);

    this.win.once('ready-to-show', () => {
      if (!this.win.isDestroyed()) {
        this.win.show();
        const pendingFocus = this._omniboxFocusWanted
          || (Array.isArray(this._pendingShellCommands) && this._pendingShellCommands.some((item) => item && item.type === 'ui:focus-omnibox'));
        if (this.activeTabId && !pendingFocus) this.focusActive();
      }
    });

    this.win.on('resize', () => this.layout());
    this.win.on('maximize', () => this.notifyState());
    this.win.on('unmaximize', () => this.notifyState());
    this.win.on('enter-full-screen', () => {
      this.layout();
      this.notifyState();
    });
    this.win.on('leave-full-screen', () => {
      this.layout();
      this.notifyState();
    });
    this.win.on('focus', () => {
      this.notifyState();
      try { this.endBlurRafCap(); } catch { /* ignore */ }
      broadcastExtensionEvent('windows.onFocusChanged', this.id);
    });
    this.win.on('blur', () => {
      this.notifyState();
      this._gpuGuardLastCpuSeconds = null;
      this._gpuGuardLastSampleAt = 0;
      this._gpuGuardHighSamples = 0;
      try { this.applyBlurRafCapToActiveTab(BLUR_RAF_CAP_MS); } catch { /* ignore */ }
      let anotherFocused = false;
      try {
        const focused = BrowserWindow.getFocusedWindow();
        if (focused && focused !== this.win) anotherFocused = true;
      } catch { /* ignore */ }
      if (!anotherFocused) broadcastExtensionEvent('windows.onFocusChanged', -1);
    });
    this.win.on('close', () => {
      this.persistSessionNow({ immediate: true });
    });
    this.win.on('closed', () => {
      cancelPermissionRequests((req) => req.controller === this);
      cancelDisplayMediaRequests((req) => req.controller === this);
      cancelDangerousDownloads((req) => req.controller === this);
      controllers.delete(this);
      // The core cascades: closing the window drops its tabs from core state.
      if (rattleRunning()) browserCore.windowClose(this.id).catch(() => {});
      controllerByShell.delete(this.shellWebContentsId);
      controllerByWindow.delete(this.win.id);
      for (const timer of [this._sessionTimer, this._notifyTimer, this._omniboxReclaimTimer, this._collectionsFlushTimer]) {
        if (timer) clearTimeout(timer);
      }
      this._collectionsFlushTimer = null;
      this._lastCollectionsSentAt = 0;
      if (this._memoryTimer) clearInterval(this._memoryTimer);
      if (this._gpuGuardTimer) clearInterval(this._gpuGuardTimer);
      this._sessionTimer = null;
      this._notifyTimer = null;
      this._omniboxReclaimTimer = null;
      this._memoryTimer = null;
      this._gpuGuardTimer = null;
      this._blurRafCapTabId = null;
      this._blurRafCapMs = 0;
      for (const tab of this.tabs.values()) {
        try {
          const extId = getExtensionTabId(this, tab);
          broadcastExtensionEvent('tabs.onRemoved', extId, { windowId: this.id, isWindowClosing: true });
          extensionInsertedCss.delete(extId);
          clearTabRegisteredScriptState(extId);
          removeExtensionTabMapping(tab);
        } catch { /* ignore */ }
        if (tab.wc) {
          tabRegistry.delete(tab.wc.id);
          try { tab.view.webContents.close(); } catch { /* ignore */ }
        }
      }
      broadcastExtensionEvent('windows.onRemoved', this.id);
      this.tabs.clear();
      this.tabOrder = [];
      this.tabGroups.clear();
      this.activeTabId = null;
      if (this.findView) {
        try { this.findView.webContents.close(); } catch { /* ignore */ }
        this.findView = null;
      }
      this.devtoolsTabId = null;
      this.devtoolsView = null;
    });

    this.shellWebContentsId = this.win.webContents.id;
    this.wireShellInput(this.win.webContents);

    this.shellReady = false;
    this.win.webContents.on('did-finish-load', () => {
      if (this.shellReady) return;
      this.shellReady = true;
      this.bootstrapTabs(options);
      if (this._notifyTimer) {
        clearTimeout(this._notifyTimer);
        this._notifyTimer = null;
      }
      // Send the first state immediately instead of waiting for the 16 ms
      // coalescing timer, then release any focus/toast commands queued while
      // the shell was loading.
      this.flushNotifyState();
      this.flushPendingShellCommands();
    });
    this.win.loadFile(path.join(RENDERER_DIR, 'index.html'));
    // Start creating/loading the active tab in parallel with the shell HTML,
    // CSS and JS instead of waiting for did-finish-load. queueMicrotask lets
    // createBrowserWindow()/createBrowserWindowWithUrls() install their
    // bootstrap overrides first.
    queueMicrotask(() => {
      if (this.win.isDestroyed() || this.tabs.size > 0) return;
      try {
        this.bootstrapTabs(options);
      } catch (error) {
        console.warn('[startup] early tab bootstrap failed:', error && error.message ? error.message : error);
      }
    });

    applyTitleBarColors(this);
    // Loading the heavy blocker runtimes is invisible to the user when the
    // browser is not focused, and doing it on blur avoids competing with an
    // active page load or tab click.
    this.win.on('blur', () => {
      if (!this.incognito) scheduleHeavyExtensionsIdleLoad(1500);
    });
    this.win.on('minimize', () => {
      if (!this.incognito) scheduleHeavyExtensionsIdleLoad(1500);
    });
    this._memoryTimer = setInterval(() => {
      try { this.maybeDiscardBackgroundTabs(); } catch { /* best effort */ }
    }, TAB_MEMORY_SWEEP_MS);
    if (this._memoryTimer.unref) this._memoryTimer.unref();
    this._gpuGuardTimer = setInterval(() => {
      try { this.guardBackgroundGpu(); } catch { /* best effort */ }
    }, 1500);
    if (this._gpuGuardTimer.unref) this._gpuGuardTimer.unref();
  }

  // ----- lifecycle -----

  loadClosedTabs(saved = store.data.session || {}) {
    if (this.incognito || this.closedTabsLoaded) return;
    this.closedTabs = Array.isArray(saved.closed) ? saved.closed.slice(0, 25) : [];
    this.closedTabsLoaded = true;
  }

  bootstrapTabs(options) {
    if (this.tabs.size > 0) return;
    const saved = store.data.session || {};
    const savedTabs = Array.isArray(saved.tabs) ? saved.tabs.slice(0, 24) : [];
    // Keep the recently-closed stack available even for new windows and
    // --no-session-restore launches; reopening must not reload an empty stack.
    this.loadClosedTabs(saved);
    if (!this.incognito && options.restore !== false) {
      const startup = store.settings.startup;
      if (startup === 'continue' && store.settings.restoreTabs && savedTabs.length > 0) {
        for (const savedTab of savedTabs) {
          this.createTab({
            url: normalizeForLoad(savedTab.url),
            title: savedTab.title || '',
            favicon: typeof savedTab.favicon === 'string' ? savedTab.favicon : '',
            pinned: Boolean(savedTab.pinned),
            activate: false,
            focusOmnibox: false,
            fromSession: true,
            history: savedTab.history || null,
          });
        }
        const index = Math.max(0, Math.min(Number(saved.activeIndex) || 0, this.tabOrder.length - 1));
        this.activateTab(this.tabOrder[index], { focusOmnibox: false });
        return;
      }
      if (startup === 'pages') {
        const pages = Array.isArray(store.settings.startupPages) ? store.settings.startupPages.slice(0, 20) : [];
        if (pages.length) {
          for (const page of pages) {
            this.createTab({
              url: normalizeForLoad(page),
              activate: false,
              focusOmnibox: false,
            });
          }
          if (this.tabOrder.length) this.activateTab(this.tabOrder[0], { focusOmnibox: false });
          return;
        }
      }
      // Default Chrome startup (and the migrated legacy setting): open the
      // Google New Tab page instead of reopening every previous tab, while
      // keeping the previous session one click away behind Chrome's Restore
      // prompt in the top-right corner.
      if (savedTabs.some(isRestorableSessionTab)) {
        this.restorableSession = {
          tabs: savedTabs,
          activeIndex: Math.max(0, Number(saved.activeIndex) || 0),
        };
      }
    }
    const tab = this.createTab({ url: 'rattle://newtab/', activate: true, focusOmnibox: true });
    if (tab) this._startupNewTabId = tab.id;
  }

  restorableTabCount() {
    if (this.incognito || !this.restorableSession || !Array.isArray(this.restorableSession.tabs)) return 0;
    return this.restorableSession.tabs.filter(isRestorableSessionTab).length;
  }

  restoreSessionTabs() {
    const candidate = this.restorableSession;
    if (!candidate || !Array.isArray(candidate.tabs)) return;
    const tabs = candidate.tabs.filter(isRestorableSessionTab).slice(0, 24);
    this.restorableSession = null;
    this._lastSessionSignature = '';
    this.cancelOmniboxFocusReclaim();
    if (!tabs.length) {
      this.notifyState();
      return;
    }
    const activeIndex = Math.max(0, Math.min(Number(candidate.activeIndex) || 0, tabs.length - 1));
    // If the user has not touched the single startup New Tab page, replace it
    // with the restored tabs just like Chrome's Restore button does.
    const startupTab = this._startupNewTabId ? this.tabs.get(this._startupNewTabId) : null;
    if (this.tabOrder.length === 1 && startupTab
      && /^rattle:\/\/newtab\/?$/i.test(startupTab.actualUrl || startupTab.url || '')) {
      this.closeTabSilently(startupTab.id);
    }
    this._startupNewTabId = null;
    let activeId = null;
    for (let i = 0; i < tabs.length; i += 1) {
      const savedTab = tabs[i];
      const created = this.createTab({
        url: normalizeForLoad(savedTab.url),
        title: savedTab.title || '',
        favicon: typeof savedTab.favicon === 'string' ? savedTab.favicon : '',
        pinned: Boolean(savedTab.pinned),
        activate: false,
        focusOmnibox: false,
        fromSession: true,
        history: savedTab.history || null,
      });
      if (created && savedTab.group) this.restoreGroupMembership(created, savedTab.group, candidate.groups);
      const savedPartner = savedTab.splitPartner;
      if (created && savedPartner && typeof savedPartner.url === 'string' && savedPartner.url) {
        const partner = this.createTab({
          url: normalizeForLoad(savedPartner.url),
          title: savedPartner.title || '',
          activate: false,
          focusOmnibox: false,
          fromSession: true,
          splitPartnerOf: created.id,
          history: savedPartner.history || null,
        });
        if (partner) created.splitPartnerId = partner.id;
      }
      if (created && i === activeIndex) activeId = created.id;
    }
    if (!activeId && this.tabOrder.length) {
      activeId = this.tabOrder[Math.max(0, Math.min(activeIndex, this.tabOrder.length - 1))];
    }
    if (activeId) this.activateTab(activeId, { focusOmnibox: false });
    // A restored host may already be the active tab (activateTab then skips
    // its layout block), leaving a discarded split partner unwoken. Layout
    // unconditionally so restored panes (and split partners) settle.
    this.layout();
    this.notifyState();
    this.scheduleSessionSave();
  }

  dismissRestoreTabs() {
    if (!this.restorableSession) return;
    this.restorableSession = null;
    this._lastSessionSignature = '';
    this.scheduleSessionSave();
    this.notifyState();
  }

  chromeHeight() {
    return TAB_STRIP_HEIGHT + TOOLBAR_HEIGHT + (store.settings.bookmarksBar ? BOOKMARKS_BAR_HEIGHT : 0);
  }

  layout() {
    if (!this.win || this.win.isDestroyed()) return;
    const bounds = this.win.getContentBounds();
    const width = Math.max(0, bounds.width);
    const height = Math.max(0, bounds.height);
    const chromeHeight = this.chromeHeight();
    const tab = this.activeTab();
    // HTML fullscreen (video players such as Netflix) and browser fullscreen
    // (F11) both let the page cover the whole window, hiding the custom tab
    // strip and toolbar just like Chrome.
    const pageTop = this.win.isFullScreen() ? 0 : chromeHeight;
    // Docked DevTools (Chrome's default) takes the bottom part of the page area.
    const pageHeight = Math.max(0, height - pageTop);
    const devtoolsShown = this.isDevToolsDockedFor(tab);
    const devtoolsHeight = devtoolsShown ? Math.min(pageHeight, Math.max(120, Math.round(pageHeight * DEVTOOLS_DOCK_RATIO))) : 0;
    const splitPartner = this.htmlFullscreenTabId ? null : this.syncSplitViews();
    if (tab && tab.view) {
      const palette = chromePalette(currentTheme(this), this.incognito);
      const pageH = Math.max(0, pageHeight - devtoolsHeight);
      if (splitPartner && splitPartner.view) {
        // Split view: host left, partner right, boundary at splitRatio.
        // A 6px gutter between the views stays uncovered by native
        // views so the shell renderer's divider handle receives drags.
        const ratio = Math.min(0.8, Math.max(0.2, Number(this.splitRatio) || 0.5));
        const boundary = Math.round(width * ratio);
        const gutter = 3;
        tab.view.setBounds({ x: 0, y: pageTop, width: Math.max(0, boundary - gutter), height: pageH });
        try {
          if (!this.win.contentView.children.includes(splitPartner.view)) this.win.contentView.addChildView(splitPartner.view);
          splitPartner.view.setBounds({ x: boundary + gutter, y: pageTop, width: Math.max(0, width - boundary - gutter), height: pageH });
          splitPartner.view.setVisible(true);
        } catch { /* ignore */ }
      } else {
        tab.view.setBounds({
          x: 0,
          y: pageTop,
          width,
          height: pageH,
        });
      }
      try { tab.view.setBackgroundColor(palette.page); } catch { /* ignore */ }
    }
    if (this.devtoolsView) {
      if (devtoolsShown) {
        this.devtoolsView.setBounds({ x: 0, y: height - devtoolsHeight, width, height: devtoolsHeight });
      }
      this.devtoolsView.setVisible(devtoolsShown);
    }
    if (this.findView) {
      const fw = Math.min(390, Math.max(280, width - 24));
      this.findView.setBounds({
        x: Math.max(8, width - fw - 12),
        y: pageTop + 8,
        width: fw,
        height: 56,
      });
    }
  }

  enterHtmlFullscreen(tab) {
    if (!tab || !this.win || this.win.isDestroyed()) return;
    if (this.htmlFullscreenTabId === tab.id) {
      this.layout();
      return;
    }
    this.htmlFullscreenTabId = tab.id;
    this._preHtmlFullscreenWindowFullScreen = this.win.isFullScreen();
    if (!this.win.isFullScreen()) this.win.setFullScreen(true);
    this.layout();
    this.notifyState();
  }

  leaveHtmlFullscreen(tab) {
    if (!tab || this.htmlFullscreenTabId !== tab.id) return;
    this.htmlFullscreenTabId = null;
    const restoreFull = Boolean(this._preHtmlFullscreenWindowFullScreen);
    this._preHtmlFullscreenWindowFullScreen = false;
    if (!restoreFull && this.win && !this.win.isDestroyed() && this.win.isFullScreen()) {
      this.win.setFullScreen(false);
    }
    this.layout();
    this.notifyState();
  }

  exitHtmlFullscreenForTab(tab) {
    if (!tab || this.htmlFullscreenTabId !== tab.id) return;
    if (tab.wc && !tab.wc.isDestroyed()) {
      try {
        tab.wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen ? document.exitFullscreen().catch(() => {}) : null').catch(() => {});
      } catch { /* page going away */ }
    }
    this.leaveHtmlFullscreen(tab);
  }

  focusActive() {
    const tab = this.activePaneTab();
    if (tab && tab.wc) {
      try { tab.wc.focus(); } catch { /* ignore */ }
    }
  }

  focusShellOmnibox(select = true, query = null, reclaim = false) {
    if (!this.win || this.win.isDestroyed()) return;
    this._omniboxFocusWanted = true;
    // Flush any coalesced state first so the shell knows which tab is active
    // (and which New Tab placeholder to show) before its omnibox gets focus.
    if (this.shellReady && this._notifyTimer) {
      clearTimeout(this._notifyTimer);
      this._notifyTimer = null;
      this.flushNotifyState();
    }
    // Native focus must move to the shell webContents, otherwise keyboard input
    // keeps going to the active tab's WebContentsView even though the renderer
    // gave its input DOM focus.
    if (this.shellReady) {
      try { this.win.webContents.focus(); } catch { /* ignore */ }
    }
    this.sendToShell({ type: 'ui:focus-omnibox', select, query, reclaim });
  }

  cancelOmniboxFocusReclaim() {
    let hadPending = false;
    if (this._omniboxReclaimTimer) {
      clearTimeout(this._omniboxReclaimTimer);
      this._omniboxReclaimTimer = null;
      hadPending = true;
    }
    // Invalidate any in-flight attempt awaiting executeJavaScript() on the tab.
    this._omniboxReclaimGen += 1;
    return hadPending;
  }

  scheduleOmniboxFocusReclaim(tabId) {
    this.cancelOmniboxFocusReclaim();
    const gen = this._omniboxReclaimGen;
    let attempts = 0;
    const tryReclaim = async () => {
      if (gen !== this._omniboxReclaimGen) return;
      attempts += 1;
      if (this.activeTabId !== tabId || !this.win || this.win.isDestroyed()) return;
      const tab = this.tabs.get(tabId);
      if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
      if (attempts > 1) {
        // If the newly attached WebContentsView merely took native focus on its
        // own, its active element is <body>. If the user already clicked or
        // typed into the page, leave focus where the user put it. The first
        // attempt skips this check so focus is restored with minimal delay.
        let activeTag = 'BODY';
        try {
          activeTag = await tab.wc.executeJavaScript('document.activeElement ? document.activeElement.tagName : "BODY"');
        } catch { /* page still loading: no user interaction yet */ }
        // The tab may have navigated (or the user may have submitted the
        // omnibox) while executeJavaScript() was pending. Never reclaim focus
        // after a navigation: doing so would rewrite the address bar and reopen
        // suggestions on top of the new page.
        if (gen !== this._omniboxReclaimGen) return;
        if (activeTag && !['BODY', 'HTML'].includes(String(activeTag).toUpperCase())) return;
        if (this.activeTabId !== tabId || !this.win || this.win.isDestroyed()) return;
      }
      if (gen !== this._omniboxReclaimGen) return;
      // Reclaim messages must not reset text or reopen suggestions if the user
      // already started interacting with the omnibox.
      this.focusShellOmnibox(false, null, true);
      // A brand-new WebContentsView can queue native focus until its renderer
      // is ready, which may happen well after the first few retries. Keep
      // verifying for a while; any real page interaction cancels this loop and
      // the renderer ignores reclaim messages once the user is typing.
      if (gen === this._omniboxReclaimGen && attempts < 16) {
        this._omniboxReclaimTimer = setTimeout(tryReclaim, attempts === 1 ? 70 : 100);
      }
    };
    this._omniboxReclaimTimer = setTimeout(tryReclaim, 25);
  }

  // ----- shell overlay (HTML popups above the native tab view) -----

  closeShellOverlay(options = {}) {
    const hadState = this.overlayOpen || this._overlayDesired;
    this._overlayDesired = false;
    this._overlayToken += 1;
    this._overlaySnapshot = null;
    if (options.notifyRenderer && hadState) this.sendToShell({ type: 'ui:close-popups' });
    if (!this.overlayOpen) return;
    this.overlayOpen = false;
    const detachedId = this._overlayDetachedTabId;
    this._overlayDetachedTabId = null;
    const tab = detachedId ? this.tabs.get(detachedId) : null;
    if (this.win && !this.win.isDestroyed()) {
      if (tab && tab.view && detachedId === this.activeTabId) {
        try {
          if (!this.win.contentView.children.includes(tab.view)) this.win.contentView.addChildView(tab.view);
        } catch { /* window is going away */ }
      }
      // addChildView also reorders an existing child, so this both re-attaches
      // a detached find view and keeps it above the tab view if it was opened
      // while the overlay was active. Without this, re-adding the tab view
      // would put the page over the find bar.
      if (this.findView && this.findOpen) {
        try {
          if (!this.findView.webContents.isDestroyed()) this.win.contentView.addChildView(this.findView);
        } catch { /* ignore */ }
      }
      this.layout();
    }
    this._overlayFindWasAttached = false;
  }

  async setShellOverlay(open) {
    if (!open) {
      this.closeShellOverlay();
      return null;
    }
    if (this.overlayOpen) return this._overlaySnapshot;
    const tab = this.activeTab();
    if (!tab || !tab.wc || !this.win || this.win.isDestroyed()) return null;
    const token = ++this._overlayToken;
    this._overlayDesired = true;
    let dataUrl = null;
    // A freshly-created tab (especially at startup, when the window is still
    // being shown and the Restore prompt appears over the New Tab page) may
    // not have painted its first frame yet. Retry for up to ~1.2s before
    // falling back to a blank page-colored backdrop.
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts && !dataUrl; attempt += 1) {
      if (token !== this._overlayToken || !this._overlayDesired || !this.win || this.win.isDestroyed()) return null;
      if (!tab.wc || tab.wc.isDestroyed()) return null;
      try {
        const image = await tab.wc.capturePage();
        if (image && !image.isEmpty()) {
          // JPEG keeps popup backdrop snapshots small (hundreds of KB instead of
          // multi-MB PNG data URLs held in both processes while a popup is open).
          const jpeg = image.toJPEG(82);
          dataUrl = jpeg && jpeg.length
            ? `data:image/jpeg;base64,${jpeg.toString('base64')}`
            : image.toDataURL();
        }
      } catch { /* page may be navigating or gone */ }
      if (!dataUrl && attempt < maxAttempts - 1) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // A close request or tab switch may have happened while capturing.
    if (token !== this._overlayToken || !this._overlayDesired || !this.win || this.win.isDestroyed()) return null;
    const current = this.activeTab();
    if (!current || current.id !== tab.id) return null;
    this.overlayOpen = true;
    this._overlaySnapshot = dataUrl;
    this._overlayDetachedTabId = tab.id;
    try {
      if (this.win.contentView.children.includes(tab.view)) this.win.contentView.removeChildView(tab.view);
    } catch { /* ignore */ }
    if (this.findView && this.findOpen) {
      try {
        if (this.win.contentView.children.includes(this.findView)) {
          this.win.contentView.removeChildView(this.findView);
          this._overlayFindWasAttached = true;
        }
      } catch { /* ignore */ }
    }
    return dataUrl;
  }

  // ----- tabs -----

  activeTab() {
    return this.activeTabId ? this.tabs.get(this.activeTabId) || null : null;
  }

  splitPartnerFor(tab) {
    if (!tab || !tab.splitPartnerId) return null;
    const partner = this.tabs.get(tab.splitPartnerId);
    if (!partner || !partner.isSplitPartner || partner.splitHostId !== tab.id) return null;
    return partner;
  }

  // The tab the toolbar acts on: the focused split pane when split view is
  // open on the active tab, otherwise the active tab itself.
  activePaneTab() {
    const tab = this.activeTab();
    if (!tab) return null;
    const partner = this.splitPartnerFor(tab);
    if (partner && this.splitFocusedId === partner.id) return partner;
    return tab;
  }

  // A split partner is only visible while its host is the active tab (and
  // neither window nor HTML fullscreen covers the page area). It keeps
  // every other partner hidden like a background tab.
  syncSplitViews() {
    if (!this.win || this.win.isDestroyed()) return null;
    const host = this.activeTab();
    const partner = host ? this.splitPartnerFor(host) : null;
    const show = Boolean(partner && !this.win.isFullScreen());
    // A restored partner starts discarded (lazy); wake and load it when
    // its pane becomes visible, exactly like an activated restored tab.
    if (show && partner && !partner.wc) {
      try { this.ensureTabView(partner, { initialLoad: true }); } catch { /* ignore */ }
    }
    for (const tab of this.tabs.values()) {
      if (!tab.isSplitPartner || !tab.view) continue;
      try { tab.view.setVisible(Boolean(show && tab.id === partner.id)); } catch { /* ignore */ }
    }
    return show ? partner : null;
  }

  // ----- Rattle core consumption -----
  // The Rattle browser-slice binary owns tab/navigation/bookmark/history
  // state. JS issues commands and applies the state-line replies; JS keeps
  // only adapter state (views, geometry, zoom, find, mute, ...). Replies
  // resolve FIFO against the writes that produced them.

  _applyRattleTabState(tab, st) {
    if (!st || !tab || !this.tabs.has(tab.id)) return;
    let changed = false;
    if (tab.canGoBack !== st.canBack) { tab.canGoBack = st.canBack; changed = true; }
    if (tab.canGoForward !== st.canForward) { tab.canGoForward = st.canForward; changed = true; }
    if (tab.isLoading !== st.loading) { tab.isLoading = st.loading; changed = true; }
    if (changed) {
      this.notifyState();
      this._refreshRattleHistory(tab);
    }
  }

  _refreshRattleHistory(tab) {
    const nid = rattleNumericTabId(tab);
    if (!rattleRunning() || nid == null) return;
    browserCore.tabHistory(nid).then((h) => {
      if (!h || !this.tabs.has(tab.id)) return;
      tab._rattleHistory = h;
      tab._rattleCurrentUrl = h.urls[h.index] != null ? h.urls[h.index] : null;
    }).catch(() => {});
  }

  // Single navigation relay: every main-frame navigation Chromium reports
  // is pushed into the core stack exactly once. A same-URL repeat (reload)
  // replaces instead of pushing a duplicate entry.
  _rattleRelayNavigate(tab, url) {
    const nid = rattleNumericTabId(tab);
    if (!rattleRunning() || nid == null || !url) return;
    const request = tab._rattleCurrentUrl === url
      ? browserCore.replaceUrl(nid, url)
      : browserCore.navigate(nid, url);
    request.then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
  }

  _rattleRelayReplace(tab, url) {
    const nid = rattleNumericTabId(tab);
    if (!rattleRunning() || nid == null || !url) return;
    browserCore.replaceUrl(nid, url).then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
  }

  tabAt(index) {
    return this.tabs.get(this.tabOrder[index]) || null;
  }

  pinnedCount() {
    let count = 0;
    for (const id of this.tabOrder) {
      if (this.tabs.get(id) && this.tabs.get(id).isPinned) count += 1;
    }
    return count;
  }

  createTab(options = {}) {
    const {
      url = 'rattle://newtab/',
      title = '',
      activate = true,
      pinned = false,
      index = null,
      focusOmnibox = null,
      background = false,
      fromSession = false,
      history = null,
      favicon = '',
      blockAudibleAutoplay = false,
      splitPartnerOf = null,
    } = options;

    const id = allocTabId();
    const target = normalizeForLoad(url);
    if (!fromSession && !this.incognito && /^https?:\/\//i.test(target)) preconnectForUrl(target);
    // Restored tabs are lazy/discarded, so the page never fires
    // page-favicon-updated until the tab is activated. Reuse the session's
    // saved icon or the profile's favicon cache so inactive tabs show their
    // real site icons (and not Chrome's generic globe) immediately.
    const cacheHost = !this.incognito ? faviconHostFor(target) : '';
    const cachedFavicon = cacheHost && store.data.favicons && store.data.favicons[cacheHost]
      ? String(store.data.favicons[cacheHost].data || '')
      : '';
    const initialFavicon = (typeof favicon === 'string' && /^(https?:|data:image\/)/i.test(favicon) && favicon.length <= 32000)
      ? favicon
      : cachedFavicon;
    const tab = {
      id,
      view: null,
      wc: null,
      targetUrl: target,
      actualUrl: target,
      url: urlTools.toDisplayUrl(target),
      title: title || urlTools.internalTitle(target) || hostOf(target) || 'New Tab',
      favicon: initialFavicon,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      isPinned: Boolean(pinned),
      muted: false,
      isAudible: false,
      // Chrome does not let a link/bookmark opened in a new tab start audible
      // playback on its own. The tab preload treats this as "no media
      // engagement" until the user actually interacts with the page.
      blockAudibleAutoplay: Boolean(blockAudibleAutoplay),
      // Split view partner state: the partner is a real core-owned tab (its
      // own navigation stack in Rattle) that is displayed as the right pane
      // of its host instead of in the tab strip. The host names its partner;
      // pane focus is view state and lives on the controller, not the core.
      isSplitPartner: Boolean(splitPartnerOf),
      splitHostId: splitPartnerOf || null,
      splitPartnerId: null,
      zoom: 1,
      error: null,
      showingError: false,
      discarded: Boolean(fromSession),
      discardedHistory: sanitizeSessionHistory(history, target),
      lastActiveAt: Date.now(),
    };

    this.tabs.set(id, tab);
    // The core owns tab existence: registering with it mints the record the
    // rest of the session operates on. Restored stacks (session restore,
    // detach/transfer, reopen-closed) are seeded whole so the core owns
    // back/forward for the tab from the start.
    const rattleId = rattleNumericTabId(tab);
    if (rattleRunning() && rattleId != null) {
      const created = browserCore.createTab(rattleId, this.id, tab.title || 'Tab');
      if (tab.discardedHistory && tab.discardedHistory.entries && tab.discardedHistory.entries.length) {
        browserCore.seedTabHistory(rattleId, tab.discardedHistory.entries.map((e) => e.url), tab.discardedHistory.index)
          .then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
      } else {
        created.then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
      }
    }

    let insertAt = index;
    if (insertAt == null || insertAt < 0 || insertAt > this.tabOrder.length) {
      insertAt = pinned ? this.pinnedCount() : this.tabOrder.length;
    }
    if (pinned) insertAt = Math.max(0, Math.min(insertAt, this.pinnedCount()));
    this.tabOrder.splice(insertAt, 0, id);
    if (rattleRunning() && rattleId != null && insertAt < this.tabOrder.length - 1) {
      // The core appends on create; tell it the real position when the tab
      // landed anywhere but the end of its window (pinned front, index).
      browserCore.moveTab(rattleId, insertAt).catch(() => {});
    }

    if (!fromSession) {
      this.ensureTabView(tab, { initialLoad: true });
    }
    this.scheduleSessionSave();
    try {
      emitExtensionTabCreated(this, tab);
    } catch { /* ignore */ }

    if (activate || !this.activeTabId) {
      const shouldFocusOmnibox = focusOmnibox == null ? false : focusOmnibox;
      this.activateTab(id, { focusOmnibox: shouldFocusOmnibox && !background, fromCreation: true });
    } else {
      this.notifyState();
    }
    return tab;
  }


  registerPopupWindow(childWindow) {
    if (!childWindow || childWindow.isDestroyed()) return;
    const wc = childWindow.webContents;
    controllerByWindow.set(childWindow.id, this);
    try {
      childWindow.setAutoHideMenuBar(true);
      childWindow.setMenuBarVisibility(false);
    } catch { /* ignore */ }
    childWindow.on('closed', () => {
      controllerByWindow.delete(childWindow.id);
    });
    const applyIdentity = () => {
      if (!wc.isDestroyed()) injectChromeCompatIdentity(wc);
    };
    wc.on('dom-ready', applyIdentity);
    wc.on('did-finish-load', () => {
      applyIdentity();
      try {
        if (/^https:\/\/([^/]+\.)?google\.com(?=[:/]|$)/i.test(wc.getURL())) scheduleGoogleAccountRefresh(600);
      } catch { /* popup closed */ }
    });
    wc.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) cancelHeavyExtensionsIdleLoad();
    });
    const blockPrivileged = (event, url) => {
      if (!/^(https?:|about:blank)/i.test(String(url || ''))) event.preventDefault();
    };
    wc.on('will-navigate', blockPrivileged);
    wc.on('will-redirect', blockPrivileged);
    wc.setWindowOpenHandler(({ url, disposition, features }) => {
      if (!/^https?:\/\//i.test(String(url || ''))) return { action: 'deny' };
      if (isPopupWindowRequest(disposition, features)) {
        return { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(this, features) };
      }
      this.createTab({ url: normalizeForLoad(url), activate: true, blockAudibleAutoplay: true });
      return { action: 'deny' };
    });
    wc.on('did-create-window', (nested) => this.registerPopupWindow(nested));
  }

  ensureTabView(tab, options = {}) {
    if (!tab || !this.tabs.has(tab.id)) return null;
    if (tab.view && tab.wc && !tab.wc.isDestroyed()) return tab;
    const tView = HITCH_DEBUG ? performance.now() : 0;
    const partition = this.incognito ? `incognito:${this.id}` : PERSIST_PARTITION;
    ensureSession(partition);
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(PRELOAD_DIR, 'tab-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: !(store && store.settings && store.settings.spellCheckerEnabled === false),
        partition,
        additionalArguments: [
          `--rattle-platform-version=${CHROME_COMPAT_PLATFORM_VERSION}`,
          `--rattle-chrome-version=${CHROME_COMPAT_FULL}`,
        ],
        // Chromium's native policy is relaxed here and the tab preload applies
        // Chrome's audible-autoplay rules (muted autoplay, user gesture, and
        // media-engaged sites allowed) in page context.
        autoplayPolicy: 'no-user-gesture-required',
        // Background tabs stay throttled; applyTabThrottling() marks only the
        // active tab unthrottled so a covered/unfocused Rattle window keeps
        // rendering the tab the user is watching for Discord/OBS window shares
        // (matching the pre-pass-18 screen-share behavior). Heavy active-tab
        // GPU burn while unfocused is prevented separately by the blur-time
        // requestAnimationFrame guard in guardBackgroundGpu().
        backgroundThrottling: true,
      },
    });
    const wc = view.webContents;
    tab.view = view;
    tab.wc = wc;
    tab.discarded = false;
    tab.lastActiveAt = Date.now();
    tabRegistry.set(wc.id, { controller: this, tab });
    this.wireTab(tab);
    if (HITCH_DEBUG) hitchLog('ensureTabView', { ms: Math.round(performance.now() - tView), initialLoad: options.initialLoad, target: String(tab.targetUrl || tab.actualUrl || '').slice(0, 70) });
    if (tab.muted) {
      try { wc.setAudioMuted(true); } catch { /* ignore */ }
    }
    if (options.initialLoad === false) return tab;

    const target = tab.error
      ? formatErrorUrl(tab.error)
      : normalizeForLoad(tab.actualUrl || tab.targetUrl || 'rattle://newtab/');
    // Restored and discarded tabs skip createTab's preconnect; warm DNS/TCP/TLS
    // now so waking a YouTube/Netflix tab starts fetching its document sooner,
    // which also shortens recovery after a lossy Wi-Fi reconnect.
    if (/^https?:\/\//i.test(target) && !this.incognito) preconnectForUrl(target);
    const token = bumpTabNavToken(tab);
    let threat = null;
    if (/^https?:\/\//i.test(target) && !this.safetyBypass.has(target)) {
      threat = safetyThreatFor(target);
    }
    if (threat) {
      this.showSafetyWarning(tab, target, threat);
      return tab;
    }
    tab.isLoading = true;
    const savedZoom = zoomForUrl(target, tab.zoom || 1, !this.incognito);
    tab.zoom = savedZoom;
    try { wc.setZoomFactor(savedZoom); } catch { /* ignore */ }
    const startLoad = () => {
      if (!this.tabs.has(tab.id) || tab.wc !== wc || wc.isDestroyed() || tab.navToken !== token) return;
      // No direct core send here: restored stacks were seeded into the core
      // at createTab time, and fresh loads are relayed by
      // did-start-navigation exactly once.
      // Restore back/forward history when a discarded tab is woken up. Only the
      // lightweight URL/title entries are kept; pageState blobs are dropped so a
      // sleeping tab holds almost no memory.
      const history = tab.discardedHistory;
      if (history && Array.isArray(history.entries) && history.entries.length
        && history.entries[history.index] && history.entries[history.index].url === target) {
        tab.discardedHistory = null;
        try {
          const restorePromise = wc.navigationHistory.restore(history);
          if (restorePromise && typeof restorePromise.catch === 'function') {
            restorePromise.catch(() => {
              if (tab.wc === wc) wc.loadURL(target).catch(() => { /* did-fail-load handles it */ });
            });
          }
        } catch {
          try { wc.loadURL(target).catch(() => { /* did-fail-load handles it */ }); } catch { /* tab closing */ }
        }
      } else {
        tab.discardedHistory = null;
        try {
          const pending = wc.loadURL(target);
          if (pending && typeof pending.catch === 'function') pending.catch(() => { /* did-fail-load handles it */ });
        } catch {
          tab.isLoading = false;
          this.notifyState();
        }
      }
    };
    if (isHeavyExtensionTarget(target) && !heavyExtensionsReady()) {
      runAfterHeavyExtensions('navigation', () => {
        if (tab.wc === wc && tab.navToken === token) startLoad();
      });
      return tab;
    }
    startLoad();
    return tab;
  }

  discardTabView(tab, reason = 'memory') {
    if (!tab || !this.tabs.has(tab.id) || tab.id === this.activeTabId) return false;
    if (tab.id === this.devtoolsTabId) this.closeDockedDevTools();
    if (!tab.wc || !tab.view) return false;
    if (tab.isAudible || tab.error || tab.showingSafety) return false;
    // Live-connection sites (Discord, Meet, Slack...) must never be discarded:
    // a discarded tab drops its socket, which is the "disconnects when I switch tabs" bug.
    if (tab.hasLiveConnections || isLiveConnectionTabUrl(tab.actualUrl || tab.url)) return false;
    if (this.findOpen) return false;
    const wc = tab.wc;
    try {
      const allEntries = wc.navigationHistory.getAllEntries();
      if (Array.isArray(allEntries) && allEntries.length > 1) {
        const maxEntries = 40;
        const start = Math.max(0, allEntries.length - maxEntries);
        const active = wc.navigationHistory.getActiveIndex();
        tab.discardedHistory = {
          entries: allEntries.slice(start).map((entry) => ({ url: entry.url, title: entry.title || '' })),
          index: Math.max(0, Math.min(allEntries.length - start - 1, active - start)),
        };
      } else {
        tab.discardedHistory = null;
      }
    } catch {
      tab.discardedHistory = null;
    }
    try {
      if (this.win && !this.win.isDestroyed() && this.win.contentView.children.includes(tab.view)) {
        this.win.contentView.removeChildView(tab.view);
      }
    } catch { /* ignore */ }
    tabRegistry.delete(wc.id);
    tab.wc = null;
    tab.view = null;
    tab.discarded = true;
    tab.isLoading = false;
    tab.isAudible = false;
    tab.canGoBack = false;
    tab.canGoForward = false;
    tab.translatedLang = null;
    tab.discardReason = reason;
    try { wc.close(); } catch { /* ignore */ }
    return true;
  }

  // When Wi-Fi/Ethernet connectivity returns after a longer dropout, reload
  // tabs sitting on a transient network error page. The renderer sends this
  // after Chromium's navigator.onLine fires `online`; capped and staggered so
  // a machine with many failed tabs does not start them all at once.
  recoverNetworkErrorTabs() {
    const targets = [];
    for (const tab of this.tabs.values()) {
      if (!tab || !tab.showingError || !tab.error) continue;
      if (!TRANSIENT_NET_ERROR_CODES.has(Number(tab.error.code))) continue;
      if (!/^https?:\/\//i.test(tab.error.url || '')) continue;
      if (!tab.wc || tab.wc.isDestroyed()) continue;
      targets.push({ tab, url: tab.error.url });
    }
    if (!targets.length) return;
    const activeId = this.activeTabId;
    targets.sort((a, b) => (b.tab.id === activeId ? 1 : 0) - (a.tab.id === activeId ? 1 : 0));
    if (this._networkRecoveryTimer) clearTimeout(this._networkRecoveryTimer);
    const run = (index) => {
      if (index >= targets.length || index >= 6) return;
      const { tab, url } = targets[index];
      if (this.tabs.has(tab.id) && tab.showingError && tab.error && tab.error.url === url) {
        this.navigateTab(tab, url);
      }
      if (index + 1 < targets.length && index + 1 < 6) {
        this._networkRecoveryTimer = setTimeout(() => {
          this._networkRecoveryTimer = null;
          run(index + 1);
        }, 900);
        if (this._networkRecoveryTimer.unref) this._networkRecoveryTimer.unref();
      }
    };
    run(0);
  }

  maybeDiscardBackgroundTabs() {
    if (!this.win || this.win.isDestroyed()) return;
    const memorySaverOn = store.settings.memorySaver !== false;
    const energySaverOn = store.settings.energySaver === true;
    if (!memorySaverOn && !energySaverOn) return;
    const idleLimit = energySaverOn ? Math.min(TAB_DISCARD_IDLE_MS, 45000) : TAB_DISCARD_IDLE_MS;
    const pressureLimit = energySaverOn ? Math.min(TAB_MEMORY_PRESSURE_BYTES, 384 * 1024 * 1024) : TAB_MEMORY_PRESSURE_BYTES;
    const now = Date.now();
    const activeId = this.activeTabId;
    const candidates = [...this.tabs.values()]
      .filter((tab) => tab && tab.id !== activeId && tab.wc && !tab.isAudible && !tab.error && !tab.showingSafety)
      .filter((tab) => !tab.hasLiveConnections && !isLiveConnectionTabUrl(tab.actualUrl || tab.url))
      .sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0));
    if (!candidates.length) return;
    let discarded = 0;
    for (const tab of candidates) {
      const tabIdleLimit = (!energySaverOn && isMediaTabUrl(tab.actualUrl || tab.url))
        ? Math.max(idleLimit, TAB_MEDIA_IDLE_MS)
        : idleLimit;
      if (now - (tab.lastActiveAt || now) >= tabIdleLimit) {
        if (this.discardTabView(tab, 'idle')) discarded += 1;
      }
    }
    // Electron reports memory.privateBytes in kilobytes.
    const privateKb = (() => {
      try {
        let total = 0;
        for (const metric of app.getAppMetrics()) {
          const kb = Number(metric && metric.memory && metric.memory.privateBytes);
          if (Number.isFinite(kb) && kb > 0) total += kb;
        }
        return total;
      } catch {
        return 0;
      }
    })();
    if (privateKb * 1024 > pressureLimit) {
      for (const tab of candidates) {
        if (!tab.wc) continue;
        // Never evict a tab the user touched in the last 30 s just because the
        // process total is briefly over the soft budget; that caused rapid
        // discard/reload churn when several heavy tabs were opened together.
        if (now - (tab.lastActiveAt || now) < Math.min(30000, idleLimit)) continue;
        // Yield once memory is back under the soft budget.
        let currentKb = 0;
        try {
          for (const metric of app.getAppMetrics()) {
            const kb = Number(metric && metric.memory && metric.memory.privateBytes);
            if (Number.isFinite(kb) && kb > 0) currentKb += kb;
          }
        } catch { /* ignore */ }
        if (currentKb * 1024 <= pressureLimit) break;
        if (this.discardTabView(tab, 'memory')) {
          discarded += 1;
          // Discard a couple at a time; app metrics update on the next sweep.
          if (discarded >= 2) break;
        }
      }
    }
    if (discarded) this.notifyState();
  }

  applyTabThrottling() {
    // Background tabs are throttled like Chrome. Only the active tab is kept
    // unthrottled so a covered/unfocused window keeps presenting the tab the
    // user is watching (Discord/OBS window captures stay alive, not black).
    // With process-per-site, same-site tabs can share a renderer: apply the
    // background state first and the active state last so a shared renderer
    // ends up unthrottled while this tab is active.
    // Tabs holding a live WebSocket/WebRTC session stay unthrottled in the
    // background: Chromium throttles their timers to ~1/min, so inbound
    // gateway frames and heartbeats stall and the chat/call session drops.
    const active = this.tabs.get(this.activeTabId);
    // A visible split partner is on screen like the active tab: never
    // throttle it.
    const visiblePartner = active ? this.splitPartnerFor(active) : null;
    for (const tab of this.tabs.values()) {
      if (!tab || tab === active || tab === visiblePartner || !tab.wc || tab.wc.isDestroyed()) continue;
      const keepAlive = tab.hasLiveConnections || isLiveConnectionTabUrl(tab.actualUrl || tab.url);
      try { tab.wc.setBackgroundThrottling(!keepAlive); } catch { /* ignore */ }
    }
    if (active && active.wc && !active.wc.isDestroyed()) {
      try { active.wc.setBackgroundThrottling(false); } catch { /* ignore */ }
    }
    if (visiblePartner && visiblePartner.id !== (active && active.id) && visiblePartner.wc && !visiblePartner.wc.isDestroyed()) {
      try { visiblePartner.wc.setBackgroundThrottling(false); } catch { /* ignore */ }
    }
  }

  endBlurRafCap() {
    this._gpuGuardHighSamples = 0;
    this._gpuGuardLastCpuSeconds = null;
    this._gpuGuardLastSampleAt = 0;
    if (this._blurRafCapTabId == null) return;
    const tab = this.tabs.get(this._blurRafCapTabId);
    this._blurRafCapTabId = null;
    this._blurRafCapMs = 0;
    if (tab && tab.wc && !tab.wc.isDestroyed()) {
      try { tab.wc.send('tab:raf-cap', 0); } catch { /* ignore */ }
    }
  }

  applyBlurRafCapToActiveTab(capMs = BLUR_RAF_CAP_MS) {
    const tab = this.activeTab();
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
    const cap = Math.max(0, Math.min(1000, Math.round(Number(capMs) || BLUR_RAF_CAP_MS)));
    try { tab.wc.send('tab:raf-cap', cap); } catch { return; }
    this._blurRafCapTabId = tab.id;
    this._blurRafCapMs = cap;
  }

  guardBackgroundGpu() {
    if (!this.win || this.win.isDestroyed()) return;
    const blurred = !this.win.isFocused() || this.win.isMinimized();
    if (!blurred) {
      if (this._blurRafCapTabId != null) this.endBlurRafCap();
      this._gpuGuardLastCpuSeconds = null;
      this._gpuGuardHighSamples = 0;
      return;
    }
    const active = this.activeTab();
    if (this._blurRafCapTabId == null) {
      this.applyBlurRafCapToActiveTab(BLUR_RAF_CAP_MS);
    } else if (!active || active.id !== this._blurRafCapTabId) {
      this._blurRafCapTabId = null;
      this._blurRafCapMs = 0;
      this.applyBlurRafCapToActiveTab(BLUR_RAF_CAP_MS);
    } else {
      // Re-send idempotently so a document that navigated while unfocused gets
      // the cap without waiting for another blur event.
      try { active.wc.send('tab:raf-cap', this._blurRafCapMs || BLUR_RAF_CAP_MS); } catch { /* ignore */ }
    }
    if (this._blurRafCapMs >= HEAVY_BLUR_RAF_CAP_MS) return;
    let gpuSeconds = 0;
    let found = false;
    try {
      for (const metric of app.getAppMetrics()) {
        if (!metric || metric.type !== 'GPU') continue;
        const value = metric.cpu && metric.cpu.cumulativeCPUUsage;
        if (Number.isFinite(value)) { gpuSeconds += value; found = true; }
      }
    } catch { return; }
    if (!found) return;
    const now = Date.now();
    if (this._gpuGuardLastCpuSeconds != null) {
      const elapsed = (now - this._gpuGuardLastSampleAt) / 1000;
      const cores = elapsed > 0 ? (gpuSeconds - this._gpuGuardLastCpuSeconds) / elapsed : 0;
      if (cores >= BLUR_GPU_GUARD_CORES) this._gpuGuardHighSamples += 1;
      else this._gpuGuardHighSamples = 0;
      if (this._gpuGuardHighSamples >= 2) {
        this._gpuGuardHighSamples = 0;
        this.applyBlurRafCapToActiveTab(HEAVY_BLUR_RAF_CAP_MS);
        return;
      }
    }
    this._gpuGuardLastCpuSeconds = gpuSeconds;
    this._gpuGuardLastSampleAt = now;
  }

  activateTab(id, options = {}) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    if (tab.isSplitPartner) {
      // Partners are never the strip-active tab: activating one only moves
      // pane focus within its host's split view (the core's active tab
      // stays the host, so no core activation is issued here).
      const host = this.tabs.get(tab.splitHostId);
      if (host && host.id === this.activeTabId && this.splitPartnerFor(host)) {
        this.splitFocusedId = tab.id;
        this.layout();
        this.notifyStateNow();
      }
      return;
    }
    const rattleId = rattleNumericTabId(tab);
    if (rattleRunning() && rattleId != null) {
      browserCore.activateTab(rattleId).then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
    }
    // Leaving the tab that is currently in HTML fullscreen (for example via a
    // keyboard shortcut) exits fullscreen first so the new tab gets the normal
    // Chrome layout back.
    if (this.htmlFullscreenTabId && this.htmlFullscreenTabId !== id) {
      this.exitHtmlFullscreenForTab(this.tabs.get(this.htmlFullscreenTabId));
    }
    if (this.devtoolsTabId && this.devtoolsTabId !== id) this.closeDockedDevTools();
    // Any shell popup is dismissed by a tab switch. Closing the overlay first
    // re-attaches the previously hidden native view so the normal remove/add
    // logic below works on a consistent child list.
    if (this.overlayOpen || this._overlayDesired) this.closeShellOverlay({ notifyRenderer: true });
    const previous = this.activeTab();
    if (this.findOpen) this.closeFind({ refocus: false });

    if (previous && previous.id !== id && previous.view) {
      // Keep background tab views attached but hidden. Detaching and
      // re-attaching a WebContentsView on every tab switch cost ~80ms of
      // native main-thread work per switch and made tab changes feel laggy.
      try { previous.view.setVisible(false); } catch { /* ignore */ }
      previous.lastActiveAt = Date.now();
    }
    if (!tab.wc) this.ensureTabView(tab, { initialLoad: true });
    if (!tab.view) return;
    const changed = this.activeTabId !== id;
    this.activeTabId = id;
    // A freshly activated tab is its own focused pane; any stale split
    // focus from the previous tab must not leak into the toolbar state.
    this.splitFocusedId = id;
    tab.lastActiveAt = Date.now();
    tab.discarded = false;
    // A permission prompt raised by this tab while it was in the background
    // was deliberately not shown (Chrome anchors prompts to the requesting
    // tab). Now that this tab is active, surface it; otherwise the page's
    // permission promise hung forever and the site looked frozen.
    try { this.sendPermissionPrompt(); } catch { /* ignore */ }
    this.applyTabThrottling();
    if (this._blurRafCapTabId != null && tab.wc && !tab.wc.isDestroyed()) {
      const capped = this.tabs.get(this._blurRafCapTabId);
      if (capped && capped !== tab && capped.wc && !capped.wc.isDestroyed()) {
        try { capped.wc.send('tab:raf-cap', 0); } catch { /* ignore */ }
      }
      const cap = this._blurRafCapMs || BLUR_RAF_CAP_MS;
      try { tab.wc.send('tab:raf-cap', cap); this._blurRafCapTabId = tab.id; this._blurRafCapMs = cap; } catch { /* ignore */ }
    }

    if (changed || !previous) {
      try {
        if (!this.win.contentView.children.includes(tab.view)) this.win.contentView.addChildView(tab.view);
        tab.view.setVisible(true);
      } catch { /* ignore */ }
      this.layout();
      // A brand-new WebContentsView queues focus for when its renderer is ready,
      // which would steal focus back from the omnibox a few milliseconds after a
      // new tab opens. When the omnibox is the intended target, don't focus the view.
      if (!options.focusOmnibox) this.focusActive();
      if (changed) {
        try {
          const extTabId = getExtensionTabId(this, tab);
          broadcastExtensionEvent('tabs.onActivated', { tabId: extTabId, windowId: this.id });
          broadcastExtensionEvent('tabs.onHighlighted', { windowId: this.id, tabIds: [extTabId] });
        } catch { /* ignore */ }
      }
    }

    this.notifyStateNow();
    // Refresh any permission prompt so it only appears on its own tab.
    this.sendPermissionPrompt();
    if (options.focusOmnibox) {
      this.focusShellOmnibox(true);
      // A newly attached WebContentsView can grab native focus milliseconds
      // later, so verify shortly afterwards and take focus back if the user has
      // not started interacting with the page.
      this.scheduleOmniboxFocusReclaim(id);
    } else {
      this._omniboxFocusWanted = false;
    }
    this.scheduleSessionSave();
  }

  closeTab(id, options = {}) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    if (tab.isSplitPartner) {
      // Closing a partner never records it as a closed tab and never
      // steals activation from its host.
      const host = this.tabs.get(tab.splitHostId);
      if (host && host.splitPartnerId === id) host.splitPartnerId = null;
      if (this.splitFocusedId === id) this.splitFocusedId = host ? host.id : null;
      options = { ...options, recordClosed: false };
    } else if (tab.splitPartnerId) {
      // Closing a split host closes its partner with it (the partner close
      // runs first so the host branch below sees a clean tab list).
      const partnerId = tab.splitPartnerId;
      tab.splitPartnerId = null;
      if (this.splitFocusedId === partnerId) this.splitFocusedId = null;
      this.closeTab(partnerId, { recordClosed: false });
    }
    if (this.devtoolsTabId === id) this.closeDockedDevTools();
    const closedHistory = tab.wc ? snapshotNavigationHistory(tab.wc)
      : (tab.discarded && tab.discardedHistory ? sanitizeSessionHistory(tab.discardedHistory, tab.actualUrl || tab.targetUrl) : null);
    if (this.htmlFullscreenTabId === id) this.exitHtmlFullscreenForTab(tab);
    const index = this.tabOrder.indexOf(id);
    const wasActive = this.activeTabId === id;
    const extTabId = getExtensionTabId(this, tab);
    this.tabOrder = this.tabOrder.filter((tabId) => tabId !== id);
    this.tabs.delete(id);
    // The core owns successor selection: its close reply names the tab to
    // activate (null for a background close). JS applies that decision
    // below; the JS-computed successor is only a degraded/desync fallback.
    let rattleClosePromise = null;
    const rattleCloseId = rattleNumericTabId(id);
    if (rattleRunning() && rattleCloseId != null) {
      rattleClosePromise = browserCore.closeTab(rattleCloseId).catch(() => null);
    }
    this.pruneEmptyGroups();
    removeExtensionTabMapping(tab);
    extensionInsertedCss.delete(extTabId);
    clearTabRegisteredScriptState(extTabId);
    try {
      broadcastExtensionEvent('tabs.onRemoved', extTabId, { windowId: this.id, isWindowClosing: this.tabOrder.length === 0 && this.closingWindow });
    } catch { /* ignore */ }
    if (tab.wc) tabRegistry.delete(tab.wc.id);
    if (tab.view) {
      try { this.win.contentView.removeChildView(tab.view); } catch { /* ignore */ }
    }
    if (wasActive) this.activeTabId = null;
    if (tab.wc) {
      cancelPermissionRequests((req) => req.wcId === tab.wc.id);
      cancelDisplayMediaRequests((req) => req.wcId === tab.wc.id);
      try { tab.wc.close(); } catch { /* ignore */ }
    }

    if (options.recordClosed !== false && tab.url && !this.incognito && !urlTools.isInternalUrl(tab.actualUrl)) {
      const entry = { url: tab.url, title: tab.title };
      if (closedHistory) entry.history = closedHistory;
      this.closedTabs.unshift(entry);
      if (this.closedTabs.length > 25) this.closedTabs.length = 25;
    }

    if (this.tabOrder.length === 0) {
      this.scheduleSessionSave();
      if (!this.closingWindow) this.win.close();
      return;
    }
    if (wasActive) {
      const jsSuccessorId = this.tabOrder[Math.min(index, this.tabOrder.length - 1)];
      if (rattleClosePromise) {
        rattleClosePromise.then((res) => {
          if (!controllers.has(this) || this.activeTabId) return;
          if (res && res.removed && res.successor != null) {
            const succ = this.tabs.get(`t${res.successor}`);
            this.activateTab((succ || this.tabs.get(jsSuccessorId) || {}).id || jsSuccessorId, { focusOmnibox: false });
          } else if (this.tabs.has(jsSuccessorId)) {
            console.warn('[core] Rattle close successor missing for tab', id, '— using JS successor');
            this.activateTab(jsSuccessorId, { focusOmnibox: false });
          }
        }).catch(() => {});
        this.notifyState();
      } else {
        this.activateTab(jsSuccessorId, { focusOmnibox: false });
      }
    } else {
      this.notifyStateNow();
    }
    this.scheduleSessionSave();
  }

  // ----- split view -----
  // Chrome's "Open link in split view": the link opens in a second pane of
  // the same window. The partner is a genuine core-owned tab (own Rattle
  // navigation stack) that the strip never shows; the host stays the
  // window's active tab in the core.
  openLinkInSplitView(sourceTab, targetUrl) {
    const url = String(targetUrl || '');
    if (!sourceTab || !/^https?:\/\//i.test(url)) return null;
    const host = sourceTab.isSplitPartner ? this.tabs.get(sourceTab.splitHostId) : sourceTab;
    if (!host || host.id !== this.activeTabId) return null;
    const existing = this.splitPartnerFor(host);
    if (existing) {
      this.splitFocusedId = existing.id;
      this.navigateTab(existing, url);
      this.layout();
      this.notifyState();
      return existing;
    }
    const partner = this.createTab({ url, activate: false, background: false, splitPartnerOf: host.id, blockAudibleAutoplay: true });
    if (!partner) return null;
    host.splitPartnerId = partner.id;
    this.splitFocusedId = partner.id;
    try {
      if (partner.view && this.win && !this.win.isDestroyed() && !this.win.contentView.children.includes(partner.view)) {
        this.win.contentView.addChildView(partner.view);
      }
    } catch { /* ignore */ }
    this.applyTabThrottling();
    this.layout();
    this.notifyState();
    this.scheduleSessionSave();
    if (partner.wc && !partner.wc.isDestroyed()) {
      try { partner.wc.focus(); } catch { /* ignore */ }
    }
    return partner;
  }

  setSplitRatio(ratio) {
    const clamped = Math.min(0.8, Math.max(0.2, Number(ratio)));
    if (!Number.isFinite(clamped) || clamped === this.splitRatio) return;
    this.splitRatio = clamped;
    try {
      if (store && store.data) { store.data.splitRatio = clamped; store.save(); }
    } catch { /* persistence is best-effort */ }
    this.layout();
    this.notifyState();
  }

  closeSplitView() {
    const host = this.activeTab();
    const partner = host ? this.splitPartnerFor(host) : null;
    if (!host || !partner) return false;
    host.splitPartnerId = null;
    this.splitFocusedId = host.id;
    this.closeTab(partner.id, { recordClosed: false });
    this.layout();
    this.notifyState();
    this.scheduleSessionSave();
    this.focusActive();
    return true;
  }

  moveTab(id, toIndex) {
    const order = this.tabOrder;
    const from = order.indexOf(id);
    if (from < 0) return;
    const tab = this.tabs.get(id);
    const pinnedCount = this.pinnedCount();
    let target = Math.max(0, Math.min(Number(toIndex) || 0, order.length - 1));
    if (tab.isPinned) target = Math.min(target, Math.max(0, pinnedCount - 1));
    else target = Math.max(target, pinnedCount);
    order.splice(from, 1);
    order.splice(target, 0, id);
    this.scheduleSessionSave();
    this.notifyState();
    if (from !== target) {
      const nid = rattleNumericTabId(id);
      if (rattleRunning() && nid != null) browserCore.moveTab(nid, target).catch(() => {});
      try {
        broadcastExtensionEvent('tabs.onMoved', {
          tabId: getExtensionTabId(this, tab),
          windowId: this.id,
          fromIndex: from,
          toIndex: target,
        });
      } catch { /* ignore */ }
    }
  }

  // Chrome tab tear-off: move the tab into a brand-new window, preserving
  // its back/forward history. The live view is not carried across windows
  // (Electron views cannot be reparented between BrowserWindows reliably),
  // so the page reloads in the new window with its history stack intact.
  detachTabToNewWindow(id, { allowPinned = false } = {}) {
    const tab = this.tabs.get(id);
    if (!tab || (tab.isPinned && !allowPinned)) return;
    const url = tab.actualUrl || tab.targetUrl || tab.url;
    if (!url) return;
    const history = tab.wc ? snapshotNavigationHistory(tab.wc)
      : (tab.discarded && tab.discardedHistory ? sanitizeSessionHistory(tab.discardedHistory, url) : null);
    const title = tab.title || '';
    createBrowserWindowWithTab({ url, title, history, incognito: this.incognito });
    this.closeTab(id, { recordClosed: false });
  }

  // Chrome cross-window tab drag: move the tab into another existing window
  // (same incognito profile only), preserving its history stack and landing
  // near the dropped x position. Returns false when the move is not allowed.
  transferTabToWindow(id, target, index) {
    const tab = this.tabs.get(id);
    if (!tab || tab.isPinned || !target || target === this) return false;
    if (Boolean(target.incognito) !== Boolean(this.incognito)) return false;
    const url = tab.actualUrl || tab.targetUrl || tab.url;
    if (!url) return false;
    const history = tab.wc ? snapshotNavigationHistory(tab.wc)
      : (tab.discarded && tab.discardedHistory ? sanitizeSessionHistory(tab.discardedHistory, url) : null);
    const targetIndex = Math.max(target.pinnedCount(), Math.min(Number(index) || 0, target.tabOrder.length));
    const created = target.createTab({
      url, title: tab.title || '', history, index: targetIndex, activate: true, focusOmnibox: false,
    });
    if (!created) return false;
    this.closeTab(id, { recordClosed: false });
    return true;
  }

  // Small JPEG thumbnail of a tab's current frame, for the hover card.
  // Internal pages and discarded tabs have no useful frame: return null.
  async captureTabThumbnail(id) {
    const tab = this.tabs.get(id);
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return null;
    const url = tab.actualUrl || tab.targetUrl || tab.url || '';
    if (!/^https?:/i.test(url)) return null;
    const image = await tab.wc.capturePage();
    if (!image || image.isEmpty()) return null;
    const size = image.getSize();
    const resized = size.width > 320 ? image.resize({ width: 320 }) : image;
    const jpeg = resized.toJPEG(70);
    if (jpeg && jpeg.length) return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    return resized.toDataURL();
  }

  // ----- tab groups -----
  // Chrome tab groups: a named, colored run of contiguous tabs. Membership is
  // stored on the tab (tab.groupId); the group map holds the title and color.
  groupIdOf(tab) {
    if (!tab || !tab.groupId || !this.tabGroups.has(tab.groupId)) return -1;
    return tab.groupId;
  }

  groupInfo(tab) {
    const groupId = this.groupIdOf(tab);
    if (groupId < 0) return null;
    const group = this.tabGroups.get(groupId);
    return { id: group.id, title: group.title, color: group.color, collapsed: Boolean(group.collapsed) };
  }

  groupSessionKey(tab) {
    const groupId = this.groupIdOf(tab);
    if (groupId < 0) return null;
    return this.tabGroups.get(groupId).key;
  }

  sessionGroups() {
    const out = [];
    for (const group of this.tabGroups.values()) {
      out.push({ key: group.key, title: group.title, color: group.color, collapsed: Boolean(group.collapsed) });
    }
    return out.slice(0, 24);
  }

  restoreGroupMembership(tab, key, groups) {
    if (typeof key !== 'string' || !Array.isArray(groups)) return;
    const saved = groups.find((group) => group && group.key === key);
    if (!saved) return;
    let group = [...this.tabGroups.values()].find((item) => item.key === key);
    if (!group) {
      group = {
        id: ++this.tabGroupSeq,
        key,
        title: typeof saved.title === 'string' ? saved.title.slice(0, 60) : '',
        color: TAB_GROUP_COLORS.includes(saved.color) ? saved.color : TAB_GROUP_COLORS[0],
        collapsed: Boolean(saved.collapsed),
      };
      this.tabGroups.set(group.id, group);
    }
    tab.groupId = group.id;
    this.gatherGroupTabs(group.id);
  }

  // Keep members contiguous: move each group's tabs next to its first member.
  gatherGroupTabs(groupId) {
    const members = this.tabOrder.filter((id) => {
      const tab = this.tabs.get(id);
      return tab && tab.groupId === groupId;
    });
    if (!members.length) return;
    const first = this.tabOrder.indexOf(members[0]);
    const rest = this.tabOrder.filter((id) => !members.includes(id));
    const insertAt = rest.findIndex((id) => this.tabOrder.indexOf(id) >= first);
    rest.splice(insertAt < 0 ? rest.length : insertAt, 0, ...members);
    this.tabOrder = rest;
    // Sync the gather into the core: members whose position changed get a
    // move_tab to their final index (ascending, so sequential single-tab
    // moves converge on the JS order).
    if (rattleRunning()) {
      for (let pos = 0; pos < rest.length; pos += 1) {
        const memberId = rest[pos];
        if (!members.includes(memberId)) continue;
        const nid = rattleNumericTabId(memberId);
        if (nid != null) browserCore.moveTab(nid, pos).catch(() => {});
      }
    }
  }

  pruneEmptyGroups() {
    const used = new Set();
    for (const tab of this.tabs.values()) if (tab.groupId) used.add(tab.groupId);
    for (const id of [...this.tabGroups.keys()]) if (!used.has(id)) this.tabGroups.delete(id);
  }

  createTabGroup(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.isPinned) return null;
    const group = {
      id: ++this.tabGroupSeq,
      key: `g${Date.now().toString(36)}${this.tabGroupSeq}`,
      title: '',
      color: TAB_GROUP_COLORS[this.tabGroups.size % TAB_GROUP_COLORS.length],
      collapsed: false,
    };
    this.tabGroups.set(group.id, group);
    tab.groupId = group.id;
    this.afterGroupChange();
    return group;
  }

  addTabToGroup(tabId, groupId) {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.isPinned || !this.tabGroups.has(groupId)) return;
    tab.groupId = groupId;
    this.gatherGroupTabs(groupId);
    this.afterGroupChange();
  }

  removeTabFromGroup(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.groupId) return;
    tab.groupId = 0;
    this.afterGroupChange();
  }

  updateTabGroup(groupId, patch = {}) {
    const group = this.tabGroups.get(groupId);
    if (!group) return;
    if (typeof patch.title === 'string') group.title = patch.title.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (TAB_GROUP_COLORS.includes(patch.color)) group.color = patch.color;
    if (typeof patch.collapsed === 'boolean') group.collapsed = patch.collapsed;
    this.afterGroupChange();
  }

  afterGroupChange() {
    this.pruneEmptyGroups();
    this.scheduleSessionSave();
    this.notifyState();
  }

  setPinned(id, pinned) {
    const tab = this.tabs.get(id);
    if (!tab || tab.isPinned === pinned) return;
    tab.isPinned = pinned;
    this.tabOrder = this.tabOrder.filter((tabId) => tabId !== id);
    if (pinned) {
      const at = this.pinnedCount();
      this.tabOrder.splice(at, 0, id);
    } else {
      this.tabOrder.push(id);
    }
    this.scheduleSessionSave();
    this.notifyState();
    try { emitExtensionTabUpdated(this, tab, { pinned: Boolean(pinned) }); } catch { /* ignore */ }
  }

  duplicateTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const index = this.tabOrder.indexOf(id) + 1;
    this.createTab({ url: tab.error ? tab.error.url : tab.actualUrl, index, activate: true, blockAudibleAutoplay: true });
  }

  closeOtherTabs(id) {
    const keep = this.tabs.get(id);
    if (!keep) return;
    for (const otherId of [...this.tabOrder]) {
      if (otherId !== id && !this.tabs.get(otherId).isPinned) this.closeTabSilently(otherId);
    }
    this.activateTab(id, { focusOmnibox: false });
    this.scheduleSessionSave();
  }

  closeTabsToRight(id) {
    const index = this.tabOrder.indexOf(id);
    if (index < 0) return;
    for (const otherId of this.tabOrder.slice(index + 1)) {
      if (!this.tabs.get(otherId).isPinned) this.closeTabSilently(otherId);
    }
    if (!this.tabs.get(this.activeTabId)) this.activateTab(id, { focusOmnibox: false });
    this.scheduleSessionSave();
    this.notifyState();
  }

  closeTabSilently(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    if (this.devtoolsTabId === id) this.closeDockedDevTools();
    if (this.htmlFullscreenTabId === id) this.exitHtmlFullscreenForTab(tab);
    const wasActive = this.activeTabId === id;
    const extTabId = getExtensionTabId(this, tab);
    this.tabOrder = this.tabOrder.filter((tabId) => tabId !== id);
    this.tabs.delete(id);
    // Silent closes are teardown paths whose callers pick the next active
    // tab explicitly; the core still owns the removal itself.
    const rattleCloseId = rattleNumericTabId(id);
    if (rattleRunning() && rattleCloseId != null) {
      browserCore.closeTab(rattleCloseId).catch(() => {});
    }
    this.pruneEmptyGroups();
    removeExtensionTabMapping(tab);
    extensionInsertedCss.delete(extTabId);
    clearTabRegisteredScriptState(extTabId);
    try {
      broadcastExtensionEvent('tabs.onRemoved', extTabId, { windowId: this.id, isWindowClosing: this.tabOrder.length === 0 && this.closingWindow });
    } catch { /* ignore */ }
    if (tab.wc) tabRegistry.delete(tab.wc.id);
    if (tab.view) {
      try { this.win.contentView.removeChildView(tab.view); } catch { /* ignore */ }
    }
    if (wasActive) this.activeTabId = null;
    if (tab.wc) {
      cancelPermissionRequests((req) => req.wcId === tab.wc.id);
      cancelDisplayMediaRequests((req) => req.wcId === tab.wc.id);
      try { tab.wc.close(); } catch { /* ignore */ }
    }
  }

  reopenClosedTab() {
    this.loadClosedTabs();
    const entry = this.closedTabs.shift();
    if (!entry || !entry.url) {
      if (entry) this.scheduleSessionSave();
      return;
    }
    this.createTab({ url: normalizeForLoad(entry.url), activate: true, blockAudibleAutoplay: true, history: entry.history || null });
  }

  cycleTab(direction) {
    // Split partners are not strip tabs, so cycling skips them like Chrome.
    const visible = this.tabOrder.filter((id) => {
      const tab = this.tabs.get(id);
      return tab && !tab.isSplitPartner;
    });
    if (visible.length < 2) return;
    const current = visible.indexOf(this.activeTabId);
    const next = (current + direction + visible.length) % visible.length;
    this.activateTab(visible[next]);
  }

  selectTabByIndex(index) {
    const target = this.tabAt(index);
    if (target) this.activateTab(target.id);
  }

  moveActiveTabBy(delta) {
    // Chrome Ctrl+Shift+PageUp/PageDown: move the active tab one slot.
    // Operates on strip-visible order (split partners excluded) and
    // delegates to moveTab, which clamps the result to the tab's
    // pinned/unpinned segment and syncs the Rattle core.
    const id = this.activeTabId;
    const tab = id && this.tabs.get(id);
    if (!tab || tab.isSplitPartner) return;
    const visible = this.tabOrder.filter((x) => {
      const t = this.tabs.get(x);
      return t && !t.isSplitPartner;
    });
    const vis = visible.indexOf(id);
    if (vis < 0) return;
    const targetVis = Math.max(0, Math.min(visible.length - 1, vis + delta));
    if (targetVis === vis) return;
    const targetId = visible[targetVis];
    const rawIndex = this.tabOrder.indexOf(targetId) + (delta > 0 ? 1 : 0);
    this.moveTab(id, rawIndex);
  }

  // ----- navigation -----

  navigateTab(tab, targetUrl, displayUrl = null) {
    if (!tab) return;
    // Any navigation means the user has left the omnibox (submit, search,
    // suggestion click, in-page link), so cancel any pending Ctrl+T focus
    // reclaim before it can re-focus the input or reopen suggestions.
    this.cancelOmniboxFocusReclaim();
    // Any navigation leaves the omnibox: this matters when a tab page itself
    // starts the navigation (New Tab search, internal page links, openUrl) while
    // the shell still believes its input is focused.
    this.sendToShell({ type: 'ui:blur-omnibox' });
    const target = normalizeForLoad(targetUrl);
    if (/^https?:\/\//i.test(target) && !this.incognito) preconnectForUrl(target);
    if (/^https?:\/\//i.test(target) && !this.safetyBypass.has(target)) {
      const threat = safetyThreatFor(target);
      if (threat) {
        this.showSafetyWarning(tab, target, threat);
        return;
      }
    }
    tab.error = null;
    tab.showingError = false;
    tab.showingSafety = false;
    tab.safety = null;
    if (tab.autoRetryTimer) {
      clearTimeout(tab.autoRetryTimer);
      tab.autoRetryTimer = null;
    }
    tab.autoRetryFor = null;
    tab.autoRetryCount = 0;
    tab.targetUrl = target;
    tab.actualUrl = target;
    tab.url = displayUrl != null ? displayUrl : urlTools.toDisplayUrl(target);
    const token = bumpTabNavToken(tab);
    tab.isLoading = true;
    this.notifyState();
    if (!tab.wc) this.ensureTabView(tab, { initialLoad: false });
    if (!tab.wc) {
      tab.isLoading = false;
      this.notifyState();
      return;
    }
    const wc = tab.wc;
    const loadTarget = () => {
      if (!this.tabs.has(tab.id) || tab.wc !== wc || tab.navToken !== token || wc.isDestroyed()) return;
      // The load itself is relayed into the core by did-start-navigation.
      try {
        const pending = wc.loadURL(target);
        if (pending && typeof pending.catch === 'function') pending.catch(() => { /* did-fail-load handles it */ });
      } catch {
        tab.isLoading = false;
        this.notifyState();
      }
    };
    if (isHeavyExtensionTarget(target) && !heavyExtensionsReady()) {
      runAfterHeavyExtensions('navigation', loadTarget);
      return;
    }
    loadTarget();
  }

  showSafetyWarning(tab, unsafeUrl, threat) {
    if (!tab) return;
    bumpTabNavToken(tab);
    if (!tab.wc) this.ensureTabView(tab, { initialLoad: false });
    this.cancelOmniboxFocusReclaim();
    if (tab === this.activeTab()) this.sendToShell({ type: 'ui:blur-omnibox' });
    tab.error = null;
    tab.showingError = false;
    tab.showingSafety = true;
    tab.safety = { url: unsafeUrl, reason: (threat && threat.reason) || 'phishing', source: (threat && threat.source) || 'feed' };
    const warningUrl = `rattle://safe-browsing/?url=${encodeURIComponent(unsafeUrl)}&reason=${encodeURIComponent(tab.safety.reason)}`;
    tab.targetUrl = warningUrl;
    tab.actualUrl = warningUrl;
    tab.url = unsafeUrl;
    tab.title = 'Security warning';
    rattleSetTitle(tab, tab.title);
    tab.isLoading = true;
    this.notifyState();
    if (tab.wc) {
      // The warning-page navigation is relayed by did-start-navigation.
      try {
        tab.wc.loadURL(warningUrl).catch(() => {
          if (this.tabs.has(tab.id)) {
            tab.isLoading = false;
            this.notifyState();
          }
        });
      } catch {
        tab.isLoading = false;
        this.notifyState();
      }
    }
  }

  navigateTabResolved(tab, resolution) {
    this.navigateTab(tab, resolution.url, resolution.displayUrl);
  }

  navigateActiveInput(input) {
    const tab = this.activePaneTab();
    if (!tab) return;
    // Typing a URL/search in the omnibox is a deliberate user navigation, so
    // the Chrome media-engagement rules apply to the destination again.
    tab.blockAudibleAutoplay = false;
    this.navigateTabResolved(tab, resolveInput(input));
  }

  goBack() {
    const tab = this.activePaneTab();
    if (tab && tab.wc && tab.canGoBack) {
      bumpTabNavToken(tab);
      rattleExpectBackForward(tab);
      tab.wc.navigationHistory.goBack();
      const nid = rattleNumericTabId(tab);
      if (rattleRunning() && nid != null) {
        browserCore.goBack(nid).then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
      }
    }
  }

  goForward() {
    const tab = this.activePaneTab();
    if (tab && tab.wc && tab.canGoForward) {
      bumpTabNavToken(tab);
      rattleExpectBackForward(tab);
      tab.wc.navigationHistory.goForward();
      const nid = rattleNumericTabId(tab);
      if (rattleRunning() && nid != null) {
        browserCore.goForward(nid).then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
      }
    }
  }

  reloadTab(tab, ignoreCache = false) {
    if (!tab) return;
    if (tab.error) {
      this.navigateTab(tab, tab.error.url || 'rattle://newtab/', tab.error.url);
      return;
    }
    if (!tab.wc) {
      this.ensureTabView(tab, { initialLoad: true });
      this.notifyState();
      return;
    }
    bumpTabNavToken(tab);
    if (ignoreCache) tab.wc.reloadIgnoringCache();
    else tab.wc.reload();
  }

  stopLoading() {
    const tab = this.activePaneTab();
    if (!tab) return;
    // Cancel any deferred navigation still waiting on extension restore.
    bumpTabNavToken(tab);
    tab.isLoading = false;
    if (tab.wc) {
      try { tab.wc.stop(); } catch { /* ignore */ }
    }
    this.notifyState();
  }

  syncNav(tab) {
    if (!tab) return;
    if (rattleRunning()) {
      // The core's stack is authoritative for back/forward availability;
      // Chromium is read only when the core is unavailable (degraded mode).
      const nid = rattleNumericTabId(tab);
      if (nid != null) {
        browserCore.tabStateParsed(nid)
          .then((st) => this._applyRattleTabState(tab, st))
          .catch(() => {});
        return;
      }
    }
    if (!tab.wc) {
      tab.canGoBack = false;
      tab.canGoForward = false;
      return;
    }
    try {
      tab.canGoBack = tab.wc.navigationHistory.canGoBack();
      tab.canGoForward = tab.wc.navigationHistory.canGoForward();
    } catch {
      tab.canGoBack = false;
      tab.canGoForward = false;
    }
  }

  currentUrlFor(tab) {
    if (tab.error && tab.error.url) return tab.error.url;
    return tab.actualUrl;
  }

  toggleBookmark() {
    const tab = this.activeTab();
    if (!tab) return;
    const url = tab.error ? tab.error.url : tab.actualUrl;
    if (!/^(https?:|file:)/i.test(url)) return;
    const finishToggle = () => { this.notifyState(); broadcastInternalData(); };
    const bookmarkTitle = () => {
      let title = tab.title && tab.title !== url ? tab.title : hostOf(url);
      try {
        const pasted = title;
        title = (pasted || '').trim() || hostOf(url);
      } catch { /* ignore */ }
      return title;
    };
    const legacyToggle = () => {
      const existing = store.findBookmark(url);
      if (existing) {
        store.removeBookmark(existing.id);
      } else {
        store.addBookmark({ url, title: bookmarkTitle() });
        if (!this.incognito) ensureSiteFavicon(url);
        this.sendToShell({ type: 'ui:toast', text: 'Bookmark added' });
      }
      finishToggle();
    };
    if (rattleRunning()) {
      // The core decides membership; the store is updated from its answer.
      browserCore.removeBookmark(url).then(async (res) => {
        if (res === 'ok') {
          const existing = store.findBookmark(url);
          if (existing) store.removeBookmark(existing.id);
          finishToggle();
        } else {
          const title = bookmarkTitle();
          try { await browserCore.addBookmark(url, title); } catch { /* projection still updated below */ }
          store.addBookmark({ url, title });
          if (!this.incognito) ensureSiteFavicon(url);
          this.sendToShell({ type: 'ui:toast', text: 'Bookmark added' });
          finishToggle();
        }
      }).catch(() => legacyToggle());
      return;
    }
    legacyToggle();
  }

  addActiveTabToReadingList() {
    const tab = this.activeTab();
    if (!tab) return;
    const url = tab.error ? tab.error.url : tab.actualUrl;
    if (!/^(https?:|file:)/i.test(url)) return;
    const title = (tab.title && tab.title !== url ? tab.title : hostOf(url)).trim() || hostOf(url);
    store.addReadingListItem({ url, title });
    if (!this.incognito) ensureSiteFavicon(url);
    this.sendToShell({ type: 'ui:toast', text: 'Added to reading list' });
    this.notifyState();
    broadcastInternalData();
  }

  bookmarkAllTabs() {
    const pending = [];
    let count = 0;
    const finish = () => {
      this.notifyState();
      broadcastInternalData();
      this.sendToShell({ type: 'ui:toast', text: count ? `${count} tab${count === 1 ? '' : 's'} bookmarked` : 'All tabs already bookmarked' });
    };
    for (const id of this.tabOrder) {
      const tab = this.tabs.get(id);
      if (!tab) continue;
      const url = tab.error ? tab.error.url : tab.actualUrl;
      if (!/^https?:\/\//i.test(url)) continue;
      const title = tab.title || hostOf(url);
      if (rattleRunning()) {
        // Core-first: only core-confirmed adds enter the projection/count.
        pending.push(browserCore.addBookmark(url, title).then((res) => {
          if (res === 'ok') {
            store.addBookmark({ url, title });
            if (!this.incognito) ensureSiteFavicon(url);
            count += 1;
          } else if (!store.findBookmark(url)) {
            store.addBookmark({ url, title }); // core already has it; converge the projection
          }
        }).catch(() => {}));
      } else if (!store.findBookmark(url)) {
        store.addBookmark({ url, title });
        if (!this.incognito) ensureSiteFavicon(url);
        count += 1;
      }
    }
    if (pending.length) Promise.all(pending).then(finish).catch(finish);
    else finish();
  }

  // ----- zoom -----

  setZoom(tab, value) {
    if (!tab) return;
    const zoom = Math.max(0.25, Math.min(5, Math.round(value * 100) / 100));
    tab.zoom = zoom;
    if (tab.wc) tab.wc.setZoomFactor(zoom);
    // Remember the zoom for this site, as Chrome does. Internal pages and
    // incognito windows are never persisted.
    if (!this.incognito) {
      const key = zoomKeyFor(this.currentUrlFor(tab) || tab.actualUrl);
      if (key) store.setZoom(key, zoom);
    }
    this.notifyState();
  }

  zoomBy(delta) {
    const tab = this.activeTab();
    if (!tab) return;
    this.setZoom(tab, tab.zoom + delta);
  }

  resetZoom() {
    const tab = this.activeTab();
    if (tab) this.setZoom(tab, 1);
  }

  // ----- page translation -----

  resetTranslationState(tab) {
    tab.translatedLang = null;
  }

  async runTranslate(tab, lang) {
    if (!tab || !getTranslateTools().isSupportedLanguage(lang)) return;
    const url = this.currentUrlFor(tab);
    if (!/^https?:\/\//i.test(url) || !tab.wc) {
      this.sendToShell({ type: 'ui:translate-state', state: { status: 'error', message: 'This page can’t be translated.' } });
      return;
    }
    if (tab.translateBusy) return;
    tab.translateBusy = true;
    this.sendToShell({ type: 'ui:translate-state', state: { status: 'working', lang } });
    try {
      const extractScript = `(() => {
        if (!document.body) return [];
        const existing = window.__rattleTranslation;
        if (existing && existing.translated && Array.isArray(existing.nodes)) {
          for (let i = 0; i < existing.nodes.length; i++) {
            if (existing.nodes[i] && existing.originals[i] != null) existing.nodes[i].nodeValue = existing.originals[i];
          }
        }
        const SKIP = 'script,style,noscript,textarea,code,pre,kbd,samp,svg,canvas,iframe,[translate="no"],.notranslate';
        // Same-origin iframes are walked too (Chrome translates embedded
        // frames); cross-origin frames expose no contentDocument and are
        // skipped. Node references stay valid across documents, so the
        // apply/restore passes need no per-frame handling.
        const docs = [];
        const collectDocs = (doc, depth) => {
          if (!doc || !doc.body || docs.length >= 16) return;
          docs.push(doc);
          if (depth >= 3) return;
          let frames = [];
          try { frames = doc.querySelectorAll('iframe,frame'); } catch { return; }
          for (const frame of frames) {
            let child = null;
            try { child = frame.contentDocument; } catch { child = null; }
            if (child) collectDocs(child, depth + 1);
          }
        };
        collectDocs(document, 0);
        const nodes = [];
        const originals = [];
        for (const doc of docs) {
          if (nodes.length >= 80) break;
          const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
              const parent = node.parentElement;
              if (!parent || parent.closest(SKIP)) return NodeFilter.FILTER_REJECT;
              const value = node.nodeValue || '';
              const trimmed = value.trim();
              if (!trimmed || trimmed.length > 4000) return NodeFilter.FILTER_REJECT;
              return NodeFilter.FILTER_ACCEPT;
            }
          });
          while (walker.nextNode() && nodes.length < 80) {
            nodes.push(walker.currentNode);
            originals.push(walker.currentNode.nodeValue);
          }
        }
        window.__rattleTranslation = { nodes, originals, translated: false };
        return originals;
      })()`;
      const originals = await tab.wc.executeJavaScript(extractScript);
      if (!Array.isArray(originals) || originals.length === 0) {
        throw new Error('No translatable text was found on this page.');
      }
      const translated = await getTranslateTools().translateTexts(originals, lang, {
        concurrency: 6,
        timeoutMs: 10000,
        userAgent: userAgentForSession(),
      });
      const applyScript = `(() => {
        const state = window.__rattleTranslation;
        if (!state || !Array.isArray(state.nodes)) return 0;
        const out = ${JSON.stringify(translated)};
        let count = 0;
        for (let i = 0; i < state.nodes.length && i < out.length; i++) {
          const node = state.nodes[i];
          if (node && typeof out[i] === 'string' && out[i].trim()) {
            node.nodeValue = out[i];
            count += 1;
          }
        }
        state.translated = count > 0;
        return count;
      })()`;
      const changed = await tab.wc.executeJavaScript(applyScript);
      if (!changed) throw new Error('The page text could not be replaced.');
      tab.translatedLang = lang;
      this.sendToShell({
        type: 'ui:translate-state',
        state: { status: 'translated', lang, language: getTranslateTools().languageName(lang) },
      });
      this.notifyState();
    } catch (error) {
      tab.translatedLang = null;
      this.sendToShell({
        type: 'ui:translate-state',
        state: { status: 'error', message: error && error.message ? error.message : 'Translation failed.' },
      });
    } finally {
      tab.translateBusy = false;
    }
  }

  async restoreTranslation(tab) {
    if (!tab || !tab.wc) return;
    try {
      await tab.wc.executeJavaScript(`(() => {
        const state = window.__rattleTranslation;
        if (!state || !Array.isArray(state.nodes)) return false;
        for (let i = 0; i < state.nodes.length; i++) {
          if (state.nodes[i] && state.originals[i] != null) state.nodes[i].nodeValue = state.originals[i];
        }
        state.translated = false;
        return true;
      })()`, true);
    } catch { /* page may have navigated away */ }
    tab.translatedLang = null;
    this.sendToShell({ type: 'ui:translate-state', state: { status: 'idle' } });
    this.notifyState();
  }

  // ----- downloads -----

  registerDownload(base) {
    if (this.incognito) {
      const record = {
        id: `d-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`,
        filename: base.filename || 'download',
        url: base.url || '',
        finalUrl: base.finalUrl || base.url || '',
        mime: base.mime || '',
        canResume: Boolean(base.canResume),
        byExtensionId: base.byExtensionId || '',
        byExtensionName: base.byExtensionName || '',
        path: base.path || '',
        state: 'progressing',
        totalBytes: base.totalBytes || 0,
        receivedBytes: 0,
        startTime: Date.now(),
        endTime: 0,
        paused: false,
        danger: Boolean(base.danger),
        dangerAccepted: Boolean(base.dangerAccepted),
      };
      this.incognitoDownloads.unshift(record);
      this.notifyState();
      return record;
    }
    const record = store.addDownload(base);
    this.notifyState();
    broadcastInternalData();
    emitExtensionDownloadCreated(record);
    return record;
  }

  updateDownload(id, patch) {
    let before = null;
    if (this.incognito) {
      const item = this.incognitoDownloads.find((entry) => entry.id === id);
      if (item) Object.assign(item, patch);
    } else {
      const existing = store.data.downloads.find((entry) => entry.id === id);
      if (existing) before = { ...existing };
      store.updateDownload(id, patch);
      if (before) emitExtensionDownloadChanged(before, patch);
    }
    this.notifyState();
    const finalState = Boolean(patch && (patch.state === 'completed' || patch.state === 'blocked' || patch.state === 'cancelled' || patch.state === 'interrupted'));
    broadcastInternalData(finalState ? 20 : 150);
  }

  allDownloads() {
    return this.incognito ? this.incognitoDownloads : store.data.downloads;
  }

  async downloadAction(action, payload) {
    if (action === 'clear') {
      if (this.incognito) {
        const cleared = this.incognitoDownloads.filter((entry) => entry.state !== 'progressing');
        this.incognitoDownloads = this.incognitoDownloads.filter((entry) => entry.state === 'progressing');
        for (const entry of cleared) forgetExtensionDownloadId(entry.id);
      } else {
        for (const entry of store.data.downloads) {
          if (entry.state !== 'progressing') {
            emitExtensionDownloadErased(entry);
            forgetExtensionDownloadId(entry.id);
          }
        }
        store.clearDownloads();
      }
      this.notifyState();
      broadcastInternalData();
      return;
    }

    const record = this.allDownloads().find((entry) => entry.id === payload.id);
    const liveItem = activeDownloadItems.get(payload.id);
    if (action === 'pause' && liveItem) {
      if (liveItem.canPause()) liveItem.pause();
    } else if (action === 'resume' && liveItem) {
      if (liveItem.canResume()) liveItem.resume();
    } else if ((action === 'cancel' || action === 'remove') && liveItem) {
      // Removing an in-progress entry must also stop the underlying download.
      try { liveItem.cancel(); } catch { /* item may already be finished */ }
      activeDownloadItems.delete(payload.id);
    }
    if (!record) return;
    if (action === 'open') {
      if (record.path && fs.existsSync(record.path)) {
        const error = await shell.openPath(record.path);
        if (error) console.warn('[downloads] open failed:', error);
      }
    } else if (action === 'show') {
      if (record.path && fs.existsSync(record.path)) shell.showItemInFolder(record.path);
    } else if (action === 'remove') {
      if (this.incognito) this.incognitoDownloads = this.incognitoDownloads.filter((entry) => entry.id !== payload.id);
      else {
        emitExtensionDownloadErased(record);
        store.removeDownload(payload.id);
      }
      forgetExtensionDownloadId(payload.id);
    }
    this.notifyState();
    broadcastInternalData();
  }

  // ----- tab events -----

  wireTab(tab) {
    const wc = tab.wc;

    wc.on('dom-ready', () => {
    // tab-preload.js already injects the Chrome identity into the main world
    // before any page script runs; only re-run it here when that bridge was
    // unavailable (or for http(s) iframes, which have no preload).
    const tDom = HITCH_DEBUG ? performance.now() : 0;
    const needsMainFrame = Boolean(tab.needsCompatInject);
    tab.needsCompatInject = false;
    injectChromeCompatIdentity(wc, { skipMainFrame: !needsMainFrame });
    if (HITCH_DEBUG) hitchLog('dom-ready', { ms: Math.round(performance.now() - tDom), url: String(wc.getURL() || '').slice(0, 70) });
  });

    wc.on('enter-html-full-screen', () => { this.enterHtmlFullscreen(tab); });
    wc.on('leave-html-full-screen', () => { this.leaveHtmlFullscreen(tab); });

    wc.on('page-title-updated', (_event, title) => {
      if (!title) return;
      tab.title = title;
      rattleSetTitle(tab, title);
      if (!tab.showingError && !this.incognito) {
        store.updateHistoryTitle(this.currentUrlFor(tab), title);
        if (rattleRunning()) browserCore.renameHistory(this.currentUrlFor(tab), title).catch(() => {});
      }
      this.notifyState();
      emitExtensionTabUpdated(this, tab, { title });
    });

    wc.on('page-favicon-updated', (_event, favicons) => {
      const list = (favicons || []).filter((item) => /^(https?:|data:)/i.test(item)
        && !(/^data:/i.test(item) && item.length > 4096));
      const favicon = list[0] || '';
      if (favicon && favicon.length <= 4096 && favicon !== tab.favicon) {
        tab.favicon = favicon;
        this.scheduleSessionSave();
        this.notifyState();
        emitExtensionTabUpdated(this, tab, { favIconUrl: favicon });
      }
      // Cache the site's real icon for history, bookmarks and shortcuts.
      if (!this.incognito) {
        const pageUrl = this.currentUrlFor(tab) || tab.actualUrl;
        for (const candidate of list.slice(0, 2)) {
          cacheFaviconFromPage(pageUrl, candidate);
        }
      }
    });

    wc.on('did-finish-load', () => {
      tab._reduceMotionKey = null; // inserted CSS does not survive navigation
      this._applyReduceMotion(tab);
      if (HITCH_DEBUG) hitchLog('did-finish-load', { url: String(wc.getURL() || '').slice(0, 70) });
    });

    wc.on('did-start-loading', () => {
      const tStart = HITCH_DEBUG ? performance.now() : 0;
      tab.isLoading = true;
      this.notifyState();
      emitExtensionTabUpdated(this, tab, { status: 'loading' });
      if (HITCH_DEBUG) {
        const ms = performance.now() - tStart;
        if (ms >= 4) hitchLog('did-start-loading', { ms: Math.round(ms), url: String(wc.getURL() || '').slice(0, 70) });
      }
    });

    wc.on('did-stop-loading', () => {
      const tStop = HITCH_DEBUG ? performance.now() : 0;
      if (HITCH_DEBUG) hitchLog('did-stop-start', { url: String(wc.getURL() || '').slice(0, 70) });
      tab.isLoading = false;
      const rattleStopId = rattleNumericTabId(tab);
      if (rattleRunning() && rattleStopId != null) {
        browserCore.finishLoad(rattleStopId).then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
      }
      this.syncNav(tab);
      this.notifyState();
      const tEmit0 = HITCH_DEBUG ? performance.now() : 0;
      emitExtensionTabUpdated(this, tab, { status: 'complete' });
      if (HITCH_DEBUG) {
        const tEmit1 = performance.now();
        const base = tEmit1 - tStop;
        const emit = tEmit1 - tEmit0;
        if (base >= 4 || emit >= 4) hitchLog('did-stop-loading', { base: Math.round(base), emit: Math.round(emit), url: String(tab.actualUrl || tab.targetUrl || '').slice(0, 80) });
      }
      if (/^https?:\/\//i.test(String(tab.actualUrl || tab.targetUrl || '')) && extensionRegisteredScripts.size) {
        try {
          const url = wc.getURL();
          if (/^https?:\/\//i.test(url)) {
            injectRegisteredContentScripts(this, tab, url, 'end').catch(() => {});
            const tabKey = getExtensionTabId(this, tab);
            const timerKey = `${tabKey}|idle|${url}`;
            // A repeated did-stop-loading event replaces, rather than stacks,
            // the pending idle injection for this tab.
            for (const [key, timer] of [...extensionScriptInjectTimers]) {
              if (key.startsWith(`${tabKey}|`)) {
                clearTimeout(timer);
                extensionScriptInjectTimers.delete(key);
              }
            }
            const idleTimer = setTimeout(() => {
              if (extensionScriptInjectTimers.get(timerKey) !== idleTimer) return;
              extensionScriptInjectTimers.delete(timerKey);
              if (!this.tabs.has(tab.id) || tab.wc !== wc || wc.isDestroyed()) return;
              try { if (wc.getURL() !== url) return; } catch { return; }
              injectRegisteredContentScripts(this, tab, url, 'idle').catch(() => {});
            }, 350);
            if (idleTimer.unref) idleTimer.unref();
            extensionScriptInjectTimers.set(timerKey, idleTimer);
          }
        } catch { /* page went away */ }
      }
      if (!this.incognito) {
        try {
          const currentUrl = wc.getURL();
          if (/^https:\/\/([^/]+\.)?google\.com(?=[:/]|$)/i.test(currentUrl)) {
            scheduleGoogleAccountRefresh(600);
          }
        } catch { /* page went away */ }
      }
      if (HITCH_DEBUG && performance.now() - tStop >= 8) hitchLog('did-stop-total', { ms: Math.round(performance.now() - tStop) });
    });

    wc.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (HITCH_DEBUG && isMainFrame && !isInPlace) hitchLog('did-start-navigation', { url: String(url || '').slice(0, 70) });
      if (isMainFrame && !isInPlace) {
        // A new document replaces the old one; drop per-URL injection keys and
        // pending idle timers from the page that is going away.
        clearTabRegisteredScriptState(getExtensionTabId(this, tab));
        cancelHeavyExtensionsIdleLoad();
        // The core owns the navigation stack: relay this navigation into it
        // exactly once. Back/forward traversals (flagged by goBack/goForward)
        // move the core index instead of pushing a new entry.
        if (tab._rattleExpectBackForward) {
          tab._rattleExpectBackForward = false;
        } else {
          this._rattleRelayNavigate(tab, url);
        }
        tab.isLoading = true;
        this.syncNav(tab);
        this.notifyState();
        emitExtensionTabUpdated(this, tab, { status: 'loading', url: String(url || '') });
      }
    });

    wc.on('did-redirect-navigation', (_event, url, isInPlace, isMainFrame) => {
      // A server redirect rewrites the pending entry; it must not push a
      // second one. (Subframe redirects are not tab navigations.)
      if (isMainFrame && !isInPlace) this._rattleRelayReplace(tab, url);
    });

    wc.on('did-navigate', (_event, url) => {
      const tNav = HITCH_DEBUG ? performance.now() : 0;
      if (HITCH_DEBUG) hitchLog('did-navigate', { url: String(url || '').slice(0, 70) });
      // A navigation invalidates any permission chip raised by this tab's old page.
      cancelPermissionRequests((req) => req.wcId === wc.id);
      cancelDisplayMediaRequests((req) => req.wcId === wc.id);
      if (/^rattle:\/\/safe-browsing\//i.test(url)) {
        tab.showingSafety = true;
        tab.showingError = false;
        tab.error = null;
        tab.actualUrl = url;
        tab.targetUrl = url;
        tab.isLoading = false;
        tab.translatedLang = null;
        this.syncNav(tab);
        this.notifyState();
        emitExtensionTabUpdated(this, tab, { url });
        return;
      }
      if (/^rattle:\/\/error\//i.test(url)) {
        tab.showingError = true;
        tab.actualUrl = url;
        tab.isLoading = false;
        this.syncNav(tab);
        this.notifyState();
        emitExtensionTabUpdated(this, tab, { url });
        return;
      }
      tab.showingError = false;
      tab.error = null;
      tab.showingSafety = false;
      tab.safety = null;
      tab.autoRetryFor = null;
      tab.autoRetryCount = 0;
      if (tab.autoRetryTimer) {
        clearTimeout(tab.autoRetryTimer);
        tab.autoRetryTimer = null;
      }
      tab.targetUrl = url;
      tab.actualUrl = url;
      tab.url = urlTools.toDisplayUrl(url);
      if (urlTools.isInternalUrl(url)) {
        tab.title = urlTools.internalTitle(url) || 'Untitled';
        rattleSetTitle(tab, tab.title);
        tab.favicon = '';
      }
      // Apply the remembered per-site zoom, falling back to the default zoom.
      const savedZoom = zoomForUrl(url, 1, !this.incognito);
      tab.zoom = savedZoom;
      try { wc.setZoomFactor(savedZoom); } catch { /* ignore */ }
      tab.isLoading = false;
      tab.translatedLang = null;
      if (/^https?:\/\//i.test(url)) clearTabRegisteredScriptState(getExtensionTabId(this, tab));
      if (tab === this.activeTab()) {
        this.sendToShell({ type: 'ui:translate-state', state: { status: 'idle' } });
      }
      this.syncNav(tab);
      if (this.findOpen) this.closeFind({ refocus: false });
      this.recordVisit(tab);
      this.scheduleSessionSave();
      this.notifyState();
      emitExtensionTabUpdated(this, tab, { url });
      // Registered content scripts (chrome.scripting.registerContentScripts)
      // are injected by the main process because Electron's extension runtime
      // does not apply them.
      if (/^https?:\/\//i.test(url) && extensionRegisteredScripts.size) {
        injectRegisteredContentScripts(this, tab, url, 'start').catch(() => {});
      }
    });

    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame || tab.showingError) return;
      tab.targetUrl = url;
      tab.actualUrl = url;
      tab.url = urlTools.toDisplayUrl(url);
      // Same-document navigations (pushState, anchor) are new core entries.
      // Known divergence: history.replaceState also lands here and pushes
      // where Chromium replaced — entry count can exceed Chromium's, but
      // the current URL/index (what restore and back/forward use) stay right.
      this._rattleRelayNavigate(tab, url);
      this.syncNav(tab);
      if (!this.incognito && /^https?:\/\//i.test(url)) {
        store.updateHistoryTitle(url, tab.title);
        if (rattleRunning()) browserCore.renameHistory(url, tab.title).catch(() => {});
      }
      this.scheduleSessionSave();
      this.notifyState();
      emitExtensionTabUpdated(this, tab, { url });
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      if (errorCode === -3) {
        // ERR_ABORTED: a newer navigation owns the loading state; but if this
        // tab was aborted without a replacement and the webContents stopped,
        // clear the spinner instead of leaving it stuck forever.
        const abortToken = tab.navToken;
        const abortTimer = setTimeout(() => {
          if (!this.tabs.has(tab.id) || tab.wc !== wc || wc.isDestroyed()) return;
          if (tab.navToken !== abortToken || !tab.isLoading) return;
          try { if (wc.isLoading()) return; } catch { /* ignore */ }
          tab.isLoading = false;
          this.notifyState();
        }, 250);
        if (abortTimer.unref) abortTimer.unref();
        return;
      }
      if (/^rattle:\/\/(?:error|safe-browsing)\//i.test(validatedURL || '')) return;
      // Prefer the URL Chromium actually failed to load. A page-initiated
      // navigation (link click, redirect, CDP navigate) fails before
      // did-navigate updates tab.url, so tab.url can still be the previous
      // page; retrying/showing that URL would silently bounce the user back
      // instead of retrying the destination.
      const failedUrl = /^https?:\/\//i.test(validatedURL || '')
        ? validatedURL
        : (tab.url && !/^chrome:\/\//i.test(tab.url) && !/^rattle:\/\//i.test(tab.url)
          ? tab.url
          : (validatedURL || tab.url || ''));
      // Wi-Fi / Ethernet hiccups and packet loss often surface as a transient
      // DNS, connection or network-change failure. Retry with a short backoff
      // (0.7 s, 1.5 s, 3 s) before showing the error page so a brief dropout
      // recovers on its own without a manual reload; a fresh navigation resets
      // the counter.
      if (TRANSIENT_NET_ERROR_CODES.has(errorCode) && /^https?:\/\//i.test(failedUrl)) {
        if (tab.autoRetryFor === failedUrl) {
          tab.autoRetryCount = (tab.autoRetryCount || 0) + 1;
        } else {
          tab.autoRetryFor = failedUrl;
          tab.autoRetryCount = 0;
        }
        if (tab.autoRetryCount < TRANSIENT_RETRY_DELAYS_MS.length) {
          const delay = TRANSIENT_RETRY_DELAYS_MS[tab.autoRetryCount];
          tab.isLoading = true;
          tab.url = failedUrl;
          tab.targetUrl = failedUrl;
          this.syncNav(tab);
          this.notifyState();
          if (tab.autoRetryTimer) clearTimeout(tab.autoRetryTimer);
          tab.autoRetryTimer = setTimeout(() => {
            tab.autoRetryTimer = null;
            if (!this.tabs.has(tab.id) || tab.wc !== wc) return;
            if (tab.url !== failedUrl && tab.targetUrl !== failedUrl) return;
            try { wc.loadURL(failedUrl).catch(() => {}); } catch { /* tab closed */ }
          }, delay);
          if (tab.autoRetryTimer.unref) tab.autoRetryTimer.unref();
          return;
        }
      }
      tab.isLoading = false;
      tab.error = { code: errorCode, description: errorDescription || 'ERR_FAILED', url: failedUrl };
      tab.showingError = true;
      tab.url = failedUrl;
      const errorUrl = formatErrorUrl(tab.error);
      tab.actualUrl = errorUrl;
      tab.targetUrl = errorUrl;
      tab.title = hostOf(failedUrl) || 'Problem loading page';
      rattleSetTitle(tab, tab.title);
      this.syncNav(tab);
      this.notifyState();
      setImmediate(() => {
        if (this.tabs.has(tab.id) && tab.wc === wc) wc.loadURL(errorUrl).catch(() => {});
      });
    });

    wc.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit') return;
      const failedUrl = tab.url;
      tab.error = { code: 'ERR_RENDERER_GONE', description: `Renderer process ${details.reason}`, url: failedUrl };
      tab.showingError = true;
      tab.isLoading = false;
      tab.actualUrl = formatErrorUrl(tab.error);
      tab.title = hostOf(failedUrl) || 'Problem loading page';
      rattleSetTitle(tab, tab.title);
      this.notifyState();
      wc.loadURL(tab.actualUrl).catch(() => {});
    });

    wc.on('destroyed', () => {
      cancelPermissionRequests((req) => req.wcId === wc.id);
      cancelDisplayMediaRequests((req) => req.wcId === wc.id);
      activeScreenShares.delete(wc.id);
    });

    wc.on('found-in-page', (_event, result) => {
      this.findResult = {
        matches: result.matches || 0,
        active: result.activeMatchOrdinal || 0,
      };
      this.sendToFindView({ type: 'ui:find-result', result: this.findResult });
    });

    wc.on('zoom-changed', (_event, zoomDirection) => {
      if (!tab.wc) return;
      this.setZoom(tab, (tab.zoom || 1) + (zoomDirection === 'in' ? 0.1 : -0.1));
    });

    wc.on('media-started-playing', () => {
      tab.isAudible = true;
      this.notifyState();
    });
    wc.on('media-paused', () => {
      tab.isAudible = false;
      this.notifyState();
    });

    wc.setWindowOpenHandler(({ url, disposition, features }) => {
      // Remote web content may open other web URLs, but never local files or
      // privileged rattle:// pages. Only local pages can open those.
      if (!isAllowedUrlFrom(tab.actualUrl, url)) return { action: 'deny' };
      const target = normalizeForLoad(url);
      if (!/^https?:/i.test(target)) {
        const background = disposition === 'background-tab';
        this.createTab({ url: target, activate: !background, background, blockAudibleAutoplay: true });
        return { action: 'deny' };
      }
      if (isPopupWindowRequest(disposition, features)) {
        return { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(this, features) };
      }
      const background = disposition === 'background-tab';
      this.createTab({ url: target, activate: !background, background, blockAudibleAutoplay: true });
      return { action: 'deny' };
    });
    wc.on('did-create-window', (childWindow) => this.registerPopupWindow(childWindow));

    wc.on('will-navigate', (event, url) => {
      if (!isAllowedUrlFrom(tab.actualUrl, url)) {
        event.preventDefault();
        return;
      }
      if (this.tabs.has(tab.id) && !this.safetyBypass.has(url)) {
        const threat = safetyThreatFor(url);
        if (threat) {
          event.preventDefault();
          setImmediate(() => {
            if (this.tabs.has(tab.id)) this.showSafetyWarning(tab, url, threat);
          });
          return;
        }
      }
      if (isHeavyExtensionTarget(url) && !heavyExtensionsReady()) {
        event.preventDefault();
        const token = bumpTabNavToken(tab);
        const target = normalizeForLoad(url);
        runAfterHeavyExtensions('navigation', () => {
          if (!this.tabs.has(tab.id) || tab.wc !== wc || tab.navToken !== token || wc.isDestroyed()) return;
          tab.error = null;
          tab.showingError = false;
          tab.showingSafety = false;
          tab.safety = null;
          tab.targetUrl = target;
          tab.actualUrl = target;
          tab.url = urlTools.toDisplayUrl(target);
          tab.isLoading = true;
          this.notifyState();
          try {
            const pending = wc.loadURL(target);
            if (pending && typeof pending.catch === 'function') pending.catch(() => { /* did-fail-load handles it */ });
          } catch {
            tab.isLoading = false;
            this.notifyState();
          }
        });
      }
    });

    // Server-side redirects do not emit will-navigate; apply the same allowlist
    // so a remote page cannot redirect to file: or rattle:, and check redirects
    // against the Safe Browsing blocklist too.
    wc.on('will-redirect', (event, url) => {
      if (!isAllowedUrlFrom(tab.actualUrl, url)) {
        event.preventDefault();
        return;
      }
      if (this.tabs.has(tab.id) && !this.safetyBypass.has(url)) {
        const threat = safetyThreatFor(url);
        if (threat) {
          event.preventDefault();
          setImmediate(() => {
            if (this.tabs.has(tab.id)) this.showSafetyWarning(tab, url, threat);
          });
        }
      }
    });

    wc.on('context-menu', (_event, params) => {
      this.showPageContextMenu(tab, params);
    });

    wc.on('before-input-event', (event, input) => {
      // Any real keyboard input aimed at the page means the user is interacting
      // with the page; stop trying to reclaim focus to the omnibox.
      if (input && input.type === 'keyDown') this.cancelOmniboxFocusReclaim();
      this.handleShortcutInput(event, input, 'tab');
    });

    wc.on('focus', () => {
      // Clicking a split pane makes it the pane the toolbar acts on. Only
      // track this while split view is actually open on the active tab —
      // ordinary page focus must not manufacture a stale pane focus.
      const host = this.activeTab();
      if (host && this.splitPartnerFor(host) && (tab.id === host.id || tab.id === host.splitPartnerId)) {
        this.splitFocusedId = tab.id;
      }
      this.notifyState();
    });
  }

  recordVisit(tab) {
    if (this.incognito) return;
    const url = tab.actualUrl;
    if (!/^https?:\/\//i.test(url)) return;
    const title = tab.title && tab.title !== url ? tab.title : hostOf(url);
    // The core records first (its pipe write is synchronous, so the command
    // is queued before the projection update runs); the store persists the
    // projection of the core's record.
    if (rattleRunning()) browserCore.recordHistory(url, title).catch(() => {});
    store.addHistory(url, title);
  }

  downloadUrlWithPrompt(tab, url) {
    const target = String(url || '');
    if (!tab || !tab.wc || tab.wc.isDestroyed() || !/^https?:\/\//i.test(target)) return;
    this.forceSaveDialogUrls.add(target);
    // will-download normally consumes the marker immediately; expire it so a
    // cancelled menu action or a navigation can never leave a URL behind.
    const expire = setTimeout(() => this.forceSaveDialogUrls.delete(target), 15000);
    if (expire.unref) expire.unref();
    try {
      tab.wc.downloadURL(target);
    } catch {
      this.forceSaveDialogUrls.delete(target);
      clearTimeout(expire);
    }
  }

  mediaElementAction(tab, params, action) {
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
    const x = Number(params.x) || 0;
    const y = Number(params.y) || 0;
    const script = `(() => {
      const x = ${JSON.stringify(x)};
      const y = ${JSON.stringify(y)};
      const media = [...document.querySelectorAll('video,audio')].find((el) => {
        const r = el.getBoundingClientRect();
        const inRect = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        return inRect || el === document.activeElement;
      }) || document.querySelector('video,audio');
      if (!media) return false;
      const action = ${JSON.stringify(String(action || ''))};
      if (action === 'toggle-controls') {
        media.controls = !media.controls;
      } else if (action === 'toggle-loop') {
        media.loop = !media.loop;
      } else if (action === 'toggle-mute') {
        media.muted = !media.muted;
      } else if (action === 'picture-in-picture' && typeof media.requestPictureInPicture === 'function') {
        if (document.pictureInPictureElement === media) {
          if (document.exitPictureInPicture) document.exitPictureInPicture().catch(() => {});
        } else {
          media.requestPictureInPicture().catch(() => {});
        }
      }
      return true;
    })()`;
    try { tab.wc.executeJavaScript(script, true).catch(() => {}); } catch { /* ignore */ }
  }

  showPageContextMenu(tab, params) {
    // A native menu popup is exclusive in Chrome. Some Chromium surfaces can
    // emit context-menu more than once for the same click (for example a
    // <video> nested in a player overlay); always close any existing popup and
    // ignore an identical duplicate event arriving in the same click.
    const now = Date.now();
    const menuKey = `${tab && tab.id}:${params.x}:${params.y}`;
    if (this._pageContextMenuKey === menuKey && now - this._pageContextMenuAt < 160) return;
    this._pageContextMenuAt = now;
    this._pageContextMenuKey = menuKey;
    try {
      if (this._pageContextMenu) this._pageContextMenu.closePopup(this.win);
    } catch { /* previous menu already closed */ }
    this._pageContextMenu = null;

    const template = [];
    // Spellcheck corrections come first when the click landed on a
    // misspelled word, exactly like Chrome's context menu.
    if (params.misspelledWord && Array.isArray(params.dictionarySuggestions) && params.dictionarySuggestions.length) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        template.push({
          label: String(suggestion),
          click: () => { try { if (tab.wc && !tab.wc.isDestroyed()) tab.wc.replaceMisspelling(String(suggestion)); } catch { /* ignore */ } },
        });
      }
      template.push({ type: 'separator' });
    }
    const hasLink = Boolean(params.linkURL);
    // params.linkURL comes from page content, so it must pass the same
    // allowlist as window.open and will-navigate before opening a tab/window.
    const linkAllowed = hasLink && isAllowedUrlFrom(tab.actualUrl, params.linkURL);
    const hasSelection = Boolean(params.selectionText && params.selectionText.trim());
    const srcUrl = String(params.srcURL || '');
    const srcAllowed = /^https?:\/\//i.test(srcUrl) && isAllowedUrlFrom(tab.actualUrl, srcUrl);
    const isImage = params.mediaType === 'image' && srcAllowed;
    const isAudio = params.mediaType === 'audio' && srcAllowed;
    const isVideo = params.mediaType === 'video' && srcAllowed;
    const mediaFlags = params.mediaFlags || {};
    if (isImage) {
      // Chrome's image menu also includes Save image as… and Copy image.
      template.push(
        { label: 'Open image in new tab', enabled: srcAllowed, click: () => { if (srcAllowed) this.createTab({ url: srcUrl, activate: false, background: true, blockAudibleAutoplay: true }); } },
        { label: 'Save image as…', enabled: srcAllowed, click: () => this.downloadUrlWithPrompt(tab, srcUrl) },
        { label: 'Copy image', click: () => { try { if (tab.wc && !tab.wc.isDestroyed()) tab.wc.copyImageAt(params.x, params.y); } catch { /* ignore */ } } },
        { label: 'Copy image address', click: () => clipboard.writeText(srcUrl) },
        {
          label: 'Search image with Google Lens',
          click: () => this.searchImageWithLens(tab, srcUrl),
        },
        { type: 'separator' },
      );
    } else if (isVideo || isAudio) {
      const kind = isAudio ? 'audio' : 'video';
      template.push(
        { label: `Open ${kind} in new tab`, enabled: srcAllowed, click: () => { if (srcAllowed) this.createTab({ url: srcUrl, activate: false, background: true, blockAudibleAutoplay: true }); } },
        { label: `Save ${kind} as…`, enabled: srcAllowed, click: () => this.downloadUrlWithPrompt(tab, srcUrl) },
        { label: `Copy ${kind} address`, click: () => clipboard.writeText(srcUrl) },
      );
      // Match Chrome's media items: playback/controls options appear only
      // when the element supports them, and stay compact so the menu never
      // overflows the screen and turns into a scrolling "more options" panel.
      if (mediaFlags.canToggleControls) {
        template.push({ label: mediaFlags.isControlsVisible ? 'Hide all controls' : 'Show all controls', click: () => this.mediaElementAction(tab, params, 'toggle-controls') });
        template.push({ label: mediaFlags.isLooping ? 'Unloop' : 'Loop', click: () => this.mediaElementAction(tab, params, 'toggle-loop') });
        if (isVideo) template.push({ label: 'Picture in picture', click: () => this.mediaElementAction(tab, params, 'picture-in-picture') });
      }
      if (mediaFlags.hasAudio) {
        template.push({ label: mediaFlags.isMuted ? 'Unmute' : 'Mute', click: () => this.mediaElementAction(tab, params, 'toggle-mute') });
      }
      template.push({ type: 'separator' });
    }
    if (hasLink) {
      template.push(
        { label: 'Open link in new tab', enabled: linkAllowed, click: () => { if (linkAllowed) this.createTab({ url: params.linkURL, activate: false, background: true, blockAudibleAutoplay: true }); } },
        { label: 'Open link in new window', enabled: linkAllowed, click: () => { if (linkAllowed) createBrowserWindow({ incognito: this.incognito, initialUrl: params.linkURL }); } },
        { label: 'Open link in split view', enabled: linkAllowed, click: () => { if (linkAllowed) this.openLinkInSplitView(tab, params.linkURL); } },
        {
          label: 'Open link in Incognito window',
          enabled: linkAllowed,
          click: () => { if (linkAllowed) createBrowserWindow({ incognito: true, initialUrl: params.linkURL }); },
        },
        { label: 'Save link as…', enabled: linkAllowed, click: () => this.downloadUrlWithPrompt(tab, params.linkURL) },
        { label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) },
        { type: 'separator' },
      );
    }
    if (params.isEditable) {
      template.push(
        { role: 'undo', enabled: params.editFlags.canUndo },
        { role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'pasteAndMatchStyle', enabled: params.editFlags.canPaste },
        { role: 'delete', enabled: params.editFlags.canDelete !== false },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
        { type: 'separator' },
      );
    } else if (hasSelection) {
      const snippet = params.selectionText.trim().slice(0, 60);
      template.push(
        { role: 'copy' },
        {
          label: `Search Google for “${snippet}${params.selectionText.trim().length > 60 ? '…' : ''}”`,
          click: () => this.createTab({ url: resolveInput(params.selectionText.trim()).url, activate: true, blockAudibleAutoplay: true }),
        },
        { type: 'separator' },
      );
    }
    template.push(
      { label: 'Back', enabled: tab.canGoBack, click: () => this.goBack() },
      { label: 'Forward', enabled: tab.canGoForward, click: () => this.goForward() },
      { label: 'Reload', click: () => this.reloadTab(tab) },
      { type: 'separator' },
      { label: 'Save as…', click: () => this.savePage() },
      { label: 'Print…', click: () => this.printPage() },
    );
    if (!urlTools.isInternalUrl(tab.actualUrl)) {
      template.push({
        label: 'View page source',
        click: () => this.createTab({ url: `view-source:${tab.actualUrl}`, activate: true, blockAudibleAutoplay: true }),
      });
    }
    template.push(
      { type: 'separator' },
      { label: 'Inspect', enabled: Boolean(tab.wc), click: () => { if (tab.wc) this.openDockedDevTools(tab); } },
    );
    const menu = Menu.buildFromTemplate(template);
    this._pageContextMenu = menu;
    menu.on('menu-will-close', () => {
      if (this._pageContextMenu === menu) this._pageContextMenu = null;
    });
    menu.popup({ window: this.win, callback: () => { if (this._pageContextMenu === menu) this._pageContextMenu = null; } });
  }

  // ----- find in page -----

  // ----- docked DevTools (Chrome default: docked to the bottom of the page) -----

  isDevToolsDockedFor(tab) {
    return Boolean(this.devtoolsView && tab && tab.id === this.devtoolsTabId && tab.wc && !tab.wc.isDestroyed()
      && this.devtoolsView.webContents && !this.devtoolsView.webContents.isDestroyed());
  }

  openDockedDevTools(tab) {
    if (!tab || !tab.wc || tab.wc.isDestroyed() || !this.win || this.win.isDestroyed()) return;
    if (!this.devtoolsView || this.devtoolsView.webContents.isDestroyed()) {
      this.devtoolsView = new WebContentsView({
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
      this.devtoolsView.setVisible(false);
    }
    this.devtoolsTabId = tab.id;
    try {
      if (!this.win.contentView.children.includes(this.devtoolsView)) this.win.contentView.addChildView(this.devtoolsView);
    } catch { /* ignore */ }
    try { tab.wc.setDevToolsWebContents(this.devtoolsView.webContents); } catch { /* ignore */ }
    try { tab.wc.openDevTools({ mode: 'right' }); } catch { /* ignore */ }
    this.layout();
  }

  closeDockedDevTools() {
    const view = this.devtoolsView;
    const tab = this.devtoolsTabId ? this.tabs.get(this.devtoolsTabId) : null;
    if (tab && tab.wc && !tab.wc.isDestroyed()) {
      try { tab.wc.closeDevTools(); } catch { /* ignore */ }
    }
    this.devtoolsTabId = null;
    if (view) {
      try { if (this.win && !this.win.isDestroyed() && this.win.contentView.children.includes(view)) this.win.contentView.removeChildView(view); } catch { /* ignore */ }
    }
  }

  ensureFindView() {
    if (this.findView) return;
    ensureSession('persist:rattle-find');
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(PRELOAD_DIR, 'find-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        partition: 'persist:rattle-find',
      },
    });
    view.setBackgroundColor('#00000000');
    this.findView = view;
    this.findReady = false;
    view.webContents.on('did-finish-load', () => {
      if (this.findView !== view) return;
      this.findReady = true;
      if (this.pendingFindOpen) {
        this.pendingFindOpen = false;
        this.sendToFindView({ type: 'ui:find-open', query: this.findQuery, theme: currentTheme(this) });
        view.webContents.focus();
      }
    });
    view.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        this.closeFind();
      }
    });
    view.webContents.loadFile(path.join(RENDERER_DIR, 'find.html'));
  }

  openFind() {
    const tab = this.activeTab();
    if (!tab) return;
    if (!tab.wc) this.ensureTabView(tab, { initialLoad: true });
    if (!tab.wc) return;
    this.ensureFindView();
    this.pendingFindOpen = true;
    this.findOpen = true;
    // Unconditionally add (reorders existing children) so the find bar is on
    // top even if opening it after the tab view was re-attached.
    try { this.win.contentView.addChildView(this.findView); } catch { /* ignore */ }
    this.layout();
    if (this.findReady) {
      this.pendingFindOpen = false;
      this.sendToFindView({ type: 'ui:find-open', query: this.findQuery, theme: currentTheme(this) });
      this.findView.webContents.focus();
    }
  }

  closeFind(options = {}) {
    const tab = this.activeTab();
    if (tab && tab.wc) {
      try { tab.wc.stopFindInPage('clearSelection'); } catch { /* ignore */ }
    }
    this.findOpen = false;
    this.findQuery = '';
    this.findResult = { matches: 0, active: 0 };
    if (this.findView) {
      try { this.win.contentView.removeChildView(this.findView); } catch { /* ignore */ }
    }
    if (options.refocus !== false) {
      // With a shell popup open the tab view is detached; focus the shell so
      // keyboard input goes to the popup instead of a hidden page.
      if (this.overlayOpen && this.win && !this.win.isDestroyed()) {
        try { this.win.webContents.focus(); } catch { /* ignore */ }
      } else {
        this.focusActive();
      }
    }
  }

  handleFindMessage(message = {}) {
    const tab = this.activeTab();
    if (!tab || !tab.wc) return;
    if (message.type === 'query') {
      this.findQuery = String(message.text || '');
      if (!this.findQuery) {
        tab.wc.stopFindInPage('clearSelection');
        this.findResult = { matches: 0, active: 0 };
        this.sendToFindView({ type: 'ui:find-result', result: this.findResult });
      } else {
        tab.wc.findInPage(this.findQuery, { findNext: false, forward: true });
      }
    } else if (message.type === 'next' && this.findQuery) {
      tab.wc.findInPage(this.findQuery, { findNext: true, forward: true });
    } else if (message.type === 'prev' && this.findQuery) {
      tab.wc.findInPage(this.findQuery, { findNext: true, forward: false });
    } else if (message.type === 'close') {
      this.closeFind();
    }
  }

  sendToFindView(payload) {
    if (this.findView && !this.findView.webContents.isDestroyed()) {
      this.findView.webContents.send(IPC.FIND_RESULT, payload);
    }
  }

  // ----- actions -----

  async openQrCodeForActivePage() {
    const tab = this.activeTab();
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
    let pageUrl = '';
    try { pageUrl = tab.wc.getURL() || ''; } catch { return; }
    if (!/^https?:\/\//i.test(pageUrl)) return;
    try {
      const svg = await getQrCodeTools().toString(pageUrl, { type: 'svg', margin: 1, width: 240, errorCorrectionLevel: 'M' });
      this.sendToShell({ type: 'ui:qr-code-open', url: pageUrl, svg });
    } catch { /* ignore: unencodable URL */ }
  }

  async printPage() {
    const tab = this.activeTab();
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
    let url = '';
    try { url = tab.wc.getURL() || tab.actualUrl || ''; } catch { url = tab.actualUrl || ''; }
    if (/^rattle:\/\/print\//i.test(url)) return; // already in preview
    if (!/^(https?:|file:|rattle:\/\/(?!print\b))/i.test(url)) return;
    // Chrome-style preview: same tab navigates to the print UI; Back/Cancel
    // returns. The page itself is rendered in a hidden window for toPDF,
    // with the user's live form edits carried over (see captureLiveFormState).
    tab._printLiveState = await captureLiveFormState(tab.wc);
    tab._printLiveStateKey = liveFormStateKey(tab._printLiveState);
    tab._printSourceUrl = url;
    try { tab._printSourceTitle = tab.wc.getTitle() || tab.title || ''; } catch { tab._printSourceTitle = tab.title || ''; }
    this.navigateTab(tab, 'rattle://print/');
  }

  async _printSourceContents(tab) {
    const url = tab && tab._printSourceUrl;
    if (!url) throw new Error('This print preview has expired. Go back and press Ctrl+P again.');
    if (!this._printWindow || this._printWindow.isDestroyed()) {
      this._printWindow = new BrowserWindow({
        show: false, width: 900, height: 1200,
        webPreferences: { sandbox: true, contextIsolation: true },
      });
      this._printWindowUrl = '';
    }
    const win = this._printWindow;
    const liveKey = tab._printLiveStateKey || '';
    if (this._printWindowUrl !== url || this._printWindowLiveKey !== liveKey) {
      await win.loadURL(url);
      this._printWindowUrl = url;
      this._printWindowLiveKey = liveKey;
      // Let fonts/layout settle before rasterizing to PDF.
      await new Promise((r) => setTimeout(r, 350));
      await applyLiveFormState(win.webContents, tab._printLiveState);
    }
    return win.webContents;
  }

  async _renderPrintPdf(tab, options) {
    const mapped = mapPrintOptions(options);
    const wc = await this._printSourceContents(tab);
    await stampPrintHeaderFooter(wc, Boolean(options && options.headersFooters), tab._printSourceTitle, tab._printSourceUrl);
    const cacheKey = `${tab._printSourceUrl}|${tab._printLiveStateKey || ''}|hf${options && options.headersFooters ? 1 : 0}|${JSON.stringify(mapped.pdf)}`;
    if (!this._printPdfCache) this._printPdfCache = new Map();
    const hit = this._printPdfCache.get(cacheKey);
    if (hit) return { buffer: hit, pages: countPdfPages(hit), cached: true };
    const buffer = await wc.printToPDF(mapped.pdf);
    this._printPdfCache.set(cacheKey, buffer);
    while (this._printPdfCache.size > 4) {
      this._printPdfCache.delete(this._printPdfCache.keys().next().value);
    }
    return { buffer, pages: countPdfPages(buffer), cached: false };
  }

  async savePage() {
    const tab = this.activeTab();
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
    let pageUrl = tab.actualUrl || '';
    try { pageUrl = tab.wc.getURL() || pageUrl; } catch { return; }
    if (!/^https?:\/\//i.test(pageUrl)) {
      this.sendToShell({ type: 'ui:toast', text: 'This page can’t be saved' });
      return;
    }
    if (/^rattle:\/\/save-page\//i.test(pageUrl)) return;
    tab._saveLiveState = await captureLiveFormState(tab.wc);
    tab._saveLiveStateKey = liveFormStateKey(tab._saveLiveState);
    tab._saveSourceUrl = pageUrl;
    try { tab._saveSourceTitle = tab.wc.getTitle() || tab.title || ''; } catch { tab._saveSourceTitle = tab.title || ''; }
    try {
      // Automation/test override: write the rendered DOM snapshot directly.
      // Normal browser use opens the Chrome-style in-tab save dialog below
      // (format chooser + native webContents.savePage).
      if (process.env.RATTLE_SAVE_PAGE_PATH) {
        const tools = getSavePageTools();
        const result = await tools.saveRenderedPage(tab.wc, {
          dialog,
          window: this.win,
          filePath: process.env.RATTLE_SAVE_PAGE_PATH,
        });
        if (!result.saved && !result.canceled) {
          this.sendToShell({ type: 'ui:toast', text: 'Could not save page' });
        }
        return;
      }
    } catch (error) {
      console.warn('[save-page] could not save page:', error && error.message ? error.message : error);
      this.sendToShell({ type: 'ui:toast', text: 'Could not save page' });
      return;
    }
    this.navigateTab(tab, 'rattle://save-page/');
  }

  // Google Lens (Chrome's "Search image with Google Lens"): same-tab
  // rattle://lens/ crop UI. The image URL is stored on the tab (validated
  // http(s) + same-origin allowlist by the caller); the page draws a crop
  // rectangle over the image and Search opens Google Lens uploadbyurl in a
  // new tab. Back from the lens page returns to the source page (navigateTab
  // pushes history, like print/savepage). The old direct behaviour (open
  // Lens in a new tab with no crop) is kept as an explicit page action.
  searchImageWithLens(tab, imageUrl) {
    const url = String(imageUrl || '');
    if (!tab || !/^https?:\/\//i.test(url) || !isAllowedUrlFrom(tab.actualUrl, url)) return;
    tab._lensImageUrl = url;
    try { tab._lensSourceUrl = tab.actualUrl || ''; } catch { tab._lensSourceUrl = ''; }
    this.navigateTab(tab, 'rattle://lens/');
  }

  lensSearchUrl(imageUrl) {
    return `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(String(imageUrl || ''))}`;
  }

  async _saveSourceContents(tab) {
    const url = tab && tab._saveSourceUrl;
    if (!url) throw new Error('This save dialog has expired. Go back and press Ctrl+S again.');
    if (!this._saveWindow || this._saveWindow.isDestroyed()) {
      this._saveWindow = new BrowserWindow({
        show: false, width: 1000, height: 800,
        webPreferences: { sandbox: true, contextIsolation: true },
      });
      this._saveWindowUrl = '';
    }
    const win = this._saveWindow;
    const liveKey = tab._saveLiveStateKey || '';
    if (this._saveWindowUrl !== url || this._saveWindowLiveKey !== liveKey) {
      await win.loadURL(url);
      this._saveWindowUrl = url;
      this._saveWindowLiveKey = liveKey;
      await new Promise((r) => setTimeout(r, 350));
      await applyLiveFormState(win.webContents, tab._saveLiveState);
    }
    return win.webContents;
  }

  openClearDataDialog() {
    if (this.incognito) return;
    this.sendToShell({ type: 'ui:clear-data-open' });
  }

  // Task Manager (chrome://task-manager): one row per Chromium process from
  // app.getAppMetrics(). Tab renderers are matched by OS pid so the page can
  // label them with their tab title; the browser process itself can never be
  // ended from here (Chrome offers no End process for it either).
  taskManagerProcesses() {
    let metrics = [];
    try { metrics = app.getAppMetrics() || []; } catch { metrics = []; }
    const tabByPid = new Map();
    for (const tab of this.tabs.values()) {
      try {
        if (tab.wc && !tab.wc.isDestroyed()) tabByPid.set(tab.wc.getOSProcessId(), tab);
      } catch { /* renderer gone */ }
    }
    // Electron's getAppMetrics() reports memory: 0 in this build, so fill the
    // Memory column from the OS working set (tasklist) and merge by pid.
    // This is read-only and bounded: only pids we already know about (on
    // Windows, only OUR OWN processes — never another app's). The snapshot is
    // refreshed asynchronously into a per-window cache (5s TTL), so the sync
    // list call never blocks on PowerShell/tasklist. Non-Windows keeps 0.
    const winMem = process.platform === 'win32' ? (this._taskManagerWinMemory || null) : null;
    this.refreshTaskManagerWinMemory();
    return metrics.map((m) => {
      const tab = tabByPid.get(m.pid);
      const isTab = Boolean(tab);
      const fromOs = winMem ? winMem.get(m.pid) : undefined;
      return {
        pid: m.pid,
        type: String(m.type || 'Unknown'),
        name: isTab ? (tab.title || tab.displayUrl || 'Tab') : `Rattle Chrome — ${m.type || 'process'}`,
        tabId: isTab ? tab.id : null,
        tabTitle: isTab ? (tab.title || '') : '',
        cpuPercent: typeof m.cpu === 'number' && Number.isFinite(m.cpu) ? m.cpu : 0,
        memoryKB: typeof fromOs === 'number' && Number.isFinite(fromOs) && fromOs > 0
          ? fromOs
          : (typeof m.memory === 'number' && Number.isFinite(m.memory) ? m.memory : 0),
        endable: isTab,
      };
    });
  }

  // Async working-set snapshot via tasklist, restricted to this app's own
  // executable name. Fire-and-forget with a 5s TTL cache; failures simply
  // leave the previous (or empty) cache in place. Never throws.
  refreshTaskManagerWinMemory() {
    if (process.platform !== 'win32') return;
    const now = Date.now();
    if (this._taskManagerWinMemoryAt && now - this._taskManagerWinMemoryAt < 5000) return;
    if (this._taskManagerWinMemoryPending) return;
    this._taskManagerWinMemoryPending = true;
    const exeName = path.basename(process.execPath || 'electron.exe');
    const image = /[&|<>^%"']/.test(exeName) ? 'electron.exe' : exeName;
    try {
      execFile(
        'tasklist.exe',
        ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true, maxBuffer: 1024 * 1024 },
        (_err, stdout) => {
          this._taskManagerWinMemoryPending = false;
          const map = parseTasklistCsv(stdout);
          if (map.size) {
            this._taskManagerWinMemory = map;
            this._taskManagerWinMemoryAt = Date.now();
          }
        },
      );
    } catch {
      this._taskManagerWinMemoryPending = false;
    }
  }

  endTaskManagerProcess(pid) {
    const id = Number(pid);
    if (!Number.isInteger(id) || id === process.pid) return false;
    for (const tab of this.tabs.values()) {
      try {
        if (tab.wc && !tab.wc.isDestroyed() && tab.wc.getOSProcessId() === id) {
          tab.wc.forcefullyCrashRenderer();
          return true;
        }
      } catch { /* renderer gone */ }
    }
    return false;
  }

  // options: { range: 'hour'|'day'|'week'|'four-weeks'|'all', history, cookies, cache }
  async clearBrowsingData(options = {}) {
    if (this.incognito) return;
    const opts = {
      range: 'all', history: true, cookies: true, cache: true,
      ...(options && typeof options === 'object' ? options : {}),
    };
    const RANGE_MS = { hour: 3600e3, day: 86400e3, week: 7 * 86400e3, 'four-weeks': 28 * 86400e3 };
    const windowMs = RANGE_MS[opts.range];
    if (opts.history) {
      if (!windowMs) {
        // Full clear: the core set is emptied first; the store follows.
        if (rattleRunning()) {
          try { await browserCore.clearHistory(); } catch { /* degraded: store still cleared below */ }
        }
        store.clearHistory(0);
      } else {
        store.clearHistory(Date.now() - windowMs);
        // Windowed clear: the binary has no partial clear, so resync the
        // core set from the surviving projection (clear + reseed).
        if (rattleRunning()) {
          try {
            await browserCore.clearHistory();
            const remaining = (store.data.history || []).filter((e) => e && e.url);
            await Promise.all(remaining.map((e) => browserCore.seedHistory(e.url, e.title || '', e.visitCount || 1).catch(() => {})));
          } catch { /* the tripwire flags any divergence */ }
        }
      }
    }
    try {
      const ses = session.fromPartition(PERSIST_PARTITION);
      if (opts.cache) await ses.clearCache();
      if (opts.cookies) await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] });
    } catch (error) {
      console.warn('[privacy] clearing site data failed:', error.message);
    }
    broadcastState();
    broadcastInternalData();
    this.sendToShell({ type: 'ui:toast', text: 'Browsing data cleared' });
  }

  toggleFullscreen() {
    if (this.htmlFullscreenTabId) {
      this.exitHtmlFullscreenForTab(this.tabs.get(this.htmlFullscreenTabId));
      return;
    }
    this.win.setFullScreen(!this.win.isFullScreen());
  }

  // ----- window helpers -----

  wireShellInput(webContents) {
    webContents.on('before-input-event', (event, input) => {
      this.handleShortcutInput(event, input, 'shell');
    });
  }

  async tabDropTargetAtScreenPoint(point, options = {}) {
    if (!point || !this.shellReady || !this.win || this.win.isDestroyed()) return null;
    let bounds;
    try { bounds = this.win.getContentBounds(); } catch { return null; }
    const localPoint = { x: point.x - bounds.x, y: point.y - bounds.y };
    const script = `(() => {
      const strip = document.getElementById('tabstrip');
      if (!strip) return null;
      const rect = strip.getBoundingClientRect();
      return {
        point: ${JSON.stringify(localPoint)},
        strip: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        tabs: Array.from(strip.querySelectorAll('.tab')).map((node) => {
          const tabRect = node.getBoundingClientRect();
          return { id: node.dataset.id || '', left: tabRect.left, right: tabRect.right };
        }),
      };
    })()`;
    try {
      const geometry = await this.win.webContents.executeJavaScript(script);
      return calculateTabDropTarget(geometry, { minIndex: options.minIndex, maxIndex: options.maxIndex });
    } catch { return null; }
  }

  sendToShell(payload) {
    if (!this.win || this.win.isDestroyed()) return;
    if (!this.shellReady) {
      if (!Array.isArray(this._pendingShellCommands)) this._pendingShellCommands = [];
      if (payload && payload.type === 'ui:focus-omnibox') {
        // Coalesce repeated focus/reclaim messages into the latest one.
        const existing = this._pendingShellCommands.findIndex((item) => item && item.type === 'ui:focus-omnibox');
        if (existing >= 0) this._pendingShellCommands[existing] = payload;
        else if (this._pendingShellCommands.length < 32) this._pendingShellCommands.push(payload);
      } else if (this._pendingShellCommands.length < 32) {
        this._pendingShellCommands.push(payload);
      }
      return;
    }
    this.win.webContents.send(IPC.SHELL_COMMAND, payload);
  }

  flushPendingShellCommands() {
    if (!this.win || this.win.isDestroyed() || !this.shellReady) return;
    const pending = Array.isArray(this._pendingShellCommands) ? this._pendingShellCommands : [];
    if (!pending.length) return;
    this._pendingShellCommands = [];
    if (pending.some((item) => item && item.type === 'ui:focus-omnibox')) {
      try { this.win.webContents.focus(); } catch { /* ignore */ }
    }
    for (const payload of pending) {
      try { this.win.webContents.send(IPC.SHELL_COMMAND, payload); } catch { break; }
    }
  }

  // ----- permission chip -----

  showPermissionRequest(req) {
    if (!Array.isArray(this.permissionQueue)) this.permissionQueue = [];
    if (this.activePermissionRequest) {
      this.permissionQueue.push(req);
      return;
    }
    this.activePermissionRequest = req;
    this.sendPermissionPrompt();
  }

  sendPermissionPrompt() {
    const req = this.activePermissionRequest;
    // Chrome anchors permission prompts to the tab that requested them. Never
    // leave another site's prompt floating over the active tab.
    const active = this.activeTab();
    const matchesActiveTab = Boolean(req && active && active.wc && req.wcId === active.wc.id);
    this.sendToShell({
      type: 'ui:permission-prompt',
      prompt: matchesActiveTab ? {
        id: req.id,
        origin: req.displayOrigin,
        action: req.action,
        permission: req.permission,
      } : null,
    });
  }

  advancePermissionPrompt() {
    if (!Array.isArray(this.permissionQueue)) this.permissionQueue = [];
    this.activePermissionRequest = this.permissionQueue.shift() || null;
    this.sendPermissionPrompt();
  }

  handlePermissionDecision(id, allow) {
    const req = this.activePermissionRequest;
    if (!req || req.id !== id) return false;
    settlePermissionRequest(req, Boolean(allow));
    return true;
  }

  // ----- screen-share picker -----

  showDisplayMediaPicker(req, picker) {
    if (!Array.isArray(this.displayMediaQueue)) this.displayMediaQueue = [];
    if (this.activeDisplayMediaRequest) {
      this.displayMediaQueue.push({ req, picker });
      return;
    }
    this.activeDisplayMediaRequest = req;
    this.activeDisplayMediaPicker = picker;
    this.sendDisplayMediaPicker();
  }

  sendDisplayMediaPicker() {
    const req = this.activeDisplayMediaRequest;
    const picker = this.activeDisplayMediaPicker;
    // Chrome shows the screen-share picker regardless of which tab is active;
    // the picker is a modal anchored to the window, not to a single tab.
    this.sendToShell({
      type: 'ui:display-media-picker',
      picker: req && picker ? {
        id: req.id,
        origin: picker.origin,
        sources: picker.sources,
        tabs: picker.tabs,
        audioRequested: picker.audioRequested,
      } : null,
    });
  }

  updateDisplayMediaPickerSources(req, sources) {
    // Refresh the active picker in place — the picker was already shown with
    // the tab sources and stays open while screen/window sources arrive.
    if (this.activeDisplayMediaRequest !== req) return;
    if (!this.activeDisplayMediaPicker) return;
    this.activeDisplayMediaPicker.sources = sources || [];
    this.sendDisplayMediaPicker();
  }

  advanceDisplayMediaPicker() {
    if (!Array.isArray(this.displayMediaQueue)) this.displayMediaQueue = [];
    const next = this.displayMediaQueue.shift() || null;
    this.activeDisplayMediaRequest = next ? next.req : null;
    this.activeDisplayMediaPicker = next ? next.picker : null;
    this.sendDisplayMediaPicker();
  }

  handleDisplayMediaDecision(id, choice) {
    const req = this.activeDisplayMediaRequest;
    if (!req || req.id !== id) return false;
    settleDisplayMediaRequest(req, choice);
    return true;
  }

  stopScreenShare() {
    // Find the active screen share for this controller's active tab.
    const active = this.activeTab();
    if (!active || !active.wc) return false;
    const share = activeScreenShares.get(active.wc.id);
    if (!share) return false;
    activeScreenShares.delete(active.wc.id);
    // The share ended — advance the picker queue so a queued request can show,
    // then notify the shell.
    this.activeDisplayMediaRequest = null;
    this.activeDisplayMediaPicker = null;
    this.advanceDisplayMediaPicker();
    // The web content receives a stream termination via Electron's native flow;
    // we just mark the share as stopped and notify the shell.
    this.sendToShell({ type: 'ui:screen-share-stopped', wcId: active.wc.id });
    return true;
  }

  // ----- dangerous download confirmation -----

  showDangerousDownloadPrompt(req) {
    if (!Array.isArray(this.dangerQueue)) this.dangerQueue = [];
    if (this.activeDangerousDownload) {
      this.dangerQueue.push(req);
      return;
    }
    this.activeDangerousDownload = req;
    this.sendDangerousPrompt();
  }

  sendDangerousPrompt() {
    const req = this.activeDangerousDownload;
    this.sendToShell({
      type: 'ui:danger-prompt',
      prompt: req ? { id: req.id, filename: req.filename } : null,
    });
  }

  advanceDangerousPrompt() {
    if (!Array.isArray(this.dangerQueue)) this.dangerQueue = [];
    this.activeDangerousDownload = this.dangerQueue.shift() || null;
    this.sendDangerousPrompt();
  }

  handleDangerousDownloadDecision(id, keep) {
    const req = this.activeDangerousDownload;
    if (!req || req.id !== id) return false;
    settleDangerousDownload(req, Boolean(keep));
    return true;
  }

  scheduleNotify() {
    if (!this.win || this.win.isDestroyed() || !this.shellReady) return;
    if (this._notifyTimer) return;
    this._notifyTimer = setTimeout(() => {
      this._notifyTimer = null;
      this.flushNotifyState();
    }, 16);
  }

  scheduleSessionSave() {
    if (this.incognito) return;
    if (this._sessionTimer) clearTimeout(this._sessionTimer);
    this._sessionTimer = setTimeout(() => this.persistSessionNow(), 300);
  }

  // Session history for a tab: the stack comes from the core (the
  // owner); entry titles are merged from the Chromium snapshot because
  // the core stores URLs only. Falls back to the snapshot/discarded
  // record when no core cache exists yet (degraded mode, or a tab that
  // has not navigated this session).
  _sessionHistoryFor(tab, url) {
    if (tab._rattleHistory && Array.isArray(tab._rattleHistory.urls) && tab._rattleHistory.urls.length) {
      const rh = tab._rattleHistory;
      const snap = tab.wc ? snapshotNavigationHistory(tab.wc) : null;
      const snapEntries = snap && Array.isArray(snap.entries) ? snap.entries : [];
      return {
        entries: rh.urls.map((entryUrl, i) => ({
          url: entryUrl,
          title: i === rh.index ? tab.title : ((snapEntries[i] && snapEntries[i].title) || ''),
        })),
        index: Math.min(Math.max(Number(rh.index) || 0, 0), rh.urls.length - 1),
      };
    }
    return tab.wc ? snapshotNavigationHistory(tab.wc)
      : (tab.discarded && tab.discardedHistory ? sanitizeSessionHistory(tab.discardedHistory, url) : null);
  }

  persistSessionNow({ immediate = false } = {}) {
    if (this.incognito) return;
    if (this._sessionTimer) {
      clearTimeout(this._sessionTimer);
      this._sessionTimer = null;
    }
    // Only persist when this is the most recently focused (or only) window.
    if (controllers.size > 1) {
      const focused = controllerByWindow.get(BrowserWindow.getFocusedWindow() && BrowserWindow.getFocusedWindow().id);
      if (focused && focused !== this) return;
    }
    const tabs = [];
    let activeIndex = 0;
    for (const id of this.tabOrder) {
      const tab = this.tabs.get(id);
      if (!tab) continue;
      // Split partners are not session tabs of their own; the pairing is
      // persisted on the host entry (splitPartner) and recreated with it.
      if (tab.isSplitPartner) continue;
      if (tab.id === this.activeTabId) activeIndex = tabs.length;
      const url = tab.error && tab.error.url ? tab.error.url : tab.actualUrl;
      tabs.push({
        url,
        title: tab.title,
        pinned: tab.isPinned,
        favicon: tab.favicon && tab.favicon.length <= 32000 ? tab.favicon : '',
        group: this.groupSessionKey(tab),
      });
      const history = this._sessionHistoryFor(tab, url);
      if (history) tabs[tabs.length - 1].history = history;
      // Split pairing rides along with the host entry so session restore
      // recreates both panes, like Chrome.
      const partner = tab.splitPartnerId ? this.tabs.get(tab.splitPartnerId) : null;
      if (partner && partner.isSplitPartner) {
        const partnerUrl = partner.error && partner.error.url ? partner.error.url : partner.actualUrl;
        if (partnerUrl) {
          const entry = { url: partnerUrl, title: partner.title || '' };
          const partnerHistory = this._sessionHistoryFor(partner, partnerUrl);
          if (partnerHistory) entry.history = partnerHistory;
          tabs[tabs.length - 1].splitPartner = entry;
        }
      }
    }
    // While the startup New Tab page is untouched and the Restore prompt is
    // still available, keep the previous session in profile.json so closing
    // and reopening the app does not lose the tabs the prompt offers.
    if (this.restorableSession
      && tabs.length === 1
      && this._startupNewTabId
      && this.tabOrder.length === 1
      && this.tabOrder[0] === this._startupNewTabId
      && /^rattle:\/\/newtab\/?$/i.test(tabs[0].url || '')) {
      return;
    }
    const payload = { tabs, activeIndex, closed: this.closedTabs, groups: this.sessionGroups() };
    const signature = JSON.stringify(tabs) + `#${activeIndex}#${JSON.stringify(this.closedTabs)}#${JSON.stringify(payload.groups)}`;
    // Tab switches/focus changes should not rewrite the whole profile (which
    // also contains cached favicons) when the persisted session is unchanged.
    if (signature === this._lastSessionSignature) return;
    this._lastSessionSignature = signature;
    store.saveSession(payload);
    // Let the normal debounced writer coalesce this with history/favicon/title
    // updates instead of blocking the main thread with a synchronous whole-
    // profile write shortly after each navigation.
    if (immediate) store.saveNow();
  }

  // ----- state -----

  tabState(tab) {
    const url = tab.error ? tab.error.url : tab.actualUrl;
    const bookmarkUrl = this.currentUrlFor(tab);
    return {
      id: tab.id,
      title: tab.title || hostOf(url) || 'New Tab',
      url: tab.url,
      actualUrl: tab.actualUrl,
      lastActiveAt: Number(tab.lastActiveAt) || 0,
      favicon: tab.favicon,
      isLoading: tab.isLoading,
      isSplitPartner: Boolean(tab.isSplitPartner),
      splitPartnerId: tab.splitPartnerId || null,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      isPinned: tab.isPinned,
      groupId: this.groupIdOf(tab),
      group: this.groupInfo(tab),
      muted: tab.muted,
      isAudible: tab.isAudible,
      zoom: tab.zoom,
      hasError: Boolean(tab.error),
      isInternal: urlTools.isInternalUrl(tab.actualUrl),
      isNewTab: /^rattle:\/\/newtab/i.test(tab.actualUrl),
      isBookmarked: Boolean(store.findBookmark(bookmarkUrl)),
      canBookmark: /^(https?:|file:)/i.test(bookmarkUrl),
      canTranslate: /^https?:/i.test(url) && store.settings.offerToTranslate !== false,
      translatedLang: tab.translatedLang || null,
      active: tab.id === this.activeTabId,
    };
  }

  shellState() {
    const theme = currentTheme(this);
    const active = this.activeTab();
    // Collections (bookmarks + favicon data URLs) can be the biggest part
    // of the state payload, and every newly fetched favicon bumps
    // faviconsVersion — so a page load used to re-serialize and re-send
    // the whole map (and force a bookmarks-bar re-render) once per icon.
    // Throttle full collections sends to at most 4/s: between sends the
    // renderer keeps its previous copies (existing applyState fallback),
    // and a deferred flush lands the latest versions right after the
    // window. First send of a window is always immediate. While
    // throttled, the state advertises the last-sent versions (below) so
    // the renderer's version-keyed bookmarks cache stays consistent
    // with the payload it actually holds.
    let includeCollections = this._sentCollectionsVersion !== store.collectionsVersion
      || this._sentFaviconsVersion !== store.faviconsVersion;
    if (includeCollections && this._lastCollectionsSentAt > 0) {
      const waitMs = 250 - (Date.now() - this._lastCollectionsSentAt);
      if (waitMs > 0) {
        includeCollections = false;
        if (!this._collectionsFlushTimer) {
          this._collectionsFlushTimer = setTimeout(() => {
            this._collectionsFlushTimer = null;
            this.flushNotifyState();
          }, waitMs);
        }
      }
    }
    const allDownloads = this.allDownloads();
    const state = {
      windowId: this.id,
      incognito: this.incognito,
      theme,
      activeTabId: this.activeTabId,
      splitPartnerTabId: (() => { const host = this.activeTab(); const partner = host ? this.splitPartnerFor(host) : null; return partner ? partner.id : null; })(),
      splitRatio: this.splitRatio || 0.5,
      splitFocusedTabId: (() => { const host = this.activeTab(); const partner = host ? this.splitPartnerFor(host) : null; if (!host || !partner) return null; return this.splitFocusedId === partner.id ? partner.id : host.id; })(),
      groups: [...this.tabGroups.values()].map((group) => ({ id: group.id, title: group.title, color: group.color, collapsed: Boolean(group.collapsed) })),
      tabs: this.tabOrder.map((id) => this.tabState(this.tabs.get(id))).filter(Boolean),
      canRestoreTabs: this.restorableTabCount() > 0,
      restoreTabsCount: this.restorableTabCount(),
      bookmarksBar: Boolean(store.settings.bookmarksBar),
      // When a collections send is throttled (above), advertise the last
      // SENT versions, not the store's current ones: the renderer keys
      // its bookmarks-bar signature/cache on these versions, so bumping
      // them without the payload would make it cache the stale list
      // under the new signature and never re-render when the payload lands.
      collectionsVersion: includeCollections ? store.collectionsVersion : (this._sentCollectionsVersion ?? store.collectionsVersion),
      faviconsVersion: includeCollections ? store.faviconsVersion : (this._sentFaviconsVersion ?? store.faviconsVersion),
      downloads: allDownloads.slice(0, 6),
      activeDownloads: allDownloads.filter((item) => item.state === 'progressing').length,
      settings: { ...store.settings },
      account: this.incognito ? null : (store.data.account ? { ...store.data.account } : null),
      sync: syncPublicState(),
      extensions: extensionShellList(),
      window: {
        maximized: this.win.isMaximized(),
        fullScreen: this.win.isFullScreen(),
        focused: this.win.isFocused(),
      },
      find: {
        open: this.findOpen,
        query: this.findQuery,
        matches: this.findResult.matches,
        activeMatch: this.findResult.active,
      },
      activeZoom: active ? active.zoom : 1,
      version: {
        app: app.getVersion(),
        chrome: process.versions.chrome,
        electron: process.versions.electron,
      },
      core: {
        executable: Boolean(coreExecutable),
      },
    };
    if (includeCollections) {
      state.bookmarks = store.data.bookmarks.map((item) => ({
        id: item.id,
        title: item.title,
        url: item.url,
        folder: item.folder || 'Bookmarks bar',
        dateAdded: item.dateAdded,
        chromePosition: item.chromePosition,
      }));
      state.favicons = store.faviconMap();
      this._sentCollectionsVersion = store.collectionsVersion;
      this._sentFaviconsVersion = store.faviconsVersion;
      this._lastCollectionsSentAt = Date.now();
    }
    return state;
  }

  notifyState() {
    this.scheduleNotify();
    scheduleRattleTripwire();
  }

  // Immediate flush for user-driven tab operations (activate/create/
  // close). The 16ms coalesce in scheduleNotify exists to absorb load
  // spam, but on a deliberate tab switch it adds a full frame+ of dead
  // time before the strip/view change (measured 31-33ms click-to-active;
  // Chrome switches within a frame). Flushing now still dedupes via
  // _lastShellStateJson, and cancels any pending coalesced flush.
  notifyStateNow() {
    if (this._notifyTimer) {
      clearTimeout(this._notifyTimer);
      this._notifyTimer = null;
    }
    this.flushNotifyState();
    scheduleRattleTripwire();
  }

  flushNotifyState() {
    if (!this.win || this.win.isDestroyed() || !this.shellReady) return;
    let state = null;
    let serialized = '';
    const t0 = HITCH_DEBUG ? performance.now() : 0;
    let t1 = 0;
    let t2 = 0;
    try {
      state = this.shellState();
      if (HITCH_DEBUG) t1 = performance.now();
      serialized = JSON.stringify(state);
      if (HITCH_DEBUG) t2 = performance.now();
      if (serialized === this._lastShellStateJson) {
        if (this.findOpen) this.sendToFindView({ type: 'ui:find-theme', theme: currentTheme(this) });
        if (HITCH_DEBUG) {
          const total = performance.now() - t0;
          if (total >= 8) hitchLog('flushNotifyState(same)', { total: Math.round(total), build: Math.round(t1 - t0), stringify: Math.round(t2 - t1), bytes: serialized.length });
        }
        return;
      }
      this._lastShellStateJson = serialized;
      this.win.webContents.send(IPC.SHELL_STATE, state);
      if (HITCH_DEBUG) {
        const total = performance.now() - t0;
        const send = total - (t2 - t0);
        if (total >= 8) hitchLog('flushNotifyState', { total: Math.round(total), build: Math.round(t1 - t0), stringify: Math.round(t2 - t1), send: Math.round(send), bytes: serialized.length });
      }
    } catch { /* window is going away */ }
    if (this.findOpen) {
      this.sendToFindView({ type: 'ui:find-theme', theme: currentTheme(this) });
    }
  }

  // ----- omnibox suggestions -----

  async getSuggestions(text) {
    const q = String(text || '').trim();
    if (!q) return { history: [], bookmarks: [], searches: [] };
    // Rank history and bookmarks together so a strong bookmark is not hidden
    // behind five weaker history rows. Keep the source arrays for compatibility
    // with the renderer's existing fallback and remote-suggestion merge path.
    const history = store.searchHistory(q, 10).map((item) => ({
      title: item.title,
      url: item.url,
      favicon: cachedFaviconFor(item.url),
      lastVisitTime: item.lastVisitTime,
      visitCount: item.visitCount,
    }));
    const bookmarks = store.searchBookmarks(q, 10).map((item) => ({
      title: item.title,
      url: item.url,
      favicon: cachedFaviconFor(item.url),
      dateAdded: item.dateAdded,
    }));
    const local = rankLocalSuggestions(q, history, bookmarks, 10);
    // Return local history/bookmark rows immediately; the renderer asks for
    // remote Google suggestions separately so a slow network never delays the
    // dropdown while typing.
    const resolution = urlTools.resolveInput(q);
    if (resolution.kind === 'url' && q.length >= 3) {
      preconnectForUrl(resolution.url);
    } else if (resolution.kind === 'search' && q.length >= 2) {
      const engine = (store.settings && store.settings.searchEngine) || 'google';
      preconnectForUrl(SEARCH_ENGINE_TEMPLATES[engine] || SEARCH_ENGINE_TEMPLATES.google);
    }
    const searches = resolution.kind === 'search' ? [q] : [];
    // Local rich entities: the calculator row is synchronous; weather is
    // fetched on the remote path so typing never waits on the network.
    const entities = [];
    const calc = calculator.evaluateExpression(q);
    if (calc !== null) {
      entities.push({ entity: 'calculator', primary: `= ${calc}`, secondary: 'Calculator', value: calc, action: 'copy' });
    }
    return { history, bookmarks, local, searches, entities };
  }

  async getRemoteSuggestions(text) {
    const q = String(text || '').trim();
    if (!q) return [];
    const resolution = urlTools.resolveInput(q);
    if (resolution.kind !== 'search') return [];
    const out = [];
    // Weather entity (object rows are merged as rich entities by the shell).
    const city = weatherCityFromQuery(q);
    if (city) {
      try {
        const entity = await fetchWeatherEntity(city);
        if (entity) out.push(entity);
      } catch { /* weather is optional */ }
    }
    const ticker = urlTools.financeTickerFromQuery(q);
    if (ticker) {
      try {
        const entity = await fetchFinanceEntity(ticker);
        if (entity) out.push(entity);
      } catch { /* finance is optional */ }
    }
    const sportsQuery = urlTools.sportsQueryFromText(q);
    if (sportsQuery) {
      try {
        out.push(...await fetchSportsEntities(sportsQuery));
      } catch { /* sports is optional */ }
    } else if (urlTools.knowledgeQueryCandidate(q)) {
      try {
        const entity = await fetchKnowledgeEntity(q);
        if (entity) out.unshift(entity);
      } catch { /* knowledge is optional */ }
    }
    const engine = store.settings.searchEngine || 'google';
    if (engine === 'google') {
      const remote = await googleSuggest(q);
      out.push(...remote.filter((item) => String(item || '').toLowerCase() !== q.toLowerCase()).slice(0, 5));
    }
    return out;
  }

  // ----- internal page API -----

  bootstrapFor(webContentsId) {
    const entry = tabRegistry.get(webContentsId);
    const controller = entry ? entry.controller : this;
    const host = entry && entry.tab ? internalPageKind(internalPageHost(entry.tab)) : '';
    return {
      theme: currentTheme(controller),
      incognito: controller.incognito,
      platform: process.platform,
      data: controller.internalDataForHost(host),
      version: {
        app: app.getVersion(),
        chrome: process.versions.chrome,
        electron: process.versions.electron,
        node: process.versions.node,
        v8: process.versions.v8,
        userAgent: userAgentForSession(),
      },
      profilePath: app.getPath('userData'),
      commandLine: process.argv,
      coreExecutable: coreExecutable || '',
    };
  }

  // Large slices (history/bookmarks/favicons) are copied only when their
  // Store version changes; download progress broadcasts reuse the cached
  // arrays instead of re-cloning thousands of entries every tick.
  _internalHistoryData() {
    if (internalSliceCache.historyVersion !== store.historyVersion) {
      internalSliceCache.historyVersion = store.historyVersion;
      internalSliceCache.history = [...store.data.history];
    }
    return internalSliceCache.history || [...store.data.history];
  }

  _internalBookmarksData() {
    if (internalSliceCache.collectionsVersion !== store.collectionsVersion) {
      internalSliceCache.collectionsVersion = store.collectionsVersion;
      internalSliceCache.bookmarks = [...store.data.bookmarks];
    }
    return internalSliceCache.bookmarks || [...store.data.bookmarks];
  }

  _internalReadingListData() {
    if (internalSliceCache.readingListVersion !== store.collectionsVersion || !internalSliceCache.readingList) {
      internalSliceCache.readingListVersion = store.collectionsVersion;
      internalSliceCache.readingList = [...(store.data.readingList || [])];
    }
    return internalSliceCache.readingList;
  }

  _internalFaviconsData() {
    if (internalSliceCache.faviconsVersion !== store.faviconsVersion) {
      internalSliceCache.faviconsVersion = store.faviconsVersion;
      internalSliceCache.favicons = store.faviconMap();
    }
    return internalSliceCache.favicons || store.faviconMap();
  }

  _internalDownloadsData() {
    if (this.incognito) return [...this.allDownloads()];
    if (internalSliceCache.downloadsVersion !== store.downloadsVersion) {
      internalSliceCache.downloadsVersion = store.downloadsVersion;
      internalSliceCache.downloads = [...store.data.downloads];
    }
    return internalSliceCache.downloads || [];
  }

  // Only ship favicons for hosts the page can actually render. The full icon
  // cache can hold 250 data URLs (~180 KB on the current profile); the New Tab
  // page needs one or two, History ~20, and Bookmarks only its own hosts.
  _internalFaviconsFor(kind, urls) {
    const full = this._internalFaviconsData();
    const keyField = kind === 'history' ? 'favHistoryKey'
      : kind === 'bookmarks' ? 'favBookmarksKey'
        : 'favOtherKey';
    const mapField = kind === 'history' ? 'favHistory'
      : kind === 'bookmarks' ? 'favBookmarks'
        : 'favOther';
    const versionKey = kind === 'history'
      ? `h${store.historyVersion}:f${store.faviconsVersion}`
      : kind === 'bookmarks'
        ? `c${store.collectionsVersion}:f${store.faviconsVersion}`
        : `${kind}:${store.faviconsVersion}:${JSON.stringify(urls)}`;
    if (kind !== 'history' && kind !== 'bookmarks' && internalSliceCache[keyField] !== versionKey) {
      internalSliceCache.favOtherKey = versionKey;
      internalSliceCache.favOther = null;
    }
    if (internalSliceCache[keyField] === versionKey && internalSliceCache[mapField]) {
      return internalSliceCache[mapField];
    }
    const selected = {};
    for (const url of urls) {
      const host = faviconHostFor(url);
      if (!host || selected[host] !== undefined) continue;
      const icon = full[host];
      if (typeof icon === 'string' && icon) selected[host] = icon;
    }
    internalSliceCache[keyField] = versionKey;
    internalSliceCache[mapField] = selected;
    return selected;
  }

  // Each internal page only reads a few top-level fields. Sending just those
  // slices avoids serializing the entire profile (bookmarks + history + all
  // favicons + extensions + passwords) to every open internal tab whenever
  // anything changes. Unknown hosts still receive the full payload.
  internalDataForHost(host) {
    switch (host) {
      case 'bookmarks': {
        const bookmarks = this._internalBookmarksData();
        return { bookmarks, favicons: this._internalFaviconsFor('bookmarks', bookmarks.map((item) => item && item.url)) };
      }
      case 'reading-list': {
        const readingList = this._internalReadingListData();
        return { readingList, favicons: this._internalFaviconsFor('bookmarks', readingList.map((item) => item && item.url)) };
      }
      case 'history': {
        const history = this._internalHistoryData();
        this.loadClosedTabs();
        const closedTabs = (this.closedTabs || []).map((entry, index) => ({ index, url: entry.url, title: entry.title || '' }));
        return { history, closedTabs, favicons: this._internalFaviconsFor('history', history.map((item) => item && item.url)) };
      }
      case 'newtab': {
        const shortcuts = [...store.data.shortcuts];
        return { shortcuts, favicons: this._internalFaviconsFor('newtab', shortcuts.map((item) => item && item.url)) };
      }
      case 'downloads':
        return { downloads: this._internalDownloadsData() };
      case 'task-manager':
        return { processes: this.taskManagerProcesses() };
      case 'extensions':
        return { extensions: extensionShellList() };
      case 'passwords': {
        const passwords = passwordVault ? passwordVault.list() : [];
        return {
          passwords,
          declinedSites: declinedPasswordOrigins(),
          passwordVaultEncrypted: Boolean(passwordVault && passwordVault.isEncrypted()),
          favicons: this._internalFaviconsFor('passwords', passwords.map((entry) => entry && (entry.origin || entry.site))),
        };
      }
      case 'settings':
        return {
          settings: { ...store.settings },
          account: this.incognito ? null : (store.data.account ? { ...store.data.account } : null),
          sync: syncPublicState(),
          system: { defaultBrowser: isDefaultBrowser(), platform: process.platform },
        };
      case 'ai-mode':
        return { ai: aiPublicConfig() };
      default:
        return this.internalData();
    }
  }

  internalData() {
    return {
      settings: { ...store.settings },
      bookmarks: this._internalBookmarksData(),
      history: this._internalHistoryData(),
      downloads: this._internalDownloadsData(),
      extensions: extensionShellList(),
      shortcuts: [...store.data.shortcuts],
      favicons: this._internalFaviconsData(),
      zoomLevels: { ...store.data.zoomLevels },
      passwords: passwordVault ? passwordVault.list() : [],
      passwordVaultEncrypted: Boolean(passwordVault && passwordVault.isEncrypted()),
      ai: aiPublicConfig(),
      account: this.incognito ? null : (store.data.account ? { ...store.data.account } : null),
      sync: syncPublicState(),
      system: {
        defaultBrowser: isDefaultBrowser(),
        platform: process.platform,
      },
    };
  }

  async handleInternalAction(action, payload, senderTab, senderFrameUrl) {
    let actionError = null;
    let actionResult = null;
    switch (action) {
      case 'history.remove': {
        if (!this.incognito) {
          const ids = payload.ids || [];
          if (rattleRunning() && ids.length) {
            const byId = new Map((store.data.history || []).map((e) => [e.id, e.url]));
            await Promise.all(ids.map((id) => (byId.has(id) ? browserCore.removeHistory(byId.get(id)).catch(() => {}) : null)));
          }
          store.removeHistory(ids);
        }
        break;
      }
      case 'history.closed-restore': {
        this.loadClosedTabs();
        const index = Number(payload.index);
        if (Number.isInteger(index) && index >= 0 && index < this.closedTabs.length) {
          const [entry] = this.closedTabs.splice(index, 1);
          this.scheduleSessionSave();
          if (entry && entry.url) this.createTab({ url: normalizeForLoad(entry.url), activate: true, blockAudibleAutoplay: true, history: entry.history || null });
        }
        break;
      }
      case 'history.closed-remove': {
        this.loadClosedTabs();
        const index = Number(payload.index);
        if (Number.isInteger(index) && index >= 0 && index < this.closedTabs.length) {
          this.closedTabs.splice(index, 1);
          this.scheduleSessionSave();
        }
        break;
      }
      case 'history.clear':
        if (!this.incognito) {
          if (rattleRunning()) {
            try { await browserCore.clearHistory(); } catch { /* degraded: store still cleared below */ }
          }
          store.clearHistory();
        }
        break;
      case 'bookmarks.remove': {
        const existing = (store.data.bookmarks || []).find((item) => item.id === payload.id);
        if (existing && rattleRunning()) {
          try { await browserCore.removeBookmark(existing.url); } catch { /* degraded */ }
        }
        store.removeBookmark(payload.id);
        break;
      }
      case 'reading-list.add':
        try {
          store.addReadingListItem(payload || {});
          if (!this.incognito) ensureSiteFavicon(payload && payload.url);
        } catch (error) { actionError = error.message; }
        break;
      case 'reading-list.update':
        store.updateReadingListItem(payload.id, payload.patch || {});
        break;
      case 'reading-list.remove':
        store.removeReadingListItem(payload.id);
        break;
      case 'taskmanager.list':
        actionResult = { processes: this.taskManagerProcesses() };
        break;
      case 'taskmanager.end': {
        const ended = this.endTaskManagerProcess(payload && payload.pid);
        if (!ended) actionError = 'That process cannot be ended from Task Manager.';
        break;
      }
      case 'bookmarks.add': {
        if (rattleRunning() && payload && payload.url) {
          try { await browserCore.addBookmark(payload.url, payload.title || ''); } catch { /* degraded */ }
        }
        store.addBookmark(payload);
        if (!this.incognito) ensureSiteFavicon(payload && payload.url);
        break;
      }
      case 'bookmarks.export': {
        try {
          const bookmarks = store.data.bookmarks || [];
          const result = await dialog.showSaveDialog(this.win, {
            title: 'Export bookmarks',
            defaultPath: path.join(app.getPath('downloads'), 'bookmarks.html'),
            filters: [{ name: 'HTML bookmarks', extensions: ['html'] }],
          });
          if (result.canceled || !result.filePath) {
            actionResult = { exported: false, message: 'Export cancelled.' };
            break;
          }
          fs.writeFileSync(result.filePath, buildBookmarksHtml(bookmarks), 'utf8');
          actionResult = {
            exported: true,
            count: bookmarks.length,
            filePath: result.filePath,
            message: `Exported ${bookmarks.length} bookmark${bookmarks.length === 1 ? '' : 's'} to ${path.basename(result.filePath)}.`,
          };
        } catch (error) {
          actionError = error && error.message ? error.message : 'Could not export bookmarks.';
        }
        break;
      }
      case 'bookmarks.import': {
        try {
          const result = await dialog.showOpenDialog(this.win, {
            title: 'Import bookmarks',
            properties: ['openFile'],
            filters: [{ name: 'HTML bookmarks', extensions: ['html', 'htm'] }],
          });
          if (result.canceled || !result.filePaths.length) {
            actionResult = { imported: 0, message: 'Import cancelled.' };
            break;
          }
          const entries = parseBookmarksHtml(fs.readFileSync(result.filePaths[0], 'utf8'));
          const added = store.importBookmarks(entries);
          if (rattleRunning() && entries.length) {
            // Core owns the set: replay every parsed entry (idempotent).
            await Promise.allSettled(entries.map((entry) => browserCore.addBookmark(entry.url, entry.title)));
          }
          if (!this.incognito) {
            for (const entry of entries) ensureSiteFavicon(entry.url);
          }
          actionResult = {
            imported: added,
            skipped: entries.length - added,
            message: added
              ? `Imported ${added} bookmark${added === 1 ? '' : 's'}${entries.length - added ? ` (${entries.length - added} skipped as duplicates)` : ''}.`
              : 'No new bookmarks imported (all duplicates or empty file).',
          };
        } catch (error) {
          actionError = error && error.message ? error.message : 'Could not import bookmarks.';
        }
        break;
      }
      case 'account.refresh': {
        try {
          actionResult = await refreshGoogleAccount();
        } catch (error) {
          actionError = error && error.message ? error.message : 'Could not check Google account.';
        }
        break;
      }
      case 'account.signout': {
        try {
          await signOutGoogleAccount();
          actionResult = { signedOut: true };
        } catch (error) {
          actionError = error && error.message ? error.message : 'Could not sign out.';
        }
        break;
      }
      case 'sync.run': {
        if (store.settings.chromeSyncEnabled === false) {
          actionError = 'Chrome profile sync is turned off.';
          break;
        }
        const result = await syncChromeProfileNow({ showProgress: true });
        if (!result) actionError = (chromeSyncState && chromeSyncState.error) || 'Could not read your Chrome profile.';
        else actionResult = { summary: chromeSyncState.lastResult || 'Chrome profile checked', warnings: result.warnings || [] };
        break;
      }
      case 'chrome.import': {
        // One-shot, user-requested migration from the installed Chrome.
        // Reads snapshot copies only; Chrome's profile is never modified.
        // Passwords require the separate consent flag from the dialog and
        // go straight into the vault (never through the renderer/logs).
        try {
          if (this.incognito) throw new Error('Import from Chrome is not available in an Incognito window.');
          const include = (payload && payload.include) || {};
          const result = await getChromeImportTools().importFromChrome({
            store,
            userDataDir: app.getPath('userData'),
            loadExtension: syncExtensionRuntime.loadExtension,
            include,
            passwordConsent: Boolean(payload && payload.consentPasswords),
            applySettings: (patch) => this.updateSettings(patch),
            deliverPasswords: (entries) => {
              for (const entry of entries) {
                try { passwordVault.add({ origin: entry.origin, username: entry.username, password: entry.password }); }
                catch { /* invalid vault entries are skipped */ }
              }
            },
          });
          if (rattleRunning()) {
            const pending = [];
            for (const b of result.bookmarkEntries || []) pending.push(browserCore.addBookmark(b.url, b.title));
            for (const h of result.historyEntries || []) pending.push(browserCore.seedHistory(h.url, h.title, h.visitCount));
            if (pending.length) await Promise.allSettled(pending);
          }
          const parts = [];
          if (include.bookmarks !== false) parts.push(`${result.bookmarksAdded} bookmark${result.bookmarksAdded === 1 ? '' : 's'} added`);
          if (include.history !== false) parts.push(`${result.historyAdded} history entr${result.historyAdded === 1 ? 'y' : 'ies'} added`);
          if (include.readingList !== false && result.readingListAdded) parts.push(`${result.readingListAdded} reading-list item${result.readingListAdded === 1 ? '' : 's'}`);
          if (result.preferencesApplied.length) parts.push(`settings: ${result.preferencesApplied.join(', ')}`);
          if (include.extensions !== false) parts.push(`${result.extensionsAdded} extension${result.extensionsAdded === 1 ? '' : 's'} added`);
          if (result.passwordsDelivered) parts.push(`${result.passwordsDelivered} password${result.passwordsDelivered === 1 ? '' : 's'} saved to your vault`);
          actionResult = {
            summary: parts.length ? `Import complete: ${parts.join('; ')}.` : 'Import complete: nothing new was found.',
            bookmarksAdded: result.bookmarksAdded,
            historyAdded: result.historyAdded,
            historyUpdated: result.historyUpdated,
            readingListAdded: result.readingListAdded,
            preferencesApplied: result.preferencesApplied,
            preferencesSkipped: result.preferencesSkipped,
            extensionsAdded: result.extensionsAdded,
            passwordsDelivered: result.passwordsDelivered,
            passwordsSkipped: result.passwordsSkipped,
            passwordsNote: result.passwordsNote || '',
            warnings: result.warnings || [],
          };
        } catch (error) {
          actionError = error && error.message ? error.message : 'Import from Chrome failed.';
        }
        break;
      }
      case 'extensions.options': {
        const ext = (store.data.extensions || []).find((item) => item.id === payload.id);
        if (!ext || !ext.enabled) { actionError = 'Enable this extension first.'; break; }
        await awaitHeavyExtensionsLoaded('options');
        const manifest = getExtensionCompat().readManifest(ext.path);
        const page = manifest && (manifest.options_ui && manifest.options_ui.page ? manifest.options_ui.page : manifest.options_page);
        if (!page) { actionError = 'This extension has no options page.'; break; }
        const runtimeId = ext.runtimeId || ext.id;
        this.createTab({ url: `chrome-extension://${runtimeId}/${String(page).replace(/^\/+/, '')}`, activate: true });
        break;
      }
      case 'extensions.action': {
        const ext = (store.data.extensions || []).find((item) => item.id === payload.id);
        if (!ext || !ext.enabled) { actionError = 'Enable this extension first.'; break; }
        await awaitHeavyExtensionsLoaded('action');
        const manifest = getExtensionCompat().readManifest(ext.path);
        const action = (manifest && manifest.action) || {};
        const runtimeId = ext.runtimeId || ext.id;
        // A real shell/internal-page action click is the user invocation that
        // grants activeTab. Merely declaring the permission is not enough.
        grantExtensionActiveTab(runtimeId, senderTab || this.activeTab());
        if (action.default_popup) {
          this.createTab({ url: `chrome-extension://${runtimeId}/${String(action.default_popup).replace(/^\/+/, '')}`, activate: true });
          actionResult = { opened: 'popup' };
          break;
        }
        let bridgeWin = null;
        try {
          bridgeWin = new BrowserWindow({
            show: false,
            width: 420,
            height: 320,
            webPreferences: { partition: PERSIST_PARTITION, contextIsolation: true, sandbox: true },
          });
          await bridgeWin.loadURL(`chrome-extension://${runtimeId}/rattle-compat-page.html`);
          const pageUrl = (senderTab && senderTab.actualUrl) || '';
          await bridgeWin.webContents.executeJavaScript(`(() => { try { chrome.runtime.sendMessage({ __rattleCompat: 'action-click', url: ${JSON.stringify(pageUrl)} }, () => {}); } catch (error) {} return true; })()`);
          await new Promise((resolve) => setTimeout(resolve, 350));
          actionResult = { clicked: true };
        } catch (error) {
          actionError = `Could not run ${ext.name}: ${error && error.message ? error.message : error}`;
        } finally {
          try { if (bridgeWin && !bridgeWin.isDestroyed()) bridgeWin.destroy(); } catch { /* ignore */ }
        }
        break;
      }
      case 'safety.check': {
        const safeOn = store.settings.safeBrowsing !== false;
        const syncOn = store.settings.chromeSyncEnabled !== false;
        const feedUrl = process.env.RATTLE_UPDATE_FEED || store.settings.updateFeed || '';
        const notes = [];
        if (safeOn) notes.push('Safe Browsing is on');
        else notes.push('Safe Browsing is turned off');
        notes.push(syncOn ? 'Chrome profile sync is enabled' : 'Chrome profile sync is off');
        notes.push(feedUrl ? 'An update feed is configured' : 'No update feed is configured');
        actionResult = {
          summary: `${safeOn ? 'No immediate actions needed.' : 'Review your Safe Browsing setting.'} ${notes.join('; ')}.`,
        };
        break;
      }
      case 'system.make-default': {
        try {
          registerDefaultProtocols(app, { appRoot: APP_ROOT });
          registerWebFileAssociations({ appRoot: APP_ROOT });
          registerWindowsBrowserCapabilities({ appRoot: APP_ROOT });
          // Registration can change the OS result immediately; do not return
          // the previous cached "not default" status to the Settings page.
          defaultBrowserCheckedAt = 0;
          if (process.platform === 'win32') {
            await shell.openExternal('ms-settings:defaultapps');
          }
          actionResult = { defaultBrowser: isDefaultBrowser() };
        } catch (error) {
          actionError = error && error.message ? error.message : 'Could not open default browser settings.';
        }
        break;
      }
      case 'system.open-proxy-settings': {
        try {
          const target = process.platform === 'win32'
            ? 'ms-settings:network-proxy'
            : process.platform === 'darwin'
              ? 'x-apple.systempreferences:com.apple.preference.network'
              : '';
          if (!target) {
            actionError = 'Open your system network settings to configure a proxy.';
            break;
          }
          await shell.openExternal(target);
        } catch (error) {
          actionError = error && error.message ? error.message : 'Could not open proxy settings.';
        }
        break;
      }
      case 'app.relaunch': {
        setImmediate(() => {
          app.relaunch();
          app.exit(0);
        });
        break;
      }
      case 'updates.check': {
        try {
          const feedUrl = process.env.RATTLE_UPDATE_FEED || store.settings.updateFeed || '';
          actionResult = await getUpdateTools().checkForUpdate({
            feedUrl,
            currentVersion: app.getVersion(),
            fetchImpl: (url, init) => net.fetch(url, init),
          });
        } catch (error) {
          actionError = error && error.message ? error.message : 'Update check failed.';
        }
        break;
      }
      case 'updates.download': {
        try {
          const url = String(payload.url || '');
          const version = String(payload.version || 'update');
          const directory = store.settings.downloadDirectory || app.getPath('downloads');
          let destPath = path.join(directory, getUpdateTools().updateFileName(version, url));
          if (fs.existsSync(destPath)) {
            const ext = path.extname(destPath);
            destPath = `${destPath.slice(0, destPath.length - ext.length)} (${Date.now()})${ext}`;
          }
          actionResult = await getUpdateTools().downloadUpdate({
            url,
            sha256: typeof payload.sha256 === 'string' ? payload.sha256 : '',
            destPath,
            fetchImpl: (target, init) => net.fetch(target, init),
          });
          try { shell.showItemInFolder(destPath); } catch { /* ignore */ }
        } catch (error) {
          actionError = error && error.message ? error.message : 'Update download failed.';
        }
        break;
      }
      case 'ai.configure': {
        try {
          const patch = payload || {};
          const configPatch = {};
          if (patch.provider != null) configPatch.provider = patch.provider;
          if (patch.endpoint != null) configPatch.endpoint = patch.endpoint;
          if (patch.model != null) configPatch.model = patch.model;
          aiConfig = store.updateAiConfig(configPatch);
          if (patch.clearKey) {
            aiApiKey = '';
            saveAiKeyToDisk();
          } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
            aiApiKey = patch.apiKey.trim();
            saveAiKeyToDisk();
          }
        } catch (error) {
          actionError = error && error.message ? error.message : 'Could not save AI settings.';
        }
        break;
      }
      case 'ai.chat': {
        if (store.settings.aiEnabled !== true) {
          actionError = 'AI features are turned off in Settings \u2192 AI innovations.';
          break;
        }
        try {
          const messages = Array.isArray(payload.messages) ? payload.messages : [];
          const options = { timeoutMs: 60000 };
          if (typeof payload.pageContext === 'string' && payload.pageContext.trim()) {
            options.system = `You are AI Mode in Rattle Chrome, a helpful, concise assistant. The user shared this page context:\n${payload.pageContext.trim().slice(0, 6000)}`;
          }
          const text = await aiTools.sendChat(aiConfig, messages, aiApiKey, options);
          actionResult = { text };
        } catch (error) {
          actionError = error && error.message ? error.message : 'AI request failed.';
        }
        break;
      }
      case 'certificate.proceed': {
        const tab = senderTab || this.activeTab();
        const target = normalizeForLoad(payload.url || '');
        if (tab && /^https?:\/\//i.test(target)) {
          try {
            const parsed = new URL(target);
            if (/^https?:$/i.test(parsed.protocol)) certificateBypassHosts.add(parsed.hostname.toLowerCase());
          } catch { /* ignore */ }
          this.navigateTab(tab, target, target);
        }
        break;
      }
      case 'safety.continue': {
        const tab = senderTab || this.activeTab();
        const target = normalizeForLoad(payload.url || '');
        if (tab && /^https?:\/\//i.test(target)) {
          this.safetyBypass.add(target);
          tab.safetyBypass = tab.safetyBypass || new Set();
          this.navigateTab(tab, target, target);
        }
        break;
      }
      case 'safety.back': {
        const tab = senderTab || this.activeTab();
        if (!tab) break;
        let wentBack = false;
        try {
          if (tab.wc && tab.wc.navigationHistory.canGoBack()) {
            rattleExpectBackForward(tab);
            tab.wc.navigationHistory.goBack();
            wentBack = true;
          }
        } catch { /* ignore */ }
        if (wentBack) {
          const nid = rattleNumericTabId(tab);
          if (rattleRunning() && nid != null) {
            browserCore.goBack(nid).then((st) => this._applyRattleTabState(tab, st)).catch(() => {});
          }
        } else this.navigateTab(tab, 'rattle://newtab/');
        break;
      }
      case 'favicons.ensure': {
        if (this.incognito) break;
        const urls = Array.isArray(payload.urls) ? payload.urls : [];
        const seenHosts = new Set();
        for (const candidate of urls.slice(0, 40)) {
          if (typeof candidate !== 'string') continue;
          const host = faviconHostFor(candidate);
          if (!host || seenHosts.has(host)) continue;
          seenHosts.add(host);
          if (seenHosts.size > 16) break;
          ensureSiteFavicon(candidate);
        }
        break;
      }
      case 'bookmarks.update':
        store.updateBookmark(payload.id, payload.patch || {});
        break;
      case 'settings.update':
        this.updateSettings(payload.patch || {});
        break;
      case 'passwords.add': {
        try { passwordVault.add(payload || {}); } catch (error) { actionError = error.message; }
        break;
      }
      case 'passwords.update': {
        try {
          if (!passwordVault.update(payload.id, payload.patch || {})) actionError = 'This password no longer exists.';
        } catch (error) { actionError = error.message; }
        break;
      }
      case 'passwords.remove': {
        try { passwordVault.remove(payload.id); } catch (error) { actionError = error.message; }
        break;
      }
      case 'passwords.import-csv': {
        // The Password Manager page reads a user-chosen CSV file (a Chrome
        // or Firefox passwords export) and hands the text here; parsing and
        // dedupe happen in the vault, which commits once. Incognito never
        // writes passwords, so it never imports either.
        if (this.incognito) { actionError = 'Importing passwords is not available in an Incognito window.'; break; }
        if (!passwordVault) { actionError = 'Password vault unavailable.'; break; }
        const csvText = payload && typeof payload.text === 'string' ? payload.text : '';
        if (!csvText) { actionError = 'No CSV content was provided.'; break; }
        try {
          actionResult = passwordVault.importCsv(csvText);
        } catch (error) {
          actionError = error.message === 'Not a passwords CSV'
            ? 'That file does not look like a passwords CSV export (expected columns like name,url,username,password,note).'
            : error.message;
        }
        break;
      }
      case 'passwords.breach-check': {
        // On-demand compromised-password assessment (Password Manager
        // "Check compromised" button). Uses the HIBP range API in
        // k-anonymity mode: only the first 5 hex chars of each password's
        // SHA-1 leave the device (see breach-check.js). Results are cached
        // by full hash for the app session so repeat checks are free, and
        // only ids/counts (never passwords) are returned to the page.
        if (this.incognito) { actionError = 'Password checking is not available in an Incognito window.'; break; }
        if (!passwordVault) { actionError = 'Password vault unavailable.'; break; }
        const entries = passwordVault.list();
        const compromised = [];
        let unknown = 0;
        const queue = entries.map((entry) => ({ entry, hash: breachSha1Hex(entry.password) }));
        const worker = async () => {
          while (queue.length) {
            const { entry, hash } = queue.shift();
            let count = breachCheckCache.get(hash);
            if (count === undefined) {
              try {
                count = (await checkPasswordBreach(entry.password)).count;
                if (breachCheckCache.size >= 5000) breachCheckCache.clear();
                breachCheckCache.set(hash, count);
              } catch {
                unknown += 1;
                continue;
              }
            }
            if (count > 0) compromised.push({ id: entry.id, site: entry.site, username: entry.username, count });
          }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
        actionResult = { checked: entries.length - unknown, unknown, compromised };
        break;
      }
      case 'passwords.touch': {
        try { passwordVault.touch(payload.id); } catch (error) { actionError = error.message; }
        break;
      }
      case 'passwords.autofill-availability': {
        // Called from tab preloads on login-field focus. The origin is
        // derived from Electron's sender frame (never page-supplied data,
        // so a lookalike page cannot claim another site's origin), and
        // only display labels come back — passwords move only on the
        // explicit pick in passwords.fill below.
        const origin = senderOriginForPasswordAction(senderTab, senderFrameUrl);
        const items = (!this.incognito && passwordVault && origin)
          ? passwordVault.find(origin).map((e) => ({ id: e.id, label: e.username || e.site || origin, detail: '••••••••' }))
          : [];
        actionResult = { enabled: items.length > 0, kind: 'password', items };
        break;
      }
      case 'passwords.fill': {
        if (this.incognito) { actionError = 'Password autofill is not available in an Incognito window.'; break; }
        if (!passwordVault) { actionError = 'Password vault unavailable.'; break; }
        const origin = senderOriginForPasswordAction(senderTab, senderFrameUrl);
        const entry = passwordVault.list().find((e) => e.id === (payload && payload.id));
        if (!entry || !origin || entry.origin !== origin) {
          actionError = 'That password is for a different site.';
          break;
        }
        try { passwordVault.touch(entry.id); } catch { /* best effort */ }
        actionResult = { kind: 'password', fill: { username: entry.username, password: entry.password } };
        break;
      }
      case 'passwords.save-check': {
        // A login form was submitted (detected by the tab preload). The
        // typed password is deliberately NOT part of this request — only
        // the username — so deciding whether to offer a save never moves
        // the secret. The password is sent only if the user clicks Save
        // (passwords.save-from-page), and the origin always comes from
        // Electron's sender frame, never from page-supplied data.
        const origin = senderOriginForPasswordAction(senderTab, senderFrameUrl);
        if (this.incognito || !passwordVault || !origin
          || store.settings.offerToSavePasswords === false) {
          actionResult = { offer: false, kind: 'password' };
          break;
        }
        if (declinedPasswordOrigins().includes(origin)) {
          actionResult = { offer: false, kind: 'password' };
          break;
        }
        const username = payload && typeof payload.username === 'string' ? payload.username : '';
        const existing = passwordVault.find(origin).find((e) => e.username === username);
        actionResult = { offer: !existing, exists: Boolean(existing), kind: 'password' };
        break;
      }
      case 'passwords.save-from-page': {
        if (this.incognito) { actionError = 'Passwords cannot be saved from an Incognito window.'; break; }
        if (!passwordVault) { actionError = 'Password vault unavailable.'; break; }
        if (store.settings.offerToSavePasswords === false) {
          actionError = 'Saving passwords is turned off in Settings.';
          break;
        }
        const origin = senderOriginForPasswordAction(senderTab, senderFrameUrl);
        if (!origin) { actionError = 'Could not determine the site origin.'; break; }
        if (declinedPasswordOrigins().includes(origin)) {
          actionError = 'This site is on your never-save list.';
          break;
        }
        try {
          const saved = passwordVault.add({
            origin,
            username: payload && typeof payload.username === 'string' ? payload.username : '',
            password: payload && typeof payload.password === 'string' ? payload.password : '',
          });
          actionResult = { saved: true, id: saved.id, kind: 'password' };
        } catch (error) { actionError = error.message; }
        break;
      }
      case 'passwords.decline': {
        const origin = senderOriginForPasswordAction(senderTab, senderFrameUrl);
        if (origin) {
          const list = declinedPasswordOrigins();
          if (!list.includes(origin)) {
            list.push(origin);
            persistDeclinedPasswordOrigins(list);
          }
          actionResult = { declined: true, kind: 'password' };
        }
        break;
      }
      case 'passwords.undecline': {
        let origin = '';
        try { origin = normalizePasswordOrigin(payload && payload.origin); } catch { origin = ''; }
        if (origin) {
          persistDeclinedPasswordOrigins(declinedPasswordOrigins().filter((o) => o !== origin));
        }
        actionResult = { declinedSites: declinedPasswordOrigins(), kind: 'password' };
        break;
      }
      case 'autofill.profiles.list': {
        actionResult = { profiles: this.incognito ? [] : store.listAutofillProfiles() };
        break;
      }
      case 'autofill.profiles.add': {
        try {
          if (this.incognito) throw new Error('Autofill profiles cannot be saved from an Incognito window.');
          store.addAutofillProfile(payload || {});
        } catch (error) { actionError = error.message; }
        actionResult = { profiles: store.listAutofillProfiles() };
        break;
      }
      case 'autofill.profiles.remove': {
        if (this.incognito) { actionError = 'Not available in an Incognito window.'; break; }
        store.deleteAutofillProfile(payload && payload.id);
        actionResult = { profiles: store.listAutofillProfiles() };
        break;
      }
      case 'autofill.cards.list': {
        actionResult = {
          cards: this.incognito || !paymentVault ? [] : paymentVault.list(),
          encrypted: paymentVault ? paymentVault.isEncrypted() : false,
        };
        break;
      }
      case 'autofill.cards.add': {
        try {
          if (this.incognito) throw new Error('Payment methods cannot be saved from an Incognito window.');
          if (!paymentVault) throw new Error('Payment vault unavailable.');
          paymentVault.add(payload || {});
        } catch (error) { actionError = error.message; }
        actionResult = { cards: paymentVault ? paymentVault.list() : [], encrypted: paymentVault ? paymentVault.isEncrypted() : false };
        break;
      }
      case 'autofill.cards.remove': {
        if (this.incognito || !paymentVault) { actionError = 'Not available in an Incognito window.'; break; }
        paymentVault.remove(payload && payload.id);
        actionResult = { cards: paymentVault.list(), encrypted: paymentVault.isEncrypted() };
        break;
      }
      case 'autofill.availability': {
        // Called from tab preloads on field focus. Returns only display
        // labels (and masked card info) — never a card number.
        const kind = payload && payload.kind === 'card' ? 'card' : 'address';
        if (this.incognito) { actionResult = { enabled: false, kind, items: [] }; break; }
        if (kind === 'card') {
          const enabled = store.settings.autofillPayments === true && Boolean(paymentVault);
          actionResult = {
            enabled,
            kind,
            items: enabled ? paymentVault.list().map((c) => ({ id: c.id, label: c.label, detail: `${c.brand} •••• ${c.last4}` })) : [],
          };
        } else {
          const enabled = store.settings.autofillAddresses === true;
          actionResult = {
            enabled,
            kind,
            items: enabled ? store.listAutofillProfiles().map((p) => ({
              id: p.id,
              label: p.label || p.name || 'Address',
              detail: [p.street, p.city, p.zip].filter(Boolean).join(', '),
            })) : [],
          };
        }
        break;
      }
      case 'autofill.fill': {
        // One explicit user pick -> the fields for that single profile/card.
        const kind = payload && payload.kind === 'card' ? 'card' : 'address';
        if (this.incognito) { actionError = 'Autofill is not available in an Incognito window.'; break; }
        if (kind === 'card') {
          if (store.settings.autofillPayments !== true || !paymentVault) { actionError = 'Payment autofill is turned off.'; break; }
          const fill = paymentVault.fillPayload(payload && payload.id);
          if (!fill) { actionError = 'That payment method no longer exists.'; break; }
          actionResult = { kind, fill };
        } else {
          if (store.settings.autofillAddresses !== true) { actionError = 'Address autofill is turned off.'; break; }
          const profile = store.listAutofillProfiles().find((p) => p.id === (payload && payload.id));
          if (!profile) { actionError = 'That address no longer exists.'; break; }
          actionResult = { kind, fill: profile };
        }
        break;
      }
      case 'shortcuts.add':
        store.addShortcut(payload);
        if (!this.incognito) ensureSiteFavicon(payload && payload.url);
        break;
      case 'shortcuts.remove':
        store.removeShortcut(payload.url);
        break;
      case 'downloads.start-drag': {
        // Drag a completed download out of the browser (Chrome parity):
        // the downloads page fires this from its dragstart handler.
        const rec = this.allDownloads().find((e) => e.id === (payload && payload.id));
        const wc = senderTab && senderTab.wc;
        if (rec && rec.state === 'completed' && rec.path && fs.existsSync(rec.path) && wc && !wc.isDestroyed()) {
          try {
            if (!this._dragIcon) {
              this._dragIcon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==');
            }
            wc.startDrag({ file: rec.path, icon: this._dragIcon });
          } catch (error) { actionError = error.message; }
        } else {
          actionError = 'Only completed downloads can be dragged out.';
        }
        break;
      }
      case 'siteinfo.observed-cert': {
        // Test/debug surface for the certificate observer: returns the
        // summary of the certificate Chromium presented for a host on a
        // real connection (public cert data only), or null.
        try {
          const host = new URL(String((payload && payload.url) || '')).hostname.toLowerCase();
          actionResult = { host, observed: observedCertificates.get(host) || null };
        } catch { actionResult = { host: '', observed: null }; }
        break;
      }
      case 'print.source': {
        let printers = [];
        try {
          if (senderTab && senderTab.wc && !senderTab.wc.isDestroyed()) {
            printers = await senderTab.wc.getPrintersAsync();
          }
        } catch { printers = []; }
        actionResult = senderTab && senderTab._printSourceUrl
          ? {
              url: senderTab._printSourceUrl,
              title: senderTab._printSourceTitle || '',
              printers: printers.map((p) => ({ name: p.name, isDefault: Boolean(p.isDefault) })),
              recents: printDestinationRecents().filter((v) => v === 'pdf' || printers.some((p) => p.name === v)),
            }
          : { expired: true };
        break;
      }
      case 'print.preview': {
        try {
          const rendered = await this._renderPrintPdf(senderTab, (payload && payload.options) || {});
          actionResult = { pdfBase64: rendered.buffer.toString('base64'), pages: rendered.pages };
        } catch (error) { actionError = error.message; }
        break;
      }
      case 'print.run': {
        try {
          const destination = String((payload && payload.destination) || 'pdf');
          const options = (payload && payload.options) || {};
          if (destination === 'pdf') {
            const rendered = await this._renderPrintPdf(senderTab, options);
            const base = sanitizePrintFilename(senderTab && senderTab._printSourceTitle);
            const downloadsDir = (store.settings && store.settings.downloadDirectory) || app.getPath('downloads');
            const chosen = await dialog.showSaveDialog(this.win, {
              title: 'Save as PDF',
              defaultPath: path.join(downloadsDir, `${base}.pdf`),
              filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
            });
            if (chosen.canceled || !chosen.filePath) {
              actionResult = { cancelled: true };
            } else {
              fs.writeFileSync(chosen.filePath, rendered.buffer);
              rememberPrintDestination('pdf');
              actionResult = { saved: true, path: chosen.filePath };
            }
          } else {
            const wc = await this._printSourceContents(senderTab);
            const mapped = mapPrintOptions({
              ...options,
              headerTitle: (senderTab && senderTab._printSourceTitle) || '',
              headerUrl: (senderTab && senderTab._printSourceUrl) || '',
            });
            await new Promise((resolve, reject) => {
              wc.print({ silent: true, deviceName: destination, ...mapped.print },
                (success, reason) => (success ? resolve() : reject(new Error(reason || 'Printing failed'))));
            });
            rememberPrintDestination(destination);
            actionResult = { printed: true };
          }
        } catch (error) { actionError = error.message; }
        break;
      }
      case 'print.close': {
        const tab = senderTab;
        if (tab && tab.wc && !tab.wc.isDestroyed()) {
          let wentBack = false;
          try {
            if (tab.wc.navigationHistory.canGoBack()) {
              rattleExpectBackForward(tab);
              tab.wc.navigationHistory.goBack();
              wentBack = true;
            }
          } catch { /* fall through to close */ }
          if (!wentBack) this.closeTab(tab.id);
        } else if (tab) {
          this.closeTab(tab.id);
        }
        break;
      }
      case 'lens.info': {
        const infoUrl = senderTab && senderTab._lensImageUrl;
        actionResult = infoUrl && /^https?:\/\//i.test(infoUrl) && isAllowedUrlFrom(senderTab.actualUrl, infoUrl)
          ? { url: infoUrl, sourceUrl: senderTab._lensSourceUrl || '' }
          : { expired: true };
        break;
      }
      case 'lens.search': {
        const imageUrl = senderTab && senderTab._lensImageUrl;
        if (!imageUrl || !/^https?:\/\//i.test(imageUrl) || !isAllowedUrlFrom(senderTab.actualUrl, imageUrl)) {
          actionError = 'This Lens search has expired. Right-click the image and choose Search image with Google Lens again.';
          break;
        }
        const target = this.lensSearchUrl(imageUrl);
        this.createTab({ url: target, activate: true, blockAudibleAutoplay: true });
        actionResult = { opened: true };
        break;
      }
      case 'lens.open-page':
        this.createTab({ url: 'https://lens.google.com/', activate: true, blockAudibleAutoplay: true });
        actionResult = { opened: true };
        break;
      case 'lens.close': {
        const tab = senderTab;
        if (tab && tab.wc && !tab.wc.isDestroyed()) {
          let wentBack = false;
          try {
            if (tab.wc.navigationHistory.canGoBack()) {
              rattleExpectBackForward(tab);
              tab.wc.navigationHistory.goBack();
              wentBack = true;
            }
          } catch { /* fall through to close */ }
          if (!wentBack) this.closeTab(tab.id);
        } else if (tab) {
          this.closeTab(tab.id);
        }
        break;
      }
      case 'savepage.info': {
        actionResult = senderTab && senderTab._saveSourceUrl
          ? {
              url: senderTab._saveSourceUrl,
              title: senderTab._saveSourceTitle || '',
              defaultName: sanitizePrintFilename(senderTab._saveSourceTitle || 'page'),
            }
          : { expired: true };
        break;
      }
      case 'savepage.run': {
        try {
          const format = (payload && payload.format) || 'complete';
          const saveType = format === 'single' ? 'MHTML' : format === 'htmlonly' ? 'HTMLOnly' : 'HTMLComplete';
          const ext = format === 'single' ? '.mhtml' : '.html';
          let stem = String((payload && payload.filename) || '')
            .replace(/[\\/:*?"<>|]+/g, ' ')
            .replace(/\.(html?|mhtml|mht)$/i, '')
            .replace(/\s+/g, ' ').trim().slice(0, 120).trim();
          if (!stem) stem = sanitizePrintFilename(senderTab && senderTab._saveSourceTitle);
          const dir = (store.settings && store.settings.downloadDirectory) || app.getPath('downloads');
          fs.mkdirSync(dir, { recursive: true });
          const fullPath = path.join(dir, `${stem}${ext}`);
          const wc = await this._saveSourceContents(senderTab);
          await wc.savePage(fullPath, saveType);
          actionResult = { saved: true, path: fullPath, format };
        } catch (error) { actionError = error.message; }
        break;
      }
      case 'savepage.close': {
        const tab = senderTab;
        if (tab && tab.wc && !tab.wc.isDestroyed()) {
          let wentBack = false;
          try {
            if (tab.wc.navigationHistory.canGoBack()) {
              rattleExpectBackForward(tab);
              tab.wc.navigationHistory.goBack();
              wentBack = true;
            }
          } catch { /* fall through to close */ }
          if (!wentBack) this.closeTab(tab.id);
        } else if (tab) {
          this.closeTab(tab.id);
        }
        break;
      }
      case 'downloads.open':
      case 'downloads.show':
      case 'downloads.remove':
      case 'downloads.clear':
      case 'downloads.pause':
      case 'downloads.resume':
      case 'downloads.cancel':
        await this.downloadAction(action.split('.')[1], payload || {});
        break;
      case 'clear-browsing-data':
        this.openClearDataDialog();
        break;
      case 'reset-settings':
        this.updateSettings({ ...require('./store').DEFAULT_SETTINGS });
        break;
      case 'navigate': {
        const tab = senderTab || this.activeTab();
        if (tab) this.navigateTabResolved(tab, resolveInput(payload.input));
        break;
      }
      case 'open-url': {
        const tab = senderTab || this.activeTab();
        if (tab) this.navigateTab(tab, payload.url);
        break;
      }
      case 'new-tab': {
        const background = Boolean(payload.background);
        this.createTab({
          url: normalizeForLoad(payload.url || 'rattle://newtab/'),
          activate: !background,
          background,
          focusOmnibox: !payload.url && !background,
          blockAudibleAutoplay: Boolean(payload.url),
        });
        break;
      }
      case 'new-window':
        createBrowserWindow({ incognito: this.incognito, initialUrl: payload.url || null });
        break;
      case 'open-external':
        if (/^(https?:|mailto:)/i.test(payload.url || '')) await shell.openExternal(payload.url);
        break;
      case 'choose-download-dir': {
        const result = await dialog.showOpenDialog(this.win, {
          title: 'Select download folder',
          defaultPath: store.settings.downloadDirectory || app.getPath('downloads'),
          properties: ['openDirectory', 'createDirectory'],
        });
        if (!result.canceled && result.filePaths[0]) {
          this.updateSettings({ downloadDirectory: result.filePaths[0] });
        }
        break;
      }
      case 'extensions.load': {
        try {
          const result = await dialog.showOpenDialog(this.win, {
            title: 'Select the extension directory',
            properties: ['openDirectory'],
          });
          if (result.canceled || !result.filePaths[0]) break;
          const dir = result.filePaths[0];
          const manifestPath = path.join(dir, 'manifest.json');
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          const existing = store.data.extensions.find((ext) => ext && ext.path && path.resolve(ext.path) === path.resolve(dir));
          setExtensionRestored(existing, false);
          const ses = session.fromPartition(PERSIST_PARTITION);
          prepareExtensionForLoad(dir);
          const loaded = await ses.loadExtension(dir, { allowFileAccess: true });
          dnrRegisterExtension(dir, loaded, { id: loaded.id, runtimeId: loaded.id });
          if (!store.data.extensions.some((ext) => ext.id === loaded.id)) {
            store.upsertExtension({
              id: loaded.id,
              runtimeId: loaded.id,
              name: loaded.name || manifest.name || 'Unnamed extension',
              version: loaded.version || manifest.version || '',
              description: manifest.description || '',
              path: dir,
              enabled: true,
              loadedAt: Date.now(),
              updatedAt: Date.now(),
              source: 'unpacked',
            });
          }
        } catch (error) {
          actionError = `Could not load extension: ${error.message}`;
        }
        break;
      }
      case 'extensions.install-store': {
        // Stream a Chrome Web Store CRX to a temporary file, strip its header,
        // unpack it into the profile and load it through Electron's runtime.
        const extensionId = getCrxTools().parseExtensionId(payload.input);
        if (!extensionId) {
          actionError = 'Enter a valid Chrome Web Store link or 32-character extension ID.';
          break;
        }
        const ses = session.fromPartition(PERSIST_PARTITION);
        const existing = store.data.extensions.find((ext) => ext.id === extensionId);
        const destDir = path.join(app.getPath('userData'), 'extensions', extensionId);
        let temporaryDirectory = '';
        try {
          temporaryDirectory = fs.mkdtempSync(path.join(app.getPath('userData'), '.crx-store-'));
          const crxPath = path.join(temporaryDirectory, 'extension.crx');
          await getCrxTools().downloadCrxToFile(extensionId, crxPath, { prodVersion: process.versions.chrome });
          getCrxTools().installCrxFile(crxPath, destDir);
          const manifest = JSON.parse(fs.readFileSync(path.join(destDir, 'manifest.json'), 'utf8'));
          setExtensionRestored(existing || { id: extensionId, runtimeId: existing && existing.runtimeId }, false);
          if (existing) {
            try { ses.removeExtension(existing.runtimeId || extensionId); } catch { /* not loaded yet */ }
            dnrUnregisterExtension(existing.runtimeId, extensionId);
          }
          prepareExtensionForLoad(destDir);
          const loaded = await ses.loadExtension(destDir, { allowFileAccess: true });
          const entry = {
            id: extensionId,
            runtimeId: loaded.id || extensionId,
            name: loaded.name || manifest.name || 'Unnamed extension',
            version: loaded.version || manifest.version || '',
            description: manifest.description || '',
            path: destDir,
            enabled: true,
            loadedAt: Date.now(),
            updatedAt: Date.now(),
            source: 'store',
          };
          store.upsertExtension(entry);
          dnrRegisterExtension(destDir, loaded, entry);
        } catch (error) {
          if (existing) {
            store.setExtensionEnabled(existing.id, false);
          } else {
            try { fs.rmSync(destDir, { recursive: true, force: true }); } catch { /* ignore */ }
          }
          actionError = `Could not install extension: ${error && error.message ? error.message : error}`;
        } finally {
          if (temporaryDirectory) {
            try { fs.rmSync(temporaryDirectory, { recursive: true, force: true }); } catch { /* ignore */ }
          }
        }
        break;
      }
      case 'extensions.remove': {
        const ext = store.data.extensions.find((item) => item.id === payload.id);
        try {
          const ses = session.fromPartition(PERSIST_PARTITION);
          for (const candidate of [ext && ext.runtimeId, payload.id]) {
            if (!candidate) continue;
            try { ses.removeExtension(candidate); } catch { /* extension may already be gone */ }
            dnrUnregisterExtension(candidate);
          }
        } catch { /* extension may already be gone */ }
        clearExtensionRuntimeStateFor([ext && ext.runtimeId, payload.id]);
        setExtensionRestored(ext || { id: payload.id }, false);
        store.removeExtension(payload.id);
        // Store-installed extensions live under <userData>/extensions/<id>; clean up.
        try {
          const storeRoot = path.join(app.getPath('userData'), 'extensions');
          if (ext && ext.path && path.resolve(ext.path).startsWith(path.resolve(storeRoot) + path.sep)) {
            fs.rmSync(ext.path, { recursive: true, force: true });
          }
        } catch { /* ignore */ }
        break;
      }
      case 'extensions.toggle': {
        const ext = store.data.extensions.find((item) => item.id === payload.id);
        if (ext) {
          try {
            const ses = session.fromPartition(PERSIST_PARTITION);
            if (ext.enabled) {
              ses.removeExtension(ext.runtimeId || ext.id);
              dnrUnregisterExtension(ext.runtimeId, ext.id);
              clearExtensionRuntimeStateFor([ext.runtimeId, ext.id]);
              setExtensionRestored(ext, false);
              store.setExtensionEnabled(ext.id, false);
            } else {
              setExtensionRestored(ext, true);
              prepareExtensionForLoad(ext.path);
              const loaded = await ses.loadExtension(ext.path, { allowFileAccess: true });
              if (loaded && loaded.id) ext.runtimeId = loaded.id;
              setExtensionRestored(ext, true);
              dnrRegisterExtension(ext.path, loaded, ext);
              store.setExtensionEnabled(ext.id, true);
            }
          } catch (error) {
            if (!ext.enabled) setExtensionRestored(ext, false);
            actionError = `Could not ${ext.enabled ? 'disable' : 'enable'} extension: ${error.message}`;
          }
        }
        break;
      }
      default:
        break;
    }
    broadcastState();
    broadcastInternalData();
    const responseHost = senderTab ? internalPageKind(internalPageHost(senderTab)) : '';
    return {
      ...this.internalDataForHost(responseHost),
      ...(actionError ? { actionError } : {}),
      ...(actionResult ? { actionResult } : {}),
    };
  }

  // Accessibility: reduce-motion CSS (animations/transitions ~disabled).
  _applyReduceMotion(tab) {
    const wc = tab && tab.wc;
    if (!wc || wc.isDestroyed()) return;
    const enabled = Boolean(store && store.settings && store.settings.reduceMotion);
    if (enabled) {
      if (tab._reduceMotionKey) return;
      wc.insertCSS('@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:0.01ms !important;animation-iteration-count:1 !important;transition-duration:0.01ms !important;scroll-behavior:auto !important}}')
        .then((key) => { tab._reduceMotionKey = key; })
        .catch(() => {});
    } else if (tab._reduceMotionKey) {
      const key = tab._reduceMotionKey;
      tab._reduceMotionKey = null;
      wc.removeInsertedCSS(key).catch(() => {});
    }
  }

  updateSettings(patch) {
    store.updateSettings(patch);
    if (patch && (Object.prototype.hasOwnProperty.call(patch, 'spellCheckerEnabled') || Object.prototype.hasOwnProperty.call(patch, 'language'))) {
      applySpellCheckerToAllSessions();
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'reduceMotion')) {
      for (const controller of controllers) {
        for (const tab of controller.tabs.values()) controller._applyReduceMotion(tab);
      }
    }
    for (const controller of controllers) {
      applyTitleBarColors(controller);
      // Toggling the bookmarks bar changes the chrome height, so the active
      // tab's native view must be re-laid out immediately.
      controller.layout();
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'defaultZoom')) {
      const def = defaultZoomFactor();
      for (const controller of controllers) {
        for (const tab of controller.tabs.values()) {
          if (!tab.wc || tab.wc.isDestroyed()) continue;
          const key = zoomKeyFor(controller.currentUrlFor(tab) || tab.actualUrl);
          if (!controller.incognito && key && Object.prototype.hasOwnProperty.call(store.data.zoomLevels, key)) continue;
          tab.zoom = def;
          try { tab.wc.setZoomFactor(def); } catch { /* ignore */ }
        }
        controller.notifyState();
      }
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'chromeSyncEnabled') && store.settings.chromeSyncEnabled !== false) {
      syncChromeProfileNow().catch(() => {});
    }
    broadcastState();
    broadcastInternalData();
  }

  // ----- shortcuts -----

  handleShortcutInput(event, input, context = 'tab') {
    if (!input || input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    const shift = input.shift;
    const alt = input.alt;
    const key = String(input.key || '').toLowerCase();
    const repeat = Boolean(input.isAutoRepeat);
    const isFindSource = false;
    const consume = () => event.preventDefault();
    const once = () => {
      if (repeat) {
        consume();
        return false;
      }
      return true;
    };
    const active = this.activeTab();

    if (key === 'f5') {
      consume();
      if (once()) this.reloadTab(active, ctrl);
      return;
    }
    if (key === 'f11') {
      consume();
      if (once()) this.toggleFullscreen();
      return;
    }
    if (key === 'f12' || (ctrl && shift && key === 'i')) {
      consume();
      if (once() && active && active.wc) this.openDockedDevTools(active);
      return;
    }
    if (key === 'f10' || (alt && key === 'f')) {
      // Chrome opens the main menu with F10 or Alt+F.
      consume();
      if (once()) this.sendToShell({ type: 'ui:open-menu' });
      return;
    }
    if (alt && key === 'arrowleft') {
      consume();
      this.goBack();
      return;
    }
    if (alt && key === 'arrowright') {
      consume();
      this.goForward();
      return;
    }
    if (alt && key === 'home') {
      consume();
      if (once()) this.navigateActiveInput(store.settings.homepage || 'chrome://newtab/');
      return;
    }
    if (key === 'escape') {
      // The find overlay handles its own Escape; the shell closes its popups.
      if (context === 'tab' && this.findOpen) {
        consume();
        this.closeFind();
      } else if (context === 'tab' && active && active.isLoading) {
        consume();
        this.stopLoading();
      }
      return;
    }
    if (!ctrl) return;

    if (shift && key === 'a') {
      // Ctrl+Shift+A: Chrome's tab search.
      consume();
      if (!once()) return;
      this.sendToShell({ type: 'ui:open-tab-search' });
      return;
    }
    if (shift && key === 'c') {
      // Ctrl+Shift+C: inspect element (opens DevTools on the active page).
      consume();
      if (!once() || !active || !active.wc) return;
      try { active.wc.inspectElement(0, 0); } catch { this.openDockedDevTools(active); }
      return;
    }
    if (shift && key === 'j') {
      // Ctrl+Shift+J: DevTools console.
      consume();
      if (once() && active && active.wc) this.openDockedDevTools(active);
      return;
    }
    if (key === 'g') {
      // Ctrl+G / Ctrl+Shift+G: next/previous find-in-page match. Like Chrome,
      // when the find bar is closed it opens (prefilled with the current
      // selection) and jumps to the next/previous match.
      consume();
      if (!active || !active.wc) return;
      if (!this.findOpen) {
        this.openFind();
        const jump = () => {
          if (this.findQuery) active.wc.findInPage(this.findQuery, { findNext: true, forward: !shift });
        };
        try {
          active.wc.executeJavaScript('window.getSelection ? String(window.getSelection()) : ""', true)
            .then((sel) => {
              const text = String(sel || '').trim();
              if (text) {
                this.findQuery = text.slice(0, 200);
                this.sendToFindView({ type: 'ui:find-open', query: this.findQuery, theme: currentTheme(this) });
              }
              jump();
            })
            .catch(jump);
        } catch { jump(); }
        return;
      }
      if (this.findQuery) active.wc.findInPage(this.findQuery, { findNext: true, forward: !shift });
      return;
    }
    if (key === 't') {
      consume();
      if (!once()) return;
      if (shift) this.reopenClosedTab();
      else this.createTab({ url: 'rattle://newtab/', activate: true, focusOmnibox: true });
      return;
    }
    if (key === 'w') {
      consume();
      if (!once()) return;
      if (shift) this.win.close();
      else if (this.activeTabId) this.closeTab(this.activeTabId);
      return;
    }
    if (key === 'n') {
      consume();
      if (!once()) return;
      createBrowserWindow({ incognito: shift });
      return;
    }
    if (key === 'l' || ((key === 'k' || key === 'e') && !shift)) {
      consume();
      this.focusShellOmnibox(true, key === 'k' || key === 'e' ? '?' : null);
      return;
    }
    if (key === 'tab') {
      consume();
      this.cycleTab(shift ? -1 : 1);
      return;
    }
    if (key === 'pageup' || key === 'pagedown') {
      // Chrome: Ctrl+PageUp/PageDown switch tabs; adding Shift moves the
      // active tab one slot instead.
      consume();
      const dir = key === 'pageup' ? -1 : 1;
      if (shift) this.moveActiveTabBy(dir);
      else this.cycleTab(dir);
      return;
    }
    if (/^[1-9]$/.test(key) && !shift) {
      consume();
      if (key === '9') this.selectTabByIndex(this.tabOrder.length - 1);
      else this.selectTabByIndex(Number(key) - 1);
      return;
    }
    if (key === 'r') {
      consume();
      if (once()) this.reloadTab(active, shift);
      return;
    }
    if (key === 'd') {
      consume();
      if (once()) {
        if (shift) this.bookmarkAllTabs();
        else this.toggleBookmark();
      }
      return;
    }
    if (key === 'h') {
      consume();
      if (once()) this.navigateActiveInput('chrome://history/');
      return;
    }
    if (key === 'j') {
      consume();
      if (once()) this.navigateActiveInput('chrome://downloads/');
      return;
    }
    if (key === 'o' && shift) {
      consume();
      if (once()) this.navigateActiveInput('chrome://bookmarks/');
      return;
    }
    if (key === 'b' && shift) {
      consume();
      if (once()) this.updateSettings({ bookmarksBar: !store.settings.bookmarksBar });
      return;
    }
    if (key === 'f') {
      consume();
      if (once()) this.openFind();
      return;
    }
    if (key === 'p') {
      consume();
      if (once()) this.printPage();
      return;
    }
    if (key === 's') {
      consume();
      if (once()) this.savePage();
      return;
    }
    if (key === 'u') {
      consume();
      if (once() && active && /^https?:\/\//i.test(active.actualUrl)) {
        this.createTab({ url: `view-source:${active.actualUrl}`, activate: true });
      }
      return;
    }
    if (key === 'delete' && shift) {
      consume();
      if (once()) {
        // resolveInput() normalises internal pages to rattle://settings/ and
        // drops fragments, so open the privacy section directly here.
        this.openClearDataDialog();
      }
      return;
    }
    if (key === '+' || key === '=' || key === 'add') {
      consume();
      this.zoomBy(0.1);
      return;
    }
    if (key === '-' || key === '_' || key === 'subtract') {
      consume();
      this.zoomBy(-0.1);
      return;
    }
    if (key === '0' || key === 'num0') {
      consume();
      this.resetZoom();
      return;
    }
    if (key === 'q' && shift) {
      consume();
      if (once()) app.quit();
    }
  }

  // ----- shell commands -----

  async handleCommand(message = {}) {
    const { type, ...payload } = message;
    const active = this.activeTab();
    switch (type) {
      case 'tab:new': {
        const background = Boolean(payload.background);
        const index = Number.isInteger(payload.index) ? payload.index : null;
        this.createTab({
          url: payload.url || 'rattle://newtab/',
          index,
          background,
          activate: !background,
          focusOmnibox: !payload.url && !background,
          blockAudibleAutoplay: Boolean(payload.url),
        });
        break;
      }
      case 'tab:close':
        this.closeTab(payload.id || this.activeTabId);
        break;
      case 'tab:activate':
        this.activateTab(payload.id);
        break;
      case 'tab:move':
        this.moveTab(payload.id, payload.index);
        break;
      case 'tab:detach':
        this.detachTabToNewWindow(payload.id || this.activeTabId, { allowPinned: Boolean(payload.allowPinned) });
        break;
      case 'tab:drag-start':
        beginTabDragTransfer(this, payload.id || this.activeTabId);
        break;
      case 'tab:drag-cancel': {
        const drag = tabDragTransfer;
        if (drag && drag.controller === this && drag.tabId === payload.id) endTabDragTransfer();
        break;
      }
      case 'tab:drag-end': {
        const dragTabId = payload.id || this.activeTabId;
        if (tabDragTransfer && tabDragTransfer.controller === this && tabDragTransfer.tabId === dragTabId) {
          try { tabDragTransfer.point = screen.getCursorScreenPoint(); } catch { /* ignore */ }
        }
        const drag = endTabDragTransfer();
        const hit = drag && drag.controller === this && drag.tabId === dragTabId
          ? controllerAtScreenPoint(drag.point, this) : null;
        let target = null;
        if (hit && Boolean(hit.controller.incognito) === Boolean(this.incognito)) {
          target = await hit.controller.tabDropTargetAtScreenPoint(drag.point, { minIndex: hit.controller.pinnedCount() });
        }
        if (target && this.transferTabToWindow(dragTabId, hit.controller, target.index)) break;
        this.detachTabToNewWindow(dragTabId);
        break;
      }
      case 'tab:open-url':
        if (payload.url) this.createTab({ url: String(payload.url), activate: payload.background !== true, focusOmnibox: false });
        break;
      case 'omnibox:copy-result':
        // Calculator entity: Chrome copies the result to the clipboard.
        try { clipboard.writeText(String(payload.text || '')); } catch { /* ignore */ }
        break;
      case 'tab:reload':
        this.reloadTab(payload.id ? this.tabs.get(payload.id) : active);
        break;
      case 'tab:pin':
        this.setPinned(payload.id, Boolean(payload.pinned));
        break;
      case 'tab:group-new':
        this.createTabGroup(payload.id || this.activeTabId);
        break;
      case 'tab:group-add':
        this.addTabToGroup(payload.id || this.activeTabId, Number(payload.groupId));
        break;
      case 'tab:group-remove':
        this.removeTabFromGroup(payload.id || this.activeTabId);
        break;
      case 'tab:group-update':
        this.updateTabGroup(Number(payload.groupId), payload);
        break;
      case 'tab:mute': {
        const target = payload.id ? this.tabs.get(payload.id) : active;
        if (target) {
          target.muted = !target.muted;
          if (target.wc) target.wc.setAudioMuted(Boolean(target.muted));
          this.notifyState();
          try { emitExtensionTabUpdated(this, target, { mutedInfo: { muted: Boolean(target.muted) } }); } catch { /* ignore */ }
        }
        break;
      }
      case 'tab:duplicate':
        this.duplicateTab(payload.id || this.activeTabId);
        break;
      case 'tab:close-others':
        this.closeOtherTabs(payload.id || this.activeTabId);
        break;
      case 'tab:close-right':
        this.closeTabsToRight(payload.id || this.activeTabId);
        break;
      case 'tab:reopen':
        this.reopenClosedTab();
        break;
      case 'media:toggle': {
        const target = payload.id ? this.tabs.get(payload.id) : active;
        if (!target || !target.wc || target.wc.isDestroyed()) break;
        try {
          await target.wc.executeJavaScript(`(() => {
            const media = [...document.querySelectorAll('video, audio')].filter((el) => !el.ended);
            const current = media.find((el) => !el.paused) || media[0];
            if (!current) return false;
            if (current.paused) current.play().catch(() => {});
            else current.pause();
            return true;
          })()`, true);
        } catch { /* ignore */ }
        setTimeout(() => { if (!this.win.isDestroyed()) this.notifyState(); }, 120);
        break;
      }
      case 'internal:action':
        await this.handleInternalAction(payload.action, payload.payload || {}, active);
        break;
      case 'nav:back':
        this.goBack();
        break;
      case 'nav:forward':
        this.goForward();
        break;
      case 'nav:reload':
        this.reloadTab(payload.id ? this.tabs.get(payload.id) : this.activePaneTab(), Boolean(payload.ignoreCache));
        break;
      case 'split:close':
        this.closeSplitView();
        break;
      case 'split:resize':
        this.setSplitRatio(payload && payload.ratio);
        break;
      case 'split:open': {
        const source = active;
        if (source && payload.url) this.openLinkInSplitView(source, String(payload.url));
        break;
      }
      case 'nav:stop':
        this.stopLoading();
        break;
      case 'nav:home':
        this.navigateActiveInput(store.settings.homepage || 'chrome://newtab/');
        break;
      case 'nav:go':
        this.navigateActiveInput(payload.input || '');
        break;
      case 'nav:search': {
        const pane = this.activePaneTab();
        if (!pane) break;
        pane.blockAudibleAutoplay = false;
        const query = String(payload.query || '');
        this.navigateTabResolved(pane, {
          kind: 'search',
          page: '',
          url: searchUrlFor(store.settings.searchEngine, query),
          displayUrl: query,
          query,
        });
        break;
      }
      case 'bookmark:toggle':
        this.toggleBookmark();
        break;
      case 'reading-list:add':
        this.addActiveTabToReadingList();
        break;
      case 'bookmark:all':
        this.bookmarkAllTabs();
        break;
      case 'bookmark:remove': {
        // The core owns the bookmark set: remove there first, then project.
        const existing = (store.data.bookmarks || []).find((item) => item.id === (payload.id || payload.url) || item.url === (payload.id || payload.url));
        if (existing && rattleRunning()) {
          try { await browserCore.removeBookmark(existing.url); } catch { /* degraded */ }
        }
        store.removeBookmark(payload.id || payload.url);
        this.notifyState();
        broadcastInternalData();
        break;
      }
      case 'zoom:in':
        this.zoomBy(0.1);
        break;
      case 'zoom:out':
        this.zoomBy(-0.1);
        break;
      case 'zoom:reset':
        this.resetZoom();
        break;
      case 'ai:open': {
        if (store.settings.aiEnabled !== true) break;
        const existing = [...this.tabs.values()].find((tab) => /^rattle:\/\/ai-mode\//i.test(tab.actualUrl || ''));
        if (existing) {
          this.activateTab(existing.id, { focusOmnibox: false });
        } else {
          this.createTab({ url: 'rattle://ai-mode/', activate: true, focusOmnibox: false });
        }
        break;
      }
      case 'translate:run':
        await this.runTranslate(active, String(payload.lang || 'en'));
        break;
      case 'translate:restore':
        await this.restoreTranslation(active);
        break;
      case 'window:new':
        // Chrome opens a New Tab Page in every new window, even when the
        // browser itself is configured to continue where you left off.
        createBrowserWindow({ incognito: false, restore: false });
        break;
      case 'window:new-url':
        createBrowserWindow({ incognito: false, initialUrl: payload.url || null });
        break;
      case 'window:incognito':
        createBrowserWindow({ incognito: true });
        break;
      case 'window:close':
        this.win.close();
        break;
      case 'edit:cut':
        if (active && active.wc) active.wc.cut();
        break;
      case 'edit:copy':
        if (active && active.wc) active.wc.copy();
        break;
      case 'edit:paste':
        if (active && active.wc) active.wc.paste();
        break;
      case 'edit:select-all':
        if (active && active.wc) active.wc.selectAll();
        break;
      case 'edit:undo':
        if (active && active.wc) active.wc.undo();
        break;
      case 'edit:redo':
        if (active && active.wc) active.wc.redo();
        break;
      case 'edit:delete':
        if (active && active.wc && !active.wc.isDestroyed()) {
          try {
            active.wc.sendInputEvent({ type: 'keyDown', keyCode: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 });
            active.wc.sendInputEvent({ type: 'keyUp', keyCode: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 });
          } catch { /* renderer gone */ }
        }
        break;
      case 'window:fullscreen':
        this.toggleFullscreen();
        break;
      case 'window:devtools':
        if (active && active.wc) this.openDockedDevTools(active);
        break;
      case 'window:print':
        this.printPage();
        break;
      case 'window:save-page':
        this.savePage();
        break;
      case 'window:find':
        this.openFind();
        break;
      case 'session:restore':
        this.restoreSessionTabs();
        break;
      case 'session:restore-dismiss':
        this.dismissRestoreTabs();
        break;
      case 'window:exit':
        app.quit();
        break;
      case 'settings:update':
        this.updateSettings(payload.patch || {});
        break;
      case 'settings:toggle-bookmarks-bar':
        this.updateSettings({ bookmarksBar: !store.settings.bookmarksBar });
        break;
      case 'downloads:open':
      case 'downloads:show':
      case 'downloads:remove':
      case 'downloads:clear':
      case 'downloads:pause':
      case 'downloads:resume':
      case 'downloads:cancel':
        await this.downloadAction(type.split(':')[1], payload);
        break;
      case 'page:clear-data':
        this.openClearDataDialog();
        break;
      case 'page:create-shortcut':
        if (!this.incognito) this.sendToShell({ type: 'ui:create-shortcut-open' });
        break;
      case 'page:qr-code':
        await this.openQrCodeForActivePage();
        break;
      case 'clear-browsing-data:confirm':
        await this.clearBrowsingData(payload);
        break;
      case 'ui:find-close':
        this.closeFind();
        break;
      case 'network:online':
        this.recoverNetworkErrorTabs();
        break;
      default:
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// Window management and global IPC
// ---------------------------------------------------------------------------

function createBrowserWindow(options = {}) {
  if (options.initialUrl && !options.incognito) {
    try {
      const first = urlTools.resolveInput(String(options.initialUrl));
      if (first && first.kind === 'url') preconnectForUrl(first.url);
    } catch { /* preconnect is best effort */ }
  }
  const controller = new BrowserWindowController(options);
  try { emitExtensionWindowCreated(controller); } catch { /* ignore */ }
  if (options.initialUrl) {
    const originalBootstrap = controller.bootstrapTabs.bind(controller);
    controller.bootstrapTabs = (opts) => {
      if (controller.tabs.size > 0) return;
      // New-window navigations follow Chrome's profile-wide media engagement
      // (e.g. YouTube may start playing without a big play overlay); a
      // non-engaged origin is still blocked by the tab preload until gesture.
      controller.createTab({ url: options.initialUrl, activate: true, focusOmnibox: false });
    };
    controller._originalBootstrap = originalBootstrap;
  }
  return controller;
}

function createBrowserWindowWithUrls(urls, options = {}) {
  const list = (urls || []).filter(Boolean);
  if (!options.incognito && list.length) {
    try {
      const first = urlTools.resolveInput(String(list[0]));
      if (first && first.kind === 'url') preconnectForUrl(first.url);
    } catch { /* preconnect is best effort */ }
  }
  const controller = createBrowserWindow({ ...options, restore: false });
  if (list.length) {
    const originalBootstrap = controller.bootstrapTabs.bind(controller);
    controller.bootstrapTabs = (opts) => {
      if (controller.tabs.size > 0) return;
      for (const raw of list) {
        const resolution = resolveInput(raw);
        controller.createTab({ url: resolution.url, activate: true, focusOmnibox: false });
      }
    };
    controller._originalBootstrap = originalBootstrap;
  }
  return controller;
}

function createBrowserWindowWithTab({ url, title = '', history = null, incognito = false }) {
  const controller = createBrowserWindow({ incognito, restore: false });
  const cleanHistory = sanitizeSessionHistory(history, url);
  controller.bootstrapTabs = () => {
    if (controller.tabs.size > 0) return;
    controller.createTab({
      url,
      title,
      history: cleanHistory,
      activate: true,
      focusOmnibox: false,
    });
  };
  return controller;
}

function broadcastState() {
  for (const controller of controllers) controller.notifyState();
}

// Media engagement is maintained incrementally by Store (base-domain visit
// counts updated on history insert/drop) so the synchronous autoplay preload
// query is an O(1) map lookup rather than a full-history rescan per page load.
let internalSliceCache = {
  historyVersion: -1,
  collectionsVersion: -1,
  faviconsVersion: -1,
  downloadsVersion: -1,
  history: null,
  bookmarks: null,
  favicons: null,
  downloads: null,
};

let internalDataBroadcastTimer = null;
let internalDataBroadcastAt = 0;
const internalPageSignatures = new Map(); // webContents id -> last data signature

function internalPageHost(tab) {
  try {
    return new URL(tab.actualUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// --- Task Manager OS-memory helpers ---------------------------------------
// Parse `tasklist /FO CSV /NH` output: "image","pid","session","session#","135,508 K"
// Returns Map<pid, workingSetKB>. Malformed lines are skipped, never thrown.
function parseTasklistCsv(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^"[^"]*","(\d+)","[^"]*","\d+","([\d,]+)\s*K"/.exec(line.trim());
    if (!m) continue;
    const pid = Number(m[1]);
    const kb = Number(String(m[2]).replace(/,/g, ''));
    if (Number.isInteger(pid) && pid > 0 && Number.isFinite(kb) && kb >= 0) map.set(pid, kb);
  }
  return map;
}

// --- Print preview helpers -------------------------------------------------
// Live form-state carry-over for the print/save hidden render windows:
// Chrome prints/saves the page as the user left it (typed values,
// selections, checked boxes), but our hidden window reloads the URL
// fresh. Capture the source page's field values before navigating to
// the preview and re-apply them after the hidden load, matched by
// id, then name+value (checkboxes/radios), then DOM order.
function captureLiveFormState(wc) {
  if (!wc || wc.isDestroyed()) return Promise.resolve(null);
  return wc.executeJavaScript(`(() => {
    const controls = Array.from(document.querySelectorAll('input,textarea,select'));
    const fields = controls.map((el, i) => {
      const type = el.tagName === 'SELECT' ? 'select' : (el.getAttribute('type') || 'text').toLowerCase();
      const base = { i, id: el.id || '', name: el.name || '', type };
      if (type === 'checkbox' || type === 'radio') return { ...base, value: String(el.value || ''), checked: !!el.checked };
      if (type === 'file' || type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return { ...base, skip: true };
      return { ...base, value: el.value != null ? String(el.value) : '' };
    });
    // Scroll state rides along: re-applying it in the hidden render window
    // puts lazy-loaded content (IntersectionObserver-gated sections) into
    // view so it loads before print/save captures the page, and inner
    // scroll containers keep the user's position. Elements are addressed
    // by an nth-of-type path from the root (ids are not required).
    const pathOf = (el) => {
      const parts = [];
      let node = el;
      while (node && node.nodeType === 1 && parts.length < 12) {
        let index = 1;
        let sib = node.previousElementSibling;
        while (sib) { if (sib.tagName === node.tagName) index += 1; sib = sib.previousElementSibling; }
        parts.unshift(node.tagName.toLowerCase() + ':nth-of-type(' + index + ')');
        node = node.parentElement;
      }
      return parts.join('>');
    };
    const els = [];
    for (const el of document.querySelectorAll('*')) {
      if (els.length >= 50) break;
      if (el.scrollTop > 0 || el.scrollLeft > 0) els.push({ path: pathOf(el), top: el.scrollTop, left: el.scrollLeft });
    }
    // Canvas bitmaps ride along too: the hidden render window reloads the
    // URL, so anything painted only into a live canvas (charts, editors,
    // signatures) would print/save blank without this. Tainted canvases
    // throw on toDataURL and are skipped; WebGL canvases without
    // preserveDrawingBuffer read back blank — a known limit.
    const canvases = [];
    for (const el of document.querySelectorAll('canvas')) {
      if (canvases.length >= 20) break;
      if (!el.width || !el.height) continue;
      let img = '';
      try { img = el.toDataURL('image/png'); } catch { continue; }
      if (!img || img.length > 8000000) continue;
      canvases.push({ path: pathOf(el), w: el.width, h: el.height, img });
    }
    return { fields, canvases, scroll: { x: window.scrollX || 0, y: window.scrollY || 0, els } };
  })()`, true).catch(() => null);
}

function liveFormStateKey(state) {
  if (!state) return '';
  const text = JSON.stringify(state);
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

async function applyLiveFormState(wc, state) {
  if (!wc || wc.isDestroyed() || !state || !Array.isArray(state.fields)) return;
  const payload = JSON.stringify(state).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  try {
    await wc.executeJavaScript(`(async () => {
      const state = ${payload};
      const resolvePath = (path) => {
        let node = document.documentElement;
        const parts = String(path || '').split('>').filter(Boolean);
        const rootTag = document.documentElement.tagName.toLowerCase();
        for (let i = 0; i < parts.length; i += 1) {
          const m = /^([a-z0-9]+):nth-of-type\\((\\d+)\\)$/i.exec(parts[i]);
          if (!m) return null;
          const tag = m[1].toLowerCase();
          const idx = Number(m[2]) || 1;
          if (i === 0 && tag === rootTag) { continue; }
          const parent = i === 0 ? document : node;
          if (!parent) return null;
          const matches = Array.prototype.filter.call(parent.children || [], (c) => c.tagName && c.tagName.toLowerCase() === tag);
          node = matches[idx - 1] || null;
          if (!node) return null;
        }
        return node;
      };
      const controls = Array.from(document.querySelectorAll('input,textarea,select'));
      const byId = new Map();
      controls.forEach((el) => { if (el.id && !byId.has(el.id)) byId.set(el.id, el); });
      const setValue = (el, value) => {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
          : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, value); else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      for (const f of state.fields) {
        if (f.skip) continue;
        let el = null;
        if (f.id && byId.has(f.id)) el = byId.get(f.id);
        if (!el && f.name) {
          const sameName = controls.filter((c) => c.name === f.name);
          el = sameName.find((c) => {
            const t = c.tagName === 'SELECT' ? 'select' : (c.getAttribute('type') || 'text').toLowerCase();
            if (f.type === 'checkbox' || f.type === 'radio') return t === f.type && String(c.value || '') === String(f.value || '');
            return t === f.type;
          }) || sameName[0] || null;
        }
        if (!el) el = controls[f.i] || null;
        if (!el) continue;
        const t = el.tagName === 'SELECT' ? 'select' : (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox' || t === 'radio') {
          el.checked = !!f.checked;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          setValue(el, f.value);
        }
      }
      if (Array.isArray(state.canvases) && state.canvases.length) {
        for (const c of state.canvases) {
          const el = resolvePath(c.path);
          if (!el || el.tagName !== 'CANVAS') continue;
          try {
            if (el.width !== c.w) el.width = c.w;
            if (el.height !== c.h) el.height = c.h;
            const img = new Image();
            await new Promise((resolve) => { img.onload = resolve; img.onerror = resolve; setTimeout(resolve, 2000); img.src = c.img; });
            if (img.complete && img.naturalWidth) {
              const ctx = el.getContext('2d');
              if (ctx) { ctx.clearRect(0, 0, c.w, c.h); ctx.drawImage(img, 0, 0); }
            }
          } catch {}
        }
      }
      if (state.scroll) {
        for (const s of state.scroll.els || []) {
          const el = resolvePath(s.path);
          if (el) { try { el.scrollTop = s.top; el.scrollLeft = s.left; } catch {} }
        }
        try { window.scrollTo(state.scroll.x || 0, state.scroll.y || 0); } catch {}
        // Give IntersectionObserver-gated lazy content a chance to load
        // into view before the caller rasterizes/saves the page.
        await new Promise((resolve) => setTimeout(resolve, 450));
      }
      return true;
    })()`, true);
  } catch { /* ignore: preview still renders the fresh page */ }
}

function countPdfPages(buffer) {
  try {
    const text = Buffer.from(buffer).toString('latin1');
    const direct = (text.match(/\/Count\s+(\d+)/g) || [])
      .map((m) => Number(/\d+/.exec(m)[0]))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (direct.length) return Math.max(...direct);
    const pages = (text.match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length;
    return pages > 0 ? pages : 0;
  } catch { return 0; }
}

function sanitizePrintFilename(title) {
  const clean = String(title || 'page').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return clean || 'page';
}

// Canonical page kind for rattle:// host aliases (for example
// rattle://password-manager maps to the passwords page bundle).
function internalPageKind(host) {
  const value = String(host || '').toLowerCase();
  if (value === 'password-manager' || value === 'passwords') return 'passwords';
  if (value === 'new-tab-page' || value === 'newtab') return 'newtab';
  return value;
}

// Only the fields a given internal page reads contribute to its update
// signature, so for example download progress updates do not force an open
// History/New Tab/Settings page to re-render and reserialize the whole profile.
function internalPageSignature(host, data, controller) {
  switch (host) {
    case 'history':
      return `h${store.historyVersion}:f${store.faviconsVersion}:c${JSON.stringify(data.closedTabs || [])}`;
    case 'bookmarks':
      return `c${store.collectionsVersion}:f${store.faviconsVersion}`;
    case 'reading-list':
      return `c${store.collectionsVersion}:f${store.faviconsVersion}`;
    case 'newtab':
      return `c${store.collectionsVersion}:f${store.faviconsVersion}:${JSON.stringify(data.shortcuts)}`;
    case 'downloads':
      return controller && controller.incognito ? `i${JSON.stringify(data.downloads)}` : `d${store.downloadsVersion}`;
    case 'task-manager':
      return JSON.stringify(data.processes || []);
    case 'extensions':
      return currentExtensionShellSignature;
    case 'passwords':
      return `c${store.collectionsVersion}:${data.passwordVaultEncrypted ? 1 : 0}:${JSON.stringify(data.passwords)}`;
    case 'settings':
      return JSON.stringify({ settings: data.settings, account: data.account, sync: data.sync, system: data.system });
    case 'ai-mode':
      return JSON.stringify(data.ai);
    default:
      return JSON.stringify(data);
  }
}

function broadcastInternalDataNow() {
  if (!store) return;
  // Each internal page only receives the slice it reads; build each
  // controller+kind slice once per broadcast even when several tabs show the
  // same page, and keep incognito windows on their own downloads/account view.
  const sliceCache = new Map();
  const liveIds = new Set();
  for (const entry of tabRegistry.values()) {
    const { controller, tab } = entry;
    if (!tab || !/^rattle:\/\//i.test(tab.actualUrl || '')) continue;
    try {
      const wc = tab.wc;
      if (!wc || wc.isDestroyed()) continue;
      const kind = internalPageKind(internalPageHost(tab));
      const cacheKey = `${controller.id}:${kind}`;
      let data = sliceCache.get(cacheKey);
      if (!data) {
        data = controller.internalDataForHost(kind);
        sliceCache.set(cacheKey, data);
      }
      const theme = currentTheme(controller);
      const signature = `${theme}:${internalPageSignature(kind, data, controller)}`;
      liveIds.add(wc.id);
      if (internalPageSignatures.get(wc.id) === signature) continue;
      internalPageSignatures.set(wc.id, signature);
      wc.send(IPC.INTERNAL_DATA, {
        theme,
        incognito: controller.incognito,
        data,
      });
    } catch { /* tab is gone */ }
  }
  for (const id of internalPageSignatures.keys()) {
    if (!liveIds.has(id)) internalPageSignatures.delete(id);
  }
}

// Coalesce bursts of internal state changes (favicon prewarm, download
// progress, theme/clipboard updates) into a single IPC payload per window so
// internal pages never re-render the whole profile on every event.
function broadcastInternalData(delay = 50) {
  if (internalDataBroadcastTimer) {
    const due = Date.now() + delay;
    if (due <= internalDataBroadcastAt) return;
    clearTimeout(internalDataBroadcastTimer);
    internalDataBroadcastTimer = null;
  }
  internalDataBroadcastAt = Date.now() + delay;
  internalDataBroadcastTimer = setTimeout(() => {
    internalDataBroadcastTimer = null;
    internalDataBroadcastAt = 0;
    broadcastInternalDataNow();
  }, delay);
  if (internalDataBroadcastTimer.unref) internalDataBroadcastTimer.unref();
}

function registerIpc() {
  ipcMain.on(IPC.SHELL_COMMAND, (event, message) => {
    const controller = controllerByShell.get(event.sender.id);
    if (controller) controller.handleCommand(message).catch((error) => console.warn('[command]', error.message));
  });

  ipcMain.on(IPC.SHELL_READY, (event) => {
    const controller = controllerByShell.get(event.sender.id);
    if (controller) {
      controller.notifyState();
      controller.flushPendingShellCommands();
      // Load extension service workers after the first frame of browser UI
      // has been committed instead of competing with renderer startup.
      if (triggerStartupExtensions) triggerStartupExtensions();
    }
  });

  ipcMain.handle(IPC.SHELL_SUGGEST, async (event, text) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return { history: [], bookmarks: [], searches: [] };
    try {
      return await controller.getSuggestions(text);
    } catch {
      return { history: [], bookmarks: [], searches: [] };
    }
  });

  ipcMain.handle(IPC.SHELL_REMOTE_SUGGEST, async (event, text) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return [];
    try {
      return await controller.getRemoteSuggestions(text);
    } catch {
      return [];
    }
  });

  ipcMain.handle(IPC.SHELL_OVERLAY, async (event, open) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return null;
    try {
      return await controller.setShellOverlay(Boolean(open));
    } catch {
      return null;
    }
  });

  // Tab hover-card thumbnails: a small JPEG of the tab's current frame.
  ipcMain.handle(IPC.SHELL_THUMBNAIL, async (event, tabId) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return null;
    try {
      return await controller.captureTabThumbnail(String(tabId || ''));
    } catch {
      return null;
    }
  });

  ipcMain.handle(IPC.SHELL_PERMISSION_DECISION, (event, payload = {}) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return false;
    return controller.handlePermissionDecision(payload.id, Boolean(payload.allow));
  });

  ipcMain.handle(IPC.SHELL_DANGER_DECISION, (event, payload = {}) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return false;
    return controller.handleDangerousDownloadDecision(payload.id, Boolean(payload.keep));
  });

  ipcMain.handle('shell:display-media-decision', (event, payload = {}) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return false;
    return controller.handleDisplayMediaDecision(payload.id, payload.choice || null);
  });

  ipcMain.handle('shell:stop-screen-share', (event) => {
    const controller = controllerByShell.get(event.sender.id);
    if (!controller) return false;
    return controller.stopScreenShare();
  });

  // --- Site-info panel data (certificate / cookies / permissions) ---------
  const SITE_PERMISSION_ROWS = [
    { permission: 'videoCapture', label: 'Camera' },
    { permission: 'audioCapture', label: 'Microphone' },
    { permission: 'notifications', label: 'Notifications' },
    { permission: 'geolocation', label: 'Location' },
    { permission: 'clipboard-read', label: 'Clipboard' },
    { permission: 'display-capture', label: 'Screen sharing' },
  ];
  const findTabForSiteInfo = (tabId) => {
    for (const entry of tabRegistry.values()) {
      if (entry && entry.tab && entry.tab.id === String(tabId || '')) return entry.tab;
    }
    return null;
  };
  // Same normalization as the permission handlers' origin key (kept in sync
  // deliberately: scheme://host[:port], file:// for local files, null else).
  const normalizeSiteOrigin = (rawUrl) => {
    try {
      if (!rawUrl) return null;
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'file:') return 'file://';
      if (!parsed.origin || parsed.origin === 'null') return null;
      return parsed.origin;
    } catch { return null; }
  };
  const sitePermissionKey = (tab, permission) => {
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return null;
    loadPermissionDecisions();
    const origin = normalizeSiteOrigin(tab.wc.getURL() || tab.actualUrl || '');
    if (!origin) return null;
    const partitionKey = sessionPartitionKeys.get(tab.wc.session) || 'default';
    return `${partitionKey}|${origin}|${permission}`;
  };

  // Certificates Chromium actually presented/validated on real
  // connections, observed via setCertificateVerifyProc. The site-info
  // certificate viewer prefers these over a fresh TLS handshake from
  // main, so a MITM/proxy-presented cert cannot differ from what
  // Chromium validated for the host. The delegate code preserves the
  // default verification outcome exactly (probed on this Electron
  // build: valid sites load, bad-cert sites stay blocked).
  function recordObservedCertificate(request) {
    try {
      const host = String((request && request.hostname) || '').toLowerCase();
      const cert = request && request.certificate;
      if (!host || !cert) return;
      let fingerprint256 = '';
      try {
        const der = Buffer.from(String(cert.data || '').replace(/-----BEGIN CERTIFICATE-----/g, '').replace(/-----END CERTIFICATE-----/g, '').replace(/\s+/g, ''), 'base64');
        if (der.length) fingerprint256 = crypto.createHash('sha256').update(der).digest('hex').toUpperCase().replace(/../g, '$&:').slice(0, -1);
      } catch { /* fingerprint stays empty */ }
      observedCertificates.set(host, {
        subjectCN: (cert.subject && cert.subject.commonName) || cert.subjectName || '',
        subjectO: (cert.subject && cert.subject.organizations || []).join(', '),
        issuerCN: (cert.issuer && cert.issuer.commonName) || cert.issuerName || '',
        issuerO: (cert.issuer && cert.issuer.organizations || []).join(', '),
        validFrom: cert.validStart ? new Date(cert.validStart * 1000).toUTCString() : '',
        validTo: cert.validExpiry ? new Date(cert.validExpiry * 1000).toUTCString() : '',
        fingerprint256,
        fingerprint: cert.fingerprint || '',
        serialNumber: cert.serialNumber || '',
        verificationResult: String(request.verificationResult || ''),
        seenAt: Date.now(),
      });
      while (observedCertificates.size > 256) {
        observedCertificates.delete(observedCertificates.keys().next().value);
      }
    } catch { /* observation is best-effort */ }
  }
  function installCertificateObserver(ses) {
    try {
      if (!ses || typeof ses.setCertificateVerifyProc !== 'function') return;
      ses.setCertificateVerifyProc((request, callback) => {
        recordObservedCertificate(request);
        // -3 delegates to Chromium's default verification (probed on
        // this Electron build: valid HTTPS loads normally and a
        // self-signed site stays blocked; -2 rejects even valid certs).
        callback(-3);
      });
    } catch { /* observer is best-effort */ }
  }
  try {
    installCertificateObserver(session.defaultSession);
    app.on('session-created', (ses) => installCertificateObserver(ses));
  } catch { /* observer is best-effort */ }

  function fetchFreshCertificate(host, port) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(value); } };
      const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: 6000 }, () => {
        try {
          const cert = socket.getPeerCertificate(true);
          const fmt = (name) => (name || {}).CN || '';
          done({
            subjectCN: fmt(cert.subject),
            subjectO: (cert.subject && cert.subject.O) || '',
            issuerCN: fmt(cert.issuer),
            issuerO: (cert.issuer && cert.issuer.O) || '',
            validFrom: cert.valid_from || '',
            validTo: cert.valid_to || '',
            subjectAltName: cert.subjectaltname || '',
            fingerprint256: cert.fingerprint256 || '',
            protocol: socket.getProtocol() || '',
            authorized: Boolean(socket.authorized),
            authorizationError: socket.authorizationError ? String(socket.authorizationError) : '',
          });
        } catch (error) {
          done({ error: String(error && error.message || error) });
        } finally {
          try { socket.end(); } catch { /* ignore */ }
        }
      });
      socket.on('timeout', () => { try { socket.destroy(); } catch {} done({ error: 'Connection timed out' }); });
      socket.on('error', (error) => done({ error: String(error && error.message || error) }));
    });
  }

  ipcMain.handle('shell:site-certificate', async (_event, rawUrl) => {
    let parsed;
    try { parsed = new URL(String(rawUrl || '')); } catch { return { error: 'Invalid URL' }; }
    if (parsed.protocol !== 'https:') return { error: 'Certificates are only available for HTTPS sites' };
    const host = parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : 443;
    const observed = port === 443 ? observedCertificates.get(host.toLowerCase()) : null;
    const fresh = await fetchFreshCertificate(host, port);
    if (observed) {
      // Prefer the certificate Chromium validated for this host. If the
      // fresh handshake presents the identical certificate (same
      // SHA-256), borrow its SAN list/protocol; otherwise trust the
      // observed one alone.
      if (fresh && !fresh.error && fresh.fingerprint256 && observed.fingerprint256
          && fresh.fingerprint256 === observed.fingerprint256) {
        return {
          subjectCN: observed.subjectCN, subjectO: observed.subjectO,
          issuerCN: observed.issuerCN, issuerO: observed.issuerO,
          validFrom: observed.validFrom, validTo: observed.validTo,
          subjectAltName: fresh.subjectAltName || '',
          fingerprint256: observed.fingerprint256,
          protocol: fresh.protocol || '',
          authorized: Boolean(fresh.authorized),
          authorizationError: fresh.authorizationError || '',
          source: 'browser-connection',
        };
      }
      return {
        subjectCN: observed.subjectCN, subjectO: observed.subjectO,
        issuerCN: observed.issuerCN, issuerO: observed.issuerO,
        validFrom: observed.validFrom, validTo: observed.validTo,
        subjectAltName: '',
        fingerprint256: observed.fingerprint256,
        protocol: '',
        authorized: observed.verificationResult === 'OK',
        authorizationError: observed.verificationResult && observed.verificationResult !== 'OK' ? observed.verificationResult : '',
        source: 'browser-connection',
      };
    }
    return { ...fresh, source: 'fresh-connection' };
  });

  ipcMain.handle('shell:site-cookies', async (_event, tabId) => {
    const tab = findTabForSiteInfo(tabId);
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return [];
    try {
      const url = tab.wc.getURL() || tab.actualUrl || '';
      const cookies = await tab.wc.session.cookies.get({ url });
      return cookies.map((c) => ({
        name: c.name, domain: c.domain, path: c.path,
        secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly),
        session: Boolean(c.session), expirationDate: c.expirationDate || null,
      }));
    } catch { return []; }
  });

  ipcMain.handle('shell:site-cookie-remove', async (_event, payload = {}) => {
    const tab = findTabForSiteInfo(payload.tabId);
    if (!tab || !tab.wc || tab.wc.isDestroyed()) return false;
    try {
      const domain = String(payload.domain || '').replace(/^\./, '');
      const cookieUrl = `${payload.secure ? 'https' : 'http'}://${domain}${payload.path || '/'}`;
      await tab.wc.session.cookies.remove(cookieUrl, String(payload.name || ''));
      return true;
    } catch { return false; }
  });

  ipcMain.handle('shell:site-permissions', async (_event, tabId) => {
    const tab = findTabForSiteInfo(tabId);
    if (!tab) return [];
    return SITE_PERMISSION_ROWS.map(({ permission, label }) => {
      const key = sitePermissionKey(tab, permission);
      const value = key ? permissionDecisions.get(key) : null;
      return { permission, label, value: value === 'allow' || value === 'deny' ? value : 'ask' };
    });
  });

  ipcMain.handle('shell:site-permission-set', async (_event, payload = {}) => {
    const tab = findTabForSiteInfo(payload.tabId);
    const permission = String(payload.permission || '');
    if (!tab || !SITE_PERMISSION_ROWS.some((r) => r.permission === permission)) return false;
    const key = sitePermissionKey(tab, permission);
    if (!key) return false;
    if (payload.value === 'ask') {
      permissionDecisions.delete(key);
      persistPermissionDecisions();
    } else if (payload.value === 'allow' || payload.value === 'deny') {
      rememberPermissionDecision(key, payload.value);
    } else {
      return false;
    }
    return true;
  });

  ipcMain.handle(IPC.INTERNAL_BOOTSTRAP, (event) => {
    const entry = tabRegistry.get(event.sender.id);
    const controller = entry ? entry.controller : null;
    return (controller || { bootstrapFor: () => ({}) }).bootstrapFor(event.sender.id);
  });

  ipcMain.handle(IPC.INTERNAL_DATA, (event) => {
    const entry = tabRegistry.get(event.sender.id);
    const controller = entry ? entry.controller : null;
    if (!controller) return null;
    const host = entry && entry.tab ? internalPageKind(internalPageHost(entry.tab)) : '';
    return { theme: currentTheme(controller), incognito: controller.incognito, data: controller.internalDataForHost(host) };
  });

  ipcMain.handle(IPC.INTERNAL_ACTION, async (event, message = {}) => {
    const entry = tabRegistry.get(event.sender.id);
    if (!entry) return null;
    const frameUrl = event.senderFrame && event.senderFrame.url ? event.senderFrame.url : '';
    return entry.controller.handleInternalAction(message.action, message.payload || {}, entry.tab, frameUrl);
  });

  // Installed extension IDs for the Chrome Web Store page patch (Add to
  // Chrome shows "Remove from Chrome" for items that are already installed).
  ipcMain.handle('extensions:installed-ids', (event) => {
    const entry = tabRegistry.get(event.sender.id);
    if (!entry) return { ids: [] };
    return { ids: (store ? store.data.extensions : []).map((ext) => String(ext && ext.id || '').toLowerCase()) };
  });

  ipcMain.on(IPC.INTERNAL_OPEN, (event, targetUrl) => {
    const entry = tabRegistry.get(event.sender.id);
    if (!entry) return;
    entry.controller.navigateTab(entry.tab, targetUrl);
  });

  // Approximate Chrome's Media Engagement Index from the local history: an
  // origin the user has visited repeatedly is allowed to autoplay audible
  // media (for example YouTube), while unfamiliar origins wait for a click.
  // Engaged sites opened in a background tab get `active: false` so the tab
  // preload defers playback until the user tabs into it (no background audio,
  // and no paused play-button overlay on activation). Tabs opened from a link,
  // bookmark or window.open in the foreground keep `blockUntilGesture: true`
  // so the destination cannot start audible playback on its own until the user
  // actually interacts with the new tab (matching Chrome's activation rule).
  ipcMain.on('tab:compat-inject-failed', (event) => {
    const entry = tabRegistry.get(event.sender.id);
    if (entry && entry.tab) entry.tab.needsCompatInject = true;
  });

  // Per-frame permission states for the preload main-world shim
  // (permissions.query / Notification.permission Chrome parity). Async
  // invoke only: a sendSync round-trip at document start from every
  // frame's preload stalls page load and broke tab-view layout resizing
  // in the smoke suite, so the preload injects prompt-defaults first and
  // patches in the persisted decisions as soon as this resolves.
  ipcMain.handle('permissions:query-states', (event, url) => {
    try {
      return JSON.stringify(permissionStatesForOrigin(event.sender, String(url || '')));
    } catch {
      return '{}';
    }
  });

  ipcMain.handle('tab:autoplay-engaged', (event, pageUrl) => {
    let engaged = false;
    let active = true;
    let blockUntilGesture = false;
    try {
      const entry = tabRegistry.get(event.sender.id);
      const controller = entry && entry.controller
        ? entry.controller
        : controllerByWindow.get(BrowserWindow.fromWebContents(event.sender)?.id);
      if (controller && controller.incognito) {
        // Incognito windows have no media engagement history.
        return { engaged: false, active: true, blockUntilGesture: false };
      }
      if (entry && entry.controller && entry.tab) {
        active = entry.controller.activeTabId === entry.tab.id;
        blockUntilGesture = Boolean(entry.tab.blockAudibleAutoplay);
      }
      const senderUrl = typeof pageUrl === 'string' && pageUrl
        ? pageUrl
        : (event.sender && !event.sender.isDestroyed() ? event.sender.getURL() : '');
      const host = new URL(senderUrl).hostname.toLowerCase().replace(/^www\./, '');
      const base = host.split('.').slice(-2).join('.');
      engaged = Boolean(store && store.isMediaEngagedBase(base));
    } catch { /* ignore */ }
    return { engaged, active, blockUntilGesture };
  });

  ipcMain.on('tab:live-connections', (event, live) => {
    // The tab preload reports whether the page holds an open WebSocket or
    // peer connection. Such tabs are never discarded (that drops the socket).
    const entry = tabRegistry.get(event.sender.id);
    if (entry && entry.tab) {
      const next = Boolean(live);
      if (entry.tab.hasLiveConnections !== next) {
        entry.tab.hasLiveConnections = next;
        if (entry.controller && typeof entry.controller.applyTabThrottling === 'function') entry.controller.applyTabThrottling();
      }
    }
  });
  ipcMain.on(IPC.TAB_USER_INPUT, (event) => {
    // The tab preload reports real pointer/key input so a pending Ctrl+T focus
    // reclaim stops once the user starts interacting with the page.
    const entry = tabRegistry.get(event.sender.id);
    if (entry) {
      // Once the user clicks or types in the newly opened tab, it becomes a
      // normal user-activated tab (same as Chrome's sticky activation).
      if (entry.tab) entry.tab.blockAudibleAutoplay = false;
      entry.controller._omniboxFocusWanted = false;
      const hadReclaim = entry.controller.cancelOmniboxFocusReclaim();
      // The user chose the page over the omnibox: release any guarded focus
      // state in the shell now that the reclaim loop has stopped.
      if (hadReclaim) entry.controller.sendToShell({ type: 'ui:blur-omnibox' });
    }
  });

  ipcMain.on(IPC.FIND_COMMAND, (event, message) => {
    const controller = controllers.size ? controllerByWindow.get(BrowserWindow.getFocusedWindow() && BrowserWindow.getFocusedWindow().id) : null;
    const fallback = [...controllers].find((item) => item.findView && item.findView.webContents.id === event.sender.id);
    const target = controller && controller.findView && controller.findView.webContents.id === event.sender.id ? controller : fallback;
    if (target) target.handleFindMessage(message);
  });
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

// Bound on-disk profile caches. Chromium's HTTP/media caches are capped by
// command-line flags, but V8's Code Cache and GPU shader caches have no simple
// size cap exposed to Electron. Clear only those disposable cache directories
// when they grow past their budget (never cookies, storage, extensions or
// history). Walks and deletes run asynchronously so scanning thousands of
// cache files cannot block the main process during startup/first navigation.
// The HTTP cache budget is 192 MB rather than 128 MB: Chromium's own 128 MB
// cache plus its index/allocator files can exceed 128 MB in normal use, and a
// 128 MB cap made the cleanup wipe a healthy warm cache on every launch.
async function directorySizeBytes(dir) {
  try {
    const stack = [dir];
    let total = 0;
    while (stack.length) {
      const current = stack.pop();
      let entries;
      try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          stack.push(full);
        } else if (entry.isFile()) {
          try { total += (await fs.promises.stat(full)).size; } catch { /* ignore */ }
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

async function cleanupProfileCaches() {
  if (process.env.RATTLE_DISABLE_CACHE_CLEANUP === '1') return;
  try {
    const partitionDir = path.join(app.getPath('userData'), 'Partitions', 'rattle-chrome');
    const targets = [
      { name: 'Cache', maxBytes: 384 * 1024 * 1024 },
      { name: 'Code Cache', maxBytes: 256 * 1024 * 1024 },
      { name: 'GPUCache', maxBytes: 32 * 1024 * 1024 },
    ];
    for (const target of targets) {
      const dir = path.join(partitionDir, target.name);
      if (await directorySizeBytes(dir) <= target.maxBytes) continue;
      try { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }); } catch { /* ignore locked files */ }
    }
  } catch { /* cache cleanup is best effort */ }
}

app.setName('Rattle Chrome');
app.setAppUserModelId('com.rattle.chrome');
// Honor the Settings > System graphics-acceleration preference on the next
// launch. This must run before app.whenReady(). The parsed profile is reused
// when the Store loads so startup does not read and parse profile.json twice.
let earlyProfileData = null;
try {
  earlyProfileData = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'profile.json'), 'utf8'));
  if (earlyProfileData && earlyProfileData.settings && earlyProfileData.settings.hardwareAcceleration === false) {
    app.disableHardwareAcceleration();
  }
} catch { earlyProfileData = null; }
// Trim Chromium features Rattle does not use (or implements itself) to keep
// idle process count, memory and background wakeups down.
app.commandLine.appendSwitch('disable-features', [
  'Translate',
  'HardwareMediaKeyHandling',
  'MediaRouter',
  'GlobalMediaControls',
  'OptimizationHints',
  'InterestFeedContentSuggestions',
  // Keep the active tab painting/presenting when another app covers or takes
  // focus from Rattle; otherwise Discord/OBS window shares can turn black.
  // Hidden background tabs still use backgroundThrottling; heavy unfocused
  // active tabs are capped by the blur-time rAF guard instead.
  'CalculateNativeWinOcclusion',
  // Keep Chromium's spare renderer enabled: disabling it saved ~60 MB idle
  // but made every new tab/new window wait for a cold renderer launch, which
  // made the app feel much slower. Speed wins over the idle-memory tradeoff.
].join(','));
// Network and browsing-speed tuning: HTTP/3/QUIC, larger HTTP/media caches,
// parallel downloads, and Zstandard content decoding where sites support it.
app.commandLine.appendSwitch('enable-quic');
app.commandLine.appendSwitch('enable-features', [
  'ParallelDownloading',
  'ZstdContentEncoding',
  'CompressionDictionaryTransport',
].join(','));
// Reuse one renderer process per site across tabs/windows. Chromium still
// keeps different sites isolated, but same-site pages (including every
// file:// browser shell window) share a process: new windows reuse the already
// warm shell renderer (~3x faster) and repeated-site tabs use less RAM.
app.commandLine.appendSwitch('process-per-site');
// A larger HTTP/media cache keeps repeat YouTube/Netflix assets and recently
// played video chunks on disk, so reloads and lossy Wi-Fi retries re-fetch less.
app.commandLine.appendSwitch('disk-cache-size', String(256 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(96 * 1024 * 1024));

// On Windows, Chromium's system proxy lookup (WPAD/auto-detect) can block the
// very first HTTP request for close to a second even when no proxy is
// configured. Detect the common direct-connection case up front and skip the
// lookup entirely; machines with an explicit proxy or PAC URL keep the normal
// system proxy path (which is warmed during startup instead).
function systemNeedsProxyLookup() {
  if (process.platform !== 'win32') return false;
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (String(process.env[key] || '').trim()) return true;
  }
  // Cache the common direct-connection result in the profile so repeated
  // launches skip the ~20ms reg.exe process spawn. Proxy configurations are
  // re-checked on every launch.
  let cacheFile = '';
  try {
    cacheFile = path.join(app.getPath('userData'), 'network-direct-cache.json');
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cached && cached.direct === true && Number(cached.checkedAt) > 0
      && Date.now() - Number(cached.checkedAt) < 30 * 60 * 1000) {
      return false;
    }
  } catch { /* no cache yet */ }
  let needsLookup = true;
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 700, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const proxyEnable = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    const proxyServer = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    const autoConfig = /AutoConfigURL\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    needsLookup = Boolean(
      (autoConfig && autoConfig[1].trim())
      || (proxyEnable && parseInt(proxyEnable[1], 16) !== 0 && proxyServer && proxyServer[1].trim()),
    );
  } catch {
    // If the registry cannot be read, keep Chromium's default system behavior.
    needsLookup = true;
  }
  try {
    if (cacheFile) {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ direct: !needsLookup, checkedAt: Date.now() }));
    }
  } catch { /* cache is best effort */ }
  return needsLookup;
}
const useDirectConnections = process.platform === 'win32' && !systemNeedsProxyLookup();
if (useDirectConnections) app.commandLine.appendSwitch('no-proxy-server');
// Mirror Chrome's audible-autoplay policy at the page level in tab-preload:
// muted video may always autoplay; audible media needs a user gesture on the
// page or a media-engaged site (tracked from the profile's browsing history).
// Relax Chromium's own gate so engaged sites such as YouTube start playback
// without showing a paused play overlay, exactly as they do in Chrome.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Must be set before any session is created so every network request and
// window default starts from the Chrome-compatible identity.
try { app.userAgentFallback = userAgentForSession(); } catch { /* ignore */ }

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    // Match desktop Chrome: relaunching the app opens another window, while
    // passing a URL opens that URL in a tab of the focused window. The taskbar
    // jump-list tasks pass --new-window / --incognito / --new-tab explicitly.
    const args = argv.map((arg) => String(arg).toLowerCase());
    const urls = argv.filter((arg) => /^(https?:|chrome:\/\/|www\.)/i.test(arg));
    const wantsNewWindow = args.includes('--new-window') || args.includes('--incognito');
    const wantsNewTab = args.includes('--new-tab');
    const target = [...controllers].find((controller) => controller.win.isFocused()) || [...controllers][0];
    if (wantsNewWindow) {
      createBrowserWindowWithUrls(urls, {
        incognito: args.includes('--incognito'),
        restore: false,
      });
      return;
    }
    if (target && (urls.length || wantsNewTab)) {
      if (urls.length) {
        for (const raw of urls) {
          const resolution = resolveInput(raw);
          target.createTab({ url: resolution.url, activate: true });
        }
      } else {
        target.createTab({ url: 'rattle://newtab/', activate: true, focusOmnibox: true });
      }
      if (target.win.isMinimized()) target.win.restore();
      target.win.focus();
      return;
    }
    // No URL or explicit tab flag: behave like launching Chrome again and
    // open a fresh window instead of just focusing the existing one.
    createBrowserWindowWithUrls([], { incognito: false, restore: false });
  });

  // Castlabs' Electron for Content Security (ECS) ships the components API
  // used to install and update Google's Widevine CDM. Start it as early as
  // possible and wait (bounded) before opening browser windows so DRM sites
  // such as Netflix/Spotify have com.widevine.alpha available on first load.
  async function ensureProtectedContentReady() {
    if (process.env.RATTLE_DISABLE_WIDEVINE === '1') return;
    if (!components || typeof components.whenReady !== 'function') {
      console.warn('[widevine] components API unavailable in this Electron runtime');
      return;
    }
    let timer = null;
    try {
      const install = components.whenReady().then(
        (result) => ({ ok: true, result }),
        (error) => ({ ok: false, error }),
      );
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), 15000);
        if (timer.unref) timer.unref();
      });
      const outcome = await Promise.race([install, timeout]);
      if (timer) clearTimeout(timer);
      if (outcome.timeout) {
        console.warn('[widevine] CDM installation is still running; continuing startup');
      } else if (!outcome.ok) {
        console.warn('[widevine] CDM unavailable:', outcome.error && outcome.error.message ? outcome.error.message : outcome.error);
      }
    } catch (error) {
      if (timer) clearTimeout(timer);
      console.warn('[widevine] initialization failed:', error && error.message ? error.message : error);
    }
  }

  app.whenReady().then(async () => {
    startLoopLagSampler();
    const protectedContentPromise = ensureProtectedContentReady();
    store = new Store(path.join(app.getPath('userData'), 'profile.json'), { parsed: earlyProfileData });
    // Sessions configured before the store existed may have applied the
    // spellcheck default; re-apply now that settings are readable.
    applySpellCheckerToAllSessions();
    earlyProfileData = null;
    passwordVault = new PasswordVault({
      filePath: path.join(app.getPath('userData'), 'passwords.enc'),
      cryptoBox: {
        isAvailable: () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } },
        encryptString: (text) => safeStorage.encryptString(text),
        decryptString: (buffer) => safeStorage.decryptString(Buffer.from(buffer)),
      },
    });
    passwordVault.load();
    paymentVault = new PaymentVault({
      filePath: path.join(app.getPath('userData'), 'cards.enc'),
      cryptoBox: {
        isAvailable: () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } },
        encryptString: (text) => safeStorage.encryptString(text),
        decryptString: (buffer) => safeStorage.decryptString(Buffer.from(buffer)),
      },
    });
    paymentVault.load();
    loadAiSettings();
    loadThreatListSync();
    try { fs.rmSync(path.join(app.getPath('userData'), 'quarantine'), { recursive: true, force: true }); } catch { /* ignore */ }
    coreExecutable = getCoreExecutable();
    if (coreExecutable) {
      const rattle = coreExecutable.endsWith('.rattle') || coreExecutable.endsWith('.rattle.exe');
      console.log(`[core] omnibox core executable: ${rattle ? 'Rattle-compiled' : 'Rust stand-in'} (${coreExecutable})`);
    } else {
      console.warn('[core] omnibox core executable not found; using the parity-tested JS resolver only');
    }
    const browserCoreExecutable = getBrowserCoreExecutable();
    if (browserCoreExecutable) {
      try {
        browserCore = new RattleBrowserCore(browserCoreExecutable);
        browserCore.start();
        console.log(`[core] browser-slice executable: Rattle-compiled (${browserCoreExecutable})`);
      } catch (error) {
        console.warn('[core] browser-slice failed to start:', error && error.message);
        browserCore = null;
      }
    } else {
      console.warn('[core] browser-slice executable not found; using the JS tab/navigation state only');
    }
    if (browserCore) {
      // Crash recovery: if the core dies mid-session, restart it and
      // rebuild authoritative state from the live tab projection.
      browserCore.onExit = () => scheduleCoreRestart();
      // Genuine ownership starts here: seed the core's bookmark/history sets
      // from the persisted projection and reserve the tab-id pool the whole
      // session mints from. Awaited so no tab can be created before the core
      // is ready to own it. Failures degrade loudly, never silently.
      try {
        await seedCoreFromStore(browserCore);
      } catch (error) {
        console.warn('[core] Rattle startup seeding failed:', error && error.message);
      }
    } else {
      console.warn('[core] RATTLE UNAVAILABLE: no browser-slice binary — JS fallback ids and Chromium nav state in use');
    }
    registerIpc();
    // Windows taskbar right-click tasks, matching Chrome's New window /
    // New Incognito window entries. Registering them talks to the Windows
    // shell, which blocks the main thread for ~70-200 ms; schedule it after
    // the first window has been created and only while no tab is loading, so
    // it cannot hitch the first page load.
    let userTasksRegistered = false;
    const registerUserTasks = () => {
      if (userTasksRegistered) return;
      try {
        app.setUserTasks([
        {
          program: process.execPath,
          arguments: '--new-window',
          iconPath: process.execPath,
          iconIndex: 0,
          title: 'New window',
          description: 'Open a new browser window',
        },
        {
          program: process.execPath,
          arguments: '--incognito',
          iconPath: process.execPath,
          iconIndex: 0,
          title: 'New Incognito window',
          description: 'Open a new Incognito window',
        },
        {
          program: process.execPath,
          arguments: '--new-tab',
          iconPath: process.execPath,
          iconIndex: 0,
          title: 'New tab',
          description: 'Open a new tab in the current window',
        },
        ]);
        userTasksRegistered = true;
      } catch { /* taskbar tasks unavailable */ }
    };
    const scheduleUserTasks = (delayMs) => {
      const timer = setTimeout(() => {
        if (userTasksRegistered) return;
        let loading = false;
        try {
          for (const controller of controllers) {
            for (const tab of controller.tabs.values()) {
              if (tab && tab.isLoading) { loading = true; break; }
            }
            if (loading) break;
          }
        } catch { /* ignore */ }
        if (loading) { scheduleUserTasks(4000); return; }
        registerUserTasks();
      }, delayMs);
      if (timer.unref) timer.unref();
    };
    ensureSession(PERSIST_PARTITION);
    const launchArgs = process.argv.map((arg) => String(arg).toLowerCase());
    const restore = !launchArgs.includes('--no-session-restore') && !launchArgs.includes('--new-window');
    const forceIncognito = launchArgs.includes('--incognito');
    const initialUrls = process.argv.slice(1).filter((arg) => /^(https?:|chrome:\/\/|www\.)/i.test(arg));
    warmStartupNetworking(initialUrls, restore);
    // Reload enabled extensions from the profile after the first window and
    // its initial navigation have started, so reading dozens/hundreds of MB of
    // extension files does not delay the first page request.
    let resolveRestoreExtensions;
    const restoreExtensionsPromise = new Promise((resolve) => { resolveRestoreExtensions = resolve; });
    let restoreExtensionsStarted = false;
    const beginRestoreExtensions = () => {
      if (restoreExtensionsStarted) return;
      restoreExtensionsStarted = true;
      restorePersistedExtensions()
        .catch((error) => console.warn('[extensions] restore failed:', error.message))
        .finally(() => resolveRestoreExtensions());
    };
    nativeTheme.on('updated', () => {
      for (const controller of controllers) {
        applyTitleBarColors(controller);
        controller.notifyState();
      }
      // Internal pages (New Tab logo, Settings, etc.) follow the OS theme too.
      broadcastInternalData();
    });

    // Fetch real site icons in the background for bookmarks, shortcuts and
    // recent history rows that have no cached favicon yet.
    // Defer background network/disk work until after the first window and its
    // first page have had a chance to load without competing for CPU/network.
    scheduleUserTasks(15000);
    // Cache cleanup walks/deletes Chromium cache directories asynchronously;
    // defer it past startup so disk I/O cannot compete with the first pages.
    setTimeout(() => { cleanupProfileCaches().catch(() => {}); }, 6500);
    setTimeout(() => { try { prewarmFavicons(); } catch { /* best effort */ } }, 3400);
    setTimeout(() => { refreshThreatListIfStale().catch(() => {}); }, 3900);
    setTimeout(async () => {
      // First Chrome-profile reconciliation reads bookmarks/extension state and
      // the Favicons SQLite database; defer it past initial startup so it cannot
      // stall the first few seconds of browsing.
      try { await restoreExtensionsPromise; } catch { /* ignore */ }
      await new Promise((resolve) => setTimeout(resolve, 6500));
      try { await syncChromeProfileNow(); } catch { /* ignore */ }
      startChromeWatcher();
      try { await refreshGoogleAccount(); } catch { /* ignore */ }
    }, 2600);

    // Widevine CDM is already cached on disk after the first run. Don't hold
    // the first window hostage while ECS re-validates it in the background;
    // only wait for the initial download/registration on a fresh profile.
    // The components promise keeps running in the background, so DRM is ready
    // by the time the user opens a streaming site or clicks play.
    let cdmInstalled = false;
    try { cdmInstalled = fs.existsSync(path.join(app.getPath('userData'), 'WidevineCdm')); } catch { /* ignore */ }
    if (!cdmInstalled) await protectedContentPromise;
    if (initialUrls.length > 0) {
      createBrowserWindowWithUrls(initialUrls, { incognito: forceIncognito, restore: false });
    } else {
      createBrowserWindow({ incognito: forceIncognito, restore });
    }
    // Extensions are restored shortly after the first shell reports ready, so
    // loading their manifests/service workers no longer delays first paint or
    // the initial page. A fallback timer keeps them loading even if the first
    // shell never reports ready (for example a minimized/hidden launch).
    const extensionFallbackTimer = setTimeout(beginRestoreExtensions, 1600);
    if (extensionFallbackTimer.unref) extensionFallbackTimer.unref();
    triggerStartupExtensions = () => {
      triggerStartupExtensions = null;
      clearTimeout(extensionFallbackTimer);
      const timer = setTimeout(beginRestoreExtensions, 150);
      if (timer.unref) timer.unref();
    };

    app.on('activate', () => {
      if (controllers.size === 0) createBrowserWindow({ restore });
    });
  });

  app.on('window-all-closed', () => {
    if (store) store.saveNow();
    app.quit();
  });

  app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch { /* ignore */ }
    if (host && certificateBypassHosts.has(host)) {
      event.preventDefault();
      callback(true);
    } else {
      callback(false);
    }
  });

  let quitFlushStarted = false;
  let quitFlushFinished = false;
  const flushSessionsForQuit = async () => {
    // Only the persistent browsing partition holds cookies/localStorage for
    // logins; the shell/find/incognito partitions are ephemeral UI state and
    // flushing them just added shutdown latency.
    try {
      const ses = session.fromPartition(PERSIST_PARTITION);
      try { ses.flushStorageData(); } catch { /* ignore */ }
      try { await ses.cookies.flushStore(); } catch { /* ignore */ }
    } catch { /* ignore */ }
  };

  app.on('before-quit', (event) => {
    if (chromeWatcherTimer) {
      clearInterval(chromeWatcherTimer);
      chromeWatcherTimer = null;
    }
    coreShuttingDown = true;
    if (browserCore) {
      try { browserCore.destroy(); } catch { /* ignore */ }
      browserCore = null;
    }
    for (const controller of controllers) controller.persistSessionNow({ immediate: true });
    if (store) store.saveNow();
    // Flush cookies and DOM storage to disk and actually wait for Chromium's
    // cookie store to finish writing before the process exits. Without this
    // await, close/restart could drop freshly rotated login cookies (Netflix,
    // Google, etc.) and sign the user out.
    if (quitFlushFinished) return;
    event.preventDefault();
    if (quitFlushStarted) return;
    quitFlushStarted = true;
    const timeout = new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      if (timer.unref) timer.unref();
    });
    Promise.race([flushSessionsForQuit(), timeout]).catch(() => {}).finally(() => {
      quitFlushFinished = true;
      app.quit();
    });
  });
}

module.exports = {
  // Exported for documentation tooling and tests that import this module indirectly.
  resolveInput,
  urlTools,
  parseTasklistCsv,
};
