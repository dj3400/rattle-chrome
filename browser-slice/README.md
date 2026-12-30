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

## Integration status (Milestone 2)

This slice is the first Rattle-native browser-core subsystem. It is **not yet wired into
the Electron app**: the Electron main process owns tabs/navigation in JS today, and the
Rattle-compiled `.rattle` binary cannot execute natively on Windows (it is a Linux x86_64
ELF). The honest path is:

1. Build the slice with the genuine Rattle compiler (`cargo-rattle build`) in WSL2/Linux.
2. Wire the compiled binary into the Electron main process as the owner of the
   Tab/Browser state transitions (navigation, back/forward, active-tab selection).
3. Fall back to the JS twin for any operation the Rattle binary cannot cover.
4. Log which owner drives each operation.

The slice owns navigation/tab state transitions; Chromium owns rendering and network.
The Electron app does not yet prefer this slice — that integration is the next milestone.

> Note (this session): the WSL2 distro reports `This account is currently not available`,
> so the slice could not be re-verified in this session. Evidence stands in
> `docs/rattle-compiler-verification.md` (items 5–7: `cargo-rattle run` → `active index
> after 2x go_back: Some(0)`; `cargo-rattle test` → 3/3 pass).
