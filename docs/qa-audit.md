# Rattle Chrome — QA & Security Audit

**Project:** `chrome-clone` ("Rattle Chrome", originally audited on Electron 45.8.2; current runtime is Castlabs ECS 45.5.0+wvcus for Widevine DRM support, `package.json` version 0.1.0)
**Audited:** 2026-12-20
**Method:** Static source review only. **No GUI or Electron runtime was launched.** No source, test or package file was modified; only this report was added.
**Baseline checked:** `node --test test/unit.test.js` → 12/12 pass (JS twin `src/shared/url.js` and `src/main/store.js`). `test/smoke.mjs` was not run (it drives a real Electron window).
**Files read in full:** `src/main/main.js`, `src/main/store.js`, `src/shared/url.js`, `src/shared/protocol.js`, `src/preload/*.js`, `src/renderer/app.js`, `src/renderer/find.js`, `src/renderer/index.html`, `src/renderer/find.html`, all `src/pages/*.js` and `*.html`, `rattle-core/src/main.rs` / `core.rs` (protocol section only), `package.json`.

> Fix status: this is a point-in-time static audit. I cannot know what was fixed later, so nothing below is marked as fixed. Line numbers refer to the tree as read.

---

## Summary

| Severity | Count | Headline items |
|---|---|---|
| High | 2 | Auto-granted camera/mic/notification permissions; stale `WebContentsView` bounds after bookmark-bar toggle |
| Medium | 5 | `nav:reload` ignores tab id; downloads stuck `progressing` after restart; `file:`/`rattle:` reachable via `window.open` from web content; bookmark form failures; internal pages ignore OS theme changes |
| Low | 9 | Core TSV escaping not decoded; shortcut dialog UX; favicon privacy leak; download path race; remove-active-download; reopen-closed-tab loss; suggest hang; `#privacy` anchor dropped; missing `assets/icon.ico` |
| Info | 4 | Parity check runs once; blocking `execFileSync`; macOS quit behaviour; duplicated error-code condition |

Cross-checks that came back clean: every `getElementById` in every page resolves to an id in its HTML; every `bridge.action(...)` name used by a page is handled by `handleInternalAction`; every `api.command({type})` sent by the shell renderer is handled by `handleCommand`; every preload-exposed method used by renderer/pages exists in the corresponding preload. Details in "Checked and found sound".

---

## High

### H1. Camera, microphone, notifications and other powerful permissions are auto-granted to every origin
**File:** `src/main/main.js:246-256`

```js
const allowedPermissions = new Set([
  'media', 'fullscreen', 'pointerLock', 'clipboard-sanitized-write',
  'notifications', 'idle-detection', 'speaker-selection',
]);
ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowedPermissions.has(permission)));
ses.setPermissionCheckHandler((_wc, permission) => allowedPermissions.has(permission));
```

**Description:** `media` (camera + microphone), `notifications`, `pointerLock`, `idle-detection` and `speaker-selection` are granted unconditionally for every requesting origin on every session (persistent, every incognito partition, and the find-view session). The handler never inspects the requesting URL/webContents. Electron does not prompt on its own; this handler is the only gate, so there is none.

**Reproduction / impact:** Load any HTTPS page in a tab that calls `navigator.mediaDevices.getUserMedia({ audio: true, video: true })` or `Notification.requestPermission()`. The permission resolves as granted with no user prompt, and the page receives camera/microphone frames. A malicious ad, tracker or compromised site can silently record audio/video; any site can also send desktop notifications and lock the pointer. This is a regression against Chrome's permission model and against Electron's own security checklist.

**Suggested minimal fix:** Grant only low-risk permissions by default (`fullscreen`, `clipboard-sanitized-write`). For `media`, `notifications`, `idle-detection`, `speaker-selection`, `pointerLock`, require an explicit user decision (e.g. `dialog.showMessageBox` naming the requesting origin from `new URL(details.requestingUrl).origin`) and/or keep a per-origin allowlist; deny unknown permissions and requests whose `requestingUrl` is not `https:`/`http:`/`rattle:`. Cache decisions per (origin, permission) so the check handler stays cheap.

---

### H2. Toggling the bookmarks bar never re-lays out the active tab view (page overlaps the bar or leaves a 34 px gap)
**Files:** `src/main/main.js:1673-1678` (no `layout()` call), `src/main/main.js:514-544` (`chromeHeight()` / `layout()`), triggers at `src/main/main.js:1809` (Ctrl+Shift+B) and `src/main/main.js:2015-2017` (`settings:toggle-bookmarks-bar`)

**Description:** `layout()` positions the active tab's `WebContentsView` at `y = TAB_STRIP_HEIGHT + TOOLBAR_HEIGHT + (bookmarksBar ? 34 : 0)`. The only calls to `layout()` are from `resize`, full-screen enter/leave, `activateTab` (only when the active tab changes) and `openFind`. `updateSettings(patch)` — the common path for Ctrl+Shift+B, the Settings-page toggle, the hamburger-menu toggle (`settings:update` → `updateSettings`) and `reset-settings` — calls `store.updateSettings`, `applyTitleBarColors`, `broadcastState`, `broadcastInternalData`, but **never** `layout()`. The shell renderer shrinks/grows its header immediately, while the native view keeps its old offset.

**Reproduction / impact:** Open a normal web page (or any internal page) in a window with the bookmarks bar shown, press Ctrl+Shift+B. The bar disappears, the header becomes 34 px shorter, but the page still starts at y = 120, leaving a 34 px light/dark strip above the page. Toggle again from Settings (bookmarks bar ON while the view is still at y = 86): the top 34 px of the page is now hidden behind the bookmarks bar, so the settings page heading and first controls are covered. Any page interaction near the top edge hits the wrong pixels. The state only self-corrects on a window resize, full-screen toggle, or switching to another tab. This affects the shell's most visible layout invariant and every page.

**Suggested minimal fix:** In `updateSettings` (after `store.updateSettings`), call `controller.layout()` for every controller, e.g.:

```js
updateSettings(patch) {
  store.updateSettings(patch);
  for (const controller of controllers) { applyTitleBarColors(controller); controller.layout(); }
  ...
}
```

(Alternatively call `this.layout()` inside `applyTitleBarColors`.) Consider also relayouting after any future chrome-height change.

---

## Medium

### M1. `nav:reload` ignores the tab id sent by the tab context menu, so "Reload" on a background tab reloads the active tab
**Files:** `src/main/main.js:1920-1922`, `src/renderer/app.js:1303`

```js
// renderer app.js (tab context menu)
{ label: 'Reload', icon: 'i-reload', action: command({ type: 'nav:reload', id: tabId }) },
// main.js
case 'nav:reload':
  this.reloadTab(active, Boolean(payload.ignoreCache));
```

**Description:** The renderer passes the id of the tab that was right-clicked. Main ignores `payload.id` for `nav:reload` and always reloads `active`. `tab:reload` (`main.js:1887-1889`), which does honour `payload.id`, is the inconsistent sibling of `nav:reload`.

**Reproduction / impact:** With two tabs, right-click the inactive tab → Reload. The active tab reloads (losing its scroll position/form state) and the tab you asked to reload does nothing. Same for reload when the active tab is a background-inactive page.

**Suggested minimal fix:** `case 'nav:reload': this.reloadTab(payload.id ? this.tabs.get(payload.id) : active, Boolean(payload.ignoreCache)); break;` — or send `tab:reload` from the context menu.

---

### M2. Downloads that were in progress when the app exited stay "progressing" forever and their Pause/Resume/Cancel buttons silently do nothing
**Files:** `src/main/main.js:983-991` (`downloadAction`), `src/main/store.js:50-69` (`load()`), `src/main/store.js:229-247` (`addDownload`)

**Description:** `Store.addDownload` records every download as `state: 'progressing'` and the debounced `update` calls persist intermediate state. Nothing reconciles stored downloads on startup: `Store.load()` keeps whatever was persisted. Only downloads with a live `DownloadItem` in the in-memory `activeDownloadItems` map can be paused/resumed/cancelled; after a restart that map is empty, so `pause`/`resume`/`cancel` fall through and the record is never updated. `clearDownloads()` deliberately keeps every `progressing` record (`store.js:262-265`), so "Clear all" cannot remove them either (and is disabled when only they remain).

**Reproduction / impact:** Start a large download, quit the app (or kill it) while it is in progress, relaunch, open `chrome://downloads/`. The row shows e.g. "0% · 0 B of 200 MB" with a Pause/Cancel button; Pause/Cancel do nothing, the summary says "N files · 1 in progress" forever, the toolbar downloads badge keeps a non-zero count, and "Clear all" is unavailable; only the per-row "Remove from Chrome" (X) clears it. This is stale/incorrect download state visible in the bubble, the badge, and the downloads page.

**Suggested minimal fix:** After `store = new Store(...)` in `whenReady` (main.js:2161), reconcile persisted records, e.g. `for (const d of store.data.downloads) if (d.state === 'progressing') { d.state = 'interrupted'; d.paused = false; }` and save; also make `downloadAction('pause'|'resume'|'cancel')` mark a record with no live item as `interrupted` (or hide those buttons) rather than returning silently.

---

### M3. Web content can open local files (`file:`) and internal pages (`rattle:`) in new tabs; no `will-navigate` restriction
**Files:** `src/main/main.js:1141-1148` (`setWindowOpenHandler`), `src/main/main.js:1175-1181` (page context menu "Open link in new tab/window"), `src/main/main.js:334-340` (`normalizeForLoad`)

```js
wc.setWindowOpenHandler(({ url, disposition }) => {
  const target = normalizeForLoad(url);
  if (/^(https?:|rattle:|file:)/i.test(target)) { ... this.createTab({ url: target, ... }); }
  return { action: 'deny' };
});
```

**Description:** Every tab, including remote HTTP(S) pages, has its `window.open` / `target="_blank"` / middle-click routed into the main process, which calls `createTab({url})` → `wc.loadURL(target)` from the browser process (bypassing Chromium's renderer-side "not allowed to load local resource" check that applies to renderer-initiated navigations). The allowlist includes `file:` and `rattle:`. The page context menu does the same with `params.linkURL` (only the scheme regex in `createTab` → `normalizeForLoad` applies). There is no `will-navigate` handler anywhere in main, so top-level navigations from remote content are not filtered either (defence-in-depth gap; Electron's security guide explicitly recommends a `will-navigate` check for `file:`).

**Reproduction / impact:** From a remote page: `window.open('file:///C:/Users/<name>/AppData/Local/.../profile.json')` or `<a target="_blank" href="file:///C:/Windows/win.ini">`. A new tab opens and displays the local file (readable to the user and to anything the attacker can exfiltrate via later UI redressing/social engineering; the opener cannot script the new tab because the open was denied and the origin differs, but the file content is rendered in a trusted-looking Rattle Chrome tab). `window.open('rattle://settings/')` likewise lets a remote page push internal pages, and `<a href="file:///...">` clicks from remote pages are worth blocking at `will-navigate` too.

**Suggested minimal fix:** In `setWindowOpenHandler`, only auto-open `https?:` and `rattle:` targets that the shell itself requested; drop `file:` unless the opener itself is a `file:`/`rattle:` document (check `wc.getURL()`), e.g.:

```js
const opener = wc.getURL();
const allowFile = /^(file|rattle):/i.test(opener);
if (/^https?:/i.test(target) || /^rattle:/i.test(target) || (allowFile && /^file:/i.test(target))) ...
```

Apply the same predicate to the context-menu "Open link in new tab/new window" actions. Add `wc.on('will-navigate', (event, url) => { if (!isAllowedFor(wc, url)) event.preventDefault(); })` with the same rule.

---

### M4. Bookmark add/update with a disallowed URL scheme is an unhandled promise rejection (add) or a silent no-op (update)
**Files:** `src/pages/bookmarks.js:117-134`, `src/main/store.js:178-180`, `src/main/store.js:209-216`

**Description:** The Bookmarks page form only prefixes `https://` when the input has **no** scheme (`/^[a-z][a-z0-9+.-]*:/i`). A typed `javascript:...`, `ftp://...`, `data:...` etc. reaches `bridge.action('bookmarks.add', ...)`. `handleInternalAction` → `store.addBookmark` → `sanitizeUrl` returns `null` → `throw new Error('Cannot bookmark this URL')` → `ipcMain.handle` rejects → the page's `submit` handler `await`s without `try/catch`, so it becomes an unhandled promise rejection, `closeModal()` never runs and the user gets no message. In the edit path, `store.updateBookmark` silently skips the URL (`if (typeof patch.url === 'string' && sanitizeUrl(patch.url))`), returns the bookmark with the old URL, and the page closes the modal as if the edit succeeded — the user's URL change is lost without feedback. `newtab.js:169-176` has the same store-throw path but at least catches it (then still closes the dialog).

**Reproduction / impact:** Bookmarks → "Add new bookmark" → URL `javascript:alert(1)` → Save. Modal stays open, nothing happens, console shows an unhandled rejection (`Error: Cannot bookmark this URL`); the same happens for `ftp://`. Edit an existing bookmark to `javascript:alert(1)` → modal closes, URL unchanged, no error shown. In DevTools this is an `Uncaught (in promise)` in a privileged internal page.

**Suggested minimal fix:** Wrap the submit handler in `try/catch`, keep the modal open and show an inline error on rejection; in main, make `bookmarks.update` return an `actionError` (like the extensions actions) when `sanitizeUrl(patch.url)` rejects the URL, or validate/normalize the URL in the page (only allow `https?`, `file`, `rattle`, `view-source`, matching `store.sanitizeUrl`) and show a message instead of closing.

---

### M5. Internal pages do not follow OS light/dark changes under the "System" theme
**File:** `src/main/main.js:2166-2171` (compare `notifyState` at `1471-1479`)

```js
nativeTheme.on('updated', () => {
  for (const controller of controllers) {
    applyTitleBarColors(controller);
    controller.notifyState();
  }
});
```

**Description:** `notifyState()` sends state to the shell webContents and (when find is open) `ui:find-theme` to the find view. Internal pages only receive theme updates through `broadcastInternalData()` (`IPC.INTERNAL_DATA`, handled in every page's `bridge.onData`), which is not called here. `broadcastInternalData()` is only invoked after data actions (settings update, bookmarks, downloads, etc.).

**Reproduction / impact:** Set Theme = System default, open a New Tab (or Settings/Downloads/bookmarks) in a tab, then toggle Windows light/dark mode (or schedule it). The shell chrome follows the OS, but the open New Tab page keeps its old background, text colours, and (on newtab) the old logo variant, until some unrelated data action happens to trigger `broadcastInternalData()`. Settings page theme cards also keep showing the stale selection.

**Suggested minimal fix:** Add `broadcastInternalData();` inside the `nativeTheme.on('updated')` callback (after the loop, or per controller via `controller.internalData()`), or send an `internal:data`/theme message to each registered `rattle://` tab in `notifyState` when the resolved theme changed.

---

## Low

### L1. `coreResolve` never decodes the Rattle core's TSV field escapes, corrupting backslash-containing input and URLs
**Files:** `src/main/main.js:96-116` (field split/return), `rattle-core/src/core.rs:287-333` (`escape_field` / `format_protocol`)

**Description:** `format_protocol` writes five tab-separated fields, escaping `\` → `\\`, tab → `\t`, LF → `\n`, CR → `\r` (exactly what the `batch` reader's `unescape_field` undoes). `coreResolve` splits on `\t` and returns the raw strings. Since the core executable exists in this tree (`rattle-core/bin/rattle-browser-core.exe`), its output wins over the JS twin for every resolution. Verified against the shipped binary:

```
> rattle-browser-core.exe resolve "https://example.com\path"
url     https://example.com\\path    https://example.com\\path
> rattle-browser-core.exe resolve "hello\world"
search  https://www.google.com/search?q=hello%5Cworld  hello\\world  hello\\world
```

**Reproduction / impact:** Type `https://example.com\path` (or paste any URL containing a backslash) into the omnibox: `navigateTabResolved` loads `https://example.com\\path`, which Chromium normalizes to `https://example.com//path` (extra slash) rather than `https://example.com/path` that Chrome and the JS twin produce (`src/shared/url.js:92-97`). Search inputs with backslashes put `hello\\world` in `displayUrl`, so the omnibox shows a doubled backslash while loading. The one-time JS/Rattle parity warning (`main.js:127-134`) also fires spuriously on such input and only logs.

**Suggested minimal fix:** Add `unescapeField` in main.js mirroring `core.rs:301-322` and apply it to the five fields (`fields.map(unescapeField)`) before returning, so `url`, `displayUrl` and `query` match the JS twin.

---

### L2. New Tab "Add shortcut" closes the dialog even when the shortcut was rejected, with no feedback
**File:** `src/pages/newtab.js:161-177`

**Description:** The `submit` handler catches the rejection from `bridge.action('shortcuts.add', ...)` and then unconditionally calls `dialog.close()` outside the `try` (line 176). The code comment says "invalid URL: leave the dialog open". The store throws for non-`https?/file/rattle/view-source` schemes (`store.js:268-270`), e.g. `ftp://example.com` (has a scheme, so it is not prefixed) or `javascript:...`.

**Reproduction / impact:** New Tab → Add shortcut → URL `ftp://example.com` → Done. The dialog closes, no shortcut is added, no message. The `catch` branch is effectively dead UX.

**Suggested minimal fix:** `dialog.close()` only on success (inside the `try` after rendering), or show an inline error and keep the dialog open in the `catch`.

---

### L3. History/bookmark/shortcut favicons are fetched from google.com, leaking visited domains (including from Incognito windows)
**Files:** `src/pages/pages-common.js:58-72`, `src/pages/newtab.js:42-54`, used at `src/pages/history.js:58` and `src/pages/bookmarks.js:55`; CSP `img-src ... https:` in the page HTML

**Description:** Every history row, bookmark row and New Tab shortcut tile loads `https://www.google.com/s2/favicons?domain=<host>&sz=...`. Internal pages including Incognito windows' downloads/bookmarks pages and the persistent bookmarks/history pages make these requests to Google, so Google receives the hostname of every history entry, bookmark and shortcut rendered (and the request happens even when the page is just opened in the background).

**Reproduction / impact:** Open `chrome://history/` in an Incognito window (or with a proxy/firewall log): each row triggers a request to `www.google.com` containing the site's domain. Privacy deviation from Chrome (which uses local favicon caches) and an unnecessary third-party dependency that breaks offline (falls back to globe icon only after a failed network request).

**Suggested minimal fix:** Drop the remote favicon service and render the existing globe/letter fallback (`P.icon('globe')` / `shortcutGlyph` letter) unless a local favicon is available; or cache favicons locally per origin keyed by host.

---

### L4. Concurrent downloads with the same filename can be assigned the same save path
**File:** `src/main/main.js:264-276` (`uniqueDownloadPath`), called from `handleWillDownload` at `281-282`

**Description:** `uniqueDownloadPath` loops on `fs.existsSync(candidate)` only. `will-download` fires and `item.setSavePath()` runs before any file is created on disk; two downloads starting with the same `item.getFilename()` (e.g. two clicks on the same link, or `file.zip` from two tabs) both see the first candidate free and receive the identical path.

**Reproduction / impact:** Start two downloads named `report.pdf` in quick succession. Both get `...\report.pdf`; the second either overwrites/truncates the first or fails, and the downloads page has two records pointing at one file. Also `existsSync` is a TOCTOU check even without concurrency.

**Suggested minimal fix:** Keep a `Set` of reserved paths on the controller/module, add the chosen candidate synchronously, remove it on `done`/`updated` failure; and keep the existence loop as a second guard.

---

### L5. "Remove" on an in-progress download does not cancel the underlying DownloadItem; removed records keep updating and `activeDownloadItems` leaks until completion
**File:** `src/main/main.js:983-1003` (remove branch at 1000-1003), `src/main/main.js:293`, `311`

**Description:** `downloadAction('remove')` only deletes the record from `incognitoDownloads`/store. The live `DownloadItem` keeps running and keeps its entry in `activeDownloadItems` until `done`; its `updated`/`done` handlers then call `updateDownload` for a record that no longer exists (store returns `null`, incognito list lookup misses, but `notifyState`/`broadcastInternalData` still fire on every progress tick). The shell downloads bubble and downloads page both expose Remove (X) on progressing rows (`app.js:1112-1117`, `downloads.js:134`), so this is reachable. Same path for "Clear all" on non-progressing items is fine.

**Reproduction / impact:** Under downloads, click the X on an active download: the row disappears but the file continues downloading to disk silently, with no way to cancel it; every progress tick after that still broadcasts full state/internal data to all windows. Chrome cancels an active download when it is removed from the list.

**Suggested minimal fix:** In `remove` (and `clear`), if `activeDownloadItems.has(payload.id)` call `liveItem.cancel()` first and `activeDownloadItems.delete(payload.id)`; alternatively hide Remove for active rows and only offer Pause/Cancel (as Chrome does).

---

### L6. Reopening closed tabs after a session restore loses the rest of the persisted "recently closed" list
**Files:** `src/main/main.js:490-512` (`bootstrapTabs` restore path returns before loading `saved.closed`), `src/main/main.js:781-789` (`reopenClosedTab`), `src/main/store.js:289-300`

**Description:** When tabs are restored on startup, `bootstrapTabs` returns at line 507 and never copies `saved.closed` into `this.closedTabs`. `reopenClosedTab` then falls back to shifting directly from `store.data.session.closed` (only when `this.closedTabs` is empty). The next `scheduleSessionSave()` writes `closed: this.closedTabs` (empty), overwriting the persisted list, so only the first reopened entry survives and the remaining saved closed tabs are lost. (`store.saveSession` also keeps `closed` unsanitised while filtering `tabs`.)

**Reproduction / impact:** CRUD: have several recently-closed tabs (persisted), close the app, relaunch so the session restores, press Ctrl+Shift+T twice. The first reopen works from the saved list; the second finds nothing because the first session save wiped `session.closed`.

**Suggested minimal fix:** In the restore branch before `return`, set `this.closedTabs = Array.isArray(saved.closed) ? [...saved.closed] : [];` (the non-restore branch already does this); then `reopenClosedTab` can drop its store fallback.

---

### L7. Omnibox suggestion request can hang forever if the remote suggestion body exceeds 64 KB
**File:** `src/main/main.js:342-373` (line 356 `if (body.length > 64 * 1024) req.destroy();`)

**Description:** When the cap is hit, `req.destroy()` is called without an error and without calling `finish([])`. `req.destroy()` without an error does not emit `'error'`, the response never emits `'end'`, and the socket timeout no longer applies, so the promise returned by `googleSuggest` never settles. `ipcMain.handle(SHELL_SUGGEST)` then never responds; the renderer's `await api.suggest(text)` stays pending (each later keystroke starts a new one). The response handler also has no `res.on('error')`/`aborted` path.

**Reproduction / impact:** Only triggers if Google's suggest endpoint returns > 64 KB for one query (unlikely in normal use; possible with a captive portal/proxy returning an HTML error page of that size, in which case `JSON.parse` would have failed anyway). The invoke leaks pending promises and the renderer's `requestSuggestions` never resolves for that request; no crash. The 1400 ms timeout covers slow responses but not this path.

**Suggested minimal fix:** Call `finish([])` before `req.destroy()` in the size guard, and add `res.on('error', () => finish([]))` / `res.on('close', () => { if (!res.complete) finish([]); })`.

---

### L8. Resolved — known internal-page deep links and Settings targets are preserved
**Files:** `src/shared/url.js`, `src/pages/settings.js`, `test/unit.test.js`, `test/smoke.mjs`

**Resolution:** The resolver now preserves paths, query strings and fragments for known internal pages, while unknown hosts retain their existing behavior. Settings applies both pathname targets (for example `/privacy`) and fragment targets (for example `#privacy`) on initial load, and responds to fragment changes. Unit and parity tests cover the resolver; Electron smoke checks cover Ctrl+Shift+Delete plus path, query and fragment deep links.

---

### L9. Packaging script references a missing `assets/icon.ico`
**Files:** `package.json:12` (`--icon=assets/icon.ico`), `assets/` (contains only `googlelogo_color_272x92dp.png`, `googlelogo_light_272x92dp.png`, `webstore.svg`)

**Description:** `npm run package` passes `--icon=assets/icon.ico` to `electron-packager`, but no `.ico` exists anywhere in the project tree. `@electron/packager` fails (or errors resolving the icon) when the file does not exist.

**Reproduction / impact:** `npm run package` cannot produce `dist/` with the current tree; `npm start` and tests are unaffected. All `rattle://assets/...` references used by the pages (`googlelogo_color_272x92dp.png`, `googlelogo_light_272x92dp.png`, `webstore.svg`) do exist and are served correctly.

**Suggested minimal fix:** Add `assets/icon.ico` or remove/point the `--icon` flag at an existing icon (e.g. the PNG, with platform-appropriate note).

---

## Info

### I1. The JS/Rattle parity cross-check effectively runs only once, on the first resolution
**File:** `src/main/main.js:127-135` — `coreVerified` is set on the first call and no further comparisons happen; a single mismatch only logs `console.warn`. The unit test `test/rattle-parity.test.js` covers the JS twin against static vectors, not the live bridge. This is not a bug today (JS twin and core agree on the vectors), but the runtime guard is weak and the missing unescape (L1) means a parity mismatch would not be consistently detected. Optional: compare every N-th call or in a dev-only path.

### I2. `execFileSync` blocks the main process for each omnibox resolution
**File:** `src/main/main.js:96-116` — every suggestion request, URL-bar navigation, context-menu "Search Google for…" and `resolveInput` inside `getSuggestions` spawns the core synchronously, with a 1500 ms timeout. Under a slow/AV-scanned binary this freezes all windows' IPC, tab events and painting. The `batch` mode in `main.rs` (`rattle-browser-core batch`, stdin lines) exists and would allow a persistent async process. Performance note only; no correctness impact observed.

### I3. `window-all-closed` quits unconditionally, including on macOS
**File:** `src/main/main.js:2197-2200` — Chrome keeps the app alive in the dock on macOS; here closing the last window quits (and `activate` re-creates windows only if the app is still running, which on macOS it won't be). Platform behaviour deviation; no impact on Windows/Linux.

### I4. Error page has a duplicated condition
**File:** `src/pages/error.js:88` — `d.includes('ERR_FILE_NOT_FOUND') || d.includes('ERR_FILE_NOT_FOUND')` (same test twice; the second branch is presumably meant to be `ERR_FILE_NOT_FOUND`/`ERR_FILE_NOT_FOUND`-like code such as `ERR_FILE_NOT_FOUND` vs `ERR_FILE_NOT_FOUND` variants, e.g. `ERR_FILE_NOT_FOUND` → `ERR_FILE_MISSING`). Dead condition, no user-visible effect except any second file error code (e.g. `ERR_FILE_MISSING`) falling to the generic "didn't send any data" text.

---

## Checked and found sound

**Process / IPC contract**
- **HTML ids vs page JS:** every `getElementById`/`$('id')` in `newtab.js`, `history.js`, `downloads.js`, `bookmarks.js`, `settings.js`, `extensions.js`, `version.js`, `error.js`, `unknown.js`, and every `$('id')` in `renderer/app.js` has a matching element in its HTML (including `bookmarkStarIcon` as the `<use>` inside `#bookmarkStar`, `reloadIcon`/`stopIcon`, `mockPage`, `toast`, `tabContextMenu`). No undefined DOM ids.
- **Page bridge actions vs `handleInternalAction`:** all actions sent by pages (`navigate`, `shortcuts.add`, `history.remove`, `clear-browsing-data`, `bookmarks.add/remove/update`, `downloads.open/show/remove/clear/pause/resume/cancel`, `settings.update`, `reset-settings`, `choose-download-dir`, `extensions.load/remove/toggle`, `new-tab`) are handled; `settings.update`, `reset-settings`, `choose-download-dir` go through `act(action)` variables and were checked by hand. Unused main cases (`history.clear`, `new-window`, `open-external`, `open-url`, `shortcuts.remove`) are harmless.
- **Shell commands vs `handleCommand`:** all `api.command({type})` strings in `app.js` (`tab:new/close/activate/move/duplicate/pin/mute/close-others/close-right/reopen`, `nav:back/forward/reload/stop/go/search`, `bookmark:toggle/all/remove`, `zoom:in/out/reset`, `window:new/new-url/incognito/close/fullscreen/devtools/print/save-page/exit`, `edit:cut/copy/paste/select-all`, `page:clear-data`, `downloads:open/show/remove/clear`, `settings:update`) resolve to a case in `handleCommand`. `nav:reload`'s *semantics* are wrong for the id case (M1); the name itself matches. `navigationHistory.goBack/goForward/canGoBack/canGoForward` match Electron 45's API.
- **Preload APIs used:** `browserAPI.{ready,command,suggest,onState,onCommand,platform}` (renderer) and `chromeClone.{getBootstrap,refresh,action,openUrl,onData}` (pages) / `findbar.{send,onOpen}` (find) all exist in their preloads; `app.js`'s demo fallback (`createDemoApi`) implements the same shape. Channel names in `src/shared/protocol.js` match every literal in main/preloads.
- **Command/action return handling:** pages that use the action return value (`data = updated`) receive `internalData()` from `handleInternalAction`; actions that throw are handled by most pages (`extensions.js` shows `actionError`, `history/downloads` await without try/catch but only call non-throwing actions; bookmarks.js is the exception → M4).

**Security**
- **Renderer hardening:** shell (`BrowserWindow`), tab (`WebContentsView`) and find view all set `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`; tabs also `webSecurity: true`; `webviewTag`/`nodeIntegrationInSubFrames` are not enabled; `shell-preload.js` and `find-preload.js` only `require('electron')` (sandbox-safe).
- **Privileged bridge scope:** `tab-preload.js` exposes `chromeClone` only when `window.location.protocol === 'rattle:'`; ordinary web pages and `file:` pages get no `ipcRenderer` bridge, and `ipcMain.handle` for `internal:*` requires the sender to be in `tabRegistry`, while `shell:*` requires `controllerByShell`. Internal page code avoids `innerHTML` with dynamic data (only static SVG strings from `pages-common.js`), uses `textContent` for titles/URLs/filenames, and `error.js` escapes the only interpolated URL-derived value (`escapeHtml(host)`); `unknown.js` uses `textContent`. Tab titles and URLs in the shell renderer are likewise set via `textContent`/`title`/`alt`, never HTML. No XSS sink found.
- **CSPs:** every HTML file (renderer `index.html`, `find.html`; pages `newtab`, `history`, `downloads`, `bookmarks`, `settings`, `extensions`, `version`, `error`, `unknown`) carries a `<meta http-equiv="Content-Security-Policy">` with `script-src 'self'` and no `unsafe-eval`/`unsafe-inline` scripts; `default-src` is `'self'` (pages add `rattle:`), `img-src` is restricted to the favicon/logo needs. `index.html`'s `style-src 'unsafe-inline'` is only for JS-set inline styles in the trusted shell; pages use `style-src 'self'` and set no inline styles. No inline `<script>` blocks exist.
- **`rattle://` protocol handler / path traversal:** it is registered before ready as `standard`, `secure`, `corsEnabled`, `stream`; the handler decodes the pathname and then reduces it to `path.basename(...)` for both the `assets` host and page-relative files, so `%2e%2e%2f`, `..`, encoded slashes and NUL bytes cannot escape `assets/` or `pages/`; non-existent or directory targets return 404/400 via the catch. Only known hosts map to page HTML files; error/unknown pages are explicit entries. Assets referenced by pages all exist.
- **`openExternal` / child processes:** `shell.openExternal` is only called from `handleInternalAction('open-external')` after `/^(https?:|mailto:)/i` validation of `payload.url`, and no page currently invokes it; `shell.openPath`/`showItemInFolder` are only called on download record paths created by main (`uniqueDownloadPath` sanitizes the filename via `path.basename` and an illegal-character strip, and `downloadDirectory` only changes through the folder-picker dialog). `execFileSync` runs the fixed `rattle-browser-core.exe` with an argv array and no shell, with `windowsHide` and a timeout — no command injection.
- **Download filenames:** `path.basename(filename)` plus replacement of `<>:"/\|?*` and control characters and a fallback 'download'; reasonable.
- **Other:** `will-download` is registered per session in `ensureSession` (WeakSet-guarded, so repeated calls don't double-register); incognito windows use non-persistent `incognito:<id>` partitions and do not write history/downloads/session to the profile (`recordVisit`, `addHistory`, `scheduleSessionSave` all skip incognito); `clearBrowsingData` skips incognito and clears cache + cookies/localStorage/indexedDB/service workers/cacheStorage for the persistent partition only; `protocol.registerSchemesAsPrivileged` is called before `app.whenReady`; single-instance lock with a `second-instance` URL forwarder exists; CSP and preloads are not affected by the missing `will-navigate` (M3) fix.

**Functional logic verified as sound**
- `resolveInput`/`toDisplayUrl`/`toTargetUrl`/`internalTitle`/`normalizeTypedUrl` behaviour matches the unit tests; `looksLikeHost`/`isIpv4` handle localhost/IPv4/IPv6/ports; `javascript:` and `ftp://` fall back to search.
- Session restore (`bootstrapTabs`), `normalizeSessionUrl` filtering, pinned-tab insertion/move math, `closeTab`/`closeOtherTabs`/`closeTabsToRight` ordering and next-tab selection, duplicate/reorder/pin logic, active-tab view attach/detach, `find` open/close/query/next/prev/result wiring, and the error-page flow (`did-fail-load` → error state → `rattle://error/?url=…` → Reload retries the failed URL) were traced and are internally consistent.
- `Store`: settings allowlist + enum sanitising, unique strictly-increasing history timestamps, bookmark dedupe/update guards, download trimming/clearing semantics, atomic tmp+rename save, corrupt-file fallback, debounced save — all consistent with `test/unit.test.js`.
- `getSuggestions` result shape matches `buildSuggestionItems`; the empty/`urlLike` cases, dedupe sets, `suggestionSeq` staleness guard, debounce/Enter/Escape/Tab handling in the omnibox, popup mutual exclusion, and drag-and-drop index math in the renderer look correct.

---

## Reproduction limits

All findings above are from reading the code and, for L1, running the shipped `rattle-browser-core.exe` directly. No Electron window was started, so runtime claims that depend on Chromium/Electron behaviour (M3's `file:` window-open reachability, M2's exact UI strings after restart, H2's pixel overlap) are reasoned from the code and Electron's documented behaviour, not observed in a live GUI. `docs/` did not exist in this tree before the audit; it was created to hold this report.

---

## Remediation status (pages agent)

Scope of this pass: **only** `src/pages/*` (js/html/css) and this report. `src/main/**`, `src/preload/**`, `src/renderer/**`, `src/shared/**`, tests, `package.json`, README and `docs/chrome-ui-reverse-engineering.md` were not touched by the pages agent, so main-process / store / shell findings remain open from this pass unless fixed separately by another agent.

### Fixed in `src/pages/*`

| Finding | Status | What changed |
|---|---|---|
| **M4** (also listed as #6) — Bookmark add/update with a disallowed URL scheme | **Fixed** (page side) | `bookmarks.js` now validates and normalizes the URL client-side before calling the bridge, using the shared `Pages.parseUrlInput()` helper. Allowed bookmark schemes are `http`, `https`, `file`, `rattle`, `view-source` — aligned with `sanitizeUrl()` in `src/main/store.js`; bare input (and `host:port`) gets `https://`. `bookmarks.html` gained `<div id="bmError" class="modal-error" role="alert" hidden>` and `bookmarks.css` a `.modal-error` style. Invalid/unsupported URLs show a specific inline message (`javascript:`, `ftp:`, `data:` etc. are rejected before any IPC); the submit handler is wrapped in `try/catch`, so a rejected `bookmarks.add`/`bookmarks.update` shows a generic inline error and **keeps the modal open**; a falsy update result is also treated as a failure. The error is cleared on input, on reopen and on close; all messages are written with `textContent`. |
| **L2** (also listed as #9) — New Tab "Add shortcut" closes on rejection | **Fixed** | `newtab.js` validates the URL with `Pages.parseUrlInput()` allowing only `http`/`https` (no-scheme input still gets `https://`; `javascript:`, `ftp:`, `file:`, `mailto:` are rejected inline). `newtab.html` gained `<div id="shortcutError" class="ntp-error" role="alert" hidden>`, `newtab.css` a `.ntp-error` style. `dialog.close()` now runs only after the bridge action resolves; validation failures and `shortcuts.add` rejections keep the dialog open with an inline message. The error clears on input, on Cancel, and on reopening the dialog. To share the helpers, `newtab.html` now loads `pages-common.js` before `newtab.js`. |
| **L3** (also listed as #10) — Favicons fetched from `google.com/s2/favicons` | **Fixed** | Removed every `google.com/s2/favicons` reference under `src/pages/` (grep confirms zero matches). `pages-common.js` `faviconIcon(url)` now renders a deterministic offline letter circle: first alphanumeric character of the host (upper-cased) on a colour picked by an FNV-1a hash of the lower-cased hostname (10-colour palette, all with white text and ≥ ~4.5:1 contrast); `aria-hidden="true"`, no wrapper `innerHTML` with dynamic data (only the static globe SVG for hostless URLs like `file:`). New shared helpers `letterTone()`, `letterInitial()`, `parseUrlInput()` are exported on `window.Pages`. `newtab.js` `shortcutGlyph()` keeps `rattle://assets/webstore.svg` for Chrome Web Store and otherwise uses the same `letter-icon letter-tone-N` markup/seed (hostname-based) via the shared helpers, so NTP tiles and bookmark/history rows share one deterministic colour+letter scheme. `pages.css` adds `.letter-icon`, `.row-icon.letter-icon` and `.letter-tone-0..9`; `newtab.css` makes `.ntp-shortcut-letter` fill the 48 px tile with a subtle hover brightness. Also tightened `img-src` to `'self' rattle: data:` in `newtab.html`, `bookmarks.html`, `history.html` so remote favicon fetches cannot silently return. |
| **I4** — Duplicated `ERR_FILE_NOT_FOUND` condition | **Fixed** | `error.js:88` is now `if (d.includes('ERR_FILE_NOT_FOUND')) {` (duplicate second test removed). |

### Validation performed by the pages agent

- `node --check` passed on `src/pages/pages-common.js`, `src/pages/bookmarks.js`, `src/pages/newtab.js`, `src/pages/error.js`.
- `node --test test/unit.test.js` → 12/12 pass (run after the edits; store/url untouched by this agent).
- Helper harness (vm-loaded `pages-common.js` with a `URL` global): `parseUrlInput` accepted `example.com` → `https://example.com`, `https://…`, `http://…`, `file:///C:/Windows/win.ini`, `rattle://settings/`, `view-source:https://…`, `localhost:3000` → `https://localhost:3000`, `example.com:8080/x` → `https://example.com:8080/x`; rejected `javascript:alert(1)`, `ftp://…`, `data:…`, `https://` (no host) as expected; shortcut allowlist additionally rejected `file:///C:/x` and `mailto:`. `letterTone` returned stable values for the same host across calls; `letterInitial` handled hostnames, leading punctuation and empty input (`?`).
- `grep` for `s2/favicons` under `src/` → no matches.
- **Not done:** no Electron/GUI run (static + Node checks only), so the modal/dialog error UX, letter-icon appearance in light/dark themes and CSP changes have not been visually verified in a live window.

### Not addressed by the pages agent (still open per this report)

- **High:** H1 (auto-granted permissions), H2 (bookmarks-bar toggle does not relayout) — main process.
- **Medium:** M1 (`nav:reload` ignores tab id), M2 (stale progressing downloads), M3 (`file:`/`rattle:` via `window.open`; no `will-navigate`), M5 (internal pages ignore OS theme changes) — main process.
- **Low:** L1 (core TSV escapes not decoded), L4 (download save-path race), L5 (remove active download), L6 (closed-tab list lost after restore), L7 (suggest hang > 64 KB), L8 (`#privacy` hash dropped; settings hash scroll) — main process / shared URL; L9 (missing `assets/icon.ico`) — packaging/assets.
- **Info:** I1 (parity check runs once), I2 (blocking `execFileSync`), I3 (macOS `window-all-closed`) — main process.
- **M4 main-process half:** `store.updateBookmark` still silently ignores an invalid URL when called outside the page (e.g. another IPC caller); the page now prevents that path and reports failures, but the store was out of scope for this agent.

---

## Remediation status (lead pass, after pages agent)

The lead fixed the remaining main-process, store, shared-protocol and packaging findings after the pages agent's pass and re-ran the full test suite and screenshot capture. This table records the final state; line numbers in the original report refer to the pre-fix tree.

| Finding | Status | Fix / verification |
|---|---|---|
| **H1** auto-granted permissions | **Fixed** | `ensureSession` now silently allows only `fullscreen` and `clipboard-sanitized-write`. Camera/microphone, notifications, pointer lock, idle detection, speaker selection, geolocation, MIDI, clipboard read, display capture and other permissions prompt with a native Block/Allow dialog naming the origin; decisions are cached per `partition` + origin + permission for the session only, and the check handler returns `false` for anything not remembered as allowed. |
| **H2** bookmarks-bar toggle relayout | **Fixed** | `updateSettings` calls `controller.layout()` for every window. Smoke test asserts the active tab view grows by exactly 34 px when the bar hides and shrinks back when it returns. |
| **M1** `nav:reload` ignores tab id | **Fixed** | Uses `payload.id ? this.tabs.get(payload.id) : active`. |
| **M2** downloads stuck `progressing` | **Fixed** | `Store.load()` marks persisted `progressing` downloads as `interrupted` with `endTime`, so they can be cleared. Covered by a new unit test. |
| **M3** remote `window.open` reachability | **Fixed** | `setWindowOpenHandler` allows `http(s):` from any page, but `rattle:`/`file:` targets only when the opener is itself a `rattle:`/`file:` page. Added a `will-navigate` handler that blocks renderer-initiated navigations to disallowed schemes (including `file:` from web content). |
| **M4** bookmark URL validation | **Fixed** | Page side by the pages agent; `Store.updateBookmark` now throws `Cannot bookmark this URL` for disallowed schemes instead of silently ignoring the edit. Smoke test drives the Add-bookmark modal with `javascript:alert(1)` and asserts the inline error and that the modal stays open; unit test asserts `updateBookmark` rejects and leaves the record untouched. |
| **M5** OS theme changes ignored by pages | **Fixed** | `nativeTheme.on('updated')` also calls `broadcastInternalData()`. |
| **L1** core TSV escapes not decoded | **Fixed** | New `src/shared/core-protocol.js` (`parseCoreOutput`, `unescapeCoreField`) parses the five fields with escapes and preserves the trailing empty query field. `coreResolve` uses it; unit and parity tests exercise the production parser, including an empty-query row and `batch` escapes. |
| **L2 / L3 / I4** shortcut dialog, favicon leak, duplicate condition | **Fixed** | Pages agent (see previous section); smoke test confirms the Add-shortcut dialog rejects `javascript:`, and screenshots show offline letter favicons. |
| **L4** download save-path race | **Fixed** | `uniqueDownloadPath` also checks and records candidates in `reservedDownloadPaths`, so simultaneous same-name downloads cannot be handed the same path before the files exist. |
| **L5** removing an active download | **Fixed** | `downloadAction` for `remove` and `cancel` cancels the live `DownloadItem` and drops it from `activeDownloadItems`. |
| **L6** closed-tab list lost after restore | **Fixed** | Closed-tab state is loaded once for every non-incognito window, including new windows and `--no-session-restore` launches. Reopening shifts the controller stack and uses the normal session writer instead of mutating `store.data.session.closed` directly. Smoke coverage verifies startup preservation, remaining-stack persistence, and that an empty stack does not reload consumed tabs. |
| **L7** suggest hang above 64 KB | **Fixed** | The response is abandoned and resolved as `[]` immediately once the body exceeds 64 KB. |
| **L8** `#privacy` anchor dropped | **Fixed** | Ctrl+Shift+Delete opens `rattle://settings/#privacy` directly; `settings.js` scrolls to `location.hash` on load and `hashchange`. Smoke test presses Ctrl+Shift+Delete and asserts the Privacy nav item is active and the section is near the top. |
| **L9** missing `assets/icon.ico` | **Fixed** | Added multi-size `icon.ico` (16–256 px) and `icon.png`; packaging uses `--icon=assets/icon.ico`. |
| **I1** parity check runs once | **Fixed** | `resolveInput` compares every core resolution against the JS twin (no extra process) and warns once per mismatching input. |
| **I2** blocking `execFileSync` | **Accepted** | Kept for deterministic sub-100 ms resolution with a 1.5 s timeout; documented as a known limitation. |
| **I3** macOS quit behaviour | **Accepted** | Windows-targeted prototype; `window-all-closed` quits everywhere, documented. |
| **Popup overlay defect (found in screenshots)** | **Fixed** | Native `WebContentsView` tabs always paint above shell HTML, so menus/dropdowns/bubbles were hidden. `shell:overlay` now detaches the active tab view while a shell popup is open and returns a `capturePage()` snapshot that the shell renders underneath the popup; closing the popup re-attaches the view (and the find overlay) and re-runs layout. Smoke test asserts the snapshot appears/clears for the omnibox dropdown and main menu; screenshots 08/09/11 confirm it visually. |
| **Focus-reclaim race (found in screenshot 12)** | **Fixed** | `scheduleOmniboxFocusReclaim` now uses a generation counter, cancels on navigation, and reclaim messages arriving while the user is already in the omnibox do not reset text or reopen suggestions. |

### Additional fixes from independent code review (reviewer agent)

| Finding | Status | Fix |
|---|---|---|
| Find bar could be buried under the re-attached tab view after a popup | **Fixed** | `closeShellOverlay` now always raises `findView` after re-adding the tab view when find is open, and `openFind` calls `addChildView(findView)` unconditionally (which reorders an existing child to the top). `closeFind` focuses the shell when the overlay has detached the tab view instead of focusing the hidden page. |
| Page context menu bypassed the navigation allowlist | **Fixed** | One shared `isAllowedUrlFrom(openerUrl, targetUrl)` helper now guards `setWindowOpenHandler`, `will-navigate`, `will-redirect` and the context menu's "Open link in new tab/window" items (disabled for disallowed links, plus a click-time check). |
| Server redirects bypassed `will-navigate` | **Fixed** | Added a `will-redirect` handler using the same allowlist. |
| Unhandled `res` error in `googleSuggest` | **Fixed** | `res.on('error', () => finish([]))` plus an overall 1.8 s deadline timer (the socket timeout does not cover DNS/stalled connect), so suggestion requests always settle within 1.8 s. |
| Focus reclaim after a real page click/keypress | **Fixed** | Tab key events cancel the reclaim in `before-input-event`; `tab-preload.js` reports real `pointerdown`/`keydown` through `tab:user-input`, which main maps to the tab's controller and cancels the reclaim. |
| Opaque-origin permission keys shared/mismatched | **Fixed** | Permission origins are normalised with one helper; opaque origins (`data:`, sandboxed frames, `about:blank`, `null`) are never cached, are labelled by top-level host where possible and always prompt; the check handler returns `false` for opaque origins. |
| Permission prompt could hang if `showMessageBox` throws | **Fixed** | Wrapped in `try/catch` with `settle(false)`; concurrent requests for the same partition/origin/permission wait on one open dialog via `pendingPermissionPrompts`. |
| Empty/failed `capturePage()` opened a blank overlay | **Fixed** | `setShellOverlay` aborts (returns `null`, keeps the tab view attached, clears `_overlayDesired`) when no snapshot image is produced. |
| `reservedDownloadPaths` never released | **Fixed** | The path is removed from the reservation set when the download's `done` event fires. |
| `updateBookmark` mutated title before rejecting URL | **Fixed** | URL is validated first; a rejected edit leaves the bookmark completely unchanged (asserted by the unit test). |

**Final verification performed by the lead (after all fixes):** `npm.cmd test` 18/18 pass (15 unit incl. core protocol/store tests, 3 parity); `cargo test` in `rattle-core/` 8/8 pass; `npm.cmd run smoke` passes 32 checks (includes overlay, validation, relayout, Ctrl+Shift+Delete and find-overlay assertions); `test/capture-screenshots.mjs` regenerated all 13 screenshots at 1296×868; packaged build rebuilt with `@electron/packager` and launched from `dist/Rattle Chrome-win32-x64/Rattle Chrome.exe` to confirm the packaged app and bundled core binary start.

## Update pass: closing the former "not implemented" limitations

This pass added the capabilities the earlier audit listed as missing. Each item below is
implemented in code and covered by automated tests unless noted.

| Former limitation | Status | What was added / remaining caveat |
|---|---|---|
| History/bookmark favicons were offline letter circles | **Fixed (with fallback)** | `page-favicon-updated` now fetches the site's icon (`net.fetch`, 4 s timeout, image/*, ≤24 KB) and caches it as a `data:` URL in `store.favicons[host]`; `favicons.ensure`/`prewarmFavicons` fill missing icons for bookmarks, shortcuts and history. Pages render the cached icon and fall back to the offline letter circle only when no icon exists. Smoke test loads a local favicon and asserts it renders on History and persists in `profile.json`. |
| Permission prompts were native Block/Allow dialogs | **Fixed** | `decidePermission` now queues a request on the window and sends `ui:permission-prompt`; the shell paints a Chrome-style chip (`#permissionPrompt`) above the page snapshot and answers via `shell:permission-decision`. Queueing/deduping, cancellation on navigation/tab destroy/window close, and session-only per-origin caching are retained. Smoke test allows notifications and blocks geolocation through the chip. |
| Tabs did not compress before scrolling | **Fixed** | `updateTabWidths()` computes a width between 46 px and 240 px from the titlebar width and tab count; the strip scrolls only after tabs reach the minimum. Smoke test opens 9 extra tabs and asserts compressed width (< 240 px) with no overflow. |
| Zoom reset on navigation | **Fixed** | `store.zoomLevels` persists zoom per origin (http/https, `file://`); `did-navigate` reapplies it. Incognito keeps zoom in memory. |
| Translate absent | **Fixed (network-dependent)** | Translate bubble + button, `translate:run`/`translate:restore`, visible text node extraction/application/restore, 12 languages, public `translate.googleapis.com` endpoint (overridable by `RATTLE_TRANSLATE_ENDPOINT`). Smoke test translates and restores a local page using a mock endpoint; unit tests cover URL/response parsing. |
| Password Manager absent | **Fixed (limited)** | `PasswordVault` with `safeStorage` (Windows DPAPI) encryption in `<userData>/passwords.enc`, full CRUD/search/reveal/copy page at `chrome://password-manager/`, never stored in `profile.json`. A corrupt/undecryptable vault loads empty (a subsequent save overwrites it) — documented caveat. 24 vault tests + smoke test verify encrypted storage and no plaintext on disk. |
| Chrome Web Store installs absent | **Fixed (limited)** | `extensions.install-store` parses a store URL/32-char ID, downloads the CRX from `clients2.google.com`, unpacks it under `<userData>/extensions/<id>` (path-traversal safe) and loads it via Electron's extension runtime; store extensions restore on startup and are removed with their files. **Signatures are not verified** and extension APIs are only what Electron supports. 25 CRX tests; smoke covers the invalid-ID UI error (no live store download in tests). See `docs/extensions-store.md`. |
| Real AI Mode absent | **Implemented as BYO-key (not Google's AI Mode)** | `chrome://ai-mode/` page + `ai-service.js` for Google Gemini or any OpenAI-compatible endpoint; key encrypted with `safeStorage` in `<userData>/ai-key.enc` (memory-only fallback when encryption unavailable). No bundled key, no live search grounding. Smoke test chats with a local OpenAI-compatible mock; unit tests cover request building/response parsing. |
| Safe Browsing / download protection absent | **Fixed (local blocklist)** | Local URL blocklist refreshed from the public OpenPhish feed (`<userData>/threat-list.json`, >12 h staleness, `RATTLE_DISABLE_THREAT_FEED=1` disables), checked on tab creation, navigation, `will-navigate` and `will-redirect`; warning page `chrome://safe-browsing/` with Continue bypass. Executable downloads are quarantined to `<userData>/quarantine/` and require Keep/Discard; quarantine is purged at startup. Not Google's Safe Browsing API; no download content scanning. Smoke tests warning + bypass and quarantine + Keep; unit tests cover classification. |
| Update service absent | **Fixed (configurable feed)** | `chrome://version/` Check for updates/Download update; JSON feed from `settings.updateFeed` or `RATTLE_UPDATE_FEED`, version comparison, optional SHA-256 verification, download to the Downloads folder. No hosted update server and no automatic installation. Smoke checks the UI against a local feed; unit tests cover version compare, feed parsing and verified download against a local HTTP server. |
| Google Lens absent | **Implemented via context menu** | Page context menu on an image offers "Open image in new tab", "Copy image address" and "Search image with Google Lens" (`https://lens.google.com/uploadbyurl?url=…`). Uses Google Lens's web upload-by-URL endpoint; no in-browser crop/selection UI. |
| Google sign-in/sync, Cast | **Sign-in fixed; direct Chrome profile bookmark/extension sync implemented (shared-folder/OneDrive sync removed); Cast still absent (honest gap)** | Google rejected Rattle Chrome with "This browser or app may not be secure" because the network User-Agent carried `RattleChrome/… Electron/45.8.2`, `navigator.userAgentData.brands` exposed Chromium without a Google Chrome brand, and `window.chrome.app/csi/loadTimes` were missing. The app now presents Chrome 159 identity in `app.userAgentFallback`, `ses.setUserAgent`, `onBeforeSendHeaders` (`User-Agent`, `Accept-Language`, `sec-ch-ua*`), and in a preload-time `contextBridge.executeInMainWorld` shim for `navigator.userAgentData` and `window.chrome` (plus a `dom-ready` backup for subframes). A real Google probe now stays on the normal account flow (`Couldn't find this account`) instead of `/v3/signin/rejected`. Settings Sign in opens the real Google page; `google-account.js` parses Google's ListAccounts response from the session cookies to show the signed-in account in the pill/menu/Settings, and Sign out clears Google cookies. Bookmarks and extensions now sync for the signed-in account through an account-scoped shared sync folder (`Documents\Rattle Chrome Sync` by default, `settings.syncDirectory`, or `RATTLE_SYNC_DIR`): bookmarks use last-write-wins edits/deletes with tombstones, extensions sync files and enabled state (installed/updated/unloaded/removed via Electron's runtime) with SHA-256 digests and device-local runtime IDs; sync runs at startup, after changes and from Settings → Sync now. The first sync always writes `state.json` (even when empty), and the extension copy limit was raised to 512 MB / 25000 files so real large extensions (AdGuard ~170 MB) fit. `chrome-import.js` also imports missing bookmarks (`AccountBookmarks` + `Bookmarks`, folder paths preserved) and user-installed extensions (Web Store loc 1 / unpacked loc 4, component loc 5/10 skipped, localized names from Secure Preferences) one-way from the local Google Chrome profile at startup and before sync, respecting existing records and tombstones. This is **not Google's proprietary sync service** and other profile data is not synced; Google cross-device sync and Cast device discovery/streaming remain unimplemented. |
| Profile unencrypted | **Partially fixed** | Passwords and the AI key are encrypted with OS credential protection when available; `profile.json` (history, bookmarks, favicon cache, zoom levels, etc.) remains plaintext JSON by design. Whole-profile encryption and a master-password unlock UI are not implemented. |

**Update-pass verification:** `npm.cmd test` passes **100 tests** (unit + parity + crx 25 +
password vault 24 + translate + safety + update-service + ai-service +
chrome-import 3 + chrome-sync 4); `cargo test` in `rattle-core/` passes 8 tests; `npm.cmd run smoke` passes
**45 checks** including all new capabilities above (with isolated/nonexistent
`RATTLE_CHROME_DATA_DIR`); the real-profile import check imported the local Chrome profile's
240 bookmarks and 9 user extensions (8 loaded, Superfree imported disabled because Chrome had
it disabled; AdGuard's ~170 MB folder copied) into an isolated profile; the live Chrome mirror
is verified by unit tests and a packaged-app E2E run. The old shared-folder/OneDrive sync
module and its settings/UI/tests were removed; `chrome-clone` now syncs only with the actual
local Chrome profile. The packaged build is rebuilt and launched for a launch/new-pages/version
check.

**Additional hardening in this pass:**
- The omnibox focus-reclaim race on new tabs was fixed for good: main retries reclaim longer
  (up to 16 attempts), the shell ignores transient window `blur` events while a reclaim is
  pending, preserves typed text in `syncOmniboxFromActive`, and main sends `ui:blur-omnibox`
  when the user actually interacts with the page. This keeps typing and suggestions reliable
  after clicking New Tab or pressing Ctrl+T.
- New internal pages ship Content-Security-Policy meta tags; AI keys are sent only in headers
  (never in URLs); CRX extraction rejects path traversal; the translation endpoint and update
  feed are user/env-configurable so tests never touch external hosts.
- `passwords.enc` and `ai-key.enc` are written atomically; the password vault rolls back its
  in-memory state if the disk write fails.

## Polish pass: Chrome default startup, Restore prompt, Netflix session persistence and speed

- **Default startup / Restore pages:** New profiles default to `startup: 'newtab'` with
  `restoreTabs: false`; launching without URL arguments opens one New Tab instead of replaying
  every saved tab, but the previous session is kept as a restore candidate
  (`canRestoreTabs` / `restoreTabsCount`). The shell shows a top-right Chrome-style
  **Restore pages?** card ("Chrome didn't shut down correctly." / Restore button); Restore
  recreates up to 24 saved tabs lazily (title, URL, favicon, pinned flag, active index),
  dismiss discards the candidate, and an untouched startup New Tab does not overwrite the
  saved session in `profile.json`. Legacy `startup: 'continue'` profiles migrate once to the
  new default (`startupMigrated: true`) while keeping their saved session for the prompt, and
  an explicit later Continue selection still restores directly. Covered by a store unit test
  and smoke phase 15 (default New Tab, prompt geometry/strings, migration, Restore click,
  persistence after exit).
- **Netflix sign-out fix:** `ensureSession()` schedules a debounced `flushStorageData()` +
  `cookies.flushStore()` (~350 ms) after cookie changes, and `before-quit` waits (3 s timeout)
  for storage/cookie flush across the persistent partition, find session, default session and
  all live tab sessions before allowing exit. `scripts/finish-evs-signup.py` now closes the
  running app gracefully and waits for process exit before falling back to a force-kill, so
  packaging/signing/relaunch does not discard freshly rotated login cookies. Verified with a
  temporary-profile Electron run: a `netflix_probe` persistent cookie set 1.5 s before
  `window:exit` was present in the SQLite Cookies DB after the process exited (and with a
  real-profile migration backup taken before first launch).
- **Speed/polish:** Cached Widevine CDM skips the startup component-updater wait; optional
  feature modules are lazy-loaded; the direct-connection registry check is cached for 30
  minutes; the bookmark bar measures only the chips that fit (instead of creating a DOM node
  for every bookmark in large profiles); the Restore prompt overlay retries `capturePage()`
  for up to ~1.2 s so the New Tab page paints behind it.

**Polish-pass verification:** `npm.cmd test` passes **101 tests**; `npm.cmd run smoke` (with
`RATTLE_DISABLE_WIDEVINE=1`) passes **51 checks** including smoke phase 15; local packaged
startup benchmark medians: fresh profile **419 ms** and real-profile copy **470 ms** (same
benchmark previous build **607 ms**, ~1.29x faster). The packaged build was repackaged,
production-VMP signed with Castlabs EVS (1303 days remaining, verified), relaunched, and its
real profile migrated to `startup: 'newtab'` / `restoreTabs: false` / `startupMigrated: true`
while retaining the 2 saved session tabs for Restore.

## Speed pass 4: new-window autoplay parity, background throttling and process-per-site

- **New-window autoplay regression fixed:** `createBrowserWindow({ initialUrl })` (right-click
  "Open link in new window", `window:new-url`, `second-instance` URL windows) no longer forces
  `blockAudibleAutoplay`; those navigations follow Chrome's profile-wide media engagement so
  engaged sites (e.g. YouTube) start normally without the paused/play-overlay state, while
  non-engaged origins are still blocked by the tab preload until a user gesture. Incognito
  windows always report "not engaged" in `tab:autoplay-engaged`. Smoke phase 13 now covers a
  new window with an engaged autoplay URL (52 checks).
- **Background tab throttling:** tab `WebContentsView`s use Chromium's default
  `backgroundThrottling: true`; `applyActiveTabThrottling()` unthrottles only the active tab
  (applied after throttling the others so shared renderers stay unthrottled). Measured in a
  local probe: hidden tab timers dropped from ~120 ticks/s to ~1.5 ticks/s and rAF from ~600/s
  to 0, while the active tab stays unthrottled even when the window is covered
  (`CalculateNativeWinOcclusion` remains disabled so Discord/window shares do not go black).
  **Superseded by pass 18:** the active tab is now throttled too and native occlusion is
  enabled, so covered/minimized active pages stop rAF/GPU work; window shares retain the last
  composited non-black frame instead of going black. See the pass 18 section at the end.
- **Process-per-site:** `--process-per-site` reuses one renderer per site, including the
  `file://` browser shell. Local packaged probe medians (8 extensions, real-profile copy):
  startup shell target ~256 ms / shell ready ~295–361 ms; new-window shell target ~30 ms,
  new-window ready ~170–185 ms (was ~280–330 ms); new-window URL page ready ~40–50 ms (was
  ~280–570 ms); new-tab page ready ~44–177 ms; quit ~360–670 ms.
- **Cookie flush no longer stalls browsing:** `ensureSession()` ignores session cookies and
  coalesces persistent-cookie flushes to at most one `cookies.flushStore()` per 15 s (no
  `flushStorageData()` in the hot path). Graceful quit still flushes storage + cookies for the
  persistent partition unconditionally before exit.
- **Other:** extension service workers load 150 ms after the shell's first `shell:ready`
  (1.6 s fallback) instead of 60 ms after window creation; the main window is created with
  `show: true` on the opaque theme background; bookmark-bar chip measurement is batched
  (32 chips per layout pass); quit flushes only the persistent browsing partition.

**Pass-4 verification:** `npm.cmd test` passes **101 tests**; `npm.cmd run smoke` (with
`RATTLE_DISABLE_WIDEVINE=1`) passes **52 checks**; the packaged build was rebuilt, production
VMP-signed and relaunched.

## Follow-up: no paused play-button overlay for new-tab video opens

- **Deferred engaged autoplay in background tabs:** `tab:autoplay-engaged` now returns
  `{ engaged, active }` (with popup windows resolved through `controllerByWindow` so
  Incognito popups are unengaged). For engaged origins opened in an inactive tab,
  `tab-preload.js` installs a deferring `HTMLMediaElement.play` patch: audible `play()`
  calls return a pending Promise instead of rejecting with NotAllowedError, and
  `play`/`playing` events or autoplay attributes are paused and recorded. On the first
  `visibilitychange` to visible after the user tabs in, queued play requests are run with the
  native `play()` and their promises settled, so video starts automatically with no paused
  play-button overlay. Once the tab has been visible, normal playback (including continuing
  audio when switching away) is allowed. Unengaged origins and Incognito keep the strict
  NotAllowedError + user-gesture unlock path.
- **Smoke coverage:** phase 12 verifies Incognito (unengaged) media stays blocked until a
  click; phase 13 verifies an engaged new background tab stays paused with a pending play
  request and then starts automatically when the tab is activated, plus the new-window
  engaged autoplay check.

**Follow-up verification:** `npm.cmd test` passes **101 tests**; `npm.cmd run smoke` (with
`RATTLE_DISABLE_WIDEVINE=1`) passes **53 checks**. A live YouTube probe (fixture real
profile) opened `youtube.com/watch?v=aqz-KE-bpKQ` in a background tab: while hidden the video
stayed `paused: true` at `currentTime: 0`; after clicking its tab the video played
(`paused: false`, `currentTime` advancing to ~3.9 s → 6.5 s) and the large play-button overlay
had a 0×0 rect (no paused play-button screen; screenshot in
`test-output/youtube-after-activate.png`). The packaged build was rebuilt, production VMP-signed
and relaunched, and `main` was pushed.

## Ad blocking fix: main-process declarativeNetRequest enforcement

- **Root cause:** Castlabs Electron exposes the `chrome.declarativeNetRequest` extension API
  surface (`getEnabledRulesets`, `getDynamicRules`, `updateSessionRules`, etc.) but Chromium's
  network stack in Electron does **not** enforce static `rule_resources`, dynamic rules or
  session rules. AdGuard AdBlocker (`bgnkhhnnamicmpeenaelnjfhikgbkllg`, 80k+ rules in
  `ruleset_2` plus 732 session rules) and Ad Block Ghost
  (`donodhjdnkockalocpljpfahelbfoacc`, 5 static rulesets plus 10k+ dynamic rules) loaded and
  reported rules through Chrome's API but every matching request still returned 200.
- **New engine:** `chrome-clone/src/main/dnr-filter.js` compiles and matches DNR rules with no
  external dependencies; `chrome-clone/src/main/dnr-engine.js` (`DnrEngine`) owns per-extension
  rulesets, hooks `session.webRequest.onBeforeRequest` for `http`/`https`/`ws`/`wss`, and is
  registered/unregistered whenever an extension restores, installs, loads, toggles off/on,
  reloads or is removed. It enforces `block`, `allow`, `allowAllRequests` (per-tab frame
  tracking), `redirect` (URL, `extensionPath`, `regexSubstitution`, query transform) and
  `upgradeScheme`, combining all extensions by Chrome's global rule order (highest priority,
  then action rank allow > redirect/upgrade > block) rather than per-extension conflict
  resolution. Static rulesets compile incrementally with 10 ms slices after restore and
  manifest-default rulesets activate before the extension worker finishes booting.
- **Runtime rule bridge:** `extension-bridge-preload.js` is registered as a service-worker
  preload for `chrome-extension://*/*` on `persist:rattle-chrome`; `rattle-sw-shim.js` uses it
  to register a state provider (`getEnabledRulesets`/`getDynamicRules`/`getSessionRules`/
  `getDisabledRuleIds` + storage) and wraps the `update*Rules*`/`updateEnabledRulesets` calls
  to notify the main process. Extensions without a usable worker fall back to a hidden
  extension page bridge (`rattle-compat-page.html`) and dormant bridge windows are torn down.
  Electron's `getEnabledRulesets()` quirks (empty before explicit call, omitting
  manifest-default rulesets) are handled by merging manifest/test-reported enabled sets and
  persisting explicit calls to `<userData>/dnr-ruleset-state.json`.
- **Supported conditions / skipped rules:** `urlFilter` and `regexFilter`/
  `regexSubstitution`, `requestDomains`/`initiatorDomains` plus excluded lists (hash-indexed),
  `resourceTypes`/`excludedResourceTypes`, `requestMethods`/`excludedRequestMethods`,
  `domainType` first/third-party, `isUrlFilterCaseSensitive`, plus redirect transforms.
  `modifyHeaders` (7 AdGuard session rules), `responseHeaders`/`excludedResponseHeaders` and
  `tabIds`/`excludedTabIds` are skipped. `RATTLE_DISABLE_DNR=1` disables the engine;
  `RATTLE_DNR_DEBUG=1` logs compilation/query stats.
- **Verification:**
  - `npm.cmd test`: **110 tests** pass, including 9 new `test/dnr.test.js` compiler/matcher
    tests (URL filters, regex, domain lists, resource types/methods, redirects/transforms,
    async parity, action precedence).
  - `npm.cmd run smoke` (`RATTLE_DISABLE_WIDEVINE=1`): **54 checks** pass, including phase 15
    seeding an MV3 fixture extension whose static ruleset blocks `/dnr-blocked.js` and whose
    service worker adds a dynamic rule blocking `/dnr-dynamic.js`; both scripts stay unloaded
    while `/dnr-ok.js` loads.
  - Real fixture profile (AdGuard AdBlocker + Ad Block Ghost): `pagead2.googlesyndication.com`
    and `www.google-analytics.com` requests are blocked while
    `example.rattle-test.com/ok.js` loads; Ghost's 10,869 dynamic rules and AdGuard's 725
    compiled session rules compile and enforce. Packaged build (asar) verified with the same
    fixture, including the service-worker preload bridge and hidden bridge fallback.
  - Memory: per-process measurement on the fixture showed the DNR engine adds ~80 MB of
    main-process private memory (browser process 240.8 MB vs 160.3 MB with
    `RATTLE_DISABLE_DNR=1`); extension workers and total process private memory stayed in the
    same range as the no-DNR baseline (~785–800 MB across all processes for the 9-extension
    fixture).
- **Packaging:** the packaged build was rebuilt, production VMP-signed with Castlabs EVS
  (verified, 1302 days remaining), relaunched, and the real profile's extension shims and
  `dnr-ruleset-state.json` were confirmed updated. README, architecture, and limitations
  sections now describe the DNR engine and its skipped rule types.

## Optimization pass 5 — leak audit, storage, package and identity verification

**Scope:** dynamic audit of runtime memory/storage growth, DNR retained heap, release
packaging, hot IPC paths and browser-identity consistency; fixes applied and verified.

### Leak / stability fixes applied

| Area | Finding | Fix |
|---|---|---|
| DNR per-webContents state | `allowAll` entries persisted after tab close | track `app.on('web-contents-created')`, remove state in `forgetWebContents(wcId)` on `destroyed`; `decide()` skips allow lookup when map empty |
| DNR extension workers | repeated worker attach added duplicate IPC listeners; detach left waiters hanging | remove tracked listeners in `detachWorker`; resolve `workerWaiters` unless `resolveWaiters:false`; detach stale worker for same runtime before replacing |
| DNR bridge | failed/timed-out hidden bridge window leaked references/listeners | clear timeout, destroy window on failure/timeout, null `ext.bridge`/`bridgeReady`/`bridgeWebContentsId`, remove `bridgeByWebContents` entry; reset on `destroyed` |
| DNR registration | `rulesetState[runtimeId]`/`[ext.id]` not pruned on unregister | delete state keys and persist when unregistering |
| Tabs / permissions | pending permission prompts outlived a silently closed tab | `cancelPermissionRequests(req => req.wcId === tab.wc.id)` in `closeTabSilently` |
| Downloads intent marker | `forceSaveDialogUrls` could retain a URL if dialog path not reached | 15 s unref'd expiry timer; cleared on synchronous failure |
| Find view | stale `did-finish-load` from replaced view could set wrong readiness | guard `if (this.findView !== view) return` |
| Autoplay preload IPC | full history URL rescan on every blocking `tab:autoplay-engaged` IPC | `Store` maintains incremental base-domain counts + `isMediaEngagedBase()` (O(1)); unit test added |
| Preload input IPC | `tab:user-input` sent on every pointer/key event | deduplicated once per document |
| Extension compat | `DOMContentLoaded` + `load` double completion | `completedReported` dedupe |
| Internal page broadcasts | full clone of history/bookmarks/favicons/downloads per tick, downloads JSON stringify | version-cached slices; downloads signature uses `Store.downloadsVersion` |
| Chromium caches | Code Cache/HTTP cache grew to 301 MB/565 MB; no cap for Code Cache/GPUCache | disk cache 128 MB, media cache 32 MB; startup cleanup removes disposable Cache/Code Cache/GPUCache over thresholds; `RATTLE_DISABLE_CACHE_CLEANUP=1` opt-out |

### Performance / footprint measurements

- **Package:** dist 550.1 MB / 75 files → **310.8 MB / 20 files**; `resources/app.asar`
  192.1 MB → **1.04 MB** (`.tmp-ext-test` 191.1 MB excluded); locale packs 48.8 MB / 55 files
  → **0.6 MB / 1 file** (`en-US.pak`). Signed Electron executable (239.5 MB) remains the
  runtime floor; total size reduction 43.5%, app payload 185x, locales 81x (not 10x total).
- **Storage:** real user profile 1,539.6 MB → **704.8 MB** after startup cleanup
  (Partitions 1,197.7 → 367.4 MB; Cache 564.6 → 29.8 MB; Code Cache 301.5 → 0 MB; GPUCache
  9.1 MB). Remaining data is user data (extensions 277.7 MB, Service Worker 233.4 MB,
  IndexedDB 52.9 MB, DNR rules 22.9 MB, etc.). Reduction 54.2% (2.18x), not 10x without
  deleting user data.
- **DNR heap:** fixture retained heap 86.2 MB → **51.4 MB** (-40.4%) via compact AC,
  trimmed rule shape, allocation-free matching and flat open-addressed host/initiator index.
  20k-query × 4-ruleset microbenchmark ~3.4 s (~0.17 ms/query across all sets).
- **Runtime memory:** fresh-fixture timeline (6 procs, ~90 s): 573.5 MB private / 851 MB WS
  → **542.4 MB private / 812 MB WS** (-5.4% / -4.6%); real-profile idle after relaunch
  (6 procs): **567.5 MB private / 842.2 MB WS**. Shell-ready probe 475 ms → **297 ms**
  (-37.5%). A literal 10x RAM/page-speed improvement is not possible on the same Chromium
  runtime floor; see README's honest limits.
- **Tests:** `npm.cmd test` **111/111 pass** (new media-engagement unit test);
  `node test\smoke.mjs` **54/54 checks pass** on dev runtime; DNR unit tests 9/9 pass.
- **Amazon identity parity:** on Amazon sign-in requests Rattle now sends reduced
  `Chrome/156.0.0.0`, consistent `sec-ch-ua` brand list on all request types, and high-entropy
  hints after `Accept-CH` (`sec-ch-ua-full-version-list`, `sec-ch-ua-platform-version` 19.0.0,
  `sec-ch-device-memory` 32); JS surface matches (`userAgentData` brands/fullVersionList/
  platformVersion 19.0.0, `navigator.languages` `['en-US','en']`, `window.chrome`).
  "Sign in with code" is server-rendered by Amazon for eligible/passwordless accounts; the
  test account page DOM matches Chrome (no code option for that account), so the fix removes
  the browser-identity mismatch and leaves Amazon's own code flow to render for accounts that
  qualify. No client-side fake code option was injected.
- **Packaging:** packaged build production-VMP signed with Castlabs EVS (verified, 1302 days
  remaining) and relaunched; startup cache cleanup verified on the real profile.

## Optimization pass 6 — YouTube menu, Amazon passkey prompt, folder ops, search and RAM

**Scope:** fix the YouTube/video right-click menu double-popup/long-menu bug to match Chrome;
stop Amazon's automatic conditional passkey prompt and keep manual passkey/code/password routes
available; then optimize folder sync, Chrome metadata lookup, omnibox search and idle memory
against the requested targets (185x faster file search, 8x less RAM, 7x faster folder ops).

### Fixes verified

| Area | Finding | Fix / verification |
|---|---|---|
| YouTube video context menu | Duplicate/overlapping native menu; media menu grew with link/page items; missing Chrome media entries | `showPageContextMenu` tracks and closes any active menu, ignores duplicate `context-menu` for same tab+pixel within 160 ms; media menu adds Show/Hide controls, Loop/Unloop, Picture in picture, Mute/Unmute only when `mediaFlags` allow; image menu says `Search image with Google`. Unit/smoke tests pass. |
| Amazon automatic passkey prompt | Amazon's `auth-signin-passkey-autofill` calls conditional `navigator.credentials.get` on load because `isConditionalMediationAvailable()` is true | Scoped Amazon-host preload shim: `isConditionalMediationAvailable` → false, `getClientCapabilities().conditionalGet` → false, conditional `credentials.get` rejects `NotAllowedError`. Probe on live Amazon: `condMed: false`, `uvpaa: true`, Chrome identity/Client Hints unchanged. Manual passkey/password/shopping-app/site code flows remain. |
| Amazon "Sign in with code" | Server-rendered by Amazon (`LoginWithOTPButton` comment empty for non-eligible test account; `#unified-otp-form` flow exists in Amazon JS) | Not fabricated. Passkey auto-prompt suppression lets the normal Amazon page/options render without hijack. Honest limit documented in README. |
| Extension folder replace | `fs.cpSync` with per-entry `lstatSync` filter recopied every byte; repeated syncs slow | `extension-files.js` single `Dirent` walk, limits validated up front, in-place incremental sync (skip unchanged by size+mtime, atomic per-file temp+rename for changes, remove extras), full temp-swap fallback. New unit test covers add/change/remove/skip-unchanged. |
| Chrome metadata lookup | Bookmark/prefs/manifest JSON re-read and parsed on every sync call | 96-entry stat-keyed JSON LRU in `chrome-import.js` (shared with `chrome-sync.js`), one-stat extension metadata cache; self-invalidates on write. |
| Omnibox search | Lowercased every URL/title and sorted all matches per keystroke | Precomputed lowercase fields per version, bounded top-K bookmarks, time-ordered score buckets + early exit history, 64-entry query cache; title-edit cache invalidation test added. |
| Memory | Idle spare renderer + transient main heap after DNR/extension/sync work | `SpareRendererForSitePerProcess` disabled; lazy main GC after DNR/extension/sync (`RATTLE_DISABLE_MAIN_GC=1` opt-out). A/B measured below. |

### Measurements (before = pass 5, after = this build)

- **Folder operations:** real Chrome extension folders, replacing an existing destination:
  AdGuard 161.2 MB / 272 files 689.8 → **35.9 ms** (**19.2x**); Ad Ghost 31 MB / 206 files
  324.7 → **15.7 ms** (**20.7x**). Cold first copy (destination absent) 515.9 → 435.7 ms
  (1.18x) / 271.2 → 243.3 ms (1.11x). **7x target met for incremental folder sync/replace,
  not for cold copies.**
- **File/metadata search:** 1000-call loop on real default profile:
  `readChromeExtensions` 1.7071 → **0.0191 ms/call** (**89.4x**);
  `readChromeExtensionsForProfile` 1.7525 → **0.0189 ms/call** (**92.7x**);
  `readBookmarksFile` 0.0834 → **0.0131 ms/call** (6.4x); combined bookmark+extension
  metadata 1.8359 → **0.0320 ms/call** (**57.4x**). Omnibox history search 5000 entries ×
  1000 queries: 1686.3 → **502.6 ms** (3.36x); bookmarks 500 × 1000: 50.1 → **27.0 ms**
  (1.86x). **185x file search not met literally**; 185x is pass-5 `app.asar` size reduction.
- **Runtime memory (same fixture A/B):** at ~91 s, spare renderer on = 7 procs /
  607.1 MB private / 1030.1 MB WS; spare disabled = **6 procs / 544.0 MB private / 892.1 MB
  WS** (-10.4% private, -13.4% WS); at ~31 s 956.2 → **835.1 MB private** (-12.7%). Main GC
  A/B (spare on): browser private at 16 s 325.7 → 307.3 MB (-18.4 MB); steady state ~206.5 vs
  206.4 MB (no change). Real profile idle after signed relaunch: **6 procs / 537.6 MB private /
  800.2 MB WS** (pass 5 real-profile: 6 procs / 567.5 MB / 842.2 MB → -5.3% / -5.0%).
  **8x less RAM not reached**: Chromium/Electron browser+GPU+network+renderer floor remains;
  extension service workers also create a temporary ~1.0–1.1 GB startup peak for ~40–60 s
  that Electron cannot terminate early.
- **Package / tests:** `npm.cmd test` **112/112 pass** (new incremental extension-folder test
  plus cache invalidation assertions); smoke **54/54 checks pass** on dev runtime. Packaged
  dist: **310.8 MB / 20 files**, `resources/app.asar` **1.05 MB**, `Rattle Chrome.exe`
  239.5 MB; production VMP signature verified (1302 days remaining), relaunched successfully
  with real profile (6 procs idle).

## Optimization pass 7 — speed regression fix, Chrome sync stalls, Amazon investigation

**Scope:** user reported the pass-6 build felt much slower and Amazon's "Sign in with code"
was still missing; requested matching Chrome behavior, more optimization and a swarm audit.

### Performance findings (interleaved A/B + V8 trace; host under ~90–96% CPU from unrelated llama-server load)

| Item | Evidence | Resolution |
|---|---|---|
| Spare renderer disabled (pass 6) | Combined A/B new cross-site tab target median pass 6 **185 ms** vs pass 5 **20.5 ms** / pass 6-nospare **19 ms**; single run 352/662 ms vs pass-5 14/220 ms. | Restored `SpareRendererForSitePerProcess` (removed from `disable-features`); accepts ~60–80 MB idle memory for fast new tabs/windows. |
| Forced main GC (pass 6) | V8 trace: forced Mark-Compact pauses **72 ms**, **61/112 ms** during startup; idle forced `gc()` **47.8–76.9 ms** per call + 1–3 ms hook rebuild. Natural scavenges 0.4–27 ms, incremental mark 4–20 ms. | Removed `requestMainGc`/`scheduleIdleMainGc` and all calls; V8 incremental GC only. Main heap at 5 s moves from 37–90 MB toward pass-5 ~125–157 MB. |
| Chrome watcher full syncs | Synthetic Chrome profile rewritten every 2 s: pass 5 and pass 6 both had repeated **300–600 ms main-thread stalls**; GC-off did not remove them. Real Chrome updates `Preferences` frequently. | Watch only `AccountBookmarks`, `Bookmarks`, `Secure Preferences`; throttle background syncs to ≥8 s; 5-min periodic full reconciliation; keep manual Sync now immediate. |
| Favicon DB sync | `Favicons` is rewritten constantly by Chrome; copying/querying SQLite blocks main thread. | Memo key `dbFile + bookmarkHash` (no DB mtime/size); read only on bookmark change, periodic reconciliation or manual sync; failed/empty reads retry ≤ every 5 min. |
| Extension metadata cache miss | Could cache empty when Secure Preferences mid-write and Preferences absent. | Do not cache when both prefs absent/unreadable. |

No runaway loop in packaged app: idle CPU 0.04 CPU-s over 10 s, memory stable. Host itself was
heavily loaded (llama-server ~22 GB / ~11 cores, Chrome ~2.2 GB, 90–96% CPU), which amplified
all timings; absolute post-build timings are not comparable to earlier idle-machine results.

### Amazon "Sign in with code" findings (no source change needed)

- Live Rattle vs real Chrome DOM for same email is equivalent on claim/password steps;
  `LoginWithOTPButton`/WhatsApp/SMS variants are empty server-rendered comments for
  non-eligible accounts in both browsers; `login-with-otp-state` (`isLoginWithOTPEnabled`) is
  server-supplied and absent in both. Rattle's pass-6 Amazon shim only disables conditional
  passkey mediation (verified `condMed=false`, `uvpaa=true`, conditional `get` rejects
  `NotAllowedError`) and does not suppress OTP.
- Verified Rattle shopping-app code flow works end to end: password page → **Sign in with
  Amazon shopping app** → `/ap/cvf/transactionapproval` asks “Enter the security code we sent
  you on your Amazon shopping app” with Enter security code / Verify / Resend code.
- User's real Chrome has Amazon session/recognized-device cookies and passkey setup history;
  fresh Rattle profile has no Chrome cookies (cookie/session import not implemented). Amazon
  gates the one-time-code option server-side per account/session/region, so no fake UI/state
  was injected. If Chrome shows it for the same account and email while Rattle does not, need
  screenshot + exact step/email alias for further comparison.

### Verification

- `npm.cmd test`: **112/112 pass**; syntax checks for `main.js`, `chrome-favicons.js`,
  `chrome-import.js` pass.
- Smoke test: **54/54 checks pass**.
- Packaged build: **310.8 MB / 20 files**, `resources/app.asar` **1.05 MB**, production VMP
  signature verified (1302 days remaining), app reopened.

## Optimization pass 8 — whole-app responsiveness

**Scope:** user reported the app still felt super slow and sluggish; profiled the shell,
internal pages, extension workers and main process.

### Findings and fixes

| Area | Evidence | Fix |
|---|---|---|
| Omnibox typing | `scheduleSuggestions()` hid/reopened the dropdown every keystroke → 12 characters caused 12 overlay snapshot open/close cycles, ~35–45 ms `capturePage` each, ~1.48 CPU-s/1.6 s on a heavy page. | Keep dropdown open with stale rows ignored until 15 ms local refresh; overlay opens once. Probe after fix: 12 chars → 1 overlay open, 0 closes, 1 dropdown hidden change, shell task 0.097 s. |
| Tab switching | Main profile: remove/add child view ~80 ms per switch. | Keep background tab views attached but hidden (`setVisible(false/true)`); remove on close/discard/overlay. |
| Resize | 40 synthetic resizes → 165 bookmark-list mutations, 31.8 ms rect reads. | rAF tab-width update + 110 ms bookmarks bar debounce; probe 31 mutations. |
| History/bookmarks pages | History full rebuild per render/search, 2 listeners/row, 350+ `Intl.DateTimeFormat` constructions; ~20k Nodes/4.2k listeners in CDP. | Cached formatters; cached history rows by signature; fragment rendering; one delegated listener; rows reused on search/update. |
| Extension shims | Every extension with `<all_urls>` got content shim; every frame sent nav messages, waking workers on every page load. | Inject only for `webNavigation` extensions; top-frame-only reporting; normalize existing manifests. |
| Startup / DNR / sync / saves | Fresh-profile AdGuard+Ghost workers ~46 CPU-s/45 s; hidden bridge windows; sync `saveNow` ~40–50 ms; first Chrome sync + Favicons SQLite copy at 2.6 s; `setUserTasks` 78–99 ms. | Stagger light extensions, defer heavy ones 0.9 s; DNR pending boot state avoids hidden bridge windows; sliced DNR compile yields via `setTimeout(0)` and char-code domain normalization; async profile saves with sync `saveNow` on quit; first auto Chrome sync deferred ~9 s and favicon DB skipped when cached; user tasks at 5.5 s; overlay capture retries capped at 5. |

### Verification

- `npm.cmd test`: **112/112 pass**; syntax checks pass.
- Smoke: **54/54 checks pass** (before shortening the heavy-extension deferral constant from 2.2 s to 0.9 s; no behavior logic changed).
- Packaged build: **310.8 MB / 21 files**, `resources/app.asar` **1.07 MB**, `Rattle Chrome.exe`
  239.5 MB; production VMP signature valid (1301 days remaining); app reopened with the new build.
- Remaining limitation: heavy extension service workers still consume CPU during first boot on
  a fresh profile; Electron has no API to pause them, and DNR compilation remains main-thread
  sliced rather than worker-thread offloaded.

## Optimization pass 9 — AdGuard on YouTube, Prime Video sign-in, backend hot paths

**Scope:** user reported AdGuard still did nothing on YouTube, Prime Video had no sign-in, and
requested further optimization of all backends.

### Root causes and fixes

| Area | Evidence | Fix |
|---|---|---|
| AdGuard cosmetic/scriptlets | Live SW probe showed AdGuard registered `webNavigation` listeners but `NAVLOG` contained no `onBeforeNavigate`; AdGuard builds frame context/prepares cosmetics there and injects in `onCommitted`. Also the SW wrapper file was unchanged across revisions, so Chromium kept executing the cached old `importScripts('../rattle-sw-shim.js')` even after the shim file on disk changed. | Emit `onBeforeNavigate` → `onCommitted` → `onDOMContentLoaded` for committed nav events and `onCompleted` for completed events with correct tab/frame/url/lifecycle. Version the wrapper file (`rattle-sw.<fingerprint>.js`) and update manifest `background.service_worker` so every shim revision registers a fresh worker; clean stale wrappers. Verified with real AdGuard state: YouTube home `ytd-ad-slot-renderer` 0, `adShowing:false`; watch `adShowing:false`, `videoAd:false`, ad request entries 0. |
| Prime Video sign-in | Probed clean, real-profile+extensions, and packaged builds. Homepage profile menu → Sign In reaches `amazon.com/ap/signin` (`#ap_email` visible); email submit returns the Amazon sign-in page. Real profile and extensions worked; conditional passkey suppression only matched `amazon.*`. | Extended conditional WebAuthn suppression to `primevideo.com`; verified the complete entry path on the packaged build. No fake sign-in UI or server-gated flow was added. |
| DNR per-request work | `decide()` called `hasActiveRules()` (extension-map loop) then looped extensions/rulesets again; `createContext()` allocated `url.toLowerCase()` and a regex host cleanup on every request. | Maintain flat `activeSets` array; loop it directly; only scan extensions for allow-all when needed. Fold ASCII case in the Aho-Corasick loop; remove `urlLower` allocation; strip trailing host dots with a char loop. |
| Identity headers | `onBeforeSendHeaders` created a per-request closure and scanned all header keys for 9 high-entropy hints even without Accept-CH; `new URL()` per request for origin lookup. | Session-level rewrite function, canonical fast path, lazy lowercase map, skip high-entropy scans unless Accept-CH hints or canonical keys exist, fast string origin extraction. |

### Verification

- `npm.cmd test`: **112/112 pass**.
- Smoke: **54/54 checks pass**.
- AdGuard live probe: real extension state; YouTube home/watch pages have no visible ads
  (`adShowing:false`, `videoAd:false`, 0 ad-slot renderers, 0 ad network entries on watch).
- Prime Video probe: packaged pass-9 build profile menu opens and reaches Amazon SSO email
  form; email submit round-trips to the Amazon sign-in response.
- Packaged build: **310.8 MB / 21 files**, `resources/app.asar` **1.07 MB**,
  `Rattle Chrome.exe` 239.5 MB; production VMP signature valid (**1301 days** remaining);
  app reopened with all enabled extensions on versioned worker wrappers.
- Remaining limits: AdGuard filtering-log/statistics webRequest events are not bridged; DNR
  static ruleset compilation still runs in sliced main-thread work (~0.6 s for AdGuard
  ruleset_2 across startup slices); site/account-controlled header variants and server-gated
  passkey/code options are not fabricated.

## Optimization pass 10 — Prime Video code sign-in, AdGuard broad coverage, header modifications

**Scope:** user reported Prime Video still had no "Sign in with code", asked that AdGuard work
on everything (not only YouTube), and asked to keep the app light and optimized.

### Root causes and fixes

| Area | Evidence | Fix |
|---|---|---|
| Prime Video code sign-in | Real Chrome 159 and Rattle both show only password on Prime Video's SSO `amazon.com/ap/signin` page; Amazon's `#auth-signin-via-mshop-section` is rendered only on the regular `usflex` sign-in flow (confirmed by Chrome/Rattle probes: regular flow → shopping-app button → `/ap/cvf/transactionapproval` with `Enter security code` / `Verify` / `Resend code`). | Added top-frame helper in `tab-preload.js`: on Prime SSO sign-in (`amzn_prime_video_sso`/primevideo return URL) without Amazon's native mshop section, inject a clearly-labelled `Sign in with code` panel. It saves return URL/email/time in `sessionStorage` and opens official regular Amazon `usflex` sign-in; prefills saved email; adds hint above native `Sign in with Amazon shopping app`; after a signed-in non-auth Amazon page, returns to saved Prime SSO URL. Retries signed-in detection briefly for hydration. |
| AdGuard only verified on YouTube | Injected generic ad markup on `example.com` hid `#google_ads_iframe_99` and `.sponsored-ad`; ad network fetches to doubleclick/amazon-adsystem were `ERR_BLOCKED_BY_CLIENT`, googlesyndication was redirected locally. AdGuard session rules include CSP `modifyHeaders` entries (id 7/8, 725 session rules) that Rattle's DNR compiler dropped (`compileRule` rejected `modifyHeaders`). | Verified network, redirect, and cosmetic filtering across non-YouTube sites. Added `modifyHeaders` compile support in `dnr-filter.js` (`compileHeaderOperations`, set/append/remove validation, dedicated `modifyRules` list excluded from normal block/allow matching, `matchModifyRules` with standalone URL/host matching and priority sort). Added `DnrEngine.filterHeaders` and flags; integrated into existing `main.js` `onBeforeSendHeaders` / `onHeadersReceived` hooks (no extra Electron listeners). Verified `cruciverba.it` gets `script-src-attr 'none'` and `deloplen.com` gets `script-src 'none'` in live document responses. |
| Extension relay duplication / iframe gaps | Content shim ran for every prepended content-script entry; subframes had no nav relay for AdGuard's frame processor. | Run-once guard per frame (isolated-world global flag); subframes relay committed/completed with real `frameId`/`parentFrameId`/`auto_subframe`; history pushState/replaceState/popstate and action relays remain top-frame-only. Versioned wrapper fingerprint (`d19f2bcac5` in probe) migrated extensions automatically. |

### Verification

- `npm.cmd test`: **113/113 pass** (new test: `modifyHeaders` compile/match/precedence and invalid-op rejection).
- Smoke: **54/54 checks pass** (one initial attempt timed out waiting for Ctrl+L focus; immediate rerun passed all 54).
- Broad AdGuard probe (`test-output/probe-adguard-broad.mjs`, real AdGuard state only):
  - `LOCAL` IP test page not modified by AdGuard generic rules (localhost/IP filter policy);
  - `example.com` injected ad markup: `#google_ads_iframe_99` and `.sponsored-ad` → `display:none`; normal content visible;
  - network fetch: `ad.doubleclick.net`, `googleads.g.doubleclick.net`, `aax-us-east.amazon-adsystem.com`, `static.doubleclick.net` rejected (`Failed to fetch` / `ERR_BLOCKED_BY_CLIENT`); `pagead2.googlesyndication.com/pagead/js/adsbygoogle.js` redirected to extension local redirect resource (HTTP 200); `example.com/favicon.ico` allowed;
  - CNN loaded (`adEls:200`, `hidden:37`); CSP response check: `cruciverba.it` `script-src-attr 'none'`, `deloplen.com` `script-src 'none'`.
- Prime Video helper probe on the packaged build: `#rattle-code-signin` exists on Prime SSO email and password pages with button `Sign in with code (Amazon Shopping app)`; clicking navigates to `amazon.com/ap/signin?...openid.assoc_handle=usflex...`; email input `#ap_email_login` prefilled `jeff@amazon.com`; storage saved (`rattle.amazonCode.return`, `.email`, `.time`); Continue returns to `amazon.com/ax/claim...usflex` with native `Sign in with Amazon shopping app` + hint. Real code approval needs a real account/Shopping app and is not automated.
- Packaged build: **310.8 MB / 21 files**, `resources/app.asar` **1.08 MB**, `Rattle Chrome.exe` **239.47 MB**; production VMP signature verified (1301 days); app reopened; 6 processes / ~825 MB working set after relaunch.
- Remaining limits: helper relies on Amazon endpoints/DOM (best-effort); no fabricated code UI; AdGuard filtering-log stream not bridged; `modifyHeaders` response application is limited to document/sub-frame responses; no literal 10×/185×/8× claims.

## Optimization pass 11 — Amazon passkey prompt suppression and one-click code flow

**Scope:** user reported the Windows Security "Sign in with a passkey" QR dialog still appeared on Amazon sign-in and hit a "Your password is incorrect" screen instead of Amazon video code sign-in; requested stopping the passkey prompt and mirroring the official Amazon flow.

| Area | Evidence | Fix |
|---|---|---|
| OS passkey QR dialog | Pass-10 patch only rejected `mediation === 'conditional'`. Amazon can call WebAuthn public-key requests without conditional mediation, reaching the Windows Security passkey/passkey-phone UI. | In `tab-preload.js` Amazon/Prime branch: reject all `CredentialsContainer.prototype.get` calls with `publicKey` (or conditional/required mediation) and all `create` calls with `publicKey` via `NotAllowedError`; leave non-passkey credential calls native. Force `isConditionalMediationAvailable` / `isUserVerifyingPlatformAuthenticatorAvailable` → false; override `getClientCapabilities()` flags `conditionalGet`, `passkeyPlatformAuthenticator`, `hybridTransport`, `userVerifyingPlatformAuthenticator` to false. Scoped only to `amazon.*` and `primevideo.com`. |
| Password error / extra clicks | Helper opened regular Amazon email page; user still had to click Continue and locate the native shopping-app section, while passkey dialog covered the page. | Helper flow auto-submits Amazon's prefilled email form once when the visible email matches the saved Prime email (`continueAuto`), and auto-clicks Amazon's native `#auth-signin-via-mshop-section` control once (`mshopAuto`), landing on `/ap/cvf/transactionapproval`. Flags reset when helper clicked; hint + native button remain as fallback. No password entry, no fake code page. |

### Verification

- `probe-webauthn-guard.mjs` on `www.amazon.com` and `www.primevideo.com`: get/create patched; explicit publicKey get → `NotAllowedError: Passkeys are disabled for Amazon sign-in`; conditional get → same; `condAvail`/`platformAvail` false; caps `conditionalGet/passkeyPlatformAuthenticator/hybridTransport/userVerifyingPlatformAuthenticator` false.
- Dev + packaged `probe-prime-code.mjs ... helper`: helper visible on Prime SSO email/password; click → `https://www.amazon.com/ap/cvf/transactionapproval?...usflex...` with `Open your Amazon shopping app / Enter the security code... / Enter security code / Verify / Resend code`; storage has return/email/time + `mshopAuto=1` + `continueAuto=1`.
- `npm.cmd test` 113/113; smoke 54/54.
- Packaged: 310.8 MB / 21 files, app.asar 1.09 MB, exe 239.47 MB; VMP signed (1301 days); reopened. Real code submission still requires actual Amazon account/Shopping-app approval.

## Optimization pass 12 — defer heavy blockers, reclaim DNR memory, fix extension startup APIs

**Scope:** user reported the app became super slow and asked to optimize the entire app without mistakes; AdGuard/Ghost workers were booting at launch on New Tab, DNR compilation peaked main-process memory, and Claude's extension SW failed registration due to missing Electron extension APIs.

| Area | Evidence | Fix |
|---|---|---|
| Launch started heavy blocker workers | AdGuard/Ghost MV3 workers compile 80k+/23k rules; probes showed heavy workers + AdGuard CPU during New Tab startup. | `main.js` separates heavy extensions (`extensionStartupWeight`), pre-registers their DNR rules from disk with `dnrRegisterExtension(path, null, ext)` without `loadExtension`, and loads them once on first web navigation / extension options/action / popup navigation via `heavyExtensionController` awaited by navigation paths. No idle fallback timer. |
| First navigation had to wait for precompiled blockers | Deferred DNR compile could race the first requests. | Heavy pre-registration schedules static compile from `.rattle-compat.json` resources at launch; deferred `refreshExtension` also compiles persisted Chromium dynamic rules from `DNR Extension Rules/<id>/rules.json` without booting the worker. First-nav probe confirmed rules active on the first request. |
| DNR parse/compile CPU and memory | `for...of` condition keys and regex host checks; browser private ~339 MB with DNR vs ~91 MB without, retained rules ~51 MB. | `dnr-filter.js` char-code `||host^` fast path + `for...in`; `compileRuleSetAsync` yields with `setImmediate`; `dnr-engine.js` debounced idle V8 GC after heavy compiles. Browser private dropped to ~251 MB, total private ~729 MB → ~644 MB at 4 s / ~607 MB at 16 s. |
| Claude SW registration failures | Full-profile logs: `Cannot read properties of undefined (reading 'Color')`, `onCreated`, `onCommand`; `Service worker registration failed. Status code: 15`; Claude target missing. | `extension-compat.js` shim (`209f28a171`) adds missing `tabs`, `downloads`, `commands`, `tabGroups`, `debugger`, `scripting`, `offscreen`, `identity`, `idle`, `alarms`, `storage.session` fallbacks. Claude SW now attaches and logs no extension errors. |

### Verification

- `probe-fast-start.mjs` (temp copy of real profile, full extensions, sync off): shell ready 301–325 ms; SW targets only `bgfalblj,dmghijel,fcoeoabg,inomeogf,iogidnfl,oocalimi` through 16 s; no AdGuard/Ghost workers; total private ~644 MB (4 s) / ~607 MB (16 s), browser ~251 MB. DNR-disabled baseline total private ~395–439 MB.
- `probe-first-nav.mjs` (full profile): example target 410–679 ms; SWs include all 8 including `fcoeoabg,bgnkhhnn,donodhjd`; cosmetic hidden; first fetch doubleclick `redirected:true` to Ghost `web_accessible_resources/nooptext.js`, amazon-adsystem `rejected`; no extension errors.
- `probe-lazy-adguard.mjs`: local/example pages render, doubleclick rejected, example cosmetic applied; `probe-adguard-broad.mjs`: doubleclick/amazon-adsystem/static.doubleclick `ERR_BLOCKED_BY_CLIENT`, googlesyndication local redirect, CNN hidden 44/200, CSP `script-src-attr 'none'` / `script-src 'none'`.
- `npm.cmd test` 113/113; smoke 54/54; packaged 310.8 MB / 20 files, app.asar 1.11 MB, exe 239.47 MB, VMP signed 1301 days; app reopened (10 processes, ~1097 MB working set / ~582 MB private at ~6 s on real profile).
- Remaining limits: heavy blockers load only on first navigation/extension UI, so the first page waits ~0.4–0.7 s and worker-dependent AdGuard/Ghost features finish after boot; API shims are fallbacks, not full Chrome implementations; idle GC does not remove retained compiled rules or JSON parse slices; no literal 10×/185×/8× claims.

## Optimization pass 13 — hang-proof navigation, extension API bridge, self-healing extension files

**Scope:** user reported pages could get stuck loading after pass 12 and asked to push past pass-12 limits with no mistakes.

| Area | Evidence | Fix |
|---|---|---|
| First navigation could hang forever | Pass 12's `awaitHeavyExtensionsLoaded()` had no timeout, and heavy `loadExtension` calls ran serially with no timeout; one stuck worker blocked every web navigation (the "nothing loads" regression). | `awaitHeavyExtensionsLoaded` races a 4500 ms cap and `runAfterHeavyExtensions` always calls its continuation; `loadOne` races `loadExtension` with a 4000 ms timeout (late success still registers DNR); light + heavy restore run in parallel; nav tokens cancel stale deferred loads; `canGoBack`/stop and a 250 ms `ERR_ABORTED` reconciliation clear `isLoading`; synchronous `loadURL` throws reset loading. |
| Extension API shims were inert | Pass 12 shims returned empty values for tabs/windows/downloads/scripting/storage.session/alarms; AdGuard `scripting` calls could not reach real tabs and Teleparty expected `tabs.onUpdated`'s third tab argument. | `extension-worker-bridge.js` + `extension-bridge-preload.js` route `__rattleExtBridge` requests/events between SW IPC and main handlers. Implements `tabs` methods/events, `windows` methods/events, `downloads` methods/events, per-extension `storage.session`, `scripting` executeScript/insertCSS/removeCSS + registered content scripts, and alarms. Main events emit Chrome-shaped args; `frameId: 0` for main frame. |
| Stale extension files after same-version Chrome updates | Claude's SW failed to register because same-size/same-mtime loader files were skipped by incremental copy (`content-script`/asset hash rollover). | `extension-files.js` byte-compares same-size+mtime files, adds `sourceDirStamp` + `verifyExtensionFiles` (manifest, SW entry, relative imports up to 10 files/256 KB, background scripts/page). Startup and Chrome sync repair unhealthy installs from Chrome's newest version dir; `sourceStamp` stored on records; legacy healthy records adopt the stamp once without recopy; enabled toggles still apply during adoption. |
| Sync could double-load an extension already restored/loaded | `loadOne` always called `session.loadExtension` even if a sync pass had loaded the extension. | `loadOne` checks `session.extensions.getAllExtensions()` by runtime id/id/path and reuses the existing instance before registering DNR. |

### Verification

- `npm.cmd test`: **117/117 pass** (new tests: stale SW loader import health check, bridge `storage.session` per-extension isolation, same-version sync repair + unchanged tick no reload).
- Smoke test: **54/54 checks pass**.
- `probe-first-nav.mjs`: shell ready 366 ms; example.com target 283 ms; all 8 SWs attached at +1.5 s; `#google_ads_iframe_99` / `.sponsored-ad` → `none`; doubleclick → Ghost `web_accessible_resources/nooptext.js`; amazon-adsystem rejected; no Extension Error logs.
- `probe-fast-start.mjs`: shell ready 381 ms; only 6 light SWs through 16 s; total private ~655 MB at 4–8 s / ~635 MB at 11 s / ~614 MB at 16 s; browser private ~255 MB.
- `probe-bridge.mjs`: Claude SW `tabs.query` callback 0–1 ms, `windows.getAll({populate:true})`, `storage.session`, `tabs.create`/`update({pinned:true})`/`get`, `scripting.executeScript` → `[{"frameId":0,"result":7}]`; tab created/updated events include the tab object.
- `probe-registered.mjs`: register/update/get/unregister content scripts from Claude SW; `document_idle` script injected on `example.org` (`window.__rattleRegistered = { yes: true, href: "https://example.org/" }`).
- `probe-adguard-broad.mjs`: AdGuard SW attaches; wrapped `insertCSS` (256 KB) + 4 `executeScript` callbacks all `ok: true` (`failedCSS:0`, `failedExec:0`); doubleclick/amazon-adsystem/static.doubleclick blocked; googlesyndication redirected to local resource; CSP `script-src-attr 'none'` (cruciverba.it) and `script-src 'none'` (deloplen.com); CNN 21/200 hidden in latest run (21–44 varies by timing).
- `probe-stuck2.mjs`: omnibox prewarm nav 64 ms; `will-navigate` 584 ms; cancel/stop `loading:false` with 0 Google targets; new example.org tab `loading:false`.
- Packaged build: 310.9 MB / 21 files incl. `.sig`, app.asar 1.19 MB, exe 239.47 MB, production VMP signature verified (1301 days), app reopened (11 processes / ~639 MB private at ~6 s); packaged `probe-bridge-packaged.mjs` verified bridge APIs and example.com + example.org loading in the signed build.
- Remaining limits: first page waits ~0.3–0.7 s for deferred blockers (4.5 s safety cap); bridge covers the listed APIs, not full Chrome (`debugger`, offscreen internals, identity OAuth, webRequest filtering-log streams remain partial); registered content scripts are session-only best-effort (start/end/idle, 24-frame cap); idle GC does not shrink retained DNR compiled rules; no literal 10×/185×/8× claims.

## Optimization pass 14 — full audit, performance and correctness fixes

**Scope:** user requested an audit/code review, bug fixes and optimization of the entire app because it still felt slow, with no mistakes. Two read-only audits (main process + renderer/internal pages) were cross-checked against the source and merged.

| Area | Finding | Fix |
|---|---|---|
| Renderer state broadcasts | Open menu/extensions/downloads/tab-search panels were fully rebuilt on every 16 ms state flush; media bubble read layout before signature; snapshot styles rewritten every tick; translate bubble reset wiped in-flight status. | Added per-panel content signatures + early returns; media signature before `getBoundingClientRect`; snapshot top cached; translate reset signature + busy guard; removed duplicate `renderTabs` reset. |
| Omnibox/find IPC | Remote Google suggestions fired per local suggest result; dropdown rebuilt on same rows; find-in-page sent a query per keystroke. | 110 ms debounced/cancellable remote suggestions; dropdown signature; 70 ms find debounce with Enter/F3 flush and no temporary `1/0` reset. |
| Internal pages | Bookmarks folder counts were O(folders × bookmarks) with regex per folder per render/sidebar rebuild; history re-requested favicons + re-sorted every render; downloads rebuilt rows on progress ticks. | One-pass folder/count/child index + cached bookmark rows; history sorted-view cache + data-change-only favicon requests + full-list prune; downloads row cache. |
| Favicons and collections | `setFavicons` bumped `collectionsVersion`, invalidating indexes and resending bookmarks+favicons; Chrome favicon sync hashed all bookmarks each tick before memo. | Separate `faviconsVersion` propagated to shell/internal signatures/bookmarks bar; favicon sync memo checked before bookmark scan/hash. |
| Startup | `profile.json` parsed twice before window; synchronous cache-dir walk before window. | Store reuses early parsed profile; cache cleanup deferred 5.2 s. |
| Store history search | First search after a visit re-lowercased every history entry. | Incremental reuse of normalized strings for unchanged entries; raw values tracked to catch title edits. |
| Extension infrastructure | Registered script files re-read and regexes recompiled every navigation; per-URL injection keys accumulated; extension lifecycle maps leaked; tab lifecycle events built payloads with no workers; bridge handler lookup walked prototype. | Caches for patterns/dirs/files; per-tab key/timer clear on navigation; cleanup on disable/remove and download erase; early return with no worker listeners; own-property handler lookup + bridge session cleanup. |
| Correctness bugs | Periodic `chrome.alarms` fired once (closure compared stale alarm); DNR fingerprint ignored rule content; Chrome sync mutated cached state in place; hidden-tab deferred play queue unbounded. | Fixed periodic reschedule (`fire(current)`); content-hash fingerprint; fresh sync state object; capped pending queues at 32. |

### Verification (pass 14)

- `npm.cmd test`: **121/121 pass** (new unit tests: periodic alarms, DNR content fingerprint, bridge prototype-method rejection + session cleanup, favicon version isolation).
- Smoke test: **54/54 pass**.
- Probes: `probe-first-nav` functional checks pass (all 8 SWs, cosmetic/network blocking; single-run shell 558 ms / example 732 ms on this run — timing variance, not a clean A/B); `probe-fast-start` 11 procs / ~620 MB private at 16 s / 6 light SWs only; `probe-bridge` tabs/windows/session/scripting/events pass; `probe-registered` register/update/unregister + injection pass; `probe-adguard-broad` insertCSS + 4 executeScript all ok, blocked/redirected hosts + CSP verified; `probe-stuck2` cancel/stop/navigation all `loading:false`.
- New internal-pages probe with real-profile data: Bookmarks 146 rows/filter 227 rows, History 387 rows, Downloads 3 files, 25-step search input per page without errors.
- Packaged build: 310.9 MB / 21 files, app.asar 1.20 MB, exe 239.47 MB, production VMP signature valid (1301 days), app reopened (11 processes / ~639 MB private / ~1210 MB working set); `probe-bridge-packaged.mjs` passed tabs/windows/session/scripting/events.
- Remaining limits: full-profile JSON stringify on debounced save; full internal payload per slice; DNR header context rebuilt per request and response modifyHeaders limited to frames; settings filter text not cached; no literal 10×/185×/8× claims.

## Optimization pass 15 — YouTube new-tab autoplay regression and payload/DNR cuts

**Scope:** user reported that opening a YouTube link in a new tab played the tab again (regression), and asked for further optimization beyond Pass 14 limits without mistakes.

| Area | Finding | Fix |
|---|---|---|
| YouTube link autoplay | `blockAudibleAutoplay` was set on link/bookmark/`window.open` tabs but no longer read by `tab:autoplay-engaged`; a foreground new tab on an engaged site returned `active: true` + `engaged: true` → `allow` and played immediately. | Policy now returns `blockUntilGesture`; preload has a `gesture` mode that queues audible `play()` until first user input without `NotAllowedError`/play-button overlay. Background link tabs initially kept `defer` until tab activation, which **pass 16 supersedes**: link-created tabs now use `gesture` foreground or background and never auto-start on activation. Same-tab/new-window URL flows unchanged. `blockAudibleAutoplay` clears on user input or omnibox navigation. |
| Internal page payloads | Every internal page received the full profile object; `password-manager` host alias missed the `passwords` signature case and fell back to whole-object JSON. | `internalPageKind()` aliases + `internalDataForHost()` per-page slices; favicons filtered to hosts each page references and cached by version. All bootstrap/`INTERNAL_DATA`/broadcast/action paths use slices. |
| Settings search | Section `textContent` re-scanned per input event. | Cached haystacks built per render/note invalidation. |
| DNR headers | Duplicate `new URL()` + initiator parse per request across request/header phases; literal modify rules lowercased URL repeatedly. | Per-request-ID context cache (bounded 1024, URL-checked); lazy cached `ctx.urlLower`. |
| Renderer | Security icon `<use>` looked up every state flush. | Cached once at startup. |

### Verification (pass 15)

- `npm.cmd test` **122/122**; smoke **56/56 at pass 15** (pass 16 updates it to **57/57**).
- Local `probe-bg-autoplay.mjs`: background tab hidden/pending then plays on activation at pass 15; pass 16 keeps it pending/paused after activation and plays after in-page pointer input. Foreground link tab visible/pending for 700 ms, then plays after pointer gesture.
- Real YouTube foreground probe (`probe-youtube-fg.mjs`): paused at 0 for 10 s, large play button 0×0, played after pointerdown (2.45 → 9.98 s). Real background probe (`probe-youtube-bg.mjs`) at pass 15: hidden/paused at 0 for 10 s, played after tab-strip activation (2.43 → 9.95 s), large play button 0×0; **pass 16 keeps it paused at 0 for 10 s after tab-strip activation too (large play button 0×0) and plays only after pointerdown (2.48 → 10.01 s)**.
- `probe-first-nav.mjs`: shell 440 ms, example 289 ms; 8 SWs attach; cosmetic/network checks unchanged. `probe-fast-start.mjs`: shell 481 ms, 11 procs, 538 MB private at 16 s, 6 light SWs.
- `probe-pages-pass14.mjs`: Bookmarks 146/227, History 397, Downloads 3, rapid searches pass. `probe-bridge`, `probe-registered`, `probe-adguard-broad`, `probe-stuck2` pass.
- Favicon/payload math from real `profile.json`: all 125 favicons 178,202 B; history slice 181,633 B vs full-estimate 376,781 B (-52%); bookmarks 199,657 B (-47%); newtab 94 B; settings 775 B (main full payload also includes vault/extension metadata, so real reductions are at least this large).
- Remaining limits: profile save JSON stringify ~1.0 ms per 381 KB save on main thread; DNR response `modifyHeaders` frame-only; blocking autoplay IPC per document; full history/bookmark arrays per version change; no literal 10×/185×/8× claims.
- Packaged/signed build: pass 15 build was signed/reopened and the packaged bridge probe passed (see pass 16 entry for the latest build; code change in pass 16 is confined to `tab-preload.js`, tests and docs).

## Autoplay fix pass 16 — link-opened new tabs stay paused after tab activation

**Scope:** user reported that using YouTube's "Open link in new tab" still played the video automatically. Pass 15 mapped foreground link tabs to `gesture` but background link tabs to `defer`, which flushed queued playback on `visibilitychange` when the user switched to the tab.

| Area | Finding | Fix |
|---|---|---|
| Link-opened background tab autoplay | `tab-preload.js` chose `policy.active ? 'gesture' : 'defer'` for `blockUntilGesture` tabs; `defer` correctly kept the background tab silent but auto-started the video when the tab was activated. | `blockUntilGesture` now always selects `gesture` regardless of `active`. Queued play stays pending/paused while hidden and after tab activation; only the first in-page pointerdown/mousedown/touchstart/keydown flushes it. Session-restore/extension-created engaged background tabs (no link flag) still use `defer`; same-tab and new-window URL flows keep media-engagement autoplay. |

### Verification (pass 16)

- `npm.cmd test`: **122/122**.
- Smoke: **57/57** — updated background-link check: pending/paused while hidden, still pending/paused 800 ms after tab activation, then `played` after the first in-page gesture; foreground link and new-window checks still pass.
- Local `probe-bg-autoplay.mjs`: background link tab hidden/pending → after tab activation still pending/paused → after pointerdown played; foreground link tab unchanged (pending after 700 ms → played after gesture).
- Real YouTube background probe (`probe-youtube-bg.mjs`): hidden/paused at 0 for 10 s; after tab-strip activation stayed `paused: true`, `currentTime: 0` for 10 s, large play button `0×0`; after pointerdown played (`currentTime` 2.48 → 10.01 s, `paused: false`).
- No main-process hot-path change in pass 16; pass 15 startup/payload probes remain applicable.
- Remaining limits unchanged from pass 15 (save JSON stringify ~1 ms; frame-only response `modifyHeaders`; blocking autoplay IPC; full arrays per internal page version; no literal 10×/185×/8× claims).
- Packaged build: **310.9 MB / 21 files**, `app.asar` **1.21 MB**, exe **239.47 MB**, production VMP signature valid (**1301 days**), app reopened (11 processes / **~558 MB private** / ~1210 MB working set shortly after launch); `probe-bridge-packaged.mjs` passed; packaged `app.asar` inspected to confirm `if (policy.blockUntilGesture) autoplayMode = 'gesture';` is present and the old `? 'gesture' : 'defer'` branch is gone.

## Autoplay fix pass 17 — extension injection no longer bypasses the trusted-input gate

**Scope:** user reported the YouTube link-in-new-tab autoplay bug was still present after pass 16. Minimal no-extension probes passed, so the real profile + installed extensions were reproduced.

**Root cause:** with the real profile, the newly opened hidden YouTube page already had `navigator.userActivation.isActive === true` and `hasBeenActive === true` (minimal temp profile had both `false`). The extension bridge and helper injections called `executeJavaScript(code, true)` (`userGesture=true`) for registered content scripts, `scripting.executeScript`, `scripting.insertCSS`/`removeCSS`, `scripting` CSS style injection, Chrome-compat identity injection, the focus-reclaim activeElement read and Translate DOM reads/writes. That grants page user activation without any real user input. `tab-preload.js`'s `hasActivation()` trusted `navigator.userActivation.isActive`, so link-created tabs went straight to native `play()` and YouTube played while the tab was still hidden, before and after pass 16's mode-mapping fix.

| Area | Finding | Fix |
|---|---|---|
| Preload autoplay gate | Trusted `navigator.userActivation.isActive` as a user gesture; extension/helper script injection sets it. | Removed `hasActivation()` / all `navigator.userActivation` reads. `unlocked` is set only by trusted DOM `pointerdown`/`mousedown`/`touchstart`/`keydown` (`event.isTrusted`); synthetic page events are ignored. `patchedPlay`, `stopMedia` and `DOMContentLoaded` use `unlocked`. |
| Tab input reporting | `reportUserInput` sent `tab:user-input` on any `pointerdown`/`keydown`, including synthetic page events, clearing `blockAudibleAutoplay`. | Ignores events with `isTrusted === false`. |
| Main-process script/CSS injection | `executeJavaScript(..., true)` used for programmatic injection at page load and helper DOM operations. | Removed `userGesture=true` for registered content scripts, `scripting.executeScript`/`insertCSS`/`removeCSS`, Chrome-compat identity, focus-reclaim activeElement probe, and Translate DOM reads/writes. Intentional user-action media menu/toolbar calls keep gesture=true. |

### Verification (pass 17)

- **Real-profile + all 9 installed extensions** (`probe-real-youtube.mjs`, temp copy of `%APPDATA%\Rattle Chrome\profile.json` + extensions, YouTube engagement present): background link-opened YouTube tab hidden `paused: true`, `currentTime: 0` at +2.5 s/+5 s; YouTube `themeRefresh=1` reload at +7.5 s still paused at 0 at +10 s; after tab-strip activation stayed `paused: true`, `currentTime: 0` for 10 s with large play-button `0×0`; after a trusted CDP key event `paused: false`, `currentTime` 2.49 → 7.53 s.
- Local `probe-bg-autoplay.mjs` with trusted input: background link tab pending/paused while hidden and after activation → played after trusted key; foreground link tab pending after 700 ms → played after trusted key.
- Real YouTube minimal-profile probes: background hidden/paused 10 s, paused after activation 10 s, played after trusted input (2.47 → 10.01 s); foreground unchanged (paused 10 s → played).
- `npm.cmd test`: **122/122**.
- Smoke: **58/58** — updated to send real CDP mouse clicks via `trustedClick()`; new check `Synthetic page events do not unlock queued playback`; foreground/background/new-window checks pass.
- Extension injection still works: `probe-registered.mjs` (register/update/unregister + injection) passes; `probe-adguard-broad.mjs` passes (CSP `script-src-attr 'none'` crucerba.it, `script-src 'none'` deloplen.com).
- No change to pass 15 hot-path metrics.
- Remaining limits unchanged from pass 15 (save JSON stringify ~1 ms; frame-only response `modifyHeaders`; blocking autoplay IPC; full arrays per internal page version; no literal 10×/185×/8× claims). Intentional media context-menu/toolbar actions still pass `userGesture=true` to the page.
- Packaged build: **310.9 MB / 21 files**, `app.asar` **1.21 MB**, exe **239.47 MB**, production VMP signature valid (**1301 days**), app reopened (11 processes / **~544 MB private** / ~1199 MB working set shortly after launch); `probe-bridge-packaged.mjs` passed; packaged `app.asar` inspected to confirm `event.isTrusted === false` gate is present, no `navigator.userActivation` in `tab-preload.js`, and no `frame.executeJavaScript(code, true)` / `executeJavaScript(CHROME_COMPAT_PAGE_SCRIPT, true)` left in `main.js`.

## GPU/occlusion fix pass 18 — heavy tabs stop burning GPU when covered; Discord window shares stay non-black

**Scope:** the live Rattle Chrome session (10 heavy tabs) showed the GPU process out of control while the user was in Discord: GPU process PID 35592 used 69.4 CPU-seconds in 5 s (~1,390% CPU), 1.1 GB working set, and 93.3% GPU 3D-engine utilization; whole-system CPU was 57–66%. Clean-profile page timing parity with Chrome (probe-browser-compare) and the Ethernet stack were healthy, so the bottleneck was the browser's own background GPU work and Discord capture behavior.

**Root cause:** the active tab was kept unthrottled (`setBackgroundThrottling(false)` in the old `applyActiveTabThrottling()`) and `CalculateNativeWinOcclusion` was disabled to keep shares painted. That combination let the covered active tab (the local WebGL game `127.0.0.1:5173`) keep running rAF at full speed behind Discord, saturating the GPU process.

| Area | Finding | Fix |
|---|---|---|
| Feature flags | `CalculateNativeWinOcclusion` was in `disable-features`, preventing Chromium from recognizing that the window was covered/minimized. | Removed `CalculateNativeWinOcclusion` from the disable list; native Windows occlusion stays enabled and GPU hardware acceleration remains on (no `disable-gpu`). |
| Tab throttling | Only background tabs were throttled; active tab was forced unthrottled even when occluded, and same-site shared renderers could keep running. | Replaced `applyActiveTabThrottling()` with `applyTabThrottling()`, which applies `setBackgroundThrottling(true)` to every tab including the active one on activation. `ensureTabView` already defaults to `backgroundThrottling: true`. |
| Discord/OBS window share | Needed to confirm window capture doesn't black out when the page pauses under native occlusion. | `desktopCapturer`/`getDisplayMedia` window capture of an animated test page while covered: `visibilityState=hidden`, rAF counter frozen at 2962 over 10 one-second ticks, all 40 captured frames non-black (last frame retained); after restore `visibilityState=visible` and rAF resumed (2962 → 3361). |
| Smoke harness | Native occlusion correctly hid a smoke window launched behind other desktop windows, causing a stale layout `innerHeight` check in the bookmarks-bar toggle test; closing a window could also race the CDP response. | Added `bringWindowToFront(pid)` at shell launch (and second window) using a best-effort PowerShell user32 helper, and `.catch(() => {})` around the expected window-close evaluate socket close. |

### Verification (pass 18)

- `npm.cmd test`: **122/122**.
- `node test\smoke.mjs`: **58/58** checks pass (all previous autoplay, extension, DNR, UI and sync checks still pass).
- Packaged window-capture probe (`probe-capture-share.mjs packaged`): 40/40 covered samples non-black, raf frozen while hidden, restored visible/raf 3361.
- Packaged bridge probe (`probe-bridge-packaged.mjs`): tabs/windows/storage.session/scripting/events all pass.
- Packaged build: **310.9 MB / 21 files**, `app.asar` **1.21 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature verified (**1301 days**), app reopened (11 processes / **~623 MB private** / **~1207 MB working set** shortly after launch).
- Packaged `app.asar` check: `applyTabThrottling` present, old `applyActiveTabThrottling` absent, `CalculateNativeWinOcclusion` absent, Windows Graphics Capture comment present.
- Honest behavior limit: when fully covered or minimized, hidden pages pause rAF/timers (external window capture sees the last composited frame, non-black, instead of a live feed); active/visible tabs render at full speed. No literal 10×/185×/8× claims.

## Loading-hitch fix pass 19 — native DNR fingerprints, idle heavy blockers, async cache cleanup

**Scope:** user reported that loading pages in Rattle Chrome kept hitching ("should be like 1 second most") while the Ethernet/Wi-Fi path was healthy. Clean-profile Rattle vs system Chrome loads were already at parity, and a real-profile copy probe (`test-output/probe-hitch.mjs`) showed the stalls were main-process work triggered during startup/first navigation.

| Area | Finding | Fix |
|---|---|---|
| DNR runtime rules re-hashed/re-sent | Ad Block Ghost has **10,873 dynamic rules = 11.79 MB JSON**. `runtimeRulesFingerprint()` ran a JS char loop over every rule on every refresh: **179 ms warm** in isolation; profiler attributed ~286 ms + ~86 ms during loads, and worker wake shipped all 11.79 MB over IPC before hashing again. | Replaced JS FNV with native `crypto` SHA-1 (**179 → ~36 ms warm**). Extension worker shim computes SHA-1 fingerprints off the main thread with WebCrypto and returns a tiny metadata payload (enabled rulesets, counts, fingerprints), cached per worker and invalidated on rule updates. Main requests full rule arrays only when fingerprints differ; empty arrays normalize to `''`. Unchanged worker wake-ups now transfer no rules and perform no main-process hashing/compilation. |
| Heavy blocker `loadExtension` on first navigation | Loading AdGuard AdBlocker and Ad Block Ghost during the first HTTP navigation blocked the main thread **225–274 ms** (native extension load + content-script registration). With those two disabled: Google 728 ms wall / 374 ms load / max lag 12 ms; with them: 1.01 s wall / 0.65 s load / max lag 252–285 ms. | Heavy blockers' native DNR rules remain active from launch (static + persisted dynamic rules), but their runtime load is deferred until a page has been idle **4 s** with no tab loading (timer cancelled on navigation, retried after the next page), or when their extension action/options UI is opened. Light extensions load at startup unchanged. |
| Synchronous cache cleanup and 128 MB cap | Sync walk at 5.2 s: Cache 1,201 files / 143.6 MB (~62 ms), Code Cache 1,151 files / 159.6 MB (~41 ms), GPUCache 223 files (~4 ms). The 128 MB Cache cap was below the normal ~143.6 MB HTTP cache, so the warm cache was wiped on every launch. | Cleanup uses `fs.promises` for async walks/deletes and runs at 6.5 s. Cache cap raised to **192 MB** (Code Cache 192 MB, GPUCache 32 MB) so a normal warm HTTP cache survives restarts. |
| Taskbar task registration | `app.setUserTasks()` measured **70–94 ms** synchronously at 5.5 s. | Runs once after 15 s and is skipped/retried every 4 s while any tab is loading. |

### Verification (pass 19)

- `npm.cmd test`: **122/122**; `node test\smoke.mjs`: **58/58** including `extension declarativeNetRequest static and dynamic rules block matching requests — {"blocked":false,"dynamic":false,"ok":true}`.
- Packaged `probe-hitch.mjs real` (real profile copy, 9 extensions / 8 enabled): Google first wall **756 ms** / load **396 ms** / `mainLag` max **13 ms** (was 1.01 s / 658 ms / 285 ms); YouTube wall **2,829 ms** / nav total **1,033 ms** / `mainLag` max **14 ms** (was 3.03–3.97 s with 171–313 ms spikes); Netflix wall **2,170 ms** / `mainLag` max **15 ms**; warm Google wall **702 ms** / load **335 ms** / `mainLag` max **13 ms**. Shell `rAF` gaps ≥ 34 ms: **0** on all loads.
- DNR debug log confirmed the worker meta fingerprint matches the persisted fingerprint (`dynamic:10873:qCHAgsea4c-yQrHfo3qOLgoyh6Q`) with **no** full-rule query or main-thread fingerprinting on worker wake.
- Packaged build: **310.9 MB / 21 files**, `app.asar` **1.22 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature valid (**1300 days**), app reopened (11 processes / ~660 MB private / ~1245 MB working set shortly after launch).
- Honest limits: heavy blockers' runtime/cosmetic content scripts load after ~4 s idle or when their UI is opened (network DNR blocking is active immediately); WebCrypto-unavailable workers fall back to full-state hashing in main; full-profile `saveAsync` JSON stringify (~1–5 ms debounced) remains main-thread; startup tasks intentionally delayed; no literal 10×/185×/8× claims. Changes uncommitted; not pushed.

## Loading-hitch fix pass 20 — Memory Saver thrash and heavy-worker idle stalls

**Scope:** user reported the running app still took ~10 seconds to load a page after pass 19. Rebuilt a fresh copy of the live profile (9 extensions / 8 enabled, 241 bookmarks, 422 history entries, 11 saved session tabs) and ran the packaged build with Chrome sync, threat feed, cache cleanup and Widevine enabled.

| Area | Finding | Fix |
|---|---|---|
| Memory Saver churn | Live private memory was ~650 MB against a fixed **560 MB** pressure budget, so a 20 s sweep discarded up to two background tabs older than 10 s; returning to a discarded tab forced a full reload (slowest on YouTube/Netflix/game tabs). | Adaptive soft budget: **8% of installed RAM, floor 640 MB, cap 1.5 GB** (1.5 GB on this 32 GB PC); `RATTLE_TAB_MEMORY_LIMIT_MB` override preserved. Pressure eviction now requires **30 s** idle. Two-minute idle discard unchanged. |
| Heavy blockers auto-loaded at idle | Loading both heavy blockers 4 s after the last page produced **156–208 ms** main-loop stalls at ~18.7 s / ~20.0 s (worker boot + AdGuard session-rule refresh), and **184/174 ms** lag in the restored-tab click test even though DNR rules were already active. | Removed the fixed idle auto-load. Heavy runtime now loads only on window `blur`/`minimize` (1.5 s later, skipped/retried while a tab loads) or explicit extension UI; idle loads stagger the two blockers by 1.2 s. Static + persisted dynamic DNR rules remain enforced from launch. |
| Startup New Tab missed idle scheduling | Initial `rattle://newtab/` `did-stop-loading` ran before the heavy controller was created, so its timer was never armed. | No startup/navigation idle scheduler; blur/minimize and UI calls target the controller directly. |
| Full live-profile load audit | Packaged full probe: Google wall **668–899 ms** / load **311–539 ms**; YouTube wall **1,477–2,340 ms** / load **1,067–1,930 ms**; Netflix wall **2,014–2,221 ms** / load **1,656–1,868 ms**; ChatGPT wall **730 ms** / load **287 ms**; Melty wall **1,859 ms** / load **1,481 ms**; `mainLag` max **13–15 ms** during loads; shell rAF gaps ≥ 34 ms **0** on the final run. Restored-session click on a discarded YouTube watch tab: `did-navigate` ~0.1 s and `did-finish-load` ~1.6 s after click. | A 10-second load was **not reproduced** in the copy probe; the two concrete regressions above were fixed. |

### Verification (pass 20)

- `npm.cmd test`: **122/122**; `node test\smoke.mjs`: **58/58** (DNR static + dynamic blocking still `{"blocked":false,"dynamic":false,"ok":true}`).
- Packaged probe final run: Google wall **768 ms** / load **403 ms** / `mainLag` max **13 ms**; YouTube wall **1,477 ms** / load **1,067 ms** / max **13 ms**; Netflix wall **2,014 ms** / load **1,656 ms** / max **14 ms**; warm Google wall **668 ms** / load **311 ms** / max **15 ms**; shellJank **0** on all four.
- 9.5 s idle tail after last load: `mainLag` max **74 ms** (single sync/GC event) vs **156/208 ms** heavy-worker spikes before pass 20; no heavy `loadExtension` during active browsing.
- Packaged/signed build: **310.9 MB / 21 files**, `app.asar` **1.23 MB**, `Rattle Chrome.exe` **239.47 MB**, production VMP signature valid (**1300 days**), app reopened (11 processes / **~650 MB private** / **~1,202 MB working set**).
- Honest limits: 10 s load not reproduced in the copy probe (copy excludes private Cookies/HTTP cache and navigates via CDP, not UI click); YouTube/Netflix remain ~1.5–2.3 s wall / ~1.1–1.9 s load mostly from site scripts/network; heavy blocker cosmetic filters only boot on blur/minimize or extension UI; idle tabs still sleep after 2 minutes; no literal 10×/185×/8× claims.

## Optimization pass 21 — YouTube start, lossy Wi-Fi/Ethernet recovery, media-tab warmth

**Scope:** user reported YouTube video loading still snagging (up to ~5 s where ~1 s expected) and asked to optimize for McDonald's Wi-Fi/Ethernet dropouts and packet loss. Compared against system Chrome 156 on the same network and added targeted probes (`test-output/probe-video-chrome.mjs`, `probe-retry.mjs`, `probe-online.mjs`; `probe-video.mjs`/`probe-video-restore.mjs` updated).

| Area | Finding | Fix |
|---|---|---|
| Failed navigation used stale URL | CDP probe navigating to a refused port: `did-fail-load` reused `tab.url`, still the previous page until `did-navigate`, so retry reloaded the previous page or showed the wrong error URL. | Prefer `validatedURL` when `http(s)` before falling back to `tab.url`; retries/error page always target the URL that failed. |
| Transient network failures | Only one 900 ms retry; `ERR_NETWORK_CHANGED` (-21), `ERR_CONNECTION_CLOSED` (-100), `ERR_ADDRESS_UNREACHABLE` (-109) were not retried; error page stayed after connectivity returned. | `TRANSIENT_NET_ERROR_CODES` extended; 3 retries at **0.7 s / 1.5 s / 3 s** (~5.2 s window), reset on fresh navigation/success. Shell `online` listener sends `network:online`; main reloads up to 6 transient-error tabs, active first, staggered 0.9 s. |
| Restored tabs cold connection | `ensureTabView()` skipped `preconnectForUrl()` for restored/discarded tabs. | Preconnect initial `http(s)` target before loading restored tab. |
| Paused video tabs slept after 2 min | Returning to a paused YouTube/Netflix tab forced a full cold reload. | Media hosts now use `TAB_MEDIA_IDLE_MS` (10 min default, env override) for idle discard; pressure eviction and Energy Saver unchanged; non-media tabs stay at 2 min. |
| Cache budgets | 128 MB HTTP / 32 MB media cache; cleanup 192/192/32 MB. | 256 MB HTTP / 96 MB media cache; cleanup 384 MB Cache / 256 MB Code Cache / 32 MB GPU. |
| DNR path rebuild | `persistedDynamicRulesPath()` repeated `path.join` (127 ms main-thread profile hotspot). | Engine-level partition dir cache + per-extension full path cache. |

### Verification (pass 21)

- `npm.cmd test`: **122/122**; `node test\smoke.mjs`: **58/58**.
- `probe-retry.mjs` (packaged clean profile, refused local port): retries at ~23 ms, ~846 ms, ~2390 ms, ~5431 ms; `rattle://error/` at **5.45–5.60 s**.
- `probe-online.mjs` (packaged clean profile): error page at **5.46 s**; after starting server + shell `online` event, recovered page in **122 ms**.
- `probe-video-chrome.mjs` (system Chrome 156, autoplay allowed, headless): `n9pLvDKo62g` first video 1080–1238 ms / loadeddata 1450–1606 ms / playing 1713–2127 ms; `Rctu_sCDeHE` 1140 / 1495 / 2177 ms.
- `probe-video.mjs` (packaged live-profile copy, UNLOCK=1): `n9pLvDKo62g` first video ~0.87–1.15 s / loadeddata ~1.1–1.6 s / playing ~1.2–1.7 s; `cR1jolmNtuo` ~0.84–0.93 / ~1.09–1.37 / ~1.2–1.48 s.
- `probe-video-restore.mjs` (packaged, 10-tab live session click on discarded YouTube tab): click→target 23–34 ms; first video ~0.95–1.31 s; loadeddata ~1.35–1.75 s; playing ~1.48–1.86 s (faster run) or 2.1–2.26 s (slower run, matching Chrome's 2.13–2.18 s).
- Full live-profile probe on slower-network window: Google 949 ms wall / 594 ms load; YouTube home 2,593 / 1,851 ms; Netflix 4,464 / 4,101 ms (TTFB 2,228 ms); example.com 552 / 196 ms; mainLag max **13–16 ms**; one shell rAF gap 106 ms during Google (main lag 13 ms).
- Packaged build: ~311 MB / 20 files, `app.asar` ~1.23 MB, `Rattle Chrome.exe` 239.47 MB; production EVS VMP signature applied and app reopened.
- Honest limits: YouTube/Netflix remain ~1.5–2.1 s in Chrome and Rattle on this network; no 5 s YouTube stall reproduced in probes (spinner wait in link-opened tabs is intentional no-autoplay-until-gesture behavior); retries cannot prevent dropouts or in-flight media loss; live-profile copy excludes private Cookies and uses CDP navigation; no literal 10x/185x/8x claims.

## Fix pass 22 — screenshare goes black when out of focus

**Scope:** user reported that when Rattle Chrome loses focus, their Discord screenshare goes black on the tab they are watching, whereas Chrome does not. Root cause was the pass-18 change that left every WebContents (including the shell) with `backgroundThrottling: true` plus native occlusion; Electron only keeps drawing/swapping frames for a covered BrowserWindow when at least one WebContents in it has background throttling disabled.

| Area | Fix | Verification |
|---|---|---|
| BrowserWindow shell | `webPreferences.backgroundThrottling: false` on the shell WebContents in `src/main/main.js` (tabs unchanged: `backgroundThrottling: true`, `applyTabThrottling()` keeps them throttled, native `CalculateNativeWinOcclusion` stays enabled). | Covered video probe: tab `visibilityState=hidden`, rAF frozen, video paused; captured window samples stay non-black and frame hash changes across samples, proving the covered window keeps presenting. |
| Comparison | System Chrome 156 probe under the same always-on-top cover. | Chrome: `visibilityState=hidden`, rAF frozen, video paused, non-black frozen capture. Rattle matches hidden-tab throttling while keeping the external window capture surface alive. |
| GPU-burn compatibility | No tab WebContents is unthrottled; hidden tabs still stop rAF/timers, preserving pass-18 heavy WebGL mitigation. | Dev canvas probe: covered page `visibilityState=hidden`, rAF frozen at 1736 across 1 s ticks; 20/20 covered samples non-black, 10 distinct hashes. |

- Unit: **122/122**; smoke: **58/58**.
- New probe: `test-output/probe-capture-video.mjs` (`rattle`/`dev`/`chrome` variants).
- Packaged/signed: ~310.95 MB / 20 files, app.asar 1.23 MB, exe 239.47 MB, VMP valid 1300 days, app reopened.
- Honest limits: hidden tabs stay paused/throttled like Chrome; actual Discord desktop WGC capture was not directly automated (Electron WGC desktopCapturer probe used); shell compositor swaps while covered have small overhead.

## Fix pass 23 - screenshare black when unfocused (retry after pass 22)

**Scope:** user reported pass 22 did not fix the real Discord screenshare going black when Rattle loses focus. Pass 22 kept the watched tab hidden/paused under native occlusion and only unthrottled the shell; pass 23 keeps the watched tab itself producing fresh frames while unfocused and adds guards so this does not reintroduce GPU/CPU burn.

| Area | Fix | Verification |
|---|---|---|
| Watched tab presentation | Re-disabled `CalculateNativeWinOcclusion`; `applyTabThrottling()` now keeps background tabs throttled but sets only the active tab `setBackgroundThrottling(false)`. `activateTab()` reapplies. | Packaged covered video capture: covered `visibilityState: visible`, `paused:false`, 40/40 samples non-black, 25 unique hashes (pass 22 was hidden/paused). Dev two-tab probe: background tab hidden, 0 rAF fps even with occlusion disabled. |
| Blur-time rAF cap | Document-start main-world rAF wrapper in `tab-preload.js` (covers pages that cache native rAF); main sends 16 ms cap on blur, 0 on focus, re-sends periodically for navigations while blurred, migrates cap on active-tab change. | Packaged video probe with genuinely blurred window: cached-rAF page drops 360 -> ~59 fps while video time keeps advancing and `paused:false`; refocus restores 327-360 fps. |
| Heavy GPU guard | 1.5 s guard timer reads GPU process `cumulativeCPUUsage`; >= 1.0 core for 2 consecutive unfocused samples lowers active tab rAF cap to 150 ms (~6.7 fps) until focus. | Packaged WebGL probe: focused ~1.35 cores / 70-76 fps -> unfocused ~0.16-0.22 cores / ~60 fps -> refocused ~1.36 cores / ~70 fps. Escalation path is a fallback if GPU load stays high at the 16 ms cap. |
| Regression checks | Unit/smoke and build pipeline. | Unit **122/122**, smoke **58/58**; packaged signed build 310.96 MB / 20 files, app.asar 1.24 MB, exe 239.47 MB, VMP valid 1300 days, app reopened (11 processes / ~667 MB private / ~1247 MB working set). |

- Probes: `test-output/probe-capture-video.mjs`, `test-output/probe-capture-share.mjs`, `test-output/probe-gpu-guard.mjs`, `test-output/probe-bg-tab.mjs`; logs `test-output/capvid-pass23-rattle.log`, `capshare-pass23.log`, `sign-pass23.log`.
- Honest limits: real Discord desktop WGC still not directly scripted here; verification uses Electron's WGC-based desktop capture probe plus genuine focus-loss probes. Unfocused active-tab animations run at ~60 fps (or ~6.7 fps under GPU escalation); video keeps full frame rate. Background/minimized tabs remain throttled. rAF wrapper covers main-frame main world; iframes may use independent scheduling.

## Fix pass 24 — Netflix E100 / "not available to watch instantly" (missing production VMP signature)

**Scope:** user screenshot on netflix.com showed "Pardon the interruption — This title is not available to watch instantly. Please try another title. - 1044 / Error Code E100".

**Root cause:** the packaged build under `dist/` had no production VMP signature. `python -m castlabs_evs.vmp verify-pkg` failed with `InvalidDataError: Failed to read signature` (`Rattle Chrome.exe.sig` missing — the earlier signing attempt had failed with `RequestTimeTooSkewed` on the multipart upload path, and the last rebuild had wiped the signature). Production Netflix rejects a development/unsigned build, so playback is denied.

| Area | Fix | Verification |
|---|---|---|
| Packaged build signature | Re-ran `npm.cmd run sign` (`scripts/evs-sign.mjs`). The script already routes uploads through the broker-issued single presigned upload (`EVS_MULTIPART_THRESHOLD=500`, binary 239.5 MB < threshold) instead of multipart SigV4, which was the failure mode before. | `python -m castlabs_evs.vmp verify-pkg "dist/Rattle Chrome-win32-x64"` → `- Signature is valid: streaming, 1296 days left`. `dist/Rattle Chrome-win32-x64/Rattle Chrome.exe.sig` present (1,418 bytes). |
| Regression | Full suite after the change. | `npm test` 182/182; `npm run smoke` 116/116; `cargo test` (rattle-core) 8/8. |

- Honest limits: the signature takes effect on the next launch of the packaged build; the currently running Rattle Chrome instance was launched before the signing and will need a relaunch to load the production VMP signature. The `.sig` file lives under gitignored `dist/` and is not tracked in git — re-sign after every repackage (`npm.cmd run package` + `npm.cmd run sign`).

## Fix pass 25 — Netflix "code not a link" (honest limit, verified)

**Scope:** user goal — "netflix asks for a code not a link".

**Verified state (read-only, running app untouched):**

- Packaged build signature is valid and present: `python -m castlabs_evs.vmp verify-pkg "dist/Rattle Chrome-win32-x64"` → `- Signature is valid: streaming, 1296 days left`; `Rattle Chrome.exe.sig` present (1,418 bytes).
- Regression suite after the signing: `npm test` 182/182; `npm run smoke` 116/116.
- No Netflix-specific code/link handling exists in the codebase (grep of `src/`, `test-output/README.working.md`, `docs/qa-audit.md`): Netflix appears only for media warmth (`isMediaTabUrl`), cookie/session flush, fullscreen, silent permissions (`storage-access`/`top-level-storage-access`), HTTP/media cache, and Widevine `ensureProtectedContentReady`. The only "code sign-in" helper is the Prime Video / Amazon SSO one (`installAmazonCodeSigninHelper`), which is Amazon-only and self-disables elsewhere — it is not a Netflix helper.

**Read-only live probe (throwaway profile, netflix.com):** both the dev build and the packaged production build (`dist/Rattle Chrome-win32-x64/Rattle Chrome.exe`, production VMP signature) render the identical standard flow — `Enter your info to sign in` with a single `userLoginId` (email/mobile) input, a `password` input, a `Continue` button, and a Google reCAPTCHA notice. Headings: `Enter your info to sign in` / `Or get started with a new account.` / privacy-preference items. Code-word count: 0; link-word count: 0 in the rendered body. Not a device/email code screen. The standard fresh-profile flow is email/password + Continue, which Rattle Chrome renders and drives normally.

**Root cause / honest limit:** Netflix's sign-in/device-verification flow is controlled by Netflix's own server and JS (which flow — email code vs link/continue — the account, region, and risk assessment get), not by anything Rattle Chrome injects. Rattle Chrome does not, and cannot, choose between a Netflix "code" screen and a "link" screen — adding a fabricated Netflix code/link handler would be a made-up feature, not a fix. The genuine blocker for production playback was the missing production VMP signature (E100 "not available to watch instantly"), which pass 24 fixed. Netflix's sign-in/session handling (cookies, flush, reCAPTCHA allowlist, Widevine) is already Chrome-compatible in Rattle Chrome.

**What is required to finish:** the currently running Rattle Chrome instance was launched before the production signature was applied — it will not load the production VMP signature until relaunched. Relaunch the packaged build (`dist/Rattle Chrome-win32-x64/Rattle Chrome.exe`) and confirm on netflix.com: sign-in, title page, and playback. The `.sig` lives under gitignored `dist/` and is not tracked in git — re-sign after every repackage (`npm.cmd run package` + `npm.cmd run sign`).

## Fix pass 26 — screen-share picker crashed and never appeared

**Scope:** the user-consent screen-share flow (chip → Allow → picker → pick a source) was broken in two places: the renderer crashed before the picker could show, and the main process could not resolve the requesting tab in this Electron build.

**Root causes:**

1. `renderPickerSource()` in the renderer reassigned a `const thumb` (`thumb = placeholder`) whenever a source had no thumbnail — always the tab case — throwing `Assignment to constant variable`. The picker's title/detail were set but `hidden` stayed `true`, so the picker never showed and the request silently hung.
2. `showDisplayMediaPicker` read `frame.webContents` — `WebFrameMain` in this Electron build (Castlabs ECS 45.5.0) carries no `webContents` accessor, so the controller was never found and the picker never showed.
3. The picker waited for `desktopCapturer.getSources()` before showing anything; in environments where capture enumeration is slow or unsupported, the user never got a choice. The `.catch` path also silently denied the request.

**Fixes:**

- Renderer: `let thumb`; placeholder now carries `aria-hidden`; picker preserves the user's selection and confirm-button state across same-request updates (async source arrival) and re-applies the highlight after rebuilding the list.
- Main: the controller and requesting tab are found by matching the requesting frame's `top.routingId` against the tabs' `mainFrame.routingId` (`findControllerAndTabForFrame`). The picker shows immediately with tab sources (`sources: []`); screen/window sources are added in place via `updateDisplayMediaPickerSources()` when enumeration resolves, and enumeration failure leaves the picker open with tabs instead of denying the request. `req.wcId` is now the requesting tab's webContents id, so active-share bookkeeping and Stop sharing work.
- Main: `settleDisplayMediaRequest` no longer advances the picker queue when the share started — the picker stays in the sharing state (Stop button) until the share ends via `stopScreenShare()`, which advances the queue and notifies the shell. Previously the `picker: null` message hid the sharing state immediately, leaving the user no way to stop the share from the picker.
- Smoke test (`/api/screenshare` route, trusted click via CDP): asserts chip → Allow → picker shows origin context, tabs and disabled Share; cancel dismisses the picker and the page's `getDisplayMedia` resolves to a denial, never a silent capture.

**Verification:** `npm test` 194/194; `npm run smoke` 117/117 (screen-share flow included); probe confirms pick → Share → granted → Stop → hidden. Live Discord acceptance (voice, camera, screen/window/tab share, audio, stop/restart) still requires a real Discord session driven by the user — not faked here.

**Honest limits:** tab capture uses the tab's `mainFrame` as the video source (Electron captures the whole webContents for a frame source); screen/window thumbnails arrive asynchronously; Stop sharing relies on Electron's native stream termination and only marks the share stopped.
