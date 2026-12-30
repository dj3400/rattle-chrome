# Rattle Chrome — progress report (2026-12-30)

Status at this report: the current update is finished and pushed to
`origin/main` (`https://github.com/dj3400/rattle-chrome.git`). Since the
previous version of this report: the Task Manager page, the main-menu Edit
submenu completion, the in-browser Google Lens crop page, and registration
of print/save-page/lens in the Rattle-owned internal-host table all shipped
and were probe-verified. The currently running Rattle Chrome instance was
not closed or disturbed, the installed Google Chrome profile was never
modified, and unrelated untracked files in the workspace (timer files,
`tools/`) were deliberately excluded from git.

## Foundation: genuine Rattle ownership (done)

- The Windows Rattle toolchain compiles the browser core natively; binary
  protocol v2 (`browser-slice`) is the authority for tab ids/existence, window
  membership and activation (including close-successor choice), navigation
  stacks/index/loading, titles, and the bookmark/history sets.
- Main consumes authoritative Rattle state; rendering and persistence are
  adapters. The old JavaScript mirror was deleted — there is no duplicated
  ownership or mirror-sync layer.
- Multi-window sessions and session restore are preserved across the core.
- Core-crash recovery is implemented and probe-verified: the client `onExit`
  hook resets the id pool, the restarted core is re-seeded from the store
  (tab history stacks included), and JS tab ids are preserved. Failure stays
  loud/degraded rather than silently forking state.

## Chrome-compatibility work completed

- **Migration from installed Chrome 159** (`159.0.8154.113`): snapshot-only,
  read-only reads (including SQLite sidecars); history merge/dedupe capped at
  5000; bookmarks/folders; reading list when locally stored (none in this
  profile); passwords only with separate explicit consent via DPAPI into the
  encrypted vault (v20 app-bound entries counted and reported, not decrypted);
  write-back to Chrome off by default. Live Chrome databases are never copied
  or opened writable.
- **Settings parity**: all 48 audit-verified controls functional; dead keys
  removed; AI innovations section gated by `aiEnabled`; accessibility
  (reduce-motion, default zoom).
- **Autofill**: address profiles and a payment vault (`safeStorage`-encrypted,
  Luhn-checked, masked-only listing; CVC never accepted, stored, or filled).
- **Print preview**: same-tab `rattle://print/` with real printers, Save as
  PDF, ranges/copies/orientation/paper/color/margins/background.
- **Save page**: Chrome-style dialog with Complete/Single/HTML-Only formats
  via native `savePage`.
- **Site information**: certificate viewer (real TLS handshake), cookies
  view/remove, persisted per-site permissions consulted by the real handlers.
- **History**: Recently closed section with restore/remove from the persisted
  closed-tab stack.
- **New Tab voice/Lens**: real `SpeechRecognition` voice search and a Lens
  button opening Google Lens.
- **Omnibox / reading list**: local + remote Google Suggest rows, Enter-to-
  navigate, reading-list round-trips.
- **Tab strip**: mouse-wheel horizontal scrolling under overflow.
- **Downloads**: drag-out of completed downloads (`startDrag`).
- **Spellcheck parity**: bundled hunspell dictionaries (bundled because this
  Castlabs/Electron build's CDN dictionary download never fires), seeded into
  both profile bases and both folder layouts; Settings toggle and language
  wired; context-menu suggestions fill correctly. Verified by probe: default-
  on underlines misspellings, `spellcheck="false"` control stays clean,
  toggle-off stays off across relaunch. Known gap: this Chromium build does
  not draw spellcheck markers inside `<textarea>` (works in input and
  contenteditable); documented, not faked.
- **Bookmarks export/import** (Netscape HTML), verified round-trip.
- **Task Manager**: `chrome://task-manager/` (More tools menu) lists
  Chromium processes from `app.getAppMetrics()` with tab titles matched by
  OS pid, CPU %, select + Refresh, and End process for tab renderers only
  (the browser process is never endable; ending a tab shows
  `ERR_RENDERER_GONE` and the browser survives). Memory comes from the OS
  working set (`tasklist`) merged by pid — Electron's own metrics report
  0 KB in this build — async-cached (5 s TTL) and restricted to this app's
  own executable. The page updates live from main broadcasts.
- **Main-menu Edit submenu**: Undo/Redo/Delete added (Delete via synthetic
  Delete key event), completing the submenu alongside Cut/Copy/Paste/
  Select all.
- **Google Lens crop page**: image context menu "Search image with Google
  Lens" opens a same-tab `rattle://lens/` page — drag a selection rectangle
  over the image (whole-image default, Esc/click resets), Search opens
  Google Lens `uploadbyurl` in a new tab, Back returns to the source page.
  The crop rectangle is selection UI only: the full image URL is sent to
  Google Lens (no cropped re-upload, no results panel), and the page says
  so. The stored image URL is validated (http(s) + same-origin allowlist)
  before use in `lens.info`/`lens.search`.
- **Internal-host table completed**: `print`, `save-page`, and `lens` are now
  registered in the Rattle core resolver (`core.rs`, 14 → 17 hosts), the JS
  twin (`url.js`), and the regenerated `lib.rt`, with the genuine Rattle
  binary rebuilt. `chrome://print/`, `chrome://save-page/`, and
  `chrome://lens/` resolve through the same Rattle-owned table (expired-
  state pages when no source is stored).

## Performance / packaging

- Reproducible benchmarks in `docs/benchmarks.md`: Rattle shell ~303 ms to
  target / ~461 ms ready, tab-create median 20 ms, idle RSS ~620 MB vs
  Chrome 159 ~589 MB (with stated caveats; the earlier 185× claim is retired).
- A packaged candidate was rebuilt at current HEAD into the separate
  `chrome-clone/dist-verify/` directory (338 MB after pruning 54 locale
  packs, ~48 MB) via the `@electron/packager` Node API mirroring the
  `package` script, with `browser_slice.exe`, `rattle-browser-core.exe`,
  and the genuine `rattle-browser-core.rattle.exe` bundled as extra
  resources. The running `dist/` install was not touched (its exe timestamp
  is unchanged). The packaged build was probe-verified end-to-end: shell
  loads from `app.asar`, tabs create against a local host,
  `chrome://task-manager/` lists processes, and `chrome://lens/` resolves
  through the rebuilt 17-host Rattle table (expired state with no stored
  image).

## Verification

- Re-run for this report: `npm test` in `chrome-clone/` — **225/225 pass**,
  including end-to-end tests against the real compiled Rattle binaries
  (allocation, close-successor, history seeding, resolver parity between JS,
  Rust, and genuine Rattle builds).
- `npm run smoke` — **118/118 pass** (re-run at the final hosts commit).
- Per-feature CDP probes (spellcheck, print, save-page, site-info,
  recently-closed, New Tab tools, tab overflow, core restart, packaged
  candidate, task-manager, lens) all reported ALL PASS at their respective
  commits. The Lens probe invokes the real native menu item via UI
  Automation, draws a crop rectangle on the in-tab page, and verifies the
  Google Lens navigation and the return-to-source Back behavior against
  the rebuilt Rattle core.

## Not done / external blockers (honest list)

- **Discord live acceptance** (voice/camera/screen-share/window/tab/audio/
  stop-restart): the consent picker is implemented and tested headlessly,
  but live acceptance needs the user's real Discord session. Not faked.
- **Production install + VMP signing**: the rebuilt candidate in
  `dist-verify/` is probe-verified but unsigned. Replacing the running
  `dist/` install and re-signing require a user-directed app quit and the
  vendor signing result — not claimed as done.
- **Proprietary Google services** (account sync backend, Cast discovery,
  Google AI Mode grounding, Safe Browsing API) are not reproduced and not
  faked; local equivalents or honest UI notes are used instead.
- **Linux/WSL2 Rattle toolchain** remains broken; Windows is the working path.
- Chrome `v20` app-bound passwords cannot be decrypted outside Chrome.

## Remaining work (external or user-directed)

- **Discord live acceptance** and **production install + VMP signing** (see
  blockers above) — these need the user/vendor, not more code here.
- Everything else in the parity checklist marked "Approximation" is either
  proprietary-Google-service-bound (New Tab Discover feed, doodles, real
  sign-in internals, Cast) or documented with-gaps behavior (print/save-page
  hidden-window reload trade-off, spellcheck `<textarea>` markers). No
  further in-scope code items are queued; new work should come from a fresh
  side-by-side pass against installed Chrome 159.

## Recent commits

- `8dc6303` Register print/save-page/lens in Rattle internal-host table
- `84125d8` In-browser Google Lens crop page (`rattle://lens/`)
- `5f2bbb1` Task Manager memory: OS working-set via tasklist merged by pid
- `7e29940` Task Manager page + Edit submenu Undo/Redo/Delete
- `90283fe` Progress report 2026-12-30 (previous version)
- `0416d2e` Spellcheck parity (bundled dictionaries, Settings wiring)
- `cd81164` Tab strip wheel scrolling
- `37bcf5e` New Tab Lens and voice search
- `64114c3` History Recently closed
- `cff29ad` Site info deepening
- `8d83cb7` Save page dialog
- `40d79e4` 1.0 delivery report + roadmap status
- `5a7be78` Benchmarks vs Chrome 159
