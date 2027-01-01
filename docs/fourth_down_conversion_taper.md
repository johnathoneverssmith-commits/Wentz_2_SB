# Fourth-and-long conversion taper

> **STATUS: ON HOLD. Draft experiment, not for the alpha.** The product owner decided not to merge a fourth-down simulation change before alpha. Nothing on this branch is to be tuned or re-recorded as part of the alpha integration; it is preserved so the work can be picked up after playtesting. The audit PR (#144) keeps the analysis; this branch keeps the engine change.

## Where it stands (measured, 3,000 paired games, `docs/fourth_down_taper_measurements.txt`)

| Fourth-down conversion | real | master | this branch |
|---|---|---|---|
| 4-5 yd | 51.5% | 54.4% | 52.8% |
| 6-9 yd | 30.7% [25.3, 36.8] | 42.5% | 38.3% [35.5, 41.1] (still +7.6 pp above real) |
| 10+ yd | 22.8% | 25.3% | 19.9% [17.6, 22.5] (2.9 pp below real; a 4,000-game run on other seeds read 22.4%) |

## Why the taper has not given a consistent calibration
Measured facts: it lowers every long bucket, moves 6-9 yd only about a third of the way to the real rate, and overshoots 10+ in this sample. The real 6-9 yd target is itself uncertain (244 attempts, +/-5.5 pp), and the sim's 10+ reading moves by about 2.5 pp between samples.
Likely reasons (not separately tested): (1) it is a single linear slope applied to one engine-wide nudge, so it cannot fit a 6-9 yd shortfall and a 10+ shortfall at once; (2) the nudge is not the only thing that makes long fourths convert (air-yards and the completion model also depend on distance), so scaling it alone cannot close the gap; (3) the real target is thin for fourth-and-long. A proper fix probably needs a distance-specific fourth-down term fitted on a larger real sample, or a change in the conversion model itself. Do not tune the current slope to this sample.

## Compatibility concerns (kept separate from the statistical correction)
- Same-seed determinism holds (rerun identical before and after), but **4.5% of games end with a different final score and 0.6% (about 1 in 170) with a different winner.**
- **In-progress online leagues:** a game's play-by-play is rebuilt from its seed on the running engine, so for about 4.5% of not-yet-archived games the rebuilt broadcast would disagree with the recorded score. Deploying between seasons avoids this.
- **Historical replay:** past-season games are never re-simulated (the archive lacks the inputs), so they are unaffected. Current-season replays are the exposed ones.
- **Solo leagues:** a save remembers its engine build and asks before playing on a different one.
- The re-recorded fingerprint (`4b5c61c3` to `71c2a9df`) is a consequence, not evidence of correctness.

Proposed simulation correction. Needs explicit approval because it changes simulation results. Evidence base: `docs/audit_strategy_fourth_down.md` (on the audit PR) and `analysis/48_fourth_down_audit.ts` (real nflverse 2023-25 regular season, 11,666 fourth-down decisions).

## The defect
The completion nudge `calib.thirdDown`, fitted to third downs overall, was added to every snap from third down on. On fourth and 6+ it left the engine converting 42.8% (6-9 yd) and 28.7% (10+) of its tries against the NFL's 30.7% and 22.8%. Play-calling (when a team goes for it) was already realistic and is untouched.

## The change
`src/engine/sim.ts`: on fourth down the nudge is scaled by `fourthLongTaper(ydstogo)`: 1 through three yards, down 0.16 per yard to a floor of 0.2. Third down is untouched. TS only; the Python mirror has no such term.

## Measurements (`analysis/50_fourth_down_compat.ts`, 3,000 games, same seeds and teams before and after, shipped 2026 pool, talentScale 1)
Full output: `docs/fourth_down_taper_measurements.txt`. Before = master `fc1ec3d`; after = this branch.

**Expected statistical corrections**

| Fourth-down conversion | before | after | real (2023-25) |
|---|---|---|---|
| 1 yd | 71.0% | 71.0% | 68.9% |
| 2-3 yd | 61.1% | 61.2% | 60.2% (2 yd), 54.5% (3 yd) |
| 4-5 yd | 54.4% [51.4, 57.4] | 52.8% [49.8, 55.8] | 51.5% |
| 6-9 yd | 42.5% [39.7, 45.4] | 38.3% [35.5, 41.1] | 30.7% [25.3, 36.8] |
| 10+ yd | 25.3% [22.8, 28.1] | 19.9% [17.6, 22.5] | 22.8% |

The correction moves the long distances toward the NFL. It does not close the whole gap: 6-9 yd is still above the real interval, and 10+ in this run is slightly below it (the audit's 4,000-game run on other seeds read 22.4%), so the taper's slope is a first-order fit, not a tuned one. A follow-up could refit it on a larger sample; this PR does not tune to noise in 244 real attempts.

| Third-down conversion | before | after |
|---|---|---|
| 1 / 2-3 / 4-5 / 6-9 / 10+ yd | 71.1 / 60.3 / 54.4 / 43.8 / 23.8 | 71.1 / 60.4 / 54.4 / 43.9 / 23.8 |

Unchanged within sampling, as intended (the taper only applies when `down === 4`).

| League level | before | after |
|---|---|---|
| points per team-game | 22.24 | 22.19 (paired change -0.05) |
| home win rate | 52.5% | 52.7% |
| margin SD | 14.96 | 15.16 |
| mean home margin | 0.97 | 0.94 (paired change -0.026, SE 0.038, not significant) |
| fourth-down tries per game | 2.834 | 2.834 |

Scoring, wins and margins are statistically unchanged. `test/engine-realism.test.ts`, `engine-parity`, `engine-gameplan`, `engine-staff`, `engine-synergy`, `team-strength` (62 tests) and `online/test/passing-volume.test.ts` (17) pass (local, not CI); the passing-volume baseline was not re-measured and did not need to be.

## Compatibility (not statistical corrections)
- **Determinism holds.** A rerun with the same seed is identical before and after (`rerun identical: true`).
- **Games change.** 95.5% of same-seed games end with the same final score; 4.5% differ, and 0.6% (about 1 in 170) have a different winner. These are games with a fourth-and-4+ snap that no longer converts.
- **Fingerprint.** `test/engine-qb-effect.test.ts` pins a hash of 120 games and had to be re-recorded (`4b5c61c3` to `71c2a9df`). That re-record is a consequence of the change above and is **not** evidence that it is correct; the evidence is the tables above.
- **Browser (solo) leagues.** A save remembers the engine build it was played on and asks for confirmation before playing on a different build (`engineVersion`). Stored results and stored play-by-play are not recomputed.
- **Online leagues.** A game's play-by-play is rebuilt from its seed on whatever engine is running (`regenerateBroadcast`). A league mid-season on deploy day would, for about 4.5% of its not-yet-archived games, rebuild a broadcast whose final score differs from the stored result. Mitigation: deploy between seasons (archived games keep their recorded trace and are never re-simulated), or accept a visible mismatch for current-season games. Open question for the owner: is an in-flight alpha league worth protecting?
- **Historical replay:** past-season games are not replayed (see the audit PR); they are unaffected.

## Revert
Revert `src/engine/sim.ts` and the fingerprint in `test/engine-qb-effect.test.ts`.
