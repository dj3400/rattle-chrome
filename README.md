# Rattle Chrome

A Chrome 159–inspired desktop browser for Windows: an Electron shell that recreates the
Google Chrome 159 desktop UI closely (measured from the Chrome installed on this machine)
and implements the everyday browsing features, paired with a small omnibox resolver written
in the Rust dialect accepted by [anthropics/rattle](https://github.com/anthropics/rattle).

| Path | What it is |
|---|---|
| [`chrome-clone/`](chrome-clone/) | The browser itself — Castlabs Electron for Content Security 45.5.0+wvcus (Electron 45 fork with Widevine support), plain JavaScript. |
| [`rattle-core/`](rattle-core/) | The omnibox resolver — canonical Rust source, generated Rattle-dialect sources, a CLI binary the app calls. |
| [`docs/`](docs/) | Reverse-engineering notes, architecture, screenshots. |
| [`tools/ethernet-fix/`](tools/ethernet-fix/) | Consolidated Ethernet drop fix and diagnostics for this PC (Intel I211 + Marvell AQC111C + Wi-Fi fallback), with the original repair scripts/logs archived in `reference/`. |

## Scope and honesty statement

Read this before anything else in this repository.

- **This is not a rewrite of Google Chrome.** It is a new browser shell that looks and
  behaves like Chrome 159 for core browsing, and it reuses Chromium for everything a browser
  engine does (Blink, V8, networking, media, the download manager). Nothing in Blink, V8 or
  Chromium's content layer was rewritten.
- **It is not literally identical to Chrome.** Key dimensions and colors were measured from
  the installed Chrome 159.0.8154.108 and reproduced; other details are close approximations
  or deliberately simplified. The full comparison is in
  [`docs/chrome-ui-reverse-engineering.md`](docs/chrome-ui-reverse-engineering.md).
- **The Rattle core was not compiled with the real Rattle compiler.** The source in
  [`rattle-core/src/core.rs`](rattle-core/src/core.rs) is written in the Rust dialect that
  Rattle accepts (`#![dialect(Rust)]`), and the generated mirror in
  [`rattle-core/rattle/src/`](rattle-core/rattle/src/) is what a Rattle crate would contain.
  Building Rattle needs x86-64 Linux with AVX2, `gcc`, Bazelisk and a multi-hour AnTT
  bootstrap; this Windows machine has no working WSL, Docker or Bazel. The `.rs` sources
  were therefore compiled with `rustc`/`cargo` as a stand-in, and the shipped
  `rattle-browser-core.exe` is an ordinary Rust executable. See
  [`rattle-core/README.md`](rattle-core/README.md) for exactly what is and is not verified.
- **The Electron shell is JavaScript, not Rattle.** Rattle's role here is the pure
  address-bar decision function (`rattle-core`); the window, tabs, menus, pages, IPC and
  everything else are Electron/JavaScript. A JS twin of the resolver
  ([`chrome-clone/src/shared/url.js`](chrome-clone/src/shared/url.js)) is the fallback and
  the parity oracle.
- **What this update adds** (each is implemented and covered by tests, with the caveats
  right below):
  - **Optimization, leak-hardening and storage pass (this build)** — bounded runtime/DNR
    memory, disposable profile-cache cleanup, release-package pruning, hot-path allocation
    cuts, and lifecycle cleanup for tabs, permissions, downloads, DNR workers/bridges and
    preload IPC. Measured before/after numbers and the honest limits of the "10x" goal are in
    [Optimization pass 5 — measured results and "10x" honesty](#optimization-pass-5--measured-results-and-10x-honesty)
    below.
  - **Chrome-compatible identity and Google sign-in** — network `User-Agent`,
    `sec-ch-ua*` Client Hints, `navigator.userAgentData` and `window.chrome` now present
    Chrome 159's identity instead of Electron's (injected in the tab preload before page
    scripts run). The identity is now consistent on every resource type and high-entropy
    Client Hints (full version list, OS platform version, device memory) are emitted after
    `Accept-CH` exactly as Chrome does; the User-Agent is reduced (`156.0.0.0`), the GREASE
    brand/order matches the bundled Chromium, and `navigator.languages` is `['en-US', 'en']`.
    These were the remaining fingerprint contradictions that could make sites such as Amazon
    treat Rattle Chrome as an embedded browser. Google sign-in no longer stops at "This browser or app may not be secure":
    Settings → Sign in opens the real Google account page, the signed-in account is detected
    through Google's ListAccounts endpoint and shown in the profile avatar and Settings, and
    Sign out clears Google cookies.
  - **Bookmark and extension sync** — sync is direct with the installed Google Chrome profile;
    there is no OneDrive, Dropbox or shared-folder sync and no Google proprietary sync backend.
    A live mirror (`AccountBookmarks` / `Bookmarks` and `Secure Preferences`; built-in
    component extensions are skipped) checks the local Chrome profile every 3 seconds: Chrome
    bookmark adds/edits/folder moves/deletions and extension installs, toggles, updates and
    removals are applied here automatically, while bookmark changes made in Rattle Chrome are
    written back to Chrome with a valid Chromium bookmark checksum as soon as no Chrome window
    is open (pending briefly if Chrome is open). Sync runs automatically at startup and is
    controlled in Settings → You and Google with a toggle and **Sync now** button.
  - **Chrome autoplay rules** — muted media may autoplay, and engaged sites (visited
    repeatedly in history, e.g. YouTube) may autoplay on same-tab navigation and when opened
    as a new window URL (e.g. right-click "Open link in new window" or `window:new-url`).
    When an engaged site is opened in a **new tab from a link, bookmark, middle-click or
    `window.open`** (foreground or background), audible media never starts automatically on
    arrival or merely because the tab is activated: the play request is held without a paused
    play-button overlay and no audio plays in a background tab, then starts on the first
    **trusted** user gesture in the page (extension content-script injection and synthetic page
    events never count as interaction). Unfamiliar origins and Incognito windows (no media
    engagement history) stay on Chrome's NotAllowedError behavior until a real user gesture.
  - **Real favicons** — tab favicons are cached as `data:` URLs in the profile for History,
    Bookmarks and New Tab shortcuts; restored session tabs reuse cached icons immediately and
    missing/dead-site icons fall back to a crisp deterministic coloured initial tile (never the
    grey outline globe) on tabs, bookmarks and tab search.
  - **In-browser permission chip** — camera/microphone, notifications, location, etc. show a
    Chrome-style chip inside the browser chrome instead of a native dialog.
  - **Tab compression** — tabs shrink smoothly from 240 px down to 46 px before the strip
    scrolls, matching Chrome's behaviour.
  - **Per-site zoom** — zoom is remembered per origin in the profile and restored on
    navigation; Incognito keeps it in memory.
  - **Translate** — a translate button/bubble on web pages translates visible text and can
    restore the original, using Google's public Translate web endpoint.
  - **Password Manager** (`chrome://password-manager/`) — add/edit/delete/search credentials;
    the vault is encrypted with the OS credential store (Windows DPAPI via Electron
    `safeStorage`) and never stored in `profile.json`.
  - **Chrome Web Store installs** — `chrome://extensions/` accepts a store link or 32-character
    ID, downloads the CRX, unpacks it into the profile and loads it with Electron's extension
    runtime; installed store extensions are restored on startup. Signature verification and
    full Chrome extension API compatibility are not provided (see
    [`docs/extensions-store.md`](docs/extensions-store.md)).
  - **Ad blocking extensions (declarativeNetRequest)** — Electron exposes the
    `chrome.declarativeNetRequest` API but does not enforce any of its rules, so AdGuard,
    Ad Block Ghost and similar MV3 blockers previously had no network effect. Rattle Chrome
    now has a main-process DNR compiler and matcher (`src/main/dnr-filter.js`,
    `src/main/dnr-engine.js`) fed by each enabled extension's static rulesets plus runtime
    dynamic/session rules queried through a service-worker preload bridge. It enforces
    `block`, `allow`, `allowAllRequests`, `redirect` (URL, extension path, regex substitution,
    query transform) and `upgradeScheme` with Chrome's cross-extension priority/action
    precedence, and supports request/initiator domain lists and exclusions, resource types,
    methods, first/third-party and case-sensitivity conditions. Rulesets compile incrementally
    off the startup hot path; `modifyHeaders`, response-header and tab-id-scoped rules are
    skipped, and `RATTLE_DISABLE_DNR=1` disables the engine (`RATTLE_DNR_DEBUG=1` logs rule
    loading and query statistics).
  - **AI Mode** (`chrome://ai-mode/`) — a bring-your-own-key chat page for Google Gemini or
    any OpenAI-compatible endpoint. The API key is encrypted at rest when OS encryption is
    available. This is not Google's AI Mode service and has no live web search.
  - **Safe Browsing and download protection** — a local URL blocklist refreshed from the
    public OpenPhish feed shows a Chrome-style warning before loading; executable downloads
    are quarantined and require an explicit Keep/Discard decision.
  - **Update service** — `chrome://version/` can check a JSON update feed (set
    `settings.updateFeed` or `RATTLE_UPDATE_FEED`), compare versions and download a
    SHA-256-verified installer. No update server is hosted by this project.
  - **Google Lens** — the page context menu on an image offers "Search image with Google
    Lens", which opens `lens.google.com/uploadbyurl` with the image URL.
  - **Performance and memory pass** — restored sessions create only the active tab's
    renderer up front (other restored tabs mount lazily when first activated); a Chrome-style
    Memory Saver discards idle background tabs after 2 minutes, or sooner when total private
    memory exceeds an adaptive soft budget (8% of installed RAM, floored at 640 MB and capped at
    1.5 GB; e.g. 1.5 GB on a 32 GB machine; skipping the active, audible, error and safety-warning
    tabs and tabs touched in the last 30 s), and keeps up to 40 back/forward history entries per
    sleeping tab; state updates are
    coalesced (16 ms), bookmark/favicon collections are only re-sent when they change, the tab
    strip reconciles DOM nodes in place instead of rebuilding on title/favicon/audio changes,
    and toolbar avatar/extension/media popup rendering is signature-guarded to avoid flicker
    and forced layout work; session/profile writes are skipped when nothing changed and
    debounced navigation/session writes no longer force a synchronous whole-profile flush;
    `profile.json` is written compact; Chrome profile watching polls only the default profile
    every 3 s and skips unchanged profiles; favicon import reads metadata first and only decodes
    the icons actually used; Chrome favicons are size-capped while streaming; popup snapshots use
    JPEG; caches and permission decisions are bounded. The page-load and runtime hot paths were
    also tightened: internal `rattle://` pages/assets are served from an in-memory cache with
    direct asynchronous reads instead of `existsSync` + file fetches per resource; the per-request
    Chrome identity header hook mutates headers in place with precomputed values instead of
    cloning every request's headers and building a `Map`; history and bookmark lookups use
    incrementally maintained indexes and a cached sorted history for omnibox search;
    media-engagement base-domain counts are maintained incrementally by the Store so the
    renderer's blocking preload IPC is an O(1) lookup instead of re-parsing every history URL;
    the Chrome identity script runs once from the preload instead
    of being re-injected on every tab's `dom-ready`; internal-page broadcasts are coalesced and
    signature-filtered per page so a download progress tick no longer re-renders History, New Tab
    or Settings; extension toolbar metadata/icons are cached until an extension changes;
    already-cached site icons are no longer re-downloaded on every page load; startup defers
    background favicon/threat/sync work and trims the cached-Widevine wait; the Rattle core
    verifies new omnibox inputs asynchronously instead of blocking navigation with a synchronous
    helper process; and per-keystroke omnibox suggestions render local rows immediately while
    Google Suggest is merged in afterwards.
    A second speed pass tightened startup and first-page latency further: on Windows the app
    checks the Internet Settings registry for a direct connection and skips Chromium's
    WPAD/system-proxy lookup (which previously blocked the first HTTP request for ~0.9 s even
    when no proxy was configured), while explicit proxy/PAC setups keep system proxy handling
    and start `resolveProxy` during startup; Chromium's spare renderer is enabled again so the
    shell and first tab avoid a ~150 ms renderer-launch stall; the active tab is created and
    navigated in parallel with shell HTML/CSS/JS loading, with focus/toast commands queued and
    flushed once the shell is ready, and the first `shell:state` is sent immediately instead of
    waiting for the coalescing timer; DNS/TCP/TLS preconnect runs for restored/CLI targets,
    typed URLs and searches, new windows/tabs and navigations; extension
    restoration starts just after the first navigation begins instead of competing with it,
    and shim files are content-fingerprinted so unchanged extensions skip rewriting them on
    every launch; the shell renderer enables V8 code caching; duplicate shell state snapshots
    are not resent; the bookmarks-bar filtered/sorted list is cached until collections change;
    startup shifts initial Sync to 2.6 s, favicon prewarm to 3.4 s, threat refresh to 3.9 s and
    Windows taskbar jump-list registration to 1.2 s; and the Chrome-window check for bookmark
    sync uses a fast `tasklist` pre-check plus a short cache around the PowerShell window test.
    In local measurements on this machine with the real 8-tab saved session and 9 extensions
    loaded, the packaged build restored the session with only the active tab renderer live at
    ~971 MB working set / 436 MB private, compared with ~1.52 GB working set / 548 MB private for
    the old eager 8-tab build; Memory Saver keeps background tab memory bounded afterwards.
    On a local test page the packaged build reached ready median ~447 ms with a fresh profile
    and ~480 ms with the real 9-extension profile (CDP target ready), compared with ~1380 ms
    for the packaged build before the second pass (same page/machine) — about 3.1x faster
    first-page startup. Numbers depend on installed extensions, disk cache and network, and
    the live profile/extensions affect startup time.
    A third speed/polish pass (this build) removes the cached-Widevine wait from startup
    (only a first-time CDM install is awaited, capped at 15 s), lazy-loads feature modules on
    first use, caches the direct-connection registry check for 30 minutes, measures only the
    bookmark-bar chips that fit instead of every bookmark, waits for the New Tab page's first
    painted frame before showing the Restore prompt overlay, and flushes cookies/storage on quit.
    In the same local benchmark the real-profile copy launch dropped from 607 ms (previous
    build) to 470 ms median (~1.29x faster); fresh-profile median is 419 ms. Numbers depend on
    machine, disk cache, network and extensions.
    A fourth speed pass (this build) targets runtime smoothness and new-window speed:
    every tab (including the active one) now uses Chromium's normal background throttling
    (hidden tabs drop from ~120 timer ticks/s to ~1.5 ticks/s and rAF stops, cutting CPU
    dramatically while streams stay alive).
    Pass 23 changes how an **unfocused/covered** window behaves so Discord/OBS window shares
    of the tab being watched stay live instead of going black: `CalculateNativeWinOcclusion`
    is disabled and only the **active tab** is kept unthrottled/presenting while background
    tabs stay hidden and throttled (probe: background rAF 0 fps, `visibilityState: hidden`).
    While Rattle is unfocused, a document-start `requestAnimationFrame` cap holds the active
    tab near 60 fps (instead of the display's 360 fps uncapped spin), and if the GPU process
    still exceeds one full CPU core for two 1.5 s samples the cap drops to 150 ms (~6.7 fps)
    until focus returns. Video playback is independent of rAF and keeps full frame rate. The
    small browser shell WebContents also stays `backgroundThrottling: false`, so window
    screen shares (Windows Graphics Capture in Discord/OBS) receive live fresh frames while
    the window is covered/unfocused.
    `process-per-site`
    shares one renderer per site (including the browser shell), so new windows reuse the warm
    shell renderer — new-window ready dropped from ~280–330 ms to ~170–185 ms and new-window URL
    pages from ~280–570 ms to ~40–50 ms in local probes — while keeping sites isolated and
    reducing RAM. Persistent-cookie flushes are coalesced (at most once per 15 s, persistent
    cookies only, plus an unconditional flush on graceful quit) instead of calling
    `flushStorageData()`+`flushStore()` every 350 ms during cookie rotation; extension service
    workers load after the shell's first `shell:ready` frame (with a 1.6 s fallback) rather than
    competing with first paint; the native window is shown immediately on an opaque theme
    background; quit flushes only the persistent browsing partition; bookmark-bar measurement is
    batched; new-window and second-instance URL opens keep Chrome media-engagement autoplay
    instead of forcing the paused/play-overlay state.
    Follow-up polish: engaged media opened in a background tab is deferred (pending play
    promise + autoplay/intent capture), so no audio plays in background tabs and YouTube no
    longer shows its paused play-button overlay; **pass 16 supersedes tab-activation autostart:
    link-opened new tabs (background or foreground) wait for the first in-page gesture instead
    of starting when the tab is activated.** Non-engaged/Incognito tabs still require a gesture.
    Popup windows resolve their owning controller via `controllerByWindow` so Incognito popups
    also stay unengaged.
  - **Protected content / Widevine DRM (Netflix fix)** — Rattle Chrome runs on Castlabs'
    Electron for Content Security (ECS) 45.5.0+wvcus fork and calls `components.whenReady()`
    at startup so Chromium's component updater installs/updates Google's Widevine CDM. This
    fixes the protected-content error (Netflix `M7701-1003`): in a packaged real-profile run
    on `netflix.com`, `navigator.requestMediaKeySystemAccess('com.widevine.alpha', …)`
    reported `AVAILABLE` and `createMediaKeys()` succeeded. The first launch needs network
    access to download the CDM (stored under `<userData>/WidevineCdm`); startup waits up to
    15 seconds and continues if installation fails, and `RATTLE_DISABLE_WIDEVINE=1` skips
    it. The ECS runtime zip is vendored at
    `chrome-clone/vendor/ecs/electron-v45.5.0+wvcus-win32-x64.zip`
    (SHA-256 `395da63f026e8327dee5dde28f493290ffd8ef6fa7b428dc46fbcd5ab9913dc5`),
    `scripts/use-ecs-runtime.mjs` installs it into `node_modules/electron/dist` for
    dev/tests (also as `postinstall`), and `npm.cmd run package` packages with it.
  - **Netflix playback / production VMP (honest limit):** the prebuilt ECS runtime is
    VMP-signed only for **development** (Castlabs README: suitable for Widevine UAT or
    servers that accept development clients). Netflix's production licence server rejects a
    development-signed host: sign-in and the title page work, but starting playback returns a
    device/session error (`M7111-1957-…`) and Netflix's own player error handler redirects to
    `/SignOut?lnkctr=mL` → `/logout`, so the account appears to be signed out immediately
    after sign-in. That redirect is Netflix server/JS behaviour, not lost cookies. Production
    Netflix playback requires a **production VMP (EVS) signature** on the packaged folder:
    sign up for Castlabs' free EVS service (one-time e-mail confirmation), install
    `castlabs-evs` with Python, then run `npm.cmd run package` followed by `npm.cmd run sign`
    (`scripts/evs-sign.mjs` runs `python -m castlabs_evs.vmp sign-pkg` on
    `dist/Rattle Chrome-win32-x64`). The EVS signature is written into the packaged runtime,
    so re-sign after every repackage. This project cannot create an EVS account for you
    because signup requires your e-mail confirmation code.
- **Still not implemented:** Google's proprietary cross-device sync service (bookmarks and
  extensions sync directly with the installed Google Chrome profile instead; there is no
  OneDrive/shared-folder sync; sign-in itself opens the real Google account page and detects
  the account, but there is no Google OAuth sync server), Google Cast device discovery,
  importing other Chrome profile data (history/passwords) or migrating a full Chrome profile,
  and Chrome's real `chrome://` WebUI pages. The internal pages here are original pages that
  imitate Chrome's layout; they are not Chrome's own pages.
- Rattle Chrome is not affiliated with or endorsed by Google. Chrome is a trademark of
  Google LLC.

### Optimization pass 5 — measured results and "10x" honesty

Measured on this machine (Windows 11 build 26300, Castlabs Electron 45.5.0+wvcus /
Chromium 156.0.8078.109, same profile/fixture and 9-extension set where applicable). Before
values are the pass-4 build; after values are this build.

| Area | Before | After | Change |
|---|---|---|---|
| Release download/install folder | 550.1 MB, 75 files | **310.8 MB, 20 files** | **-43.5%** (1.77x smaller) |
| `resources/app.asar` (app code/assets) | 192.1 MB | **1.04 MB** | **-99.5%** (185x smaller) |
| Bundled locale packs | 48.8 MB (55 files) | **0.6 MB (1 file: `en-US.pak`)** | **-98.8%** (81x smaller) |
| Real user profile on disk | 1,539.6 MB | **704.8 MB** after startup cleanup | **-54.2%** (freed 834.8 MB) |
| Real profile `Partitions/rattle-chrome` | 1,197.7 MB | **367.4 MB** | **-69.3%** |
| Disposable Chromium caches (real profile) | Cache 564.6 MB + Code Cache 301.5 MB | **Cache 29.8 MB + Code Cache 0 MB + GPUCache 9.1 MB** | old cache/code-cache cleared; caps enforced |
| DNR engine retained heap (AdGuard + Ghost, 4 rulesets) | 86.2 MB | **51.4 MB** | **-40.4%** (saved 34.7 MB) |
| Fresh-fixture shell ready (median probe) | 475 ms | **297 ms** | **-37.5%** |
| Fresh-fixture idle memory (6 procs, ~90 s) | 573.5 MB private / 851 MB WS | **542.4 MB private / 812 MB WS** | **-5.4% private / -4.6% WS** |
| Real-profile idle after relaunch (6 procs) | — | **567.5 MB private / 842.2 MB WS** | measured after extension workers idle-exit |

What changed in this pass:

- **DNR memory:** compact Aho–Corasick automaton with pre-merged output lists and a root
  transition table; trimmed compiled-rule shape (no unused regex strings/substitutions);
  allocation-free matching/rule-choice helpers; and a flat open-addressed host/initiator
  domain index (`Uint32Array`/`Int32Array`) replacing V8 `Map`s, with bounded suffix
  caches and a read-only Map-like facade for compatibility. Rule checks remain sub-millisecond
  in normal browsing (20k-query × 4-ruleset microbenchmark ~3.4 s, ~0.17 ms/query across all
  four sets).
- **Storage:** Chromium disk cache cap 512 → **128 MB** and media cache 128 → **32 MB**;
  before sessions open, startup clears only disposable `Cache` (>128 MB), `Code Cache`
  (>192 MB) and `GPUCache` (>32 MB) directories under `Partitions/rattle-chrome` (never
  cookies, local storage, IndexedDB, service-worker data, extensions, history or profile
  JSON); `RATTLE_DISABLE_CACHE_CLEANUP=1` opts out.
- **Release package:** excluded the accidental 191 MB `.tmp-ext-test` directory from asar
  packaging, added `scripts/prune-dist.cjs` after packaging to keep only `en-US.pak`
  (English UI), and removed the working `.tmp-ext-test` directory.
- **Leak/stability fixes:** DNR `allowAll` entries and per-`webContents` state are removed on
  `destroyed`; extension service-worker IPC listeners are detached on reload/removal and
  worker waiters resolve on detach; failed/timed-out DNR bridges destroy their hidden window
  and clear references; ruleset state is pruned and persisted on unregister; per-tab
  permission prompts are cancelled when a tab closes silently; the "save as" download URL
  marker expires after 15 s; stale find-view `did-finish-load` callbacks are ignored; page
  `user-input` IPC is sent once per document; extension `DOMContentLoaded`+`load` completion
  is deduplicated; media engagement uses incremental Store counts; internal-page broadcasts
  reuse versioned history/bookmark/favicon/download slices and a downloads version instead of
  re-cloning/re-serializing on every tick.
- **Identity consistency:** `User-Agent` uses Chrome's reduced `major.0.0.0` form; the
  `sec-ch-ua` brand list/GREASE order matches the bundled Chromium runtime and is applied to
  every request type; `Accept-CH` high-entropy hints (full version list, platform version,
  device memory) are remembered per origin and emitted on subsequent requests;
  `navigator.languages` mirrors `Accept-Language`; Windows platform version is derived from
  the OS build (19.0.0 on 24H2/25H2, 15.0.0 on earlier Windows 11, 10.0.0 on Windows 10) and
  shared with the preload via an additional renderer argument.

### Honest limits of the "10x" optimization goal

- **10x lower total RAM is not reached.** Rattle Chrome runs on the same Chromium/Electron
  engine; the fixed browser-process/GPU/network/renderer floor dominates. This pass reduces
  measured DNR heap by 40% and fresh-fixture idle private memory by ~5% (bundled runtime
  floor, V8, GPU and Chromium services account for the rest). Removing or replacing Chromium
  would be required for a literal 10x RAM reduction and is out of scope.
- **10x smaller total download is not reached** because the signed Electron runtime
  executable alone is 239.5 MB plus ~69 MB of required Chromium/GPU/media/data files. The
  *app payload* (`app.asar`) is 185x smaller and locale data is 81x smaller; total
  download/install size is 1.77x smaller (550.1 → 310.8 MB).
- **10x lower storage is not reached.** Real profile storage is 2.18x smaller after removing
  disposable caches; the remainder is user data the browser must not delete (extensions
  277.7 MB, service-worker/cache storage 233.4 MB, IndexedDB/site data, DNR rule state,
  profile JSON). Further reduction would require deleting user/site data.
- **10x faster wall-clock page loads is not claimed.** Shell-ready improved 475 → 297 ms on
  the probe, but page rendering/network remain bounded by Chromium, disk cache and the live
  network. The pass prioritizes eliminating leaks, avoiding repeated synchronous work and
  keeping the runtime footprint bounded without destabilizing sign-in/DRM behavior.
- **Not a formal leak-proof certification.** The fixes above close the audited lifecycle
  leaks, and 54 smoke checks plus 111 unit tests pass, but long-duration soak testing across
  every site/extension combination was not automated.

### Site compatibility notes (Amazon sign-in)

- Amazon's sign-in page is server-rendered and account/risk-gated. Fresh-profile probes
  against installed Chrome 159 show Rattle now sends the same shape of identity on documents
  and subresources: reduced Chrome UA, consistent `sec-ch-ua` brand list/order on all request
  types, high-entropy hints after `Accept-CH` (`full-version-list`, `platform-version`,
  `device-memory`), matching `navigator.userAgentData`, `navigator.languages` and
  `window.chrome`. This removes the embedded-browser fingerprint mismatches that let Amazon
  serve Rattle a different sign-in flow.
- **"Sign in with code" is controlled by Amazon's server.** If Amazon's page offers the
  one-time-code/passwordless option for an account, it is part of Amazon's own HTML/scripts
  (the scripts contain the `#unified-otp-form` flow); Rattle cannot safely synthesize that
  option when Amazon does not serve it. Probes with a test account that does not qualify for
  code sign-in show the same password page DOM in Chrome and Rattle. Sign-in through the page
  remains functional with the corrected identity; users whose account is passwordless should
  receive Amazon's normal code flow after entering their email.
- **Automatic passkey prompt fixed (pass 6):** Amazon's passkey-first autofill script is
  disabled from opening conditional WebAuthn automatically on Amazon hosts; see
  "Optimization pass 6" below.

### Optimization pass 6 — context menus, Amazon passkey autofill, folder ops and memory

Measured on the same machine and real Chrome profile (`Default`, 9 user extensions,
241 bookmarks) unless noted. Before values are the pass-5 code; after values are this build.

| Area | Before | After | Change |
|---|---|---|---|
| Replace existing extension folder — AdGuard 161.2 MB / 272 files | 689.8 ms | **35.9 ms** | **19.2x faster** |
| Replace existing extension folder — Ad Ghost 31 MB / 206 files | 324.7 ms | **15.7 ms** | **20.7x faster** |
| Cold first copy (dest absent), AdGuard / Ghost | 515.9 / 271.2 ms | **435.7 / 243.3 ms** | 1.18x / 1.11x faster |
| Read Chrome extension metadata (`readChromeExtensions`, 1000 calls) | 1.7071 ms/call | **0.0191 ms/call** | **89.4x faster** |
| Read Chrome extension metadata (single profile, 1000 calls) | 1.7525 ms/call | **0.0189 ms/call** | **92.7x faster** |
| Read Chrome bookmark file (`readBookmarksFile`, 1000 calls) | 0.0834 ms/call | **0.0131 ms/call** | 6.4x faster |
| Combined Chrome bookmark + extension metadata lookup | 1.8359 ms/call | **0.0320 ms/call** | **57.4x faster** |
| Omnibox history search — 5000 entries × 1000 queries | 1686.3 ms | **502.6 ms** | 3.36x faster |
| Omnibox bookmark search — 500 entries × 1000 queries | 50.1 ms | **27.0 ms** | 1.86x faster |
| Fresh-fixture idle memory at ~91 s (same fixture, 9 extensions) | 607.1 MB private / 1030.1 MB WS, 7 procs | **544.0 MB private / 892.1 MB WS, 6 procs** | **-10.4% private / -13.4% WS** (-63.1 MB private) |
| Fresh-fixture memory at ~31 s | 956.2 MB private | **835.1 MB private** | -12.7% |

What changed in this pass:

- **YouTube / page right-click menu:** `showPageContextMenu` now closes any existing native
  popup, ignores duplicate `context-menu` events from the same click (same tab + pixel within
  160 ms), and builds Chrome-style media entries only when the element supports them: media
  `Open/Save/Copy address`, `Show all controls` / `Hide all controls`, `Loop` / `Unloop`,
  `Picture in picture`, `Mute` / `Unmute` (executed on the video under the cursor), plus the
  existing link, editable, selection and page items. Image search is labelled `Search image
  with Google` like Chrome. The compact menu no longer grows into a second scrolling
  "more options" panel on a YouTube video, and duplicate popups are suppressed.
- **Amazon passkey auto-prompt fixed (scoped to Amazon hosts):** Amazon's
  `auth-signin-passkey-autofill` controller arms conditional WebAuthn on page load when
  `PublicKeyCredential.isConditionalMediationAvailable()` is true, which opened the OS
  "Sign in with passkey" prompt and hid Amazon's normal password/code choices. On
  `amazon.*` hosts only, the preload now makes `isConditionalMediationAvailable()` resolve
  `false`, reports `conditionalGet: false` in `getClientCapabilities()`, and rejects
  `navigator.credentials.get({ mediation: 'conditional' })` with `NotAllowedError`. Explicit
  passkey buttons still work (`isUserVerifyingPlatformAuthenticatorAvailable()` stays `true`);
  the page can use its normal email/password and server-rendered code options without an
  automatic passkey prompt. Verified with the Amazon feature probe: `condMed: false`,
  `uvpaa: true`, Chrome identity/Client Hints intact.
- **Folder operations:** `extension-files.js` replaces `fs.cpSync` + per-entry `lstatSync`
  filter with a single `Dirent` walk and an in-place incremental sync for existing extension
  folders: unchanged files are skipped by size + mtime, changed files are copied atomically via
  temp sibling + rename, obsolete files/directories are removed, and source limits
  (25,000 files / 512 MB, symlinks skipped) are validated before touching the destination. If
  the in-place pass fails it falls back to a complete temp-folder replacement.
- **File/metadata search and omnibox search:** `chrome-import.js` parses Chrome JSON files
  through a stat-keyed LRU cache (stat includes mtime/ctime/size/inode, so Chrome writes
  self-invalidate) and caches per-profile extension metadata with a single stat on `Secure
  Preferences` in the normal case; `chrome-sync.js` uses the same cache. `Store` precomputes
  lowercase history/bookmark fields per version, avoids re-sorting every match (bounded top-K
  for bookmarks; time-ordered score buckets with early exit for history), and memoizes recent
  queries (64 entries, cleared on mutation/version bump). Title edits invalidate the history
  search cache without bumping the history version.
- **Memory:** added `SpareRendererForSitePerProcess` to `disable-features`, removing the idle
  spare renderer (7 → 6 processes at idle; ~60 MB private saved in the fixture). Added a lazy
  main-process V8 GC trigger (`v8.setFlagsFromString('--expose_gc')` + `vm` gc) scheduled
  after DNR ruleset compilation, extension restore, and Chrome sync; it trims transient startup
  heap (browser private at 16 s: 325.7 → 307.3 MB in the A/B run; no difference at steady
  state). `RATTLE_DISABLE_MAIN_GC=1` opts out. **Both memory changes were reverted in pass 7
  below because they measurably hurt responsiveness.**

### Honest limits of the pass-6 benchmark targets

- **7x faster folder operations: met for incremental sync/replace** (19–21x on existing
  extension folders). A **cold first copy** (no destination) is only 1.1–1.2x faster because
  the bytes still have to be written; it is not 7x.
- **185x faster file search: not met literally.** The fastest measured file-metadata lookup
  improved **~93x** (`readChromeExtensionsForProfile` 1.75 ms → 0.019 ms) and combined
  bookmark + extension metadata lookup improved **~57x**; omnibox history search improved
  3.4x cold on a 5,000-entry synthetic history (plus query-cache hits). The 185x figure from
  pass 5 is the `app.asar` **size** reduction (192.1 MB → 1.04 MB), not search speed. A literal
  185x search would need a precomputed inverted index whose build time/memory cost outweighs
  the benefit on real profiles (355 history entries) and conflicts with the RAM goal.
- **8x less RAM: not reached.** Pass 6 reduces same-fixture idle private memory by 10.4%
  (63 MB) and working set by 13.4%, plus trims transient startup heap, but Chromium/Electron's
  browser, GPU, network and renderer floor still dominates (544 MB private / 892 MB WS idle
  in the 9-extension fixture). A literal 8x reduction would require replacing Chromium/Electron.
- Extension service workers still cause a temporary startup memory peak (~1.0–1.1 GB for
  ~40–60 s with 8 enabled extensions) before Chromium's idle timeout stops them; the DNR ad
  blocker engine stays in the main process, but Electron exposes no API to terminate extension
  service workers early. This is a remaining opportunity, not a solved limit.
- **"Sign in with code" on Amazon remains server-gated.** Rattle now suppresses the automatic
  passkey prompt so Amazon's normal flow is reachable, but if Amazon does not render its
  one-time-code button for an account, Rattle does not fabricate or inject one. The test
  account's password-page DOM still matches Chrome (empty server-side
  `LoginWithOTPButton` placeholders), and manual passkey/shopping-app/password sign-in remain
  available.

### Optimization pass 7 — speed recovery, Chrome sync throttling and Amazon sign-in findings

Pass 6 traded responsiveness for idle memory and left an older Chrome-sync stall in place.
Pass 7 reverses the bad trade and removes the repeated main-thread stalls. Measurements were
taken while the host was heavily loaded (`llama-server` ~22 GB / ~11 cores, Chrome ~2.2 GB,
90–96% CPU), so absolute latency numbers are noisy; the findings below rely on interleaved
A/B runs, V8 GC traces and Chromium mechanism.

| Issue found | Evidence | Fix in pass 7 |
|---|---|---|
| Disabled spare renderer made cross-site tabs/windows cold-start a renderer | Combined A/B new cross-site tab target median: pass 6 **185 ms** vs pass 5 **20.5 ms** / pass 6-nospare **19 ms**; one pass-6 run showed 352/662 ms target/ready vs pass-5 14/220 ms. Direction matches Chromium's spare-renderer behavior. | **Restored Chromium's spare renderer** by removing `SpareRendererForSitePerProcess` from `disable-features`. Accepts ~60–80 MB more idle memory for instant new tabs/windows. |
| Forced main-process full GC caused synchronous pauses | V8 trace: startup Mark-Compact pauses **72 ms**, **61/112 ms**; forced idle `gc()` pauses **47.8–76.9 ms** per call, plus 1–3 ms to build the `gc` hook each time. Natural V8 scavenges were 0.4–27 ms and incremental mark 4–20 ms. | **Removed `requestMainGc` / `scheduleIdleMainGc` and all call sites.** V8's incremental GC runs naturally; main heap at 5 s returns toward pass-5 levels (~+60–100 MB vs pass 6's 37–90 MB). |
| Chrome profile watcher triggered a full sync every few seconds | Chrome rewrites `Preferences`/`Favicons` while browsing. Synthetic profile rewrite test: pass 5 and pass 6 both had repeated **300–600 ms main-thread stalls**; forced GC was not the cause. | Watch only `AccountBookmarks`, `Bookmarks`, `Secure Preferences`; throttle background syncs to **at least 8 s apart**; do a slow full reconciliation every **5 min**; keep manual Sync now immediate. |
| Favicon SQLite was re-read/copied on every sync if the DB changed | `Favicons` changes constantly while Chrome is open; copying/querying the DB blocks the main process for hundreds of ms. | Favicon sync memo key is now `dbFile + bookmarkHash` (not DB mtime/size): re-read only when bookmarks change, on the 5-min reconciliation or manual sync; failed/empty reads retry at most every 5 min. |
| Extension metadata cache could cache a false empty result | If `Secure Preferences` existed but was mid-write/unreadable and `Preferences` was absent, an empty cache entry could stick until the secure file changed again. | Do not cache when both prefs files were absent/unreadable; re-check on the next call. |

#### Amazon "Sign in with code" — what was verified live

- The pass-6 Amazon-host passkey suppression is working: `userVerifyingPlatformAuthenticator`
  is `true`, `isConditionalMediationAvailable()` is `false`, `getClientCapabilities()` reports
  `conditionalGet: false`, and conditional `navigator.credentials.get` rejects with
  `NotAllowedError` immediately. Explicit passkeys, password and shopping-app flows remain.
- For the same email on Amazon's claim/password flow, Rattle and real Chrome receive the same
  DOM (147.7 KB vs 147.6 KB): `Sign in | email Change | Password | Forgot password? | Sign in |
  or | Sign in with Amazon shopping app`. Amazon's one-time-code button slot is the empty
  server-rendered comment `<!-- LoginWithOTPButton Kata Version -->` (plus WhatsApp/SMS
  variants) in **both** browsers for a non-eligible account; Amazon's bundle only reads the
  server-provided `login-with-otp-state` (`isLoginWithOTPEnabled`), which is absent in both.
  Rattle does not suppress or hide it, and no fake button/state was injected.
- **The shopping-app security-code flow works in Rattle** (verified live): on the password
  step click **Sign in with Amazon shopping app** → Amazon's `/ap/cvf/transactionapproval`
  page: “Open your Amazon shopping app / Enter the security code we sent you on your Amazon
  shopping app” with **Enter security code**, **Verify**, **Resend code**.
- Why the user may see more options in Chrome: the user's real Chrome profile is signed in
  with Amazon session/recognized-device cookies and has a Passkey setup nudge in its history;
  a fresh Rattle profile has no Chrome cookies. Rattle deliberately does not import Chrome
  cookies/sessions (not implemented). “Sign in with code”/OTP is account/region/session-gated
  by Amazon on the password step, so it cannot be synthesised client-side. If Chrome shows it
  for the same account after entering the same email while Rattle does not, send a screenshot
  and the exact step/email alias so the server-rendered difference can be compared.

### Optimization pass 7 verification

- `npm.cmd test`: **112/112 pass**; syntax checks pass.
- Smoke test: **54/54 checks pass**.
- Packaged build: **310.8 MB / 20 files**, `resources/app.asar` **1.05 MB**, production VMP
  signature verified (1302 days remaining), app reopened with the updated build.
- Note: the host was at ~96% CPU from unrelated `llama-server` load during verification, so
  post-build absolute timings are not comparable to earlier idle-machine numbers; the runtime
  code changes themselves restore pass-5 responsiveness and remove the periodic sync stalls.

### Optimization pass 8 — whole-app responsiveness (omnibox, tabs, pages, startup, saves)

Pass 8 profiled the shell renderer, internal pages, extension service workers and the main
process to find what still made the app feel sluggish. The host was again under unrelated load,
so findings use interleaved before/after runs and direct instrumentation rather than absolute
timings.

| Issue found | Evidence | Fix in pass 8 |
|---|---|---|
| Omnibox re-captured the page on every keystroke | `scheduleSuggestions()` called `closeDropdown()` on each input; the dropdown hid/reopened, closing and reopening the shell overlay. Measured on a heavy page: 12 typed characters caused **12 overlay open/close cycles**, ~35–45 ms `capturePage` each, ~1.48 CPU-s in 1.6 s and visible page flicker. | Keep the dropdown open while typing; mark old rows stale (ignored for mouse/arrow/Enter) and refresh local suggestions after 15 ms. The overlay now opens **once** per focus session; ignoring Enter on stale rows still submits the typed query. Direct probe: 12 chars → **1 overlay open, 0 closes, 1 dropdown change**, shell task 0.097 s. |
| Tab switches detached/re-attached native `WebContentsView`s | Main profile: `removeChildView`/`addChildView` cost ~80 ms per switch (44.6 + 40.1 ms) plus layout. | Background tab views stay attached but hidden with `setVisible(false)`; activation shows the target view and re-layouts. Views are still removed when closing/discarding/overlay-snapshotting. |
| Window resizing rebuilt the bookmarks bar every event | 40 synthetic resizes caused **165 bookmark-list mutations** (~33 full rebuilds) and 31.8 ms of `getBoundingClientRect`. | Tab-width pass coalesced into one `requestAnimationFrame`; bookmarks-bar rebuild debounced 110 ms until resizing pauses. Same probe: **31 mutations**, no forced rebuild per event. |
| History/bookmarks internal pages were expensive to open/search | History built every row synchronously, re-created all rows on each search/update, attached 2 listeners per row and constructed a new `Intl.DateTimeFormat` per timestamp/day label (~350+ formatter constructions per render); CDP showed ~20k Nodes / 4.2k listeners. | Cache `Intl.DateTimeFormat` instances in `pages-common.js`; cache history row nodes by id/content signature; render through a `DocumentFragment`; use one delegated click listener for all open/remove actions. Rows are reused during search and data refreshes. |
| Extension content shim injected on every page and frame | Every extension with `<all_urls>` host access got `rattle-content-shim.js`, and every frame sent two `webNavigation` messages per load, waking ad-block/Dark Mode workers on every navigation even without `webNavigation` permission. | Only inject/prepend the navigation shim for extensions whose manifest requests `webNavigation`; the shim also exits early in sub-frames (still defining the API stub). Existing prepared extensions are normalized on next load (old synthetic shims removed). |
| Heavy extension startup + DNR bridge windows | Fresh-profile probe: AdGuard + Ghost service workers consumed ~46 CPU-s in 45 s; browser process ~18.6 CPU-s mainly native storage/GC. DNR worker queries timed out while heavy workers parsed their bundles and fell back to hidden bridge `BrowserWindow`s. | Restore lightweight extensions first with short yields; defer heavy rule-heavy extensions ~0.9 s after restore starts; DNR worker-state queries return a “pending” state during the first 15 s of worker boot and retry (static manifest rules already active) instead of spawning hidden bridge windows; DNR async compile yields with `setTimeout(0)` and checks time per rule; domain normalization uses character checks instead of regex per domain. |
| Synchronous whole-profile writes during browsing | `Store.saveNow()` ran `JSON.stringify` + `writeFileSync` (~38–52 ms) on the main thread 120 ms after edits/session changes. | Normal debounced saves (180 ms) now stringify and write asynchronously to a separate `.async.tmp` and do a fast sync rename guarded by a write sequence number (a newer save or `saveNow()` wins). `saveNow()` remains synchronous for window close/app quit. |
| Chrome profile sync stalled the first seconds | First auto reconciliation ran ~2.6 s after launch; it read Chrome bookmarks/extensions and copied/queried the Favicons SQLite DB. | First auto sync and watcher startup deferred to ~9 s after launch; favicon SQLite sync is skipped when every bookmarked host already has a cached favicon; manual **Sync now** remains immediate. |
| Startup side tasks | `app.setUserTasks` cost 78–99 ms at 1.2 s; overlay capture retried 24×50 ms before first paint; 3 s tasks timer. | `setUserTasks` delayed to 5.5 s; overlay snapshot retries capped at 5 attempts. |

#### Honest remaining limits after pass 8

- Extension service workers (especially AdGuard/Ghost) still burn significant CPU when they
  first boot on a fresh profile; Electron exposes no supported API to pause or lazily attach
  them. Static DNR rules are compiled in slices on the main thread, not a worker thread, so very
  large filter lists can still cause brief main-thread busy slices while compiling.
- No literal 10×/185×/8× claims are made; the improvements above are measured targeted fixes.
- Pass 7's Chrome-sync throttling, spare renderer, and Amazon/AI/Translate/etc. behavior are
  unchanged.

### Optimization pass 8 verification

- `npm.cmd test`: **112/112 pass**; syntax checks pass for all modified files.
- Smoke test: **54/54 checks pass** (run after the shell/DNR/store changes; final heavy-delay
  constant only shortened the deferral window).
- Packaged build: **310.8 MB / 21 files**, `resources/app.asar` **1.07 MB**,
  `Rattle Chrome.exe` **239.5 MB**, production VMP signature verified (1301 days remaining),
  app reopened with the updated build.

### Optimization pass 9 — AdGuard on YouTube, Prime Video sign-in, and backend hot paths

Pass 9 focused on the two reported regressions (AdGuard doing nothing on YouTube and Prime
Video sign-in) and on the remaining per-request main-process hot paths.

| Issue found | Evidence | Fix in pass 9 |
|---|---|---|
| AdGuard cosmetic/scriptlet filtering never ran | AdGuard's MV3 engine builds its per-tab frame context and cosmetic ruleset in `webNavigation.onBeforeNavigate`, then injects CSS/scriptlets in `onCommitted`. Our SW shim emitted only `onCommitted`, so `preparedCosmeticResult` was always missing. A second cache bug hid shim updates: Chromium only re-fetches a service worker when its top-level script changes, and the wrapper (`rattle-sw.js`) stayed byte-identical while `importScripts('../rattle-sw-shim.js')` was served from the cached worker script. | SW shim now emits `onBeforeNavigate` → `onCommitted` → `onDOMContentLoaded` for committed navigations, and `onCompleted` for completed navigations, with the real tab id/frame id/url/document lifecycle. `prepareExtension()` writes a fingerprint-versioned wrapper path (`rattle-sw.<hash>.js`) and updates the manifest so every shim revision forces a fresh service worker, even when an old profile has a cached worker. Probe after fix: AdGuard's real ruleset (80,063 rules + 725 session rules) ran on YouTube with `ytd-ad-slot-renderer` count **0**, `adShowing: false` on home and watch pages, and no video-ad request entries. |
| Prime Video sign-in / login entry | Reproduced the homepage → profile menu → **Sign In** → Amazon SSO path with a clean profile, the real profile with all extensions, and the packaged build. Email form is present and the email step posts/returns the Amazon sign-in page; no missing form reproduced. Conditional WebAuthn suppression was limited to `amazon.*`, not `primevideo.com`. | Extended the Amazon conditional-passkey suppression shim to `primevideo.com` as well, verified the full entry path on the packaged build (profile menu opens, Sign In link reaches `amazon.com/ap/signin` with `#ap_email` visible). No site UI or server-gated code option was fabricated. |
| Every request allocated a lowercased URL for DNR | `createContext()` called `url.toLowerCase()` per request even though only the Aho-Corasick scan needs case-insensitive text; host cleanup also ran a regex replace per request. | Aho-Corasick folds ASCII characters in place; `createContext()` no longer creates `urlLower`; trailing root dots are stripped with a character loop. |
| DNR request hook scanned all extensions and rulesets twice per request | `hasActiveRules()` iterated every extension on each request, then `decide()` iterated extensions again. | Engine maintains a flat `activeSets` array refreshed when rulesets change; `decide()` tests `activeSets.length` and loops the flat array directly. Allow-all checks only iterate extensions when an allow-all rule exists. |
| Identity header rewrite work on every request | `onBeforeSendHeaders` created a closure per request and scanned every header name for each of nine high-entropy Client Hints even when the origin never opted in via `Accept-CH`; origin lookup used `new URL()` per request. | Moved rewriting into a session-level function with a fast path for canonical headers, lazy lowercase-key map only when needed, fast string origin extraction, and no high-entropy key scans unless the origin has stored `Accept-CH` hints (or a canonical hint header is already present). |

#### Honest remaining limits after pass 9

- AdGuard's own filtering-log/statistics `webRequest` event stream is still not bridged into
  Electron's extension runtime; network blocking is enforced by Rattle's DNR engine and
  cosmetic/scriptlet filtering now runs through the webNavigation shim and `chrome.scripting`.
  AdGuard filter lists remain large and static compilation of ruleset_2 still takes ~0.5–0.6 s
  in sliced main-thread work at startup.
- YouTube ad containers may still exist in the page DOM (hidden/empty); what matters is that
  no ad slot/video ad is displayed and `adShowing` stays false.
- Prime Video's compact vs full desktop header and account-specific Amazon sign-in options
  (passkey/code) remain controlled by the site and the account session; Rattle verifies the
  sign-in entry and email form but does not fabricate server-gated options.
- No literal 10×/185×/8× claims are made; pass-9 changes are targeted allocation/work
  reductions measured with probes and the full test suites.

### Optimization pass 10 — Prime Video code sign-in, AdGuard across sites, lighter extension relay

Pass 10 addressed the remaining Prime Video "Sign in with code" gap, verified AdGuard beyond
YouTube (network, cosmetic, redirects, and response-header CSP rules), and trimmed extension
relay overhead.

| Issue found | Evidence | Fix in pass 10 |
|---|---|---|
| Prime Video SSO password page had no code/shopping-app option | Real Chrome 159 and Rattle produce the same `amazon.com/ap/signin` page with only Password / Forgot password / Sign in / Keep me signed in; `#auth-signin-via-mshop-section` is only rendered by Amazon on the regular `usflex` sign-in flow. | Added a clearly labelled Rattle helper on top-frame Amazon pages when the URL/form is a Prime Video SSO sign-in (`amzn_prime_video_sso` / primevideo return URL) and Amazon's own shopping-app section is absent. Clicking **Sign in with code (Amazon Shopping app)** saves the Prime SSO return URL + email in tab `sessionStorage` and opens Amazon's official regular `usflex` sign-in. On that page the saved email is prefilled and a hint points to Amazon's native **Sign in with Amazon shopping app** button (which opens the real security-code screen). After code verification and a signed-in Amazon landing page, Rattle returns the tab to the saved Prime Video SSO URL. |
| AdGuard only verified on YouTube | Broad probe on non-YouTube sites: network requests to `ad.doubleclick.net`, `googleads.g.doubleclick.net`, `aax-us-east.amazon-adsystem.com`, `static.doubleclick.net` failed with `ERR_BLOCKED_BY_CLIENT`; `pagead2.googlesyndication.com/.../adsbygoogle.js` was redirected to AdGuard's local web-accessible resource (HTTP 200); control `example.com/favicon.ico` loaded. Generic cosmetic markup injected into `example.com` (`#google_ads_iframe_99`, `.sponsored-ad`) computed to `display:none`. AdGuard session `modifyHeaders` rules were still dropped by Rattle's DNR compiler. | Verified cosmetic + network + redirect filtering are live on arbitrary sites. Added `modifyHeaders` support: compiled rules are stored in a dedicated `modifyRules` list (never scanned by the block/allow hot path), with `set` / `append` / `remove` handling for request and response headers through the existing `onBeforeSendHeaders` and `onHeadersReceived` hooks. Live CSP check: `cruciverba.it` response gained `script-src-attr 'none'`; `deloplen.com` gained `script-src 'none'`. |
| Extension content shim ran more than once per frame and relayed every iframe as top-frame work | AdGuard saw duplicate committed/completed messages on one page load and sub-frames were dropped at the top of the shim (or reported `frameId: 0`). | Added a per-frame run-once guard to the content shim; sub-frames now relay `committed`/`completed` with real `frameId` and `parentFrameId` / `auto_subframe` transition metadata for AdGuard's cosmetic frame processor, while history patching and action relays stay top-frame only. Fingerprint-versioned worker wrappers force the updated shim to load. |

#### Honest remaining limits after pass 10

- The Prime Video code helper does not fake an Amazon page or code: it routes through Amazon's
  official regular sign-in where Amazon server-renders the shopping-app button, then returns to
  Prime Video after approval. Completing it requires a real Amazon account plus approval in the
  Amazon Shopping app; automated probes stop before submitting a real code.
- Amazon can change its SSO/sign-in DOM or endpoints; the helper is best-effort and self-disables
  when Amazon's native shopping-app section is already present.
- AdGuard's own filtering-log/statistics webRequest stream is still not bridged; static ruleset
  compilation still takes ~0.5–0.6 s in sliced slices at startup.
- `modifyHeaders` response-header rules run on document/sub-frame responses (`mainFrame`,
  `subFrame`); header modifiers aimed at non-document resource types are not applied. Rules are
  applied in ascending priority/id order so higher priority operations win.
- Localhost/IP addresses may not receive AdGuard's generic cosmetic rules depending on filter
  policy; regular sites are covered.
- No literal 10×/185×/8× claims are made; pass-10 work is measured with live probes and suites.

### Optimization pass 10 verification

- `npm.cmd test`: **113/113 pass** (includes new `modifyHeaders` compile/match/precedence test).
- Smoke test: **54/54 checks pass** (one initial attempt hit a transient Ctrl+L focus timeout;
  immediate rerun passed 54/54).
- Broad AdGuard probe: 4 ad/tracker hosts blocked with `ERR_BLOCKED_BY_CLIENT`, 1 redirected to
  AdGuard's local resource (HTTP 200), control request allowed; cosmetic elements hidden on
  `example.com`; CSP headers appended as above; CNN loaded with 37/200 ad candidates hidden.
- Prime Video probe: packaged build shows visible `#rattle-code-signin` helper on Prime SSO email
  and password pages; click opens regular Amazon `usflex` sign-in with email prefilled (`jeff@amazon.com`);
  Continue lands on Amazon's password/`ax/claim` page with native `Sign in with Amazon shopping app`
  plus Rattle hint; only the real code submission step requires user credentials/app approval.
- Packaged build: **310.8 MB / 21 files**, `resources/app.asar` **1.08 MB**,
  `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1301 days** left),
  app reopened. Running after relaunch: 6 processes / ~825 MB working set on the real profile.

### Optimization pass 13 — hang-proof navigation, real extension API bridge, self-healing extension files

| Issue found | Evidence | Fix in pass 13 |
|---|---|---|
| Pages could hang forever on first navigation | Pass-12 deferred heavy-blocker loading used `await controller.ensure()` with no timeout and loaded heavy extensions serially with `await session.loadExtension`; a slow or stuck extension left the tab spinner on forever — the "nothing loads / gets stuck loading" regression. | `awaitHeavyExtensionsLoaded` now races a hard 4.5 s cap and `runAfterHeavyExtensions` always runs the continuation; each `loadExtension` races a 4 s timeout (a late success still registers DNR); light and heavy extensions restore in parallel; nav tokens drop stale deferred loads; `stopLoading`/navigation cancel pending waits; extra guards clear `isLoading` when a programmatic load throws or an `ERR_ABORTED` leaves the webContents stopped. |
| Extension SW API shims were inert fallbacks | Pass-12 shims returned `[]`/`undefined` for `tabs`, `windows`, `downloads`, `scripting`, `storage.session` and `alarms`, so extensions such as AdGuard, Teleparty and Claude could not query real tabs, inject content or use session storage. | New `src/main/extension-worker-bridge.js` tracks running service workers via `session.serviceWorkers` and routes `__rattleExtBridge` calls from the SW preload (`src/preload/extension-bridge-preload.js`) to main-process handlers: `tabs` (query/get/create/update/remove/reload/goBack/goForward/duplicate/highlight/move/discard + created/updated/removed/activated/moved/highlighted events), `windows` (getAll/get/getCurrent/getLastFocused/create/update/remove + focus events), `downloads` (search/download/cancel/pause/resume/open/show/erase/getFileIcon + created/changed/erased), per-extension `storage.session`, `scripting` (executeScript func/files, insertCSS, removeCSS, register/get/update/unregister content scripts injected by main on navigation), and real in-memory alarms. Events send Chrome-shaped arguments (`tabs.onUpdated(tabId, changeInfo, tab)`, main frame `frameId: 0`). |
| Stale extension files after same-version Chrome updates | Claude's SW failed to register when Chrome re-extracted loader files with the same size+mtime; the incremental copy skipped them and the SW kept importing a missing hashed chunk. | `extension-files.js` compares bytes when size+mtime match (`filesHaveSameContent`) and adds `sourceDirStamp` + `verifyExtensionFiles` (manifest, SW entry, relative imports up to 10 files/256 KB, background scripts/page). Startup and Chrome sync health-check installed extensions and repair broken ones from Chrome's newest version dir; sync stores `sourceStamp`, repairs on stamp changes, and adopts healthy legacy records once without recopying while still applying enabled/disabled changes. |
| First navigation could race deferred DNR compilation / slow light restore | Deferred heavy blockers ran through `Promise.all` only after the sequential light loop; heavy `loadExtension` and first nav waited on that chain. | Parallel restore starts light loads immediately and heavy loads together through the shared controller; `ensureExtensionFilesHealthy` repairs before `loadExtension`; `loadOne` reuses an already-loaded extension instance if Chrome sync loaded it first. |

#### Honest remaining limits after pass 13

- The first web page still waits briefly (~0.3–0.7 s in dev probes) for deferred heavy blockers (AdGuard/Ghost) to boot so network and cosmetic filtering are active before the first request; the 4.5 s cap guarantees a broken extension can never hold navigation forever. Features that need the worker (dynamic/session rules, scriptlets that run after boot) finish shortly after.
- The bridge implements the `tabs`, `windows`, `downloads`, `scripting`, `storage.session` and `alarms` surface used by the bundled and test extensions, not every Chrome extension API. `debugger`, offscreen documents, native messaging, identity OAuth flows and webRequest filtering-log streams remain safe fallbacks/partial.
- Registered content scripts are injected by the main process at `document_start`/`document_end` and 350 ms after load for `document_idle`; they run best-effort across frames and are session-only (not persisted across restarts like Chrome's dynamic registrations in extension storage).
- Idle GC reclaims startup compile peaks but does not remove DNR's retained compiled rules.
- No literal 10×/185×/8× claims are made.

### Optimization pass 13 verification

- `npm.cmd test`: **117/117 pass** (new tests: stale service-worker loader health check, per-extension `storage.session` isolation, same-version Chrome sync repair and unchanged-tick no-reload).
- Smoke test: **54/54 checks pass**.
- `probe-first-nav.mjs`: shell ready **366 ms**; example.com target **283 ms** after nav; all 8 workers including AdGuard, Ghost and Claude attached by +1.5 s; injected `#google_ads_iframe_99` and `.sponsored-ad` hidden (`display:none`); doubleclick fetch redirected to Ghost's local `nooptext.js` stub, amazon-adsystem rejected; no Extension Error logs.
- `probe-fast-start.mjs`: shell ready **381 ms**; only the 6 light workers through 16 s (no AdGuard/Ghost); total private **~655 MB at 4–8 s, ~635 MB at 11 s, ~614 MB at 16 s**; browser private ~255 MB.
- `probe-bridge.mjs`: Claude SW `chrome.tabs.query` (callback 0–1 ms), `windows.getAll({populate:true})`, `storage.session`, `tabs.create`/`update({pinned:true})`/`get`, `scripting.executeScript` (`{frameId:0,result:7}`) all succeed; tab created/updated events fire with the tab argument.
- `probe-registered.mjs`: register/update/get/unregister content scripts from Claude SW round-trips; a registered `document_idle` script injected on `example.org` (`window.__rattleRegistered.yes === true`).
- `probe-adguard-broad.mjs`: AdGuard SW attaches; wrapped `insertCSS` (256 KB) and 4 `executeScript` callbacks succeed with **0 failures**; doubleclick/amazon-adsystem/static.doubleclick blocked, googlesyndication redirected to AdGuard's local resource; CSP responses `script-src-attr 'none'` (cruciverba.it) and `script-src 'none'` (deloplen.com); CNN 21/200 ad candidates hidden (21–44 across runs/timing).
- `probe-stuck2.mjs`: omnibox prewarm nav 64 ms; `will-navigate` from New Tab 584 ms; cancel/stop keep `loading:false` with 0 Google targets; new example.org tab loads (`loading:false`).
- Packaged build: **310.9 MB / 21 files** (including `.sig`), `resources/app.asar` **1.19 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1301 days** left), app reopened (11 processes / ~639 MB private / ~1236 MB working set at ~6 s). Packaged `probe-bridge-packaged.mjs` confirmed `tabs`/`windows`/`storage.session`/`scripting` bridge and example.com + example.org navigation in the signed build.

### Optimization pass 14 — full audit, hot-path fixes, correctness bugs

**Scope:** user asked for a full code review/audit, bug fixes and optimization because the app still felt a bit slow, with no mistakes. Two independent read-only audits (main process + renderer/internal pages) were merged with direct profiling of hot paths.

| Area | Finding | Fix in pass 14 |
|---|---|---|
| Shell re-rendered open panels on every state tick | `applyState` rebuilt the main menu, extensions menu, downloads bubble and tab search on every 16 ms state broadcast while open; `renderMediaBubble` read `getBoundingClientRect()` before its signature check; `updateSnapshotPosition` rewrote 4 style properties every tick. | Added content signatures to menu/extensions/downloads/tab-search/omnibox dropdown renders and skipped unchanged rebuilds; media bubble computes its signature first and only measures geometry when content/window width changes; snapshot position only writes when the bookmarks-bar offset changes. Kept toolbar/bookmark/extension signature behavior intact. |
| Translate bubble state race | Every state broadcast called `resetTranslateForTab`; a download/title/focus update while translating wiped “Translating…” and re-enabled buttons. | Translate reset now tracks the active translate tab + status signature, skips while a request is in flight and preserves error/idle state until the next real change; removed the duplicate reset in `renderTabs`. |
| Omnibox remote suggestions storm | Local suggestion update fired a Google suggest HTTP request per local result/keystroke; dropdown rebuilt on every response. | Remote suggestions are debounced 110 ms (cancelled on new input/close) and stale responses still drop; dropdown render is signature-guarded so identical rows are not rebuilt. |
| Internal pages rebuilt/search-cost every keystroke | Bookmarks page computed folder counts in O(folders × bookmarks) with regex per folder per render + rebuilt sidebar/listeners; History re-requested favicons and re-sorted history on every render; Downloads rebuilt every row on each progress tick; Find sent `findInPage` per keystroke. | Bookmarks uses a single-pass folder/count index and cached row nodes; History caches the sorted array, only requests favicons on data changes and prunes by full list length; Downloads caches rows by content signature; Find debounces queries 70 ms (Enter/F3 flush immediately, Escape cancels) and no longer flashes `1/0` while waiting. |
| Favicon fetches re-sent bookmarks and re-rendered collections | `setFavicons` bumped `collectionsVersion`, invalidating bookmark indexes and re-sending bookmarks + favicons to shell/internal pages; Chrome sync scanned all bookmarks + MD5 every tick before its memo check. | Added separate `faviconsVersion`; `shellState`/internal data caches/signatures and the bookmarks bar signature now distinguish bookmark vs favicon changes; favicon sync memo key is O(1) before scanning/hashing bookmarks. |
| Startup double-parse + sync cache cleanup | `profile.json` was read and JSON-parsed twice before the window (feature flag read + Store load); cache directories were recursively statted before window creation. | Early parsed profile is reused by `Store` (`options.parsed`), and cache cleanup is deferred past startup (5.2 s timer). |
| History index rebuild cost | First omnibox search after a visit re-lowercased/rebuilt every history row. | `Store._historySearchIndex` reuses cached lowercase URL/title strings for unchanged entry objects and recomputes only changed/new entries; invalidates safely on title updates/removal. |
| Registered content-script injection hot path | Every navigation re-read extension script files from disk and compiled a new RegExp per URL pattern; per-URL injection keys accumulated for every visited URL until tab close. | Regex patterns are cached; script files cached by path + mtime/ctime/size/inode; extension dir cached briefly; per-tab injection keys/timers are cleared at navigation start and navigate. |
| `chrome.alarms` periodic alarms fired once | Periodic reschedule stored `next` in the map but the closure compared against the old alarm object, so the second firing returned silently. | `fire(current)` now compares against the scheduled alarm and reschedules `setTimeout(() => fire(next), …)`; covered by a VM unit test. |
| DNR runtime rule fingerprint ignored content | Fingerprint mixed only rule IDs/action lengths/field lengths, so same-shape rule edits (e.g. `ads1` → `ads2`) reused stale compiled rules. | Fingerprint now hashes the actual rule JSON contents; covered by a unit test. |
| Extension bridge method lookup | `this.handlers[method]` walked `Object.prototype`, so `constructor`/`toString` resolved to functions. | Lookup uses own-property check; test covers rejection of prototype method names. Also clears `storage.session` on extension disable/remove. |
| Chrome sync mutated cached state | Sync wrote new bookmarks/extensions into the cached `loadedState` object in place; a failed write could make the next tick believe the state was already persisted. | Sync builds a fresh state object for `writeJsonAtomic`, leaving the cached parse untouched until the file stamp changes. |
| Extension lifecycle leaks | Reference-cycle-adjacent maps: extension injection keys, download ID maps, and runtime script registrations grew without cleanup; hidden-tab deferred play promises/media elements were unbounded. | Download ID maps prune on remove/clear; registered scripts, cache entries and bridge session state clear on extension disable/remove; tab-preload pending play/auto queues are capped at 32 entries. |
| Listener hot paths | Tab lifecycle events built full tab payloads and broadcast to empty worker maps even when no extension service worker was attached. | `broadcastExtensionEvent`/`emitExtensionTabUpdated` now exit immediately when no extension worker listeners exist. |

#### Honest remaining limits after pass 14

- The profile store still serializes the full in-memory JSON once per debounced save (180 ms) on the main thread; `profile.json` is ~383 KB on this machine, so it is small today, but a profile with 5,000 history rows and 250 large favicons would make each save more expensive. Incremental/sliced persistence is not implemented yet.
- `chrome-sync.js` still computes state signatures when it runs; only the per-tick favicon scan/hash moved behind the memo. Chrome sync also remains best-effort and depends on Chrome's profile files.
- DNR header filtering still constructs its own URL context per request instead of reusing the `onBeforeRequest` context, and response `modifyHeaders` remains limited to document/sub-frame responses (not every subresource).
- Settings page filter haystack text is still collected on each settings render; settings is not a high-frequency view, so this was left unchanged to avoid stale search filtering.
- Open internal pages still receive the full internal data object when their slice signature changes; per-page payload slimming was not implemented.
- No literal 10×/185×/8× claims are made.

### Optimization pass 14 verification

- `npm.cmd test`: **121/121 pass** (new tests: bridge prototype-method rejection + `clearRuntimeState`, DNR content fingerprint, periodic alarms firing repeatedly, favicon/collection version isolation).
- Smoke test: **54/54 checks pass**.
- `probe-first-nav.mjs`: functional checks pass — all 8 SWs including AdGuard/Ghost/Claude attach, ad cosmetic selectors hidden, doubleclick redirected to Ghost `nooptext.js`, amazon-adsystem rejected. Latest single run on this dev machine: shell ready 558 ms / example target 732 ms (machine/run variance; pass-13 values were 366 ms / 283 ms, not a clean head-to-head benchmark).
- `probe-fast-start.mjs`: 11 processes through 16 s, only the 6 lightweight SWs; total private **~620 MB at 16 s** (pass-13 doc: ~614 MB; comparable noise band), browser private ~269 MB.
- `probe-bridge.mjs`: Claude SW eval passes (tabs/windows/callback `0 ms`/session storage/create+pin/executeScript `{frameId:0,result:7}`); tab created/updated events still fire after the listener fast path.
- `probe-registered.mjs`: register/update/unregister + `document_idle` injection on example.org passes (`window.__rattleRegistered.yes === true`).
- `probe-adguard-broad.mjs`: AdGuard `insertCSS`/4×`executeScript` callbacks all `ok:true`; CNN loaded with 21/200 hidden; CSP modifications for cruciverba.it (`script-src-attr 'none'`) and deloplen.com (`script-src 'none'`) verified.
- `probe-stuck2.mjs`: cancel/stop leave `loading:false` with 0 Google targets; new example.org tab loads `Example Domain`, `loading:false`.
- New `test-output/probe-pages-pass14.mjs` (real profile data, internal pages): Bookmarks renders 146 folder rows and filters to 227 rows for `a`; History renders 387 entries; Downloads renders 3 files; 25-input rapid search loop completes without errors (~486–490 ms wall including 300 ms of test sleeps).
- Packaged build: **310.9 MB / 21 files**, `resources/app.asar` **1.20 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1301 days** left), app reopened (11 processes / ~639 MB private / ~1210 MB working set shortly after launch); packaged `probe-bridge-packaged.mjs` verified `tabs`/`windows`/`storage.session`/`scripting` and tab events in the signed build.

### Screenshare focus-loss fix pass 23 — keep the watched tab live while unfocused, with blur-time rAF/GPU guards

- Packaged build: **310.96 MB / 20 files**, `resources/app.asar` **1.24 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1300 days** left), app reopened (11 processes / ~667 MB private / ~1247 MB working set shortly after launch).

**Scope:** after pass 22 the user reported the real Discord screenshare still went black when Rattle lost focus. Pass 22 kept every tab throttled under native occlusion and only unthrottled the tiny shell WebContents, so the watched tab's own `WebContentsView` still went `hidden`/paused; Electron's local capture probe held a frozen non-black frame, but an external Windows Graphics Capture consumer could still see a black/stale surface. Pass 23 returns to keeping the watched tab itself producing fresh frames while unfocused, without reintroducing the pass-18 heavy-WebGL GPU burn.

| Item | Finding | Fix in pass 23 |
|---|---|---|
| Watched tab stopped presenting when covered | Pass 22's covered probe showed the video tab `visibilityState: hidden`, rAF frozen and video paused; only the shell was unthrottled, so the tab WebContentsView stopped producing fresh frames. | `CalculateNativeWinOcclusion` is back in `disable-features`, and `applyTabThrottling()` now keeps **background tabs** throttled but sets the **active tab** to `setBackgroundThrottling(false)` so a covered/unfocused window keeps producing fresh live frames for the watched tab. Background tabs stay hidden/throttled even with occlusion disabled (probe: background rAF **0 fps**, `visibilityState: hidden`). |
| Unfocused active tab could spin at full display refresh (360 fps on the test display) | With occlusion disabled and the active tab unthrottled, a covered video page's rAF ran at ~360 fps and the GPU process could stay busy. | `tab-preload.js` installs a pass-through `requestAnimationFrame` wrapper in the main world at document start (so scripts that cache the native rAF are also covered). While focused the cap is 0 (direct native rAF). On window blur main sends `tab:raf-cap` 16 ms (~60 fps); on focus it sends 0. Main re-sends the active cap periodically so a tab that navigates while unfocused is capped too. |
| Heavy WebGL/game tab left active behind Discord | Pass 18 measured ~14 cores of GPU-process CPU from an active local WebGL game tab while covered. | A 1.5 s guard timer in main reads the GPU process `cumulativeCPUUsage` delta. If the GPU process uses **≥ 1.0 CPU core** for two consecutive samples while Rattle is unfocused/minimized, the active tab's rAF cap is lowered to **150 ms (~6.7 fps)** until focus returns. Video playback is unaffected. |
| Active-tab switching while unfocused | A new active tab would otherwise have no cap (or the old tab would keep one). | `activateTab()` migrates the cap: old active tab gets cap 0, new active tab receives the current blur cap (16 ms or 150 ms). On focus `endBlurRafCap()` resets the tab and state. |

#### Pass 23 verified behaviour

- `npm.cmd test`: **122/122**; `node test\smoke.mjs`: **58/58**.
- Packaged `probe-capture-video.mjs rattle` (looping video page + external Electron WGC capture while covered): covered state `visibilityState: visible`, `paused: false`, video time advancing/looping; **40/40 covered samples non-black**, **25 distinct frame hashes**; `zeroNonBlack=0`, `paused=0`. (Pass 22 covered state was `hidden`/`paused:true`.)
- Genuine focus-loss packaged `probe-gpu-guard.mjs rattle` (a second window takes focus; video page binds/caches rAF in its inline script before animation): focused rAF **360 fps** → covered rAF **~59 fps**, video time advancing/looping and `paused:false` through all covered samples, GPU process **0.05–0.26 cores** (cap active despite cached rAF; wrapper confirmed present at page script start) → refocused rAF **327–360 fps**.
- Packaged heavy WebGL page (`probe-gpu-guard.mjs rattle`): focused **~1.35 GPU cores / 70–76 rAF fps** → unfocused **~0.16–0.22 GPU cores / ~60–61 rAF fps** (16 ms cap enough to cut GPU work in that probe; the 150 ms escalation remains as fallback if GPU load stays above 1.0 core) → refocused **~1.36 cores / ~70 fps**.
- Packaged `probe-capture-share.mjs current` (animated canvas page, covered): **40/40 covered samples non-black**, **40 distinct hashes**; `visibilityState: visible`; `PHASE_CPU` covered 8.38 CPU-s / 10.82 s wall for the full capture+page setup when the probe window stayed focused (not a blurred measurement); in the genuinely blurred packaged probe GPU process stayed at 0.05–0.26 cores.
- Packaged signed build: **310.96 MB / 20 files**, `app.asar` **1.24 MB**, `Rattle Chrome.exe` **239.47 MB**, VMP valid **1300 days**, app reopened; 11 processes / ~667 MB private / ~1247 MB working set shortly after launch.

#### Honest remaining limits after pass 23

- True Discord desktop WGC could not be automated in this environment; verification used Electron's own Windows Graphics Capture-based `desktopCapturer`/`getDisplayMedia` probe, including a genuinely blurred/focus-lost window and cached-rAF video page.
- While unfocused the watched tab stays visible and keeps producing frames (by design, so the window share is live). Animations/canvas content in that tab run at the 16 ms (~60 fps) blur cap, or ~6.7 fps if the GPU guard escalates; video playback keeps full frame rate. Background tabs and minimized windows remain throttled by Chromium.
- The rAF wrapper is installed at document start but only changes behaviour while a blur cap is active; while focused it calls native `requestAnimationFrame` directly. Iframes may still use their own rAF scheduling.
- No literal 10×/185×/8× claims are made.

### Screenshare focus-loss fix pass 22 — keep covered Rattle window frames presenting without unthrottling tabs

**Scope:** user reported that when Rattle Chrome is out of focus, their Discord screenshare goes black on the tab they are watching, while Chrome does not do that. This was a regression from pass 18.

| Item | Finding | Fix in pass 22 |
|---|---|---|
| Why the share went black | Pass 18 set `backgroundThrottling: true` on **every** WebContents (tabs and shell) and re-enabled native occlusion. Electron only draws/swaps frames for a covered `BrowserWindow` when at least one WebContents in it has `backgroundThrottling: false` (Electron docs). With all of them throttled, the browser window's DWM surface could stop presenting when another app covered/took focus, so Discord's Windows Graphics Capture showed black while a local Electron capture could still hold the last frame. | Kept `backgroundThrottling: true` + native occlusion on every **tab** (so hidden tabs still stop rAF/timers and the heavy WebGL GPU burn stays fixed), but set **`backgroundThrottling: false` on the small browser-shell WebContents** in the `BrowserWindow` `webPreferences`. Per Electron's window rule this keeps frames drawn and swapped for the whole window while covered, while page visibility in tabs goes `hidden`, rAF freezes, and video pauses as in Chrome. |
| Verification limitation of pass 18 | Pass 18's probe tested a static canvas with Electron's own `desktopCapturer` capture; it saw a frozen non-black frame but did not exercise Discord's external capture path after focus loss. | Added `test-output/probe-capture-video.mjs` (playing video page + external Electron WGC capture of the Rattle window while covered by an always-on-top capture window) and compared with system Chrome 156 (`probe-capture-video.mjs chrome`). |

#### Pass 22 verified behaviour (dev/package probes)
- Covered video-tab probe: tab `visibilityState: hidden`, rAF frozen, video paused (`paused:true`) — matching Chrome under the same cover (`chrome` variant: `hidden`, rAF frozen, video paused).
- While covered, external capture samples stayed **non-black** (`nonBlack > 0` on every sample) and the captured frame hash changed across samples, confirming the covered window's compositor keeps presenting frames instead of freezing/blacking the DWM surface.
- With all tabs throttled (the pass-18 failure mode) covered capture samples were a single frozen hash; with the unthrottled shell the `probe-capture-share` canvas probe showed 20/20 non-black covered samples and 10 distinct frame hashes.
- Native occlusion remains enabled, so a covered active WebGL/video tab still has hidden visibility and frozen rAF (GPU-burn mitigation from pass 18 is preserved); no tab WebContents is made unthrottled.
- Unit **122/122**, smoke **58/58** (run after the change).
- Packaged/signed build: **~310.95 MB / 20 files**, `app.asar` **1.23 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature valid (**1300 days**), app reopened.

#### Honest limits after pass 22
- Outside screen capture, a covered window intentionally freezes hidden tabs' rAF/video decoding; Chrome behaves the same way in the covered probe (video pauses, page hidden). The fix ensures external capture receives a persistently presented non-black frame rather than a cleared/black surface; it does not force hidden sites to keep animating.
- True Discord desktop WGC could not be automated in this environment; verification used Electron's own Windows Graphics Capture-based `desktopCapturer`/`getDisplayMedia` probe plus a direct Chrome comparison.
- `backgroundThrottling: false` on the shell keeps the window compositor swapping while covered (small GPU presentation overhead); hidden tab rendering stays paused, so the pass-18 heavy-WebGL GPU fix remains.
- No literal 10×/185×/8× claims are made.

### Loading-hitch, YouTube-start and lossy-network fix pass 21

**Scope:** user reported YouTube video start still snagging (up to ~5 s where ~1 s was expected) and asked for resilience on McDonald's Wi-Fi/Ethernet dropouts and packet loss. A packaged build was compared against system Chrome 156 on the same network and probed with refused-port/offline-then-online scenarios.

| Issue / hotspot | Evidence | Fix in pass 21 |
|---|---|---|
| Failed navigation retried/showed the **previous page** | `probe-retry.mjs` loaded a tab then navigated it to a refused port (`ERR_CONNECTION_REFUSED`, -102). The old retry/show-error path used `tab.url`, which is still the previous page until a navigation commits, so after 0.7 s it silently reloaded the previous page instead of retrying the destination or showing `rattle://error`. | `did-fail-load` now prefers Chromium's `validatedURL` when it is `http(s)` before falling back to `tab.url`; retries and the final error page always use the URL that actually failed. |
| Only one automatic retry for transient network errors | Wi-Fi/Ethernet dropouts and packet loss surface as `ERR_INTERNET_DISCONNECTED`, `ERR_NETWORK_CHANGED`, `ERR_CONNECTION_RESET/CLOSED/REFUSED/TIMED_OUT`, `ERR_NAME_NOT_RESOLVED`, `ERR_ADDRESS_UNREACHABLE`, `ERR_EMPTY_RESPONSE`. The previous code retried once after 900 ms, then left an error page even if the connection returned seconds later. | Transient errors now auto-retry **3 times with 0.7 s → 1.5 s → 3 s backoff** (~5.2 s recovery window); a fresh navigation resets the counter. On longer dropouts, Chromium's shell `online` event sends `network:online` and main reloads up to 6 tabs parked on transient error pages (active first, staggered 0.9 s). |
| Restored/discarded tabs skipped connection warming | New tabs called `preconnectForUrl()`, but `ensureTabView()` for a restored/discarded tab went straight to load (`createTab` skips preconnect for `fromSession`), so waking a sleeping YouTube tab paid DNS/TCP/TLS cold. | `ensureTabView()` now preconnects the initial http(s) target before creating/loading the view, so waking a discarded tab starts its request on a warm connection. |
| Paused video tabs were discarded after 2 minutes idle | Returning to a sleeping YouTube/Netflix tab forced a full cold player reload — the expensive path most likely to be felt as a multi-second loading snag. | Idle discard for known video sites (`youtube.com`, `youtu.be`, `netflix.com`, `primevideo.com`, `hulu.com`, `disneyplus.com`, `spotify.com`, `twitch.tv`, `max.com`, `peacocktv.com`) is extended to **10 minutes** (`RATTLE_TAB_MEDIA_DISCARD_MS` overrides); memory-pressure eviction and Energy Saver still apply immediately. Other tabs keep the 2-minute idle sleep. |
| Small caches re-fetched more data on lossy links | `disk-cache-size` 128 MB, `media-cache-size` 32 MB, cleanup budgets 192/192/32 MB. | Raised to **256 MB HTTP / 96 MB media cache**, cleanup budgets **384 MB Cache / 256 MB Code Cache / 32 MB GPU cache**, so recently played video chunks/player assets survive reloads and retries and less data must cross a lossy link again. |
| DNR persisted-rule path rebuilt on every refresh | Main-process profile attributed **127 ms** to `path.join` in `persistedDynamicRulesPath()` called from repeated `syncPersistedDynamicRules()` refreshes. | The partition rules directory is computed once per DNR engine and the full `rules.json` path is cached per extension record. |

**YouTube playback measurements on the packaged build (network-sensitive; Chrome measured at the same time):**
- Clean system Chrome 156 (`probe-video-chrome.mjs`, autoplay allowed, headless): `n9pLvDKo62g` first video element **1080–1238 ms**, `loadeddata` **1450–1606 ms**, `playingAt` **1713–2127 ms** across runs; `Rctu_sCDeHE` **1140 ms / 1495 ms / 2177 ms**.
- Rattle packaged live-profile copy (`probe-video.mjs`, `UNLOCK=1`): `n9pLvDKo62g` first video **~0.87–1.15 s**, loadeddata **~1.1–1.6 s**, playing **~1.2–1.7 s**; `cR1jolmNtuo` ~0.84–0.93 s / ~1.09–1.37 s / ~1.2–1.48 s; `Rctu_sCDeHE` played a pre-roll ad on runs with `ad:true` and content playing ~1.5–2.0 s.
- Restored 10-tab live session (`probe-video-restore.mjs`, clicking a discarded YouTube tab while other heavy tabs restore): click→target **23–34 ms**, first video **~0.95–1.31 s**, `loadeddata` **~1.35–1.75 s**, playing **~1.48–1.86 s** in the faster-network window; **2.1–2.26 s** in a slower-network window when Chrome itself measured **2.13–2.18 s**.
- Link-opened new tabs still do **not** autoplay until the first page gesture (unchanged Chrome-matching behavior); a held play request starts within ~0.15 s of a trusted click.

**Lossy-network verification (`probe-retry.mjs`, `probe-online.mjs`, clean profile, packaged):**
- Refused port `http://127.0.0.1:59999/retry-test`: failures at ~23 ms, ~846 ms, ~2390 ms, ~5431 ms, then `rattle://error/?...` at **5.45–5.60 s** — exactly 3 backoff retries targeting the failed destination.
- Server unavailable → error page at **5.46 s**; server started and shell `online` event dispatched → recovered page loaded in **122 ms**.

#### Honest remaining limits after pass 21
- YouTube's own player scripts, ads and manifest/segment fetch often need **~1.5–2.1 s** even in system Chrome on the measured network; Rattle is at parity with Chrome (sometimes slightly faster), not a literal 1 s for every video. A 5 s YouTube stall was not reproduced in the probes; a perceived 5 s snag can be YouTube latency/ads on a lossy link or a link-opened tab intentionally waiting for the first page gesture.
- App-side recovery cannot prevent Wi-Fi/Ethernet dropouts or packet loss; it retries transient page navigations for ~5.2 s and reloads error tabs when Chromium reports `online`. Media segments already in flight are handled by Chromium/YouTube's own retry/ABR.
- Full live-profile probe on the slower-network window: Google **949 ms wall / 594 ms load**, YouTube home **2,593 ms / 1,851 ms**, Netflix **4,464 ms / 4,101 ms** (TTFB 2,228 ms, network-bound), example.com **552 ms / 196 ms**; `mainLag` max **13–16 ms**; one shell rAF gap of 106 ms during Google with main lag itself 13 ms. Earlier pass-20 probe on a faster network window measured ~0.7–2.0 s; timings vary with network/server load.
- The live-profile copy lacks private Cookies/HTTP cache and probes navigate via CDP rather than UI clicks, so logged-in/ad-specific YouTube timing can differ.
- No literal 10×/185×/8× claims are made.

### Loading-hitch fix pass 20 — stop Memory Saver tab thrash and heavy-worker idle stalls; full live-profile load audit

**Scope:** user reported that a page load in the running app still took about 10 seconds after pass 19. I rebuilt a fresh copy of the live profile (9 extensions / 8 enabled, 241 bookmarks, 422 history entries, 11 saved session tabs) and ran the packaged build with every startup feature enabled (Chrome profile sync, threat-list refresh, cache cleanup, Widevine) plus the RATTLE_HITCH_DEBUG/probe harness.

| Issue / hotspot | Evidence | Fix in pass 20 |
|---|---|---|
| Memory Saver evicted warm tabs constantly on a 32 GB machine | Live app private memory was ~650 MB, above the fixed **560 MB** pressure budget, so every 20 s sweep discarded up to two background tabs older than 10 s. Switching back to a discarded tab forced a full reload (YouTube/Netflix/game tabs are the slowest to rehydrate). | Budget is now adaptive: **8% of installed RAM, floor 640 MB, cap 1.5 GB** (1.5 GB on this 32 GB PC; `RATTLE_TAB_MEMORY_LIMIT_MB` still overrides). Pressure eviction also requires **30 s** of inactivity instead of 10 s. Idle tabs are still discarded after 2 minutes, so memory stays well below Chrome while recently used tabs stay warm. |
| Heavy blockers auto-booted at idle and stalled the main thread twice | With heavy blockers loaded 4 s after the last page finished (both at once), the main-lag watchdog recorded **156–208 ms** stalls at ~18.7 s and ~20.0 s after launch (worker boot + AdGuard session-rule refresh), even with DNR rules already active. In the restored-session click test, clicking a YouTube tab at 4.0 s loaded in 1.6 s, then heavy boot produced **184/174 ms** main-loop lag. | Removed the fixed idle auto-load. Heavy blockers now load **only when the window loses focus/blur or is minimized** (1.5 s later, and only when no tab is loading) or when their extension action/options UI is opened. Their static and persisted dynamic DNR rules remain enforced from launch, so network ad blocking still works immediately. When loaded from idle, the two workers are staggered by 1.2 s. |
| Startup New Tab finished before the heavy controller existed | The startup `rattle://newtab/` `did-stop-loading` ran before `restorePersistedExtensions()` created the heavy controller, so its idle timer was silently skipped; only a later navigation could arm it. | Removed the idle scheduler from navigation/startup; blur/minimize events and explicit extension-UI paths call `ensure()` directly, independent of which page finished first. |
| Live-profile load audit | Fresh packaged probe with Chrome sync + threat feed + cache cleanup enabled: **Google wall 668–899 ms / load 311–539 ms**, **YouTube wall 1,477–2,340 ms / load 1,067–1,930 ms**, **Netflix wall 2,014–2,221 ms / load 1,656–1,868 ms**, **ChatGPT wall 730 ms / load 287 ms**, **Melty wall 1,859 ms / load 1,481 ms**; `mainLag` max **13–15 ms** during all loads, shell rAF gaps ≥ 34 ms **0** on the final run. Clicking a restored (discarded) YouTube watch tab: `did-navigate` ~0.1 s after click, `did-finish-load` ~1.6 s after click. | No 10-second load reproduced in the copy probe; the two concrete live-profile regressions found (fixed-budget Memory Saver thrash and heavy-worker idle stalls) are fixed above. If a specific URL still takes ~10 s, it is outside what this probe captured (e.g. a logged-in/site-specific response, a specific heavy tab rehydration, or network/server latency at that moment). |

#### Honest remaining limits after pass 20

- A 10-second page load was **not reproduced** in the full-feature live-profile copy probe (the probe copies profile/session/extensions/DNR state, not private Cookies/HTTP cache, and uses CDP navigation rather than clicking the UI).
- YouTube/Netflix still take roughly **1.5–2.3 s wall / 1.1–1.9 s load** in the probe, mostly their own scripts and network responses; Google/ChatGPT are ~0.7 s wall / ~0.3–0.5 s load. The browser main loop contributes no long stalls (max ~15 ms), but a literal "1 second max for every site" is not claimed.
- AdGuard AdBlocker and Ad Block Ghost runtime/cosmetic content scripts now boot only on window blur/minimize or when their extension UI is opened. If the app stays focused forever and those UIs are never opened, their network DNR rules are enforced but their cosmetic filters stay asleep.
- Memory Saver still discards *idle* background tabs after 2 minutes (by design); waking one reloads it and restores its back/forward list. Reducing pressure eviction avoids 10–30 s churn, not deliberate 2-minute sleep.
- No literal 10×/185×/8× claims are made.

### Loading-hitch fix pass 20 verification

- `npm.cmd test`: **122/122**; `node test\smoke.mjs`: **58/58** checks pass including static + dynamic DNR blocking (`{"blocked":false,"dynamic":false,"ok":true}`).
- Packaged `probe-hitch.mjs` full live-profile copy (Chrome sync/threat feed/cache cleanup/Widevine enabled): Google wall **768 ms** / load **403 ms** / `mainLag` max **13 ms**; YouTube wall **1,477 ms** / load **1,067 ms** / max **13 ms**; Netflix wall **2,014 ms** / load **1,656 ms** / max **14 ms**; warm Google wall **668 ms** / load **311 ms** / max **15 ms**; **shellJank 0** on all four.
- 9.5 s idle tail after the last load: `mainLag` max **74 ms** (one sync/GC event) vs **156/208 ms** heavy-worker spikes before the pass; no heavy `loadExtension` during active browsing.
- Packaged/signed build: **310.9 MB / 21 files**, `resources/app.asar` **1.23 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature valid (**1300 days**); app reopened (11 processes / **~650 MB private** / **~1,202 MB working set** shortly after launch).

### Loading-hitch fix pass 19 — native DNR fingerprints, idle heavy blockers, async cache cleanup

**Scope:** user reported page loads still "hitching" while the Ethernet/Wi-Fi stack was healthy. A real-profile copy (9 extensions / 8 enabled, 241 bookmarks, 421 history entries) was instrumented with main-process event-loop lag and slow-call probes (`test-output/probe-hitch.mjs`, optional `PROFILE_MAIN`, `MAIN_SLOW`, `RATTLE_HITCH_DEBUG`). Clean-profile Rattle vs system Chrome loads were already at parity; the stalls were all main-process work triggered during startup/first navigation.

| Issue / hotspot | Evidence | Fix in pass 19 |
|---|---|---|
| DNR runtime state re-hashed and re-sent on every worker refresh | Ad Block Ghost exposes **10,873 dynamic rules (11.79 MB of JSON)**. `runtimeRulesFingerprint()` ran a JS char-by-char FNV loop over every serialized rule on every refresh: **179 ms warm** in isolation, and the profiler attributed **~286 ms + ~86 ms** during page loads. Waking the worker also shipped all 11.79 MB over IPC so the main process could hash it again. | `runtimeRulesFingerprint()` now uses native `crypto` SHA-1 over the serialized rules (**179 → ~36 ms warm**). The worker shim computes SHA-1 fingerprints off the main thread with WebCrypto and answers state queries with a tiny metadata payload (enabled rulesets, counts, fingerprints) instead of 10+ MB of rules. The provider caches state/metadata per worker and invalidates it on rule updates. Main only requests the full rule arrays when a fingerprint differs; empty arrays normalize to `''`. Result: unchanged worker wake-ups transfer no rules and do no main-process hashing/compilation (previously 202 ms IPC wait + 144 ms + 36 ms fingerprint on the first YouTube load). |
| Heavy blockers loaded synchronously on the first navigation | `ensureHeavyExtensionsLoaded('navigation')` called `loadExtension` for AdGuard AdBlocker and Ad Block Ghost during the first HTTP page navigation. Electron's native extension load + content-script registration blocked the main thread **225–274 ms** and delayed the page; with those two disabled the same Google load was **728 ms wall / 374 ms load / max lag 12 ms** vs **1.01 s wall / 0.65 s load / max lag 252–285 ms** with them. | Heavy blockers' native DNR rules (static + persisted dynamic) are still registered and enforced from launch, but their runtime `loadExtension` is deferred until a page has been idle for **4 s** with no tab loading (the timer is cancelled on navigation and retried after the next page completes), or until the user opens that extension's action/options UI. Light extensions still load at startup as before. |
| HTTP cache wiped on every launch | `cleanupProfileCaches()` ran at 5.2 s and walked cache directories synchronously: **Cache 1,201 files / 143.6 MB (~62 ms)**, **Code Cache 1,151 files / 159.6 MB (~41 ms)**, GPUCache 223 files (~4 ms). The Cache budget was 128 MB while Chromium's normal 128 MB HTTP cache plus index files is ~143.6 MB, so a healthy warm cache was deleted on every launch. | Cleanup now uses `fs.promises` (async directory walk/delete) and is deferred to 6.5 s so it cannot block the main loop or compete with first-page I/O. Cache budget raised to **192 MB** (Code Cache stays 192 MB, GPUCache 32 MB) so a normal warm cache survives restarts. |
| Taskbar task registration stalled early browsing | `app.setUserTasks()` is a synchronous Windows shell call measured at **70–94 ms**, originally timed at 5.5 s after launch. | Registered once after 15 s, skipped and retried every 4 s while any tab is loading. |
| Renderer long tasks on YouTube/Netflix | Remaining `longTasks` on YouTube (4–5, max ~550–770 ms) are YouTube's own page scripts; the browser shell had **0 rAF gaps ≥ 34 ms** and the main loop no longer stalls. | No browser-side change to page scripts; main-process hitches above removed. |

#### Honest remaining limits after pass 19

- AdGuard AdBlocker and Ad Block Ghost runtime/content scripts are loaded after ~4 s of no tab loading or when their extension UI is opened; their network DNR rules are active from launch, so network ad blocking works immediately, but cosmetic/element-hiding scripts from those two blockers may not be present on a page viewed before the idle load.
- Worker metadata fingerprints are computed with WebCrypto SHA-1 in the extension service worker; if WebCrypto is unavailable for an extension, main falls back to requesting the full state and hashing it there (correct, just slower).
- `Store.saveAsync()` still serializes the full profile (~383 KB) on the main thread (~1–5 ms per debounced save); it is not the source of the 200–300 ms hitches.
- Some startup work is intentionally delayed (taskbar tasks 15 s, cache cleanup 6.5 s, heavy blockers 4 s idle) to keep the first navigation responsive.
- No literal 10×/185×/8× claims are made.

### Loading-hitch fix pass 19 verification

- Unit: **122/122** pass; smoke: **58/58** checks pass including static + dynamic DNR blocking (`{"blocked":false,"dynamic":false,"ok":true}`).
- Packaged `probe-hitch.mjs real` against a copy of the real profile (9 extensions / 8 enabled, 241 bookmarks, 421 history, main-lag watchdog every 50 ms):
  - **Google (first page):** wall **756 ms**, load **396 ms**, `mainLag` max **13 ms** (was 1.01 s / 658 ms / **285 ms**).
  - **YouTube:** wall **2,829 ms**, navigation total **1,033 ms**, `mainLag` max **14 ms** (was 3.03–3.97 s wall with **171–313 ms** main spikes on worker wake).
  - **Netflix:** wall **2,170 ms**, navigation total **1,769 ms**, `mainLag` max **15 ms** (was 2.02–2.68 s with 200–400 ms CPU profiles behind it).
  - **Google (warm tab):** wall **702 ms**, load **335 ms**, `mainLag` max **13 ms**.
  - Shell jank (`rAF` gaps ≥ 34 ms): **0** on all four loads.
- `probe-hitch.mjs` with heavy blockers enabled confirms the worker meta path reports `dynamic:10873` matching the persisted fingerprint (`dynamic:10873:qCHAgsea4c-yQrHfo3qOLgoyh6Q`) and no full-rule query/hash occurs.
- `RATTLE_HITCH_DEBUG=1` timeline shows first-load work at 0–4 s: `ensureTabView` 1 ms, heavy-extension `loadExtension` deferred, prewarm favicon/timer callbacks run on time, DNR state queries all metadata-only.
- Packaged build: **310.9 MB / 21 files**, `resources/app.asar` **1.22 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature valid (**1300 days**), app reopened (11 processes / ~660 MB private / ~1245 MB working set shortly after launch).
- Working tree intentionally left uncommitted; nothing pushed to `main` in this pass.

### GPU/occlusion fix pass 18 — heavy tabs stop burning GPU when covered; Discord window shares stay non-black

| Issue / hotspot | Evidence | Fix in pass 18 |
|---|---|---|
| GPU process pinned at ~14 cores / 93% GPU 3D engine while the user was in Discord with 10 heavy tabs open (active local WebGL game tab plus Netflix/YouTube/etc.) | Live session: GPU process PID 35592 consumed 69.4 CPU-seconds in 5 s (~1,390% CPU), 1.1 GB working set, 3D-engine utilization 93.3%, system CPU ~57–66%. The active tab was forced unthrottled by `applyActiveTabThrottling()` and `CalculateNativeWinOcclusion` was disabled, so the covered active WebGL page kept running rAF at full speed behind Discord. | Removed `CalculateNativeWinOcclusion` from `disable-features` and replaced `applyActiveTabThrottling()` with `applyTabThrottling()` which keeps `backgroundThrottling: true` on every tab (including the active tab and shared `process-per-site` renderers). Chromium native occlusion now marks a covered/minimized window hidden: rAF stops, timers drop to ~1/s, and the heavy page no longer drives the GPU process. The GPU remains hardware-accelerated (`disable-gpu` is not used). |
| Discord/OBS window share turns black when the Rattle window is covered or the user tabs out | Window capture must keep presenting a non-black surface while the page is paused. | Verified with Electron/Chromium Windows window capture (`desktopCapturer` + `getDisplayMedia`) of an animated test page while a topmost window covers Rattle. Covered-phase probe: `visibilityState=hidden`, rAF counter stayed frozen at 2962 across 10 one-second ticks, and all **40 captured samples were non-black** (`nonBlack: 1`) holding the last composited frame; after uncovering, `visibilityState=visible` and rAF resumed (2962 → 3361). No black capture frames. |
| Smoke test layout regression under native occlusion | UI smoke launched behind other desktop windows and was legitimately hidden; bookmark-bar relayout check saw a stale `innerHeight` until the window was foregrounded. | Smoke now brings its test window to the foreground (`bringWindowToFront`) before geometry checks, and ignores the expected CDP socket close when closing incognito/new windows. |

### GPU/occlusion fix pass 18 verification

- Unit: **122/122** pass.
- Smoke: **58/58 checks pass** (window foregrounded for occlusion-aware layout checks; all autoplay, extension, DNR and UI checks still pass).
- Packaged window-capture probe: covered phase `visibilityState=hidden`, rAF frozen, **40/40 non-black capture samples**; restored phase visible with rAF resumed at 3361; packaged bridge probe (`tabs`/`windows`/`storage.session`/`scripting`/events) passed.
- Packaged build: **310.9 MB / 21 files**, `resources/app.asar` **1.21 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1301 days**), app reopened (11 processes / **~623 MB private** / **~1207 MB working set** shortly after launch).
- Packaged `app.asar` inspected: `applyTabThrottling` present, old `applyActiveTabThrottling` absent, `CalculateNativeWinOcclusion` no longer in the disabled-features list, and the native-occlusion/WGC comment present.
- Honest behavior limit: while the window is fully covered or minimized, hidden pages pause rendering (freezing the last painted frame in external window captures rather than going black); active/visible tabs and uncovered windows render at full speed. No literal 10×/185×/8× claims.

### Autoplay fix pass 17 — trusted-input-only gate (extension injection false-activation fix)

| Issue / hotspot | Evidence | Fix in pass 17 |
|---|---|---|
| YouTube still autoplayed with the real profile even after pass 16 | Reproduced only with the real profile + extensions: `navigator.userActivation.isActive`/`hasBeenActive` were already `true` on the new hidden YouTube page (minimal no-extension probes had `false`). Extension content-script/CSS injection and helper scripts were injected with `executeJavaScript(code, true)` (`userGesture=true`), which grants page user activation; the autoplay gate treated `navigator.userActivation` as a real user gesture and let audible playback start while the tab was still hidden. | `tab-preload.js` no longer reads `navigator.userActivation`; unlock is driven only by trusted DOM input (`event.isTrusted` pointerdown/mousedown/touchstart/keydown). `reportUserInput` also ignores synthetic events. `main.js` no longer passes `userGesture=true` for programmatic work: registered content scripts, `scripting.executeScript`/`insertCSS`/`removeCSS`, Chrome-compat identity injection, focus-reclaim `activeElement` probe and Translate DOM read/write. Intentional user-action media menu/toolbar scripts keep their gesture flag. |

### Autoplay fix pass 17 verification

- **Real-profile probe with all 9 installed extensions (AdGuard, Ghost, Dark Mode, YTExplore, Claude, Teleparty, etc.)**: YouTube opened via background `tab:new` stayed hidden, `paused: true`, `currentTime: 0` for 10 s — including across YouTube's `themeRefresh=1` reload — then stayed `paused: true` at 0 for another 10 s after tab-strip activation (large play-button `0×0`), and played only after a **trusted CDP key event** (`paused: false`, 2.49 → 7.53 s).
- Local `probe-bg-autoplay.mjs` with trusted CDP input: background link tab pending/paused while hidden and after activation → plays on trusted input; foreground link tab pending after 700 ms → plays on trusted input.
- Real YouTube minimal-profile background probe: hidden/paused 10 s, paused after activation 10 s, plays after trusted input (`2.47 → 10.01 s`); foreground probe unchanged (paused 10 s, plays after trusted input).
- Unit **122/122**; smoke **58/58** — smoke now uses real CDP mouse input for unlock and adds `Synthetic page events do not unlock queued playback`; extension registered-script injection and AdGuard broad probes still pass.
- Packaged/signed build: **310.9 MB / 21 files**, `app.asar` **1.21 MB**, exe **239.47 MB**, VMP signature valid **1301 days**, app reopened (11 processes / ~544 MB private); packaged bridge probe passed; packaged `app.asar` verified to contain the trusted-input gate, with no `navigator.userActivation` in the preload and no `frame.executeJavaScript(code, true)` / compat `userGesture=true` injection left in `main.js`.

### Autoplay fix pass 16 — link-opened new tabs never auto-start on tab activation

**Note:** Pass 16 fixed the background-link `defer` → `gesture` mode mapping, but was still bypassed when extensions were installed because the gate trusted the page's `navigator.userActivation` flag (see pass 17 above). Pass 17 is the complete fix.

| Issue / hotspot | Evidence | Fix in pass 16 |
|---|---|---|
| YouTube "Open link in new tab" still played automatically | Pass 15 made foreground link tabs wait for a gesture, but background link tabs used `defer` and flushed queued `play()` on `visibilitychange` → switching to the tab auto-started YouTube playback (the user reported this was not Chrome behavior). | `tab-preload.js` now selects `gesture` whenever `policy.blockUntilGesture` is true, regardless of whether the link-created tab is foreground or background. The queued play request stays pending (no audio, no paused play-button overlay) while hidden **and after tab activation**, and only runs after the first pointer/key/touch gesture in the page. Session-restore/extension-created engaged background tabs without the link flag still use `defer`; same-tab navigation and new-window URL opens keep Chrome media-engagement playback. The `blockAudibleAutoplay` flag clears on real user input or explicit omnibox navigation. |

### Autoplay fix pass 16 verification

- `npm.cmd test`: **122/122 pass**.
- Smoke test: **57/57 checks pass** — updated background check now asserts a link-opened background tab stays `pending`/paused while hidden **and after the tab is activated**, then plays after the first in-page gesture; foreground new-tab and new-window checks still pass.
- Local `probe-bg-autoplay.mjs`: background link tab while hidden `status=pending`, `paused=true`; after tab-strip activation still `pending`; after synthetic `pointerdown` in the page `status=played`. Foreground link tab unchanged (`pending` after 700 ms, plays after gesture).
- Real YouTube background probe (`probe-youtube-bg.mjs`, seeded engaged profile, no extensions): `youtube.com/watch?v=aqz-KE-bpKQ` stayed hidden/paused at 0 for 10 s; after clicking its tab strip entry it stayed **paused at 0 for another 10 s** with the large play-button rect `0×0`; after pointerdown it played (`currentTime` 2.48 → 10.01 s, `paused: false`).
- Real YouTube foreground probe (`probe-youtube-fg.mjs`) unchanged from pass 15: paused at 0 for 10 s, plays after pointerdown.
- Packaged/signed build: **310.9 MB / 21 files**, `app.asar` **1.21 MB**, exe **239.47 MB**, production VMP signature verified (**1301 days** left), app reopened (11 processes / ~558 MB private / ~1210 MB working set shortly after launch); packaged bridge probe passed; packaged `app.asar` confirmed to contain the new `gesture` policy and not the old `? 'gesture' : 'defer'` branch.

### Optimization pass 15 — new-tab YouTube autoplay fix, per-page internal payloads, more hot-path cuts

| Issue / hotspot | Evidence | Fix in pass 15 |
|---|---|---|
| Opening a YouTube link in a new tab autoplayed again | `blockAudibleAutoplay` was set on link/bookmark/`window.open` tabs but the autoplay policy handler stopped reading it after the deferred-autoplay work; engaged foreground tabs (`active: true`) returned `allow`, so `target=_blank` / Ctrl+click links on YouTube played immediately. | `tab:autoplay-engaged` now returns `blockUntilGesture` for tabs opened from links/bookmarks/`window.open`. The preload adds a `gesture` mode: audible `play()` requests are queued (pending promise, no `NotAllowedError` and no paused play-button overlay) until the first pointer/key/touch input. Background link tabs initially kept the old `defer` mode (silent while hidden, play on tab activation); **pass 16 supersedes that for link-created tabs — they now use `gesture` foreground or background and never auto-start on tab activation.** Same-tab omnibox/search and new-window URL opens keep Chrome media-engagement autoplay. |
| Internal pages received the whole profile on every update | Every open internal tab got the full `internalData()` object (history + bookmarks + all favicons + extensions + settings + passwords + AI config), and `password-manager` fell through to the default full-JSON signature instead of matching `passwords`. | Added `internalPageKind()` host aliases and `internalDataForHost()`: History gets history + only favicons its entries use, Bookmarks gets bookmarks + its icons, New Tab gets shortcuts + its icons, Downloads/Extensions/Settings/AI/Passwords get only their own fields. Bootstrap, incremental `INTERNAL_DATA`, `broadcastInternalDataNow` (one slice per controller+page kind per broadcast) and internal-action responses all use the slim payloads. |
| Favicon payload dominated internal pages | On the real profile the favicon map is 178 KB (125 icons); History only references ~20 hosts and New Tab 0–2. | `_internalFaviconsFor()` filters icons to hosts referenced by each page and caches slices by history/collections/favicons version. Using real `profile.json` fields: history payload 376.8 KB → 181.6 KB (-52%), bookmarks 376.8 KB → 199.7 KB (-47%), New Tab → 94 B, Settings → 775 B (full main payload also includes vault/extension metadata, so real reductions are at least this large). |
| Settings search re-scanned DOM text per keystroke | `applyFilter()` read `block.textContent` for every settings section on each debounced input. | Haystacks are built once per render/note change and cached; invalidation hooks cover render, inline notes, sync notice and privacy note updates. |
| DNR parsed the same request URL twice | `onBeforeRequest` and header hooks each created their own `new URL()`/initiator context; literal `modifyHeaders` rules lowercased the full URL per rule. | `DnrEngine.contextForRequest()` caches parsed contexts per Electron request ID (URL-checked, bounded 1024 entries); `matchModifyRules` computes/caches `ctx.urlLower` lazily. Unit test added for reuse, stale-URL rejection and uncached id-less calls. |
| Minor renderer work | `updateOmniboxDecorations()` queried the security icon `<use>` node on every state flush. | The `<use>` node is cached once at startup. |

#### Honest remaining limits after pass 15

- `Store.saveAsync()` still runs `JSON.stringify` of the full profile on the main thread before the async file write; measured at **~1.0 ms** for the current 381 KB profile per debounced save. Off-main-thread serialization would require cloning the profile (likely comparable cost), so it was left synchronous.
- DNR request contexts are cached, but response `modifyHeaders` is still limited to document/sub-frame responses (not every subresource), and `allowAllRequests`/header matching is unchanged.
- The autoplay policy still uses one blocking `tab:autoplay-engaged` IPC per document start (now an O(1) engagement lookup plus tab flags); it runs before page scripts so the policy is known before media can play.
- Internal pages receive their complete history/bookmark arrays when their version changes (no pagination/virtualization); DOM row caches and favicon filtering avoid re-serializing unrelated profile data.
- The full `internalData()` object is still used for unknown internal hosts and as a fallback; known pages use slim slices.
- No literal 10×/185×/8× claims are made.

### Optimization pass 15 verification

- `npm.cmd test`: **122/122 pass** (new DNR request-context cache test).
- Smoke test: **56/56 checks passed at pass 15**; pass 16 updates the background-tab check and brings it to **57/57** (foreground link stays paused/pending and plays after gesture; background link stays paused/pending after activation and plays after gesture; new-window autoplay unchanged).
- Local autoplay probe (`probe-bg-autoplay.mjs`): background tab `visibilityState=hidden`, play pending/paused while hidden; pass 16 keeps it pending/paused after activation and plays after in-page pointer input. Foreground link tab `visibilityState=visible`, play pending/paused after 700 ms, plays after pointer input.
- Real YouTube probes (fresh temp profile with seeded YouTube engagement, no extensions):
  - `probe-youtube-fg.mjs`: `https://www.youtube.com/watch?v=aqz-KE-bpKQ` opened in a foreground new tab stayed `paused: true`, `currentTime: 0` for 10 s with the large play-button rect `0×0`; after a pointerdown gesture playback started (`paused: false`, time 2.45 → 9.98 s).
  - `probe-youtube-bg.mjs` at pass 15 had played on tab activation; **pass 16 now keeps it paused/hidden through activation (10 s after switching, large play-button `0×0`) and plays only after pointerdown (`currentTime` 2.48 → 10.01 s)**.
- `probe-first-nav.mjs`: shell ready **440 ms**, example target **289 ms**; all 8 SWs including AdGuard/Ghost/Claude attach; doubleclick redirects to Ghost nooptext, amazon-adsystem rejected. (Single warm dev-machine run; not a controlled A/B benchmark.)
- `probe-fast-start.mjs`: shell ready **481 ms**, 11 processes through 16 s, only the 6 lightweight SWs, total private **538 MB at 16 s**.
- `probe-pages-pass14.mjs` (real profile data): Bookmarks 146 rows/227 filtered, History 397 entries, Downloads 3 files, rapid search loop passes after payload/favicon slimming.
- `probe-bridge.mjs`, `probe-registered.mjs`, `probe-adguard-broad.mjs`, `probe-stuck2.mjs` all still pass.
- Packaged/signed build: see the Pass 15 package entry in `docs/qa-audit.md` (same build verified and reopened).

### Optimization pass 12 — lazy heavy blockers, idle DNR GC, extension shim fixes

| Issue found | Evidence | Fix in pass 12 |
|---|---|---|
| Cold launch paid for AdGuard + Ghost before any page was opened | Every `loadExtension` starts the MV3 service worker; AdGuard/Ghost workers compile 80k+ / 23k filter rules at launch, burning seconds of CPU and hundreds of MB of RAM on a New Tab launch. | `main.js` now classifies heavy blockers (`.rattle-compat.json` `deferSwStartup`, rule bytes >2 MiB, or known ids), pre-registers their DNR rules from disk via `dnrRegisterExtension(path, null, ext)` without calling `loadExtension`, and defers `loadExtension` until the first web navigation, extension options/action, or popup navigation. `navigateTab`, `ensureTabView`, `will-navigate`, `did-start-navigation` and extension UI handlers await the shared heavy-extension controller before loading the page, so ad blocking is active before the first request. |
| DNR compile helpers re-read and re-scanned conditions | `dnr-filter.js` used regex detection for common `||domain^` filters, `for...of` over condition keys, and long synchronous compile slices. | Common host rules use a char-code fast path; condition keys use `for...in`; `compileRuleSetAsync` yields with `setImmediate` every 10 ms. |
| DNR JSON parse/compile peak inflated browser private memory | Dev probe showed browser private ~339 MB with DNR vs ~91 MB without; retained rules are only ~51 MB. | Heavy compile count brackets AdGuard/Ghost static + persisted dynamic compiles; once all finish, a debounced (900 ms) main-process V8 GC reclaims the parse peak. Probe browser private dropped **339 MB → 251 MB**, total private **~729 MB → ~644 MB at 4 s** and **~607 MB at 16 s**. |
| Heavy blockers still loaded at startup in some paths | Deferred workers could race the first page if DNR compilation was not finished; probe-first-nav initially saw early requests. | Pre-registration schedules static ruleset compile before navigation; first-nav probe confirms `ad.doubleclick.net` redirected to Ghost's `nooptext.js` stub, `aax-us-east.amazon-adsystem.com` rejected (`ERR_BLOCKED_BY_CLIENT`), Amazon-ads fetch rejected, and example.com cosmetic selectors hidden on the **first** navigation. |
| Claude extension SW failed to register (`reading 'Color'`, `onCreated`, `onCommand`) | Electron's extension service worker omits `chrome.tabs`, `downloads`, `commands`, `tabGroups` enums and `debugger` events; Claude's worker accesses them at top level, showing "Service worker registration failed. Status code: 15" and missing from targets. | `extension-compat.js` SW shim now provides safe fallbacks when missing: `tabGroups.Color`/events, `debugger.onEvent`/`onDetach`, `downloads.onCreated`, `commands.onCommand`, `tabs` methods/events, `windows` events, `scripting`, `offscreen`, `identity`, `idle`, `alarms`, and in-memory `storage.session`. Shim version now `209f28a171`; Claude's SW target now stays running and no extension errors are logged in the full-profile probe. |

#### Honest remaining limits after pass 12

- Heavy extensions (AdGuard, Ghost) load on the first web navigation or extension UI request, not at launch. The very first web page waits for their workers (~0.4–0.7 s in dev probes) while the shell stays responsive; until their workers finish booting, AdGuard/Ghost dynamic/session features that need the worker (for example AdGuard's per-start CSP `modifyHeaders` rebuild and some scriptlet/cosmetic updates) are limited to the precompiled static + persisted dynamic rules already active from disk.
- Shims added for `chrome.tabs`, `downloads`, `commands`, `tabGroups`, `debugger`, `offscreen`, `identity`, `idle` and `alarms` prevent extension startup crashes and provide safe fallbacks, but they are not full Chrome implementations; extension features that depend on real events/APIs may only partially work.
- Idle GC reclaims ~80–90 MB of main-process private memory after startup; it does not eliminate DNR's retained compiled-rule memory or its main-thread JSON parse slices.
- No literal 10×/185×/8× claims are made.

### Optimization pass 12 verification

- Full-profile New Tab probe (`probe-fast-start.mjs`, temp copy of real profile, full extensions, sync off): shell ready **301–325 ms**; only the 6 light workers start (`bgfalblj,dmghijel,fcoeoabg,inomeogf,iogidnfl,oocalimi`); **no AdGuard/Ghost SW through 16 s**; total private **~644 MB at 4 s / ~607 MB at 16 s**, browser private **~251 MB**; with DNR disabled baseline total private was ~395–439 MB, so heavy DNR still costs real memory.
- First navigation probe (`probe-first-nav.mjs`, full 7-extension profile): example.com target visible **410–679 ms** after nav; all 8 workers including AdGuard, Ghost and Claude attached; injected cosmetic markup hidden (`#google_ads_iframe_99`, `.sponsored-ad` → `none`); first fetch: doubleclick returned `redirected: true` to Ghost's local `web_accessible_resources/nooptext.js`, amazon-adsystem `rejected` (`Failed to fetch`); no Extension Error lines.
- AdGuard broad probe (`probe-adguard-broad.mjs`): doubleclick/amazon-adsystem/static.doubleclick blocked (`ERR_BLOCKED_BY_CLIENT`), googlesyndication redirected to AdGuard local redirect resource, CNN loaded with 44 cosmetic elements hidden, CSP responses `cruciverba.it` `script-src-attr 'none'` and `deloplen.com` `script-src 'none'`.
- `npm.cmd test`: **113/113 pass**; smoke test **54/54 checks pass**.
- Packaged build: **310.8 MB / 20 files**, `resources/app.asar` **1.11 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1301 days** left), app reopened (10 processes / ~1097 MB working set / ~582 MB private at ~6 s on the real profile).

### Optimization pass 11 — stop Amazon passkey prompts, one-click official code sign-in

| Issue found | Evidence | Fix in pass 11 |
|---|---|---|
| Windows Security "Sign in with a passkey" QR dialog still opened on Amazon sign-in | Pass 10 only rejected `mediation: 'conditional'`. Amazon can call WebAuthn without conditional mediation (or after network/account passkey-first logic), which reached the OS credential dialog and blocked password/code options. | On Amazon/Prime hosts only, `navigator.credentials.get` now rejects every request that carries `publicKey`, `conditional`, or `required` mediation with `NotAllowedError`; `navigator.credentials.create` rejects `publicKey`; non-passkey credential calls pass through. `PublicKeyCredential.isConditionalMediationAvailable` and `isUserVerifyingPlatformAuthenticatorAvailable` report `false`, and `getClientCapabilities()` reports `conditionalGet`, `passkeyPlatformAuthenticator`, `hybridTransport`, and `userVerifyingPlatformAuthenticator` as `false`. Other sites keep native Chrome WebAuthn behavior. |
| User reached "Your password is incorrect" instead of the code screen | After the helper opened Amazon's regular `usflex` flow, the user still had to click Continue on the prefilled email and then find the native shopping-app button; the passkey dialog covered the page. | Helper flow now continues Amazon's official form automatically once (only when the prefilled email matches the email saved from Prime Video), then automatically clicks Amazon's own server-rendered `Sign in with Amazon shopping app` button once, landing directly on `/ap/cvf/transactionapproval` with `Enter security code / Verify / Resend code`. One-shot flags reset when the helper button is clicked again; if the user goes back, the hint + native button remain available for manual choice. No fake code page or password handling is implemented. |

#### Honest remaining limits after pass 11

- Passkeys are intentionally disabled on Amazon and Prime Video hosts to stop the OS prompt; passkey
  buttons there will not work inside Rattle. Native Chrome behavior is unchanged on all other sites.
- Completing the code step still requires a real Amazon account and approval in the Amazon
  Shopping app; automated probes stop before submitting a real code.
- Amazon can change its sign-in DOM or endpoints; helper auto-continue/auto-click are one-shot and
  best-effort, with the native button + hint as fallback.
- No literal 10×/185×/8× claims are made.

### Optimization pass 11 verification

- Passkey guard probe on `www.amazon.com` and `www.primevideo.com`: `credentials.get`/`create`
  patched; explicit public-key get, conditional get, and create all reject with
  `NotAllowedError: Passkeys are disabled for Amazon sign-in`; conditional/platform availability
  and capability flags report false.
- Prime Video packaged probe: clicking the `Sign in with code (Amazon Shopping app)` helper now
  lands directly on `amazon.com/ap/cvf/transactionapproval` showing `Open your Amazon shopping app`,
  `Enter security code`, `Verify`, `Resend code`, with one-shot storage flags set
  (`mshopAuto=1`, `continueAuto=1`); no password entry is needed.
- `npm.cmd test`: **113/113 pass**; smoke test **54/54 checks pass**.
- Packaged build: **310.8 MB / 21 files**, `resources/app.asar` **1.09 MB**,
  `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1301 days** left),
  app reopened (6 processes / ~846 MB working set on the real profile).

### Optimization pass 9 verification

- `npm.cmd test`: **112/112 pass**.
- Smoke test: **54/54 checks pass**.
- AdGuard live probe: real extension storage + cached worker profile; home `ytd-ad-slot-renderer`
  **0**, `adShowing: false`; watch page `adShowing: false`, `videoAd: false`, ad request
  entries **0**.
- Prime Video probe: packaged build profile menu opens (`aria-expanded=true`), Sign In link
  visible, Amazon sign-in page shows `#ap_email` and Continue; email submit returns the Amazon
  sign-in response.
- Packaged build: **310.8 MB / 21 files**, `resources/app.asar` **1.07 MB**,
  `Rattle Chrome.exe` **239.5 MB**, production VMP signature verified (**1301 days** left),
  app reopened and all enabled extensions migrated to the versioned worker wrapper.

## Screenshots

All captures below were taken from the running Electron app by
`chrome-clone/test/capture-screenshots.mjs` (1280×860 content-area captures compositing the
shell and the active tab over CDP) and are stored in
[`docs/screenshots/`](docs/screenshots/).

| | |
|---|---|
| ![New Tab, dark theme](docs/screenshots/01-newtab-dark.png) **New Tab — dark** | ![History, dark theme](docs/screenshots/02-history-dark.png) **chrome://history — dark** |
| ![Bookmarks, dark theme](docs/screenshots/03-bookmarks-dark.png) **chrome://bookmarks — cached favicons with letter fallback** | ![Downloads, dark theme](docs/screenshots/04-downloads-dark.png) **chrome://downloads — dark** |
| ![Settings, dark theme](docs/screenshots/05-settings-dark.png) **chrome://settings — dark** | ![Settings, light theme](docs/screenshots/06-settings-light.png) **chrome://settings — light** |
| ![New Tab, light theme](docs/screenshots/07-newtab-light.png) **New Tab — light** | ![Main menu, light theme](docs/screenshots/08-menu-light.png) **Main menu above a page snapshot — light** |
| ![Omnibox suggestions, light theme](docs/screenshots/09-omnibox-suggestions-light.png) **Omnibox suggestions above a page snapshot** | ![Find in page, light theme](docs/screenshots/10-find-in-page-light.png) **Find in page overlay** |
| ![Main menu, dark theme](docs/screenshots/11-menu-dark.png) **Main menu above a page snapshot — dark** | ![Error page, dark theme](docs/screenshots/12-error-page-dark.png) **Failed-navigation error page** |
| ![Version page with three tabs](docs/screenshots/13-version-dark.png) **chrome://version with multi-tab strip** | ![Password Manager, dark theme](docs/screenshots/14-password-manager-dark.png) **chrome://password-manager — encrypted vault** |
| ![AI Mode, dark theme](docs/screenshots/15-ai-mode-dark.png) **chrome://ai-mode — bring-your-own-key setup** | ![Safe Browsing warning, dark theme](docs/screenshots/16-safe-browsing-dark.png) **Safe Browsing warning page** |
| ![Translate bubble, dark theme](docs/screenshots/17-translate-bubble-dark.png) **Translate bubble on a web page** | ![Permission chip, dark theme](docs/screenshots/18-permission-chip-dark.png) **In-browser permission chip** |

Reference captures of the real Chrome 159 that the UI was measured against are in
`.reference/` (for example `.reference/chrome-light-pw.png`, `.reference/chrome-newtab-pw.png`,
`.reference/chrome-top-2x.png`). They are comparison material only and are not loaded by the
app. The end-to-end smoke test also writes screenshots of the running app to
`chrome-clone/test-output/` every time it is run.

## Features

**Window and tab strip**

- Custom 40 px tab strip under Windows' native caption buttons (Electron
  `titleBarOverlay`), in Chrome's measured light (`#d3e3fd`) and dark (`#1f2020`) tab-strip colors with the Chrome 159 dark toolbar (`#3c3c3c`).
- Tabs: create, close, activate, drag to reorder, pin/unpin, mute/unmute, audible indicator,
  cached real favicons (letter circle fallback), loading spinner, durable per-site zoom, tab
  compression down to 46 px before horizontal scrolling, duplicate, close other tabs, close
  tabs to the right, reopen closed tab, tab context menu, and a tab-search popover.
- Multiple windows, including Incognito windows with their own dark chrome and in-memory
  session.
- **Memory Saver**: restored tabs stay lightweight until activated, and idle background tabs are
  discarded after 2 minutes or when private memory passes the adaptive soft budget (8% of
  installed RAM, floored at 640 MB and capped at 1.5 GB; tabs touched in the last 30 s, plus
  active, audible, error and safe-browsing tabs, are never discarded). Reactivating a sleeping
  tab reloads it and restores up to 40 back/forward history entries. Tune it with
  `RATTLE_TAB_DISCARD_MS`, `RATTLE_MEMORY_SWEEP_MS` and `RATTLE_TAB_MEMORY_LIMIT_MB`, or inspect
  the effect in `chrome://version/` and Task Manager; discarded tabs stay in the tab strip.
- Light / dark / follow-system theme; Incognito uses Chrome's darker Incognito palette.

**Toolbar and omnibox**

- Back / Forward / Reload-Stop, with Chrome's enabled/disabled states.
- Omnibox that resolves text to a URL, a Google search, or an internal page — decided by the
  Rattle-dialect core binary, with the JS twin as fallback.
- Omnibox dropdown: URL-like input row, Google search suggestions (Google Suggest, when
  online), matching history and bookmarks; keyboard navigation with arrows/Tab/Enter/Escape.
- Site-information chip (simplified), bookmark star, per-site zoom chip with reset, and a
  translate bubble for web pages.
- Chrome 159 toolbar layout: the AI Mode chip sits inside the focused New Tab omnibox (with
  the "Press Tab then enter to ask AI Mode" placeholder), the extensions puzzle button appears
  only when extensions are installed, and the media controls button appears with a media panel
  only while media is playing. A Chrome-style profile avatar opens sign-in: it launches the
  real Google account page, shows the signed-in account in the avatar and Settings, and Sign
  out clears Google cookies. Settings → You and Google has the sync controls:
  direct bookmark/extension sync with the installed Google Chrome profile (toggle, profile
  path and **Sync now**, no OneDrive/shared folder); see [Limitations](#limitations).
- Chrome-style in-browser prompts for site permissions and dangerous downloads, painted above
  a snapshot of the page while the native tab view is hidden.
- Bookmark bar (34 px) with bookmark chips, chip context menu, "All bookmarks" button, and
  `Ctrl+Shift+B` toggle.
- Chrome-style three-dot main menu with submenus, a zoom row, a downloads bubble, and
  toasts.

**Internal pages** (shown as `chrome://…` in the address bar, served from the app's own
`rattle://` scheme)

| Address | Page |
|---|---|
| `chrome://newtab/` | Google-style New Tab page: logo, search box, shortcuts, Add shortcut dialog, Gmail/Images links, Google apps grid, Customize Chrome button. |
| `chrome://history/` | History grouped by day, search, delete one, clear all. |
| `chrome://bookmarks/` | Bookmark manager: add, edit, delete, search. |
| `chrome://downloads/` | Downloads with progress, pause/resume/cancel, open, show in folder, remove, clear. |
| `chrome://settings/` | Theme, bookmarks bar, search engine (Google only), startup behaviour, clear browsing data, download folder, reset settings, about. |
| `chrome://extensions/` | Load an unpacked extension, install from a Chrome Web Store link/ID (CRX download + unpack), enable/disable, remove. |
| `chrome://password-manager/` | Encrypted password vault: add/edit/delete/search, reveal/copy, OS-encryption status. |
| `chrome://ai-mode/` | Bring-your-own-key AI chat (Gemini or OpenAI-compatible endpoint), encrypted key storage, suggestions, chat bubbles. |
| `chrome://safe-browsing/` | Safe Browsing warning page with "Back to safety" and "Continue to site (unsafe)". |
| `chrome://version/` | App/Chromium/Electron/Node/V8 versions, user agent, profile path, core status, update check/download, copy version info. |
| Unknown `chrome://host` | "This page isn't available" page. |

**Browsing behaviour**

- Real Chromium rendering, navigation and history per tab (`WebContentsView` tabs).
- Real Chromium downloads through Electron's `will-download`, with records kept in the profile
  and actions wired to the bubble and `chrome://downloads/`. Executable file types are
  quarantined and require a Keep/Discard decision; Discard deletes the temp file.
- Page translation through a translate bubble, with restore-original support.
- Safe Browsing warning for URLs on the local OpenPhish-derived blocklist, with an explicit
  continue bypass; `will-navigate` and server redirects are checked too.
- Find in page (`Ctrl+F`): overlay with match count, next/previous, `Enter`/`Shift+Enter`/`F3`,
  `Escape` to close.
- Bookmarks, history, Chrome-style startup (default **Open the New Tab page**; "Continue where
  you left off" restores up to 24 tabs), a Chrome-style top-right **Restore pages?** prompt when
  a previous session is available after a default New Tab startup (Restore / dismiss, with
  legacy "Continue" profiles migrated once while keeping their saved tabs for Restore), closed-tab
  stack (last 25), and a JSON profile that survives restarts.
- Print, Save page as, View source, View page source in the context menu, docked DevTools (bottom strip, bound to the active tab; removed when that tab is left, closed or discarded),
  full screen, zoom (25 %–500 %, persisted per site), page context menu, copy link, "Search
  Google for …", and "Search image with Google Lens" on images.
- Single-instance behaviour: launching again with a URL opens it in a tab of the running
  window. Command-line switches: URLs, `--incognito`, `--no-session-restore`.

## Quick start (Windows, PowerShell)

Requirements: Windows 10/11 x64, Node.js 26 (verified with v26.15.0), npm. Building the core
additionally needs a Rust toolchain (`cargo`/`rustc`; verified with 1.100.0).

```powershell
cd chrome-clone

# 1. Install dependencies (use npm.cmd: npm.ps1 may be blocked by execution policy)
npm.cmd install

# 2. If node_modules\electron\dist\electron.exe is missing after install, run Electron's
#    own installer. The ambient ELECTRON_RUN_AS_NODE=1 variable on this machine interfered
#    with the normal download step:
node node_modules\electron\install.js

# 3. If ELECTRON_RUN_AS_NODE is set in your shell, clear it for this session.
#    With ELECTRON_RUN_AS_NODE=1, electron.exe runs as plain Node (it printed the Node
#    version instead of the Electron version when checked), and the app will not start.
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

# 4. Start the browser
npm.cmd start
```

`npm.cmd start` launches the app with Electron's user-data directory. To keep a run fully
separate from your saved profile you can pass switches through Electron, for example
`node_modules\electron\dist\electron.exe . --user-data-dir=C:\temp\rattle-profile --no-session-restore`
from `chrome-clone`.

### Scripts

Run these from `chrome-clone/`.

| Command | What it does |
|---|---|
| `npm.cmd start` | Starts Rattle Chrome (`electron .`). |
| `npm.cmd test` | Node test runner across the unit, parity, CRX store, password vault, translate, safety, update-service, AI-service, Chrome-import, Chrome-sync and declarativeNetRequest suites: **110 tests** (all passing), including resolver/URL/store tests, Google account response parsing, JS ↔ core parity, CRX header/ZIP parsing and installs, vault encryption/CRUD, translate parsing, Safe Browsing/download classification, version comparison/download hash verification, AI request/response handling, Google Chrome bookmark/extension import, live two-way Chrome bookmark/extension mirroring (edits, moves, deletions, pending writes, checksum, toggles/removals), and DNR URL-filter/regex/domain/resource-type/redirect/upgrade/precedence compiler tests. Parity tests skip themselves if `rattle-core/bin/rattle-browser-core.exe` is missing. |
| `npm.cmd smoke` | End-to-end test. Launches the real Electron app with a throw-away profile (`test/.smoke-profile`) and isolated Chrome-data directory, plus a local HTTP test site (including local mock endpoints for Translate, AI, updates and permissions), drives the shell and tabs over the Chrome DevTools Protocol, asserts on the results (**54 checks**, including all new capabilities and a seeded MV3 extension whose static and dynamic DNR block rules must stop matching scripts), and saves screenshots to `test-output/`. See [`docs/chrome-ui-reverse-engineering.md`](docs/chrome-ui-reverse-engineering.md#7-testing-strategy). |
| `npm.cmd run sync-rattle` | Regenerates `rattle-core/rattle/src/lib.rt` and `main.rt` from the canonical `rattle-core/src/core.rs` and `main.rs` (regions between the `// <rattle-sync:begin>` / `// <rattle-sync:end>` markers). `node scripts/sync-rattle.mjs --check` fails if the generated files are stale. |
| `npm.cmd run package` | Packages a Windows x64 build into `chrome-clone/dist/Rattle Chrome-win32-x64/` with `@electron/packager` (a dev dependency installed by `npm.cmd install`): asar archive, `assets/icon.ico`, the Castlabs ECS runtime from `vendor/ecs` (`--electron-version=45.5.0+wvcus --electron-zip-dir=./vendor/ecs`), and the core binary copied to `resources/rattle-browser-core.exe` (`--extra-resource=../rattle-core/bin/rattle-browser-core.exe`); `test/`, `test-output/`, `dist/`, `vendor/` and `scripts/` are excluded from the app. `npm.cmd install` runs `scripts/use-ecs-runtime.mjs` (also `postinstall`) to install the same vendored ECS runtime into `node_modules/electron/dist` for `npm.cmd start`/`npm.cmd smoke`. The automated tests run against the development entry point; the packaged `Rattle Chrome.exe` was also launched manually with the real profile, confirmed its bundled core binary, and verified Widevine EME on `netflix.com`. |
| `npm.cmd run sign` | Runs the Castlabs EVS client (`scripts/evs-sign.mjs`) on `dist/Rattle Chrome-win32-x64/` to add the production VMP signature Netflix playback requires. Requires the free `castlabs-evs` Python package and a signed-up EVS account (`python -m castlabs_evs.account signup`; e-mail confirmation required). Re-run after every `npm.cmd run package`. |

## Rattle core status

| | |
|---|---|
| What it does | `resolve_input(&str) -> Resolution`: trims omnibox text and classifies it as `url`, `search` or `internal`, producing the target URL, the display URL and the search query. |
| Where it lives | Canonical source: [`rattle-core/src/core.rs`](rattle-core/src/core.rs) and [`rattle-core/src/main.rs`](rattle-core/src/main.rs). Generated Rattle-dialect mirror: [`rattle-core/rattle/src/lib.rt`](rattle-core/rattle/src/lib.rt), [`rattle-core/rattle/src/main.rt`](rattle-core/rattle/src/main.rt). |
| How it was built | `cargo build --release` with **rustc as a stand-in** for the Rattle compiler. It has **not** been compiled or proof-checked by the real anthropics/rattle toolchain. |
| How the app uses it | The Electron main process runs `rattle-browser-core.exe resolve "<text>"` for each address-bar resolution (1.5 s timeout) and falls back to the JS twin in [`chrome-clone/src/shared/url.js`](chrome-clone/src/shared/url.js) if the binary is missing, fails, or returns something other than five fields. |
| How it is verified | 8 Rust unit tests (`cargo test`), the CLI `self-test`, and the parity test that compares the binary with the JS twin on 46 shared inputs, exercises the `batch` protocol, and runs the production TSV parser (`src/shared/core-protocol.js`). At runtime the main process also compares every core resolution with the JS twin and warns on a mismatch. |
| Real Rattle path | Building the real compiler and a Rattle crate from these sources is documented, step by step and with caveats, in [`rattle-core/README.md`](rattle-core/README.md#building-with-the-real-rattle-toolchain). Nothing in that path has been executed here. |

Rebuilding the core binary from source (from `rattle-core/`):

```powershell
cargo test
cargo build --release
Copy-Item target\release\rattle-browser-core.exe bin\rattle-browser-core.exe -Force
.\bin\rattle-browser-core.exe self-test   # prints: ok
```

After editing `core.rs` or `main.rs`, refresh the Rattle-dialect mirror from
`chrome-clone/` with `npm.cmd run sync-rattle`.

## Architecture overview

- **Main process** ([`chrome-clone/src/main/main.js`](chrome-clone/src/main/main.js)) — one
  `BrowserWindowController` per window. Owns tabs, navigation, downloads, find, shortcuts,
  menus, themes, IPC and persistence. Calls the core binary and serves the `rattle://`
  scheme.
- **Shell renderer** ([`chrome-clone/src/renderer/index.html`](chrome-clone/src/renderer/index.html),
  `app.js`, `styles.css`) — the browser chrome only (tab strip, toolbar, omnibox, bookmarks
  bar, menus, bubbles). Sandboxed, context-isolated; talks to main through the narrow
  `window.browserAPI` bridge exposed by `shell-preload.js`.
- **Tabs** — each tab is a `WebContentsView` with `tab-preload.js`, in the persistent
  partition `persist:rattle-chrome` (or an in-memory `incognito:<window>` partition). The
  main process positions the active tab's view directly below the chrome (40 + 46 + optional
  34 px).
- **Internal pages vs user-facing URLs** — the app's own pages are served from a privileged
  custom scheme, `rattle://<page>/`, from `chrome-clone/src/pages/`, and rendered inside
  ordinary tab views. The shell and the omnibox show them as `chrome://<page>/`; conversion
  happens in `toDisplayUrl` / `toTargetUrl` / `normalizeForLoad`. Exact state/URL
  assumptions in Chromium itself never see `chrome://`.
- **Preloads** ([`chrome-clone/src/preload/`](chrome-clone/src/preload/)) —
  `shell-preload.js` (`window.browserAPI`), `tab-preload.js` (`window.chromeClone`, exposed
  only on `rattle:` pages), `find-preload.js` (`window.findbar`).
- **Find overlay** — a separate small `WebContentsView` loading `src/renderer/find.html`,
  placed over the page below the toolbar; main drives `webContents.findInPage` and forwards
  `found-in-page` results back to it.
- **Popups above native tabs** — a native `WebContentsView` always paints above the shell's
  HTML, so while any shell popup is open (main menu, omnibox dropdown, downloads bubble, tab
  search, tab context menu) the renderer calls `browserAPI.setOverlay(true)`. Main captures the
  active page with `capturePage()`, removes the tab view (and find overlay view) from the
  window, and returns a PNG data URL that the shell displays under the popup. Closing the popup
  re-attaches the views and re-runs layout.
- **Store** ([`chrome-clone/src/main/store.js`](chrome-clone/src/main/store.js)) — a JSON
  file at `<userData>/profile.json` holding settings, bookmarks, history, downloads,
  extension records, shortcuts, the favicon cache, per-site zoom levels, AI provider config,
  the signed-in Google account summary (name/email/avatar URL — no tokens or passwords),
  bookmark/extension sync metadata and tombstones, and the last session. Debounced atomic
  writes (temp file + rename); a corrupt file falls back to defaults. Separate files:
  `<userData>/passwords.enc` (OS-encrypted vault), `<userData>/ai-key.enc` (OS-encrypted AI
  key, when available), `<userData>/threat-list.json` (Safe Browsing feed cache), and
  `<userData>/extensions/<id>/` (store-installed and synced extensions).
- **Feature modules** under `chrome-clone/src/main/`: `crx.js` (Chrome Web Store CRX
  download/parse/extract/install), `password-vault.js` (encrypted vault), `translate.js`
  (page translation), `safety.js` (blocklist + dangerous download classification),
  `ai-service.js` (Gemini / OpenAI-compatible chat), `update-service.js` (update feed check
  and verified download), `google-account.js` (Google ListAccounts response parsing and
  account sanitising), `extension-files.js` (safe extension-folder copying with size/file
  limits), `chrome-import.js` (reading bookmarks/extensions from an installed Google Chrome
  profile), `chrome-sync.js` (live two-way mirror with Chrome: bookmark
  edits/moves/deletions, pending write-back with valid Chromium bookmark checksum, extension
  install/toggle/update/removal mirroring). The old shared-folder/OneDrive sync module was
  removed.

The full data flows (omnibox, tab navigation, state broadcast, internal pages, downloads,
find, persistence) are described in [`docs/architecture.md`](docs/architecture.md).

## Limitations

### Honest remaining limits

- **Bookmarks and extensions sync directly with your installed Google Chrome profile — there is no OneDrive/shared-folder sync and no Google proprietary sync backend** — sign-in opens the real Google page, detects the account and supports sign-out. Sync reads and mirrors the local Chrome profile every 3 seconds: Chrome bookmark adds/edits/moves/deletions and extension installs/toggles/updates/removals propagate into Rattle Chrome (for example removing an extension in Chrome removes it here too), and Rattle bookmark edits/deletions are written back to Chrome's `AccountBookmarks`/`Bookmarks` with a valid Chromium checksum once no Chrome window is open. Extensions installed only in Rattle Chrome stay in Rattle and are not injected into Chrome's protected extension preferences. Other devices receive Chrome data only through Chrome's own sync; extension files are copied up to 512 MB / 25000 files per extension; profile data other than bookmarks and extensions (history, passwords, settings, open tabs) is not synced.
- **Cast device discovery/streaming is still not implemented.**
- **AI Mode is not Google’s AI Mode** — it is bring-your-own-key Gemini/OpenAI-compatible chat with no bundled key or live Google search grounding.
- **Chrome Web Store installs are limited by Electron’s extension runtime and CRX signatures are not verified.** Live store download was not exercised in automated tests; offline CRX tests and the invalid-ID UI path are covered.
- **Safe Browsing is a local OpenPhish blocklist**, not Google’s Safe Browsing API, and download protection classifies by executable extension rather than scanning contents.
- **Update service has no hosted server**; it checks a configured feed and downloads the installer for manual running.
- **Translate and favicon fetching depend on network access**, and Translate handles visible text nodes rather than shadow DOM/iframes.
- **`profile.json` remains plaintext**; only the password vault and AI key are encrypted. Whole-profile encryption is not implemented.
- The Rattle core still uses `rustc` as a stand-in and Chromium is provided through Electron, as documented.

The same list is shown in the app on `chrome://version/` under **Honest remaining limits**.
Per-pass measurements and the explicit limits of the **"10x" optimization goal** are documented
in [Optimization pass 5 — measured results and "10x" honesty](#optimization-pass-5--measured-results-and-10x-honesty)
and [Site compatibility notes (Amazon sign-in)](#site-compatibility-notes-amazon-sign-in) above.

**Rattle**

- Rattle-dialect sources were not compiled by Rattle; `rustc` built the binary. The `.rt`
  mirror may need adaptation for Rattle's preview standard library (details in
  [`rattle-core/README.md`](rattle-core/README.md)).
- Only omnibox resolution is written in Rattle-dialect code. Everything else is
  JavaScript/Electron.

**Chrome features that are absent or only approximated**

- **Google account sign-in works; Google's own sync service does not.** Sign in opens the
  real Google account page from Settings (after fixing the Electron identity leak that made
  Google reject the browser), detects the signed-in account via Google's ListAccounts cookie
  endpoint, shows name/email/avatar in the profile avatar, menu and Settings, and signs out by
  clearing Google cookies. Bookmarks and extensions sync directly with the installed Google
  Chrome profile (`chrome-sync.js`, polled every 3 seconds); there is no OneDrive/shared-folder
  sync and no Google proprietary sync protocol. Chrome-side edits/deletions/toggles propagate
  to Rattle Chrome, Rattle bookmark edits/deletions are written back to Chrome when no Chrome
  window is open, and extension installs made only in Rattle Chrome are not injected into
  Chrome. Full profile migration and profile switching are not implemented.
- **AI Mode is bring-your-own-key, not Google's AI Mode.** It calls the Gemini API or an
  OpenAI-compatible endpoint configured by the user; it has no live Google search grounding
  and no bundled key.
- **Chrome Web Store installs work through Electron's extension runtime, not Chrome's full
  extension system.** The CRX header is parsed only to locate the ZIP payload — its signature
  is not verified. Installed extensions are limited to the APIs Electron supports; Rattle adds
  a main-process bridge for `tabs`, `windows`, `downloads`, `scripting`, `storage.session` and
  `alarms`, but `debugger`, offscreen documents, identity OAuth and filtering-log streams
  remain partial. Some store extensions will not run. See
  [`docs/extensions-store.md`](docs/extensions-store.md).
- **Ad blockers are enforced by Rattle Chrome's own main-process declarativeNetRequest engine.**
  Static/dynamic/session `block`, `allow`, `allowAllRequests`, `redirect`, `upgradeScheme` and
  `modifyHeaders` rules are supported; header modifications apply to document/sub-frame
  requests and responses, and tab-id-scoped rules are not applied.
  Filter lists compile incrementally after extension restore, and the compiled AdGuard +
  Ad Block Ghost rulesets cost about 80 MB of main-process private memory on the test profile
  (roughly 0.2 ms per checked request on top of normal network handling).
- **Translate** uses the public Google Translate web endpoint (`translate.googleapis.com`);
  it translates visible text nodes (up to 80 per pass), not shadow DOM/iframes/canvas, and
  depends on network access. Tests use a local mock endpoint.
- **Password Manager** encrypts the vault with Electron `safeStorage` (Windows DPAPI) when
  available; if OS encryption is unavailable it warns and falls back to base64-wrapped JSON.
  There is no password generation, breach check, autofill or import.
- **Safe Browsing** uses a local blocklist refreshed from the public OpenPhish feed — not
  Google's Safe Browsing API and not a full reputation service. Download protection only
  prompts on executable file extensions; it does not scan file contents. If the blocklist
  cannot refresh, the last cached list is used.
- **Update service** has no hosted update server. It checks a JSON feed configured with
  `settings.updateFeed` or `RATTLE_UPDATE_FEED`, verifies SHA-256 when provided, and downloads
  the file; installing the update still requires running the downloaded installer.
- **Google Lens** opens `lens.google.com/uploadbyurl` in a tab for an image URL from the page
  context menu; there is no in-browser Lens crop/selection UI.
- **Cast device discovery is not implemented.** No Cast SDK device list or streaming.
- Autofill/payment methods, Reading list, QR-code sharing, "Create shortcut" and "Tabs from
  other devices" remain absent; several are disabled menu entries.
- "Clear browsing data" clears history, cache and site data for the normal profile partition
  at once; there is no time-range or per-category dialog.

**Fidelity gaps**

- Internal pages (`chrome://history`, `settings`, `downloads`, …) are original imitations of
  Chrome's layout, not Chrome's WebUI; their content and some interactions differ.
- Tabs now compress progressively down to 46 px before the strip scrolls, like Chrome, but
  the exact easing/animation timing is simplified.
- The tab-search popover, downloads bubble, site-information popover, context menus, main
  menu, translate bubble and permission chip contain a subset of Chrome's entries/states and
  are not pixel-matched in every state.
- Error pages (`rattle://error/`) are simplified and show Chromium's error code and
  description rather than Chrome's full per-error illustrations and advice.
- Print uses the system print dialog through Electron (`webContents.print`), not Chrome's
  in-window print preview. "Save page as…" saves via `webContents.downloadURL` rather than
  Chrome's save-page format chooser.
- Zoom is persisted per origin (http/https and `file://`) in `profile.json`; Incognito keeps it
  in memory only. Chrome's zoom UI and per-origin defaults are otherwise similar.
- DevTools open docked inside the window (bottom strip) via Inspect, F12/Ctrl+Shift+I, Ctrl+Shift+J, Ctrl+Shift+C and window:devtools; the strip is removed when the bound tab is left, closed or discarded.
- Window caption buttons come from Windows through Electron's title-bar overlay
  (Windows-only); window corner rounding and shadow are the system's.
- The user agent, Client Hints and `navigator.userAgentData` present
  `Google Chrome/<runtime Chromium version>` (currently `156.0.8078.109`) with no Electron
  token; all high-entropy hints and preload-time JS values are kept consistent with that
  version. The UI itself is still measured against Chrome 159.0.8154.108.
- `file:` and `view-source:` URLs are passed to Chromium; they are not exercised by the
  automated tests.

## Privacy and safety notes

- **Your real Chrome profile is read only for the bookmark/extension mirror.** Rattle Chrome
  has its own Electron user-data directory and its own Chromium partition
  (`persist:rattle-chrome`). For live sync it reads the installed Google Chrome profile's
  `AccountBookmarks`/`Bookmarks` and `Secure Preferences` plus extension folders; it writes
  only Chrome's bookmark file (with a backup kept in
  `<userData>/chrome-sync-backups/`) when Rattle bookmark changes are written back and no
  Chrome window is open. It never reads Chrome passwords/history/cookies, and it does not
  modify `%LOCALAPPDATA%\Google\Chrome` during automated tests (`RATTLE_CHROME_DATA_DIR` points
  at throw-away fixtures). The `.reference/chrome-profile` and
  `.reference/chrome-light-profile` folders are throw-away profiles created for the reference
  screenshots.
- **What is stored locally:** `<userData>/profile.json` in plain JSON — settings, bookmarks,
  history (up to 5,000 entries), downloads list with file paths, extension records, New Tab
  shortcuts, the favicon cache (`data:` image URLs keyed by host), per-site zoom levels, AI
  provider/endpoint/model (no key), and the last session (tabs, active index, up to 25 closed
  tabs). Cookies, cache and site storage live in Chromium's partition inside the same
  user-data directory; persistent cookie changes are flushed on a gentle coalesced cadence
  (at most once per 15 s) and storage/cookies are awaited during app quit so sign-in sessions
  (Netflix, Google, etc.) survive restarts, and
  the package/sign/relaunch script closes the app gracefully before signing. `profile.json`
  itself is not encrypted. Passwords live separately in
  `<userData>/passwords.enc` and the AI API key in `<userData>/ai-key.enc`, both encrypted with
  Electron `safeStorage` when OS encryption is available (Windows DPAPI here); the vault falls
  back with a visible warning if encryption is unavailable. The Safe Browsing feed cache is
  `<userData>/threat-list.json`.
- **Incognito** windows use an in-memory partition and do not write history, session or
  download records to the profile. Files downloaded in an Incognito window are still written
  to disk (to the download folder) and remain there.
- **Network requests made by the app itself (not by the pages you visit):**
  - Google Suggest (`https://suggestqueries.google.com/complete/search`) while typing in the
    omnibox, when the input resolves to a search and the network answers within 1.4 s.
  - **Favicons** are fetched directly from the site (`<origin>/favicon.ico` or the page's
    `<link rel="icon">`) and Chrome's local `Favicons` database is imported for bookmarks;
    icons are cached as `data:` URLs in `profile.json`; tabs, bookmarks, History and New Tab
    shortcuts fall back to deterministic offline coloured initial tiles when no icon is
    cached. No third-party favicon service is contacted.
  - **Translate** sends the page's visible text nodes to
    `https://translate.googleapis.com/translate_a/single` (overridable with
    `RATTLE_TRANSLATE_ENDPOINT`) only when the user clicks Translate.
  - **Safe Browsing** refreshes the local blocklist from `https://openphish.com/feed.txt`
    when the cache is older than 12 hours (disable with `RATTLE_DISABLE_THREAT_FEED=1`). The
    URLs you visit are checked locally and are not sent to a reputation service.
  - **AI Mode** sends chat messages only to the provider/endpoint the user configured
    (Google Gemini by default, or an OpenAI-compatible endpoint).
  - **Update check** contacts the configured `settings.updateFeed` / `RATTLE_UPDATE_FEED`
    only when the user clicks "Check for updates".
  - **Chrome Web Store installs** contact `clients2.google.com/service/update2/crx` only when
    the user submits a store link/ID on `chrome://extensions/`.
  - New Tab's Gmail, Images and Google-apps links simply navigate to Google sites.
- **Downloads** are saved to the configured folder (default: the OS Downloads folder) with
  automatic name de-duplication. Executable file types (`.exe`, `.msi`, `.bat`, `.ps1`,
  `.vbs`, `.jar`, `.apk`, etc.) are written to `<userData>/quarantine/` first and require a
  Keep/Discard decision in the browser chrome; Discard deletes the file, Keep moves it to the
  final Downloads path. Non-executable files save directly. "Clear browsing data" does not
  delete files that were downloaded.
- **Permissions:** only `fullscreen` and `clipboard-sanitized-write` are granted silently.
  Camera/microphone, notifications, pointer lock, idle detection, speaker selection,
  geolocation, MIDI, clipboard read, display capture and similar requests show an in-browser
  Chrome-style permission chip (origin + action, Block/Allow) painted above a snapshot of the
  page; the answer is remembered for that origin, permission and session only. Requests for
  other permissions are denied. There is still no persistent per-site permission manager; the
  site-information popover only links to Settings.
- **Extension installs:** CRX signatures are not verified; the header is parsed to find the
  ZIP payload. Only install extensions you trust, from sources you trust.
- **Navigation limits:** remote web content can open `http(s):` tabs, but `rattle:` and
  `file:` URLs can only be opened by pages that are themselves local (`rattle:`/`file:`).
  Renderer-initiated navigations (`will-navigate`) to other schemes are blocked.
- **Process isolation:** the shell window and every tab run with `contextIsolation: true`,
  `sandbox: true`, `nodeIntegration: false`; the shell preload exposes only six IPC
  functions (`ready`, `command`, `suggest`, `setOverlay`, `onState`, `onCommand`), and the tab
  preload exposes its bridge only to `rattle:` pages. Internal pages ship
  Content-Security-Policy meta tags. The `rattle://` handler resolves files by base name
  inside `src/pages` and `assets` only.
- **Not a hardened browser:** treat this as a prototype. Safe Browsing is a local OpenPhish
  blocklist (not Google's service), dangerous downloads are classified by file extension
  rather than scanned, there is no certificate pinning beyond Chromium's defaults, CRX
  signatures are not checked, and `profile.json` is unencrypted (passwords and the AI key are
  encrypted separately). Do not use it for sensitive browsing.

## Project layout

```
.
├── README.md                      this file
├── docs/
│   ├── architecture.md            data flows and IPC
│   ├── chrome-ui-reverse-engineering.md   how Chrome 159 was measured and how close the clone is
│   ├── qa-audit.md                independent static QA/security audit and remediation status
│   ├── extensions-store.md        Chrome Web Store CRX install design, limits and tests
│   └── screenshots/               18 captures from the running app (01-newtab-dark.png … 18-permission-chip-dark.png)
├── chrome-clone/                  the Electron browser
│   ├── package.json               scripts and devDependencies (electron wrapper + vendored ECS 45.5.0+wvcus runtime, @electron/packager)
│   ├── vendor/ecs/                vendored Castlabs ECS win32-x64 zip (Widevine-capable runtime; excluded from asar)
│   ├── scripts/use-ecs-runtime.mjs installs the vendored ECS runtime into node_modules/electron/dist
│   ├── assets/                    Google logo (light/dark) and Web Store icon used by the New Tab page
│   ├── scripts/sync-rattle.mjs    regenerates the Rattle-dialect mirror from the Rust sources
│   ├── src/
│   │   ├── main/main.js           main process: windows, tabs, IPC, protocol, downloads, find, shortcuts
│   │   ├── main/store.js          JSON profile store
│   │   ├── main/crx.js            Chrome Web Store CRX download/parse/extract/install
│   │   ├── main/password-vault.js OS-encrypted password vault
│   │   ├── main/translate.js      page translation client/parser
│   │   ├── main/safety.js         Safe Browsing blocklist + dangerous download checks
│   │   ├── main/ai-service.js     Gemini / OpenAI-compatible AI Mode client
│   │   ├── main/update-service.js update feed check + verified download
│   │   ├── main/google-account.js Google ListAccounts response parser + account sanitizer
│   │   ├── main/extension-files.js safe extension-folder copy helpers (512 MB / 25000 files)
│   │   ├── main/extension-compat.js extension shims (service-worker/content) + DNR bridge hooks
│   │   ├── main/chrome-import.js  reads bookmarks + user extensions from installed Google Chrome
│   │   ├── main/chrome-sync.js    live two-way Chrome bookmark/extension mirror + checksum write-back
│   │   ├── main/dnr-filter.js     declarativeNetRequest compiler/matcher and redirect resolver
│   │   ├── main/dnr-engine.js     per-extension ruleset loader, SW preload bridge, request enforcement
│   │   ├── shared/url.js          JS twin of the core resolver + chrome:// URL helpers
│   │   ├── shared/core-protocol.js  TSV parser/decoder for the Rattle-dialect core
│   │   ├── shared/protocol.js     IPC channel names
│   │   ├── preload/               shell-preload.js, tab-preload.js, find-preload.js, extension-bridge-preload.js
│   │   ├── renderer/              shell UI: index.html, app.js, styles.css, find.html/js/css
│   │   └── pages/                 internal pages: newtab, history, bookmarks, downloads, settings,
│   │                              extensions, passwords, ai-mode, safe-browsing, version, error,
│   │                              unknown (+ shared pages.css / pages-common.js)
│   ├── test/
│   │   ├── unit.test.js           resolver, core protocol, URL helpers and Store unit tests
│   │   ├── rattle-parity.test.js  JS ↔ core binary parity and batch protocol
│   │   ├── crx.test.js            CRX parsing/extraction/install tests (25)
│   │   ├── password-vault.test.js encrypted vault tests (24)
│   │   ├── translate.test.js      translate URL/response/restore tests
│   │   ├── safety.test.js         blocklist + dangerous filename tests
│   │   ├── update-service.test.js update feed + SHA-256 download tests
│   │   ├── ai-service.test.js     Gemini/OpenAI request + response tests
│   │   ├── chrome-import.test.js  Chrome bookmark/extension import parsing and copy/load tests
│   │   ├── chrome-sync.test.js    live Chrome mirror, pending write-back and extension toggle/removal tests
│   │   ├── dnr.test.js            declarativeNetRequest compiler/matcher and precedence tests
│   │   ├── smoke.mjs              end-to-end CDP test of the real app (54 checks, incl. DNR blocking)
│   │   ├── capture-screenshots.mjs / capture-window.ps1   regenerates docs/screenshots/
│   │   └── cdp-client.mjs         minimal Chrome DevTools Protocol client
│   ├── test-output/               screenshots and logs written by the smoke test (generated)
│   └── dist/                      packaged Windows build from `npm.cmd run package` (generated)
├── rattle-core/                   the Rattle-dialect omnibox core (see its README)
│   ├── README.md                  core details, CLI protocol, Cargo build, real-Rattle path
│   ├── Cargo.toml, Cargo.lock     cargo package "rattle-browser-core"
│   ├── src/core.rs, src/main.rs   canonical Rust source and CLI
│   ├── rattle/src/lib.rt, main.rt generated Rattle-dialect mirror (not compiled by Rattle)
│   └── bin/rattle-browser-core.exe  built binary used by the app (rustc stand-in build)
├── .reference/                    reference Chrome 159 captures and throw-away Chrome profiles (not used at runtime)
└── .gitignore                     ignores node_modules, dist, test-output, test profiles and Cargo target
```

## Documentation

- [`docs/chrome-ui-reverse-engineering.md`](docs/chrome-ui-reverse-engineering.md) — methodology,
  measured Chrome 159 values vs. the clone, UI feature matrix, keyboard shortcuts, security
  model, testing strategy, gaps.
- [`docs/architecture.md`](docs/architecture.md) — process/view model, IPC channels, and data
  flows for omnibox resolution, tabs, internal pages, downloads, find and persistence.
- [`docs/qa-audit.md`](docs/qa-audit.md) — independent static QA and security audit, plus the
  remediation status of each finding and the new-feature hardening notes.
- [`docs/extensions-store.md`](docs/extensions-store.md) — Chrome Web Store CRX install flow,
  supported limits and test coverage.
- [`rattle-core/README.md`](rattle-core/README.md) — the core resolver, its CLI protocol, how
  the app calls it, the Cargo stand-in build, and what a real Rattle build would require.

## Pass 24 — blocker cosmetic filtering verified end-to-end

AdGuard cosmetic filtering now works in Rattle Chrome675: with the content-shim
fixes in `b74bfa2` (shim prepended to `scripting.executeScript` file injections,
guaranteed `runtime.onMessage`, `sender.tab` resolution in the service-worker
shim, navigation re-emit), AdGuard's engine returns cosmetic data and applies
it on real hostnames — verified against a local test page served as `lvh.me`:
generic native selectors (`.adace-popup-detector`, `.ad-space`) hide via
`scripting.insertCSS`, and ext CSS rules (`#adbd.overdiv`) hide via the in-page
content script. Note AdGuard's engine returns no cosmetic rules for bare IP
hosts (e.g. `127.0.0.1`), matching upstream behaviour; network/DNR blocking and
generic hiding were already covered by smoke test 15.

## Pass 25 — per-tab navigation history survives restore/reopen

Session persistence now stores each tab's back/forward stack (capped at 40
lightweight URL/title entries, sanitized in `store.saveSession`) alongside its
URL. Restored tabs (Continue startup and the Restore-pages prompt) and tabs
reopened with Ctrl+Shift+T recreate the stack via
`webContents.navigationHistory.restore()` when first materialized, falling back
to a plain load of the current URL on any failure — matching Chrome, where a
restored tab keeps working Back/Forward buttons instead of starting with an
empty history. Verified with a two-page probe (A→B, quit, restore, Back lands
on A), unit tests (122/122, history passthrough in the session test) and smoke
(58/58).
