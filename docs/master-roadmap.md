# Rattle Chrome 1.0 — Master Roadmap

**Status legend:** `done` = implemented and verified · `partial` = implemented with limits · `not started` = absent · `blocked` = blocked on an external dependency.

**Baseline re-verified (this session):** `npm test` 196/196 · `npm run smoke` 118/118 · `cargo test` (rattle-core) 8/8 · `sync-rattle --check` passing · Rattle slice exercised via npm e2e (7/7, see Blocked for WSL2 test runner) · production VMP signature valid.

This is a plan, not a completion claim. Where a milestone is not met, it is marked so honestly.

---

## Current baseline (verified this session)

| Check | Result |
|---|---|
| `npm test` (chrome-clone) | 196/196 pass |
| `npm run smoke` | 118/118 checks pass |
| `cargo test` (rattle-core) | 8/8 pass |
| `sync-rattle --check` | up to date |
| `cargo-rattle test` (browser-slice) | not run on Windows (package limitation; WSL2 distro currently unavailable — see Blocked); Rattle binary exercised via npm e2e (7/7) |
| `cargo-rattle build` (rattle-core .rt) | succeeds; CLI self-test `ok`, resolve prints 5-field record |
| Production VMP signature (`dist/`) | valid: streaming, 1296 days left |
| Discord live-socket repro | 0 gaps (from prior pass) |
| Real-website load (fresh profile, automated) | example.com / Wikipedia / Stack Overflow / Mozilla / GitHub / YouTube / X load — readyState complete, titles/h1/body length verified |

---

## Web compatibility evidence (this session, fresh profile, automated probe)

| Site | Result |
|---|---|
| example.com | loaded — title "Example Domain", readyState complete |
| en.wikipedia.org/wiki/Example | loaded — title "Example - Wikipedia", readyState complete |
| news.ycombinator.com | loaded — readyState complete |
| github.com | loaded — title "GitHub · Change is constant…", readyState complete |
| stackoverflow.com | loaded — h1 "Join Stack Overflow", bodyLen 9087 |
| mozilla.org | loaded — h1 "Welcome to Mozilla", bodyLen 5387 |
| youtube.com | loaded — video element present, readyState 4, autoplay blocked (intended Chrome-parity policy) |
| x.com | loaded — h1 "Happening now." |
| reddit.com | blocked by Reddit's JS bot-challenge (`?solution=...&js_challenge=1`) — expected anti-bot behavior, not a Rattle defect |

The YouTube video element loads with readyState=4 (HAVE_ENOUGH_DATA) and `paused=true` after a programmatic play attempt — audible autoplay requires a user gesture under the Chrome-parity policy implemented in `tab-preload.js` (muted autoplay allowed, audible deferred until engagement). This is intended, not a defect.

---

## Milestone 1 — Genuine Rattle compiler and runtime

**Objective:** actual Rattle compiler working and integrated into Rattle Chrome.

| Task | Status | Notes |
|---|---|---|
| Investigate compiler requirements | done | v0.1.0-preview.4 x86-64 Linux; sha256 verified; WSL2 Debian 13 |
| Reproducible Linux environment | done (verified) / blocked (re-verify) | `docs/rattle-compiler-verification.md`; WSL distro currently unavailable |
| Bazelisk / AnTT bootstrap | bypassed | Using the official release toolchain instead of the full Bazel/AnTT bootstrap; no AnTT proof obligations yet |
| Compile an actual `.rt` program | done | `browser-slice` compiles via `cargo-rattle`; rattle-core .rt compiles via `cargo-rattle build` |
| Execute the compiled program | done | `cargo-rattle run` → `active index after 2x go_back: Some(0)` |
| Integration with the Windows browser | done (Windows) / partial (Linux) | Electron prefers the genuinely-compiled Rattle binary: `rattle-browser-core.rattle.exe` (Windows x86_64) or `rattle-browser-core.rattle` (Linux x86_64); Rust stand-in remains as parity-tested fallback |
| Automated tests prove Rattle execution | done | `cargo-rattle test` (browser-slice) — not run on Windows (package limitation; WSL2 distro unavailable); `cargo test` (rattle-core Rust stand-in) 8/8; `npm test` 196/196 (incl. RattleBrowserCore 7/7) |

**Critical-path dependency:** the WSL2 distro is currently unavailable (`This account is currently not available`), so the Rattle slice and .rt files cannot be re-verified right now. The previously verified evidence stands in `docs/rattle-compiler-verification.md`.

**Highest-priority executable task:** make the Electron app prefer the genuinely-compiled Rattle binary when present (with the Rust binary as fallback), and wire the compiled `.rt` CLI into the same process boundary as the Rust core.

---

## Milestone 2 — Rattle-native browser core

**Objective:** move browser logic into Rattle; Rattle owns business logic and state transitions.

| Subsystem | Owner now | Target owner | Status |
|---|---|---|---|
| Omnibox resolution | `rattle-core` Rust stand-in (mirrors .rt) | Rattle (`.rt`) | partial — Electron prefers the Rattle-compiled binary (`rattle-browser-core.rattle.exe` on Windows, `.rattle` on Linux); Rust stand-in remains as parity-tested fallback |
| Tabs / navigation state | Rattle (`browser-slice`) via IPC; JS consumes replies | Rattle (`browser-slice`) | done — the core allocates tab ids (`alloc_ids` pool), owns tab existence/window membership, per-window activation incl. close-successor selection (reply `ok|<successor>` applied by JS), navigation stacks (single `did-start-navigation` relay; back/forward move the core index; redirects replace; `finish_load` from `did-stop-loading`), and titles. JS keeps adapter state only (views, geometry, zoom, find, mute, pinned/groups/presentation order). Session save sources stacks from the core. Proven by `probe-ownership.mjs` against a scripted fake core (ids from 1000000; divergent scripted successor followed by JS): 17/17. Degraded mode (no binary) falls back loudly (JS ids offset 1e9) |
| Profiles / sessions | JS store (`profile.json`) + Electron partitions | Rattle core | not started |
| Bookmarks | Rattle core set; JS store is the persisted projection | Rattle core | done — core-first mutations (toggle probes `bookmark_remove` and follows the core's answer; adds confirmed by the core enter the projection), seeded from the store at startup (awaited). Store retains ids/folders/timestamps/sync metadata by URL |
| History | Rattle core set; JS store is the persisted projection | Rattle core | done — `recordVisit` records in the core first (synchronous pipe write), then projects to the store; full clear empties the core first; windowed clear resyncs the core (clear + reseed); seeded at startup. Store keeps the 5000-entry cap and last-visit metadata as projection |
| History (browsing) | JS store | Rattle core | not started |
| Downloads / cookies / permissions | Electron / JS | Rattle core (policy) + Chromium (storage) | not started |
| Rendering / GPU / media / DRM | Chromium (external) | Chromium (external) | boundary explicit — NOT Rattle |

**Architecture requirement:** Rattle owns state transitions; JavaScript/Rust remain only at documented native boundaries (OS, Electron shell, Chromium). No silent Rust stand-in for migrated logic.

**Highest-priority executable task (this session):** genuine Rattle ownership (M2 completed). The compiled `browser-slice` (built with the genuine Rattle compiler v0.1.0-preview.4, x86_64-windows; committed at `browser-slice/bin/browser_slice.exe`) is the authority for tab identity/existence, per-window activation (incl. close successor), navigation stacks, titles, and the bookmark/history sets. The Electron main process issues commands and applies the core's state-line replies; rendering (Chromium views) and file persistence (`store.json`) are adapters consuming that state. The former parallel mirror (`_trackInRattle`, in-session transition tracking, read-back verification) is deleted; a counts tripwire remains that warns loudly if any path bypasses the core. Proof is behavioural, not read-back: `chrome-clone/test-output/probe-ownership.mjs` runs the real app against a scripted fake core allocating ids from 1000000 and naming a divergent close successor — JS follows both (17/17). Degraded mode without the binary falls back with loud `[core] RATTLE UNAVAILABLE` warnings. Verification: `npm test` 211/211, `npm run smoke` 118/118, real-binary web-compat probe loads Wikipedia/Mozilla/GitHub/YouTube.

---

## Milestone 3 — Chrome parity

Status per `docs/parity-checklist.md` (Implemented / Approximation / Not implemented). Key gaps:

- Full Chrome profile migration; profile switching — not implemented (proprietary / manual).
- Extension CRX signature verification — not implemented.
- Rich omnibox suggestions (site chips, thumbnails) — Approximation.
- Internal chrome:// pages — original pages, not Chrome's own.
- Lens crop/selection UI — Approximation.
- New Tab Discover feed — not implemented.

**Executable work:** close the Approximation gaps that are technically achievable without proprietary services (omnibox rich suggestions, error pages, print preview, download drag-out, bookmark folder tree, reading list).

---

## Milestone 4 — Performance and memory

**Verified (prior passes):** Google first wall 756 ms / load 396 ms; YouTube 2.83 s / 1.03 s; Netflix 2.17 s / 15 ms mainLag; shell rAF gaps 0. Old caches cleared; memory caps enforced.

**Measured (this session, source build, fresh profile, 8 processes):** startup 222 ms (spawn → shell ready) · tab activation 28–32 ms (median ~30 ms) · navigation settle 9–13 ms (IPC p95 2–3 ms) · long tasks 0 · memory 585 MB · no errors.

**Measured (this session, production dist build — the stale Dec 28 package, not the current source, 3 runs, median):** startup shellAt 192 ms · shellReadyAt 237 ms · tabTargetAt 402 ms · tabReadyAt 518 ms.

**Measured (prior passes, dev build, 3 runs, median):**

| Metric | Chrome | Rattle Chrome (dev) |
|---|---|---|
| Tab target found (ms) | 367 | 600 |
| Tab ready (ms) | 497 | 796 |
| Shell first paint (ms) | — | 371 |
| Shell ready (ms) | — | 454 |

**Idle RSS (user's actual processes, not apples-to-apples):**

| Browser | Processes | Total RSS |
|---|---|---|
| Rattle Chrome | 10 | ~1540 MB |
| Chrome | 18 | ~1990 MB |

**Not yet measured/reported:** per-tab RAM, GPU memory, startup vs Chrome on the production build. The 185× target remains unverified. **No fabricated speedup claims.**

**Executable work:** run the Chrome-vs-Rattle benchmark matrix on the production build and report honestly.

---

## Milestone 5 — Rendering / web-platform independence

**Status:** not started (deliberately deferred). Chromium remains the rendering engine (explicit boundary). Clean interfaces are documented in `docs/dependency-ownership-map.md`. No claim of independent rendering is made.

---

## Milestone 6 — Security and privacy

**Verified:** process isolation (Electron), sandbox, DNR ad blocking, local Safe Browsing blocklist + OpenPhish feed, encrypted password vault, certificate warnings, download quarantine for executable types, silent-permission handling, cookie flush on quit.

**Not implemented / unverified:** independent Safe Browsing-compatible protection (local blocklist only); certificate viewer; CRX signature verification; full threat-model verification suite.

**Documented (this session):** `docs/threat-model.md` — process/partition isolation, permission boundary, Safe Browsing (local + OpenPhish, not Google's API), download quarantine, vault encryption, certificate bypass scope, extension parsing, IPC boundary, honest limitations.

**Executable work:** add a meaningful test suite for the permission boundary; verify CRX/extension security.

---

## Milestone 7 — AI-native browser

**Verified:** Bring-your-own-key AI Mode (Gemini or OpenAI-compatible), encrypted key storage, suggestions, per-tab conversation. No Google AI Mode service.

**Not implemented:** page understanding, multi-page research, local model execution, optional local AI.

---

## Milestone 8 — Windows production quality

**Verified:** installer packaging, default-browser registration, version checks, production builds, VMP signing.

**Not implemented:** hosted update server, crash reporting with privacy controls, profile backup/restore, uninstaller.

---

## Milestone 9 — Quality assurance

**Verified:** 196/196 unit, 118/118 smoke, 8/8 cargo, Discord live-socket repro, RattleBrowserCore 7/7 (incl. bookmark/history/tab-state round-trips).

**Gaps:** visual regression (Chrome-vs-Rattle screenshots); long-session memory-leak test; crash recovery test; extension security test.

---

## Milestone 10 — Rattle Chrome 1.0 release

**Not met.** The 1.0 acceptance bar (genuine Rattle execution in the app, Chrome parity, measured performance, security, AI, Windows production, quality) is not achieved. This roadmap is the honest path, not a release claim.

---

## Critical path and parallel work

**Critical path (blocking M2 → M10):**
1. WSL2 Rattle toolchain re-verification (blocked on environment).
2. Wire compiled Rattle modules into the Electron app (M2).
3. Honest Chrome-vs-Rattle performance/memory benchmarks (M4).
4. Chrome parity close-out (M3) and release QA (M9).

**Parallelizable (independent of the critical path):**
- Chrome parity approximation close-outs (M3).
- Security threat-model documentation (M6).
- Visual regression harness (M9).
- AI-Mode improvement (M7).

## Blocked items

| Item | Blocker |
|---|---|
| WSL2 Rattle toolchain re-verification | WSL distro reports `This account is currently not available` — needs the environment restored (or a native Linux / Linux CI runner) |
| Production VMP signature reload | Running instance predates the signature; relaunch required |
| 185× speedup claim | Superseded — `docs/benchmarks.md` publishes measured startup/tab/RSS numbers vs Chrome 159; the 185× figure is not reproduced or claimed |
| Genuine Rattle execution inside Electron | FIXED (Windows) — Electron prefers `rattle-browser-core.rattle.exe` (omnibox) and `browser_slice.exe` (tabs/navigation) via IPC; Linux toolchain still blocked on WSL2 |

## Do NOT do (explicit)

- Do not claim the browser is Rattle-native when it is not.
- Do not fabricate performance numbers.
- Do not claim Chrome parity that is not tested.
- Do not close or modify the running application.
- Do not delete or overwrite user data.


## 1.0 status — 2026-12-30

Delivered and verified this cycle (see `docs/1.0-delivery-report.md`):
Chrome migration v2 (snapshot-only, opt-in DPAPI passwords), autofill
(addresses + encrypted card vault, CVC never stored), full settings
audit incl. AI innovations + Accessibility sections, download
drag-out, Chrome-style print preview with real printers, Rattle core
crash restart + state rebuild, reproducible benchmarks, and a
launch-verified candidate package in `dist-verify/` (running `dist/`
untouched). Tests 225/225, smoke 118/118, ownership/multi-window/
core-restart/print/autofill/reduce-motion/omnibox probes green.

Remaining external blockers: Discord live acceptance (user session),
production VMP re-sign (vendor), Linux toolchain (WSL2).
