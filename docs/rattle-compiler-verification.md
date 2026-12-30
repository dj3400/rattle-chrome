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

## Integration with the Windows Electron app

The Rattle compiler targets x86-64 Linux. The `.rt` sources compile to a Linux ELF,
which cannot execute natively inside the Windows Electron app. The honest integration
path is therefore:

- **Windows packaged build:** the Electron main process spawns the Rust stand-in
  binary (`rattle-core/bin/rattle-browser-core.exe`), which is the identical omnibox
  resolver code compiled by `rustc` and parity-tested against the JS twin
  (`chrome-clone/src/shared/url.js`).
- **Linux / WSL bridge:** when `rattle-browser-core.rattle` (the genuinely-compiled
  Rattle binary) is present and the platform is Linux, the Electron app prefers it.
- **Always:** the JS twin (`src/shared/url.js`) answers synchronously; the spawned
  binary verifies asynchronously and fills the cache. Any divergence is logged.

The Electron main process selects the executable via `getCoreExecutable()` in
`chrome-clone/src/main/main.js`, which prefers `.rattle` over the `.exe` stand-in on
Linux and logs which binary is used at startup.

> Note (this session): the WSL2 distro reports `This account is currently not available`,
> so the Rattle toolchain could not be re-verified in this session. The evidence above
> (items 1–7) stands from the previously verified WSL2 environment.

## Windows toolchain (v0.1.0-preview.4, x86_64-windows) — this session

The Windows Rattle toolchain (`rattle-x86_64-windows.zip`, sha256 verified:
`3baf9be958781dfadeec90360c65c1978fa14f7f7686e62362973bbb6ccbb90a`) was downloaded
and installed to `C:/Users/dj340/rattle-toolchain/`. It runs natively on Windows.

Evidence (this session):

1. `rattle.exe --version` → `rattle 0.1.0-preview.4 (commit 9e57822798fe1ee3dd8db771fc9cd88ac631c053, target x86_64-windows)`
2. `cargo-rattle build` on the hello project → program prints `hello from a program that Rattle compiled for Windows`
3. `cargo-rattle build` on `rattle-core/rattle/` (the omnibox resolver core) → `Finished dev profile` (0.50s); binary at `target/debug/rattle_browser_core_main.exe`
4. Rattle-compiled rattle-core binary:
   - `self-test` → `ok`
   - `resolve "example.com"` → `url\t\thttps://example.com\texample.com\t`
5. `cargo-rattle build` on `browser-slice/` → `Finished dev profile` (0.12s); binary at `target/debug/browser_slice.exe`
6. Rattle-compiled browser-slice binary: `active index after 2x go_back: Some(0)` — same output as the Linux build
7. The Rattle-compiled rattle-core binary was copied to `rattle-core/bin/rattle-browser-core.rattle.exe` and is preferred by the Electron app on Windows (see `getCoreExecutable()` in `chrome-clone/src/main/main.js`).
8. The Rattle-compiled browser-slice binary (`browser-slice/bin/browser_slice.exe`, committed) is wired into the Electron main process via IPC (`chrome-clone/src/main/rattle-browser-core.js`). The IPC protocol: one command per line (create/activate/navigate/finish_load/go_back/go_forward/close/tab_state/state/bookmark_*/history_*/quit), one response per line (`ok` or the state string). The committed `bin/` copy is a copy of the build output (`target/debug/browser_slice.exe`) and must be refreshed after every build (`cp target/debug/browser_slice.exe bin/browser_slice.exe`); the npm e2e test prefers `bin/`, so a stale `bin/` copy silently masks the real build. Evidence (this session):
   - `create 1 Tab One` → `ok`
   - `create 2 Tab Two` → `ok`
   - `activate 1` → `ok`
   - `navigate https://example.com/` → `ok`
   - `state` → `active=1 tabs=2 index=1 loading=true`
   - `go_back` → `ok`; `state` → `active=1 tabs=2 index=0 loading=true`
   - `go_forward` → `ok`; `state` → `active=1 tabs=2 index=1 loading=true`
9. The browser-slice IPC protocol is documented in `browser-slice/README.md` (line-delimited stdin/stdout, one command per line).
10. The browser-slice now also owns session-scoped bookmark state (add/remove/has/count/list). The binary was rebuilt with `cargo-rattle build` (`Finished dev profile`, 0.11s) and exercised over the IPC protocol (this session):
    - `bookmark_add https://example.com/ Example Site` → `ok`
    - `bookmark_add https://example.com/ Example Site` (duplicate) → `exists`
    - `bookmark_has https://example.com/` → `true`
    - `bookmark_count` → `1`
    - `bookmark_list` → `https://example.com/|Example Site`
    - `bookmark_remove https://example.com/` → `ok`; repeat → `missing`
    - `bookmark_has` → `false`; `bookmark_count` → `0`
    The new binary is committed at `browser-slice/bin/browser_slice.exe`. The npm e2e test (`chrome-clone/test/rattle-browser-core.test.js`) drives the binary over the protocol and passes 4/4.

Limitations (from the official README):
- No proofs on Windows (the compiler has no model of Windows; nothing is proved).
- `cargo-rattle test` only works inside a Bazel module (not available from the package).
- `cargo-rattle build --release` stops (only the baseline generator is available).
- The Windows standard library is provisional in parts.

The toolchain is installed at `C:/Users/dj340/rattle-toolchain/` (outside the repo; not committed).
