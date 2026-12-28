# Betting calibration results (Agent C)

Written 2026-12-28; all planned arms are complete. Nothing here changes production or approves anything.

**Method:** `analysis/economy/betting/PROTOCOL.md`, committed before any held-out league was simulated (`50f66770`).
Code `5c9d145`; rosters `ui-source/src/data/pool-2026.json` (sha256 `136d2e5e…`). 4 CPUs, 15 GiB, Node 22.24.0.
Intervals are bootstraps over leagues. "Full" = engine reference is that pool; "sample" = the 8-player reference
production reports today.

| arm | league seeds | replays per league | talent | window |
|---|---|---|---|---|
| main (full) | 7101-7112 | 400 | amplified | weeks 1-4 |
| sample | 7401-7404 | 300 | amplified | weeks 1-4 |
| realistic (full) | 7201-7208 | 400 | realistic | weeks 1-4 |
| window2 (full) | 7301-7308 | 400 | amplified | second window |
| futures (full) | 7501-7503 | 200 whole seasons | amplified | preseason |

## Result: keep every market off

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

## The two further arms agree

| measure | realistic talent | second window (amplified) |
|---|---|---|
| every over | **+20.0%** (19.5 to 20.5) | **+31.1%** (30.2 to 32.3) |
| every moneyline underdog | **+4.5%** (2.4 to 6.6) | **+17.5%** (15.2 to 19.6) |
| every under / favourite / home spread | -29.0 / -10.4 / +1.5% | -40.0 / -13.2 / +4.6% |
| moneyline: abs error, best 3 | 8.0 pts, +69% | 10.9 pts, +140% |
| spread: abs error, best 3 | 8.8 pts, +41% | 14.1 pts, +60% |
| total: abs error, best 3 | 13.8 pts, +55% | 19.6 pts, +72% |

Realistic talent narrows the error but does not remove it, and the second window is no better than the first. The
moneyline average is slightly against the bettor under realistic talent (-2.2%, -2.9 to -1.3); its best picks still are
not, so it fails the rule there too.

## Season futures

| market | offerings | abs error (noise) | return on every offering | best 3 picks |
|---|---|---|---|---|
| division winner | 96 | 10.5 pts (2.2) | +4.6% (2.4 to 8.1) | +136% (115 to 165) |
| champion | 96 | 2.5 pts (0.8) | -37.1% (-41.9 to -33.8) | +168% (81 to 237) |

Both fail. The champion market's large hold makes a random pick lose, but picking well still wins. Three leagues is a
small sample: treat these intervals as rough (a bootstrap over three units understates the uncertainty).

## Market-by-market recommendation

| market | recommendation | what would have to be true to reconsider |
|---|---|---|
| moneyline | keep off | team strength fitted to replays, so favourites stop being overrated; the underdog rule returns at or below zero |
| total | keep off; the worst | the posted line centred on what the engine actually scores, at the league's talent setting and reference pool |
| spread | keep off; closest on average | per-game error brought near the replay noise, so the best picks stop winning |
| parlay | keep off | every leg market passes first |
| division future | keep off | priced from simulated seasons or fitted strength |
| champion future | keep off | the same; a larger hold is not a fix |
| board tiers (25/50/75) | do not ship the labels as they are | refuse any selection whose quoted chance is far from its tier, and the quote must itself be calibrated |

The gate for each: on fresh held-out leagues (new seeds), both reference pools and both talent settings, the upper 95%
bound of return is at or below zero for every offering and for the best-priced picks, and every blind rule is too. A
probability tolerance alone is not enough: spread shows a signed error of zero and still returns +60% to best picks.

## Why

1. **Totals are posted too low.** The model's average is 40.9 points; replayed games average about **46.8** (full pool,
   amplified), 45.0 (realistic), 42.4 (sample). Checked directly on seed 7101 (7401 for sample), 20 replays each.
2. **Favourites are overrated.** Full pool: a quoted 74% wins about 64%, and a quoted 26% wins about 39%. Replayed
   chance moves 0.78 per 1.00 of quoted chance (sample: 0.40).
3. **The board's tiers do not mean what they say.** A "75%" moneyline offering wins 57% (full), 50% (sample). With only
   spread or total markets on, every "75%" and "25%" offering is one the model itself quotes near 50%
   (`buildOfferings` has no tolerance for singles or parlays; the design register says to fail closed).

4 CPUs were shared with local test runs during the later arms; replays are seeded, so load changes run time, not
results. Reproduce: `bash analysis/economy/betting/run_batch.sh <dir> a|b|c`, then
`node analysis/economy/betting/analyze.mjs <dir>`.

## Not covered

Windows after the second, futures outside the preseason, humans-only formats,
fantasy-drafted rosters, the deadline window, a GM's own information.
