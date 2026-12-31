'use strict';

// Sandboxed preload shared by every tab. The privileged bridge is only exposed
// to the browser's own rattle:// pages, never to ordinary web content.
const { contextBridge, ipcRenderer } = require('electron');

// Blur-time frame cap: install a pass-through requestAnimationFrame wrapper in
// the page's main world at document start so even scripts that cache the native
// function can be capped later. While the window is focused the cap is 0 and
// callbacks go straight to native requestAnimationFrame. Main sends
// `tab:raf-cap` with 16 ms when Rattle loses focus (keeps a covered tab
// producing live frames for Discord/OBS window shares without spinning at the
// display's full uncapped rate) and 150 ms if the GPU process stays over one
// core busy while unfocused. Video playback is independent of rAF and keeps
// full frame rate.
try {
  contextBridge.executeInMainWorld({
    func: () => {
      if (window.__rattleRafShimInstalled) return;
      window.__rattleRafShimInstalled = true;
      const nativeRaf = window.requestAnimationFrame.bind(window);
      const nativeCancel = window.cancelAnimationFrame.bind(window);
      let cap = 0;
      let queue = new Map();
      let nextId = 1;
      let pending = false;
      let timer = 0;
      let lastFlush = 0;
      const flush = (ts) => {
        pending = false;
        lastFlush = performance.now();
        if (!queue.size) return;
        const items = [...queue.values()];
        queue.clear();
        for (const cb of items) {
          try { cb(ts); } catch (err) { setTimeout(() => { throw err; }, 0); }
        }
        if (queue.size) schedule();
      };
      const runFrame = () => {
        timer = 0;
        if (pending) return;
        pending = true;
        nativeRaf(flush);
      };
      const schedule = () => {
        if (pending) return;
        if (cap <= 0) { runFrame(); return; }
        pending = true;
        const wait = Math.max(0, cap - (performance.now() - lastFlush));
        timer = setTimeout(() => { timer = 0; pending = false; runFrame(); }, wait);
      };
      window.requestAnimationFrame = (cb) => {
        if (typeof cb !== 'function') return nativeRaf(cb);
        if (cap <= 0) return nativeRaf(cb);
        const id = nextId++;
        queue.set(id, cb);
        schedule();
        return id;
      };
      window.cancelAnimationFrame = (id) => {
        if (queue.has(id)) { queue.delete(id); return; }
        return nativeCancel(id);
      };
      window.__rattleSetRafCap = (value) => {
        const next = Math.max(0, Math.min(1000, Math.round(Number(value) || 0)));
        const wasPositive = cap > 0;
        cap = next;
        if (cap <= 0) {
          if (timer) { clearTimeout(timer); timer = 0; pending = false; }
          if (queue.size) {
            const queued = [...queue.values()];
            queue.clear();
            nativeRaf((ts) => { for (const cb of queued) { try { cb(ts); } catch {} } });
          }
        } else if (wasPositive || queue.size) {
          schedule();
        }
      };
    },
    args: [],
  });
} catch { /* shim is optional */ }
try {
  ipcRenderer.on('tab:raf-cap', (_event, value) => {
    const cap = Math.max(0, Math.min(1000, Math.round(Number(value) || 0)));
    try {
      contextBridge.executeInMainWorld({
        func: (ms) => {
          if (typeof window.__rattleSetRafCap === 'function') window.__rattleSetRafCap(ms);
        },
        args: [cap],
      });
    } catch { /* ignore */ }
  });
} catch { /* ignore */ }

// Live-connection tracker: counts open WebSockets and RTCPeerConnections in the
// page's main world and tells main when the count crosses zero. Main never
// discards a tab with a live socket, so chat/meeting sites keep their
// connection while another tab is in use, whatever their domain.
try {
  const reportLive = (live) => {
    try { ipcRenderer.send('tab:live-connections', live); } catch { /* ignore */ }
  };
  contextBridge.executeInMainWorld({
    func: (report) => {
      if (window.__rattleLiveTrackerInstalled) return;
      window.__rattleLiveTrackerInstalled = true;
      let open = 0;
      let reported = false;
      const sync = () => {
        const live = open > 0;
        if (live === reported) return;
        reported = live;
        try { report(live); } catch { /* ignore */ }
      };
      const NativeWS = window.WebSocket;
      if (typeof NativeWS === 'function') {
        const Tracked = new Proxy(NativeWS, {
          construct(Target, args) {
            const socket = new Target(...args);
            // A socket counts from creation until it closes or fails.
            open += 1;
            sync();
            socket.addEventListener('close', () => { open = Math.max(0, open - 1); sync(); }, { once: true });
            return socket;
          },
        });
        try { window.WebSocket = Tracked; } catch { /* keep native */ }
      }
      const NativeRTC = window.RTCPeerConnection;
      if (typeof NativeRTC === 'function') {
        const TrackedRTC = new Proxy(NativeRTC, {
          construct(Target, args) {
            const pc = new Target(...args);
            open += 1;
            sync();
            pc.addEventListener('connectionstatechange', () => {
              if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
                open = Math.max(0, open - 1); sync();
              }
            });
            return pc;
          },
        });
        try { window.RTCPeerConnection = TrackedRTC; } catch { /* keep native */ }
      }
    },
    args: [reportLive],
  });
} catch { /* never break the page preload */ }

// Chrome's audible-autoplay policy: muted media may always autoplay; audible
// media is allowed after the user interacts with the page, or on sites the
// user has engaged with repeatedly (for example YouTube). Chromium's own gate
// is relaxed in main.js so engaged sites can start playing without a paused
// play overlay. A link/bookmark/window.open opened in a new tab (foreground or
// background, including middle-click and "Open link in new tab") must wait for
// the first user gesture in that page: it never plays automatically on arrival
// or merely because the user switched to the tab. Other engaged background
// tabs (session restore, extension-created) defer until visible. Unfamiliar
// sites still get Chrome's NotAllowedError until a gesture.
if (/^https?:$/.test(window.location.protocol)) {
  // Async autoplay policy: the gate installs immediately in a 'pending'
  // mode (plays held for the few ms until main answers) reading a LIVE
  // mode object, then main's answer patches the mode in place. A sendSync
  // round-trip during document start stalls
  // the renderer's main thread on every navigation (jank on every page)
  // and previously broke tab layout when the main process was busy — the
  // same reason the permissions shim below is async.
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        if (window.__rattleAutoplayGateInstalled) return;
        window.__rattleAutoplayGateInstalled = true;
        // Live mode, patched async by the preload once main answers:
        // 'block' | 'defer' (engaged, background tab) | 'gesture'
        // (engaged but opened by link/new-tab: wait for first gesture) |
        // 'allow' (engaged + active: Chrome plays freely).
        const state = { mode: 'pending' };
        try { Object.defineProperty(window, '__rattleAutoplayState', { value: state, configurable: true }); } catch { /* ignore */ }
        let unlocked = false;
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
            return Promise.resolve(nativePlay.apply(media, args));
          } catch (error) {
            return Promise.reject(error);
          }
        };
        const deferUntilVisible = () => state.mode === 'defer';
        const deferUntilGesture = () => state.mode === 'gesture';
        // 'pending' (main has not answered yet) always holds: the answer
        // lands within milliseconds and then flushes (allow/defer/gesture)
        // or rejects (block) exactly as the old synchronous policy did.
        const deferPending = () => (deferUntilVisible() && !becameVisible)
          || (deferUntilGesture() && !unlocked);
        const rejectPending = () => {
          const queued = [...pendingPlays.entries()];
          pendingPlays.clear();
          pendingAuto.clear();
          for (const [, waiters] of queued) {
            for (const waiter of waiters) {
              try { waiter.reject(new DOMException('play() failed because the user didn\'t interact with the document first.', 'NotAllowedError')); } catch { /* ignore */ }
            }
          }
        };
        const flushDeferred = (force = false) => {
          // 'block' and 'gesture' both reject play() immediately in Chrome;
          // any play held during the brief 'pending' window must reject now
          // that the real mode is known (after a gesture, unlocked pages
          // bypass the gate entirely, so this never eats a legit play).
          if (state.mode === 'block' || state.mode === 'gesture') {
            if (!unlocked) rejectPending();
            return;
          }
          if (state.mode === 'pending' && !force) return;
          if (!force && deferPending()) return;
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
        try { Object.defineProperty(window, '__rattleAutoplayFlush', { value: flushDeferred, configurable: true }); } catch { /* ignore */ }
        const unlock = () => {
          unlocked = true;
          for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
            window.removeEventListener(type, onGesture, true);
          }
          flushDeferred(true);
        };
        const onGesture = (event) => {
          // Only trusted browser input counts. Extension content-script
          // injection (executeJavaScript with userGesture) and synthetic
          // page events must not unlock audible autoplay.
          if (event && event.isTrusted === false) return;
          unlock();
        };
        for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
          window.addEventListener(type, onGesture, { capture: true, passive: true });
        }
        try {
          nativePlay = HTMLMediaElement.prototype.play;
          HTMLMediaElement.prototype.play = function patchedPlay(...args) {
            if (state.mode === 'allow' || isMuted(this) || unlocked) {
              return nativePlay.apply(this, args);
            }
            if (state.mode === 'pending' || deferUntilVisible()) {
              if (state.mode !== 'pending' && !deferPending()) return nativePlay.apply(this, args);
              // Engaged site whose playback must wait (background tab or
              // link-opened tab): hold the play request and resolve it
              // when the tab becomes visible / first gesture happens.
              return new Promise((resolve, reject) => {
                // Bound the deferred queue so a hidden page cycling through
                // many detached media elements cannot retain them forever.
                if (!pendingPlays.has(this) && pendingPlays.size >= 32) {
                  const oldest = pendingPlays.keys().next().value;
                  const stale = pendingPlays.get(oldest) || [];
                  pendingPlays.delete(oldest);
                  for (const waiter of stale) {
                    try { waiter.reject(new DOMException('The play request was superseded.', 'AbortError')); } catch { /* ignore */ }
                  }
                }
                const waiters = pendingPlays.get(this) || [];
                waiters.push({ args, resolve, reject });
                pendingPlays.set(this, waiters);
              });
            }
            // Same as Chrome without a user gesture: pause and reject. Holding
            // the call pending made site players (YouTube) think they were
            // already playing, so their own click handler paused the video.
            try { this.pause(); } catch { /* ignore */ }
            return Promise.reject(new DOMException('play() failed because the user didn\'t interact with the document first.', 'NotAllowedError'));
          };
        } catch { /* prototype frozen */ }
        const stopMedia = (event) => {
          const media = event.target;
          if (!media || typeof media.pause !== 'function' || isMuted(media) || unlocked) return;
          if (state.mode === 'allow') return;
          if (state.mode === 'pending' || deferUntilVisible()) {
            if (!isHidden()) becameVisible = true;
            if (state.mode !== 'pending' && !deferPending()) return;
            // Autoplay attribute/site script started before activation or
            // before the first gesture: hold it instead of showing a paused
            // state so playback can start when the user is ready.
            if (!pendingAuto.has(media) && pendingAuto.size >= 32) {
              pendingAuto.delete(pendingAuto.values().next().value);
            }
            pendingAuto.add(media);
            try { media.pause(); } catch { /* ignore */ }
            return;
          }
          try { media.pause(); } catch { /* ignore */ }
        };
        document.addEventListener('play', stopMedia, true);
        document.addEventListener('playing', stopMedia, true);
        document.addEventListener('visibilitychange', () => {
          if (!isHidden()) {
            becameVisible = true;
            flushDeferred();
          }
        }, true);
        document.addEventListener('DOMContentLoaded', () => {
          if (unlocked) return;
          if (state.mode === 'allow') return;
          if (deferUntilVisible() && !deferPending()) return;
          for (const media of document.querySelectorAll('video,audio')) {
            if (isMuted(media)) continue;
            if ((state.mode === 'pending' || deferUntilVisible()) && (state.mode === 'pending' || deferPending())) {
              if (!pendingAuto.has(media) && pendingAuto.size >= 32) {
                pendingAuto.delete(pendingAuto.values().next().value);
              }
              pendingAuto.add(media);
            }
            try { media.pause(); } catch { /* ignore */ }
          }
        }, true);
      },
      args: [],
    });
  } catch { /* executeInMainWorld unavailable */ }
  try {
    if (ipcRenderer && typeof ipcRenderer.invoke === 'function') {
      ipcRenderer.invoke('tab:autoplay-engaged', window.location.href).then((policy) => {
        try {
          let nextMode = 'block';
          if (policy && typeof policy === 'object') {
            if (policy.engaged) {
              nextMode = policy.blockUntilGesture ? 'gesture'
                : (policy.active ? 'allow' : 'defer');
            }
          } else if (policy === true) {
            nextMode = 'allow';
          }
          contextBridge.executeInMainWorld({
            func: (mode) => {
              try {
                const state = window.__rattleAutoplayState;
                if (!state) return;
                state.mode = mode;
                if (typeof window.__rattleAutoplayFlush === 'function') {
                  window.__rattleAutoplayFlush(mode === 'allow');
                }
              } catch { /* ignore */ }
            },
            args: [nextMode],
          });
        } catch { /* keep block default */ }
      }).catch(() => { /* keep block default */ });
    }
  } catch { /* keep block default */ }
}

// Present a normal desktop Chrome identity to web pages before any of their
// scripts run. Google sign-in rejects embedded browsers that expose Chromium/
// Electron Client Hints (navigator.userAgentData) or lack the small
// window.chrome surface it expects. Main.js also rewrites the HTTP headers.
if (/^https?:$/.test(window.location.protocol)) {
  // Match the main-process compat version (also used by the main process
  // User-Agent and Client Hints headers) so page-visible and HTTP identities
  // never contradict each other.
  // The HTTP layer sends the FULL build (e.g. sec-ch-ua-full-version:
  // "159.0.8154.113") while the UA string itself is reduced to major.0.0.0;
  // parsing the full version out of the UA therefore produced a reduced
  // "159.0.0.0" that contradicted the wire Client Hints on every page
  // (fingerprinting/bot checks such as reCAPTCHA and Netflix sign-in can
  // see the mismatch). Main passes its authoritative compat version via
  // additionalArguments; fall back to the claimed floor, then the UA.
  const passedVersionArg = (process.argv || []).find((arg) => /^--rattle-chrome-version=/.test(String(arg)));
  const chromeFullVersion = (passedVersionArg && String(passedVersionArg).split('=')[1].trim())
    || '159.0.8154.113';
  const chromeMajorVersion = String(chromeFullVersion).split('.')[0] || '159';
  // GREASE brand rotates per Chromium major; keep in sync with main.js.
  const chromeGreaseBrand = Number(chromeMajorVersion) >= 159 ? 'Not/A)Brand' : 'Not:A-Brand';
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
  // Per-origin permission states for the main-world shim below: Electron's
  // boolean permission-check handler cannot report Chrome's undecided
  // "prompt" state, so query() and Notification.permission would read
  // "denied"/"denied" where real Chrome reads "prompt"/"default". The
  // shim injects prompt-defaults at document start, then the persisted
  // decisions are fetched async and patched in live (a sendSync round-trip
  // here stalled page load and broke tab-view layout in testing).
  let permissionStates = null;
  try {
    if (ipcRenderer && typeof ipcRenderer.invoke === 'function') {
      ipcRenderer.invoke('permissions:query-states', window.location.href).then((rawStates) => {
        try {
          const states = typeof rawStates === 'string' ? JSON.parse(rawStates) : rawStates;
          if (!states || typeof states !== 'object') return;
          permissionStates = states;
          contextBridge.executeInMainWorld({
            func: (liveStates) => {
              try {
                Object.defineProperty(window, '__rattlePermStates', { value: liveStates, configurable: true, writable: true });
                if (window.Notification && liveStates.notifications) {
                  const np = liveStates.notifications === 'granted' ? 'granted'
                    : liveStates.notifications === 'denied' ? 'denied' : 'default';
                  try { Object.defineProperty(window.Notification, 'permission', { value: np, configurable: true }); } catch { /* ignore */ }
                }
              } catch { /* ignore */ }
            },
            args: [states],
          });
        } catch { /* keep prompt defaults */ }
      }).catch(() => { /* keep prompt defaults */ });
    }
  } catch { /* main-process PAGE_SCRIPT fallback still applies */ }
  try {
    contextBridge.executeInMainWorld({
      func: (uaFullVersion, uaMajorVersion, platformVersion, amazonHost, greaseBrand, permStates) => {
        try {
          // Keep in sync with CHROME_COMPAT_BRANDS in main.js and the GREASE
          // brand the bundled Chromium runtime emits natively ("Not:A-Brand";v="8").
          const brands = [
            { brand: 'Google Chrome', version: uaMajorVersion },
            { brand: greaseBrand, version: '8' },
            { brand: 'Chromium', version: uaMajorVersion },
          ];
          const fullVersionList = [
            { brand: 'Google Chrome', version: uaFullVersion },
            { brand: greaseBrand, version: '8.0.0.0' },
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
              const nativeCreate = credProto && credProto.create;
              const rejectPasskey = () => Promise.reject(new DOMException('Passkeys are disabled for Amazon sign-in', 'NotAllowedError'));
              if (credProto && typeof nativeGet === 'function') {
                Object.defineProperty(credProto, 'get', {
                  configurable: true,
                  writable: true,
                  value: function patchedCredentialsGet(options) {
                    // Amazon's passkey-first sign-in can request WebAuthn without
                    // conditional mediation and open the Windows Security QR dialog
                    // before password / shopping-app code can be used. Block every
                    // passkey request on Amazon/Prime hosts; non-passkey credential
                    // requests still pass through untouched.
                    if (options && (options.publicKey || options.mediation === 'conditional' || options.mediation === 'required')) {
                      return rejectPasskey();
                    }
                    return nativeGet.apply(this, arguments);
                  },
                });
              }
              if (credProto && typeof nativeCreate === 'function') {
                Object.defineProperty(credProto, 'create', {
                  configurable: true,
                  writable: true,
                  value: function patchedCredentialsCreate(options) {
                    if (options && options.publicKey) return rejectPasskey();
                    return nativeCreate.apply(this, arguments);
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
              if (typeof window.PublicKeyCredential !== 'undefined' && typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
                Object.defineProperty(window.PublicKeyCredential, 'isUserVerifyingPlatformAuthenticatorAvailable', {
                  configurable: true,
                  writable: true,
                  value: () => Promise.resolve(false),
                });
              }
            } catch { /* keep native platform authenticator check */ }
            try {
              if (typeof window.PublicKeyCredential !== 'undefined' && typeof window.PublicKeyCredential.getClientCapabilities === 'function') {
                const nativeCapabilities = window.PublicKeyCredential.getClientCapabilities;
                Object.defineProperty(window.PublicKeyCredential, 'getClientCapabilities', {
                  configurable: true,
                  writable: true,
                  value: async function patchedClientCapabilities() {
                    try {
                      const caps = await nativeCapabilities.call(window.PublicKeyCredential);
                      return Object.assign({}, caps || {}, {
                        conditionalGet: false,
                        passkeyPlatformAuthenticator: false,
                        hybridTransport: false,
                        userVerifyingPlatformAuthenticator: false,
                      });
                    } catch {
                      return { conditionalGet: false, passkeyPlatformAuthenticator: false, hybridTransport: false, userVerifyingPlatformAuthenticator: false };
                    }
                  },
                });
              }
            } catch { /* keep native capability report */ }
          }
          const chrome = window.chrome || {};
          // Key order matches real Chrome ([loadTimes, csi, app]).
          if (!chrome.loadTimes) {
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
          try {
            const PROMPT_PERMS = ['camera', 'microphone', 'notifications', 'geolocation', 'midi', 'clipboard-read', 'push'];
            const permStateFor = (name) => {
              try {
                const live = window.__rattlePermStates;
                if (live && live[name]) return live[name];
              } catch { /* ignore */ }
              return PROMPT_PERMS.includes(name) ? 'prompt' : null;
            };
            if (navigator.permissions && typeof navigator.permissions.query === 'function') {
              const nativeQuery = navigator.permissions.query.bind(navigator.permissions);
              navigator.permissions.query = (descriptor) => {
                try {
                  const name = descriptor && descriptor.name;
                  const state = name ? permStateFor(name) : null;
                  if (name && state) return Promise.resolve({ name, state, onchange: null });
                } catch { /* fall through to native */ }
                return nativeQuery(descriptor);
              };
            }
            if (window.Notification) {
              const initialState = permStateFor('notifications') || 'default';
              const np = initialState === 'granted' ? 'granted' : initialState === 'denied' ? 'denied' : 'default';
              try { Object.defineProperty(window.Notification, 'permission', { value: np, configurable: true }); } catch { /* ignore */ }
            }
          } catch { /* ignore */ }
        } catch { /* page may have frozen navigator */ }
      },
      args: [chromeFullVersion, chromeMajorVersion, chromePlatformVersion, isAmazonHost, chromeGreaseBrand, permissionStates],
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
const reportUserInput = (event) => {
  // Ignore synthetic pointer/key events dispatched by page scripts; only real
  // browser input should clear the tab's autoplay block flag.
  if (event && event.isTrusted === false) return;
  if (userInputReported) return;
  userInputReported = true;
  try { ipcRenderer.send('tab:user-input'); } catch { /* ignore */ }
};
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, reportUserInput, { capture: true, passive: true });
}

// Amazon's Prime Video SSO password page on www.amazon.com does not render the
// native "Sign in with Amazon shopping app" (security-code) option, even though
// the regular Amazon sign-in flow does. Add a browser-level helper that routes
// through Amazon's official security-code flow on the same account and returns
// to the Prime Video SSO request after the code is verified. This never fakes
// Amazon page state: it only navigates to official Amazon endpoints and detects
// the signed-in Amazon page to resume the original SSO URL.
function installAmazonCodeSigninHelper () {
  try {
    if (window.top !== window) return;
    const host = String(window.location.hostname || '').toLowerCase();
    if (!/(^|\.)amazon\.[a-z.]+$/.test(host)) return;
    if (!/^https?:$/.test(window.location.protocol)) return;

    const RETURN_KEY = 'rattle.amazonCode.return';
    const EMAIL_KEY = 'rattle.amazonCode.email';
    const TIME_KEY = 'rattle.amazonCode.time';
    const CONTINUE_AUTO_KEY = 'rattle.amazonCode.continueAuto';
    const MSHOP_AUTO_KEY = 'rattle.amazonCode.mshopAuto';
    const MAX_AGE_MS = 15 * 60 * 1000;
    const read = (key) => { try { return window.sessionStorage.getItem(key) || ''; } catch { return ''; } };
    const write = (key, value) => { try { window.sessionStorage.setItem(key, String(value)); } catch { /* ignore */ } };
    const clearState = () => {
      try {
        window.sessionStorage.removeItem(RETURN_KEY);
        window.sessionStorage.removeItem(EMAIL_KEY);
        window.sessionStorage.removeItem(TIME_KEY);
        window.sessionStorage.removeItem(CONTINUE_AUTO_KEY);
        window.sessionStorage.removeItem(MSHOP_AUTO_KEY);
      } catch { /* ignore */ }
    };
    const safeReturnUrl = (raw) => {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'https:') return '';
        if (!/(^|\.)amazon\.[a-z.]+$/.test(parsed.hostname.toLowerCase())) return '';
        if (!/^\/ap\/signin(?:\/|$)/.test(parsed.pathname)) return '';
        return parsed.href;
      } catch { return ''; }
    };
    const rawReturn = read(RETURN_KEY);
    const savedAt = Number(read(TIME_KEY)) || 0;
    const returnUrl = (rawReturn && savedAt && (Date.now() - savedAt) < MAX_AGE_MS) ? safeReturnUrl(rawReturn) : '';
    if (rawReturn && !returnUrl) clearState();

    const pathname = String(window.location.pathname || '');
    const isSigninPage = /^\/ap\/signin(?:\/|$)/.test(pathname) || /^\/ax\/claim(?:\/|$)/.test(pathname);
    const isAuthPath = /^\/ap\//.test(pathname) || /^\/ax\//.test(pathname);
    const isSignedIn = () => Boolean(
      document.querySelector('#nav-item-signout, [data-nav-role="signout"], #nav-link-accountList[aria-label*="Hello" i]')
      || /hello/i.test((document.querySelector('#nav-link-accountList-nav-line-1') || {}).textContent || '')
    );

    const decodeApe = (value) => {
      const text = String(value || '');
      if (!text.startsWith('ape:')) return text;
      try { return window.atob(text.slice(4)); } catch { return text; }
    };
    const isPrimeVideoSso = () => {
      if (/amzn_prime_video|primevideo/i.test(window.location.href)) return true;
      try {
        if (document.querySelector('a[href*="primevideo.com"]')) return true;
        const forms = document.querySelectorAll('form');
        for (let i = 0; i < forms.length; i += 1) {
          const form = forms[i];
          if (/primevideo/i.test(form.getAttribute('action') || '')) return true;
          const ret = form.querySelector('input[name="openid.return_to"]');
          if (ret && /primevideo/i.test(decodeApe(ret.value))) return true;
        }
      } catch { /* ignore */ }
      return false;
    };

    const regularSigninUrl = () => {
      const url = new URL('https://www.amazon.com/ap/signin');
      url.search = new URLSearchParams({
        'openid.return_to': 'https://www.amazon.com/?ref_=nav_ya_signin',
        'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
        'openid.assoc_handle': 'usflex',
        'openid.mode': 'checkid_setup',
        'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
        'openid.ns': 'http://specs.openid.net/auth/2.0',
      }).toString();
      return url.href;
    };

    const styleHint = (element) => {
      element.style.cssText = 'margin:12px 0;padding:10px 12px;border:1px solid #d5d9d9;border-radius:8px;background:#f7fafa;font:13px/1.35 Arial,sans-serif;color:#0f1111;';
    };

    const addMshopHint = () => {
      const mshop = document.querySelector('#auth-signin-via-mshop-section');
      if (!mshop || !returnUrl) return;
      if (!document.getElementById('rattle-code-hint')) {
        const hint = document.createElement('div');
        hint.id = 'rattle-code-hint';
        styleHint(hint);
        hint.innerHTML = '<strong>Rattle:</strong> use the button below to get a security code from your Amazon Shopping app. After you verify it, Rattle returns you to Prime Video.';
        mshop.parentNode.insertBefore(hint, mshop);
        try { mshop.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ }
      }
    };

    const addHelperButton = () => {
      if (!isSigninPage || !isPrimeVideoSso()) return false;
      if (document.getElementById('rattle-code-signin')) return true;
      if (document.querySelector('#auth-signin-via-mshop-section')) return false;
      const password = document.querySelector('#ap_password');
      const visibleEmail = document.querySelector('#ap_email_login, #ap_email, input[name="email"]:not([type="hidden"])');
      const form = (password && password.closest('form')) || (visibleEmail && visibleEmail.closest('form')) || document.querySelector('form[name="signin"]') || document.querySelector('#ap_signin_form');
      const host = document.createElement('div');
      host.id = 'rattle-code-signin';
      styleHint(host);
      const title = document.createElement('div');
      title.textContent = 'Sign in with code';
      title.style.cssText = 'font-weight:700;font-size:14px;margin-bottom:6px;';
      const btn = document.createElement('button');
      btn.id = 'rattle-code-signin-btn';
      btn.type = 'button';
      btn.textContent = "Sign in with code (Amazon Shopping app)";
      btn.style.cssText = 'width:100%;padding:9px 12px;border:1px solid #888;border-radius:8px;background:linear-gradient(#f7dfa5,#f0c14b);color:#111;font:600 13px Arial,sans-serif;cursor:pointer;';
      const note = document.createElement('div');
      note.textContent = "Uses Amazon's official security-code flow. After verifying the code from your Amazon Shopping app, you'll return to Prime Video.";
      note.style.cssText = 'margin-top:6px;font-size:12px;color:#565959;line-height:1.35;';
      btn.addEventListener('click', () => {
        try {
          const emailInput = document.querySelector('input[name="email"]:not([type="hidden"])');
          const hiddenEmail = document.querySelector('input[name="email"][type="hidden"], input[name="email"]');
          const email = String((emailInput && emailInput.value) || (hiddenEmail && hiddenEmail.value) || read(EMAIL_KEY) || '').trim();
          if (email) write(EMAIL_KEY, email);
          write(RETURN_KEY, window.location.href);
          write(TIME_KEY, Date.now());
          read(CONTINUE_AUTO_KEY) && window.sessionStorage.removeItem(CONTINUE_AUTO_KEY);
          read(MSHOP_AUTO_KEY) && window.sessionStorage.removeItem(MSHOP_AUTO_KEY);
          window.location.href = regularSigninUrl();
        } catch { /* ignore */ }
      });
      host.appendChild(title);
      host.appendChild(btn);
      host.appendChild(note);
      try {
        if (form && form.parentNode) form.parentNode.insertBefore(host, form.nextSibling);
        else {
          const container = document.querySelector('#ap_container, #authportal-main-section, main, .a-container') || document.body;
          container.appendChild(host);
        }
      } catch { return false; }
      return true;
    };

    let attempts = 0;
    const scan = () => {
      attempts += 1;
      // After the security code is verified, Amazon redirects to the regular
      // signed-in home page. Resume the saved Prime Video SSO request so the
      // existing Amazon session signs the user into Prime Video directly.
      if (returnUrl && !isAuthPath) {
        if (isSignedIn()) {
          clearState();
          try { window.location.replace(returnUrl); } catch { /* ignore */ }
          return;
        }
        if (attempts < 8) setTimeout(scan, 400);
        return;
      }
      if (returnUrl && isSigninPage) {
        const emailInput = document.querySelector('#ap_email_login, #ap_email, input[name="email"]:not([type="hidden"])');
        const savedEmail = read(EMAIL_KEY);
        if (emailInput && savedEmail && !emailInput.value) {
          try {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            setter.call(emailInput, savedEmail);
            emailInput.dispatchEvent(new Event('input', { bubbles: true }));
            emailInput.dispatchEvent(new Event('change', { bubbles: true }));
          } catch { /* ignore */ }
        }
        const mshop = document.querySelector('#auth-signin-via-mshop-section');
        const emailValue = emailInput ? String(emailInput.value || '').trim() : '';
        // Helper flow: the email came from the Prime Video sign-in page, so
        // continue through Amazon's official form automatically once, then let
        // Amazon's own shopping-app/security-code button send the code.
        if (emailInput && savedEmail && emailValue === savedEmail && !mshop && !read(CONTINUE_AUTO_KEY)) {
          const continueBtn = document.querySelector('#continue input[type="submit"], #continue button, input[type="submit"], button[type="submit"]');
          if (continueBtn) {
            write(CONTINUE_AUTO_KEY, '1');
            setTimeout(() => { try { continueBtn.click(); } catch { /* ignore */ } }, 180);
          }
        }
        addMshopHint();
        if (mshop && !read(MSHOP_AUTO_KEY)) {
          const control = mshop.querySelector('input[type="submit"], button, a');
          if (control) {
            write(MSHOP_AUTO_KEY, '1');
            setTimeout(() => { try { control.click(); } catch { /* ignore */ } }, 180);
          }
        }
        if (attempts < 20 && !mshop && !emailInput) {
          setTimeout(scan, 250);
        }
      } else if (isSigninPage && !returnUrl) {
        addHelperButton();
        if (attempts < 20 && isPrimeVideoSso() && !document.getElementById('rattle-code-signin') && !document.querySelector('#auth-signin-via-mshop-section')) {
          setTimeout(scan, 200);
        }
      }
    };
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', scan, { once: true });
    else scan();
  } catch { /* never break page preload */ }
}
try { installAmazonCodeSigninHelper(); } catch { /* ignore */ }

// Chrome Web Store install support. The Store's backend serves a
// "Switch to Chrome to install extensions and themes" banner with "Add to
// Chrome" disabled because its server-side classification does not recognize
// the browser as desktop Chrome (measured: UA, Client Hints and headers are
// byte-identical to real Chrome yet the restriction stays). Rattle installs
// extensions through its own CRX pipeline, so the page patch re-enables the
// real flow: hide the banner, enable the button and route the click through
// the store installer.
if (/^https?:$/.test(window.location.protocol) && /(^|\.)chromewebstore\.google\.com$/.test(String(window.location.hostname || ''))) {
  contextBridge.exposeInMainWorld('__rattleWebStore', {
    install: (id) => ipcRenderer.invoke('internal:action', { action: 'extensions.install-store', payload: { input: id } }),
    remove: (id) => ipcRenderer.invoke('internal:action', { action: 'extensions.remove', payload: { id } }),
    installedIds: () => ipcRenderer.invoke('extensions:installed-ids'),
  });
  // Page patch in the main world: hide the "Switch to Chrome" banner, enable
  // "Add to Chrome" and route clicks through Rattle's CRX installer.
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        if (window.__rattleStorePatchInstalled) return;
        window.__rattleStorePatchInstalled = true;
        const installer = window.__rattleWebStore;
        if (!installer) return;
        const detectId = () => {
          const m = /\/detail\/(?:[^/?#]+\/)?([a-p]{32})(?:[/?#]|$)/i.exec(String(location.pathname || ''));
          return m ? m[1].toLowerCase() : '';
        };
        const BANNER_TEXT = 'Switch to Chrome to install';
        const hideBanner = () => {
          if (!document.body) return;
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
          let node;
          let hidden = 0;
          while ((node = walker.nextNode())) {
            const own = [...node.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
            if (!own.includes(BANNER_TEXT)) continue;
            const bar = node.closest('.xX710b') || node.closest('.Ojy58b') || node.parentElement;
            if (bar && bar.style.display !== 'none') {
              bar.style.display = 'none';
              hidden += 1;
            }
            if (hidden >= 3) break;
          }
        };
        const buttonLabel = (button) => String(button.textContent || '').trim();
        const onClick = (event) => {
          const button = event.currentTarget;
          const id = detectId();
          if (!id) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.stopImmediatePropagation) event.stopImmediatePropagation();
          if (button.__rattleBusy) return;
          if (/^Remove from Chrome$/i.test(buttonLabel(button))) {
            button.__rattleBusy = true;
            button.textContent = 'Removing…';
            Promise.resolve(installer.remove(id)).catch(() => {}).then(() => {
              button.textContent = 'Add to Chrome';
              button.__rattleBusy = false;
            });
            return;
          }
          button.__rattleBusy = true;
          const previous = button.textContent;
          button.textContent = 'Installing…';
          Promise.resolve(installer.install(id)).then((updated) => {
            if (updated && updated.actionError) {
              button.textContent = previous;
              button.title = String(updated.actionError);
            } else {
              button.textContent = 'Remove from Chrome';
              button.title = '';
            }
          }).catch(() => {
            button.textContent = previous;
          }).then(() => {
            button.__rattleBusy = false;
          });
        };
        const patchButtons = () => {
          const buttons = document.querySelectorAll('button, a[role=button]');
          for (const button of buttons) {
            const label = buttonLabel(button);
            if (label !== 'Add to Chrome' && label !== 'Install Chrome') continue;
            if (button.disabled) button.disabled = false;
            if (button.getAttribute('aria-disabled')) button.removeAttribute('aria-disabled');
            if (!button.__rattleStorePatched) {
              button.__rattleStorePatched = true;
              button.addEventListener('click', onClick, { capture: true });
            }
          }
        };
        const syncInstalled = () => {
          const id = detectId();
          if (!id) return;
          Promise.resolve(installer.installedIds()).then((state) => {
            const ids = (state && state.ids) || [];
            if (!ids.includes(id)) return;
            const buttons = document.querySelectorAll('button, a[role=button]');
            for (const button of buttons) {
              if (/^Add to Chrome$/i.test(buttonLabel(button))) button.textContent = 'Remove from Chrome';
            }
          }).catch(() => {});
        };
        const scan = () => {
          try {
            hideBanner();
            patchButtons();
          } catch { /* keep page working */ }
        };
        scan();
        try {
          const observer = new MutationObserver(() => scan());
          const startObserving = () => {
            try { observer.observe(document.body || document.documentElement, { childList: true, subtree: true }); } catch { /* retry next tick */ }
          };
          startObserving();
        } catch { /* fall back to timer */ }
        let scans = 0;
        const timer = setInterval(() => {
          scans += 1;
          scan();
          if (scans === 3) syncInstalled();
          if (scans > 60) clearInterval(timer);
        }, 500);
        syncInstalled();
      },
      args: [],
    });
  } catch { /* never break the page preload */ }
}

// ---------------------------------------------------------------------------
// Autofill suggestions (addresses + payment methods)
//
// On focusing a recognized address/card field, ask main what is available
// (respecting the autofillPayments/autofillAddresses settings toggles) and
// show a small suggestion popup. Only on an explicit user pick do we fetch
// the fill payload for that one profile/card. Card numbers are never
// included in availability responses, and CVC fields are never filled
// (Chrome leaves CVC for the user to type as well). Login forms also offer
// saved passwords for the page origin (availability carries labels only;
// main verifies the sender frame's origin again on fill) and a
// "Suggest strong password" generator on password fields.
(() => {
  if (!/^https?:$/.test(window.location.protocol)) return;
  const ADDRESS_TOKENS = new Set([
    'street-address', 'address-line1', 'address-line2', 'address-line3',
    'postal-code', 'address-level1', 'address-level2', 'country',
    'organization', 'given-name', 'family-name', 'name', 'email', 'tel',
  ]);
  const CARD_TOKENS = new Set([
    'cc-number', 'cc-name', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc',
  ]);
  function tokensOf(el) {
    const ac = (el.getAttribute && el.getAttribute('autocomplete')) || '';
    return ac.toLowerCase().split(/\s+/).filter(Boolean);
  }
  function classify(el) {
    if (!el || el.tagName !== 'INPUT') return null;
    const type = (el.type || 'text').toLowerCase();
    if (type === 'password') {
      if (el.disabled || el.readOnly) return null;
      const ptoks = tokensOf(el);
      const phay = `${el.name || ''} ${el.id || ''}`.toLowerCase();
      return (ptoks.some((t) => t === 'current-password' || t === 'new-password')
        || /(pass|pwd)/.test(phay)) ? 'password' : null;
    }
    if (el.disabled || el.readOnly || type === 'checkbox'
      || type === 'radio' || type === 'submit' || type === 'button' || type === 'hidden') return null;
    const toks = tokensOf(el);
    if (toks.some((t) => t === 'cc-csc' || t === 'cc-cvv')) return 'card';
    if (toks.some((t) => CARD_TOKENS.has(t))) return 'card';
    if (toks.some((t) => ADDRESS_TOKENS.has(t))) return 'address';
    const hay = `${el.name || ''} ${el.id || ''}`.toLowerCase();
    if (/(cc[-_]?number|card[-_]?number|credit[-_]?card)/.test(hay)) return 'card';
    if (/(address|street|postal|zipcode|zip[-_]?code)/.test(hay)) return 'address';
    return null;
  }
  function subKind(el) {
    const toks = tokensOf(el);
    const has = (t) => toks.includes(t);
    const hay = `${el.name || ''} ${el.id || ''}`.toLowerCase();
    if (has('cc-number') || /(cc[-_]?number|card[-_]?number)/.test(hay)) return 'cc-number';
    if (has('cc-name') || /(cc[-_]?name|card[-_]?name|name[-_]?on[-_]?card)/.test(hay)) return 'cc-name';
    if (has('cc-exp-month') || /exp([-_]?month|iry[-_]?month)/.test(hay)) return 'cc-exp-month';
    if (has('cc-exp-year') || /(exp([-_]?year)ry)/.test(hay) || /exp([-_]?year)/.test(hay)) return 'cc-exp-year';
    if (has('cc-exp') || /cc[-_]?exp|card[-_]?exp|expiration/.test(hay)) return 'cc-exp';
    if (has('given-name') || /first[-_]?name|given/.test(hay)) return 'given-name';
    if (has('family-name') || /last[-_]?name|family|surname/.test(hay)) return 'family-name';
    if (has('name') || /(^|[-_])name($|[-_])/.test(hay)) return 'name';
    if (has('email') || /e[-_]?mail/.test(hay)) return 'email';
    if (has('tel') || /phone|tel/.test(hay)) return 'tel';
    if (has('address-line1') || has('street-address') || /street|address[-_]?line1|address$/.test(hay)) return 'street';
    if (has('address-line2') || /address[-_]?line2|line2|apt|suite/.test(hay)) return 'street2';
    if (has('address-level2') || /(^|[-_])city($|[-_])/.test(hay)) return 'city';
    if (has('address-level1') || /state|province|region/.test(hay)) return 'state';
    if (has('postal-code') || /zip|postal/.test(hay)) return 'zip';
    if (has('country') || /country/.test(hay)) return 'country';
    if (has('organization') || /company|org/.test(hay)) return 'organization';
    return null;
  }
  function setValue(el, value) {
    if (el == null || value == null || value === '') return;
    try {
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, String(value));
    } catch { el.value = String(value); }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function isPasswordInput(el) {
    return Boolean(el && el.tagName === 'INPUT'
      && (el.type || '').toLowerCase() === 'password' && !el.disabled && !el.readOnly);
  }
  function isUsernameField(el) {
    if (!el || el.tagName !== 'INPUT' || el.disabled || el.readOnly) return false;
    const type = (el.type || 'text').toLowerCase();
    if (!['text', 'email', 'tel', 'search', ''].includes(type)) return false;
    const toks = tokensOf(el);
    if (toks.some((t) => t.startsWith('cc-') || t === 'street-address'
      || t === 'address-line1' || t === 'address-line2' || t === 'postal-code')) return false;
    if (toks.some((t) => t === 'username' || t === 'email' || t === 'tel')) return true;
    const hay = `${el.name || ''} ${el.id || ''}`.toLowerCase();
    return /(user[-_]?name|login|e[-_]?mail|account)/.test(hay);
  }
  function passwordFieldInScope(field) {
    const scope = (field && field.form) || document;
    const fields = [...scope.querySelectorAll('input[type="password"]')].filter(isPasswordInput);
    return fields[0] || null;
  }
  function applyPasswordFill(fill, pwField) {
    if (!fill || !pwField) return;
    const scope = pwField.form || document;
    const candidates = [...scope.querySelectorAll('input')].filter(isUsernameField);
    const userField = candidates.find((el) => !el.value) || candidates[0] || null;
    if (userField && fill.username) setValue(userField, fill.username);
    if (fill.password) setValue(pwField, fill.password);
  }
  function randInt(maxExclusive) {
    const limit = Math.floor(256 / maxExclusive) * maxExclusive;
    const buf = new Uint8Array(1);
    for (;;) {
      crypto.getRandomValues(buf);
      if (buf[0] < limit) return buf[0] % maxExclusive;
    }
  }
  function generateStrongPassword() {
    const sets = [
      'abcdefghjkmnpqrstuvwxyz',
      'ABCDEFGHJKLMNPQRSTUVWXYZ',
      '23456789',
      '!@#$%^&*-_=+?',
    ];
    const all = sets.join('');
    const pick = (chars) => chars[randInt(chars.length)];
    const out = sets.map(pick);
    while (out.length < 20) out.push(pick(all));
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = randInt(i + 1);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out.join('');
  }
  function applyFill(kind, fill) {
    if (!fill) return;
    const inputs = [...document.querySelectorAll('input, select, textarea')];
    for (const el of inputs) {
      if (classify(el) !== kind) continue;
      const sub = subKind(el);
      if (!sub) continue;
      if (kind === 'card') {
        // CVC is never filled — the user types it themselves.
        if (sub === 'cc-number') setValue(el, fill.number);
        else if (sub === 'cc-name') setValue(el, fill.nameOnCard);
        else if (sub === 'cc-exp') setValue(el, el.tagName === 'SELECT' ? fill.expYYYYMM : fill.expMMYY);
        else if (sub === 'cc-exp-month') setValue(el, String(fill.expMonth).padStart(2, '0'));
        else if (sub === 'cc-exp-year') setValue(el, String(fill.expYear));
      } else {
        if (sub === 'name' || sub === 'given-name' || sub === 'family-name') {
          const full = fill.name || '';
          let v = full;
          if (sub === 'given-name') v = full.split(/\s+/)[0] || '';
          if (sub === 'family-name') v = full.split(/\s+/).slice(1).join(' ') || '';
          setValue(el, v);
        } else if (sub === 'email') setValue(el, fill.email);
        else if (sub === 'tel') setValue(el, fill.phone);
        else if (sub === 'street') setValue(el, fill.street);
        else if (sub === 'street2') setValue(el, fill.street2);
        else if (sub === 'city') setValue(el, fill.city);
        else if (sub === 'state') setValue(el, fill.state);
        else if (sub === 'zip') setValue(el, fill.zip);
        else if (sub === 'country') setValue(el, fill.country);
      }
    }
  }
  let popup = null;
  let popupTimer = null;
  function dismiss() {
    if (popupTimer) { clearTimeout(popupTimer); popupTimer = null; }
    if (popup) { popup.remove(); popup = null; }
    document.removeEventListener('mousedown', onDocMouseDown, true);
  }
  function onDocMouseDown(event) {
    if (popup && !popup.contains(event.target)) dismiss();
  }
  function showPopup(field, kind, items) {
    dismiss();
    const pwField = kind === 'password' ? passwordFieldInScope(field) : null;
    const rect = field.getBoundingClientRect();
    popup = document.createElement('div');
    popup.setAttribute('role', 'listbox');
    popup.style.cssText = [
      'position:fixed', `left:${Math.max(4, rect.left)}px`,
      `top:${rect.bottom + 4}px`, 'z-index:2147483647', 'min-width:220px',
      'max-width:340px', 'background:#fff', 'color:#202124',
      'border:1px solid #dadce0', 'border-radius:8px',
      'box-shadow:0 4px 16px rgba(0,0,0,.25)', 'font:13px system-ui,sans-serif',
      'padding:4px 0', 'overflow:hidden',
    ].join(';');
    const note = document.createElement('div');
    note.textContent = kind === 'card' ? 'Payment methods' : kind === 'password' ? 'Saved passwords' : 'Addresses';
    note.style.cssText = 'padding:6px 12px 2px;color:#5f6368;font-size:11px;text-transform:uppercase;letter-spacing:.04em';
    popup.appendChild(note);
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'option');
      btn.style.cssText = [
        'display:block;width:100%;text-align:left;background:none;border:0;',
        'padding:7px 12px;cursor:pointer;font:13px system-ui,sans-serif;color:#202124',
      ].join('');
      btn.textContent = item.detail ? `${item.label} — ${item.detail}` : item.label;
      btn.addEventListener('mousedown', async (event) => {
        event.preventDefault();
        try {
          const res = kind === 'password'
            ? await ipcRenderer.invoke('internal:action', {
              action: 'passwords.fill',
              payload: { id: item.id },
            })
            : await ipcRenderer.invoke('internal:action', {
              action: 'autofill.fill',
              payload: { kind, id: item.id },
            });
          const fill = res && res.actionResult && res.actionResult.fill;
          if (fill) {
            if (kind === 'password') applyPasswordFill(fill, pwField);
            else applyFill(kind, fill);
          }
        } catch { /* ignore */ }
        dismiss();
      });
      btn.addEventListener('mouseenter', () => { btn.style.background = '#f1f3f4'; });
      btn.addEventListener('mouseleave', () => { btn.style.background = 'none'; });
      popup.appendChild(btn);
    }
    if (kind === 'password' && pwField && isPasswordInput(field)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'option');
      btn.style.cssText = [
        'display:block;width:100%;text-align:left;background:none;border:0;',
        'padding:7px 12px;cursor:pointer;font:13px system-ui,sans-serif;color:#202124',
      ].join('');
      btn.textContent = 'Suggest strong password';
      btn.addEventListener('mousedown', (event) => {
        event.preventDefault();
        setValue(pwField, generateStrongPassword());
        dismiss();
      });
      btn.addEventListener('mouseenter', () => { btn.style.background = '#f1f3f4'; });
      btn.addEventListener('mouseleave', () => { btn.style.background = 'none'; });
      popup.appendChild(btn);
    }
    document.documentElement.appendChild(popup);
    document.addEventListener('mousedown', onDocMouseDown, true);
    popupTimer = setTimeout(dismiss, 15000);
  }
  let lastAsk = 0;
  async function maybeOffer(field) {
    // Login forms: a password field (or its username field) offers saved
    // passwords for this origin; the password field itself also offers a
    // generated strong password even when nothing is saved yet.
    const pwField = isPasswordInput(field) ? field
      : (isUsernameField(field) ? passwordFieldInScope(field) : null);
    const kind = pwField ? 'password' : classify(field);
    if (!kind) return;
    const now = Date.now();
    if (now - lastAsk < 800) return;
    lastAsk = now;
    try {
      const res = await ipcRenderer.invoke('internal:action', {
        action: kind === 'password' ? 'passwords.autofill-availability' : 'autofill.availability',
        payload: { kind },
      });
      const data = res && res.actionResult;
      if (data && document.contains(field)
        && ((data.enabled && Array.isArray(data.items) && data.items.length)
          || (kind === 'password' && isPasswordInput(field)))) {
        showPopup(field, kind, Array.isArray(data.items) ? data.items : []);
      }
    } catch { /* ignore */ }
  }
  document.addEventListener('focusin', (event) => { maybeOffer(event.target); }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && popup) dismiss();
  }, true);
  window.addEventListener('scroll', dismiss, true);
  window.addEventListener('resize', dismiss, true);

  // ----- Save-password prompt (Chrome's "Save password?" bubble) -----
  // On login-form submit we ask main whether to offer a save (username
  // only — the typed password stays in this page until the user clicks
  // Save). The bubble lives in this document, so a full-page navigation
  // on submit drops it (SPA submits, the common case, are unaffected).
  let saveBox = null;
  let saveTimer = null;
  function dismissSaveBox() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (saveBox) { saveBox.remove(); saveBox = null; }
  }
  function showSaveBox(username, password) {
    dismissSaveBox();
    const box = document.createElement('div');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Save password?');
    box.style.cssText = [
      'position:fixed', 'top:12px', 'right:12px', 'z-index:2147483647',
      'width:300px', 'max-width:calc(100vw - 24px)', 'background:#fff', 'color:#202124',
      'border:1px solid #dadce0', 'border-radius:12px', 'box-shadow:0 8px 28px rgba(0,0,0,.28)',
      'font:13px system-ui,sans-serif', 'padding:14px 16px',
    ].join(';');
    const title = document.createElement('div');
    title.textContent = 'Save password?';
    title.style.cssText = 'font-size:15px;font-weight:600;margin-bottom:6px';
    box.appendChild(title);
    const detail = document.createElement('div');
    detail.textContent = `${username || 'This account'} · ${window.location.host}`;
    detail.style.cssText = 'color:#5f6368;font-size:12px;margin-bottom:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    detail.title = detail.textContent;
    box.appendChild(detail);
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
    const mkBtn = (label, primary, onPick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.cssText = [
        'border:1px solid ' + (primary ? '#1a73e8' : '#dadce0'),
        'border-radius:8px', 'padding:6px 14px', 'cursor:pointer',
        'font:13px system-ui,sans-serif',
        'background:' + (primary ? '#1a73e8' : '#fff'),
        'color:' + (primary ? '#fff' : '#1a73e8'),
      ].join(';');
      btn.addEventListener('mousedown', async (event) => {
        event.preventDefault();
        dismissSaveBox();
        try {
          if (primary) {
            await ipcRenderer.invoke('internal:action', {
              action: 'passwords.save-from-page',
              payload: { username, password },
            });
          } else {
            await ipcRenderer.invoke('internal:action', {
              action: 'passwords.decline',
              payload: {},
            });
          }
        } catch { /* ignore */ }
      });
      return btn;
    };
    row.appendChild(mkBtn('Never', false, null));
    row.appendChild(mkBtn('Save', true, null));
    box.appendChild(row);
    document.documentElement.appendChild(box);
    saveBox = box;
    saveTimer = setTimeout(dismissSaveBox, 30000);
  }
  async function offerSavePassword(username, password) {
    try {
      const res = await ipcRenderer.invoke('internal:action', {
        action: 'passwords.save-check',
        payload: { username },
      });
      const data = res && res.actionResult;
      if (data && data.offer) showSaveBox(username, password);
    } catch { /* ignore */ }
  }
  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!form || form.tagName !== 'FORM') return;
    const pwFields = [...form.querySelectorAll('input[type="password"]')].filter(isPasswordInput);
    const pw = pwFields.find((el) => el.value) || null;
    if (!pw) return;
    const userCandidates = [...form.querySelectorAll('input')].filter(isUsernameField);
    const userField = userCandidates.find((el) => el.value) || userCandidates[0] || null;
    void offerSavePassword(userField ? userField.value : '', pw.value);
  }, true);
})();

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
