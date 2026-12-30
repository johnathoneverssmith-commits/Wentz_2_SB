# Simulating book: what could surprise us late (2026-12-30, measured on ef290c89)

## 1. Private game plans (test 1). Act on this before freezing

The study prices by replaying the whole league document, with no human choices in it. In the product, a human GM's game
plan is stripped from what other members receive (`privacyView.ts`, `stripOthersGamePlans`), while rosters and depth
charts are public (`blocks.ts`, `gameSeed` comment; read, not exercised). So a book that replays the real document would
put private plans into public odds, which **fails test 1**. It must replace every human plan with a public default before
simulating, or the owner must rule that odds may reflect plans. How far replaced plans then move the accuracy (tests 4
and 5) is **not measured**; the study's "no model error" assumption no longer holds there. The book must also draw its
own seeds, never the league secret.

## 2. Failures that 8 leagues cannot resolve

From 16 leagues (their 8 and my 8), normal approximation. Figures are leagues needed for the upper bound to clear the
limit, if the true value equals what those 16 showed. Lines not listed need 8 or fewer. A new pricing version changes
these figures.

| line | observed | limit | 50% chance of pass | 80% chance of pass |
|---|---|---|---|---|
| moneyline test 2, board 25 | -4.5% | 0 | 23 | 46 |
| total test 2, board 25 | -5.1% | 0 | 13 | 27 |
| parlay test 5, error above noise (points) | 1.2 | 2 | 11 | 22 |
| moneyline test 5, error above noise (points) | 1.7 | 2 | 7 | 14 |
| spread test 2, board 25 | -6.9% | 0 | at most 8 | 10 |

**Decided (owner, 2026-12-30):** main arm 48 leagues, other game arms 24, one look, no limit changes; recorded in
BETTING_PASS_BAR.md. Cost on this container: about 21 hours plus futures.

## 3. GM counts (test 6): pass so far

2, 3, 4, 5 and 6 GMs: 16/16 league-windows get a full board in all four game markets (bar: at least 95%). Team
assignment beyond the three drawn is deterministic by seed. Must be re-run on the frozen version.

## 4. Still running or not started

Realistic, extreme and later-window arms and the test-3 training leagues: running (`run_arms.sh`). Test 3 itself: not
yet fitted. Futures on the simulating book: not run.

## 5. Preview arms (8 leagues each; the bar needs 24, so none of this is a pass of the bar)

**Realistic setting** (seeds 545809–16, tests 2, 4, 5 and 6 only):

| market | result |
|---|---|
| moneyline | clears tests 2, 4, 5, 6 |
| spread | clears tests 2, 4, 5, 6 |
| total | clears tests 2, 4, 5, 6 |
| parlay | **fails test 5**: signed error -2.5 points (limit 1.5); error above noise upper 4.1 (limit 2) |

Parlay also failed test 5 on the main setting's fresh leagues (upper 2.3). The signed miss here is past the limit
itself, so more leagues may not rescue it.

**Extreme setting** (seeds 546809–16, same tests and size):

| market | result |
|---|---|
| spread | clears tests 2, 4, 5, 6 |
| moneyline | fails test 2 on quoted under 30% (-4.4%, upper +0.5) and board 25 (-4.4%, upper +2.5) |
| total | fails test 2 on board 25 (-5.1%, upper +2.8) |
| parlay | fails test 5: error above noise upper 2.1 (limit 2); signed error +0.9 passes |

The moneyline and total failures are intervals crossing zero around a negative value, the pattern section 2 expects
more leagues to resolve. Parlay's signed error was -2.5 at realistic and +0.9 here, so its miss moves with the setting.
