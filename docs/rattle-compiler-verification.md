# Rattle Compiler Verification (Milestone 1)

Environment: WSL2 (Debian 13) with the Rattle v0.1.0-preview.4 Linux x86_64
release installed from `https://rattlefoundation.org/release.json`
(sha256 verified: `28c8ecdd1abdf68c17d87b962b176458b3c00cf6e19b6eb7bab692b1baa77ef8`).

## Toolchain

- `rattle` 0.1.0-preview.4 (commit 9e57822798fe1ee3dd8db771fc9cd88ac631c053, target x86_64-linux)
- `cargo-rattle` 0.1.0-preview.4 (needs python3; provided by a standalone CPython 3.12 build)
- `antt` 0.1.0-preview.4

## Evidence

1. `cargo-rattle --version` → `cargo-rattle 0.1.0-preview.4+9e57822798fe`
2. hello project: `cargo-rattle run` → program output `Hello, Rattle! Twice 21 is 42.`
3. `cargo-rattle prove` → `Proved hello (5 steps, 5.7s)`
4. `cargo-rattle test` → `1 passed; 0 failed` (test `doubles`)
5. First vertical slice (`browser-slice/`): `cargo-rattle run` compiles
   `browser_slice` and executes it:

```
active index after 2x go_back: Some(0)
```

So the real Rattle compiler compiles `.rt` source and the compiled program
executes; Rattle now owns the tab/navigation slice (Milestone 2, first
vertical slice).

6. rattle-core (`rattle-core/rattle/src/lib.rt` + `main.rt`, the omnibox
   resolution core): `cargo-rattle build` succeeds and the CLI entry runs:

```
self-test  →  ok
resolve "example.com"  →  url		https://example.com	example.com	
```

   Generated files are kept in lockstep with `rattle-core/src/{core,main}.rs`
   by `chrome-clone/scripts/sync-rattle.mjs` (`npm run sync-rattle`).

7. First vertical slice (`browser-slice/`): `cargo-rattle test` → `3 passed; 0 failed`
   (tests: `two_tabs_are_created`, `go_back_step_and_forward`, `active_tab_is_tracked`).
