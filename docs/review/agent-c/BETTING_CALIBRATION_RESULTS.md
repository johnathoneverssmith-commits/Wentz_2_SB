# Betting calibration results (Agent C) — interim

Written 2026-12-28 after the first batch. **Interim:** the realistic-talent, second-window and futures arms are still to
run. Nothing here changes production or approves anything.

**Method:** `analysis/economy/betting/PROTOCOL.md`, committed before any held-out league was simulated (`50f66770`).
Code `5c9d145`; rosters `ui-source/src/data/pool-2026.json` (sha256 `136d2e5e…`). 4 CPUs, 15 GiB, Node 22.24.0.
Intervals are bootstraps over leagues. "Full" = engine reference is that pool; "sample" = the 8-player reference
production reports today.

| arm | league seeds | replays per league | talent | window |
|---|---|---|---|---|
| main (full) | 7101-7112 | 400 | amplified | weeks 1-4 |
| sample | 7401-7404 | 300 | amplified | weeks 1-4 |

## Result so far: keep every market off

A bettor who uses **no information at all** wins:

| rule, at the quoted odds | full: return per unit staked | sample |
|---|---|---|
| every over | **+27.9%** (27.1 to 28.6) | **+9.0%** (8.1 to 10.0) |
| every moneyline underdog | **+13.5%** (11.7 to 15.2) | **+52.6%** (49.6 to 54.9) |
| every under | -36.9% | -17.9% |
| every moneyline favourite | -12.4% | -18.0% |
| every home spread | +0.7% (0.0 to 1.4) | -1.1% (-1.6 to -0.6) |

These rules were chosen **after** seeing the batch, so they are diagnostics. The pre-specified measures say the same:

| market (every offering) | full: mean absolute error (noise alone ≈ 2) | full: best 3 picks | sample: error | sample: best 3 |
|---|---|---|---|---|
| moneyline | 10.1 pts | +111% | 11.3 pts | +437% |
| spread | 12.5 pts | +60% | 13.5 pts | +67% |
| total | 17.8 pts | +66% | 20.1 pts | +69% |

"Best 3" picks on one half of the replays and values on the other. A real drafter does not know replay frequencies, so
it is a ceiling; the blind rules above need no knowledge at all.

Against the draft rule (upper 95% bound of expected value at or below zero, on average and for the best picks):
**moneyline, spread and total each fail** in both arms. Spread passes on average and fails on best picks.

Parlays built from those legs (the board's own, 36 in the full arm) lose 14% on average and the best-priced on each
board is +4% (-11 to +21); they cannot be opened while their legs fail.

## Why

1. **Totals are posted too low.** The model's average is 40.9 points; replayed games average about **46.8** (full pool,
   amplified), 45.0 (realistic), 42.4 (sample). Checked directly on seed 7101 (7401 for sample), 20 replays each.
2. **Favourites are overrated.** Full pool: a quoted 74% wins about 64%, and a quoted 26% wins about 39%. Replayed
   chance moves 0.78 per 1.00 of quoted chance (sample: 0.40).
3. **The board's tiers do not mean what they say.** A "75%" moneyline offering wins 57% (full), 50% (sample). With only
   spread or total markets on, every "75%" and "25%" offering is one the model itself quotes near 50%
   (`buildOfferings` has no tolerance for singles or parlays; the design register says to fail closed).

## Not covered

Later windows than the first (window 2 and realistic talent are running), futures (to run), humans-only formats,
fantasy-drafted rosters, the deadline window, a GM's own information.
