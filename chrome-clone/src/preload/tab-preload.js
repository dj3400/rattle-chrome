'use strict';

// Sandboxed preload shared by every tab. The privileged bridge is only exposed
// to the browser's own rattle:// pages, never to ordinary web content.
const { contextBridge, ipcRenderer } = require('electron');

// Chrome's audible-autoplay policy: muted media may always autoplay; audible
// media is allowed after the user interacts with the page, or on sites the
// user has engaged with repeatedly (for example YouTube). Chromium's own gate
// is relaxed in main.js so engaged sites can start playing without a paused
// play overlay. Engaged media opened in a background tab (new tab from a link,
// bookmark, middle-click, etc.) is deferred until the user switches to that
// tab, matching Chrome: no audio/video plays in the background, and selecting
// the tab starts playback automatically instead of leaving a paused play
// button. Unfamiliar sites still get Chrome's NotAllowedError until a gesture.
if (/^https?:$/.test(window.location.protocol)) {
  let autoplayMode = 'block';
  try {
    if (typeof ipcRenderer.sendSync === 'function') {
      const policy = ipcRenderer.sendSync('tab:autoplay-engaged', window.location.href);
      if (policy && typeof policy === 'object') {
        if (policy.engaged) autoplayMode = policy.active ? 'allow' : 'defer';
      } else if (policy === true) {
        autoplayMode = 'allow';
      }
    }
  } catch { /* treat as not engaged */ }
  if (autoplayMode !== 'allow') {
    try {
      contextBridge.executeInMainWorld({
        func: (deferUntilVisible) => {
          let unlocked = false;
          const hasActivation = () => unlocked || Boolean(
            typeof navigator !== 'undefined'
            && navigator.userActivation
            && navigator.userActivation.isActive
          );
          const isMuted = (media) => {
            try { return Boolean(media.muted) || Number(media.volume) === 0; } catch { return false; }
          };
          const isHidden = () => {
            try { return document.visibilityState === 'hidden' || document.hidden === true; } catch { return false; }
          };
          let nativePlay = null;
          let becameVisible = !isHidden();
          const pendingPlays = new Map();
          const pendingAuto = new Set();
          const runPlay = (media, args) => {
            try {
              const result = nativePlay.apply(media, args);
              return Promise.resolve(result);
            } catch (error) {
              return Promise.reject(error);
            }
          };
          const flushDeferred = (force = false) => {
            if (!deferUntilVisible) return;
            if (!force && isHidden()) return;
            const queued = [...pendingPlays.entries()];
            pendingPlays.clear();
            for (const [media, waiters] of queued) {
              const args = waiters[waiters.length - 1].args || [];
              runPlay(media, args).then(
                () => { for (const waiter of waiters) waiter.resolve(); },
                (error) => { for (const waiter of waiters) waiter.reject(error); }
              );
            }
            const autos = [...pendingAuto];
            pendingAuto.clear();
            for (const media of autos) {
              runPlay(media, []).catch(() => {});
            }
          };
          const unlock = () => {
            unlocked = true;
            for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
              window.removeEventListener(type, unlock, true);
            }
            flushDeferred(true);
          };
          for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
            window.addEventListener(type, unlock, { capture: true, passive: true });
          }
          try {
            nativePlay = HTMLMediaElement.prototype.play;
            HTMLMediaElement.prototype.play = function patchedPlay(...args) {
              if (isMuted(this) || hasActivation()) {
                if (!unlocked && hasActivation()) unlock();
                return nativePlay.apply(this, args);
              }
              if (deferUntilVisible) {
                if (!isHidden()) becameVisible = true;
                if (becameVisible) return nativePlay.apply(this, args);
                // Engaged site opened in a background tab: remember the play
                // request and resolve it when the tab becomes visible.
                return new Promise((resolve, reject) => {
                  const waiters = pendingPlays.get(this) || [];
                  waiters.push({ args, resolve, reject });
                  pendingPlays.set(this, waiters);
                });
              }
              try { this.pause(); } catch { /* ignore */ }
              return Promise.reject(new DOMException('play() failed because the user didn\'t interact with the document first.', 'NotAllowedError'));
            };
          } catch { /* prototype frozen */ }
          const stopMedia = (event) => {
            const media = event.target;
            if (!media || typeof media.pause !== 'function' || isMuted(media) || hasActivation()) return;
            if (deferUntilVisible) {
              if (!isHidden()) { becameVisible = true; return; }
              if (becameVisible) return;
              // Autoplay attribute/site script started while hidden: hold it
              // until the tab is activated instead of showing a paused state.
              pendingAuto.add(media);
              try { media.pause(); } catch { /* ignore */ }
              return;
            }
            try { media.pause(); } catch { /* ignore */ }
          };
          document.addEventListener('play', stopMedia, true);
          document.addEventListener('playing', stopMedia, true);
          if (deferUntilVisible) {
            document.addEventListener('visibilitychange', () => {
              if (!isHidden()) {
                becameVisible = true;
                flushDeferred();
              }
            }, true);
            if (becameVisible) flushDeferred();
          }
          document.addEventListener('DOMContentLoaded', () => {
            if (hasActivation()) return;
            if (deferUntilVisible && becameVisible) return;
            for (const media of document.querySelectorAll('video,audio')) {
              if (isMuted(media)) continue;
              try { media.pause(); } catch { /* ignore */ }
            }
          }, true);
        },
        args: [autoplayMode === 'defer'],
      });
    } catch { /* executeInMainWorld unavailable */ }
  }
}

// Present a normal desktop Chrome identity to web pages before any of their
// scripts run. Google sign-in rejects embedded browsers that expose Chromium/
// Electron Client Hints (navigator.userAgentData) or lack the small
// window.chrome surface it expects. Main.js also rewrites the HTTP headers.
if (/^https?:$/.test(window.location.protocol)) {
  // Match the runtime's real Chromium version (also used by the main process
  // User-Agent and Client Hints headers) so page-visible and HTTP identities
  // never contradict each other.
  const uaVersionMatch = /Chrome\/([\d.]+)/.exec(navigator.userAgent || '');
  const chromeFullVersion = (process.versions && process.versions.chrome)
    || (uaVersionMatch && uaVersionMatch[1])
    || '156.0.8078.109';
  const chromeMajorVersion = String(chromeFullVersion).split('.')[0] || '156';
  let chromePlatformVersion = '15.0.0';
  try {
    const passed = (process.argv || []).find((arg) => /^--rattle-platform-version=/.test(String(arg)));
    if (passed) {
      chromePlatformVersion = String(passed).split('=')[1] || chromePlatformVersion;
    } else if (process.platform === 'win32' && typeof process.getSystemVersion === 'function') {
      const build = Number(String(process.getSystemVersion() || '').split('.')[2] || 0);
      if (build >= 26100) chromePlatformVersion = '19.0.0';
      else if (build >= 22000) chromePlatformVersion = '15.0.0';
      else if (build > 0) chromePlatformVersion = '10.0.0';
    }
  } catch { /* keep default */ }
  let isAmazonHost = false;
  try {
    const host = String(window.location.hostname || '');
    isAmazonHost = /(^|\.)amazon\.[a-z.]+$/i.test(host) || /(^|\.)primevideo\.com$/i.test(host);
  } catch { /* ignore */ }
  try {
    contextBridge.executeInMainWorld({
      func: (uaFullVersion, uaMajorVersion, platformVersion, amazonHost) => {
        try {
          // Keep in sync with CHROME_COMPAT_BRANDS in main.js and the GREASE
          // brand the bundled Chromium runtime emits natively ("Not:A-Brand";v="8").
          const brands = [
            { brand: 'Google Chrome', version: uaMajorVersion },
            { brand: 'Not:A-Brand', version: '8' },
            { brand: 'Chromium', version: uaMajorVersion },
          ];
          const fullVersionList = [
            { brand: 'Google Chrome', version: uaFullVersion },
            { brand: 'Not:A-Brand', version: '8.0.0.0' },
            { brand: 'Chromium', version: uaFullVersion },
          ];
          const platform = 'Windows';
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
          if (amazonHost) {
            // Amazon's passkey-first sign-in arms conditional WebAuthn
            // autofill on page load, which opens the OS "Sign in with a
            // passkey" prompt before the user can choose password or code.
            // Disable only conditional mediation on Amazon hosts: explicit
            // passkey buttons still work, while the page falls back to its
            // normal email/password and server-rendered code options.
            try {
              const credProto = window.CredentialsContainer && window.CredentialsContainer.prototype;
              const nativeGet = credProto && credProto.get;
              if (credProto && typeof nativeGet === 'function') {
                Object.defineProperty(credProto, 'get', {
                  configurable: true,
                  writable: true,
                  value: function patchedCredentialsGet(options) {
                    if (options && options.mediation === 'conditional') {
                      return Promise.reject(new DOMException('Conditional passkey autofill is disabled', 'NotAllowedError'));
                    }
                    return nativeGet.apply(this, arguments);
                  },
                });
              }
            } catch { /* keep native credentials */ }
            try {
              if (typeof window.PublicKeyCredential !== 'undefined') {
                Object.defineProperty(window.PublicKeyCredential, 'isConditionalMediationAvailable', {
                  configurable: true,
                  writable: true,
                  value: () => Promise.resolve(false),
                });
              }
            } catch { /* keep native conditional mediation check */ }
            try {
              if (typeof window.PublicKeyCredential !== 'undefined' && typeof window.PublicKeyCredential.getClientCapabilities === 'function') {
                const nativeCapabilities = window.PublicKeyCredential.getClientCapabilities;
                Object.defineProperty(window.PublicKeyCredential, 'getClientCapabilities', {
                  configurable: true,
                  writable: true,
                  value: async function patchedClientCapabilities() {
                    try {
                      const caps = await nativeCapabilities.call(window.PublicKeyCredential);
                      return Object.assign({}, caps || {}, { conditionalGet: false });
                    } catch {
                      return { conditionalGet: false };
                    }
                  },
                });
              }
            } catch { /* keep native capability report */ }
          }
          const chrome = window.chrome || {};
          if (!chrome.app) {
            chrome.app = {
              isInstalled: false,
              InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
              RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
              getDetails: () => null,
              getIsInstalled: () => false,
              installState: () => 'not_installed',
              runningState: () => 'cannot_run',
            };
          }
          if (!chrome.csi) chrome.csi = () => ({ onloadT: Date.now(), startE: Date.now(), pageT: 0, tran: 15 });
          if (!chrome.loadTimes) {
            chrome.loadTimes = () => ({
              commitLoadTime: Date.now() / 1000,
              connectionInfo: 'h2',
              finishDocumentLoadTime: 0,
              finishLoadTime: 0,
              firstPaintAfterLoadTime: 0,
              firstPaintTime: 0,
              navigationType: 'Other',
              npnNegotiatedProtocol: 'h2',
              requestTime: Date.now() / 1000,
              startLoadTime: Date.now() / 1000,
              wasAlternateProtocolAvailable: false,
              wasFetchedViaSpdy: true,
              wasNpnNegotiated: true,
            });
          }
          window.chrome = chrome;
        } catch { /* page may have frozen navigator */ }
      },
      args: [chromeFullVersion, chromeMajorVersion, chromePlatformVersion, isAmazonHost],
    });
  } catch {
    // executeInMainWorld unavailable: let main.js fall back to injecting on
    // dom-ready instead of running the identity script twice on every page.
    try { ipcRenderer.send('tab:compat-inject-failed'); } catch { /* ignore */ }
  }
}

// Let main know when the user actually interacts with the page (mouse or
// keyboard) so it can cancel a pending "focus the omnibox" reclaim after a new
// tab opens. The message carries no data and is mapped to a controller via the
// sender's webContents id in main.
let userInputReported = false;
const reportUserInput = () => {
  if (userInputReported) return;
  userInputReported = true;
  try { ipcRenderer.send('tab:user-input'); } catch { /* ignore */ }
};
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, reportUserInput, { capture: true, passive: true });
}

if (window.location.protocol === 'rattle:') {
  contextBridge.exposeInMainWorld('chromeClone', {
    getBootstrap: () => ipcRenderer.invoke('internal:bootstrap'),
    refresh: () => ipcRenderer.invoke('internal:data'),
    action: (action, payload) => ipcRenderer.invoke('internal:action', { action, payload: payload || {} }),
    openUrl: (url) => ipcRenderer.send('internal:open', String(url || '')),
    onData: (callback) => {
      const listener = (_event, message) => callback(message);
      ipcRenderer.on('internal:data', listener);
      return () => ipcRenderer.removeListener('internal:data', listener);
    },
  });
}
