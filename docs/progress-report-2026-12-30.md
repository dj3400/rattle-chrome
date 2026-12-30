# Rattle Chrome — progress report (2026-12-30)

Status at this report: implementation paused at the user's request. The code
commits below were already pushed to `origin/main`
(`https://github.com/dj3400/rattle-chrome.git`); this report is the only file
added by the report commit itself. The currently running Rattle Chrome
instance was not closed or disturbed, the installed Google Chrome profile was
never modified, and unrelated untracked files in the workspace (timer files,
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

## Performance / packaging

- Reproducible benchmarks in `docs/benchmarks.md`: Rattle shell ~303 ms to
  target / ~461 ms ready, tab-create median 20 ms, idle RSS ~620 MB vs
  Chrome 159 ~589 MB (with stated caveats; the earlier 185× claim is retired).
- A packaged candidate was built into the separate `chrome-clone/dist-verify/`
  directory and probe-verified; the running `dist/` install was not touched.
  Locale pruning removed ~48 MB.

## Verification

- Re-run for this report: `npm test` in `chrome-clone/` — **225/225 pass**,
  including end-to-end tests against the real compiled Rattle binaries
  (allocation, close-successor, history seeding, resolver parity between JS,
  Rust, and genuine Rattle builds).
- `npm run smoke` — **118/118 pass** at the spellcheck commit.
- Per-feature CDP probes (spellcheck, print, save-page, site-info,
  recently-closed, New Tab tools, tab overflow, core restart, packaged
  candidate) all reported ALL PASS at their respective commits.

## Not done / external blockers (honest list)

- **Discord live acceptance** (voice/camera/screen-share/window/tab/audio/
  stop-restart): the consent picker is implemented and tested headlessly,
  but live acceptance needs the user's real Discord session. Not faked.
- **Production repackage + VMP signing**: the candidate in `dist-verify/` is
  unsigned. Replacing the running `dist/` install and re-signing require a
  user-directed app quit and the vendor signing result — not claimed as done.
- **Proprietary Google services** (account sync backend, Cast discovery,
  Google AI Mode grounding, Safe Browsing API) are not reproduced and not
  faked; local equivalents or honest UI notes are used instead.
- **Linux/WSL2 Rattle toolchain** remains broken; Windows is the working path.
- Chrome `v20` app-bound passwords cannot be decrypted outside Chrome.

## Next planned (not yet implemented)

- A `chrome://task-manager/` page backed by `app.getAppMetrics()` (process
  list with PID/CPU/memory, End-process for tab renderers), registered in
  both the Rattle core resolver (genuine Rattle + Rust twin + JS twin) and
  the main menu's More tools submenu.
- Main-menu Edit submenu completion with Undo/Redo/Delete (main already
  supports undo/redo; Delete needs a synthetic key event).

## Recent commits

- `0416d2e` Spellcheck parity (bundled dictionaries, Settings wiring)
- `cd81164` Tab strip wheel scrolling
- `37bcf5e` New Tab Lens and voice search
- `64114c3` History Recently closed
- `cff29ad` Site info deepening
- `8d83cb7` Save page dialog
- `40d79e4` 1.0 delivery report + roadmap status
- `5a7be78` Benchmarks vs Chrome 159
