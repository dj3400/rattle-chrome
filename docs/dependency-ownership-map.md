# Rattle Chrome - Dependency Ownership Map

This map records, for each browser subsystem, which layer currently owns the
business logic and state transitions, and the intended Rattle-native owner
after migration (M2).

Legend:
- **Owner now**: layer that currently owns the behavior.
- **Target owner**: intended owner after M2.
- **Boundary**: how the layers communicate.

## Subsystem ownership

| Subsystem | Owner now | Target owner | Boundary / notes |
|---|---|---|---|
| Application init / window lifecycle | Electron main (JS, `src/main/main.js`) | Rattle core | Rattle owns browser state; Electron provides window handles. |
| Browser state / tabs / tab groups | Electron main (JS, `BrowserWindowController`) + Rattle (`browser-slice`, parallel in-session mirror) | Rattle core | Rattle tracks Tab/Browser state transitions (create/activate/navigate/finish_load/go_back/go_forward) via IPC (`rattle-browser-core.js`); JS fallback for operations the slice cannot cover (closing tabs, pinning, tab groups) and JS remains the runtime authority for rendering until the migration is complete. State lives in JS `tabs` map; should fully move to Rattle-owned store. |
| Omnibox resolution | `rattle-core` Rust crate (mirrors `src/shared/url.js`) | Rattle (`.rt` in `rattle-core/rattle/src/lib.rt`) | Process boundary: Electron spawns the `rattle-browser-core` binary (resolve/batch/self-test). The Electron app prefers the genuinely-compiled Rattle binary: `rattle-browser-core.rattle.exe` (Windows x86_64, v0.1.0-preview.4) on Windows, or `rattle-browser-core.rattle` (Linux x86_64 ELF) on Linux. The Rust stand-in binary (`rattle-browser-core.exe`, same code, compiled by rustc) is the parity-tested fallback. Either way the JS twin (`src/shared/url.js`) is the synchronous parity oracle. |
| Navigation requests / history | Electron `WebContents` + JS (`navigateTabResolved`, etc.) | Rattle core | Rattle should own URL classification + history entries; Chromium owns network fetch. |
| Profiles | JS store (`src/main/store.js`) + Electron partitions | Rattle core | Profile isolation via Electron session partitions; Rattle owns selection/settings. |
| Sessions (restore) | JS store (`profile.json`) | Rattle core | Persisted JSON; Rattle owns state transitions. |
| Bookmarks | JS store + Rattle (`browser-slice`, in-session mirror) | Rattle core | Rattle tracks session-scoped bookmark state transitions (add/remove/has/count/list) via IPC (`rattle-browser-core.js`); JS store remains the persistence/sync/rendering authority (tombstones, sync, indexes). Chrome profile sync is a bridge, not ownership. |
| History | JS store + Rattle (`browser-slice`, in-session mirror) | Rattle core | Rattle tracks session-scoped browsing-history state transitions (record/has/visits/count/list/clear, deduped by URL with a visit counter) via IPC (`rattle-browser-core.js`); JS store remains the persistence/sync/rendering authority (indexes, media engagement, cap 5000). |
| History (browsing) | JS store (`profile.json`) | Rattle core | |
| Downloads | Electron `downloads` module + JS records | Rattle core | Rattle owns state; Chromium handles file transfer. |
| Cookies / site storage | Chromium (Electron session) | Rattle core (policy) + Chromium (storage) | Rattle owns permission policy; Chromium owns cookie jar. |
| Permissions | JS `decidePermission` (`src/main/main.js`) | Rattle core | |
| Settings | JS store + `src/pages/settings.js` | Rattle core | |
| Password vault | JS + encrypted vault (`src/main/password-vault.js`) | Rattle core (integration) | Vault encryption stays native. |
| Ad blocking (DNR) | JS + Chromium DNR + worker bridge | Rattle core (policy) + Chromium (enforcement) | Rule compilation in JS; enforcement in Chromium. |
| Translation | JS (`src/main/translate.js`) | Rattle core (policy) | Network via Chromium. |
| AI Mode | JS (`src/main/ai-service.js`) | Rattle core (policy) | |
| DevTools docking | Electron main (JS) | Electron (capability) | UI shell owns view layout; not browser logic. |
| Rendering (HTML/CSS/JS) | Chromium (Electron) | Chromium (external) | Explicit boundary; Rattle does not render. |
| GPU / media / WebRTC / DRM | Chromium (Electron/Castlabs ECS) | Chromium (external) | Explicit boundary. |
| Extension management | JS + Chromium extensions | Rattle core (policy) + Chromium (runtime) | MV3 DNR + service workers in Chromium. |

## Genuine Rattle execution status

- Rattle source files: `rattle-core/rattle/src/lib.rt`, `rattle-core/rattle/src/main.rt` (generated from `rattle-core/src/core.rs` via `chrome-clone/scripts/sync-rattle.mjs`); `browser-slice/src/main.rt` (hand-written, IPC protocol).
- The Rattle v0.1.0-preview.4 Windows x86_64 release is installed at `C:/Users/dj340/rattle-toolchain/` (archive sha256 verified) and runs natively in the Electron app. Evidence and commands: `docs/rattle-compiler-verification.md`.
- `npm run sync-rattle --check` passes after refresh.
- The first Rattle-native vertical slice (`browser-slice/`) compiles and runs with `cargo-rattle build` (Windows x86_64, v0.1.0-preview.4) and is wired into the Electron main process via IPC (`chrome-clone/src/main/rattle-browser-core.js`): the Rattle binary tracks a parallel in-session mirror of Tab/Browser state transitions, bookmark state transitions (add/remove/has/count/list) and browsing-history state transitions (record/has/visits/count/list/clear); JS remains the runtime authority for rendering and persistence, and the slice cannot cover closing tabs, pinning, tab groups, sync or persistence. Genuine Rattle ownership requires the main process to read back from Rattle and render/persist from it — the remaining M2 step.
- The omnibox resolution core (`rattle-core/rattle/src/lib.rt` + `main.rt`) also compiles and runs with the real Rattle compiler: `cargo-rattle build` succeeds and the CLI prints `ok` for self-test and the 5-field protocol record for `resolve "example.com"` (see `docs/rattle-compiler-verification.md`).
- The identical core code is still compiled and unit-tested as ordinary Rust by `cargo test` in `rattle-core` (8/8 pass).
