# Architecture

Rattle Chrome runs on Castlabs' Electron for Content Security (ECS) 45.5.0+wvcus, an
Electron 45 fork with Widevine CDM component support (stock Electron 45.8.2 is API-compatible
but cannot load Widevine). Everything that draws pixels in a web page comes from ECS's bundled
Chromium; everything Chrome-specific (window chrome, tabs, omnibox, internal pages, profile
data) is implemented in the files listed below.

| Concern | File(s) |
|---|---|
| Main process: windows, tabs, navigation, downloads, find, shortcuts, menus, protocol, IPC | `chrome-clone/src/main/main.js` |
| JSON profile store | `chrome-clone/src/main/store.js` |
| Chrome Web Store CRX download/parse/extract/install | `chrome-clone/src/main/crx.js` |
| OS-encrypted password vault | `chrome-clone/src/main/password-vault.js` |
| Page translation client/parser | `chrome-clone/src/main/translate.js` |
| Safe Browsing blocklist + dangerous download classification | `chrome-clone/src/main/safety.js` |
| AI Mode provider client (Gemini / OpenAI-compatible) | `chrome-clone/src/main/ai-service.js` |
| Update feed check + SHA-256 verified download | `chrome-clone/src/main/update-service.js` |
| Google account ListAccounts response parser + account sanitizer | `chrome-clone/src/main/google-account.js` |
| Safe extension-folder copying (size/file limits) | `chrome-clone/src/main/extension-files.js` |
| Extension compatibility shims + DNR bridge hooks | `chrome-clone/src/main/extension-compat.js` |
| Extension declarativeNetRequest compiler/matcher | `chrome-clone/src/main/dnr-filter.js`, `chrome-clone/src/main/dnr-engine.js` |
| Service-worker preload bridge for runtime DNR state | `chrome-clone/src/preload/extension-bridge-preload.js` |
| Live two-way bookmark + extension mirror with installed Google Chrome | `chrome-clone/src/main/chrome-sync.js` (uses `chrome-import.js`) |
| Omnibox resolver (JS twin) and `chrome://` URL helpers | `chrome-clone/src/shared/url.js` |
| TSV decoder for the Rattle-dialect core | `chrome-clone/src/shared/core-protocol.js` |
| IPC channel names | `chrome-clone/src/shared/protocol.js` |
| Sandboxed preloads | `chrome-clone/src/preload/{shell,tab,find}-preload.js` |
| Shell renderer (browser chrome UI) | `chrome-clone/src/renderer/{index.html,app.js,styles.css}` |
| Find overlay | `chrome-clone/src/renderer/{find.html,find.js,find.css}` |
| Internal pages | `chrome-clone/src/pages/*` |
| Rattle-dialect omnibox core | `rattle-core/src/{core.rs,main.rs}` → `rattle-core/bin/rattle-browser-core.exe` |

## Process and view model

```
┌────────────────────────────── Electron main process ──────────────────────────────┐
│ main.js                                                                            │
│                                                                                    │
│  BrowserWindowController (one per window)                                          │
│   ├─ BrowserWindow  "shell"                                                        │
│   │    └─ webContents: src/renderer/index.html  + shell-preload.js                 │
│   │         window.browserAPI: ready / command / suggest / setOverlay / onState / onCommand │
│   ├─ tabs: Map<tabId, Tab>                                                         │
│   │    └─ WebContentsView + webContents + tab-preload.js                           │
│   │         window.chromeClone (only when location.protocol === 'rattle:')         │
│   ├─ findView: WebContentsView (lazy) src/renderer/find.html + find-preload.js     │
│   └─ download bookkeeping, closed-tab stack, session-save timers                   │
│                                                                                    │
│  Store  <userData>/profile.json        core binary  rattle-core/bin/…exe (sync)    │
└────────────────────────────────────────────────────────────────────────────────────┘
```

- **Shell window.** `BrowserWindow` with `titleBarStyle: 'hidden'` and `titleBarOverlay`
  (Windows draws the minimize/maximize/close buttons in the strip color; the shell reserves
  138 px on the right with `.titlebar-reserve`). It loads `src/renderer/index.html` with
  `shell-preload.js`, `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
  The shell never renders web content; it only renders the browser chrome.
- **Tabs.** Each live tab owns a `WebContentsView` created with `tab-preload.js`,
  `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`,
  `spellcheck: false`. Normal windows share the persistent partition `persist:rattle-chrome`;
  each Incognito window gets an in-memory partition `incognito:<windowId>`. Tabs restored from
  the saved session start as metadata-only entries (`view: null, wc: null, discarded: true`) and
  `ensureTabView()` mounts a `WebContentsView` the first time the tab is activated. A tab strip
  entry therefore survives without a renderer process.
- **Memory Saver.** `maybeDiscardBackgroundTabs()` runs on a timer (20 s default). It discards
  background tabs that have been idle for at least 2 minutes, and when the sum of
  `app.getAppMetrics()` private bytes exceeds the soft budget it discards older idle background
  tabs (at most two per sweep, never the active, audible, error-page or Safe Browsing tab, and
  never while find is open). Since pass 20 the soft budget is adaptive: `8%` of `os.totalmem()`,
  floored at 640 MB and capped at 1.5 GB (1.5 GB on a 32 GB machine; the old fixed 560 MB cap
  caused constant background-tab discard/reload churn). Pressure eviction also requires 30 s of
  inactivity instead of 10 s. Before `wc.close()`, up to 40 navigation-history entries
  (URL + title only; `pageState` blobs are dropped) are saved on `tab.discardedHistory`;
  activating the tab calls `navigationHistory.restore()` (falling back to `loadURL()`), so
  back/forward state survives sleeping. The constants and env overrides are
  `TAB_DISCARD_IDLE_MS` (`RATTLE_TAB_DISCARD_MS`), `TAB_MEMORY_SWEEP_MS`
  (`RATTLE_MEMORY_SWEEP_MS`) and `TAB_MEMORY_PRESSURE_BYTES` (`RATTLE_TAB_MEMORY_LIMIT_MB`).
  All tab operations null-check `tab.wc`/`tab.view` so a sleeping or lazily restored tab can be
  closed, bookmarked, reordered or saved without touching a destroyed WebContents.
- **Layout.** The main process positions the active tab's view with `setBounds` below the
  chrome: `40` (tab strip) + `46` (toolbar) + `34` when the bookmarks bar is shown
  (`TAB_STRIP_HEIGHT`, `TOOLBAR_HEIGHT`, `BOOKMARKS_BAR_HEIGHT` in `main.js`). Only the active
  tab's view is attached to `win.contentView`; switching tabs removes the previous child view
  and adds the new one. The find overlay is added as another child view above the page. While
  a shell popup is open, the active tab view (and find view) is temporarily detached and the
  shell paints a captured snapshot instead (see "Shell popup overlay").
- **Tab registry.** `tabRegistry: webContents.id → { controller, tab }` lets IPC handlers map
  a sender to its window and tab without trusting anything the renderer sends.

## Startup

1. `app.setName('Rattle Chrome')`, single-instance lock; a second launch forwards URLs to the
   first instance (`second-instance`), which opens them in tabs of the focused window.
2. `app.whenReady()`: create `Store` at `app.getPath('userData')/profile.json`, create and
   load `PasswordVault` (`<userData>/passwords.enc`, Electron `safeStorage` crypto box), load
   AI settings/key (`ai-key.enc`), load the Safe Browsing list (`threat-list.json`), purge
   `<userData>/quarantine/`, locate the core executable (`getCoreExecutable`), register IPC
   handlers, configure sessions (`ensureSession`), decide startup URLs/restore mode,
   warm networking (preconnect the active restored/CLI target and, when a system proxy/PAC
   may be used, kick off `resolveProxy`), subscribe to `nativeTheme` changes, and schedule
   `registerUserTasks` (1.2 s), Chrome sync + watcher + account refresh (2.6 s, after
   extension restore), `prewarmFavicons()` (3.4 s) and `refreshThreatListIfStale()` (3.9 s,
   OpenPhish; disabled by `RATTLE_DISABLE_THREAT_FEED=1`). On Windows, a direct-connection
   registry check adds `--no-proxy-server` before `whenReady` unless an explicit proxy,
   `AutoConfigURL` (PAC) or proxy environment variable is present, avoiding Chromium's
   ~0.9 s WPAD lookup before the first HTTP request; a direct result is cached for 30 minutes
   in `<userData>/network-direct-cache.json` so repeated launches skip the `reg.exe` spawn.
   Feature modules not needed for the first window (`translate`, `crx`, `update-service`,
   `chrome-import`, `chrome-sync`, `extension-compat`) are `require`d lazily on first use.
   Extension restoration starts 60 ms after
   the first window is created, so loading large extension folders does not delay the first
   page request.
3. Decide the first window: `--incognito` forces an Incognito window; URL arguments (http,
   https, `chrome://`, `www.`) suppress session restore and become tabs; `--no-session-restore`
   suppresses restore.
4. `BrowserWindowController` loads `index.html` and starts `bootstrapTabs()` in a microtask
   at the same time, so the active tab/view and its navigation overlap shell HTML/CSS/JS
   loading. Commands sent to the shell before `did-finish-load` (such as the initial
   `ui:focus-omnibox`) are queued and flushed once the shell is ready, and the first
   `shell:state` is sent immediately. `bootstrapTabs()` either restores the saved session
   (when `startup === 'continue'` and `restoreTabs` is true, up to 24 tabs with pinned flags
   and active index) or opens one `rattle://newtab/` tab focused on the omnibox. In the default
   New Tab case, if the previous session still has restorable http(s) tabs they are held in
   `this.restorableSession` (up to 24, with favicons) and `shellState()` reports
   `canRestoreTabs`/`restoreTabsCount`; the shell shows a top-right Chrome-style **Restore
   pages?** card ("Chrome didn't shut down correctly." / Restore button). `session:restore`
   replaces the untouched startup New Tab with metadata-only restored tabs, and
   `session:restore-dismiss` discards the candidate. While the sole tab is the untouched
   startup New Tab, `persistSessionNow()` does not overwrite the saved session, and
   `session.closed` is still copied into the closed-tab stack. Legacy profiles with
   `startup === 'continue'` are migrated once in `Store.load()` to default New Tab +
   `restoreTabs: false` (`startupMigrated: true`) while keeping their saved session for the
   prompt; an explicit later Continue choice still restores directly. Legacy Continue restored
   tabs are metadata-only (`fromSession: true`), and only the active restored tab mounts a
   `WebContentsView` at startup; the rest stay lazy until clicked. The shell renderer uses
   `v8CacheOptions: 'bypassHeatCheck'`, and duplicate consecutive `shell:state` snapshots are
   suppressed before sending. When a shell popup such as the Restore prompt opens, the active
   view is detached and replaced by a JPEG `capturePage()` snapshot; the snapshot is retried
   for up to ~1.2 s so a freshly created New Tab page has painted its first frame before the
   overlay is shown.
5. The per-request Chrome identity header hook (`onBeforeSendHeaders`) is limited to
   `mainFrame`, `subFrame`, `stylesheet`, `script`, `xhr` and `webSocket` requests; images,
   fonts, media, pings, CSP reports and objects use the natively set User-Agent without a
   main-process callback per resource.

## Protected content (Widevine DRM)

Stock Electron does not ship or load Widevine CDM, which makes DRM pages fail with errors
such as Netflix `M7701-1003`. Rattle Chrome therefore uses the Castlabs ECS runtime
(`vendor/ecs/electron-v45.5.0+wvcus-win32-x64.zip`, extracted into
`node_modules/electron/dist` by `scripts/use-ecs-runtime.mjs` and used by
`npm.cmd run package` via `--electron-version`/`--electron-zip-dir`) and awaits
`components.whenReady()` in the main process. The ECS `components` API uses Chromium's
component updater to download/update the Widevine Content Decryption Module into
`<userData>/WidevineCdm/<version>`.

- `ensureProtectedContentReady()` starts when `app.whenReady()` fires, overlapping other
  startup work. If a Widevine CDM version is already installed under `<userData>/WidevineCdm`
  the first `BrowserWindow` is created without waiting for the component-updater check (which
  continues in the background); only a first-time install waits up to 15 s. Installation/update
  failures and timeouts are logged as warnings and do not block startup.
- Set `RATTLE_DISABLE_WIDEVINE=1` to skip component initialization (the smoke test sets it
  so it stays offline and fast).
- The CDM is not bundled in the repository; first launch needs network access to Google's
  component service. ECS community builds are VMP-signed for **development** only (Castlabs
  README: usable with Widevine UAT or other servers that accept development clients).
  Production services such as Netflix require a **production VMP signature** from Castlabs'
  EVS service; `scripts/evs-sign.mjs` (`npm.cmd run sign`) invokes
  `python -m castlabs_evs.vmp sign-pkg` on the packaged folder for that purpose. Signing
  needs a free EVS account (e-mail-confirmed signup) and must be repeated after each
  repackage because the signature lives in the packaged runtime files.
- Verified on the packaged build with the real profile: on `netflix.com`,
  `navigator.requestMediaKeySystemAccess('com.widevine.alpha', …)` resolves and
  `createMediaKeys()` completes, so the old protected-content error (`M7701-1003`) is gone.
  Starting playback on the development-signed build then produces a Netflix player error
  (`M7111-1957-…`, "session has expired"). Netflix's web bundle handles device-exit player
  errors (`should_reset_device`, `should_exit_device`, `received_soad`) by navigating to
  `/SignOut?lnkctr=mL`, which redirects to `/logout`; that is why a freshly signed-in
  account is immediately redirected back to the login page on a development VMP build.
  Signing the package with EVS is the missing requirement for production Netflix playback.
  As of 2026-12-29 the packaged build is production-VMP signed again: `npm.cmd run sign`
  (`scripts/evs-sign.mjs`) succeeded (single presigned upload, 1296 days left) and
  `python -m castlabs_evs.vmp verify-pkg` reports `Signature is valid: streaming, 1296 days left`.
  Re-sign after every repackage; the `.sig` file lives under gitignored `dist/`.

## Omnibox resolution data flow

```
omnibox Enter / suggestion chosen
        │  window.browserAPI.command({type:'nav:go', input})     (shell → main, shell:command)
        ▼
handleCommand('nav:go') → navigateActiveInput(input)
        ▼
resolveInput(text)                                  main.js
   ├─ synchronous JS twin + async verifyInputWithCore(text): execFile(coreExe, ['resolve', text], {timeout: 1500})
   │      parseCoreOutput() in src/shared/core-protocol.js decodes the 5-field TSV record
   │      → {kind, page, url, displayUrl, query}; only the trailing line break is stripped,
   │      the trailing empty query field is preserved, and \\ \t \n \r escapes are decoded
   │      (returns null on missing binary, non-zero exit, timeout or wrong field count)
   ├─ every successful core result is compared with the JS twin; mismatches are logged once
   │  per input with console.warn
   └─ fallback: urlTools.resolveInput(text)          src/shared/url.js
        ▼
navigateTabResolved(tab, resolution) → navigateTab(tab, resolution.url, resolution.displayUrl)
```

- The resolver returns `kind: 'url' | 'search' | 'internal'`, the real `url` to load, a
  `displayUrl` for the omnibox (search text for searches, `chrome://host/` for internal
  pages), and the search `query`.
- The exact overload rules are tabulated in [`rattle-core/README.md`](../rattle-core/README.md#what-the-core-does);
  the JS twin in `src/shared/url.js` is kept behaviourally identical and is the parity oracle.
- `resolveInput(text)` answers synchronously from the JS twin (or a cached verified core result)
  so navigation is never blocked; `verifyInputWithCore(text)` runs the Rattle-dialect core
  asynchronously, caches successful results (up to 256 entries) and logs mismatches once per input.
- Typing a URL-like or search query in the omnibox preconnects to the target/search-engine origin
  (deduplicated for 60 s) so pressing Enter can reuse an already-warm connection.
- **Suggestions** take a different path: the shell calls
  `browserAPI.suggest(text)` → `ipcMain.handle('shell:suggest')` → `controller.getSuggestions`.
  That returns local `store.searchHistory` (top 5), `store.searchBookmarks` (top 3) and the
  typed search row immediately (the identity resolver runs synchronously using the parity-tested
  JS twin, while new inputs are verified by the Rattle core asynchronously in the background).
  When the resolver classifies the text as a search, the shell then calls
  `browserAPI.remoteSuggest(text)` → `controller.getRemoteSuggestions` to fetch
  `googleSuggest(query)` — an HTTPS request to
  `https://suggestqueries.google.com/complete/search?client=chrome&hl=en&q=…` with a 1.4 s
  timeout and a 64 KB body cap — and merges the returned rows into the already-visible dropdown
  without resetting the selected row. The shell debounces input by 55 ms and drops stale
  responses by sequence number.
- The dropdown is built in `app.js` (`buildSuggestionItems`): a URL row first for URL-like
  input, then up to 6 search suggestions, then history and bookmark rows (deduplicated by
  URL), capped at 10 rows.

## Tab creation and navigation

```
createTab({url, title, activate, pinned, index, focusOmnibox, background, fromSession})
  ├─ normalizeForLoad(url)                         chrome://host → rattle://page/, about:newtab → rattle://newtab/,
  │                                                other schemes → resolveInput(url).url
  ├─ insert metadata into tabs / tabOrder (pinned tabs sort first)
  ├─ fromSession ? (lazy: view = null, wc = null, discarded = true)
  │              : ensureTabView(tab, {initialLoad: true})
  │                  ├─ new WebContentsView({preload: tab-preload.js, partition, …})
  │                  ├─ wireTab(tab)               event listeners (below)
  │                  ├─ Safe Browsing check → showSafetyWarning or wc.loadURL(target)
  │                  └─ restore discardedHistory (≤40 URL/title entries) if present
  └─ activateTab(id) → ensureTabView if sleeping, attach view, layout(), coalesced notifyState()
```

`wireTab` forwards Chromium events into tab state and shell state:

| Event | Effect |
|---|---|
| `did-start-loading`, `did-stop-loading`, `did-start-navigation` (main frame) | `isLoading`, navigation buttons, `notifyState()` |
| `did-navigate` | commit `actualUrl`/`targetUrl`, set display `url` via `toDisplayUrl`, apply cached per-site zoom (`zoomLevels` by origin), clear the Safe Browsing flag, reset translation state, cancel pending permission prompts for the tab, record history for `http(s)` pages (normal windows only), close find, schedule session save |
| `did-navigate-in-page` (main frame) | update URL/history state without reloading |
| `did-fail-load` (main frame, not `ERR_ABORTED`) | store `tab.error`, load `rattle://error/?url=…&code=…&description=…` in the same tab; reload re-attempts the failed URL |
| `render-process-gone` | show an error page with `ERR_RENDERER_GONE` |
| `page-title-updated`, `page-favicon-updated` | update tab title/favicon; title updates are written back to history; `page-favicon-updated` fetches the icon via `net.fetch` (4 s timeout, image/*, ≤24 KB) and caches it as a `data:` URL in `store.favicons[host]` |
| `media-started-playing`, `media-paused` | audible indicator |
| `zoom-changed` | Ctrl+wheel zoom steps of 0.1 |
| `found-in-page` | forwarded to the find overlay |
| `before-input-event` | `handleShortcutInput(event, input, 'tab')` |
| `context-menu` | native Electron menu for links, editable fields, selections, navigation, save/print, view source, inspect |
| `setWindowOpenHandler` | denies native popups; opens `http(s):` targets from any page, and `rattle:`/`file:` targets only when the opener is itself a `rattle:`/`file:` page, as a new tab (foreground, or background for `background-tab` disposition) |
| `will-navigate` | blocks renderer-initiated navigations to disallowed schemes via `isAllowedUrlFrom`: only `http(s):` (or `rattle:`/`file:` when the current page is local) are allowed; checks `safetyThreatFor(url)` unless bypassed and shows the Safe Browsing warning |
| `will-redirect` | applies the same `isAllowedUrlFrom` allowlist and Safe Browsing check to server-side redirects |
| `destroyed` | cancels any permission requests and dangerous-download prompts owned by the tab/window |

`normalizeForLoad` refuses anything that is not `http:`, `https:`, `file:`, `rattle:`,
`view-source:` or a `chrome://` / `about:` internal URL: everything else goes through
`resolveInput`, so `javascript:` and unknown schemes become Google searches rather than
navigations.

## State broadcast

```
main.js                                          shell renderer (app.js) / find overlay / internal pages
─────────                                        ───────────────────────────────────────────────────────
notifyState() ──coalesced 16 ms──▶ shell:state ──▶ applyState(state)        [shell]
              └─ui:find-theme (if find open)──▶ find.js                   [find]

broadcastState()      = notifyState() for every open window
broadcastInternalData() = coalesced (50 ms; 150 ms download progress) + per-page signature check → internal:data
sendToShell(payload)  ──shell:command (ui:focus-omnibox | ui:toast | ui:close-popups | ui:blur-omnibox |
                        ui:permission-prompt | ui:danger-prompt | ui:translate-state)──▶ app.js
```

`shellState()` contains: window id, Incognito flag, resolved theme, active tab id, the ordered
tab list (title, display URL, actual URL, favicon, loading, back/forward, pinned, muted,
audible, zoom, error flags, internal/new-tab flags, bookmarked flag, active flag), bookmarks
bar visibility, the six most recent downloads plus the active download count, settings, window
flags (maximized, full screen, focused), find state, active zoom, version numbers and whether
the core executable was found, plus `canRestoreTabs` / `restoreTabsCount` for the Restore
prompt. `bookmarks` and `favicons` are included only when
`store.collectionsVersion` changed since the window last received them; the shell's
`applyState()` keeps its previous collections when those fields are omitted. The shell
re-renders from this snapshot; it holds no persistent state of its own.

`notifyState()` is called from every mutation (tab lifecycle, navigation events, downloads,
bookmarks, zoom, focus/blur, theme changes from `nativeTheme`, settings updates) but only
schedules one 16 ms delivery (`scheduleNotify()`), so bursts of events produce a single
snapshot. `focusShellOmnibox()` flushes a pending snapshot before sending
`ui:focus-omnibox` so the shell knows the active tab/placeholder when focus lands.
`persistSessionNow()` skips the profile write when the serialized session signature is
unchanged, or while a pending Restore-pages candidate exists and the sole tab is still the
untouched startup New Tab (so the previous session is preserved until Restore or dismiss).
`ensureSession()` coalesces persistent-cookie changes (session cookies are skipped) and calls
`ses.cookies.flushStore()` at most once per 15 s instead of flushing storage+cookies every
350 ms, which previously stalled the network service during cookie rotation. On `before-quit`,
the persistent browsing partition has storage and cookies flushed; `before-quit` prevents
default once and re-quits only after the flush settles (3 s timeout), so freshly rotated login
cookies such as Netflix's are on disk before the process exits. The EVS sign/relaunch script
also asks the app to close gracefully and waits for exit before falling back to a force-kill.
Every tab uses normal Chromium throttling (`backgroundThrottling: true`), including the active
tab, and `applyTabThrottling()` reasserts it on each tab switch. With `--process-per-site`
same-site tabs may share a renderer; no WebContents is left unthrottled. Chromium's native
Windows occlusion detection is enabled (`CalculateNativeWinOcclusion` is not disabled): when
the window is covered or minimized the active page becomes hidden, rAF stops and timers run
at ~1/s so heavy WebGL/video tabs cannot keep the GPU process saturated in the background.
Windows Graphics Capture (Discord/OBS window shares) keeps the last composited frame rather
than going black; rendering resumes immediately when the window is visible again.

## IPC channels

Channel names are defined in `chrome-clone/src/shared/protocol.js`. The sandboxed preloads
use the same string literals because they cannot `require` project files.

| Channel | Direction | Kind | Purpose |
|---|---|---|---|
| `shell:command` | shell → main | `send` | User actions from the shell chrome (`tab:*`, `nav:*`, `bookmark:*`, `zoom:*`, `window:*`, `edit:*`, `settings:*`, `downloads:*`, `page:clear-data`, `ui:find-close`). |
| `shell:command` | main → shell | `send` | UI directives: `ui:focus-omnibox`, `ui:toast`, `ui:close-popups`, `ui:blur-omnibox`. |
| `shell:state` | main → shell | `send` | Full state snapshot. |
| `shell:ready` | shell → main | `send` | Shell finished loading; main answers with a state snapshot. |
| `shell:suggest` | shell → main | `invoke` | Immediate omnibox suggestions (history, bookmarks, typed search row). |
| `shell:remote-suggest` | shell → main | `invoke` | Google Suggest rows fetched separately and merged into the open dropdown. |
| `shell:overlay` | shell → main | `invoke` | `true` while a shell popup is visible → main detaches the active tab (and find) view and resolves with a JPEG data URL of the page from `capturePage()` (retried briefly while a new tab paints), or `null`; `false` re-attaches the views and re-runs layout. |
| `shell:permission-decision` | shell → main | `invoke` | `{id, allow}` answer to the in-browser permission chip. |
| `shell:danger-decision` | shell → main | `invoke` | `{id, keep}` answer to the dangerous-download prompt. |
| `internal:bootstrap` | internal page → main | `invoke` | Theme, Incognito flag, platform, profile data, version info, profile path, command line, core path. |
| `internal:data` | internal page → main | `invoke` | Fresh theme + profile data. |
| `internal:data` | main → internal page | `send` | Push after any profile change (`broadcastInternalData`). |
| `internal:action` | internal page → main | `invoke` | Profile mutations and commands from internal pages (see below); resolves with the updated data. |
| `internal:open` | internal page → main | `send` | Navigate the sending tab to a URL (New Tab search, shortcut tiles, links). |
| `find:command` | find overlay → main | `send` | `{type: 'query' | 'next' | 'prev' | 'close'}`. |
| `find:result` | main → find overlay | `send` | `ui:find-open`, `ui:find-result`, `ui:find-theme`. |
| `tab:user-input` | tab preload → main | `send` | Real `pointerdown`/`keydown` in a tab (no payload); cancels a pending omnibox focus reclaim. |

`handleCommand(type, payload)` in `main.js` is the single entry point for shell commands;
`handleInternalAction(action, payload, senderTab)` is the single entry point for internal
page actions.

## Internal pages and the `rattle://` scheme

Chrome's own pages are addressed as `chrome://<host>/`, but Chromium will not load that
scheme here. The app therefore serves its pages from a custom privileged scheme:

1. `protocol.registerSchemesAsPrivileged([{scheme: 'rattle', privileges: {standard: true,
   secure: true, supportFetchAPI: true, corsEnabled: true, stream: true}}])`.
2. `ensureSession(partition)` installs `ses.protocol.handle('rattle', handleRattleProtocol)`.
   `resolveRattleFile(url)` maps:
   - `rattle://assets/<name>` → `chrome-clone/assets/<basename>` (logo images, Web Store icon);
   - `rattle://<known host>/` → the page file from `INTERNAL_PAGE_FILES` (`newtab.html`,
     `history.html`, `downloads.html`, `bookmarks.html`, `settings.html`, `extensions.html`,
     `passwords.html` for `password-manager`/`passwords`, `ai-mode.html`,
     `safe-browsing.html`, `version.html`, `error.html`, `unknown.html`; `new-tab-page`
     aliases `newtab`);
   - any path whose basename has an extension (relative `pages.css`, `newtab.js`, …) →
     `chrome-clone/src/pages/<basename>`.
   Only base names are used, so paths cannot escape these two directories. Files are read once
   asynchronously into an in-memory `rattleAssetCache` and served as `Response`s with their MIME
   type (from the file extension), so page assets avoid per-request `existsSync` + `file://` fetch
   overhead.
3. Display/target conversion lives in `src/shared/url.js`: `toDisplayUrl('rattle://history/')`
   → `chrome://history/`; `toTargetUrl('chrome://settings/privacy')` →
   `rattle://settings/privacy`. Known internal pages preserve their path, query and fragment;
   unknown hosts → `rattle://unknown/?host=<host>`. The resolver (`resolveInput`) performs
   the same mapping for typed text. `normalizeForLoad` applies it to every requested URL.
4. Internal pages are ordinary tabs, so they are subject to the same partition, layout and
   keyboard handling as web pages. When an internal page loads, its script calls
   `chromeClone.getBootstrap()`; subsequent profile changes arrive through
   `chromeClone.onData` and `chromeClone.refresh()`.
5. `Ctrl+Shift+Delete` opens `rattle://settings/#privacy` directly through `navigateTab`;
   `settings.js` applies either the hash or pathname deep-link target on initial load and
   applies fragment changes on `hashchange`. Internal pages render cached favicons from
   `data.favicons` (`pages-common.js` `faviconData`) and request missing ones through the
   `favicons.ensure` action; when no icon is cached they draw an offline letter circle from
   an FNV-1a hash of the hostname. No third-party favicon service is contacted.

Actions accepted by `internal:action` (`handleInternalAction`):

| Area | Actions |
|---|---|
| History | `history.remove`, `history.clear` |
| Bookmarks | `bookmarks.add`, `bookmarks.update`, `bookmarks.remove` |
| Settings | `settings.update`, `reset-settings`, `clear-browsing-data`, `choose-download-dir` |
| Downloads | `downloads.open`, `downloads.show`, `downloads.remove`, `downloads.clear`, `downloads.pause`, `downloads.resume`, `downloads.cancel` |
| Navigation | `navigate` (resolved via `resolveInput`), `open-url`, `new-tab`, `new-window`, `open-external` (http/https/mailto only) |
| New Tab | `shortcuts.add`, `shortcuts.remove` |
| Favicons | `favicons.ensure` (fetch and cache `<origin>/favicon.ico` for URLs whose host has no cached icon) |
| Passwords | `passwords.add`, `passwords.update`, `passwords.remove`, `passwords.touch` (encrypted `PasswordVault`) |
| AI Mode | `ai.configure` (provider/model/endpoint and encrypted key; `clearKey`), `ai.chat` (returns `actionResult.text` or `actionError`) |
| Safety | `safety.back`, `safety.continue` (adds to the bypass set and navigates) |
| Updates | `updates.check`, `updates.download` (feed URL = `RATTLE_UPDATE_FEED` or `settings.updateFeed`; SHA-256 verified, saved to the downloads folder) |
| Extensions | `extensions.load` (directory picker → `session.loadExtension` on `persist:rattle-chrome`), `extensions.install-store` (parse ID/link → `crx.js` download/unpack into `<userData>/extensions/<id>` → `loadExtension`), `extensions.toggle`, `extensions.remove` (also removes store-installed files) |

`clear-browsing-data` empties history, clears the cache and clears cookies, local storage,
IndexedDB, service workers and cache storage for `persist:rattle-chrome`. `reset-settings`
restores `DEFAULT_SETTINGS` and leaves bookmarks, history and downloads untouched.

## Downloads

```
web page (or save-page) triggers a Chromium download
  → session 'will-download' → handleWillDownload
      ├─ filename dangerous (safety.isDangerousFilename: exe/msi/bat/ps1/vbs/jar/apk/…)?
      │     ├─ savePath = <userData>/quarantine/<unique filename>
      │     ├─ record state 'blocked', danger: true; prompt shown in shell (#dangerPrompt)
      │     └─ decision: Keep → item.setSavePath(final downloads path) and state 'completed',
      │                  danger: true; Discard → cancel/delete and remove record
      ├─ otherwise savePath = uniqueDownloadPath(filename): settings.downloadDirectory ||
      │             OS Downloads, illegal characters replaced, " (n)" suffix on collision;
      │             candidates are also reserved in memory so simultaneous downloads never
      │             share a path
      ├─ item.setSavePath(savePath)
      ├─ record = controller.registerDownload(base)   → store (normal) or in-memory (Incognito)
      ├─ activeDownloadItems.set(record.id, item)
      ├─ item 'updated' → state progressing/interrupted, receivedBytes, totalBytes, paused
      └─ item 'done'    → completed / cancelled / interrupted, endTime
```

The quarantine directory is purged at startup; pending dangerous-download prompts are
queued per window (`dangerQueue` / `activeDangerousDownload`) and resolved via
`shell:danger-decision`. The Safe Browsing URL blocklist is checked before loads (tab
creation, navigation, `will-navigate`, `will-redirect`) and shows the `rattle://safe-browsing/`
warning page; `safety.continue` adds the URL to the controller's `safetyBypass` set.

## Feature-specific data flows

- **Permission chip.** `ensureSession` `setPermissionRequestHandler` → `decidePermission`:
  silent permissions (`fullscreen`, `clipboard-sanitized-write`) allow immediately; a cached
  `permissionDecisions[partition|origin|permission]` answers; otherwise a request object is
  queued on the window (`permissionQueue`/`activePermissionRequest`), sent to the shell as
  `ui:permission-prompt`, and answered through `shell:permission-decision`. The shell renders
  `#permissionPrompt` above a page snapshot. Navigation, tab destruction and window close
  cancel pending requests; concurrent requests for the same origin+permission share one chip.
- **Per-site zoom.** `store.zoomLevels` maps origin (`zoomKeyFor`: http/https origin, or
  `file://`) to a factor. `setZoom` persists it (normal windows only) and `did-navigate`
  reapplies the stored factor. Incognito windows keep zoom in memory.
- **Translate.** `translate:run`/`translate:restore` commands drive `runTranslate` /
  `restoreTranslation` in the active tab: up to 80 visible text nodes (skipping
  script/style/code/pre/svg/iframe/`[translate=no]`) are translated with `translate.js`
  (public `translate.googleapis.com/translate_a/single`, overridable with
  `RATTLE_TRANSLATE_ENDPOINT`) through a bounded worker pool, applied to the DOM, and
  remembered in `window.__rattleTranslation`; `translate:restore` puts the originals back.
  State/status goes to the shell as `ui:translate-state`.
- **Password Manager.** `PasswordVault` stores `{v:1, encrypted, data}` in
  `<userData>/passwords.enc`; `safeStorage` encrypts the JSON entries when available, else
  the vault warns and uses base64 JSON. `internalData().passwords` exposes entries only to the
  browser's own `rattle://` pages. Note: a vault file that cannot be decrypted loads as empty
  (a later save would overwrite it) — a deliberate safe-failure behaviour, not silent recovery.
- **AI Mode.** `ai.configure` sanitizes `{provider, endpoint, model}` into `store.data.ai` and
  encrypts the API key in `<userData>/ai-key.enc` (`safeStorage`); if OS encryption is
  unavailable the key is held in memory for the session only. `ai.chat` sends the last ≤24
  messages to `ai-service.js` (Gemini `generateContent` or an OpenAI-compatible
  `/chat/completions` endpoint, 60 s timeout) and returns `{actionResult: {text}}` or
  `actionError`. The key is sent only in headers.
- **Chrome Web Store installs.** `extensions.install-store` parses a 32-character ID or store
  URL (`crx.parseExtensionId`), downloads
  `clients2.google.com/service/update2/crx?...&prodversion=<chrome>`, locates the ZIP payload
  after the CRX header, extracts it safely (`extractZip` rejects path traversal), loads it
  with `session.loadExtension` on `persist:rattle-chrome`, and records `source: 'store'`.
  Startup `restorePersistedExtensions()` reloads enabled entries shortly after the first shell
  reports `shell:ready` (150 ms later, with a 1.6 s fallback timer) so extension manifests and
  service workers do not compete with first paint or the first page request. `extension-compat`
  writes its service-worker/content shims only when their content fingerprint marker is
  missing or changed, so unchanged extensions are not rewritten on every launch. CRX
  signatures are not verified (see [`extensions-store.md`](extensions-store.md)).
- **Extension declarativeNetRequest enforcement (`dnr-engine.js`, `dnr-filter.js`).**
  Electron exposes `chrome.declarativeNetRequest` to extensions but its network stack does
  not enforce static `rule_resources`, dynamic rules or session rules. `DnrEngine` (installed
  lazily on `persist:rattle-chrome` when the first extension with DNR permission loads) hooks
  `session.webRequest.onBeforeRequest` and evaluates all enabled extensions' compiled rules
  together using Chrome's global precedence (highest priority, then action precedence
  `allow`/`allowAllRequests` > `redirect`/`upgradeScheme` > `block`). Static rulesets are read
  from each extension's manifest and compiled incrementally with 10 ms slices so large filter
  lists do not block the main process; manifest-enabled rulesets are activated before the
  extension's service worker finishes booting. Runtime dynamic/session rules are retrieved by
  a preload script registered for `chrome-extension://*/*` service workers
  (`extension-bridge-preload.js`): `rattle-sw-shim.js` registers a state provider and wraps
  `updateEnabledRulesets`/`updateDynamicRules`/`updateSessionRules`/`updateStaticRules` to
  notify the main process, and logs enabled-ruleset changes to
  `<userData>/dnr-ruleset-state.json`. Extensions whose worker cannot be queried fall back to
  a hidden extension page, and dormant extensions without static rules stop that bridge.
  `dnr-filter.js` supports `urlFilter`/`regexFilter`/`regexSubstitution`, request/initiator
  domain and exclusion lists (indexed in hash maps), resource types, methods, first/third
  party, case sensitivity, `block`, `allow`, `allowAllRequests` (per-tab frame tracking),
  `redirect` (URL, extension path, URL transform) and `upgradeScheme` for http/https/ws/wss
  requests; `modifyHeaders`, response-header and tab-id-scoped rules are dropped. The engine is
  registered/unregistered whenever extensions restore, install, load, toggle or are removed;
  `RATTLE_DISABLE_DNR=1` disables it and `RATTLE_DNR_DEBUG=1` logs compilation/query stats.
- **Favicons.** `page-favicon-updated` → `cacheFaviconFromPage` → `net.fetch` the icon URL,
  accept image bytes ≤24 KB (checked via `content-length` and streamed with a hard cap, so an
  oversized or endless response is cancelled), build a `data:` URL and store it in
  `store.favicons[host]` (≤250 entries). `favicons.ensure` / `prewarmFavicons` fill missing
  icons for bookmarks, shortcuts and history from `<origin>/favicon.ico` (prewarm is limited to
  the first 32 unique hosts with 4 requests in flight; failed hosts are capped at 1000).
  Pages render the cached image or their
  deterministic letter circle.
- **Update service.** `updates.check` fetches the configured JSON feed
  (`{version, url, sha256, notes}`), compares versions and returns availability;
  `updates.download` downloads the file into the downloads folder with an optional SHA-256
  check. No update server or automatic install is bundled.

`downloadAction(action, payload)` handles `open` (`shell.openPath`), `show`
(`shell.showItemInFolder`), `pause`, `resume`, `cancel` and `remove` (both cancel the live
`DownloadItem` and drop it from `activeDownloadItems`), and `clear` (keeps items still in
progress). Records persisted as `progressing` when the app last exited are marked
`interrupted` (not paused, with an `endTime`) by `Store.load()` so they can be cleared and are
not counted as active forever. `shellState.downloads` carries the six
newest records, the shell's downloads bubble lists the first five of them,
`chrome://downloads/` lists them all from `internal:data`, and the toolbar button shows a
badge with the number of active downloads.

## Find overlay

1. `Ctrl+F` (or menu `window:find`) calls `openFind()`. A reusable `WebContentsView`
   (`find.html`, 56 px high, right-aligned, at most 390 px wide, 8 px below the chrome,
   transparent background, partition `persist:rattle-find`) is lazily created and added as a
   child view of the window's content view, then focused.
2. The overlay sends `find:command` `{type: 'query', text}` on each input change; main calls
   the active tab's `webContents.findInPage(query, {findNext: false, forward: true})`.
   `Enter`/`F3` send `next`, `Shift+Enter`/`Shift+F3` send `prev` (`findNext: true`,
   `forward` true/false). An empty query calls `stopFindInPage('clearSelection')`.
3. Chromium's `found-in-page` event updates `findResult` and is pushed to the overlay as
   `ui:find-result`; the overlay shows `active/matches` or `1/0` with a "no results" style.
4. `Escape` (handled both by the overlay and by the tab's shortcut handler), the close button
   or any commit navigation closes the overlay and clears the highlight. Reopening starts
   with an empty query.

`find:command` messages are routed to the controller whose `findView` sent them (falling back
to the focused window's controller).

## Shell popup overlay

A native `WebContentsView` always paints above the shell `BrowserWindow`'s own web contents, so
HTML popups in `index.html` (main menu, omnibox dropdown, downloads bubble, tab-search panel,
tab context menu, permission chip, danger prompt, translate bubble) would otherwise be covered
by the active tab's view.

1. `app.js` observes the `hidden` attribute of those popup elements with a
   `MutationObserver`; `popupVisible()` returns true while any of them is open.
2. `syncPageOverlay()` calls `browserAPI.setOverlay(true)` (`shell:overlay`). Main's
   `setShellOverlay(true)` captures the active tab with `wc.capturePage()`, removes the tab
   view (and the find view if open) from `win.contentView`, records what it detached, and
   resolves with a JPEG data URL (`toJPEG(82)`; PNG fallback), keeping snapshots small.
3. The renderer places the data URL in `<img id="contentSnapshot" class="content-snapshot">`
   directly beneath the chrome (its top follows the bookmarks-bar toggle) and above the page
   area, so the popup is drawn above a still image of the page.
4. When all popups close, `setOverlay(false)` → `closeShellOverlay()` re-adds the tab view (and
   find view) and calls `layout()`. Switching tabs also closes the overlay with
   `ui:close-popups`; a generation token discards captures that finish after a close or tab
   switch.

The same generation/cancellation idea guards the Ctrl+T omnibox focus reclaim
(`scheduleOmniboxFocusReclaim` + `cancelOmniboxFocusReclaim`): pending reclaim checks are
invalidated by navigation, so a late check cannot rewrite the omnibox or reopen suggestions on
top of a page that just loaded. A new tab's WebContentsView can take native focus late while
its renderer starts, so main retries the reclaim (up to 16 attempts, ~1.5 s) until the user
interacts with the page (`tab:user-input` cancels it and sends `ui:blur-omnibox`). The shell
guards against transient window `blur` events during that window, preserves typed text in
`syncOmniboxFromActive`, and ignores reclaim messages once the user is typing.

## Persistence

`Store` (`src/main/store.js`) is a single JSON document at `<userData>/profile.json`:

| Key | Contents |
|---|---|
| `settings` | `theme` (system/light/dark), `bookmarksBar`, `homepage`, `searchEngine` (google), `startup` (continue/newtab), `restoreTabs`, `confirmToQuit` (stored, unused by the UI), `downloadDirectory`, `updateFeed` |
| `bookmarks` | `{id, url, title, folder, dateAdded}`; URLs limited to `http(s):`, `file:`, `rattle:`, `view-source:`; de-duplicated by URL |
| `history` | `{id, url, title, lastVisitTime, visitCount}`, `http(s)` only, de-duplicated by URL, newest first, capped at 5,000 |
| `downloads` | download records (`filename`, `url`, `path`, `state`, byte counts, timestamps, `paused`, `danger`), newest first, capped at 200 |
| `extensions` | `{id, name, version, description, path, enabled, loadedAt, source?}` for unpacked and store-installed extensions |
| `shortcuts` | New Tab shortcuts `{title, url}`, capped at 10 |
| `favicons` | host → `{data: 'data:image/…;base64,…', time}`, cached site icons capped at 250 hosts |
| `zoomLevels` | origin (`https://host[:port]` or `file://`) → zoom factor; absent means 1 |
| `ai` | sanitized AI provider config `{provider, endpoint, model}` (never the API key) |
| `session` | `{tabs: [{url, title, pinned}], activeIndex, closed: [{url, title}]}`; non-web schemes are normalised, `rattle://newtab` and `rattle://unknown` are stored as `rattle://newtab/`, closed stack capped at 25 |

Separate files outside `profile.json`: `<userData>/passwords.enc` (encrypted vault),
`<userData>/ai-key.enc` (encrypted AI key when `safeStorage` is available),
`<userData>/threat-list.json` (Safe Browsing feed cache), and
`<userData>/extensions/<id>/` (store-installed extension files).

- Writes are debounced 120 ms and performed atomically (`profile.json.tmp` → rename).
  `before-quit` and `window-all-closed` flush pending writes.
- On load, missing keys are filled from defaults and a corrupt or unreadable file silently
  falls back to a fresh default profile. History is de-duplicated and visit times are forced
  to be strictly increasing so ordering is deterministic.
- **Session save** (`scheduleSessionSave` → `persistSessionNow`, 300 ms debounce, plus on
  window close and `before-quit`): serialises `tabOrder` URLs (the failed URL for error tabs),
  titles and pinned flags, the active index, and the closed-tab stack. With several normal
  windows open, only the most recently focused window writes the session.
- **Incognito** windows never write to the store: no history, no session, no download records;
  their downloads live in `controller.incognitoDownloads` for the lifetime of the window.

## Themes

`currentTheme(controller)` resolves the palette: Incognito windows always use `dark`;
otherwise the `theme` setting wins if it is `light` or `dark`; `system` follows
`nativeTheme.shouldUseDarkColors`. `chromePalette(theme, incognito)` supplies the tab-strip,
toolbar, symbol and page colors used by `setTitleBarOverlay`, the window background, the
shell CSS (via the `theme` field of `shell:state`) and the internal pages (via
`internal:bootstrap` / `internal:data`). `nativeTheme.on('updated')` re-applies title-bar
colors, broadcasts state to every window and calls `broadcastInternalData()` so internal pages
follow OS theme changes under the `system` setting.

## Keyboard shortcuts plumbing

Shortcuts are not implemented with the application menu. Each shell `webContents` and each
tab `webContents` has a `before-input-event` listener that calls
`controller.handleShortcutInput(event, input, context)`. The handler inspects
`input.control || input.meta`, `shift`, `alt` and `key`, calls `event.preventDefault()` for
keys it owns, and ignores auto-repeat where appropriate. Because content pages are separate
`WebContentsView`s, the same handler receives shortcuts whether the shell or the page has
focus. The find overlay has its own small handler for `Escape` only. The shortcut table is in
[`chrome-ui-reverse-engineering.md`](chrome-ui-reverse-engineering.md#5-keyboard-shortcuts).

## Permissions, protocol and session setup

`ensureSession(partition)` runs once per Electron session object:

- registers the `rattle` protocol handler;
- sets the user agent to a desktop Google Chrome identity built from the runtime's real
  Chromium version (`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.109 Safari/537.36`,
  `app.userAgentFallback` plus `ses.setUserAgent(..., 'en-US,en')`) and rewrites
  `User-Agent`, `Accept-Language` and the low- and high-entropy `sec-ch-ua*` Client Hints
  (`full-version-list`, `full-version`, `arch`, `bitness`, `platform-version`, `model`,
  `wow64`, `form-factors`) on outgoing requests to the same values. Because page scripts
  read `navigator.userAgentData` and `window.chrome` before `dom-ready`, `tab-preload.js`
  injects those shims at preload time through `contextBridge.executeInMainWorld` for http(s)
  pages, passing the same runtime Chromium version from the preload; `main.js` also
  re-applies them on `dom-ready` / `did-frame-finish-load` for subframes. This removes the
  Electron identity leak that made Google reject sign-in while keeping page-visible and
  HTTP identities consistent;
- installs permission request and check handlers. Only `fullscreen` and
  `clipboard-sanitized-write` are granted silently. Any other known permission (camera/mic,
  notifications, pointer lock, idle detection, speaker selection, geolocation, MIDI,
  clipboard read, display capture, …) calls `decidePermission`, which queues a request to the
  window's Chrome-style in-browser permission chip (`#permissionPrompt`, sent as
  `ui:permission-prompt`, answered with `shell:permission-decision`) naming the requesting
  origin and action, and caches the answer in `permissionDecisions` under
  `partition|origin|permission` for the session. The check handler returns `true` only for
  silent permissions or a cached allow; everything else is denied. Opaque origins are never
  cached (they always prompt, labelled by the top-level host when possible), concurrent
  requests for the same key share one chip via `pendingPermissionRequestsByKey`, navigation
  or tab destruction cancels pending prompts, and a chip failure settles as deny;
- subscribes to `will-download`.

The shell popup overlay (`shell:overlay`) and focus-reclaim cancellation are described under
"Shell popup overlay" above. `tab-preload.js` reports real pointer/key input with the
`tab:user-input` channel (no payload; main resolves the controller from the sender's
webContents id) so a pending Ctrl+T focus reclaim stops once the user interacts with the page.

## Google account sign-in state

Sign-in itself uses Google's real web flow (`accounts.google.com/ServiceLogin`, opened from
Settings). After any main-frame load on a `google.com` host, `scheduleGoogleAccountRefresh`
debounces a call to `refreshGoogleAccount()`, which fetches
`https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard` from
the persistent session (with its cookies) and parses the response in `google-account.js`
(JSON or the `postMessage`-wrapped escaped form). The first account's `gaiaId`, `email`,
`name` and `picture` are stored in `profile.json` under `account`; the profile avatar, main
menu and Settings render it, and `account.signout` removes Google cookies from every active
session and clears the stored summary. No OAuth tokens are requested or stored, and no
Google sync backend is contacted.

## Bookmark and extension sync (direct Chrome profile)

Shared-folder/OneDrive sync has been removed. Sync is a direct live mirror with the installed
Google Chrome profile implemented in `chrome-sync.js`; it does not use Google's proprietary
sync protocol or any OneDrive/Dropbox folder. `syncPublicState()` exposes the direct mirror
status (toggle, Chrome profile path, last check/pending write). `extension-files.js` holds the
safe folder-copy helpers (512 MB / 25000 files, symlinks skipped) used when mirroring Chrome
extension folders into `<userData>/extensions/<id>/`.

### Mirroring with installed Google Chrome

`chromeSyncTools.syncChromeProfile()` runs at startup and from a 3-second watcher
(`RATTLE_DISABLE_CHROME_WATCH=1` disables the watcher; `chromeSyncEnabled: false` pauses it).
The watcher first compares a stat signature (`chromeProfileWatchSignature()`) of Chrome's
bookmark/preference/favicon files and profiles, and skips the sync entirely when nothing
changed; when a Rattle → Chrome write is pending it re-checks only every 5 s. The sync state
file is rewritten only when its signature changes, bookmark files are read/parsed once, and
favicon import reads the SQLite metadata first and queries image blobs only for the icons
actually needed. It reads the local Google
Chrome `User Data` directory (`Default` and `Profile N`; override with
`RATTLE_CHROME_DATA_DIR`, and tests set it to a nonexistent directory to stay isolated).
A state snapshot in `<userData>/chrome-sync-state.json` drives three-way change detection
between Chrome and Rattle:

- **Bookmarks** use Chrome's `AccountBookmarks` when present (signed-in synced bookmarks),
  otherwise `Bookmarks`, preserving nested folder paths (for example
  `Bookmarks bar/Projects`). WebKit microsecond timestamps are converted to Unix ms. Chrome
  additions, title/folder edits and deletions propagate into Rattle (deletions create sync
  tombstones). Rattle bookmark additions/edits/deletions are written back to the same Chrome
  file with a valid Chromium bookmark checksum; writes are deferred while a Chrome window is
  open (`getProcess chrome` with a non-zero `MainWindowHandle`) because Chrome would
  overwrite them from memory, and applied automatically as soon as the window closes. The
  previous Chrome file is backed up to `<userData>/chrome-sync-backups/` (last 5 kept).
  First-run reconciliation is an additive union so nothing is lost; later conflicts prefer the
  Rattle edit.
- **Extensions** come from `Secure Preferences` → `extensions.settings` entries with location
  `1` (Web Store/user-installed) or `4` (unpacked); built-in component extensions (locations
  `5`/`10`) are skipped. Each extension folder is copied to `<userData>/extensions/<id>/`
  with the same safe copy/limits as sync, enabled entries are loaded with
  `session.fromPartition('persist:rattle-chrome').loadExtension`, and the record is stored
  with `importedFromChrome: true` (disabled Chrome extensions stay disabled; an extension
  Electron rejects is kept for sync but recorded disabled with `loadError` and a warning).
  Later Chrome installs, enable/disable toggles, version/file changes and removals are
  mirrored automatically (runtime load/unload, folder copy/removal, tombstones). Chrome's
  cached localized manifest name/version/description are preferred over raw `__MSG_*`
  placeholder keys. Extensions installed only in Rattle Chrome are not injected into Chrome's
  protected preferences; they remain in Rattle Chrome only.

Extensions are loaded, unloaded or removed at runtime through
`session.fromPartition('persist:rattle-chrome')` callbacks. Because Chromium derives an
unpacked extension's runtime ID from its absolute path when the manifest has no key, each
local extension record keeps a device-local `runtimeId` alongside the stable Chrome extension
`id`; `loadExtension` returns the loaded runtime ID, and remove/toggle operations use it.
`restorePersistedExtensions()` refreshes `runtimeId` at startup as well.

Triggers: startup, the 3-second watcher, the Settings toggle (`chromeSyncEnabled`), and the
Settings **Sync now** button (`sync.run`). `profile.json` records the account in `account`
and bookmarks/extensions plus `syncTombstones`. Chrome mirror state lives in
`<userData>/chrome-sync-state.json`. History, settings, passwords, open tabs and other profile
data are not synced. No OneDrive or shared folder is read or written.

The three sessions in use are `persist:rattle-chrome` (normal tabs, extensions),
`persist:rattle-find` (find overlays, so the overlay gets the `rattle` protocol registered
even though it loads a local file) and one ephemeral `incognito:<windowId>` per Incognito
window.

## Optimization pass 5 — footprint, leaks, storage and identity consistency

### DNR memory layout (`src/main/dnr-filter.js`, `src/main/dnr-engine.js`)

- **Compact Aho–Corasick:** the automaton stores flat `Uint32Array` transitions, pre-merged
  output rule-id lists and a 128-entry root transition table. This removes millions of
  per-node JS objects and avoids repeated output-array merges while scanning hosts/paths.
- **Trimmed rule shape:** compiled rules only keep fields their action/condition needs
  (plain case-insensitive literal filters skip regex compilation; unused
  `regexSource`/`regexSubstitution` are dropped). Matching and rule-priority selection avoid
  per-request allocations.
- **Flat domain index:** host/initiator rules are stored in a flat open-addressed table
  (`keys`, parallel `values`, `Int32Array` slots) built once during ruleset finalization,
  replacing V8 `Map`s and suffix-walk temporary arrays. Lookups use a bounded per-ruleset
  cache (cleared at 4096 entries) and a read-only Map-like facade is kept on
  `CompiledRuleSet.hostMap`/`initiatorMap` for tests.
- **Lifecycle cleanup:** `DNRWebRequestEngine.install()` watches
  `app.on('web-contents-created')` and forgets per-webContents `allowAll`/hook state on
  `destroyed`; extension worker IPC listeners are tracked and removed on reload/removal;
  `detachWorker()` resolves pending waiters; failed/timed-out bridge windows are destroyed
  and cleared; `unregisterById()` prunes ruleset state and persists it. Measured retained
  heap on the real 9-extension fixture (AdGuard + Ghost, 4 rulesets): 86.2 MB → **51.4 MB**
  (−40.4%).

### Profile storage and startup cleanup (`src/main/main.js`)

- Chromium switches: `disk-cache-size` 128 MB, `media-cache-size` 32 MB (previously 512/128).
- Before the persistent session/network service opens, `cleanupProfileCaches()` inspects
  `<userData>/Partitions/rattle-chrome/{Cache,Code Cache,GPUCache}` and removes only a
  directory over its cap (128 MB / 192 MB / 32 MB). Cookies, Local Storage, IndexedDB,
  Service Worker storage, extensions, history, bookmarks and `profile.json` are untouched.
  `RATTLE_DISABLE_CACHE_CLEANUP=1` disables the cleanup.
- Measured real profile: 1,539.6 MB → **704.8 MB** after first launch of this build
  (Partitions 1,197.7 MB → 367.4 MB; Cache 564.6 MB → 29.8 MB; Code Cache 301.5 MB → 0 MB;
  service-worker/site data and 277.7 MB extensions remain because they are user data).

### Release package (`package.json`, `scripts/prune-dist.cjs`)

- `--ignore="^/.tmp"` keeps the accidental `.tmp-ext-test` fixture out of `app.asar`;
  `scripts/prune-dist.cjs` removes every `locales/*.pak` except `en-US.pak` after packaging
  (English UI). Measured dist: 550.1 MB / 75 files → **310.8 MB / 20 files**; `app.asar`
  192.1 MB → **1.04 MB**; locales 48.8 MB → **0.6 MB**. The signed Electron executable
  (239.5 MB) plus required Chromium/GPU/media files remain the runtime floor.

### Hot paths and leak/stability fixes

- `internalData()` caches cloned history/bookmark/favicon/download slices keyed by Store
  versions (`historyVersion`, `collectionsVersion`, `downloadsVersion`); the downloads page
  signature is `d<downloadsVersion>` instead of `JSON.stringify(downloads)` on each progress
  broadcast. `internalPageSignature(host, data, controller)` uses the Store version for
  normal windows and a JSON signature only for Incognito downloads.
- `Store` maintains media-engagement base-domain counts incrementally on history insert/drop
  and exposes `isMediaEngagedBase(base)`; the blocking preload IPC `tab:autoplay-engaged` is
  an O(1) lookup. `tab:user-input` is sent at most once per document; extension
  `DOMContentLoaded`/`load` completion is deduplicated.
- `closeTabSilently()` cancels pending permission requests for the closed tab;
  `downloadUrlWithPrompt()` expires its forced-save marker after 15 s (unref'd timer);
  `ensureFindView()` ignores `did-finish-load` from a stale view. The find overlay is reused
  per window (bounded to one hidden view) rather than recreated on every Ctrl+F.
- `Store.downloadsVersion` is bumped on add/update/remove/clear. Download progress still
  persists at most every couple of seconds.

### Chrome identity / Client Hints (`src/main/main.js`, `src/preload/tab-preload.js`)

- `userAgentForSession()` emits Chrome's reduced `Chrome/<major>.0.0.0` UA token; full version
  is exposed only through `uaFullVersion`/`fullVersionList` high-entropy hints.
- Brand lists are ordered `Google Chrome`, GREASE (`Not:A-Brand` v8 for Chromium 156),
  `Chromium` in both main and preload, matching the bundled runtime's native GREASE brand and
  Chrome's header order.
- `onBeforeSendHeaders` covers all request types (omitting `types` in the filter — note
  `'other'` is not a valid `WebRequestFilter.types` value and including it caused Electron to
  reject the listener). A new `onHeadersReceived` listener remembers `Accept-CH` per origin
  (bounded to 2048 origins) and `onBeforeSendHeaders` adds the requested high-entropy hints
  (`sec-ch-ua-full-version-list`, `sec-ch-ua-platform-version`, `sec-ch-device-memory`,
  `sec-ch-ua-arch/bitness/model/wow64/form-factors`, `sec-ch-ua-full-version`) that Electron's
  network stack otherwise does not persist. Verified on Amazon requests: reduced UA, one
  consistent `sec-ch-ua` on all requests, high-entropy hints after the document response's
  `Accept-CH`, and matching JS `navigator.userAgentData` / `navigator.languages`.
- Windows platform version is derived from the OS build (19.0.0 for 24H2/25H2 build ≥ 26100,
  15.0.0 for earlier Windows 11, 10.0.0 for Windows 10) and passed to the preload through
  `additionalArguments: ['--rattle-platform-version=…']` so page JS and HTTP headers agree.

## Optimization pass 6 — context menu, Amazon passkey autofill, folder sync and memory

### Page context menu (`src/main/main.js` `showPageContextMenu`)

- Native menu popups are exclusive: the controller tracks the active `Menu`, calls
  `closePopup(this.win)` before building a new one, and ignores a duplicate `context-menu`
  event for the same tab + pixel within 160 ms. This prevents Chromium emitting a second
  YouTube/video menu for one right-click.
- Media entries mirror Chrome and are conditional on `mediaFlags`: `Open <kind> in new tab`,
  `Save <kind> as…`, `Copy <kind> address`; when `canToggleControls`, `Show all controls` /
  `Hide all controls`, `Loop` / `Unloop`, and (video) `Picture in picture`; when `hasAudio`,
  `Mute` / `Unmute`. Actions run through `mediaElementAction()` (finds the video/audio under
  the context coordinates and toggles `controls`, `loop`, `muted`, or Picture-in-Picture).
  Link, editable, selection, Back/Forward/Reload, Save/Print, View source and Inspect items
  remain in Chrome order; image menu label is `Search image with Google`.

### Amazon passkey autofill suppression (`src/preload/tab-preload.js`)

- Amazon's `auth-signin-passkey-autofill` controller checks
  `PublicKeyCredential.isConditionalMediationAvailable()` and then calls conditional
  `navigator.credentials.get` on page load, causing the OS passkey prompt before the user can
  pick password/code. For `amazon.*` hosts only (computed in the preload and passed to the
  main-world identity shim), the shim:
  - defines `PublicKeyCredential.isConditionalMediationAvailable` to return
    `Promise.resolve(false)`;
  - wraps `PublicKeyCredential.getClientCapabilities` to report `conditionalGet: false`;
  - wraps `CredentialsContainer.prototype.get` to reject `mediation: 'conditional'` requests
    with `NotAllowedError`.
- Explicit WebAuthn requests (`mediation` unset), `isUserVerifyingPlatformAuthenticatorAvailable`,
  password, shopping-app and server-rendered OTP flows are untouched. Probe confirms
  `condMed: false`, `uvpaa: true`, with the pass-5 Chrome identity/Client Hints unchanged.
  Amazon's "Sign in with code" button remains server-rendered (`LoginWithOTPButton` comment
  when the account is not eligible); no fake UI is injected.

### Extension folder sync (`src/main/extension-files.js`)

- `copyDirSafe()` walks once with `readdirSync({ withFileTypes: true })` (no per-file
  `fs.cpSync` filter/`lstatSync`), skips symlinks, enforces the 25,000-file / 512 MB limits,
  and copies via `fs.copyFileSync` (preserves mtime on Windows).
- `replaceDirFromSource()` for an existing destination runs `syncDirectoryInPlace()`:
  pre-scans and validates the source, scans the destination, creates missing directories,
  deletes obsolete files/dirs, and copies only added/changed files (size + mtime comparison)
  atomically per file via temp sibling + rename. Unchanged files are not rewritten. On any
  in-place error it falls back to a full temp-folder copy + atomic swap. A destination that
  does not exist is copied to a temp sibling then renamed.
- Benchmarks on real Chrome extension folders: replacing existing AdGuard 161.2 MB / 272 files
  689.8 → **35.9 ms** (19.2x); Ad Ghost 31 MB / 206 files 324.7 → **15.7 ms** (20.7x). Cold
  first copy (destination absent) is 515.9 → 435.7 ms (1.18x) / 271.2 → 243.3 ms (1.11x).

### Chrome metadata cache and omnibox search (`src/main/chrome-import.js`, `src/main/chrome-sync.js`, `src/main/store.js`)

- `chrome-import.js` has a bounded 96-entry stat-keyed JSON LRU cache (`fileStamp` =
  `mtimeMs:ctimeMs:size:ino`; writes invalidate automatically) used by `chrome-import` and
  `chrome-sync` (sync state, bookmark files, prefs). `parseJsonFile(file, knownStamp)` lets
  callers pass an already-fetched stat to avoid a second syscall.
- `readChromeExtensionsForProfile()` caches the extracted extension metadata per
  profile/name keyed by one `Secure Preferences` stat in the normal case (falling back to
  `Preferences` stamp only if the secure file is absent/unreadable), returning shallow copies.
  Measured 1000-call loop on the real profile: `readChromeExtensions` 1.7071 → **0.0191 ms/call**
  (89.4x), `readChromeExtensionsForProfile` 1.7525 → **0.0189 ms/call** (92.7x),
  `readBookmarksFile` 0.0834 → **0.0131 ms/call** (6.4x). Combined bookmark + extension
  metadata lookup 1.8359 → **0.0320 ms/call** (57.4x). Not 185x; see README honest limits.
- `Store` keeps precomputed lowercase history/bookmark arrays and a 64-entry query cache per
  version; history search scans once into score buckets and stops when score-3 bucket is full;
  bookmark search maintains a bounded top-K instead of sorting all matches. `updateHistoryTitle`
  invalidates the history search cache without bumping `historyVersion`. Synthetic 5000-entry
  history × 1000 queries: 1686.3 → **502.6 ms** (3.36x); 500 bookmarks: 50.1 → **27.0 ms** (1.86x).

### Runtime memory (`src/main/main.js`)

- `disable-features` now includes `SpareRendererForSitePerProcess`, removing Chromium's idle
  spare renderer: same fixture at ~91 s dropped from 7 processes / 607.1 MB private / 1030.1 MB
  WS to **6 processes / 544.0 MB private / 892.1 MB WS** (-10.4% private, -13.4% WS); at ~31 s
  956.2 → **835.1 MB private** (-12.7%). Shell-ready stays in the same ~300–450 ms probe range.
- `scheduleIdleMainGc()` lazily exposes V8 GC and runs it after DNR registration, extension
  restore, and Chrome profile sync. A/B run with GC off: browser private at 16 s 325.7 → 307.3
  MB (-18.4 MB transient startup heap); at steady state (~91 s) 206.5 vs 206.4 MB (no
  difference). `RATTLE_DISABLE_MAIN_GC=1` disables it.
- Remaining limit: extension service workers still create a temporary ~1.0–1.1 GB startup
  peak for ~40–60 s before Chromium idles them out; Electron exposes no API to stop extension
  service workers early. Literal 8x RAM reduction is not achievable on the Electron runtime.

## Optimization pass 7 — speed recovery, Chrome sync throttling and Amazon findings

### Reverted pass-6 memory changes (`src/main/main.js`)

- **Restored Chromium's spare renderer:** removed `SpareRendererForSitePerProcess` from
  `disable-features`. Disabling it saved ~60–80 MB idle but made new cross-site tabs/windows
  cold-start a renderer (~250–350 ms extra in affected A/B runs). New windows/tabs reuse the
  pre-warmed renderer again; memory cost is accepted for speed.
- **Removed forced main GC:** deleted `requestMainGc` / `scheduleIdleMainGc` and their calls
  after DNR registration, extension restore and Chrome sync. V8 trace evidence: each forced
  full GC blocked the main thread 48–112 ms plus 1–3 ms to build the `gc` hook; natural
  scavenges/incremental marking are far shorter. Main heap at 5 s returns toward pass-5 levels
  (~60–100 MB higher than pass 6's 37–90 MB) with no periodic 60–110 ms stalls.

### Chrome sync watcher throttling (`src/main/main.js`, `src/main/chrome-favicons.js`, `src/main/chrome-import.js`)

- `chromeProfileWatchSignature()` now watches `AccountBookmarks`, `Bookmarks`, `Secure
  Preferences` only. `Preferences` and `Favicons` are rewritten frequently by Chrome while it
  is open and no longer trigger immediate full syncs.
- `startChromeWatcher()` keeps its 3 s tick but enforces `CHROME_WATCH_MIN_INTERVAL_MS = 8000`
  between background syncs; writes during the cooldown are picked up on the next eligible
  tick because the signature is only updated when a sync actually runs. A slow full
  reconciliation (`CHROME_WATCH_PERIODIC_SYNC_MS = 5 min`) catches Preferences-only and favicon
  updates; pending Rattle → Chrome writes still poll every 5 s; manual Sync now is immediate.
- `chrome-favicons.js` memoizes the expensive SQLite copy/query by `dbFile + bookmarkHash`
  instead of DB mtime/size, skipping the read entirely while bookmarks are unchanged; empty or
  failed reads retry at most every 5 minutes. This removes the 300–600 ms main-thread stalls
  observed when Chrome profile files changed every few seconds (present since pass 5).
- `readChromeExtensionsForProfile()` no longer caches an empty miss when both `Secure
  Preferences` and `Preferences` were absent/unreadable, fixing a possible stuck-empty
  extension list while Chrome is mid-write.

### Amazon sign-in flow notes

- No changes were needed to `tab-preload.js`: live probes confirmed the pass-6 Amazon-host
  shim only disables conditional passkey mediation (preventing the OS passkey prompt) and
  leaves explicit passkeys, password, shopping-app and server-rendered OTP flows intact.
- Claim/password DOM matches real Chrome for the same email; `LoginWithOTPButton` is an empty
  server placeholder for non-eligible accounts and is gated by server state
  `login-with-otp-state` (`isLoginWithOTPEnabled`). No fake UI/state is injected.
- Verified working in Rattle: password page → **Sign in with Amazon shopping app** →
  `/ap/cvf/transactionapproval` security-code entry (`Enter security code`, `Verify`,
  `Resend code`). Chrome's extra options for the user are tied to that profile's Amazon
  session/recognized-device cookies and passkey setup; Rattle's fresh profile has no Chrome
  cookies (Chrome cookie/session import is not implemented).

## Optimization pass 8 — whole-app responsiveness

### Shell renderer (`src/renderer/app.js`)

- **Omnibox overlay reuse:** `scheduleSuggestions()` no longer calls `closeDropdown()` on every
  input. While typing, the existing dropdown stays visible and rows are flagged `stale`
  (ignored by mouseenter/click/arrow/Tab/Enter); local suggestions are requested after 15 ms.
  Enter with stale rows submits the typed query. Because the dropdown's `hidden` attribute no
  longer flickers, `popupVisible()`/`syncPageOverlay()` keep a single snapshot for the whole
  focus session instead of calling `setOverlay(true)` + `capturePage()` per character.
- **Resize coalescing:** the resize listener schedules one `requestAnimationFrame` for
  `updateTabWidths()` and debounces the bookmarks-bar rebuild by 110 ms instead of forcing a
  full chip rebuild/measure on every native resize event.
- **Popup re-render:** media/extensions/downloads/menu code remains signature-gated where it
  already was; no new per-state DOM rebuilds were introduced.

### Main process (`src/main/main.js`, `src/main/dnr-engine.js`, `src/main/dnr-filter.js`, `src/main/store.js`, `src/main/chrome-favicons.js`)

- **Tab views:** tab switches hide the previous `WebContentsView` with `setVisible(false)` and
  show the activated one with `setVisible(true)`, keeping views attached to the window. Closing,
  discarding, and overlay snapshotting still detach views. This removes the ~80 ms native
  remove/add work per switch.
- **Extension startup:** `restorePersistedExtensions()` loads extensions with a 35 ms yield between
  light extensions and defers extensions with >2 MB of DNR rule files (plus known AdGuard/Ghost
  IDs) until 0.9 s after restore begins, with 200 ms spacing between heavy extensions.
  `extensionStartupWeight()` is heuristic; static rules still compile as each extension loads.
- **DNR:** `queryWorkerState()` returns `DNR_WORKER_PENDING` during the first 15 s when a
  worker is still booting (wait 1 s, 2 query attempts) so `refreshExtension()` re-schedules a
  check instead of creating a hidden fallback `BrowserWindow`; after the boot window the
  previous retry/bridge/dormant logic applies. `compileRuleSetAsync()` checks elapsed time on
  every rule, yields with `setTimeout(step, 0)` (allowing native events between slices), and
  `normalizeDomainList()` uses character-code validation instead of a regex per domain.
- **Extension content shims:** `prepareExtension()` only injects `rattle-content-shim.js`
  into content scripts/synthetic `<all_urls>` entries when `permissions` contains
  `webNavigation`; existing prepared manifests are normalized (old shim entries removed).
  The content shim defines the `chrome.webNavigation` stub in every frame but returns before
  reporting/hooking history in sub-frames.
- **Store persistence:** `save()` now debounces 180 ms and calls `saveAsync()`, which
  stringifies and writes `.async.tmp` with `fs.promises`, then synchronously renames only if
  its sequence number is still current. `saveNow()` stays synchronous for `before-quit` and
  `window-all-closed`. A `.tmp`/`.async.tmp` race cannot overwrite a newer synchronous save.
- **Chrome sync:** first automatic `syncChromeProfileNow()` + watcher starts ~9 s after launch
  instead of ~2.6 s; `syncChromeFavicons()` returns early without copying/querying the
  Favicons SQLite DB when every bookmarked host already has cached favicon data. Manual Sync
  now is unaffected.
- **Startup tasks:** `registerUserTasks` moved from 1.2 s to 5.5 s; `setShellOverlay()`
  captures at most 5 attempts instead of 24.

### Internal pages (`src/pages/pages-common.js`, `src/pages/history.js`)

- `Intl.DateTimeFormat` instances for time and day labels are cached at module scope.
- History rows are cached by entry id + content/favicon signature, appended via a
  `DocumentFragment`, and use one delegated click listener on `#historyList` for open/remove
  instead of two listeners per row. Row nodes are reused across search re-renders and data
  updates; stale cache entries are pruned.

### Verified limitations

- Heavy extension service workers still run their own initialization CPU (fresh-profile
  AdGuard+Ghost ~46 CPU-s over 45 s versus ~1.25 CPU-s with both disabled). DNR static rule
  compilation still runs on the main thread in sliced tasks; very large requestDomains lists
  remain a single long slice. Blocking tabs/view overlay snapshots still pause the live page
  while a popup is open (now once per popup/focus session instead of per keystroke).

## Optimization pass 9 — AdGuard lifecycle, Prime Video, and request hot paths

### Extension shim and service-worker cache

- `rattle-sw-shim.js` now relays the full document lifecycle in order:
  `onBeforeNavigate` → `onCommitted` → `onDOMContentLoaded` for `committed` content messages,
  and `onCompleted` for `completed` messages; `history` messages emit only
  `onHistoryStateUpdated`. Details carry real `tabId`, `frameId`, `url`, `transitionType`,
  `parentFrameId: -1`, `documentLifecycle: 'active'`, and a timestamp. AdGuard (and other
  `webNavigation` consumers) can now build per-tab frame contexts and `preparedCosmeticResult`
  before `onCommitted`, which triggers cosmetic CSS and scriptlet injection.
- `prepareExtension()` writes service-worker wrappers named
  `rattle-sw.<shim-fingerprint>.js` (in the original worker's directory) and updates
  `manifest.background.service_worker`. Chromium caches `importScripts()` dependencies with
  the top-level service worker script; when only `rattle-sw-shim.js` changed, the cached old
  worker kept running. A versioned wrapper path forces a new worker registration on every shim
  revision; stale versioned wrappers are removed. Existing metadata is preserved so the
  original worker path (`pages/background.js`) is never overwritten by a wrapper.
- `tab-preload.js` extends conditional-WebAuthn suppression to `primevideo.com` in addition to
  `amazon.*`, so Prime Video sign-in cannot arm the OS conditional-passkey prompt.

### DNR engine (`src/main/dnr-engine.js`, `src/main/dnr-filter.js`)

- `DnrEngine` keeps a flat `activeSets` array rebuilt whenever an extension's active rulesets
  change. `decide()` no longer calls `hasActiveRules()` (which looped all extensions) or
  iterates the extension map for normal matching; allow-all handling only scans extensions
  when the `allowAll` map is non-empty and the request is not a frame navigation.
- `createContext()` no longer allocates `url.toLowerCase()` per request; the Aho-Corasick scan
  folds ASCII letters in place. Trailing host dots are stripped with a char loop instead of a
  regex replacement.
- Filter list compilation, pending worker queries, and bounded host-result caches are
  unchanged from pass 8.

### Identity headers (`src/main/main.js`)

- Header rewriting for `onBeforeSendHeaders` is a session-level function (`rewriteIdentityHeaders`)
  instead of a per-request closure. Required Chrome identity headers use a canonical-key fast
  path with a lazily built lowercase map only if casing differs. High-entropy `sec-ch-ua-*`
  headers are skipped entirely unless the origin has stored `Accept-CH` hints (or a canonical
  high-entropy key already exists), removing up to nine header-name scans per request. Origin
  lookup for Accept-CH uses string slicing rather than `new URL()` on every resource request.

### Verified outcomes

- AdGuard on YouTube (real ruleset): home `ytd-ad-slot-renderer` 0, `adShowing: false`; watch
  page `adShowing: false`, `videoAd: false`, zero ad request entries.
- Prime Video sign-in entry verified in dev and packaged builds: profile menu expands, Sign In
  opens Amazon SSO with `#ap_email`, email submit returns the sign-in page; conditional-passkey
  suppression now applies on `primevideo.com` too.
- `npm.cmd test` 112/112, smoke 54/54; packaged and production VMP signed.

## Optimization pass 10 — Prime Video code helper, modifyHeaders, extension relay

### Prime Video code-signin helper (`src/preload/tab-preload.js`)

- Runs top-frame only on `amazon.*` HTTPS pages via `contextBridge.executeInMainWorld`.
- Stores `rattle.amazonCode.return` / `.email` / `.time` in tab `sessionStorage` (15-minute max age);
  return URL is validated to `https://amazon.*/ap/signin...` so it cannot redirect off-Amazon.
- Detects Prime Video SSO from query/form/openid return URL (`amzn_prime_video`, `primevideo`).
  When on `/ap/signin` or `/ax/claim` without Amazon's native `#auth-signin-via-mshop-section`,
  injects a labelled `#rattle-code-signin` panel with `#rattle-code-signin-btn`. Clicking stores
  state and navigates to the official regular Amazon `usflex` sign-in URL (not a fabricated code UI).
- On the regular flow, pre-fills saved email into `#ap_email_login` / `#ap_email` /
  `input[name=email]` using the native setter + input/change events, and inserts a hint above
  `#auth-signin-via-mshop-section` (Amazon's server-rendered shopping-app button).
- On a subsequent non-auth Amazon page (`/ap/` and `/ax/` excluded), if signed-in markers are
  present (`#nav-item-signout`, `[data-nav-role="signout"]`, hello label), clears state and
  `location.replace(savedReturnUrl)` so Prime Video completes SSO. Retries up to 8 × 400 ms for
  hydration; scanner runs after DOMContentLoaded.

### DNR modifyHeaders (`src/main/dnr-filter.js`, `src/main/dnr-engine.js`, `src/main/main.js`)

- `compileRule` accepts `action.type === 'modifyHeaders'` with validated
  `requestHeaders`/`responseHeaders` arrays (`header`, `operation` in `set|append|remove`, `value`
  required except for `remove`). Empty/invalid arrays reject the rule.
- Modify rules are pushed into `state.modifyRules` and excluded from host/token/AC/always indexes,
  so normal block/allow matching and its hot path are unchanged (no per-request scan for header
  rules). `CompiledRuleSet.matchModifyRules(ctx, direction)` scans only the dedicated list, checks
  directional headers, uses standalone host/URL checks for simpleDomain/hostRegex/literal kinds,
  and returns matches sorted ascending by priority then id.
- `DnrEngine` tracks `hasModifyRequest` / `hasModifyResponse` in `rebuildActiveSets()`.
  `filterHeaders(details, headers, direction)` resolves matching rules across active sets, applies
  operations case-insensitively, keeps response values as arrays / request values as strings, and
  returns whether anything changed. Not installed as a new Electron listener: `main.js` calls it
  from the existing `rewriteIdentityHeaders` (`onBeforeSendHeaders`) and `onHeadersReceived`
  callbacks only when the corresponding flag is set.
- Live verification: session CSP rules appended `script-src-attr 'none'` on cruciverba.it and
  `script-src 'none'` on deloplen.com document responses; static AdGuard rulesets contain
  block/allow/allowAllRequests only, so the modify list stays small (725 rules).

### Extension shim (`src/main/extension-compat.js`)

- `rattle-content-shim.js` sets a per-frame isolated-world guard (`__rattleCompatContentShim`) so
  prepending it to multiple content-script entries or the synthetic entry does not duplicate
  navigation messages.
- Sub-frames now relay committed/completed; SW shim builds details with real sender `frameId`,
  `parentFrameId: frameId === 0 ? -1 : 0`, and `transitionType: 'link' | 'auto_subframe'`.
  History patching, popstate, and action-click relays stay top-frame-only.
- Shim content change moves `SHIM_FINGERPRINT` to `d19f2bcac5...`; versioned wrappers migrate
  enabled extensions on the next launch.

### Verified outcomes

- `npm.cmd test` 113/113; smoke 54/54 (one transient Ctrl+L focus timeout on first run, immediate rerun 54/54).
- Broad AdGuard probe: network blocks (doubleclick, amazon-adsystem), local redirect resource
  (googlesyndication), generic cosmetic hiding on example.com, CNN load, CSP modifications live.
- Prime Video helper verified on packaged build (visible panel, click → official `usflex` flow,
  prefilled email, native shopping-app button + hint).
- Packaged: 310.8 MB / 21 files, app.asar 1.08 MB, exe 239.47 MB, VMP signed (1301 days), app reopened.

## Optimization pass 11 — Amazon WebAuthn suppression and one-click code routing

### WebAuthn suppression (`src/preload/tab-preload.js`)

- `amazon.*` and `primevideo.com` main-world shim now wraps both
  `CredentialsContainer.prototype.get` and `.create`. On Amazon hosts:
  - `get({ publicKey })`, `get({ mediation: 'conditional' })`, and `get({ mediation: 'required' })`
    reject with `DOMException(..., 'NotAllowedError')` before Chromium can launch the native
    Windows Security passkey/QR dialog.
  - `create({ publicKey })` is rejected the same way.
  - Non-public-key credential requests fall through to the native implementation.
- `PublicKeyCredential.isConditionalMediationAvailable` and
  `isUserVerifyingPlatformAuthenticatorAvailable` resolve false; `getClientCapabilities()` keeps
  native values but forces `conditionalGet`, `passkeyPlatformAuthenticator`, `hybridTransport`,
  and `userVerifyingPlatformAuthenticator` to false. Other hosts are untouched.
- Verified in `probe-webauthn-guard.mjs` on amazon.com and primevideo.com (explicit get,
  conditional get, create all reject; capability probes false).

### Helper auto-routing (`installAmazonCodeSigninHelper`)

- New per-attempt `sessionStorage` flags: `rattle.amazonCode.continueAuto` and
  `rattle.amazonCode.mshopAuto`, cleared on sign-in completion and when helper button is clicked.
- On saved-return sign-in page (`returnUrl && isSigninPage`):
  - Prefills `#ap_email_login` / `#ap_email` from saved email as before.
  - If email input value equals saved email, no native mshop section yet, and `continueAuto` unset,
    sets flag and clicks `#continue` submit once after 180 ms.
  - If native `#auth-signin-via-mshop-section` exists and `mshopAuto` unset, sets flag and clicks
    its submit/button/link once after 180 ms; the Rattle hint stays above it for manual fallback.
- Result: Prime SSO email page → helper click → regular Amazon `usflex` email page (auto Continue)
  → password page with native shopping-app section (auto click) → official
  `/ap/cvf/transactionapproval` code screen. After code verification, signed-in detection returns
  the tab to the saved Prime Video SSO URL. No password is entered or scraped.

### Verified outcomes

- Packaged helper probe lands directly on the transactionapproval code screen with storage flags
  `mshopAuto=1` / `continueAuto=1`; dev probe identical.
- Passkey guard probe confirms no Amazon/Prime WebAuthn request can reach native UI.
- `npm.cmd test` 113/113; smoke 54/54; packaged 310.8 MB / 21 files, app.asar 1.09 MB, exe 239.47 MB,
  VMP signed 1301 days, app reopened.

## Optimization pass 12 — deferred heavy blockers, DNR memory reclaim and extension API shims

### Deferred heavy extensions (`src/main/main.js`)

- `extensionStartupWeight(ext)` returns 100 for `.rattle-compat.json` `deferSwStartup`, manifests with
  total `declarative_net_request.rule_resources` bytes >2 MiB, and known AdGuard/Ghost ids; light
  workers still load sequentially with 35 ms spacing.
- Heavy extensions are prepared (`prepareExtensionForLoad`) and **pre-registered** with the DNR engine
  (`dnrRegisterExtension(ext.path, null, ext)`, `loaded = null`) without calling `loadExtension`.
- `heavyExtensionController = { ready, ensure(reason) }` deduplicates the deferred load. It loads the
  heavy extensions once on the first web navigation, extension options/action, or popup navigation;
  `navigateTab`, `ensureTabView`, `wireTab` `will-navigate`/`did-start-navigation` and
  `registerPopupWindow` start/await it, using the existing `tab.navToken` to drop stale navigations.
- There is deliberately no idle timer: New Tab launches never start AdGuard/Ghost workers.

### DNR pre-registration and memory (`src/main/dnr-engine.js`, `src/main/dnr-filter.js`)

- `registerExtension(dir, loaded, storeExtension)` accepts `loaded = null` for pre-registration,
  marks `preRegistered`, scans workers, and schedules `refreshExtension`; a later real
  `loadExtension` with the same directory keeps the compiled rule sets and just rescans/refreshes.
- Deferred blockers (`deferSwStartup`) no longer need a running worker at launch:
  `refreshExtension` compiles manifest-enabled static rule sets, then if no worker is attached calls
  `syncPersistedDynamicRules(ext)` to read Chromium's persisted
  `Partitions/<partition>/DNR Extension Rules/<runtimeId>/rules.json`, avoiding a forced worker or
  hidden bridge renderer. Static fingerprints (path/size/mtime/disabled ids) skip recompiles.
- Heavy compile brackets (`beginHeavyCompile`/`endHeavyCompile`, >1 MB static files or >2000 runtime
  rules) feed a debounced 900 ms idle `collectMainGarbage()` that lazily exposes V8 GC and reclaims
  JSON parse/compile peaks.
- `dnr-filter.js`: char-code fast path for `||host^` simple-domain filters, `for...in` condition
  scanning, and `setImmediate` sliced compilation (10 ms budget, clock check every 16 rules).

### Extension API shims (`src/main/extension-compat.js`)

- SW shim version `209f28a171`: adds missing Electron extension APIs used at service-worker top level
  by Claude and others: `tabGroups.Color`/events, `debugger.onEvent`/`onDetach` + command stubs,
  `downloads` (including `onCreated`), `commands.onCommand`, full `tabs` method/event stubs (created
  even when Electron omits `chrome.tabs` in SW contexts), `windows` events, `scripting`, `offscreen`,
  `identity`, `idle`, `alarms`, and in-memory `storage.session`.
- Unregistered-worker debug logging is deduplicated per runtime id.

### Verified outcomes

- Full-profile New Tab probe: shell ready 301–325 ms; 6 light SWs only; no AdGuard/Ghost SW by 16 s;
  total private ~644 MB at 4 s / ~607 MB at 16 s; browser private ~251 MB after idle GC.
- First-nav probe: example.com target 410–679 ms; all 8 SWs attached; doubleclick fetched as a
  Ghost redirect to local `nooptext.js`, amazon-adsystem rejected; cosmetic selectors hidden; no
  Extension Error logs.
- AdGuard broad probe: network blocks + googlesyndication local redirect + CNN cosmetic + CSP
  modifications verified.
- `npm.cmd test` 113/113; smoke 54/54; packaged 310.8 MB / 20 files, app.asar 1.11 MB, exe 239.47 MB,
  VMP signed (1301 days), app reopened (10 processes / ~582 MB private on real profile).

## Optimization pass 13 — hang-proof navigation, extension API bridge, self-healing extension files

### Hang-proof navigation (`src/main/main.js`)

- Problem in pass 12: `awaitHeavyExtensionsLoaded()` awaited `controller.ensure()` forever, and
  `restorePersistedExtensions().loadOne` awaited `session.loadExtension` with no timeout and ran
  the heavy extensions serially. One slow/stuck extension blocked every first web navigation, so
  the tab spinner never stopped.
- `awaitHeavyExtensionsLoaded(reason, timeoutMs)` now races the shared controller promise against
  `HEAVY_EXTENSION_WAIT_TIMEOUT_MS = 4500` ms (timer unref'd); `runAfterHeavyExtensions()` calls
  the continuation via `.then(run, run)`, so allow/reject/timeout always runs it.
- `loadOne` races `loadExtension` against `EXTENSION_LOAD_TIMEOUT_MS = 4000` ms. On timeout the
  extension stays enabled and a late `loadExtension` resolution still calls `dnrRegisterExtension`.
- Light and heavy restore run in parallel (`Promise.all([lightLoadPromise, ...heavyLoads])`), and
  each heavy extension load is independent, so a slow blocker no longer delays the rest.
- Navigation tokens (`bumpTabNavToken`) let `navigateTab`, `ensureTabView`, `will-navigate` and
  `stopLoading` cancel stale deferred loads. `did-start-navigation`/`did-start-loading` set
  `isLoading`; `did-stop-loading`, `did-navigate`, `did-fail-load`, renderer-gone and a 250 ms
  `ERR_ABORTED` reconciliation clear it. Synchronous `loadURL` throws in `ensureTabView` and
  `showSafetyWarning` also reset `isLoading`.
- `loadOne` checks `session.extensions.getAllExtensions()` first and reuses an instance already
  loaded by Chrome-profile sync instead of failing/starting a second worker.

### Extension API bridge (`src/main/extension-worker-bridge.js`, `src/preload/extension-bridge-preload.js`, `src/main/extension-compat.js`)

- `ExtensionWorkerBridge.install(session)` listens to `session.serviceWorkers`
  (`running-status-changed`, `registration-completed`), scans `getAllRunning()`, resolves each
  worker's `scope` (`chrome-extension://<id>/...`), and listens on `worker.ipc` for
  `rattle-ext-api-request`. Responses are sent to that worker as `rattle-ext-api-response`;
  events are sent as `rattle-ext-event` to every running worker (`broadcast`) or one extension
  (`sendToExtension`).
- The SW preload exposes `__rattleExtBridge.invoke(method, ...args)` (promise keyed by request id;
  guarded `setTimeout` because the service-worker preload scope has no DOM timers) plus
  `on/off(channel, listener)`. The shim in `extension-compat.js` detects it and implements:
  - `chrome.tabs`: `query/get/create/update/remove/reload/goBack/goForward/duplicate/highlight/move/discard`,
    events `onCreated/onUpdated/onRemoved/onActivated/onMoved/onHighlighted` (note `onUpdated`
    receives `(tabId, changeInfo, tab)`).
  - `chrome.windows`: `getAll/get/getCurrent/getLastFocused/create/update/remove`, events
    `onCreated/onRemoved/onFocusChanged`.
  - `chrome.downloads`: `search/download/cancel/pause/resume/open/show/erase/getFileIcon`, events
    `onCreated/onChanged/onErased`; main maps download store records to Chrome `DownloadItem`
    fields (numeric ids, ISO times, `in_progress`/`complete`/`interrupted` states).
  - `chrome.storage.session`: per-extension in-memory map on the bridge (`get/set/remove/clear/getBytesInUse`).
  - `chrome.scripting`: `executeScript` (function source + JSON args, or files), `insertCSS`
    (main frame via `webContents.insertCSS` user origin, subframes via injected `<style>`),
    `removeCSS` (tracks inserted CSS keys per numeric tab id), and registered content scripts.
  - `chrome.alarms`: real in-memory timers in the shim.
- Main handlers in `buildExtensionWorkerHandlers()` read/write real browser state using numeric
  extension tab ids (`extTabIdByObject` / `extTabRefs`), tab/window lifecycle hooks
  (`createTab`, `activateTab`, `closeTab`, `moveTab`, `setPinned`, focus/blur, close window)
  broadcast extension events; download store transitions emit created/changed/erased events.
- `scripting.executeScript` resolves `target.tabId` → tab, selects frames with
  `framesForExtensionInjection` (`frameIds` containing 0 ⇒ main frame; `allFrames` capped at 24),
  runs `WebFrameMain.executeJavaScript` under `promiseWithTimeout` (3 s), and reports the main
  frame as Chrome `frameId: 0` (previously leaked Chromium's internal `frameTreeNodeId`, e.g. 2).
- Registered content scripts (`registerContentScripts`/`updateContentScripts`/
  `unregisterContentScripts`/`getRegisteredContentScripts`) are stored per runtime id in
  `extensionRegisteredScripts`. On `did-navigate`, `document_start` scripts are injected;
  on `did-stop-loading`, `document_end` scripts run and `document_idle` is scheduled after
  350 ms. Matching uses URL patterns; injection reads files from the installed extension dir
  (`readExtensionInjectionFiles`, path-traversal guarded), and per-tab/URL dedupe keys are reset
  on navigation/tab close.

### Self-healing extension files (`src/main/extension-files.js`, `src/main/chrome-sync.js`, `src/main/main.js`)

- Chrome packages extension files with fixed 1980 mtimes, so same-size + same-mtime comparisons
  missed same-version content replacements. `filesHaveSameContent` compares file bytes in
  256 KB chunks when size+mtime match; both `copyDirSafe` (hard-link reuse) and
  `syncDirectoryInPlace` use it.
- `sourceDirStamp(dir)` = truncated directory mtime + manifest size + manifest mtime — a cheap
  stamp for same-version re-extracts. Extension records persist `sourceStamp`.
- `verifyExtensionFiles(dir)` checks manifest exists/parses/has `manifest_version`, the MV3
  `background.service_worker` (or MV2 scripts/page) exists, and resolves relative `import` /
  `importScripts` up to 10 files and 256 KB each (skips larger bundles after existence check).
- `main.js ensureExtensionFilesHealthy(ext)` runs before every restore load (light and heavy);
  on failure it finds the newest Chrome version directory (`findChromeExtensionSource`) and
  repairs via `replaceDirFromSource`, recording the new stamp.
- `chrome-sync.js updateExistingExtension` records stamps, repairs when health/stamp/version/
  source/path differ, adopts healthy legacy records once without recopying, and still applies
  enabled/disabled toggles during adoption. Initial and non-initial sync both check stamps;
  unchanged ticks do not copy or reload.

### Verified outcomes (pass 13)

- `npm.cmd test` 117/117 (new unit tests for stale loader health check, bridge session-storage
  isolation, same-version sync repair/no-reload); smoke 54/54.
- `probe-first-nav`: shell 366 ms, example target 283 ms, all 8 SWs attached, cosmetic selectors
  hidden, doubleclick redirected to Ghost `nooptext.js`, amazon-adsystem rejected, no errors.
- `probe-fast-start`: shell 381 ms; 6 light SWs only through 16 s; total private ~655 MB at
  4–8 s, ~635 MB at 11 s, ~614 MB at 16 s; browser private ~255 MB.
- `probe-bridge`: tabs/windows/storage.session/create/pin/get/executeScript
  (`{frameId:0,result:7}`) and tab events verified.
- `probe-registered`: register/update/unregister + `document_idle` injection verified on example.org.
- `probe-adguard-broad`: AdGuard `insertCSS` (256 KB) + 4 `executeScript` callbacks 0 failures;
  network blocks/redirects and CSP modifications verified; CNN 21–44/200 hidden depending on run.
- `probe-stuck2`: prewarm nav 64 ms, will-navigate 584 ms, cancel/stop loading:false with 0 stray
  targets, new example.org tab loads.
- Packaged build: 310.9 MB / 21 files incl. `.sig`, app.asar 1.19 MB, exe 239.47 MB, production
  VMP signature verified (1301 days left), app reopened (11 processes, ~639 MB private at ~6 s);
  packaged `probe-bridge-packaged.mjs` verified tabs/windows/storage.session/scripting and
  example.com + example.org navigation in the signed build.

### Remaining limits (pass 13)

- First navigation still waits ~0.3–0.7 s for deferred blockers; the 4.5 s cap is a safety net, not
  the normal path.
- Bridge covers tabs/windows/downloads/scripting/storage.session/alarms, not `debugger`,
  offscreen internals, identity OAuth or webRequest filtering-log streams.
- Registered content scripts are best-effort (document_start/end/idle, all-frames cap 24), session-only.
- Idle GC does not shrink retained DNR compiled rules; no literal 10×/185×/8× claims.

## Optimization pass 14 — audit-driven hot-path and correctness fixes

### Main-process data and lifecycle

- `Store` now takes optional `{ parsed }` so the early startup read of `profile.json`
  (needed for the graphics-acceleration flag before `app.whenReady()`) is reused instead of
  read and parsed a second time. Chromium cache cleanup moved behind a 5.2 s timer.
- Favicons have their own `faviconsVersion`; `Store.setFavicons` no longer bumps
  `collectionsVersion` or resets the bookmark index. `shellState`, `internalSliceCache`,
  `internalPageSignature` and the renderer bookmarks-bar cache now track bookmark and favicon
  versions independently, so an icon fetch no longer re-sends bookmarks or rebuilds the
  bookmarks list. `internalData()` still ships the full payload when a page slice changes.
- `Store._historySearchIndex` reuses normalized lower-case URL/title strings for unchanged
  history entry objects when rebuilding after a visit; title mutations/content changes are
  detected against the cached raw values.
- Chrome favicon sync checks its memo (`dbFile:collectionsVersion`) before scanning
  bookmarks or hashing URLs; the all-cached fast path resets the memo cleanly.
- Registered content-script injection caches compiled URL-pattern regexes, extension dirs
  and file contents (keyed by path + mtime/ctime/size/inode); per-tab injection keys and
  pending idle timers are cleared at navigation start/navigate rather than accumulating per URL.
- Extension teardown clears registered scripts, cached dirs, injected keys and
  `storage.session` per runtime id; download ID maps prune on remove/clear; tab lifecycle
  events return before building payloads when no extension workers are attached.
- `chrome-sync.js` writes a fresh state object to `chrome-sync-state.json` instead of mutating
  the cached parse result, so a failed write cannot poison the next tick's signature comparison.
- DNR `runtimeRulesFingerprint` hashes the actual rule content so same-shape rule edits
  invalidate the compiled snapshot.
- `chrome.alarms` periodic timers now fire repeatedly; the old closure compared the new alarm
  object against the previous one and stopped after the first tick. The worker bridge handler
  lookup rejects `Object.prototype` names.
- `tab-preload.js` caps deferred hidden-tab play/auto queues at 32 media elements so detached
  media walked by background pages cannot be retained without bound.

### Renderer and internal pages

- `applyState` hot path: open menu/extensions menu/downloads bubble/tab-search/omnibox dropdown
  renders are signature-guarded; media bubble computes its signature before measuring geometry;
  `updateSnapshotPosition` only writes styles when the bookmarks-bar offset changes; translate
  reset is guarded by tab/status signature and `translateBusy`, preserving “Translating…” and
  error text across unrelated state broadcasts.
- Omnibox remote suggestions are debounced 110 ms, cancelled on new input/close, and identical
  dropdown rows are not rebuilt.
- `bookmarks.js` builds folder paths/counts and child lists in one pass and caches bookmark row
  nodes; `history.js` caches the sorted view, requests favicons only on data changes and prunes
  its row cache using the full history list; `downloads.js` caches rows by content signature;
  `find.js` debounces query IPC 70 ms and flushes immediately on Enter/F3.
- Remaining known opportunities: full-profile JSON stringify in `Store.saveAsync`, full internal
  data payload per page slice, per-request DNR header URL context rebuild, and settings page
  filter text caching.

### Verified outcomes (pass 14)

- `npm.cmd test`: **121/121**; smoke **54/54**; new page probe (`probe-pages-pass14.mjs`) renders
  Bookmarks/History/Downloads from real-profile data and handles rapid search input without errors.
- `probe-bridge.mjs`, `probe-registered.mjs`, `probe-adguard-broad.mjs`, `probe-stuck2.mjs` pass;
  first-nav/fast-start remain in the same functional state (single-run timing varies on the dev
  machine; no clean A/B benchmark claimed).
- Packaged build: 310.9 MB / 21 files, app.asar 1.20 MB, exe 239.47 MB, production VMP signature
  valid (1301 days), reopened (11 processes / ~639 MB private); packaged bridge probe passed.

## Optimization pass 15 — autoplay policy regression and internal payload cuts

### Autoplay policy state machine

`tab:autoplay-engaged` returns `{ engaged, active, blockUntilGesture }`. The tab preload
maps that to one of four main-world modes:

| Condition | Mode | Behaviour |
|---|---|---|
| Incognito or unengaged origin | `block` | Audible `play()` rejects with `NotAllowedError`; first pointer/key/touch unlocks. |
| Engaged, not a link-created tab, active | `allow` | Same-tab omnibox/search navigation and new-window URL opens follow media engagement. |
| Engaged, not link-created, background tab (`active: false`, no `blockUntilGesture`) | `defer` | Session-restore/extension-created engaged background tabs: `play()` promises queue and autoplay `play`/`playing` events pause + queue media while hidden; first `visibilitychange` to visible flushes with native `play()`. |
| Engaged, link/bookmark/`window.open` tab (`blockUntilGesture: true`) | `gesture` (foreground **or** background — pass 16) | Audible play requests queue (pending promise, no `NotAllowedError`, no paused overlay) while hidden **and after tab activation**; only the first pointerdown/mousedown/touchstart/keydown in the page flushes them. Pass 15 used `defer` for background link tabs and auto-started on activation; pass 16 removed that for link-created tabs. |

The `blockAudibleAutoplay` flag is cleared once the user interacts (`tab:user-input`) or types in
the omnibox (`nav:go`/`nav:search`). `contextForRequest` in `DnrEngine` separately caches parsed
request contexts (bounded 1024) across `onBeforeRequest` and header hooks.

**Pass 17 trusted-input-only rule:** the preload gate never reads `navigator.userActivation`
(which extension/helper `executeJavaScript(..., true)` injections set even though the user did
not interact). `unlocked` is set only by trusted window `pointerdown`/`mousedown`/`touchstart`/
`keydown` events (`event.isTrusted`), and `tab:user-input` ignores synthetic page events.
`main.js` no longer passes `userGesture=true` when injecting registered content scripts,
`scripting.executeScript`/`insertCSS`/`removeCSS`, the Chrome-compat identity shim, the
focus-reclaim `activeElement` probe, or Translate DOM read/write; only intentional user-action
media commands keep their gesture flag. Reproduced failure: with the real profile + extensions,
YouTube's hidden new tab had `navigator.userActivation.isActive === true` and played while
hidden; after pass 17 the same probe stayed paused while hidden and after activation until a
trusted key event.

### Internal page data slices

- `internalPageKind(host)` canonicalises `password-manager`/`passwords` and
  `new-tab-page`/`newtab` before routing.
- `BrowserWindowController.internalDataForHost(kind)` returns only fields read by that page:
  - `history`: `{ history, favicons }` where favicons are filtered to hosts present in history
  - `bookmarks`: `{ bookmarks, favicons }` filtered to bookmark hosts
  - `newtab`: `{ shortcuts, favicons }` filtered to shortcut hosts
  - `downloads`: `{ downloads }`
  - `extensions`: `{ extensions }`
  - `passwords`: `{ passwords, passwordVaultEncrypted, favicons }` filtered to vault origins
  - `settings`: `{ settings, account, sync, system }`
  - `ai-mode`: `{ ai }`
  - anything else: full `internalData()`
- `bootstrapFor`, `INTERNAL_DATA`, `broadcastInternalDataNow` (one slice per controller+kind
  per broadcast) and `handleInternalAction` responses all use the slim slices; the renderer
  pages assign the action response directly to their local `data`, so the slice includes every
  field those pages read. Favicon slice maps are cached by history/collections/favicons version
  (or shortcut/password URL list).
- `settings.js` caches lowercase search haystacks per section and invalidates them on render,
  inline notes, sync notice and privacy note changes.
- `renderer/app.js` caches the omnibox security icon `<use>` node at startup.

### Verified outcomes (pass 15 / pass 16 autoplay update)

- Unit **122/122**, smoke **57/57** after pass 16 (56/56 at pass 15); first-nav shell 440 ms /
  example 289 ms; fast-start shell 481 ms, 11 processes, 538 MB private at 16 s, 6 light SWs.
- Real YouTube foreground probe stayed paused 10 s then played after pointer input (large play
  button 0×0). Real YouTube background probe in pass 16 stayed paused/hidden 10 s, stayed paused
  at 0 for another 10 s after tab activation (large play button 0×0), and played only after
  pointerdown (`currentTime` 2.48 → 10.01 s). Pass 15 had flushed on activation.
- Pass 17 real-profile + 9-extension probe: hidden YouTube tab paused at 0 for 10 s including
  `themeRefresh=1` reload, stayed paused 10 s after activation (large play button 0×0), played
  after trusted key event (2.49 → 7.53 s); smoke 58/58 includes trusted-click and
  synthetic-event-no-unlock checks; registered-script and broad AdGuard probes pass.
- Remaining limits are listed in `README.md` (save JSON stringify ~1 ms/save on main thread,
  frame-only response `modifyHeaders`, blocking autoplay IPC, full arrays per internal page
  version change).

## Optimization pass 19 — loading-hitch diagnostics and fixes

### DNR worker metadata protocol (`src/main/dnr-engine.js`, `src/main/extension-compat.js`)

- `runtimeRulesFingerprint(kind, rules)` uses native `crypto.createHash('sha1')` over the
  serialized rule array (`kind:count:sha1-base64url`). On the real Ad Block Ghost ruleset
  (10,873 rules / 11.79 MB JSON) this takes ~36 ms warm instead of ~179 ms with the old JS
  character loop.
- The service-worker shim's state provider computes the same framed SHA-1 for dynamic and
  session rules with WebCrypto `crypto.subtle.digest('SHA-1', ...)` in the extension worker,
  caching the full state and metadata until a wrapped DNR update invalidates them. Empty rule
  arrays produce `''` so they compare equal to an extension with no runtime rules.
- `queryWorkerState(ext)` asks for metadata first (`{ options: { full: false } }`). If the
  dynamic and session fingerprints equal `ext.dynamicFingerprint` / `ext.sessionFingerprint`,
  `refreshExtension()` only updates enabled/disabled ruleset metadata and static rulesets — it
  never transfers the 10+ MB rule arrays or hashes on the main thread. On a fingerprint change
  it requests `{ full: true }`, compiles the runtime ruleset, and records the fingerprint.
  Older/bridge state providers that ignore options still return full arrays and continue to work.

### Deferred heavy extension runtime (`src/main/main.js`)

- Heavy blockers (`extensionStartupWeight(ext) >= 100`, currently AdGuard AdBlocker and Ad Block
  Ghost) are pre-registered with the DNR engine from disk at startup, keeping network filtering
  active without `loadExtension`.
- First navigation no longer calls `ensureHeavyExtensionsLoaded('navigation')`; only explicit
  `chrome-extension://` heavy-target navigations and extension action/options UI calls wait for
  the heavy runtime. Pass 19 scheduled a 4 s idle auto-load from `did-stop-loading`; pass 20
  removed that because booting both workers still produced 150–200 ms main-thread stalls while
  the user was browsing (and the startup New Tab often finished before the controller existed).
  Now the heavy runtime loads only when a window fires `blur` or `minimize` (timer 1.5 s,
  cancelled by navigation, skipped/retried while a tab is loading) or when its extension UI is
  opened; idle-triggered loads load the two blockers 1.2 s apart instead of concurrently. DNR
  static and persisted dynamic rules remain active from launch regardless.
- Light extensions still restore at startup; the controller exposes `loading`/`ready` states so
  idle loading only happens once.

### Cache cleanup and taskbar tasks (`src/main/main.js`)

- `directorySizeBytes()` / `cleanupProfileCaches()` are async (`fs.promises.readdir/stat/rm`) and
  scheduled at 6.5 s. Cache budget is 192 MB (Chromium's `disk-cache-size` is 128 MB plus index
  overhead; the old 128 MB cap wiped the normal 143.6 MB warm cache every launch), Code Cache
  192 MB, GPUCache 32 MB.
- `registerUserTasks()` is called once via `scheduleUserTasks(15000)` and rescheduled every 4 s
  while any tab is loading, avoiding the ~70–94 ms Windows shell call during early browsing.
- Optional diagnostics: `RATTLE_HITCH_DEBUG=1` appends guarded timing records to
  `<userData>/hitch-debug.log`; `test-output/probe-hitch.mjs` supports `PROFILE_MAIN`,
  `PROFILE_DELTAS`, `MAIN_SLOW` and `TRACE_EMIT`.

### Verified outcomes (pass 19)

- Unit **122/122**, smoke **58/58**; packaged real-profile probe: Google wall 756 ms / load
  396 ms / mainLag max 13 ms; YouTube wall 2,829 ms / nav 1,033 ms / mainLag max 14 ms; Netflix
  mainLag max 15 ms; shell rAF gaps ≥ 34 ms = 0; worker meta fingerprint matched persisted
  `dynamic:10873:qCHAgsea4c-yQrHfo3qOLgoyh6Q` with no full-rule transfer.
- Packaged/signed build: 310.9 MB / 21 files, `app.asar` 1.22 MB, exe 239.47 MB, VMP valid
  1300 days, app reopened.

### Verified outcomes (pass 20)

- Unit **122/122**, smoke **58/58**.
- Packaged full live-profile copy probe (Chrome sync, threat feed, cache cleanup, Widevine
  enabled; 11-tab restored-session active click test: `did-navigate` ~0.1 s, `did-finish-load`
  ~1.6 s after click): Google wall 768 ms / load 403 ms / mainLag max 13 ms; YouTube wall
  1,477 ms / load 1,067 ms / max 13 ms; Netflix wall 2,014 ms / load 1,656 ms / max 14 ms;
  warm Google wall 668 ms / load 311 ms / max 15 ms; shell rAF gaps >= 34 ms = 0. A 10 s page
  load was not reproduced in the copy probe.
- 9.5 s idle tail mainLag max 74 ms (one sync/GC event); previous heavy-worker idle boot spikes
  of 156/208 ms are gone because heavy blockers no longer auto-load during active browsing.
- Memory Saver soft budget is now adaptive (8% of RAM, 640 MB floor, 1.5 GB cap; 30 s minimum
  age for pressure eviction) instead of a fixed 560 MB; prevents discard/reload churn on a
  32 GB machine while idle tabs still sleep after 2 minutes.
- Packaged/signed build: 310.9 MB / 21 files, `app.asar` 1.23 MB, exe 239.47 MB, VMP valid
  1300 days, app reopened (11 processes / ~650 MB private / ~1,202 MB working set).
- Honest limits: YouTube/Netflix still need ~1.5–2.3 s wall / ~1.1–1.9 s load in the probe;
  heavy blocker cosmetic filters only boot on blur/minimize or extension UI; no 10 s load
  reproduced; no literal 10x/185x/8x claims.

## Optimization pass 21 — YouTube start, lossy Wi-Fi/Ethernet recovery, media-tab warmth

### Network recovery (`src/main/main.js`, `src/renderer/app.js`)

- **Failed-URL bug fixed:** `did-fail-load` now prefers Chromium's `validatedURL` when it is `http(s)` before falling back to `tab.url`. Page-initiated failures (link click/redirect/CDP) happen before `did-navigate` updates `tab.url`, so the old retry/show-error path reused the previous page URL and could silently bounce back to it.
- **Transient retry backoff:** `TRANSIENT_NET_ERROR_CODES` = `-7` (TIMED_OUT), `-21` (NETWORK_CHANGED), `-100` (CONNECTION_CLOSED), `-101` (CONNECTION_RESET), `-102` (CONNECTION_REFUSED), `-105` (NAME_NOT_RESOLVED), `-106` (INTERNET_DISCONNECTED), `-109` (ADDRESS_UNREACHABLE), `-118` (CONNECTION_TIMED_OUT), `-324` (EMPTY_RESPONSE). `TRANSIENT_RETRY_DELAYS_MS` = `[700, 1500, 3000]` (3 auto retries, ~5.2 s). A fresh `navigateTab()` or successful `did-navigate` resets `autoRetryFor`/`autoRetryCount` and clears the timer.
- **Online recovery:** shell renderer listens for `window` `online` and sends `network:online`; `recoverNetworkErrorTabs()` reloads up to 6 tabs showing transient error pages, active tab first, staggered 900 ms. Only `showingError` tabs whose `tab.error.code` is a transient code and whose `tab.error.url` is `http(s)` are reloaded.
- **Preconnect restored tabs:** `ensureTabView()` calls `preconnectForUrl(target)` for initial `http(s)` loads before creating the view (restored/discarded tabs previously bypassed `createTab`'s preconnect path).
- **Media-tab idle warmth:** `TAB_MEDIA_IDLE_MS` defaults to 10 minutes (`RATTLE_TAB_MEDIA_DISCARD_MS` override) for video hosts (YouTube, Netflix, Prime Video, Hulu, Disney+, Spotify, Twitch, Max, Peacock). `maybeDiscardBackgroundTabs()` uses it for idle discard only when Energy Saver is off; memory-pressure eviction still uses the normal age guard, and other sites keep the 2-minute idle discard.
- **Caches:** `disk-cache-size` 256 MB, `media-cache-size` 96 MB; `cleanupProfileCaches()` budgets Cache 384 MB, Code Cache 256 MB, GPUCache 32 MB.
- **DNR path cache:** `dnr-engine.js` computes the persisted-rules directory once per engine and caches the full `rules.json` path on each extension record, removing repeated `path.join`/`app.getPath` work during refresh loops.

### Verified outcomes (pass 21)

- Unit **122/122**, smoke **58/58** (`npm.cmd test`, `node test\smoke.mjs`).
- Refused-port retry probe (`probe-retry.mjs`, packaged): failures at ~23 ms, ~846 ms, ~2390 ms, ~5431 ms; `rattle://error/` at **5.45–5.60 s** (3 retries, correct failed URL).
- Offline→online probe (`probe-online.mjs`, packaged): error page at **5.46 s**; after server starts and shell `online` fires, recovered page loads in **122 ms**.
- Chrome 156 baseline (`probe-video-chrome.mjs`): `n9pLvDKo62g` first video 1080–1238 ms / loadeddata 1450–1606 ms / playing 1713–2127 ms; `Rctu_sCDeHE` 1140 / 1495 / 2177 ms.
- Rattle packaged live-profile copy (`probe-video.mjs`): `n9pLvDKo62g` ~0.87–1.15 s first video / ~1.1–1.6 s loadeddata / ~1.2–1.7 s playing; `cR1jolmNtuo` ~0.84–0.93 / ~1.09–1.37 / ~1.2–1.48 s.
- Restored 10-tab live session (`probe-video-restore.mjs`): click→target 23–34 ms; first video ~0.95–1.31 s; playing ~1.48–1.86 s (faster-network window) or 2.1–2.26 s (slower window matching Chrome's 2.13–2.18 s).
- Full live-profile probe on the slower-network window: Google 949 ms wall / 594 ms load; YouTube home 2,593 / 1,851 ms; Netflix 4,464 / 4,101 ms (TTFB 2,228 ms); example.com 552 / 196 ms; mainLag max 13–16 ms; one shell rAF gap 106 ms during Google (main lag 13 ms).
- Packaged build before signing: ~311 MB / 20 files, app.asar ~1.23 MB, exe 239.47 MB; signed and reopened by `finish-evs-signup.py --sign-only`.

### Honest limits (pass 21)

- YouTube/Netflix latency is dominated by their own scripts, ads and network responses; Rattle is at Chrome parity, not a literal 1 s for every video.
- App-side retries cannot prevent dropouts or recover in-flight media segments; Chromium/YouTube ABR handles those.
- The live-profile probe copy lacks private Cookies and navigates via CDP rather than UI clicks.

## Fix pass 22 — screenshare stays non-black when Rattle loses focus

### Root cause

Pass 18 set `backgroundThrottling: true` on every WebContents (including the browser shell) and re-enabled native occlusion. Electron's `backgroundThrottling` contract states that when at least one webContents displayed in a BrowserWindow has `backgroundThrottling` disabled, frames are drawn and swapped for the whole window and the other webContents it displays. With every WebContents throttled, covering/focusing another app over Rattle could stop the BrowserWindow's DWM frame presentation; local Electron window-capture probes still held a frozen last frame, but Discord's external Windows Graphics Capture showed black.

### Change (`src/main/main.js`)

- BrowserWindow shell `webPreferences` now sets `backgroundThrottling: false`.
- Tab `WebContentsView` `webPreferences` keep `backgroundThrottling: true`; `applyTabThrottling()` keeps `setBackgroundThrottling(true)` on every tab WebContents; native Windows occlusion stays enabled (`CalculateNativeWinOcclusion` is not disabled).
- Result: when Rattle is covered/unfocused, tab pages still become hidden (`visibilityState: hidden`, rAF stops, video pauses) so heavy hidden tabs do not burn GPU, while the whole window continues drawing/swapping its last composited tab frame so external window shares remain non-black.

### Verification (pass 22)

- New `test-output/probe-capture-video.mjs` serves a looping local video page in Rattle (or system Chrome), captures the Rattle window from a separate Electron `desktopCapturer`/`getDisplayMedia` WGC app, and covers/focuses over it with an always-on-top window.
- Rattle dev (shell unthrottled): covered state `{vis:"hidden", raf frozen, paused:true}`; all covered capture samples non-black; captured frame hash changed across samples (window compositor still presenting frames).
- System Chrome 156 same probe: covered state `{vis:"hidden", raf frozen, paused:true}` and non-black frozen frame.
- Pre-fix packaged build (all WebContents throttled): covered video probe samples all share one frozen hash; covered canvas probe samples in the earlier run also stayed frozen; shell-unthrottled dev canvas probe showed 20/20 non-black covered samples with 10 distinct hashes.
- Unit **122/122**, smoke **58/58**.
- Packaged/signed build verified after repackaging: ~310.95 MB / 20 files, app.asar ~1.23 MB, exe 239.47 MB, VMP valid 1300 days, app reopened.

### Honest limits

- Hidden tab pages intentionally remain throttled (matching Chrome's covered-window behaviour: page hidden, video paused); the fix keeps the window surface presenting frames for external capture instead of blacking out.
- Discord desktop app capture itself cannot be scripted here; the probe uses Electron's Windows Graphics Capture-based desktop capture path and compares against system Chrome.
- Shell `backgroundThrottling: false` adds small compositor presentation work while covered; hidden tab rAF/GPU work stays paused.

## Fix pass 23 - active tab stays presenting while unfocused, with blur-time rAF/GPU guards

### Root cause after pass 22

Pass 22 disabled throttling only on the browser shell and kept every tab throttled under native Windows occlusion. In the covered capture probe the watched video tab reported `visibilityState: hidden`, rAF frozen and video paused, and only the shell WebContents was unthrottled. The user reported the real Discord window share still went black when Rattle lost focus, so keeping the watched tab's own WebContentsView hidden was insufficient: the tab view itself must keep producing fresh frames while covered/unfocused.

### Change

- `src/main/main.js`
  - `CalculateNativeWinOcclusion` is again in the `disable-features` list so native occlusion does not mark the covered/unfocused window hidden.
  - `applyTabThrottling()` throttles background tabs (`setBackgroundThrottling(true)`) and unthrottles only the active tab (`setBackgroundThrottling(false)`), applying background state first and active last for shared `process-per-site` renderers. `activateTab()` calls it.
  - Window `blur` resets the guard baseline and calls `applyBlurRafCapToActiveTab(16 ms)`. Window `focus` calls `endBlurRafCap()` (sends cap 0 and clears state).
  - A 1.5 s unref'ed `_gpuGuardTimer` runs `guardBackgroundGpu()`. While unfocused/minimized it applies the 16 ms cap if missing, re-sends the current cap idempotently (so navigations while blurred get capped), and reads GPU process `cumulativeCPUUsage` delta across samples. At >= 1.0 CPU core for two consecutive samples it lowers the active tab cap to 150 ms; already-heavy tabs return early. `activateTab()` migrates the cap between tabs; window close clears the timer/state.
  - Constants: `BLUR_RAF_CAP_MS = 16`, `HEAVY_BLUR_RAF_CAP_MS = 150`, `BLUR_GPU_GUARD_CORES = 1.0`.
  - Shell `webPreferences.backgroundThrottling: false` remains; tab `WebContentsView` defaults remain `backgroundThrottling: true`.
- `src/preload/tab-preload.js`
  - At document start, a self-contained main-world shim (`contextBridge.executeInMainWorld`) wraps `requestAnimationFrame`/`cancelAnimationFrame`. With cap 0 (focused window) callbacks go straight to native rAF. With a positive cap, callbacks are queued and released via a timer + native rAF at the requested interval; cancel breaks out queued ids. `window.__rattleSetRafCap(ms)` updates the cap and flushes queued callbacks when returning to 0.
  - `ipcRenderer.on('tab:raf-cap')` calls the setter with the main-provided cap. Installing the wrapper at document start covers page scripts that cache `window.requestAnimationFrame` before animation starts (verified).

### Verification (pass 23)

- Unit **122/122**, smoke **58/58**.
- Background-tab probe (dev, two local WebGL tabs): active tab rAF ~360 fps while focused; background tab `visibilityState: hidden`, **0 fps** even with native occlusion disabled.
- Cached-rAF video probe (packaged, second window takes focus): wrapper present at page script start; focused rAF 360 fps -> covered ~59 fps with video time advancing/looping (`t` 1.59 -> 0.79 -> 0.08 -> 0.96, `paused:false`) and GPU process 0.05-0.26 cores -> refocused 327-360 fps.
- Heavy WebGL probe (packaged): focused ~1.35 GPU cores / 70-76 rAF fps -> unfocused 0.16-0.22 GPU cores / ~60-61 rAF fps -> refocused ~1.36 cores / ~70 fps. The 150 ms escalation remains as fallback if GPU load stays >= 1.0 core for two samples.
- `probe-capture-video.mjs rattle` (packaged, covered by always-on-top capture window): covered state `visibilityState: visible`, `paused:false`, 40/40 covered samples non-black, 25 unique hashes (pass 22: `hidden`, `paused:true`).
- `probe-capture-share.mjs current` (packaged, animated canvas covered): 40/40 covered samples non-black, 40 unique hashes, `visibilityState: visible`.
- Packaged signed build: 310.96 MB / 20 files, app.asar 1.24 MB, exe 239.47 MB, VMP valid 1300 days, relaunched (11 processes, ~667 MB private, ~1247 MB working set shortly after launch).

### Honest limits (pass 23)

- Actual Discord desktop WGC was not automated; Electron WGC-based desktop capture probe plus real focus-loss/cached-rAF probes were used.
- Unfocused active-tab animations/canvas run at ~60 fps (or ~6.7 fps if GPU guard escalates); video keeps full frame rate. Background tabs and minimized windows stay throttled.
- rAF wrapper applies to the main frame's main world; iframe rAF scheduling may be independent.
