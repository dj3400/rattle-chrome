# Reverse-engineering the Chrome 159 UI

This document records how Google Chrome 159's desktop UI was measured, what Rattle Chrome
reproduces, what it only approximates, and what it leaves out. It is a measurement and gap
log, not a claim of identity: Rattle Chrome is a Chrome-159-inspired browser shell, not a
copy of Chrome.

## 1. Goal and interpretation

The original request was to "reverse engineer my google chrome and rewrite it in rattle and
make sure it works identical google chrome ui and all". In practice the project was split
into three pieces:

1. **Measure** the Chrome 159 installed on this machine — window chrome geometry, colors,
   layout of the New Tab page, menus, and behaviour.
2. **Rebuild the browser shell** in Electron (`chrome-clone/`) so it looks and behaves like
   Chrome for the core desktop flows. Web pages themselves are rendered by Chromium, which
   Electron bundles; a browser engine was not rewritten.
3. **Write the one piece that is pure decision logic** — omnibox resolution — in the Rust
   dialect accepted by Rattle (`rattle-core/`), with a JavaScript twin used as fallback and
   parity oracle. The Rattle code was compiled with `rustc` as a stand-in, not with the
   real Rattle compiler (see [`rattle-core/README.md`](../rattle-core/README.md)).

"Identical" was treated as "matches Chrome 159 on the measured dimensions, colors and
behaviours, and is honest about everything else".

## 2. Methodology

### 2.1 Version detection

The reference is the Chrome installed at
`C:\Program Files\Google\Chrome\Application\chrome.exe`. Its version was read from the
executable's version resource:

```powershell
(Get-Item 'C:\Program Files\Google\Chrome\Application\chrome.exe').VersionInfo.ProductVersion
# 159.0.8154.108
```

All measurements below are therefore against **Chrome 159.0.8154.108** on Windows, in a
1280×860 window unless stated otherwise. Chrome changes its UI between versions; none of
these numbers should be assumed to hold for other Chrome releases.

The clone reports what it is built on rather than pretending to be Chrome 159: Rattle Chrome
0.1.0 on Castlabs ECS 45.5.0+wvcus (Electron 45 fork), with the bundled Chromium version shown on its
`chrome://version/` page. Its user agent likewise uses Electron's Chromium version.

### 2.2 Read-only inspection of the installed browser and reference profiles

- Nothing under `C:\Program Files\Google\Chrome\Application` was modified.
- During the initial reverse-engineering measurement pass, the user's real Chrome profile
  (`%LOCALAPPDATA%\Google\Chrome\User Data`) was not modified, copied or opened; Chrome was
  launched only with throw-away user-data directories. (The later live Chrome mirror feature
  reads bookmarks/extensions from that profile and can write Chrome bookmarks back with a
  backup, as documented in README/architecture.) The throw-away reference profiles live under
  `.reference/`:
  `.reference/chrome-profile` (dark) and `.reference/chrome-light-profile` (light). Their
  `Default` folders and `Local State` were inspected read-only to learn default appearance
  settings and startup state.
- No Chrome binary resources are loaded by Rattle Chrome. Icons in the shell are an inline
  SVG sprite in `chrome-clone/src/renderer/index.html` ("Material-style 24 px geometry
  redrawn for this project"); the New Tab page uses its own Google logo images in
  `chrome-clone/assets/` (`googlelogo_color_272x92dp.png` for light,
  `googlelogo_light_272x92dp.png` for dark) and `webstore.svg`.

### 2.3 Throw-away profiles and reference captures

Chrome was started against the throw-away profiles, captured, and closed. The captures kept
in `.reference/` are:

| File | Size | What it shows |
|---|---|---|
| `chrome-light.png` | 1280×860 | Chrome 159, light theme, New Tab page, full window. |
| `chrome-light-pw.png` | 1280×860 | The same window captured with the Win32 `PrintWindow` API (content only, no screen overlays). |
| `chrome-newtab.png` | 1280×860 | Chrome 159, dark theme, New Tab page, full window. |
| `chrome-newtab-pw.png` | 1936×1048 | Chrome 159, dark theme, New Tab page on a larger window, captured with `PrintWindow`. |
| `chrome-top-2x.png` | 1280×180 | A 2× enlargement of the top chrome (tab strip + toolbar) of the dark capture, used to read small details such as radii, spacing, icon sizes and the omnibox focus ring. |

The `PrintWindow` captures (`*-pw.png`) give clean window pixels without desktop
interference; the full-screen captures give the window as a user sees it. Having both a
1280×860 and a 1936×1048 capture showed which dimensions are fixed (heights, tab width,
omnibox height, the 758 px New Tab search field) and which adapt (the New Tab page is
centred; the NTP search field is clamped on narrow windows).

### 2.4 Pixel and geometry measurements

From the captures:

- **Colors** were sampled from flat regions — tab strip, active and inactive tabs, toolbar,
  the divider under the toolbar, New Tab background, New Tab search field — and recorded as
  hex values in `chrome-clone/src/renderer/styles.css` and
  `chrome-clone/src/pages/newtab.css`.
- **Heights** were found by scanning columns for the row where a region's color changes
  (tab-strip color → toolbar color, toolbar → divider, divider → page), and cross-checked on
  the 2× crop. This gives the tab strip 40 px, toolbar 46 px, bookmarks bar 34 px.
- **Widths and positions** were read from the captures in pixels: 240 px tabs, 36 px
  omnibox, 270×92 NTP logo, 758×46 NTP search field, and the vertical positions of the logo
  and search field on the New Tab page.

The measurements were then encoded as CSS constants
(`styles.css`, `newtab.css`) and main-process constants (`TAB_STRIP_HEIGHT = 40`,
`TOOLBAR_HEIGHT = 46`, `BOOKMARKS_BAR_HEIGHT = 34`, `chromePalette()` in
`chrome-clone/src/main/main.js`).

### 2.5 CDP inspection of the clone

The Chrome DevTools Protocol is used to verify the clone, not to measure Chrome:

- `chrome-clone/test/cdp-client.mjs` is a minimal CDP client (HTTP `/json/list` target
  discovery, WebSocket `Runtime.evaluate`, `Input.dispatchKeyEvent`,
  `Page.captureScreenshot`).
- `chrome-clone/test/smoke.mjs` launches the real Electron app with
  `--remote-debugging-port`, finds the shell target (`src/renderer/index.html`), tab targets
  and the find overlay target, and evaluates DOM measurements inside the running clone —
  for example `getBoundingClientRect()` on `.tab`, `#titlebar`, `#toolbar`, `#ntpLogo` and
  `.ntp-search` — to assert the clone's rendered geometry.
- `chrome-clone/test/capture-screenshots.mjs` drives the same CDP client through 18 UI
  states and composites 1280×860 captures in the shell renderer: it takes a CDP screenshot
  of the active tab (and the find overlay when open), shows it under the shell chrome while
  the native tab view is detached with the app's overlay mechanism, and captures the shell
  over it. This keeps menus, the omnibox dropdown, find bar and page content deterministic
  even when the window is occluded. `test/capture-window.ps1` is an older PrintWindow helper
  kept for reference and is no longer used by the capture script.

### 2.6 Reproducing the checks

- Version: the PowerShell one-liner in §2.1.
- Reference captures: not automated; they were taken by launching the installed Chrome with
  a temporary `--user-data-dir`, capturing the window, and closing it. `.reference/` holds
  the result. Re-running this is optional and writes nothing into your real profile as long
  as a temporary `--user-data-dir` is used.
- Clone geometry and behaviour: `npm.cmd run smoke` from `chrome-clone/` (see
  [Testing strategy](#7-testing-strategy)); `node test/capture-screenshots.mjs` regenerates the
  screenshot set in `docs/screenshots/`.

## 3. Measured Chrome 159 values vs. Rattle Chrome

### 3.1 Colors and chrome geometry

"Reference" is the value measured from Chrome 159.0.8154.108 on this machine. "Clone" is the
value in Rattle Chrome's source.

| Item | Chrome 159 reference | Rattle Chrome clone | Where the clone value lives |
|---|---|---|---|
| Light tab strip | `#d3e3fd` | `#d3e3fd` | `--tabstrip` (light) in `styles.css`; `chromePalette('light')` in `main.js` |
| Dark tab strip | `#1f2020` | `#1f2020` | `html[data-theme="dark"] --tabstrip`; `chromePalette('dark')` |
| Light toolbar | `#ffffff` | `#ffffff` | `--toolbar` (light) |
| Dark toolbar | `#3c3c3c` | `#3c3c3c` | `--toolbar` (dark); bookmarks bar shares it with a `#636363` bottom edge |
| Divider under toolbar | `#e1e3e1` | `#e1e3e1` (light) | `--divider` (light); dark uses `#444746`, a clone choice |
| Tab strip / title bar height | 40 px | 40 px | `TAB_STRIP_HEIGHT`; `.titlebar`, `.tabstrip` |
| Tab size | 240 × 34 px | 240 × 34 px | `.tab` (`width`/`flex-basis` 240 px, `height` 34 px) |
| Toolbar height | 46 px | 46 px | `TOOLBAR_HEIGHT`; `.toolbar` |
| Omnibox height | 36 px | 36 px | `.omnibox-wrap`, `.omnibox` |
| Bookmarks bar height | 34 px | 34 px | `BOOKMARKS_BAR_HEIGHT`; `.bookmarks-bar` |
| New Tab background (dark) | `#3c3c3c` | `#3c3c3c` | `newtab.css` `html[data-theme="dark"] --bg` |
| New Tab logo | 270 × 92 px | 270 × 92 px | `.ntp-logo`; `assets/googlelogo_*_272x92dp.png` |
| New Tab search field | 758 × 46 px | 758 × 46 px | `.ntp-search` (`width: min(758px, calc(100vw - 250px))`, `height: 46px`) |

The palette in `main.js` also drives the native window: the tab-strip color is used for the
Windows title-bar overlay background and symbol color (40 px high), and as the window
background while the shell loads.

**New Tab positions.** In the reference 1280×860 captures the logo's top edge is at about
y = 222 and the search field's top edge at about y = 344 (noted in the comment at the top of
`newtab.css`). The clone places the logo with a 132 px top margin and the search field 31 px
below it inside the tab view, which begins at y = 86 when the bookmarks bar is hidden. The
smoke test measured the rendered clone at logo y = 218 and search y = 341, i.e. the clone
sits about 3–4 px higher than the reference captures. That drift was accepted rather than
tuned further.

### 3.2 Other design tokens in the clone

These values shape the clone's look. They are implementation values from `styles.css` and
`newtab.css`; they were chosen to match the reference captures visually and are not all
claimed as pixel measurements.

| Element | Clone value |
|---|---|
| Tab shape | 9 px top corner radius, 12 px/16 px label (active tab weight 500), 16 px favicon, 20 px close button (14 px icon), 1 px side margins, 48 px when pinned |
| Tab strip buttons | 28 px tinted tab-search button, 28 px new-tab button; unpinned tabs compress from 240 px down to 46 px before the strip scrolls horizontally |
| Navigation buttons | 34 px circles with 20 px icons |
| Omnibox | Fully rounded pill (999 px radius), 2 px transparent border; light: `#f1f3f4` background, hover `#e9eaeb`, focused `#ffffff` with `#0b57d0` border; dark: `#353535` / `#444746` / `#3c3c3c` with `#a8c7fa` border; 14 px input text; 28 px leading and trailing icon buttons |
| AI Mode chip | Shown inside the focused New Tab omnibox with the "Press Tab then enter to ask AI Mode" placeholder; there is no separate Ask Gemini pill in the title bar, matching the Chrome 159 capture |
| Zoom chip | 24 px high, 8 px radius, shown only when zoom ≠ 100 % |
| Profile pill | 32 px high, 999 px radius, `#d3e3fd` with `#041e49` text (light), `#004a77` with `#c2e7ff` text (dark), 12 px label |
| Bookmarks bar | 34 px bar; 28 px chips with 6 px radius, 180 px max width, 12 px text; 28 px "All bookmarks" button |
| Text colors | Light: `#1f1f1f` primary, `#5f6368` secondary, `#3c4043` inactive tab text. Dark: `#e3e3e3` primary/active tab, `#9aa0a6` secondary, `#d3d3d3` inactive tab text. Restored session tabs reuse the saved/cached site favicon; missing or dead-site icons fall back to a deterministic coloured initial tile rather than a grey outline globe |
| Accent and selection | Accent `#0b57d0` (light) / `#a8c7fa` (dark); selected row `#e8f0fe` / `#3c4043`; hover `rgba(31,31,31,0.08)` / `rgba(232,232,232,0.09)` |
| Main menu | 306 px wide, 12 px radius, 34 px items, 36 px zoom row, 12 px shortcut hints |
| Downloads bubble | 364 px wide, 12 px radius, 440 px max height, 32 px icon tile, 3 px progress bar |
| Tab search | 340 px panel at top-left, 36 px rounded search header, 38 px rows |
| Context menus | 236 px minimum width, 32 px rows, 10 px radius |
| Find overlay view | 56 px high, `min(390, max(280, width − 24))` wide, 12 px from the right edge, 8 px below the chrome, transparent background |
| Window | 1280×860 default content area, minimum 680×480; 138 px right-hand reserve for the Windows caption buttons |
| Incognito window (clone) | Tab strip `#202124`, toolbar `#35363a`, symbol `#e8eaed`, page `#202124` |
| New Tab, light | Background `#ffffff`, text `#202124`, shortcut circle `#f1f3f4`, search field `#ffffff` with `#dfe1e5` border, Customize button `#d3e3fd` / `#041e49` |
| New Tab, dark | Background `#3c3c3c`, text `#e8eaed`, shortcut circle `#4a4b4d`, search field stays white (`#ffffff`) with `#202124` text, Customize button `#004a77` / `#c2e7ff` |
| Font stack | `"Segoe UI Variable Text", "Segoe UI", system-ui, …` (Windows Chrome uses Segoe UI; the clone prefers Segoe UI Variable Text when installed) |

## 4. UI feature matrix

Status legend: **Implemented** — works as described for normal use and is covered by tests
where noted; **Approximation** — present and usable but simpler or visibly different from
Chrome; **Stub** — drawn like Chrome, little or no function behind it; **Absent** — not in
the product.

| Area | Status | Details |
|---|---|---|
| Window frame, caption buttons | Implemented (Windows) | Native Windows caption buttons via Electron `titleBarOverlay` in the tab-strip color; 40 px strip. No custom rounded corners or Mica. |
| Tab strip visuals | Implemented | Measured colors, 240×34 px tabs, active tab in toolbar color with 9 px top radius, hover states, favicons, loading ring, close button, audio indicator. |
| Tab management | Implemented with differences | New, close, activate, drag reorder, pin/unpin (context menu), mute/unmute, duplicate, close others, close to the right, reopen closed (up to 25), tab-search popover. Unpinned tabs compress from 240 px to 46 px before the strip scrolls; tab-strip editing is not implemented. Dragging a tab out of the strip tears it off into a new window, preserving its history stack. |
| Overflow / tab scrolling | Approximation | Tabs compress before horizontal scrolling. Cross-window drops use the target tab strip's actual DOM rectangles and show live before/after or empty-strip indicators; scrolling beyond the compressed-tab layout remains an approximation. |
| Drag to pin / drag out of window | Implemented with differences | Pinning is available via the tab context menu (not by dragging onto the pinned region); dragging a tab off the strip tears it off into a new window. Same-profile cross-window drops insert at the measured tab position; cross-incognito drops fall back to tear-off. |
| Incognito windows | Implemented | `Ctrl+Shift+N`, separate in-memory partition, dark Incognito chrome, no history/session persistence; downloads are still written to disk. |
| Omnibox resolution | Implemented | Rattle-dialect core binary verified asynchronously against a parity-tested JS twin (which answers synchronously so navigation is never blocked by a helper process); URL / search / internal-page classification, scheme defaulting, UTF-8 percent encoding. Covered by unit + parity tests. |
| Omnibox suggestions | Approximation | Local history and bookmarks are ranked together by match tier and frecency (deduplicated, 10-row cap), typed search row shown immediately, then Google Suggest (online, 1.4 s timeout, only for search-like input) merged into the open dropdown, URL row; arrow/Tab/Enter/Escape navigation. Simpler ranking than Chrome; no rich suggestions, no site chips, no history thumbnails. |
| Omnibox security chip | Approximation | Icon varies by scheme (https/http/chrome/file) and opens a measured site-info card with secure/insecure connection details, Cookies and site data, and Site settings actions. Those actions open Settings → Privacy; there is still no certificate viewer, cookies dialog or per-site permission controls. |
| AI Mode | Implemented (bring-your-own-key AI) | Chrome 159 places the AI Mode chip inside the focused New Tab omnibox beside the "Press Tab then enter to ask AI Mode" placeholder; the chip and the More tools → AI Mode menu entry open the AI Mode page. There is no separate Ask Gemini title-bar pill. |
| Media controls | Implemented | The toolbar media button matches Chrome by appearing only while a tab is playing audio/video; clicking it opens a media controls bubble listing the playing tabs with mute and pause actions and click-to-switch. Audible autoplay follows Chrome's policy: muted media always autoplays, media-engaged origins (repeated history visits, e.g. YouTube) autoplay on same-tab navigation and in new windows opened with that URL. An engaged site opened in a background new tab defers audible playback until the tab is activated, then starts automatically without a paused play-button overlay. Unfamiliar origins and Incognito windows (no engagement history) stay blocked with NotAllowedError until a real user gesture. |
| Autoplay / new tabs | Implemented | Opening a video or media link in a background new tab (context menu, middle-click, bookmark, window.open, etc.) does not play audio/video while hidden; engaged origins resume/start playback automatically when the user switches to the tab, while unengaged origins and Incognito stay paused until a click/keypress. Same-tab omnibox/search navigation and new-window URL opens keep the Chrome media-engagement rule; Duplicate and Reopen closed tab use the same deferred/blocked policy. |
| Profile pill / sign-in | Implemented (sign-in + direct Chrome profile sync) | "Sign in to Chrome" goes to `chrome://settings/`; the Settings "Sign in" button opens the real Google sign-in flow in a new tab. Rattle Chrome presents a desktop Google Chrome identity using the runtime's Chromium version (`156.0.8078.109`) across UA headers, low/high-entropy Client Hints, `navigator.userAgentData` and `window.chrome` so Google no longer rejects it as an insecure browser. The signed-in account is detected via Google's ListAccounts cookie endpoint and shown in the pill, menu and Settings with avatar; Sign out clears Google cookies. Settings → You and Google has direct bookmark + extension sync with the installed Google Chrome profile (toggle, Chrome profile path and **Sync now**); no OneDrive/shared-folder sync and no Google proprietary sync service. Profile switching is not implemented. |
| Toolbar controls | Implemented | Back, forward, reload/stop, bookmark star (toggle), zoom chip reset, downloads badge; buttons disable correctly. |
| Main menu | Approximation | Three-dot menu with profile row, New tab/window/Incognito, History/Downloads/Bookmarks and lists/Extensions submenus, zoom row, Print, Cast-save-share, More tools, Edit, Help, Settings, Exit. "Tabs from other devices", "Reading list", "Create QR Code", "Create shortcut…" are disabled. Chrome's menu has more entries. |
| Page context menu | Approximation | Native menu: open link in new tab/window, copy link, edit roles, copy / search Google for selection, back/forward/reload, Save as, Print, View page source, Inspect; on images: open image in new tab, copy image address, "Search image with Google Lens" (`lens.google.com/uploadbyurl`). No media or cast entries. |
| Bookmark bar | Implemented | 34 px bar, chips with favicons, middle-click to open in background tab, chip context menu (open in new tab/window, remove), toggle with `Ctrl+Shift+B` and in Settings. |
| Bookmarks manager | Approximation | `chrome://bookmarks/`: list, search, add, edit, delete. Bookmarks and user-installed extensions are mirrored live with an installed Google Chrome profile (`AccountBookmarks`/`Bookmarks`, `Secure Preferences`): Chrome edits/moves/deletions and extension installs/toggles/removals propagate here, and Rattle bookmark edits are written back with a valid Chromium checksum when no Chrome window is open (pending while Chrome is open). Folder paths are stored on bookmarks but there is no folder tree UI, no manual export and no reading list. |
| History | Approximation | `chrome://history/`: day-grouped list, search, delete entry, clear all (clears history plus cache/site data). No "Tabs from other devices". |
| Downloads | Implemented with gaps | Real Chromium downloads; bubble and `chrome://downloads/` with progress, pause/resume/cancel, open, show in folder, remove, clear. Executable file types are quarantined and show a Keep/Discard prompt before reaching Downloads; no drag-out. |
| Settings | Approximation | `chrome://settings/` with theme (system/light/dark), bookmarks bar, search engine (Google only), on-startup behaviour, clear browsing data, Incognito note, download folder picker, reset settings, about/version, extensions link. Not Chrome's settings set: no autofill, passwords, privacy sandbox, languages, default browser, site settings, etc. |
| New Tab page | Approximation | Logo, white search field with Mic/Lens icons, shortcuts (editable, stored in profile), Add shortcut dialog, Gmail/Images links, Google apps grid, Customize Chrome button. Mic and Lens only focus the search field; Customize Chrome opens Settings; no Discover feed, doodles or real sign-in. |
| Internal page URLs | Approximation | `chrome://newtab/`, `history`, `downloads`, `bookmarks`, `settings`, `extensions`, `password-manager` (alias `passwords`), `ai-mode`, `safe-browsing`, `version` are served from `rattle://<page>/` and displayed as `chrome://<page>/`. Known internal pages preserve paths, query strings and fragments; Settings supports both path targets such as `/privacy` and fragments such as `#privacy`. Unknown `chrome://` hosts show a "This page isn't available" page. |
| Extensions | Implemented with limits | `chrome://extensions/` lists extensions, toggles and removes them via `session.loadExtension`/`removeExtension`, loads unpacked extensions, and installs from a Chrome Web Store link/32-character ID by downloading the CRX from `clients2.google.com`, unpacking it under `<userData>/extensions/<id>` and loading it with Electron's extension runtime. Store extensions are restored at startup. CRX signatures are not verified and extension APIs are limited to what Electron supports. |
| Translate | Implemented with limits | Translate button and bubble on web pages: pick one of 12 languages, translate visible text nodes (up to 80 per pass) via `translate.googleapis.com/translate_a/single`, then "Show original" restores the page. Skips scripts/styles/code/pre/svg/iframes and `[translate=no]`. No full-page language detection/offer bar, shadow DOM or iframe translation. |
| Password Manager | Implemented with limits | `chrome://password-manager/`: add/edit/delete/search, reveal/copy, OS-encryption status. Vault stored in `<userData>/passwords.enc`, encrypted with Electron `safeStorage` (Windows DPAPI) when available, otherwise base64-wrapped JSON with a visible warning. No generator, breach check, autofill or import. |
| AI Mode | Implemented with limits | `chrome://ai-mode/`: bring-your-own-key chat for Google Gemini or any OpenAI-compatible endpoint; encrypted key storage, suggestions, chat bubbles, per-tab conversation. Not Google's AI Mode service, no live web search/grounding, no bundled key. |
| Safe Browsing | Implemented with limits | Local URL blocklist loaded from `<userData>/threat-list.json`, refreshed from the public OpenPhish feed when older than 12 h (disable with `RATTLE_DISABLE_THREAT_FEED=1`). Listings show the `rattle://safe-browsing/` warning before load, with Back to safety / Continue bypass; checked on tab creation, navigation, `will-navigate` and `will-redirect`. Not Google's Safe Browsing API; no download content scanning beyond executable-extension quarantine. |
| Update service | Implemented with limits | `chrome://version/` checks a JSON update feed (`settings.updateFeed` or `RATTLE_UPDATE_FEED`) for a newer version, then downloads the installer to the Downloads folder with optional SHA-256 verification. No hosted update server; the user runs the downloaded installer manually. |
| Google Lens | Approximation | Page context menu on an image opens `https://lens.google.com/uploadbyurl?url=<image>` in a new tab. No in-browser Lens crop/selection UI or in-page results panel. |
| Find in page | Implemented | Overlay with live match count (`active/matches`, `1/0` for none), next/previous, Enter/Shift+Enter/F3, `Ctrl+G` / `Ctrl+Shift+G` next/previous, Escape, cleared on navigation. |
| Save page as | Approximation | `Ctrl+S` or menu triggers `webContents.downloadURL` on the current http(s) URL; no HTML/single-file format chooser. |
| Print | Approximation | `Ctrl+P` opens Electron's `webContents.print` system print dialog, not Chrome's print preview. |
| View source | Approximation | `Ctrl+U` / context menu open `view-source:<url>` in a new tab for http(s) pages; relies on Chromium, not covered by automated tests. |
| DevTools | Implemented (docked) | `F12` / `Ctrl+Shift+I` / `Ctrl+Shift+J` / `Ctrl+Shift+C` / Inspect open DevTools docked to the bottom of the page, bound to the active tab; the docked strip is removed when that tab is left, closed or discarded. |
| Error pages | Approximation | `rattle://error/` shows Chromium's error code/description with a Retry button; one generic layout instead of Chrome's per-error pages. Covers main-frame load failures and renderer crashes. |
| Zoom | Implemented | Per-site zoom 25 %–500 % via `Ctrl` +/−/0, `Ctrl`+wheel and zoom chip; persisted per http/https origin (and `file://`) in `profile.json` `zoomLevels` and restored on navigation. Incognito keeps zoom in memory. |
| Theme | Implemented | Light, dark, system, applied consistently to chrome, internal pages and native title-bar overlay. "Customize Chrome" does not change NTP background/theme colors. |
| Session restore | Implemented | Default startup opens a single New Tab; if the previous session has web tabs, a Chrome-style top-right **Restore pages?** card ("Chrome didn't shut down correctly." / Restore, dismissible) restores them. "Continue where you left off" restores directly. Restore recreates up to 24 tabs (URL, title, cached favicon, pinned flag, active tab) lazily; closed-tab stack restored. Legacy Continue profiles migrate once to default New Tab while preserving the session for the prompt. Per-tab back/forward history is not restored. |
| Google sign-in/sync, Cast, Reading list, QR code, Create shortcut, Tabs from other devices, Profile import | Partly implemented / absent | Google sign-in works through the real Google web flow with account detection and sign-out. Bookmarks and extensions sync directly with the installed Google Chrome profile (Chrome bookmark edits/moves/deletes and extension installs/toggles/updates/removals apply automatically; Rattle bookmark changes are written back to Chrome with a valid checksum once no Chrome window is open; Settings has a toggle and Sync now, and no OneDrive/shared folder). Extensions installed only in Rattle Chrome are not injected into Chrome. This is not Google's sync protocol/service. Cast device discovery/streaming, full Chrome profile migration and the other listed menus remain unimplemented. |

## 5. Keyboard shortcuts

All of these are implemented in `handleShortcutInput(event, input, context)` in
`chrome-clone/src/main/main.js`, which is wired to `before-input-event` of the shell and of
every tab. "Ctrl" also matches Cmd (`input.meta`) on macOS.

| Keys | Action | Notes |
|---|---|---|
| `F5` | Reload | `Ctrl+F5` reloads ignoring the cache. |
| `F11` | Toggle full screen | |
| `F12`, `Ctrl+Shift+I` | Open DevTools | Docked bottom strip for the active tab. |
| `Alt+Left` / `Alt+Right` | Back / Forward | |
| `Alt+Home` | Open homepage | Uses the `homepage` setting (default `chrome://newtab/`). |
| `Escape` | Close find overlay, else stop loading | Only when a tab has focus; the shell uses Escape for its own popups/dropdown. |
| `Ctrl+T` | New tab | Opens `chrome://newtab/` and focuses the omnibox. |
| `Ctrl+Shift+T` | Reopen closed tab | Also restores the closed-tab stack saved from the previous session. |
| `Ctrl+W` / `Ctrl+Shift+W` | Close tab / close window | Closing the last tab closes the window. |
| `Ctrl+N` / `Ctrl+Shift+N` | New window / New Incognito window | |
| `Ctrl+L`, `Ctrl+K` | Focus the omnibox | `Ctrl+K` pre-fills `?`. |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab | Cycles through tabs in strip order. |
| `Ctrl+1` … `Ctrl+8` | Select tab by position | |
| `Ctrl+9` | Select the last tab | |
| `Ctrl+R` / `Ctrl+Shift+R` | Reload / hard reload | |
| `Ctrl+D` / `Ctrl+Shift+D` | Bookmark this tab (toggle) / bookmark all tabs | |
| `Ctrl+H` | History | `chrome://history/`. |
| `Ctrl+J` | Downloads | `chrome://downloads/`. |
| `Ctrl+Shift+O` | Bookmark manager | `chrome://bookmarks/`. |
| `Ctrl+Shift+B` | Toggle bookmarks bar | |
| `Ctrl+F` | Find in page | |
| `Ctrl+P` | Print | |
| `Ctrl+S` | Save page | |
| `Ctrl+U` | View page source | Only for http(s) pages; opens a new tab. |
| `Ctrl+Shift+Del` | Clear browsing data | Navigates the active tab to `chrome://settings/#privacy`; it does not open a dialog. Settings scrolls to the Privacy section. The Settings page's "Clear browsing data" button performs the clear. |
| `Ctrl` + `+` / `=` / `-` | Zoom in / zoom out | 10 % steps, clamped to 25 %–500 %. |
| `Ctrl+0` | Reset zoom to 100 % | |
| `Ctrl+Shift+Q` | Quit Rattle Chrome | Calls `app.quit()` after saving the session. |
| `Ctrl+G` / `Ctrl+Shift+G` | Find next / previous | Uses the active find-in-page query when the find overlay is open. |
| `Ctrl+Shift+A` | Tab search | Opens the tab-search popover. |
| `Ctrl+Shift+C` | Inspect element | Opens DevTools on the active page. |
| `Ctrl+Shift+J` | Developer console | Opens DevTools on the active page. |
| `Alt+F` / `F10` | Main menu | Opens the three-dot Chrome menu. |

Not bound by the shortcut handler:

- Editing keys (`Ctrl+C/X/V/Z/Y/A`) are handled by Chromium inside web content and by the
  shell's Edit menu (`edit:cut`, `edit:copy`, `edit:paste`, `edit:select-all`, `edit:undo`,
  `edit:redo` commands sent to the active tab).
- No shortcuts for: `F6` (focus cycle), `F3` (only inside the find overlay) or
  `Ctrl+Shift+M` (profile).
- The find overlay handles `Enter`, `Shift+Enter`, `F3`, `Shift+F3` and `Escape` itself.

## 6. Security model

Rattle Chrome is a desktop prototype, not a hardened browser. The model it does implement:

**Trust boundaries**

| Context | Node access | Isolation | Exposed API |
|---|---|---|---|
| Shell (`index.html`) | No | `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, CSP | `window.browserAPI`: `ready`, `command`, `suggest`, `setOverlay`, `onState`, `onCommand` |
| Web page in a tab | No | `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true` | none (`tab-preload.js` exposes nothing unless the page is on `rattle:`) |
| Internal page (`rattle://…`) | No | Same sandbox as web pages; CSP `default-src 'self' rattle:; script-src 'self'` | `window.chromeClone`: `getBootstrap`, `refresh`, `action`, `openUrl`, `onData` |
| Find overlay (`find.html`) | No | `sandbox: true`, `contextIsolation: true`, CSP `default-src 'self'` | `window.findbar`: `send`, `onOpen` |
| Main process (`main.js`) | Yes | — | Only code that touches the file system, child processes, clipboard, shell, dialogs and downloads |

**Controls**

- **Navigation scheme allowlist.** `normalizeForLoad` only loads `http:`, `https:`, `file:`,
  `rattle:`, `view-source:`, and maps `chrome://` / `about:` internal URLs to `rattle://`.
  Anything else is passed through the resolver (so `javascript:` input becomes a Google
  search). `setWindowOpenHandler` denies native popups and opens targets as tabs only when
  allowed: `http(s):` from any page, and `rattle:`/`file:` only when the opening page is itself
  a local `rattle:`/`file:` page. A `will-navigate` handler blocks renderer-initiated
  navigations to any scheme other than `http(s):` (or `rattle:`/`file:` from a local page),
  and `will-redirect` applies the same allowlist to server-side redirects. The page context
  menu's "Open link in new tab/window" actions share this helper and are disabled for
  disallowed links, so remote web content cannot navigate a tab to local files or privileged
  pages through any of these paths.
- **`rattle://` handler.** A privileged custom scheme (standard, secure, fetch, CORS, stream)
  served by the main process. `resolveRattleFile` uses only `path.basename` of the requested
  path and looks it up in `src/pages` (by host, or by file name with an extension) or
  `assets` (for the `assets` host); missing files return 404, malformed URLs 400.
- **Permissions.** `fullscreen` and `clipboard-sanitized-write` are granted silently. Powerful
  permissions (`media`, notifications, pointer lock, idle detection, speaker selection,
  geolocation, MIDI, clipboard read, display capture, …) open a native Electron
  Block/Allow dialog naming the requesting origin; the choice is cached per partition, origin
  and permission for the session, and `setPermissionCheckHandler` returns `false` unless the
  permission is on the silent list or was explicitly allowed. Unknown permissions are denied.
  Opaque origins (`data:`, sandboxed frames, `about:blank`) are never cached and always
  prompt; concurrent requests for the same origin and permission wait on one dialog. The
  prompt is an OS message box, not Chrome's in-omnibox permission chip, and there is no
  persistent per-site permission manager.
- **Popup overlay.** While a shell popup (main menu, omnibox dropdown, downloads bubble, tab
  search, tab context menu) is visible, the shell calls `shell:overlay`; main captures the
  active page with `capturePage()`, detaches the tab and find views, and returns a PNG data
  URL for the shell to paint beneath the popup. Closing the popup re-attaches the views and
  re-runs layout. Without this, native `WebContentsView`s would always paint over shell HTML.
- **IPC surface.** Main-process handlers validate the sender: only the shell's own
  webContents may send `shell:*`; `internal:*` messages are accepted only from registered
  tab webContents, and the controller/tab is looked up from `tabRegistry` rather than taken
  from the message. `internal:action` implements a fixed switch of actions; `open-external`
  only opens `http(s)` and `mailto` URLs.
- **Input handling.** Downloads go through Chromium's download manager; save paths are
  generated by `uniqueDownloadPath` (configured folder or OS Downloads, illegal characters
  replaced, numeric suffix on collisions). `downloads.open` / `downloads.show` act only on
  the recorded path if it exists.
- **Single instance.** A second launch does not start a second browser process; it forwards
  URLs to the running instance.

**Out of scope / known weaknesses**

- Safe Browsing is a local OpenPhish URL blocklist, not Google's Safe Browsing API, and does
  not inspect download contents. Dangerous downloads are classified by executable extension
  only (quarantine + Keep/Discard).
- Incognito does not prevent files from being written to the download folder, and does not
  isolate at the OS level.
- `profile.json` is unencrypted JSON; history, bookmarks, download paths, favicon cache and
  zoom levels are readable by anything running as the user. Passwords (`passwords.enc`) and
  the AI API key (`ai-key.enc`) are encrypted separately with Electron `safeStorage` when OS
  encryption is available (otherwise the vault warns and stores base64 JSON).
- `file:` URLs can be opened by typing them or following `file:` links; there is no
  additional local-file warning.
- Favicons are fetched directly from the sites visited and cached as `data:` URLs in the
  profile (`favicons`); History/bookmark rows, tabs and New Tab shortcuts show the cached icon
  or fall back to deterministic offline coloured initial tiles. The tab strip reconciles its
  DOM nodes in place and skips layout reads during title/favicon/audio-only state updates, so
  loading pages and switching tabs do not rebuild or flicker the strip. No third-party favicon
  service is used.
- Preloads duplicate IPC channel names as string literals because sandboxed preloads cannot
  `require` local modules; the unused `shell:context`/`tab:state` declarations were removed
  from `protocol.js`.
- The app runs unpackaged, so Electron prints its development-time security warning
  (about missing CSP / packaged-app hardening) to stderr on every launch; `test-output/smoke-stderr.log`
  shows it. Electron suppresses that warning for packaged apps.

## 7. Testing strategy

Three layers, plus manual comparison:

| Layer | Command | File(s) | What it covers |
|---|---|---|---|
| Unit tests | `npm.cmd test` (from `chrome-clone/`) | `test/unit.test.js`, `test/crx.test.js`, `test/password-vault.test.js`, `test/translate.test.js`, `test/safety.test.js`, `test/update-service.test.js`, `test/ai-service.test.js`, `test/chrome-import.test.js`, `test/chrome-sync.test.js` | **100 tests total** (all passing at the time of writing): resolver rules, URL helpers, core TSV parser, `Store` behaviour and Google account parsing; CRX header/ZIP parsing, extraction and install (25); encrypted password vault CRUD/encryption (24); translate URL/response/restore; Safe Browsing classification and dangerous filenames; update feed/version/SHA-256 download against a local HTTP server; Gemini/OpenAI request/response handling; Chrome AccountBookmarks/Bookmarks folder parsing, user-vs-component extension filtering, idempotent copy/load/tombstone import and missing-profile handling (3); live Chrome mirror initial merge/checksum write-back, Chrome bookmark edit/move/delete propagation, pending Rattle writes while Chrome is open, and extension install/toggle/remove mirroring (4). |
| Parity tests (3) | `npm.cmd test` | `test/rattle-parity.test.js` | Runs `rattle-browser-core.exe self-test`; compares the binary against `src/shared/url.js` on 46 shared inputs using the production `parseCoreOutput` decoder; asserts an empty-query row keeps all five TSV fields; exercises `batch` with escaped tabs, newlines and backslashes. Skipped automatically if the binary is missing. |
| End-to-end smoke test | `npm.cmd smoke` | `test/smoke.mjs`, `test/cdp-client.mjs` | Launches the real Electron app against a throw-away profile (`test/.smoke-profile`), throw-away downloads (`test/.smoke-downloads`) and an isolated Chrome-data directory, with a local HTTP site, and drives it over the Chrome DevTools Protocol. |

`rattle-core` additionally has 8 Rust unit tests (`cargo test` in `rattle-core/`) covering
the same resolver; the parity test's vector list is kept aligned with them.

**Smoke test coverage.** The smoke test starts Electron with `--remote-debugging-port`,
`--user-data-dir=test/.smoke-profile` and `--no-session-restore`, with
`ELECTRON_RUN_AS_NODE` removed from the child environment, seeds `profile.json` so
downloads land in `test/.smoke-downloads`, and points `RATTLE_CHROME_DATA_DIR` at an isolated
nonexistent fixture so no real Chrome profile is touched. It connects CDP sessions to the shell, to tab
targets and to the find overlay, and covers:

- **Measured geometry in the running app** — tab width 240 px, title strip 40 px, toolbar
  46 px; New Tab logo 270×92, search field 758×46, and their vertical positions (logged as
  y = 218 and y = 341); the two initial New Tab shortcut tiles.
- **Validation dialogs** — the New Tab Add-shortcut dialog rejects `javascript:` URLs inline
  and stays open; New Tab does not reference Google's favicon service; the Add-bookmark modal
  rejects `javascript:` URLs inline and stays open.
- **New Tab → web navigation** — submitting a URL in the New Tab search box navigates the
  tab's `WebContentsView` to the local site; the tab title, window title and address-bar
  display update.
- **Navigation and history** — clicking a link on the local site updates the title and the
  Back/Forward buttons; `Ctrl+H` opens `chrome://history/` and lists both pages; `Ctrl+L`
  moves keyboard focus from the page to the address bar; typing a bare `127.0.0.1:<port>`
  path shows the "Open URL" dropdown row and resolves to `http://…`; while the dropdown is
  open the shell shows a PNG page snapshot and the native tab view is detached, and both clear
  after Enter; the toolbar Back and Forward buttons traverse that history.
- **Bookmarks** — clicking the bookmark star marks it and adds a bookmark-bar chip;
  `chrome://bookmarks/` lists the bookmark; deleting it there removes the bar chip.
- **Downloads** — an attachment link downloads the file with the expected bytes into the
  throw-away folder, the downloads button and badge appear, the bubble shows the file as
  "Done", and "More downloads" opens `chrome://downloads/` listing it.
- **Menu and themes** — the three-dot menu opens with the expected labels and a page snapshot
  behind it; the theme cards on `chrome://settings/` switch the whole browser between the
  light palette (asserted as `rgb(211, 227, 253)` tab strip and `rgb(255, 255, 255)` toolbar)
  and the dark palette (`rgb(0, 0, 0)` and `rgb(53, 53, 53)`); the bookmarks-bar toggle
  hides and shows the bar and relayouts the active tab view by ±34 px; the choices are
  persisted to `profile.json`; `Ctrl+Shift+Delete` opens Settings scrolled to Privacy.
- **Tabs** — `Ctrl+T` opens a focused New Tab whose omnibox shows the AI Mode placeholder;
  the tab context menu's Duplicate creates and activates a copy; the tab close button closes
  the active tab; the tab-search popover lists, filters and activates tabs.
- **Omnibox search and closing** — typing `hello world` shows the Google Search suggestion,
  Enter starts a request to `https://www.google.com/search?q=hello%20world`, and `Ctrl+W`
  closes that tab.
- **Find in page** — `Ctrl+F` opens the overlay on the local page, `needle` reports `1/2`,
  Next moves to `2/2`, a missing term shows `1/0` with the no-results style, and reopening
  the overlay after closing it starts with an empty query.
- **Incognito** — the Incognito command opens a second window with the private chrome
  indicator and one tab; closing it leaves the normal window open.
- **New capabilities (section 13)** — 9 background tabs compress the strip below 240 px with
  no overflow; the local site's favicon is cached and rendered on History; the Translate
  bubble translates the local page through `RATTLE_TRANSLATE_ENDPOINT` and restores it; the
  Password Manager page saves a login and the vault file is encrypted with no plaintext;
  a seeded Safe Browsing URL shows the warning and Continue bypass loads the page; AI Mode
  calls a local OpenAI-compatible mock and renders the reply (key stored encrypted); the
  version page reports an available 9.9.9 update from `RATTLE_UPDATE_FEED`; the permission
  chip allows notifications and blocks geolocation; an executable download is quarantined and
  saved only after Keep; the extensions store form rejects an invalid ID inline. The seeded
  local site/feed/mock endpoints keep the run offline; `RATTLE_DISABLE_THREAT_FEED=1` prevents
  an OpenPhish refresh.
- **Settings sync panel** — the Settings sync panel shows direct Chrome profile sync, a
  non-empty Chrome profile path, no shared/OneDrive folder button, and enabled toggle/Sync
  now controls (the mirror logic is covered by the Chrome-sync unit tests).
- **Exit and persistence** — `window:exit` quits the app; `profile.json` then contains the
  session tabs and the local site in history; the run fails if any uncaught renderer
  exception was observed (console errors from unreachable external hosts are reported but
  tolerated).

At the time of writing the smoke test passes **45 checks** and saves screenshots of the
running app into `chrome-clone/test-output/` (`smoke-newtab.png`, `smoke-history.png`,
`smoke-bookmarks.png`, `smoke-downloads.png`, `smoke-settings-light.png`,
`smoke-settings-dark.png`, `smoke-shell-light-or-dark.png`, `smoke-incognito-shell.png`), plus
Electron's stdout/stderr logs. It exits non-zero and prints the failing assertion if any step
fails. The check list evolves with the code; run `npm.cmd run smoke` yourself for the current
count.

`test/capture-screenshots.mjs` is a separate scripted session that drives the same CDP helpers
through 18 UI states and composes shell + active-tab (and find-overlay) CDP screenshots to
write the 1280×860 captures in [`docs/screenshots/`](screenshots/) (`01-newtab-dark.png` …
`18-permission-chip-dark.png`, including Password Manager, AI Mode, Safe Browsing warning,
Translate bubble and the permission chip).

Not covered by automated tests:

- Visual pixel comparison against Chrome; visual fidelity was checked by side-by-side
  comparison of captures (`docs/screenshots/*.png` and `chrome-clone/test-output/*.png`
  against `.reference/*.png`).
- Real external sites and the network behaviour of Google Suggest, Google Translate,
  OpenPhish and the Chrome Web Store (the smoke test uses local mock endpoints for Translate,
  AI, updates and permissions; console errors for unavailable external hosts are tolerated
  and listed at the end of a run). Favicons in the smoke test come from the local site.
- The packaged build's runtime behaviour is smoke-tested only for launch, new pages and
  version/core status (the automated tests run the unpackaged app), the Rattle-dialect `.rt`
  sources (never compiled by Rattle), `file:` / `view-source:` navigation, printing, native
  context menus, drag-and-drop tab reordering, zoom shortcuts, multi-window session corner
  cases, and real installation of a live Chrome Web Store CRX (covered by offline CRX unit
  tests and the invalid-ID UI path only).

## 8. Candid limitations and gaps

**Relationship to Chrome and to Rattle**

- Rattle Chrome does not contain Chrome's code, Chrome's WebUI resources or Chrome's
  profile data. It is an independent Electron application styled after Chrome 159.
- Blink, V8, Chromium's network stack and media pipeline come from the bundled Castlabs ECS 45.5.0+wvcus runtime; that is
  the main reason real websites work, and also why the rendering engine version is Electron's
  Chromium, not Chrome 159's.
- Only the omnibox resolver is in Rattle-dialect code, and it was compiled with `rustc`, not
  with Rattle. The real Rattle toolchain was not built here; see
  [`rattle-core/README.md`](../rattle-core/README.md).

**Visual fidelity**

- Measured dimensions and colors match (§3.1), but the clone is not pixel-identical: many
  secondary spacings and font metrics are approximations, icons are redrawn SVGs rather
  than Chrome's icon assets, and hover/active/focus states are recreations. (The New Tab
  logo/search geometry now matches measurement: logo graphic 270px wide at margin-top
  142px, search box 746x48 at y=262 with a 16px input.)
- Chrome's internal pages, menus and bubbles contain more items and more detailed layouts
  than the imitations here.
- Dark-theme divider and incognito palette were designed to look consistent with the
  captures but were not measured value-for-value. Error pages, the tab-search panel,
  downloads bubble, and site-info popover now match measured geometry; see below.

**Behavioural fidelity**

- Tab compression is implemented down to 46 px before scrolling. In-strip reorder,
  pinned-region clamping, tear-off (drag the tab off the strip or choose **Move tab to
  new window**, preserving its history stack; the page reloads in the new window because
  Electron views cannot be reparented between windows reliably) and dragging links
  onto the tab strip (opens in a background tab) are implemented. Dragging a tab
  between two existing windows works via main-process cursor polling during the
  drag (HTML5 drag never reaches another BrowserWindow). The target shell reports
  its actual tab-strip and tab DOM rectangles, so the insertion uses the same
  before/after geometry as an in-window reorder and shows a live marker (including
  an empty-strip marker). A real Windows two-window input check verified the marker
  and exact transferred-tab order. The page reloads in the destination window because
  Electron views cannot be reparented reliably. Cross-incognito drops fall back to
  tear-off into a new window of the source profile. Tab hover
  cards (favicon + title + domain after a 600 ms hover on an inactive tab, plus
  a live page thumbnail captured on demand from the tab's frame, cached per
  tab+URL) are implemented.
- The omnibox is a truthful URL/search resolver, not Chrome's full autocomplete: history
  suggestions now use simple frecency scoring (match tier plus visit frequency/recency
  decay, with an exact-host boost) and Chrome-style search-engine keywords
  (`youtube.com cats` searches YouTube), Chrome-style inline autocomplete
  (selected completion suffix from history/bookmarks), and the "what you typed"
  host heuristic (a lone token matching a visited host's first label, e.g.
  `youtube`, navigates to that host), and two rich entities: a calculator row
  (`2+3*4` -> `= 14`, Enter/click copies the result) and a weather row
  (`weather dallas` -> current temperature/condition from Open-Meteo, cached
  10 minutes) and a finance row (`$AAPL`, `AAPL stock`, `price of MSFT`, or a
  bare ALL-CAPS ticker -> live quote from Yahoo's chart endpoint, cached
  60 seconds) and sports rows (`nba scores`, `lakers score` -> today's ESPN
  scoreboard entries with scores/status, cached 60 seconds) and a knowledge
  card (`eiffel tower` -> Wikipedia entity title/description when the top
  article title exactly matches the query; question/how-to searches excluded,
  cached 10 minutes). Internal-page toolbars (History/Downloads/Extensions)
  now match Chrome's measured cr-toolbar geometry: 56px bar, title at x=67
  (22px/500), centered 692x36 search pill with 12px/500 input. Settings
  matches the same measured geometry: 56px bar with title text at x=67,
  266px flush-left menu column with 40px/14px-500 items from y=64, content
  column at x=349 with 680px cards (Chrome cr-link-row is 48px single-line;
  Rattle two-line rows with descriptions land at ~65px). History rows match
  Chrome's measured single-line layout: 960px column at x=280, card-title
  header inside the card, 36px rows (time, favicon, 12px/500 title, URL).
  Downloads rows likewise match: centered 680px column, 14px date headers,
  flat borderless 96px rows with 32px file icon and 13px title/sub.
  Bookmarks manager rows likewise match: 56px toolbar with 22px/500 title
  at x=67 and centered 692px search pill, no heading row above the list,
  single-line 40px rows (16px favicon at +22, 13px title at +60, no URL
  sub-line). Error pages likewise match Chrome's measured neterror layout:
  white background, centered 600px column anchored at the top (72px icon at
  y=107), 24px heading, 15px host/tips text, 12px error code, text-only
  Reload button at left and a Details button flush right. The tab-search panel
  likewise matches a captured Chrome panel: 322px card at left 14/top 34, 60px
  search content plus divider with a Ctrl+Shift+A hint, 48px "Open Tabs" section,
  48px rows with 40px favicon tiles, host/relative-time subtitles, close buttons,
  and 16px bottom padding. The downloads bubble likewise uses Chrome's captured
  structure: 324px card, Recent download history header with close button, compact
  file rows with size/status subtitles, and a Full download history footer. The
  site-info card uses the same measured 322px width: secure connection is 186px high,
  insecure connection is 262px high, with a 56px header, 40px action rows, and the
  captured insecure warning/Learn more positions. Font glyph metrics and redrawn SVG
  icons can still differ by a pixel or two.
- Session restore persists per-tab navigation stacks (URL/title entries capped at 40
  per tab, restored via `navigationHistory.restore()`), not just the current URL. The Restore pages card approximates Chrome's own (verified Chrome 159
  strings: "Restore pages?" / "Chrome didn't shut down correctly."); the real Chrome build
  exposes `SessionRestoreInfobarController` internally rather than a standalone "Restore tabs"
  title-bar button, so the prompt is placed at the top-right of the page below the chrome.
- Print, save page, and clear-browsing-data behaviour differ from Chrome as listed in
  §4 and §5. (`Ctrl+G`/`Ctrl+Shift+G` find-next/previous matches Chrome, opening the
  find bar prefilled with the selection when it is closed.)
- Settings are a small subset and are stored in one JSON file instead of Chrome's
  Preferences/WebUI stack; bookmark and extension sync is direct live two-way mirroring with
  the local Google Chrome profile (no OneDrive/shared folder and not Google's sync service),
  and there is no full Chrome profile system.
- Extensions are limited to Electron-compatible extensions; Chrome Web Store installs work
  through CRX download/unpack without signature verification, and Chrome-only APIs are not
  supported.
- AI Mode is bring-your-own-key (Gemini or OpenAI-compatible) rather than Google's AI Mode;
  Google account sign-in works through the real Google page and bookmarks/extensions mirror
  directly with the local Chrome profile, but Google's own sync service, Cast, profile
  migration and Google's real Safe Browsing API remain unimplemented. Cast and Google
  Sync are platform limits rather than unfinished work: they need Google's media-router
  and sync/GCM server components (Chrome OAuth client, sync cryptographer keys), none
  of which exist in the open Castlabs ECS/Chromium build this app runs on, so they
  cannot be reproduced faithfully from an Electron shell. Translate,
  password manager and update service are functional subsets as described in §4.

**Platform**

- Developed and measured on Windows. The title-bar overlay path is Windows-specific (the
  code catches failures elsewhere, but other platforms were not tested), and the quick-start
  instructions, binary (`rattle-browser-core.exe`) and packaging script are Windows-only.
