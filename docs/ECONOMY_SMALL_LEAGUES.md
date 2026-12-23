# Replacement income for leagues without fantasy

Analysis only. **Every option here is a proposal. None is approved, and nothing is implemented.** The owner asked for
replacement income to be modelled (2026-12-23).

**Later the same day** the owner approved, in scope only, smaller fantasy competitions for these leagues
(`docs/ECONOMY_SIZING.md`). If that is built, replacement income is needed only where even a smaller competition
cannot be supported.

4, 6 and 8-team humans-only leagues are too small for a fantasy draft (`docs/ECONOMY_FORMATS.md`). Their managers get the
240 allowance only, which buys about 1.5 event tickets a season against 3 in a league with fantasy.

Run: `python3 analysis/economy/replacement.py` -> `artifacts/economy/replacement.json`. 600 leagues x 10 seasons per
scenario, seed 20261222, spec `a4518e3` (reference `885983914760`). No futures. Ticket price 160 and limit 3 are
provisional, and every figure below depends on them.

## Options

| Option | What a manager gets on top of the 240 allowance |
|---|---|
| None | nothing (today's position) |
| Flat 150 / flat 300 | a fixed top-up (390 / 540 in total), paid with the allowance installments |
| Results | the approved fantasy amounts, paid on the franchise's **own** games: win 20, loss 5, top score in the league +10 |
| Results + placement | the same, plus the first 4, 6 or 8 rows of the approved placement table on the final standings |

## Results

Benchmark: a 10-team league with fantasy. Engaged managers, median balance at the end of season 10, all-engaged
leagues. Tickets are the average per season from season 2.

| Option | 4 teams | 6 teams | 8 teams | Tickets (4 / 6 / 8) |
|---|---|---|---|---|
| **Benchmark, 10 teams** | 852 | | | 3.0 |
| None | 120 | 120 | 120 | 2.1 / 1.7 / 1.7 |
| Flat 150 | 58 | 20 | 20 | 2.8 / 2.8 / 2.8 |
| **Flat 300** | 899 | 899 | 899 | 3.0 / 3.0 / 3.0 |
| Results | 824 | 345 | 265 | 3.0 / 2.9 / 2.9 |
| Results + placement | 1018 | 862 | 698 | 3.0 / 3.0 / 3.0 |

Flat 150 ends lower than nothing because players can then afford to spend almost everything on tickets.

Mixed leagues (engaged, skilled, weak and inactive managers, plus casual and hoarder in larger ones). The **weak**
manager's median, and inequality within a league (Gini, 0 is equal):

| Option | Weak median (4 / 6 / 8) | Gini (4 / 6 / 8) |
|---|---|---|
| Benchmark, 10 teams | 465 | 0.12 |
| Flat 300 | 899 / 899 / 899 | 0.07 / 0.08 / 0.08 |
| Results | 435 / 250 / 215 | 0.19 / 0.25 / 0.30 |
| Results + placement | 887 / 550 / 285 | 0.09 / 0.15 / 0.19 |

With betting on (all engaged, median): flat 300 gives 670 / 812 / 805; results gives 484 / 339 / 290.

## What separates the options

- **Flat 300** restores ticket access in every size with the least new machinery: it uses the existing installments.
  It rewards nothing, and pays an absent manager the same as an active one.
- **It conflicts with an approved rule.** The allowance is approved as equal across formats. A top-up for small leagues
  must be approved as a separate grant, or as a change to that rule.
- **Results** keeps a reason to win, but pays less in 6 and 8-team leagues because they play 15 and 14 weeks. It favours
  strong franchises, and it still pays a manager who does nothing, since the team plays anyway.
- **Results link Credits to football.** A bought boost wins more games, which earns more Credits. Treating each ticket as
  worth the measured +3 quarterback effect (1.9 points, an upper bound), a buyer in a mixed league gains about 13 to 21
  Credits a season from three tickets, against 480 spent. Small, but it does not exist in fantasy leagues. In an
  all-engaged league it cancels out.

## Recommendation (mine, for the owner to decide)

For a first playtest, **a separate flat top-up of 300** for leagues without fantasy (75 per window in 4-team leagues, 150
per window in 6 and 8-team leagues). It matches ticket access, adds no new reward rules, and can be removed cleanly.
If winning should matter in small leagues, use results + placement instead, and expect weak managers in 8-team leagues
to stay short.

## Limitations

- Franchise strength is invented: half the fantasy skill edge plus random noise (standard deviation 4 points). With 0 or 7 the engaged
  medians move little; 0 removes the gap between weak and engaged managers. Scores are a
  stand-in, not engine games.
- Every seat is a human. With computer teams in the league (an odd number of managers, or one or two managers), results
  pay depends on beating them; not modelled.
- Fixed behaviour profiles. No collusion through trades between managers, no losing on purpose, no adaptive play.
- The 300 figure is tuned to the provisional ticket price and limit. If those change, it must be re-run.
