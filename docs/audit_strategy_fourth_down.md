# Audit: high_floor strategy variance, and fourth-down realism

Scripts: `online/dev/strategy_floor.audit.ts` (+ `online/dev/vitest.audit.config.ts`), `analysis/49_strategy_floor_summary.ts`,
`analysis/48_fourth_down_audit.ts`. Raw outputs were kept out of the repo.

## 1. Does `high_floor` lower the bad tail?

**Method.** 48 leagues (seeds 5000-5047), every team an Expert CPU, fantasy-drafted to 53 players. Strategy is assigned by
(team slot + league) mod 8, so each strategy holds each draft slot equally often. Every team then plays 34 engine games
(random opponents, home/away alternating, `talentScale` 1.5, the new-league default): **192 team-seasons and 6,528 team-games per
strategy**. Two conditions: roster-only (everyone on the default plan) and roster + each strategy's CPU game plan
(`STRATEGY_PLANS`). Intervals are 95% bootstraps over team-seasons (1,000 resamples).

| high_floor vs balanced | roster only | roster + CPU plan |
|---|---|---|
| mean margin | +2.50 [1.34, 3.67] | 0.00 [-1.04, 1.03] |
| win % | +6.2 [2.7, 9.6] | +0.2 [-2.8, 3.4] |
| games lost by >=17 | 9.1% vs 12.3%: -3.2 pp [-4.9, -1.5] | 10.4% vs 10.0%: +0.4 pp [-1.1, 2.0] |
| 5th-percentile margin | -21 vs -24 | -21 vs -21 |
| margin SD | 14.81 vs 14.60: +0.20 [-0.26, 0.63] | 14.09 vs 14.17: -0.08 [-0.49, 0.29] |
| one-score win % (|m|<=8) | +1.6 [-1.2, 4.4] | -0.5 [-3.5, 2.5] |

Team-season blowout-loss rate falls 1.4 pp per point of mean margin. After adjusting for that, high_floor's residual is
+0.32 (SE 0.36) roster-only and +0.57 (SE 0.34) with the plan; its margin-SD residual is -0.09 (SE 0.13) and -0.03 (SE 0.11).
Other strategies do move the tail beyond their means (pass_heavy +2.5 pp blowouts, SE 0.4; trenches_first -0.62 SD, SE 0.12).

**Reading.** The roster-building half of high_floor produces older (26.98 vs 25.75 average age) and, in this league, stronger
rosters (top-30 overall 66.8 vs 66.3), so it loses fewer blowouts *because it is better*, not because its games are less
volatile. It does not narrow the margin spread. The "no big swings" part of the old description is **not supported**. (The
earlier plan-only tournament, `analysis/42_strategy_tournament.ts`, found -0.53 SD on a fixed roster; combined with the
roster that effect is not distinguishable from zero here.) With its plan on, high_floor is a balanced-strength team.

**Change.** Description only: the identity headline now reads "Prioritizes proven veterans and filling needs: older, ready-now
rosters" (`aiStrategy.ts`). No tuning changed; GM identities and roster diversity are untouched. The roster-only strength edge
(+2.5) is noted but left alone (approved tuning; the plan, which is what the game plays, nets to 0.0).

## 2. Fourth down

Real baseline: nflverse play-by-play 2023-25 regular season, fetched from the nflverse-data release (not committed):
11,666 fourth-down decisions (kneels/spikes excluded) in 816 games. Sim: 4,000 games of the 2026 pool, ~53,700 decisions. Wilson 95%
intervals; plays treated as independent (slightly narrow).

Call (P(go)) and conversion (P(first down | go)) were measured separately.

**Call, before any change:** 2.99 goes/game real vs 2.74 sim; overall go share 20.9% vs 20.4%. By distance (real/sim %):
1 yd 71.2/70.1, 2 yd 41.6/48.2, 3 yd 30.0/27.6, 4-5 18.7/16.8, 6-9 8.1/10.8, 10+ 7.2/6.9. By field position the sim is within
3.3 pp everywhere (largest: opp 1-10, +5.7). By game state, trailing 1-8 late is 44% vs 51%, tied late 23% vs 13%. Cells that
differ are few and small, no systematic pattern: **call selection is realistic; left unchanged.**

**Conversion, before:** overall 57.3% vs 54.7%. By distance (real/sim %): 1 yd 68.9/71.0, 2 yd 60.2/61.1, 3 yd 54.5/59.8,
4-5 51.5/55.6, **6-9 30.7/42.8 (intervals [25.3,36.8] vs [40.2,45.3])**, 10+ 22.8/28.7. Cause: the `thirdDown` completion
nudge (fitted to third downs overall) rides every snap from the third down on, regardless of distance, which over-converts long fourths.

**Change — NOT in this PR; proposed separately** (branch `fix/fourth-and-long-conversion`, because it changes simulation results and needs its own approval) (`src/engine/sim.ts`, TS-only; the Python mirror has no such term): on fourth down the nudge is scaled by
`fourthLongTaper(ydstogo)` = 1 through 3 yards, falling 0.16 per yard to a floor of 0.2. Third down is untouched.

**Conversion, after the proposed change** (4,000 games, measured on the separate branch's engine): overall 55.6% vs 54.7% (intervals overlap); 6-9: 36.9 vs 30.7 (intervals just touch),
10+: 22.4 vs 22.8, 1-5 yd within 2-6 pp (all intervals overlap). Not tuned further, to avoid fitting noise in 244 real attempts.

## 3. Checks
These were run with the proposed change applied; the engine change is not part of this PR, so this PR leaves the engine byte-identical to #143.
