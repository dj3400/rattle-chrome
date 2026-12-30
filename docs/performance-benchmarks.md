# Rattle Chrome — Performance Benchmarks (Honest)

**Status:** honest measurement, no fabricated speedup claims.

## Startup benchmark (dev build, 3 runs, median)

Harness: `chrome-clone/test-output/bench-startup.mjs` (Rattle Chrome) and `chrome-clone/test-output/bench-chrome-startup.mjs` (Chrome).

| Metric | Chrome | Rattle Chrome (dev) |
|---|---|---|
| Tab target found (ms) | 367 | 600 |
| Tab ready (ms) | 497 | 796 |
| Shell first paint (ms) | — | 371 |
| Shell ready (ms) | — | 454 |

**Honest result:** the dev build is slower than Chrome for tab readiness (796 ms vs 497 ms). The production build may differ — this has NOT been measured yet. The 185× target is **unverified**.

## Idle RSS (user's actual processes — not apples-to-apples)

| Browser | Processes | Total RSS |
|---|---|---|
| Rattle Chrome | 10 | ~1540 MB |
| Chrome | 18 | ~1990 MB |

These are the user's actual running processes (with their tabs), not a controlled benchmark. The comparison is not apples-to-apples.

## Not yet measured

- Per-tab RAM
- GPU memory
- Startup vs Chrome on the production build
- Long-session memory leak test

## How to reproduce

```sh
# Rattle Chrome (dev build)
node chrome-clone/test-output/bench-startup.mjs 3 dev

# Chrome
node chrome-clone/test-output/bench-chrome-startup.mjs 3
```
