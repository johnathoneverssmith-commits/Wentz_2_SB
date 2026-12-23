# Smaller fantasy competitions and placement mappings

Analysis only; nothing is retuned or implemented. **The owner approved the scope only** (2026-12-23): small
humans-only leagues may use fewer fantasy teams when their player pool cannot support ten.

**Placement mapping E (equal area) is APPROVED for first-playtest modelling and playtesting only**, for F < 10 fantasy
teams, leaving F = 10 as approved. Reference: owner reply "Approve equal-area, but don't commit yet",
2026-12-23T14:43:30Z, message `382c2d0c-ba87-8b66-b431-f0be59bb8f9d`, in the designer's session. T and Q below are
kept for comparison only.

Each of these is separate and **not approved**: competition sizing; odd team counts and byes; season-length
normalisation (weekly pay stays win 20, tie 10, loss 5, high score +10, unnormalised); any change to the equal
240 allowance; the flat +300 top-up of `docs/ECONOMY_SMALL_LEAGUES.md`.

The code supports only ten teams, so **every figure for 4, 6 or 8 fantasy teams is
fantasy forced on.** Futures are not modelled.

- **PROJECTION:** arithmetic from the rules, equal-skill teams, ties ignored.
- **ACTUAL RESULT:** my simulation (`python3 analysis/economy/sizing.py` -> `artifacts/economy/sizing.json`), 1,000
  leagues x 10 seasons per scenario, seed 20261222, spec `a4518e3` (reference `885983914760`). The designer's
  uncommitted model edits were not available here; the tables were transcribed from its message and are asserted.

Sizes analysed (the designer's arithmetic; the fantasy agent has yet to validate them):

| NFL teams / fantasy teams / weeks | 4/4/18 | 6/6/15 | 8/8/14 | 10/10/18 | 12/10/22 |
|---|---|---|---|---|---|

| Mapping | 4 teams | 6 teams | 8 teams |
|---|---|---|---|
| T, first N rows | 200/120/70/70 | +40/20 | +10/10 |
| Q, rank percentile | 200/70/20/10 | 200/120/70/20/10/0 | 200/120/70/70/20/10/10/0 |
| E, equal area | 142/58/14/2 | 168/80/52/16/8/0 | 184/100/70/46/18/10/4/0 |

All three equal the approved table at ten teams.

## 1. Income per human per season (PROJECTION)

Weekly pay is higher per head in a smaller competition only through the high-score bonus (10 / teams per week).

| | 4 teams | 6 teams | 8 teams | 10 teams, 18 weeks | 10 teams, 22 weeks |
|---|---|---|---|---|---|
| Weekly | 270 | 212.5 | 192.5 | 243 | 297 |
| Placement, T / Q / E | 115 / 75 / 54 | 86.7 / 70 / 54 | 67.5 / 62.5 / 54 | 54 | 54 |
| Allowance | 240 | 240 | 240 | 240 | 240 |
| **Total, T** | 625 | 539 | 500 | 537 | 591 |
| **Total, Q** | 585 | 523 | 495 | 537 | 591 |
| **Total, E** | 564 | 507 | 487 | 537 | 591 |

Placement issued per season is (humans x placement per human); the rest of the table is unissued.

| Table total, issued with 1 human -> all seats human | 4 teams | 6 teams | 8 teams | 10 teams |
|---|---|---|---|---|
| T | 460: 115 -> 460 | 520: 87 -> 520 | 540: 68 -> 540 | 540: 54 -> 540 |
| Q | 300: 75 -> 300 | 420: 70 -> 420 | 500: 63 -> 500 | 540: 54 -> 540 |
| E | 216: 54 -> 216 | 324: 54 -> 324 | 432: 54 -> 432 | 540: 54 -> 540 |

**ACTUAL, realistic mixes** (humans with different skill, AI filling): when every seat is human, the averages match the
projection. With one human (engaged, stronger than the AI) placement is higher: T / Q / E give 131 / 98 / 71 at 4 teams,
106 / 93 / 73 at 6, 86 / 82 / 72 at 8, and 76 at 10. No scenario had any player-season above the informational 1,000
gross threshold. Full mixes (4: 1, 2, 4 humans; 6: 1, 3, 6; 8: 1, 4, 8; 10: 1, 2, 10) and standard errors are in the
JSON.

## 2. Engaged player: balance and tickets (ACTUAL RESULT)

Median spendable balance at the end of season 10, **every fantasy seat human** (mixed profiles):

| | 4 teams | 6 teams | 8 teams | 10 teams, 18 weeks | 10 teams, 22 weeks* |
|---|---|---|---|---|---|
| T, no betting | 1057 | 887 | 778 | 884 | 992 |
| Q, no betting | 979 | 841 | 754 | 884 | 992 |
| E, no betting | 954 | 801 | 706 | 884 | 992 |
| T, betting | 959 | 830 | 644 | 699 | 955 |
| Q, betting | 879 | 756 | 620 | 699 | 955 |
| E, betting | 809 | 680 | 563 | 699 | 955 |

\* 12 NFL teams, 10 in fantasy.

- **Tickets:** 2.94 to 3.00 a season (from season 2) in every row. Event access holds under all three mappings.
- **Mapping matters less than season length.** At 8 teams the three mappings span 72 Credits without betting, against a
  shortfall of 106 to 178 from the 18-week ten-team league.
- With one engaged human, medians are higher under every mapping (e.g. 8 teams: 831 / 812 / 783).

## 3. Betting caveats (sensitivity only)

- A 4-team league has two games a week. The betting rows use an abstract board and **assume one can be filled; this is
  not a board result.** That question is with the betting agent.
- A minimum of three participants is an unapproved implementation default; if it stands, betting rows with one or two
  humans would not occur.

## My reading, written before the approval

E does what it says: the same expected placement, 54, at every size, and the least issuance. It also leaves the 6 and
8-team leagues furthest behind, because nothing offsets their fewer weeks. T ends closest to the ten-team season total
at 6 and 8 teams but is generous at 4. E was chosen (playtest only); it keeps placement opportunity equal, and T would have kept
season totals closer. The approved weekly amounts and allowance are the same in all cases.

## Limitations

Fixed behaviour profiles; random team scores; AI teams have no skill edge; even team counts only (odd counts need byes
and are open); roster feasibility and AI-draft completion are not tested here; no adaptive or collusive play.
