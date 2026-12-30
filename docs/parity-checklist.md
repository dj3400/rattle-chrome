# Rattle Chrome - Chrome 1:1 Parity Checklist

Status legend (same as `docs/chrome-ui-reverse-engineering.md`):

- **Implemented** - works as described, covered by tests where noted.
- **Implemented with differences** - present and usable, but a deliberate simplification.
- **Approximation** - present and usable but simpler or visibly different from Chrome.
- **Not implemented** - absent from the product.

## UI feature matrix (condensed from `docs/chrome-ui-reverse-engineering.md` section 4)

| Area | Status | Details |
|---|---|---|
| Window frame, caption buttons | Implemented (Windows) | Native Windows caption buttons via Electron `titleBarOverlay` in the tab-strip color; 40 px strip. No custom rounded corners or Mica. |
| Tab strip visuals | Implemented | Measured colors, 240x34 px tabs, active tab in toolbar color with 9 px top radius, hover states, favicons, loading ring, close button, audio indicator. |
| Tab management | Implemented with differences | New, close, activate, drag reorder, pin/unpin (context menu), mute/unmute, duplicate, close others, close to the right, reopen closed (up to 25), tab-search popover. Unpinned tabs compress from 240 px to 46 px before the strip scrolls; tab-strip editing is not implemented. Dragging a tab off the strip tears it off into a new window, preserving its history stack. |
| Overflow / tab scrolling | Implemented with gaps | Tabs compress to a 46px floor (pinned stay 48px), then the strip scrolls horizontally: mouse-wheel over the strip scrolls it, the active tab is kept in view on activation, and the tab-search button lists all tabs. Cross-window drops use the target strip's actual DOM rectangles with live before/after or empty-strip indicators. Gap: Chrome's edge scroll buttons/fade masks are not reproduced.
| Drag to pin / drag out of window | Implemented with differences | Pinning is available via the tab context menu (not by dragging onto the pinned region); dragging a tab off the strip tears it off into a new window. Same-profile cross-window drops insert at the measured tab position; cross-incognito drops fall back to tear-off. |
| Incognito windows | Implemented | Ctrl+Shift+N, separate in-memory partition, dark Incognito chrome, no history/session persistence; downloads are still written to disk. |
| Omnibox resolution | Implemented | Rattle-dialect core binary verified asynchronously against a parity-tested JS twin; URL / search / internal-page classification, scheme defaulting, UTF-8 percent encoding. |
| Omnibox suggestions | Implemented with differences | Rich entities (calculator result, weather card), URL suggestions, search suggestions (typed search row first, then Google Suggest merged in), local history and bookmarks ranked together (match tier + frecency, dedup, 10-row cap); arrow/Tab/Enter/Escape navigation. No site chips or history thumbnails. |
| Omnibox security chip | Implemented with gaps | Icon varies by scheme; site-info panel has working sub-views: certificate viewer (real TLS handshake to the origin: issued-to/by, validity window with expired/not-yet-valid badge, SANs, SHA-256 fingerprint, protocol, chain trust), cookies dialog (list + per-cookie remove + delete-all via the tab session), and per-site permission controls (Camera/Microphone/Notifications/Location/Clipboard/Screen sharing, Ask/Allow/Block) backed by persisted store.data.sitePermissions that the real permission handlers consult. Gap: the certificate is fetched with a fresh TLS connection from main (not Chromium's negotiated connection object), so a MITM/proxy-presented cert could differ from what Chromium validated. |
| AI Mode | Implemented (bring-your-own-key AI) | Chip inside the focused New Tab omnibox; More tools -> AI Mode opens the AI Mode page. No separate Ask Gemini title-bar pill. |
| Media controls | Implemented | Toolbar media button appears only while a tab is playing; bubble lists playing tabs with mute/pause/switch. Autoplay follows Chrome media-engagement policy. |
| Autoplay / new tabs | Implemented | Background media tabs stay paused until activated (engaged origins resume); unfamiliar origins and Incognito stay blocked until a gesture. |
| Profile pill / sign-in | Implemented (sign-in + direct Chrome profile sync + user-authorized import) | Real Google sign-in flow; account detection; Settings -> You and Google has Chrome bookmark/extension sync ("Sync now") and a one-time Import from Google Chrome panel (bookmarks, history, reading list when stored locally, homepage/search/startup settings, extensions; passwords only with a separate explicit opt-in, decrypted locally via DPAPI into the vault; app-bound v20 passwords are reported, not forced). Reads use snapshot copies — the Chrome profile is never modified (bookmark write-back is a separate default-off toggle). Profile switching, OneDrive sync and Google's proprietary cross-device sync service are not implemented. |
| Toolbar controls | Implemented | Back, forward, reload/stop, bookmark star, zoom chip reset, downloads badge; correct enable/disable states. |
| Main menu | Approximation | Three-dot menu with profile row, New tab/window/Incognito, History/Downloads/Bookmarks and lists/Extensions submenus, zoom row, Print, Cast-save-share, More tools, Edit, Help, Settings, Exit. |
| Page context menu | Approximation | Open link in new tab/window, copy link, edit roles, copy / search Google for selection, back/forward/reload, Save as, Print, View page source, Inspect; on images: open image in new tab, copy image address, "Search image with Google Lens". Media entries (open/save/copy address, show/hide controls, loop, picture-in-picture, mute) appear on video/audio; cast entries require the proprietary Cast protocol. |
| Bookmark bar | Implemented | 34 px bar, chips with favicons, middle-click to open in background tab, chip context menu (open in new tab/window, remove), toggle with Ctrl+Shift+B and in Settings. |
| Bookmarks manager | Implemented with differences | List, search, add, edit, delete; folder tree sidebar (Bookmarks bar / Other bookmarks / Mobile bookmarks, with subfolders and counts); live mirroring with an installed Google Chrome profile. HTML export/import via the manager header (Netscape format, core-synced on import). No reading list panel here (reading list lives in the side panel). |
| History | Implemented with gaps | Day-grouped list, search, delete entry, clear all, plus a "Recently closed" section (per-window closed-tab stack, persisted with the session, restore/remove actions) as the local equivalent of Chrome's recent-tabs surfaces. "Tabs from other devices" needs Google's proprietary cross-device sync service and is not reproduced. |
| Downloads | Implemented with gaps | Real Chromium downloads; bubble and chrome://downloads with progress, pause/resume/cancel, open, show in folder, remove, clear, and drag-out of completed files to Explorer/desktop (native drag via webContents.startDrag). Executable file types are quarantined with Keep/Discard. |
| Settings | Implemented with gaps | Same top-level categories as installed Chrome 159 (You and Google, Autofill and passwords, Privacy and security, Performance, AI innovations, Appearance, Search engine, Default browser, On startup, Languages, Downloads, Accessibility, System, Reset settings, Extensions, About), verified against a live Chrome 159 instance on a throwaway profile. Every visible control is wired to store/main behavior (settings audit: no dead keys). Autofill: address profiles + encrypted payment vault with real fill (CVC never stored/filled). Accessibility: reduce-motion CSS + default zoom. AI innovations: feature toggle gating AI mode/chat + provider info. Gaps: Chrome-only services (Live Caption, Gemini device features, Google Translate UI) are not reproduced; print preview is a scoped in-app flow, not Chrome's full print UI. |
| New Tab page | Approximation | Logo, white search field (Mic/Lens only focus it), shortcuts (editable), Add shortcut dialog, Gmail/Images links, Google apps grid, Customize Chrome button, working Lens button (opens Google Lens; lands on its google.com upload redirect) and voice search (platform SpeechRecognition with interim results + listening state; when this Chromium build lacks Google's recognition service key it says so plainly instead of failing silently). No Discover feed, doodles or real sign-in. |
| Internal page URLs | Approximation | chrome://newtab/, history, downloads, bookmarks, settings, extensions, password-manager, ai-mode, safe-browsing, version are served from rattle://<page>/ and displayed as chrome://<page>/. Unknown hosts show a "This page isn't available" page. |
| Extensions | Implemented with limits | List, toggle, remove, load unpacked, install from Web Store link/ID. CRX signatures not verified; APIs limited to Electron support. Store extensions restored at startup. |
| Translate | Implemented with limits | Pick one of 12 languages, translate visible text nodes (up to 80 per pass) via translate.googleapis.com; "Show original" restores. No full-page detection/offer bar, shadow DOM or iframe translation. |
| Password Manager | Implemented with limits | Add/edit/delete/search, reveal/copy, OS-encryption status. No generator, breach check, autofill or import. |
| AI Mode | Implemented with limits | Bring-your-own-key chat (Gemini or OpenAI-compatible); encrypted key storage, suggestions, chat bubbles, per-tab conversation. Not Google's AI Mode service. |
| Safe Browsing | Implemented with limits | Local blocklist from <userData>/threat-list.json + OpenPhish feed refresh; pre-load warning page. Not Google's Safe Browsing API. |
| Update service | Implemented with limits | chrome://version/ checks a JSON update feed (settings.updateFeed or RATTLE_UPDATE_FEED), downloads installer with optional SHA-256. No hosted update server. |
| Google Lens | Approximation | Page context menu on an image opens https://lens.google.com/uploadbyurl?url=<image>. No in-browser Lens crop/selection UI or results panel. |
| Find in page | Implemented | Live match count, next/previous, Enter/Shift+Enter/F3, Ctrl+G / Ctrl+Shift+G, Escape; cleared on navigation. |
| Spell check | Implemented with gaps | Chromium hunspell underlines misspellings in text fields; right-click offers corrections (applied via replaceMisspelling). Settings > Languages toggle and preferred language drive per-session webPreferences and setSpellCheckerLanguages. Nine hunspell dictionaries are bundled (with their licenses) and seeded into the profile's Dictionaries/Hunspell folders at runtime, because this build's default CDN dictionary download never fires. Verified end-to-end (default-on squiggles, spellcheck="false" control clean, toggle-off clean, persisted off across relaunch). Gaps: this Chromium build does not draw spellcheck markers inside <textarea> elements (single-line inputs and contenteditable are verified working, including right-click suggestions); languages with no dictionary in this build (ja, zh-CN, ar) fall back to en-US. |
| Save page as | Implemented with gaps | Ctrl+S opens an in-tab save dialog (rattle://save-page/) with Chrome's format chooser — Webpage Complete (HTMLComplete + resources), Webpage Single File (MHTML), HTML Only — using native webContents.savePage from a hidden rendering window; filename defaults from the page title; Cancel returns to the page. Gap: the page is reloaded in the hidden window (live interaction state not carried over), same trade-off as print preview. |
| Print | Implemented with gaps | Ctrl+P opens an in-tab print preview (rattle://print/) like Chrome: destination (real Windows printers enumerated + Save as PDF), page ranges, copies, orientation, paper size (Letter/A4), color/B-W, margin presets, background graphics. Preview/PDF generated from the source page in a hidden rendering window; Cancel returns to the page. Gaps: page is reloaded in the hidden window (live interaction state such as typed form values is not carried over), header/footer text and duplex/staple options are not exposed, and recent-destination history is not kept. |
| View source | Implemented | Ctrl+U / context menu open view-source:<url> in a new tab (Chromium's own source viewer; verified live against example.com). |
| DevTools | Implemented (docked) | F12 / Ctrl+Shift+I / Ctrl+Shift+J / Ctrl+Shift+C / Inspect open DevTools docked to the bottom of the page, bound to the active tab; the strip is removed when that tab is left, closed or discarded. |
| Error pages | Implemented with differences | Per-error copy for ERR_INTERNET_DISCONNECTED, ERR_NAME_NOT_RESOLVED, ERR_CONNECTION_REFUSED, ERR_TIMED_OUT, ERR_CONNECTION_CLOSED, ERR_EMPTY_RESPONSE, ERR_CERT/ERR_SSL, ERR_RENDERER_GONE, ERR_ABORTED, ERR_FILE_NOT_FOUND, ERR_UNSAFE_PORT, plus a generic fallback. Certificate errors show a Chrome-style interstitial with Advanced/Proceed. |
| Zoom | Implemented | Per-site zoom 25 %-500 % via Ctrl+ -/0, Ctrl+wheel and zoom chip; persisted per origin; Incognito in-memory. |
| Theme | Implemented | Light, dark, system, applied to chrome, internal pages and native title-bar overlay. |
| Session restore | Implemented | Default startup opens a single New Tab; Restore pages? prompt restores up to 24 tabs; closed-tab stack restored. Per-tab back/forward history not restored. |

## Explicitly not implemented (cannot be reproduced in this architecture)

These require Google proprietary services or Chromium components that are not available in the Castlabs ECS / Electron runtime:

- Cast device discovery/streaming (Chrome Cast protocol).
- Chrome's in-window print preview (print uses the OS print dialog).
- Full Chrome profile migration (settings/passwords beyond the documented subset); profile switching.
- Cross-device sync: "Tabs from other devices", "Send to your devices", "Reading list" menu entries, OneDrive sync.
- Tab-strip editing (edge dragging/reordering gestures).
- Manual export; reading list UI.
- Per-site permission controls, cookies dialog, certificate viewer.
- Full Chrome settings set (autofill, passwords, privacy sandbox, languages, default browser, site settings).
- Omnibox rich suggestions, site chips, history thumbnails; New Tab Discover feed, doodles.
- Per-error pages.
- Save page as format chooser.
- Google's Safe Browsing API; hosted update server.
- In-browser Google Lens crop/selection UI.
- CRX signature verification for Web Store installs.
- Drag-out of downloads.

Rattle-specific functionality that is preserved: Rattle omnibox resolver, ad blocking (DNR + blocklists), AI Mode, password vault, translation, existing optimizations.
