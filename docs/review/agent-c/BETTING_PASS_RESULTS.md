# Betting pass bar: results on pricing `9a894fa1` (Agent C), 2026-12-30

Run exactly as `BETTING_PASS_BAR.md`; the bar was not changed. Code `12429c87` (pricing files unchanged through
`cc4bb2eb`), full 1987-player pool, held-out seeds 790081+ derived from the SHA. 4-core container, run alone.
Raw scoring: `node analysis/economy/betting/analyze.mjs <outdir> --bar`; runs: `run_bar.sh <code> <outdir> <arm>`.

## Verdict so far: keep moneyline, spread, total and parlay OFF

Main arm, 12 leagues x 400 replays, amplified, first window. 95% intervals over leagues. Per point staked.

| test (limit) | moneyline | spread | total | parlay |
|---|---|---|---|---|
| 2 blind rules (never above 0) | FAIL: quoted over 70% +0.6% [0.3, 0.9]; board tiers 75 and 50 | FAIL (narrowly): board tier 50, upper +4.8% | FAIL (narrowly): board tiers, upper up to +12.5% | FAIL: board tier 75 +2.7% [2.1, 3.4] |
| 3 studying GM | not run | not run | not run | not run |
| 4 best 3 with own simulation (upper <= 15%) | FAIL +32.5% [25.6, 40.3] | FAIL +38.7% [31.7, 46.9] | FAIL +33.2% [30.3, 36.1] | pass -5.6% |
| 5 accuracy, error above replay noise (<= 2 points) | FAIL 4.7 | FAIL 5.8 | FAIL 6.2 | FAIL 7.6 |
| 6 tier labels | FAIL (75 and 50 off by 6 points) | FAIL (no 25 or 75 selections exist) | FAIL (no 25 or 75 selections exist) | FAIL (75 off by 9) |

Much better than before: every over was about +28% and is now -7.4%; underdogs +13.5% and now -10.6%; moneyline best
three +111% on my earlier leagues and now +32.5%. Test 4 is the clear failure: a GM who replays the block still wins
about a third of the stake on three picks. Test 6 fails for spread and total by construction (every line is a coin flip),
so those boards need to drop the 25/75 tiers or use alternate lines.

Test 1, read of the code: the price takes public rosters (now including attributes), schedule and talent setting, and
its season simulation uses its own generator. Not checked: that every attribute it reads is visible to GMs.

Not run: test 3, and the realistic, extreme and later-window arms. They cannot turn a fail into a pass.

## Division and champion

Running (arm 4, 8 leagues x 200 seasons).
