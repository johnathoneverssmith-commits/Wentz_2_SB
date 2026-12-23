# Economy across league formats

Analysis only. No parameter is retuned and nothing is implemented. **Futures are not modelled** (approved: they sit in
the first window's board and use a pick), so no figure here covers them.

- **Spec:** `885983914760e759eed81b4240fd79ec499517e3` (`claude/dreamy-mendel-jfpg6q`); its model is the one at `a4518e3`.
- **Approved baseline:** weekly win 20, tie 10, loss 5, high score +10, the same in every format; allowance 240;
  placement 200/120/70/70/40/20/10/10/0/0. A playtest baseline, not a claim that formats are equivalent.
- **Runs:** `python3 analysis/economy/formats.py` -> `artifacts/economy/formats.json`. 600 leagues x 10 seasons per
  scenario, seed 20261222, the same random draws in every format (a shorter season sees the first weeks of a longer one).
  Standard errors of the paired differences quoted are under 6 Credits. Ranges are the 10th to 90th percentile of
  individual players in season 10. None of this covers uncertainty in the behaviour assumptions.

| Layout | Weeks / betting windows | League | Fantasy in the real game |
|---|---|---|---|
| 18/4 | 18 / 4 | NFL; humans-only 10 teams | yes |
| 18/4 | 18 / 4 | humans-only 4 teams | **no** (too few players) |
| 15/2 | 15 / 2 | humans-only 6 | **no** |
| 14/2 | 14 / 2 | humans-only 8 | **no** (refused under 150 players) |
| 22/2 | 22 / 2 | humans-only 12 | yes |

A fantasy draft needs 150 eligible players (120 picks plus a margin) and enough at each position (`poolShortfall` on
#157, `a8a6621`). The fantasy agent reports 16 eligible players per NFL team, so 64, 96 and 128 in 4, 6 and 8-team
leagues (not measured here). **4, 6 and 8-team humans-only leagues have no fantasy. Every fantasy figure below for 6 and
8 teams is hypothetical: fantasy forced on.** Their real case is under "Without fantasy".

## Answer

**Without betting, the gap comes from the number of fantasy weeks.** Engaged player, mean balance at the end of season
10, against 18/4 (887):

| Change | No betting | Betting | Betting, 7-point pricing error |
|---|---|---|---|
| 18 -> 14 weeks only (4 windows) | -251 | -200 | -199 |
| 4 -> 2 windows only (18 weeks) | 0 | +90 | +114 |
| both (the 8-team shape) | -244 | -128 | -114 |

With betting, fewer windows mean fewer picks and so less expected loss, which offsets part of the shortfall. Betting
starts from a lower base (696, or 663 with pricing error). The two effects are not exactly additive (-18, -29).

The season-1 difference is only the missing weekly pay (-55). It grows because balances under 800 carry over whole, so
a smaller yearly surplus accumulates for years.

**The earlier 716 against 895** (medians) also mixed in a different set of managers (8 against 10). Holding the people
fixed, that mix *raises* the 14/2 engaged mean by about 24, so it was not the cause.

## The eight measures

Same ten people in each layout (3 casual, 3 engaged, 1 skilled, 1 weak, 1 hoarder, 1 inactive; fantasy has no AI).
The figures are for the engaged profile, per season, without betting unless stated.

| Measure | 18/4 | 15/2 (hypothetical) | 14/2 (hypothetical) | 22/2 |
|---|---|---|---|---|
| 1. Weekly fantasy Credits | 249.8 | 208.2 | 194.3 | 305.4 |
| 2. Per played week | 13.87 | 13.88 | 13.88 | 13.88 |
| 3. Placement awards | 62.0 | 61.4 | 61.0 | 62.3 |
| 4. Allowance | 240 | 240 | 240 | 240 |
| 5. Gross issuance (= after recovery; no debt arose) | 551.7 | 509.6 | 495.3 | 607.7 |
| 6. Stakes (betting on) | 435 | 212 | 206 | 238 |
| 6. Net betting result | -33 | -16 | -16 | -18 |
| 6. Net result, 7-point pricing error | -43 | -20 | -20 | -24 |
| 6. Peak outstanding reservation | 225 | 158 | 153 | 178 |
| 7. Event spending (tickets) | 480 (3.00) | 479 (3.00) | 478 (2.99) | 480 (3.00) |
| 7. Removed by carryover | 50 | 22 | 15 | 99 |
| 8. Season-10 balance, median (p10-p90) | 888 (704-1095) | 763 (375-988) | 684 (290-939) | 995 (859-1199) |
| 8. Same, betting on | 699 (299-1068) | 614 (263-957) | 542 (237-918) | 954 (703-1212) |
| 8. Outstanding recovery | 0 | 0 | 0 | 0 |

The balance is the spendable amount before the season's carryover is applied. Event access is essentially unchanged:
the ticket limit binds in every format.

**Recovery stress test** (every player starts season 1 owing 200; 50% of eligible income):

| | 18/4 | 15/2 | 14/2 | 22/2 |
|---|---|---|---|---|
| Recovered in season 1 | 199.9 | 199.2 | 198.5 | 200.0 |
| Still owed after season 1 | 0.1 | 0.8 | 1.5 | 0.0 |
| Season-10 median | 868 | 665 | 550 | 993 |

The short formats feel a debt for longer, because they have less surplus to rebuild with. Random weekly corrections
(10% flipped) changed nothing material and created no debt.

## Formats with fantasy, with the human counts they support

A humans-only league has as many teams as its managers, rounded up to even, at least four; 10 and 12 teams need that
many managers (or one fewer). So one, two and four humans have fantasy only in the NFL format. AI fills fantasy to ten.
All humans here are engaged.

| Humans, league | Weekly | Per week | Placement | Median, no betting | Median, betting |
|---|---|---|---|---|---|
| 1, NFL | 258 | 14.3 | 75 | 930 | 788 |
| 2, NFL | 256 | 14.2 | 73 | 917 | 772 |
| 4, NFL | 253 | 14.1 | 68 | 908 | 735 |
| 10, NFL or 10-team | 243 | 13.5 | 54 | 853 | 634 |
| *6, 6-team (hypothetical)* | 208 | 13.9 | 62 | 760 | 626 |
| *8, 8-team (hypothetical)* | 191 | 13.7 | 58 | 640 | 511 |
| 12, 12-team (10 in fantasy) | 297 | 13.5 | 54 | 965 | 916 |

The two GMs left out of fantasy in a 12-team league are not in that row; they receive the allowance only.

## Without fantasy: allowance and betting only

Options for replacing the missing fantasy pay are in `docs/ECONOMY_SMALL_LEAGUES.md` (proposals, not approved).

The 4, 6 and 8-team humans-only leagues. All humans engaged; 240 allowance, no weekly or
placement pay.

| Per season | 4 teams (18/4) | 6 teams (15/2) | 8 teams (14/2) |
|---|---|---|---|
| Gross issuance, no betting (of which relief) | 304 (64) | 240 (0) | 240 (0) |
| Event tickets, no betting / betting | 2.2 / 1.8 | 1.8 / 1.8 | 1.8 / 1.8 |
| Stakes / net result | 247 / -21 | 107 / -9 | 108 / -9 |
| Peak outstanding reservation | 151 | 91 | 92 |
| Removed by carryover | 0 | 0 | 0 |
| Season-10 median, no betting | 120 | 120 | 120 |
| Season-10 median, betting (p10-p90) | 128 (52-235) | 97 (23-199) | 98 (24-200) |

- Without fantasy an engaged player buys about 1.5 tickets a season in the long run (240 against 160), not 3. The ten-
  season average of 1.8 includes spending the starting balance.
- **Relief depends on the window count.** It tops a low balance up to 120 at a window opening. Four-window leagues pay
  it; two-window leagues never do, because each 120 allowance installment already reaches that floor. Relief amounts are
  provisional, not approved.

## Other factors, one at a time

| Factor | Effect on the engaged season-10 mean |
|---|---|
| Late turns never / always seeing the last block's winnings | 13 or less |
| Buying all tickets at the first window instead of spreading them | 23 or less |
| Two windows with 6 picks each instead of 3 (18 weeks, betting) | 786 -> 757 (4 windows: 696) |

**Behaviour assumptions**, 14/2 minus 18/4 without betting: as modelled -244; everyone engaged -263; nobody more
skilled than autopilot -281; the 8-manager mix -234; lineup required -244. The direction and rough size hold.

## Limitations

- Fixed profiles and one betting strategy each; no adaptive or adversarial play.
- Betting uses an abstract 3N board. **Not checked:** whether a small humans-only league has enough games to fill it
  (four teams play two games a week); the approved rule fails closed if it cannot.
- Fantasy is assumed to run the league's own regular season in every format, with random team scores, not box scores.
- The designer reports an implementation default of at least three participants for betting (not approved). If it
  stands, the betting figures for one and two humans above would not occur.
- Events are positive self tickets only, flat 160, limit 3. Futures, parlays, departures and late joins are not modelled.
- The 14/4 and 18/2 layouts exist in no league; they only isolate one factor.

## Normalisation (separate from the approved baseline; not tested, not proposed for now)

Keep the approved per-week amounts for the first playtest. The larger difference is not season length but whether a
league has fantasy at all: without it, event access roughly halves. That is worth an owner decision before small leagues
are offered an economy. It is separate from weekly-pay normalisation. If equivalence is wanted later, the thing to equalise is the expected
season total of weekly pay, and the rounding and tie rules would need their own approval.
