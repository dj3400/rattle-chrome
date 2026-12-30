# browser-slice

First vertical slice of the Rattle-native browser core (Milestone 2).

Implements (in Rattle, via the genuine Rattle compiler `cargo-rattle`):

- `Tab` records: id, title, loading state, navigation history and the
  back/forward cursor index.
- `Browser`: tab creation, active-tab selection, tab destruction (the active
  tab is cleared when its owning tab is removed), per-tab navigation
  (loading state and history pushed onto the target tab, not the active
  tab), per-tab loading-state finalization, and back/forward stepping for
  the active tab (`go_back`/`go_forward`) or a specific tab (`go_back <id>` /
  `go_forward <id>`). `tab_state <id>` reports a per-tab navigation record.
- `Bookmarks`: session-scoped in-memory bookmark state — add (idempotent
  per URL), remove (by URL), existence check, count and a best-effort
  list. The Electron store remains the persistence/sync authority
  (tombstones, sync, indexes); the Rattle binary tracks the in-session
  transitions.
- `History`: session-scoped in-memory browsing-history state — record
  (deduped by URL with a visit counter and title refresh), existence
  check, per-URL visit count, count, best-effort list, and clear.
  The Electron store remains the persistence/sync authority; the Rattle
  binary tracks the in-session transitions.

Run with the Rattle toolchain:

```sh
cargo-rattle run
```

The program creates two tabs, activates tab 1, navigates it three times,
finishes loading, then steps back twice, and prints the resulting active
tab index.

Tests (`cargo-rattle test`, Linux/WSL toolchain): `two_tabs_are_created`,
`go_back_step_and_forward`, `active_tab_is_tracked`, `close_tab_removes_and_clears_active`,
`bookmark_add_is_idempotent`, `bookmark_remove_reports_missing`, `bookmark_list_joins_entries`,
`history_record_dedups_by_url`, `history_list_and_clear`.
Note: `cargo-rattle test` is not available from the Windows package (it only works
inside a Bazel module), so on Windows the Rattle binary is exercised through the
npm e2e test (`chrome-clone/test/rattle-browser-core.test.js`), which drives the
committed binary over the IPC protocol.

## IPC protocol (Milestone 2 integration)

The binary supports a line-delimited stdin/stdout protocol driven by the Electron
main process (`chrome-clone/src/main/rattle-browser-core.js`). One command per line,
one response per line:

| Command | Response |
|---|---|
| `create <id> <title>` | `ok` |
| `activate <id>` | `ok` |
| `navigate <id> <url>` | `ok` or `missing` (tab not present) |
| `finish_load <id>` | `ok` or `missing` (tab not present) |
| `tab_state <id>` | `id|index|len|can_back|can_forward|loading` or `missing` |
| `go_back` | `ok` (active tab) |
| `go_back <id>` | `ok` or `missing` (per-tab) |
| `go_forward` | `ok` (active tab) |
| `go_forward <id>` | `ok` or `missing` (per-tab) |
| `close <id>` | `ok` or `missing` (tab not present) |
| `state` | `active=<id> tabs=<n> index=<i> loading=<bool>` |
| `bookmark_add <url> <title>` | `ok` or `exists` (URL already present) |
| `bookmark_remove <url>` | `ok` or `missing` (URL not present) |
| `bookmark_has <url>` | `true` or `false` |
| `bookmark_count` | `<n>` |
| `bookmark_list` | `<url>|<title>;<url>|<title>;...` (best-effort session mirror) |
| `history_record <url> <title>` | `ok` or `seen` (URL already recorded — visit counter incremented) |
| `history_has <url>` | `true` or `false` |
| `history_visits <url>` | `<n>` |
| `history_count` | `<n>` |
| `history_list` | `<url>|<title>|<visits>;<url>|<title>|<visits>;...` (best-effort session mirror) |
| `history_clear` | `ok` |
| `quit` | (exits) |

Run with: `browser_slice.exe ipc` (stdin/stdout protocol) or no arguments
(demo mode: creates two tabs, navigates, steps back, prints the active index).

## Integration status (Milestone 2)

The slice is wired into the Electron main process as a parallel in-session mirror of
the Tab/Browser state transitions (tab creation, active-tab selection, tab destruction,
navigation, loading-state finalization, back/forward stepping), the session-scoped bookmark
state (add/remove/has/count/list) and the session-scoped browsing-history state
(record/has/visits/count/list/clear). The Electron app spawns the Rattle-compiled
binary and sends commands via stdin; the binary tracks the state independently of
the JS tab/navigation/bookmark logic. The Electron main process also performs a
debounced read-back (`state` plus per-tab `tab_state` for the active tab) after
state transitions and logs loudly when the Rattle mirror diverges from the JS
state. The JS fallback remains for operations
the Rattle binary cannot cover (e.g. pinning, tab groups, and the persisted bookmark
store — sync, tombstones, indexes).

The binary is built with the genuine Rattle compiler (v0.1.0-preview.4, x86_64-windows)
and committed at `browser-slice/bin/browser_slice.exe`.

Evidence (this session):
- `cargo-rattle build` on the slice → `Finished dev profile`; binary at `target/debug/browser_slice.exe`.
- The committed binary at `browser-slice/bin/browser_slice.exe` is a copy of
  the build output; after every build it must be refreshed with
  `cp target/debug/browser_slice.exe bin/browser_slice.exe` (the npm e2e test
  prefers `bin/`, so a stale `bin/` copy silently masks the real build).
- Rattle-compiled binary: `browser_slice.exe` (demo) → `active index after 2x go_back: Some(0)`.
- IPC protocol: `create 1 Tab One` → `ok`; `state` → `active=1 tabs=2 index=1 loading=true`.
- `RattleBrowserCore` class: spawns the binary, sends commands, parses state.
- IPC evidence (this session): `bookmark_add https://example.com/ Example Site` → `ok`;
  duplicate add → `exists`; `bookmark_has` → `true`; `bookmark_list` → `https://example.com/|Example Site`;
  `bookmark_remove` → `ok`; repeat remove → `missing`; `bookmark_count` → `0`.
- IPC evidence (this session): `history_record https://example.com/ Example Site` → `ok`;
  re-record → `seen`; `history_has` → `true`; `history_visits` → `2`; `history_count` → `2`;
  `history_list` → `https://example.com/|Example Updated|2;https://example.com/b|B|1`;
  `history_clear` → `ok`; `history_count` → `0`.
- IPC evidence (this session): `close 1` → `ok`; repeat `close 1` → `missing`;
  `state` → `active=none tabs=0 index=none loading=false`.
- Tests: `npm test` → 195/195; `npm run smoke` → 117/117.

The slice tracks navigation/tab, bookmark and browsing-history state transitions as
a parallel in-session mirror; JS remains the runtime authority for rendering and
persistence, and Chromium owns rendering and network.
