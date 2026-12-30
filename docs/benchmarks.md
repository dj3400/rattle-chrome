# Rattle Chrome benchmarks (§8)

Reproducible measurements on the development machine (Windows, this host).
Benches launch throwaway profiles only and never touch the running
Rattle Chrome install or the installed Google Chrome profile.

Scripts (all under `chrome-clone/test-output/`, gitignored scratch):

- `bench-final.mjs` — consolidated: startup, tab create/switch/close,
  idle RSS for Rattle Chrome vs installed Chrome 159.
- `bench-startup.mjs 3 dev` — repeated startup timing (unpackaged).
- `bench-idle-ram.mjs` — older two-browser check (RSS probe unreliable
  on this host; superseded by `bench-final.mjs`).

## Latest run — 2026-12-30

`node test-output/bench-final.mjs` (raw: `bench-final-results.json`):

| Metric | Rattle Chrome | Chrome 159.0.8154.113 |
|---|---|---|
| Shell/first page target | 303 ms | 304 ms (page target) |
| Shell fully ready | 461 ms | — |
| Tab create (20 tabs, median / max) | 20 ms / 62 ms | not measured via shell commands |
| Tab switch (10×, incl. fixed 120 ms settle) | 139 ms median (≈19 ms over settle) | — |
| Tab close (10 tabs, incl. 80 ms settle each) | 929 ms total (≈13 ms over settle each) | — |
| Idle RSS (process tree, after settle) | 619,956 KB | 588,932 KB |

`node test-output/bench-startup.mjs 3 dev` (median of 3 unpackaged runs):

| Metric | Value |
|---|---|
| Shell target | 357 ms |
| Shell ready | 437 ms |
| First tab target | 578 ms |
| First tab ready | 756 ms |

## Caveats (read before quoting)

- Rattle numbers are the **unpackaged dev build**
  (`electron.exe .`), not the packaged/VMP-signed artifact. Packaging
  (§10) is verified separately; packaged startup may differ slightly.
- Rattle idle RSS was measured with **~11 bench tabs still open**;
  Chrome idle RSS with **one** local page. The honest conclusion is
  "same order of magnitude", not "lighter" or "heavier".
- Tab timings use local `127.0.0.1` pages; network load time is not
  included. Switch/close numbers include the bench's fixed settle
  sleeps (noted above); raw samples are in `bench-final-results.json`.
- The earlier "185× startup speedup" claim from a previous cycle was
  scenario-specific (warm vs cold cache) and is **not** reproduced or
  claimed here.
- Long-session stability is covered by behavior probes rather than a
  timed soak: multi-window state agreement (0 mismatches),
  core-crash restart ×2 (`probe-core-restart.mjs`), ownership
  invariants (`probe-ownership.mjs`, 17/17).
