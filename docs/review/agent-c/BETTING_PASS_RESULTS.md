# Betting pass bar: results on pricing `9a894fa1` (Agent C), 2026-12-30

Run exactly as `BETTING_PASS_BAR.md`; the bar was not changed. Code `12429c87` (pricing files unchanged through
`cc4bb2eb`), full 1987-player pool, held-out seeds 790081+ derived from the SHA. 4-core container, run alone.
Raw scoring: `node analysis/economy/betting/analyze.mjs <outdir> --bar`; runs: `run_bar.sh <code> <outdir> <arm>`.

## Verdict: keep every market OFF

Main arm, 12 leagues x 400 replays, amplified, first window. 95% intervals over leagues. Per point staked.

| test (limit) | moneyline | spread | total | parlay |
|---|---|---|---|---|
| 2 blind rules (never above 0) | FAIL: quoted over 70% +0.6% [0.3, 0.9]; board tiers 75 and 50 | FAIL (narrowly): board tier 50, upper +4.8% | FAIL (narrowly): board tiers, upper up to +12.5% | FAIL: board tier 75 +2.7% [2.1, 3.4] |
| 3 studying GM | not run | not run | not run | not run |
| 4 best 3 **per board** with own simulation (upper <= 15%) | pass +9.2% [5.7, 12.8] | pass +6.6% [1.7, 11.3] | FAIL +12.6% [7.2, 18.3] | pass -5.6% |
| 5 accuracy, error above replay noise (<= 2 points) | FAIL 4.7 | FAIL 5.8 | FAIL 6.2 | FAIL 7.6 |
| 6 tier labels | FAIL (75 and 50 off by 6 points) | FAIL (no 25 or 75 selections exist) | FAIL (no 25 or 75 selections exist) | FAIL (75 off by 9) |

Much better than before: every over was about +28% and is now -7.4%; underdogs +13.5% and now -10.6%. Every market
still fails accuracy (test 5) and at least one blind rule (test 2). Test 6 fails for spread and total by construction
(every line is a coin flip), so those boards need to drop the 25/75 tiers or use alternate lines.

### Correction, 2026-12-30: test 4 was first scored on the wrong set

The bar says "best three **per board**". My scorer took the best three of **every** selection, which gave +32.5%, +38.7%
and +33.2%. Those figures are not the bar's test. The pricing author's side pointed this out; the scorer is fixed and the
limits are unchanged. The verdict does not change.

### "The bar cannot be met on a 0.1 CPU server" (`docs/POINTS_BETTING.md` on the pricing branch)

Not established. The timing is consistent with mine, so the hours per window are plausible. But `sim-bar.mjs` scores
test 4 on every selection (copying my error), so the replays it says are needed for that test are overstated. What would
still bind is tests 2 and 5: the author reports some board-tier and parlay failures even at 400 replays, which I could not
check because the replay files are not committed. Nothing shows that the current linear price can pass (it fails test 5).

Test 1, read of the code: the price takes public rosters (now including attributes), schedule and talent setting, and
its season simulation uses its own generator. Not checked: that every attribute it reads is visible to GMs.

Not run: test 3, and the realistic, extreme and later-window arms. They cannot turn a fail into a pass.

## Division and champion: keep OFF

Eight held-out leagues x 200 seasons, preseason.

| test (limit) | division | champion |
|---|---|---|
| 2 blind rules (never above 0) | pass, every selection -14.1% | pass, every selection -47.6% |
| 4 best 3 (upper <= 15%) | FAIL +48.5% [32.3, 63.6] | not passed: -2.1% [-42.3, 37.9] |
| 5 accuracy (error above noise <= 2 points) | FAIL 4.4 | pass 0.5 |

Test 4 here is scored on every futures selection, which is stricter than the bar's per-board rule, because the harness
builds no futures boards. Division fails test 5 regardless. Champion's only failure is that stricter measure, with a very
wide range, so it is **undecided rather than disproved**; at -47.6% on every selection it is also a poor bet to offer.
Test 6 and the futures boards were not scored.
