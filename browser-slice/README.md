# browser-slice

First vertical slice of the Rattle-native browser core (Milestone 2).

Implements (in Rattle, via the genuine Rattle compiler `cargo-rattle`):

- `Tab` records: id, title, loading state, navigation history and the
  back/forward cursor index.
- `Browser`: tab creation, active-tab selection, navigation of the active
  tab, loading-state finalization, and back/forward stepping for the
  active tab.

Run with the Rattle toolchain:

```sh
cargo-rattle run
```

The program creates two tabs, activates tab 1, navigates it three times,
finishes loading, then steps back twice, and prints the resulting active
tab index.

Tests (`cargo-rattle test`): `two_tabs_are_created`, `go_back_step_and_forward`,
`active_tab_is_tracked` — all pass.

## IPC protocol (Milestone 2 integration)

The binary supports a line-delimited stdin/stdout protocol driven by the Electron
main process (`chrome-clone/src/main/rattle-browser-core.js`). One command per line,
one response per line:

| Command | Response |
|---|---|
| `create <id> <title>` | `ok` |
| `activate <id>` | `ok` |
| `navigate <url>` | `ok` |
| `finish_load` | `ok` |
| `go_back` | `ok` |
| `go_forward` | `ok` |
| `state` | `active=<id> tabs=<n> index=<i> loading=<bool>` |
| `quit` | (exits) |

Run with: `browser_slice.exe ipc` (stdin/stdout protocol) or no arguments
(demo mode: creates two tabs, navigates, steps back, prints the active index).

## Integration status (Milestone 2)

The slice is wired into the Electron main process as the owner of the Tab/Browser
state transitions (tab creation, active-tab selection, navigation, loading-state
finalization, back/forward stepping). The Electron app spawns the Rattle-compiled
binary and sends commands via stdin; the binary tracks the state independently of
the JS tab/navigation logic. The JS fallback remains for operations the Rattle
binary cannot cover (e.g. closing tabs, pinning, tab groups).

The binary is built with the genuine Rattle compiler (v0.1.0-preview.4, x86_64-windows)
and committed at `browser-slice/bin/browser_slice.exe`.

Evidence (this session):
- `cargo-rattle build` on the slice → `Finished dev profile`; binary at `target/debug/browser_slice.exe`.
- Rattle-compiled binary: `browser_slice.exe` (demo) → `active index after 2x go_back: Some(0)`.
- IPC protocol: `create 1 Tab One` → `ok`; `state` → `active=1 tabs=2 index=1 loading=true`.
- `RattleBrowserCore` class: spawns the binary, sends commands, parses state.
- Tests: `npm test` → 192/192; `npm run smoke` → 116/116.

The slice owns navigation/tab state transitions; Chromium owns rendering and network.
