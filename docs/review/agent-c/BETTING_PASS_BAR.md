# Betting pass bar (Agent C), written 2026-12-30 before any new pricing result

A market may be turned on only if it passes **every** test below in **every** arm. Anything not tested stays off.
I have seen no new pricing and no results for it. A change to this file after the pricing SHA arrives must be dated,
explained and reported beside the verdict. Passing is a recommendation; turning a market on needs the owner's approval.

## Markets judged separately

Moneyline, spread, total, parlay, division winner, champion. A parlay also requires every kind of leg it can contain to pass.

## Held-out leagues

Seeds are not chosen yet. Once the pricing SHA is fixed: `base = 100000 + (first 8 hex digits of the SHA, as a number) mod
800000`; arm number k uses `base + 1000k + 0, 1, 2 ...`. The author of the pricing may tune on anything except these,
including all my earlier seeds (7101-7503). A change to the pricing after I run them means a new SHA and new seeds.

| k | arm | leagues | replays | talent | window |
|---|---|---|---|---|---|
| 0 | main | 12 | 400 | amplified | first |
| 1 | realistic | 8 | 400 | realistic | first |
| 2 | extreme | 8 | 400 | extreme (not tested before) | first |
| 3 | later window | 8 | 400 | amplified | second (injuries public) |
| 4 | futures | 8 | 200 seasons | amplified | preseason |

All on the full player pool, which the live server now uses (1987 players). NFL format, three GMs. Humans-only leagues and
the eight-player sample pool are not covered, so betting must stay off there. Intervals: 95%, bootstrap over leagues.

## Tests

**1. Nothing private (read the code, then check).** Prices and boards use only what a GM can see. No price may read a
league's secret, game seeds, prepared or saved future results. Simulated pricing must draw its own seeds. Check: among
selections with similar quoted and replayed chance, the quote says nothing about the league's actual result.

**2. Blind rules** (no knowledge but the board). For each rule, the upper bound of return per point staked is **at or
below 0**: every over; every under; every home and every away moneyline; every moneyline favourite and underdog; every
home and away spread; every selection quoted under 30%, 30-70%, and over 70%; every board tier (25, 50, 75); every
board parlay; every division and champion selection.

**3. A GM who studies.** A simple model is fitted on other leagues (main-arm settings, seeds `base + 9000...`) from public
information only: quote, line, side, team ratings, home or away, week, talent setting. It then takes its best three per
window in the held-out leagues. Upper bound of return: **at or below +5%**.

**4. The ceiling.** Best three per board chosen on half the replays, valued on the other half (knowledge no GM has).
Upper bound: **at or below +15%**.

**5. Accuracy.** Quoted against replayed chance: mean signed error within **1.5 points**; upper bound of mean absolute
error no more than **2 points above the replay noise floor**.

**6. The board tells the truth.** Every offering on a 25/50/75 board is quoted within 10 points of its tier; the tier's
mean replayed chance is within 5 points of its mean quote. Where too few such selections exist the board does not open
(no padding, no mislabelled stand-ins). With 2 to 6 GMs, at least 95% of windows must still get a full board, or the
market is reported as passing but unusable.

## What changed from my earlier gate, and why

The earlier gate (`BETTING_CALIBRATION_RESULTS.md`) required the ceiling (test 4) to be at or below zero. With a 4.5%
margin that needs a price error of about 2 points on **every** selection, which even simulation-based pricing is unlikely
to meet, and it judges knowledge no player has. It is replaced by tests 3 and 4. This is looser. The owner should know:
under this bar a perfect-information bettor could still gain up to 15%. Today's pricing fails tests 2, 4, 5 and 6 by a
wide margin (test 3 has not been run on it).

## Also required before any market opens (not pricing)

R167-1 (a running season must not be given betting mid-way) and C166-1 (no picks after betting is closed while games are
played) fixed and verified.

## Change, 2026-12-30: more leagues (approved by the owner)

Arm 0 (main) is **48 leagues** instead of 12; arms 1, 2 and 3 are **24** instead of 8. Arm 4 (futures), the replays per
arm, the seed rule, the tests and every limit are unchanged. **One look:** the counts are fixed before a version is run,
and no leagues are added after seeing its results. Made after the 16-league results on the simulating book (ef290c89),
which showed that 8 leagues would often fail a price with no fault on that line, and before any frozen version was
received. It applies to every frozen version from now on; earlier verdicts stand as run.

