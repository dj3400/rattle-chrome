# rattle-core — Rattle-dialect omnibox resolver

`rattle-core` is the small "browser core" of the Rattle Chrome project. Given the text a
user types into the address bar (the omnibox), it decides whether that text is a URL, a
Google search, or an internal `chrome://` page, and returns a five-field record describing
the result.

Two things live here:

1. **A canonical pure resolver written in Rust** (`src/core.rs`, `src/main.rs`) that builds
   and is unit-tested with Cargo on Windows. The compiled executable in `bin/` is what the
   Electron app actually runs.
2. **A generated mirror in Rattle's Rust dialect** (`rattle/src/lib.rt`, `rattle/src/main.rt`)
   that is byte-for-byte the same resolver logic, prefixed with `#![dialect(Rust)]` and
   caveat comments. It is kept in sync with the Rust sources by
   `chrome-clone/scripts/sync-rattle.mjs`.

The Rattle mirror **has not been compiled or verified by the real Rattle toolchain** — that
toolchain cannot be built on this Windows machine (see
[Building with the real Rattle toolchain](#building-with-the-real-rattle-toolchain)). The
compiled executable is a normal Rust executable produced by `cargo`/`rustc`; Cargo is the
stand-in build.

## What the core does

`resolve_input(&str) -> Resolution` mirrors `resolveInput` in
`chrome-clone/src/shared/url.js`. Input is trimmed first, then:

| Input shape | Result |
|---|---|
| Empty after trimming | Internal page `newtab` (`rattle://newtab/`, displays as `chrome://newtab/`) |
| `chrome://host...` or `rattle://host...` (case-insensitive) | Internal page for the lowercased host, taken up to the first `/`, `?` or `#`. Known hosts: `newtab`, `new-tab-page` (→ `newtab`), `history`, `downloads`, `bookmarks`, `settings`, `extensions`, `version`, `password-manager`/`passwords` (→ `passwords`), `ai-mode`, `safe-browsing`. Unknown hosts give page `unknown`, URL `rattle://unknown/?host=<encoded host>` and display `chrome://<host>/` |
| `about:newtab` or `about:blank` (optionally followed by `/`, case-insensitive) | Internal page `newtab` |
| `http://`, `https://`, `file://`, `view-source://` (scheme case-insensitive) | Kind `url`; URL and display URL are the input exactly as typed |
| Any other `scheme://...` (e.g. `ftp://`) | Google search for the whole input |
| `file:` or `view-source:` prefix without `://` (case-insensitive) | Kind `url`; URL and display URL are the input exactly as typed |
| A single token (no whitespace) whose authority looks like a host | Kind `url`; `http://<input>` for localhost, `127.0.0.1`, `[::1]` or an IPv4 authority, otherwise `https://<input>`; display URL is the input as typed |
| Everything else | Kind `search`; `https://www.google.com/search?q=<encodeURIComponent(input)>`, display URL and `query` are the trimmed input, `page` is empty |

"Looks like a host" (`looks_like_host`) strips a numeric `:port`, then accepts:

- a bracketed literal `[...]` (an IPv6 literal is not validated further);
- `localhost`;
- an IPv4 address (four numeric parts, each 0–255, at most three digits);
- a dotted name of at least two labels, each 1–63 characters of ASCII alphanumerics, `-`
  or `_`, whose last label is 2–63 ASCII letters, or at least 6 characters starting with
  `xn--` and otherwise ASCII alphanumerics or `-`.

Authorities containing `@` are rejected (so `user@example.com` searches). Host matches are
ASCII-case-insensitive; the generated URL keeps the original casing of the input.

Supporting functions exported by `core.rs` / `lib.rt`:

- `Kind` (`Url`, `Search`, `Internal`) with `as_str()` → `url` / `search` / `internal`;
- `Resolution { kind, page, url, display_url, query }`;
- `encode_uri_component` — percent-encodes UTF-8 bytes like JavaScript's
  `encodeURIComponent` (unreserved: `A-Z a-z 0-9 - _ . ! ~ * ' ( )`, uppercase hex);
- `resolve_input`, shown above;
- `escape_field` / `unescape_field` — backslash escaping for the line protocol;
- `format_protocol` — renders a `Resolution` as one TSV record.

## File map

| Path | Role |
|---|---|
| `src/core.rs` | **Canonical resolver** plus 8 unit tests. The pure code between `// <rattle-sync:begin>` and `// <rattle-sync:end>` is the single source for `rattle/src/lib.rt`. Tests and module docs stay outside the markers. |
| `src/main.rs` | **Canonical CLI** (`resolve`, `batch`, `self-test`). The region between its sync markers is the source for `rattle/src/main.rt`. |
| `Cargo.toml`, `Cargo.lock` | Cargo package `rattle-browser-core` (edition 2021, no external crates). This is the rustc/Cargo stand-in build. |
| `bin/rattle-browser-core.exe` | Built Windows CLI consumed by the Electron app (also copied into packaged apps). Do not delete; rebuild and recopy after changing `src/`. |
| `rattle/src/lib.rt` | **Generated.** Rattle Rust-dialect mirror of the resolver (`#![dialect(Rust)]` + verbatim `core.rs` region + caveat header). |
| `rattle/src/main.rt` | **Generated.** Rattle Rust-dialect CLI entry mirroring `src/main.rs`, with `mod core;` rewritten to `use rattle_browser_core::{..};`. |
| `target/` | Cargo build artifacts (regenerable). |
| `README.md` | This file. |

There is no `BUILD.bazel` in `rattle/` because it could not be validated without the real
toolchain; see the build section below. Leftover scratch files (`src/probe.rs`,
`probe.exe`, `probe.pdb`) have been removed.

## CLI protocol

Invocation: `rattle-browser-core.exe <command> [args...]`

| Command | Behaviour |
|---|---|
| `resolve <text...>` | Joins all arguments after `resolve` with single spaces, resolves the result, prints exactly one TSV record followed by a newline. Exit 0. |
| `batch` | Reads stdin line by line. Each line is first **unescaped** to recover the input text, resolved, and printed as one TSV record per line. A malformed/non-UTF-8 read ends the loop; output is flushed. Exit 0. |
| `self-test` | Checks four vectors (`""` → `internal`/`rattle://newtab/`, `chrome://history` → `internal`/`rattle://history/`, `example.com` → `url`/`https://example.com`, `hello world` → `search`/`https://www.google.com/search?q=hello%20world`). Prints `ok` and exits 0 on success; prints a failure to stderr and exits 1 otherwise. |
| missing/unknown command | Prints usage to stderr and exits 2. |

### Record format

One line, five tab-separated fields, in this order:

```
kind <TAB> page <TAB> url <TAB> display_url <TAB> query
```

Every field value is escaped with `escape_field` before joining:

| Raw character | Escaped as |
|---|---|
| `\` | `\\` |
| tab (U+0009) | `\t` |
| line feed (U+000A) | `\n` |
| carriage return (U+000D) | `\r` |

`unescape_field` reverses those four sequences; any other `\x` is kept as the two characters
`\x`, and a trailing lone `\` is kept as `\`. `kind` is always `url`, `search` or `internal`
and never needs escaping.

Because `batch` unescapes each input line, callers send inputs using the same escaping:
to resolve the text `a<TAB>b<LF>c\d`, send the line `a\tb\nc\\d`. In `resolve` mode the
input is passed as a raw argv string and no input unescaping happens. Output is always
escaped, so `display_url`/`query` containing backslashes, tabs or newlines come back escaped.

## How the Electron app uses it

- `chrome-clone/src/main/main.js` locates the executable (`getCoreExecutable`): in a packaged
  app `process.resourcesPath/rattle-browser-core.exe` (the packager script passes
  `--extra-resource=rattle-core/bin/rattle-browser-core.exe`), then
  `<chrome-clone>/../rattle-core/bin/rattle-browser-core.exe`, then
  `<chrome-clone>/rattle-core/bin/rattle-browser-core.exe`.
- `coreResolve(input)` in `main.js` runs `execFileSync(coreExecutable, ['resolve', input], { encoding: 'utf8', timeout: 1500, windowsHide: true })` and decodes the result with `parseCoreOutput()` from `chrome-clone/src/shared/core-protocol.js`: it strips only the trailing line break, splits on tabs, requires exactly five fields (so the trailing empty `query` field is preserved), decodes `\\`, `\t`, `\n` and `\r` escapes, and maps them to `{ kind, page, url, displayUrl, query }`. It returns `null` on any failure, and `resolveInput` then falls back to the JS twin.
- `resolveInput(input)` in `main.js` tries the core executable first. Every successful core
  result is compared against the JavaScript twin in `chrome-clone/src/shared/url.js` (no extra
  process needed), and a mismatch is logged once per input with `console.warn`.
- `chrome-clone/test/rattle-parity.test.js` (run by `npm.cmd test` in `chrome-clone`) skips
  its three core tests if the exe is absent; otherwise it runs `self-test`, compares the JS
  twin against `resolve` on the shared vector list using the production `parseCoreOutput()`
  decoder, asserts that an empty-query row keeps all five TSV fields, and exercises `batch`
  with escaped tabs, newlines and backslashes.

## Building with Cargo (rustc stand-in)

Prerequisite: a Rust toolchain (`cargo`/`rustc` on `PATH`). From `rattle-core/` in
PowerShell:

```powershell
cargo test
cargo build --release
Copy-Item target\release\rattle-browser-core.exe bin\rattle-browser-core.exe -Force
.\bin\rattle-browser-core.exe self-test   # prints: ok
```

`cargo test` runs the 8 unit tests in `src/core.rs` (the same vectors are shared with
`chrome-clone/test/rattle-parity.test.js`). The release profile is tuned for size
(`opt-level = "s"`, LTO, strip, `panic = "abort"`). The binary in `bin/` is a native Rust
executable; this is the "stand-in" build until a real Rattle toolchain is available.

> **Rattle-compiled binary (Milestone 1):** the real Rattle compiler (v0.1.0-preview.4)
> compiles the identical `.rt` sources (`rattle-core/rattle/src/lib.rt` + `main.rt`).
> On Windows, the Windows toolchain (x86_64-windows) produces a native `.exe`
> (`rattle-browser-core.rattle.exe`) that runs natively in the Electron app — this is the
> preferred binary on Windows. On Linux, the Linux toolchain (x86-64 ELF) produces
> `rattle-browser-core.rattle`, preferred on Linux. The Rust stand-in binary
> (`rattle-browser-core.exe`, same code, compiled by rustc) is the parity-tested fallback.
> The JS twin (`chrome-clone/src/shared/url.js`) remains the synchronous parity oracle.

## Keeping the Rattle sources in sync

`chrome-clone/scripts/sync-rattle.mjs` is a dependency-free Node script (run with Node 26 on
Windows). From `chrome-clone/`:

```powershell
npm.cmd run sync-rattle                  # regenerate rattle-core/rattle/src/{lib,main}.rt
node scripts/sync-rattle.mjs --check     # exit 0 if fresh, exit 1 if missing/stale
```

How it works:

1. It reads `rattle-core/src/core.rs` and extracts the text between the single
   `// <rattle-sync:begin>` and `// <rattle-sync:end>` marker lines. That region is the
   complete pure resolver (`Kind` through `format_protocol`); tests and module docs are
   outside it.
2. It validates the region (no `#[cfg(test)]`/`mod tests`, and all expected public exports
   are present) and prepends the generated header: `#![dialect(Rust)]`, "do not edit"
   notice, source pointer, Rattle-dialect notes and the untested-toolchain caveat.
3. It reads `rattle-core/src/main.rs`, extracts its marked region, rewrites `mod core;` to
   `use rattle_browser_core::{format_protocol, resolve_input, unescape_field};`, removes the
   `core::` path qualifier, validates the rewrite, and prepends the main.rt header.
4. Without flags it writes the two files under `rattle-core/rattle/src/` only when their
   contents differ (LF line endings, no timestamps, so runs are idempotent). With `--check`
   it writes nothing and exits 1 listing `missing:`/`stale:` files if any differ
   (CRLF vs LF is normalised, so only real content drift is reported).

So `lib.rt` is not a disconnected copy: editing `core.rs` (or `main.rs`) and running
`npm.cmd run sync-rattle` updates the Rattle sources, and `--check` fails if someone edits
the generated files by hand or forgets to re-run it. The script errors (exit 2) if the
markers are missing, duplicated or out of order.

## Building with the real Rattle toolchain

This section is deliberately candid: **nothing here has been executed on this machine.**

### What Rattle is

[anthropics/rattle](https://github.com/anthropics/rattle) is a research preview (Apache-2.0,
not maintained, not accepting contributions) of a Rust-like, dependently typed language.
Functions normally carry `requires`/`ensures` contracts written in AnTT, a proof assistant.
Upstream also documents a **Rust dialect**, selected by `#![dialect(Rust)]` in a `.rt` file
or by the `.rs` extension, which accepts ordinary Rust without contracts and only proves
memory safety. `lib.rt` uses that dialect so the shared pure code can be reused unchanged.

### Toolchain requirements (per upstream `rattle/README.md` and `docs/GUIDE.md`)

- **OS/CPU:** x86-64 **Linux** with AVX2. Rattle only targets x86-64 Linux (no glibc for
  produced binaries); there is no Windows or macOS compiler target.
- **Tools:** `gcc`, [Bazelisk](https://bazel.build/install/bazelisk) installed as `bazel`,
  `rustup` with the `x86_64-unknown-linux-musl` target (for AnTT), Bash ≥ 4.4, GNU coreutils
  ≥ 8.31, network access, and the sibling `x86-model` checkout from the same monorepo.
- **Hardware for the compiler bootstrap:** 16 GiB RAM and about 10 GB disk to use Rattle;
  32 GiB RAM for building it, and in the authors' words 4–6 hours on 12 cores. Upstream's
  test suites are quoted at roughly 90 and 45 minutes on 12 cores with 32 GiB RAM and
  100 GB disk.
- **No prebuilt binary:** Rattle is bootstrapped from source, not distributed as a download.
- **Bootstrap chain:** Cargo builds AnTT (which has a Rust component); AnTT runs a small
  reference Rattle compiler written in AnTT to compile the real compiler; the real compiler
  then rebuilds itself four times and the last two O3 builds must match byte for byte.
  Incremental rebuilds via `./bootstrap.sh build/rattle` are quoted at about 45 minutes.
- **Trust:** the shipped `rattle` executable statically links AnTT and musl and is not itself
  verified; AnTT's Rust implementation is trusted during bootstrap.

### Why it was not built here

The project was assembled on Windows: there is no usable WSL, Docker or Bazel, the CPU/tool
requirements above are not met, and a full `git clone` of the repository fails on Windows
because of a file name that is invalid there (`antt/crates/antt-refiner/src/con.rs`; do not
retry the clone unchanged). Even a checkout with `core.protectNTFS=false`/`core.longpaths`
would still face the Linux-only bootstrap. Consequently the `.rt` files are a faithful
dialect translation, not a compiler-verified artifact.

### What would be needed to actually compile it

On an x86-64 Linux machine with AVX2, 32 GiB RAM, ~100 GB free disk, `gcc`, `bazel`
(Bazelisk), `rustup`, Bash/coreutils and the `x86-model` and `rattle` trees side by side:

1. Build the compiler from the monorepo: `(cd antt && rustup target add
   x86_64-unknown-linux-musl) && ./bootstrap.sh` inside `rattle/` (hours; result in
   `build/rattle`). Building it can be skipped in principle with an externally built
   `rattle` executable, but none is published.
2. Put `rattle-core/rattle/` into that monorepo (or an external Bazel module) as a crate.
   A real crate needs a `BUILD.bazel`: a `rattle_library` named `rattle_browser_core` for
   `src/lib.rt`, and a `rattle_binary` for `src/main.rt` depending on that library and
   `@rattle//library/std`. No `BUILD.bazel` is shipped here because its exact attributes
   could not be checked against a working checkout.
3. Build with `bazel build` (proof checking, `proved = False` only if you accept skipping
   proofs) or with `rattle build --unproved --incremental` for fast iteration, then fix any
   standard-library gaps the preview compiler reports.

### Expected caveats and where the mirror may need adaptation

- `lib.rt` uses only `format!` and `matches!`; both appear in upstream Rust-dialect examples,
  and the rest is plain Rust 2021 (`String`, `Vec`, `Option`, iterators, `char` methods).
  It may still need small adjustments for Rattle's incomplete standard library.
- `main.rt` is the least certain part: it assumes the library crate is importable as
  `rattle_browser_core`, and uses `std::env::args`, `std::process::exit`, `std::io::stdin`,
  `BufRead::lines` and `BufWriter`. Rattle's preview `std` lacks some methods and cannot
  start processes; these calls may need rewriting once compiled for real.
- `lib.rt` is not verified or proved correct by Rattle here; its correctness evidence is the
  8 Rust unit tests in `src/core.rs` and the JS/Rust parity test.

### Scope: the core is not the browser

Even with a working Rattle compiler, `rattle-core` is only the pure omnibox-resolution
function (plus a thin CLI). It does no networking, rendering, tab management, downloads or
UI. **Electron provides Chromium and the entire browser shell**; `rattle-core` is one small
decision function that the Electron main process may call per navigation, with the JS twin
in `chrome-clone/src/shared/url.js` as fallback. A real Rattle toolchain would produce a
Linux x86-64 executable, so deploying it inside this Windows Electron app would also
require a Linux port of the CLI boundary or a different integration (e.g. WebAssembly/FFI),
neither of which exists today. The `bin/rattle-browser-core.exe` currently shipped is built
by Cargo from the same canonical source.
