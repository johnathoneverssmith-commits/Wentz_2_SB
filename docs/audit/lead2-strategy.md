# Lead 2: strategy evidence

Local measurements on master `57f51164`'s engine (no engine file is changed on this branch). 4-core cloud container, Node 22.
Every run sets the reference pool to `ui-source/src/data/pool-2026.json` explicitly, so none is affected by REL-004.

## Method

`analysis/50_strategy_holdout.ts` deals the real players to random teams, by position, so the rosters are ones the dials
were never tuned on: 6 reshuffled leagues, 192 team-leagues, 12 games each. Each game is played twice on one seed,
rosters and venue: standard plan, then the plan under test. The unit is the team-league, not the game. Figures are points
of margin a game, plus or minus 1.96 standard errors. "Fit" is how well the roster suits the dial; the slope is margin per
one standard deviation of fit. Seed 61000000. Summary: `analysis/50_strategy_holdout_summary.ts`.

**How to read it.** 35 rows were examined, so one or two intervals would exclude zero by chance alone. A row on its own is
weak evidence; the same slope at two talent settings is stronger, though those runs share rosters and seeds.

## Dials, Amplified talent (1.5), opponent on the standard plan

| Plan | Overall | Best-fit third | Worst-fit third | Slope on fit |
|---|---|---|---|---|
| Pass rate +15 | −1.09 ±0.68 | +0.41 ±0.99 | −2.24 ±1.25 | +1.14 ±0.66 |
| Pass rate −15 | −0.15 ±0.73 | +0.64 ±1.04 | −0.63 ±1.27 | +0.69 ±0.72 |
| Blitz +100 | +0.36 ±0.51 | +1.02 ±1.01 | −0.29 ±0.84 | +0.59 ±0.50 |
| Blitz −100 | +0.05 ±0.49 | −0.54 ±0.86 | +1.02 ±0.90 | −0.86 ±0.48 |
| QB runs +100 | +0.16 ±0.75 | +1.66 ±1.17 | −0.71 ±1.29 | +1.18 ±0.74 |
| QB runs −100 | −0.16 ±0.53 | −1.19 ±0.93 | +0.45 ±0.83 | −0.87 ±0.51 |
| Heavy personnel 40/40/20 | −0.37 ±0.65 | −0.19 ±1.02 | −0.09 ±0.90 | −0.05 ±0.65 |
| Spread 85/12/3 | +0.44 ±0.65 | +0.33 ±1.17 | +1.45 ±1.05 | −0.64 ±0.65 |
| Workhorse back (0) | −0.26 ±0.36 | −0.14 ±0.70 | −0.09 ±0.51 | −0.23 ±0.36 |
| Committee (50) | +0.06 ±0.33 | +0.33 ±0.65 | +0.11 ±0.56 | −0.11 ±0.33 |
| Kickoffs +100 | −0.19 ±0.65 | −0.32 ±1.10 | −0.32 ±1.25 | +0.28 ±0.65 |
| Returns +100 | +0.04 ±0.65 | +1.09 ±1.06 | −0.94 ±1.11 | +0.80 ±0.64 |
| Fourth down, red zone +100 | −0.05 ±0.22 | | | |
| Fourth down, red zone −100 | −0.06 ±0.21 | | | |
| Fourth down, opponent half +100 | +0.17 ±0.27 | | | |
| Fourth down, own half +100 | +0.03 ±0.25 | | | |
| Fourth and short +100 | +0.18 ±0.28 | | | |
| Fourth and long +100 | −0.04 ±0.11 | | | |
| Two-point +100 | +0.28 ±0.51 | | | |
| Two-point −100 | +0.00 ±0.07 | | | |
| Rookies +100 | −0.66 ±0.47 | | | |
| Rookies −100 | −0.24 ±0.34 | | | |

Fourth-down, two-point and rookie dials have no fit measure, so only the overall figure is given.

## Realistic talent (1.0)

| Plan | Overall | Best-fit third | Worst-fit third | Slope on fit |
|---|---|---|---|---|
| Pass rate +15 | −0.91 ±0.74 | +0.64 ±1.22 | −2.34 ±1.35 | +1.20 ±0.72 |
| Pass rate −15 | −0.29 ±0.70 | +0.37 ±1.23 | −1.63 ±1.34 | +0.92 ±0.69 |
| Blitz +100 | +0.21 ±0.48 | +0.50 ±0.83 | −0.07 ±0.80 | +0.78 ±0.47 |
| QB runs +100 | +0.14 ±0.71 | +1.35 ±1.23 | −1.09 ±1.26 | +1.14 ±0.69 |
| Run lean + heavy personnel (TE fit) | −0.63 ±0.68 | +0.48 ±1.10 | −2.19 ±1.20 | +0.89 ±0.67 |
| Pass lean + QB runs (QB fit) | −1.23 ±0.75 | +0.86 ±1.16 | −4.03 ±1.31 | +1.87 ±0.70 |

## CPU philosophies (talent 1.5, opponents rotating through all eight CPU plans)

| Philosophy | Overall vs the standard plan |
|---|---|
| Offense first | +0.07 ±0.61 |
| Defense first | +0.27 ±0.41 |
| Pass | −0.62 ±0.69 |
| Run | −0.45 ±0.63 |
| High floor | −0.17 ±0.62 |
| High ceiling | +0.23 ±0.54 |
| Trenches first | −0.37 ±0.56 |

No philosophy's game plan is detectably better or worse than the standard plan on a random roster. This measures the game
plan only, not how each philosophy builds a roster.

## Per play, against pace and possessions

| Plan | Per play | Pace and possession |
|---|---|---|
| Pass rate +15 | net yards a dropback 6.71 → 6.23; turnovers 1.01 → 1.28 | run share 41 → 30%; drives 10.44 → 10.87 |
| Pass rate −15 | net yards a dropback 6.71 → 6.86; turnovers → 0.85 | snaps 69.4 → 66.0; drives → 9.82; possession 30.2 → 32.1 min |
| QB runs +100 | sacks 6.3 → 5.8%; net yards a dropback → 6.30 | none visible |
| Heavy personnel | yards a carry 4.45 → 4.59; net yards a dropback → 6.57 | run share → 44% |

These columns describe the team's own offence, so they do not show how the blitz works on defence.

## What this supports

- **No free advantage was found.** No dial at the tested setting is a detectable gain for every roster.
- **Fit matters** for passing, blitzing, quarterback runs and returns: they help the rosters built for them and hurt the
  others. The slopes for the first three hold at both talent settings tested. Returns were tested at 1.5 only.
- **The worst mistakes are bad fits.** Pass lean plus quarterback runs with an immobile quarterback costs about four points a game.
- **Playing rookies ahead of veterans costs about 0.7 points a game now**, the price of the development the dial buys.
- **Not detectable at this sample size:** tight-end quality under heavy personnel alone, the backs' split, kickoff depth, and
  each fourth-down dial. That is not proof they do nothing: effects under roughly 0.3 to 0.7 points would be missed.
  The fourth-down and two-point dials do change decisions (`docs/audit_strategy_fourth_down.md`).
- No tuning is proposed from these results.

## Late-game decisions (STRAT-101 to 104): proposal, not on this branch

| ID | Finding | Frequency (standard plans, talent 1.5) |
|---|---|---|
| STRAT-101 (P2) | Down two after a late touchdown, the standard plan kicks and stays a point behind | 33 of 4,800 games |
| STRAT-102 (P2) | A team down four or more kicks a field goal on the game's last snap | 214 of 4,800 |
| STRAT-103 (P3) | A team leading by up to eight stops the clock in the last two minutes | 946 of 4,800 |
| STRAT-104 (P3) | A trailing team punts in the last minute | 92 punts in 3,000 games |

Win rate when down two after a touchdown, 4,000 forced trials a cell:

| Time left | Kick | Go for two |
|---|---|---|
| 0:00 | 0% | 25.1% |
| 0:30 | 0.9% | 25.1% |
| 1:00 | 2.5% | 25.3% |
| 1:55 | 5.5% | 23.3% |

`test/engine-gameplan-levers.test.ts` pins the standard plan's kick as deliberate, so changing it is a policy decision.

A trial patch (`proposals/late-game-decisions.patch`, about 20 lines in `src/engine/sim.ts`) was played against the current engine on the same 3,000 seeds:

| | Current | Patched | Paired difference |
|---|---|---|---|
| Points a team, home | 23.02 | 22.97 | −0.053 ±0.031 |
| Points a team, away | 21.79 | 21.75 | −0.038 ±0.031 |
| Punts a game | 7.51 | 7.46 | −0.055 ±0.008 |
| Field goals tried | 3.49 | 3.41 | −0.074 ±0.010 |
| Spikes | 0.67 | 0.58 | −0.094 ±0.012 |
| Snaps | 137.72 | 137.70 | −0.02 ±0.05 |

597 of 3,000 games changed in some way and 12 changed result. Cost: any edit in `src/engine/` changes the engine stamp, so
older online play-by-play can no longer be replayed. The engine test suite has **not** been run on the patch.

## Wiring

By code reading, plans reach the postseason both solo (`HybridSimulationService`) and online (`blocks.ts`). Replays use the
stored plan and are refused if the engine has changed. The standalone Mock simulator ignores plans.
One asymmetry: when either team moves a dial, the 62-yard field-goal and fourth-and-15 guards switch on for both teams.
