'use strict';

// Sandboxed preload shared by every tab. The privileged bridge is only exposed
// to the browser's own rattle:// pages, never to ordinary web content.
const { contextBridge, ipcRenderer } = require('electron');

// New and restored web tabs start with media locked until the user clicks or
// presses a key on the page. Main tells the preload whether this document
// should be locked; installing the guard in the page's main world at document
// start stops sites such as YouTube from autoplaying or resuming in the
// background even when Chromium's own autoplay policy would allow it.
if (/^https?:$/.test(window.location.protocol)) {
  let mediaLocked = false;
  try {
    if (typeof ipcRenderer.sendSync === 'function') mediaLocked = Boolean(ipcRenderer.sendSync('tab:media-locked'));
  } catch { /* fall back to the normal autoplay policy */ }
  if (mediaLocked) {
    try {
      contextBridge.executeInMainWorld({
        func: () => {
          let unlocked = false;
          const hasActivation = () => unlocked || Boolean(
            typeof navigator !== 'undefined'
            && navigator.userActivation
            && navigator.userActivation.isActive
          );
          const unlock = () => {
            unlocked = true;
            for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
              window.removeEventListener(type, unlock, true);
            }
          };
          for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
            window.addEventListener(type, unlock, { capture: true, passive: true });
          }
          try {
            const nativePlay = HTMLMediaElement.prototype.play;
            HTMLMediaElement.prototype.play = function patchedPlay(...args) {
              if (!hasActivation()) {
                try { this.pause(); } catch { /* ignore */ }
                return Promise.reject(new DOMException('play() blocked until the user interacts with the page', 'NotAllowedError'));
              }
              if (!unlocked) unlock();
              return nativePlay.apply(this, args);
            };
          } catch { /* prototype frozen */ }
          const stopMedia = (event) => {
            const media = event.target;
            if (hasActivation() || !media || typeof media.pause !== 'function') return;
            try { media.pause(); } catch { /* ignore */ }
          };
          document.addEventListener('play', stopMedia, true);
          document.addEventListener('playing', stopMedia, true);
          document.addEventListener('DOMContentLoaded', () => {
            if (hasActivation()) return;
            for (const media of document.querySelectorAll('video,audio')) {
              try { media.pause(); } catch { /* ignore */ }
            }
          }, true);
        },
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
  const chromePlatformVersion = '15.0.0';
  try {
    contextBridge.executeInMainWorld({
      func: (uaFullVersion, uaMajorVersion, platformVersion) => {
        try {
          const brands = [
            { brand: 'Google Chrome', version: uaMajorVersion },
            { brand: 'Chromium', version: uaMajorVersion },
            { brand: 'Not_A Brand', version: '24' },
          ];
          const fullVersionList = [
            { brand: 'Google Chrome', version: uaFullVersion },
            { brand: 'Chromium', version: uaFullVersion },
            { brand: 'Not_A Brand', version: '24.0.0.0' },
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
      args: [chromeFullVersion, chromeMajorVersion, chromePlatformVersion],
    });
  } catch { /* executeInMainWorld unavailable: main.js re-injects on dom-ready */ }
}

// Let main know when the user actually interacts with the page (mouse or
// keyboard) so it can cancel a pending "focus the omnibox" reclaim after a new
// tab opens. The first gesture also synchronously unlocks media so the click
// that follows presses play on the first try. The messages carry no data and
// are mapped to a controller via the sender's webContents id in main.
let sentMediaUnlock = false;
function reportPageInput() {
  if (!sentMediaUnlock) {
    sentMediaUnlock = true;
    try { ipcRenderer.sendSync('tab:media-unlock'); } catch { /* ignore */ }
  }
  ipcRenderer.send('tab:user-input');
}
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, reportPageInput, { capture: true, passive: true });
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
