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
