# Economy balance analysis: baseline results

Analysis only. Nothing here enables rewards, betting or events, and nothing here is owner-approved.

- **Spec:** `docs/points_economy_design.md` and `points_economy_model.py` at `a4518e3` (`claude/dreamy-mendel-jfpg6q`). Results were first run against `fc22b2a`;
  on the new spec no mean moved by more than 9 Credits (within noise). The 8-team humans-only case replaces a wrong one.
- **Approved for modelling and playtesting:** allowance 240 per season; weekly win 20, tie 10, loss 5, high score +10;
  placement 200/120/70/70/40/20/10/10/0/0. Approved rules (equal allowance, funds timing, AI never paid, 50% recovery)
  are followed.
- **Everything else is provisional** (starting balance 600, event price 160 and 3-ticket limit, carryover, cap 2,000,
  relief, stake limits, 8% margin). Behaviour, skill, pricing error and correction rates are **hypothetical** inputs of
  this model. No calibrated betting probabilities exist yet, so **every betting number is hypothetical**.

Reproduce (about 2 minutes; engine probe about 20 minutes on 4 cores):

```bash
python3 analysis/economy/balance.py                                        # -> artifacts/economy/results.json
npx tsx analysis/economy/event_effect.ts --seeds 800 --shards 4 --shard 0  # shards 0..3 -> artifacts/economy/event_effect.json
```

**League formats** are compared, factor by factor, in `docs/ECONOMY_FORMATS.md`; it supersedes the humans-only
figures below where they differ. In particular, 4 and 6-team leagues have no fantasy and 8-team fantasy is marginal.

## Model

600 leagues of 10 GMs over 10 seasons per main scenario (300 leagues for sensitivity and strategy, 5 seasons for
strategy), seed 20261222. Fantasy is a real 10-team schedule with random weekly scores, so rank, record and high score
are consistent with each other. Betting is the exclusive 3×N draft, three picks each. Profiles: **casual** (sets 60% of
lineups, 1 ticket), **engaged** (3 tickets, flat 40 stakes), **skilled** (+8 fantasy points a week; bets only when it can
see an edge), **weak** (−5 points; max stakes), **hoarder** (never spends), **inactive** (autopilot, never spends).
"Unlucky" is read from the 10th percentile. Standard errors of the headline means are about 2 to 27 Credits, so smaller
differences are noise. They do not cover the uncertainty in the behaviour assumptions, which is much larger.

## Baseline (release 1: fantasy and positive self events, no betting)

Median end-of-season balance:

| Profile | Season 1 | Season 3 | Season 10 | p10–p90, season 10 | Tickets a season |
|---|---|---|---|---|---|
| hoarder | 1135 | 1601 | 1703 | 1575–1880 | 0 |
| inactive | 1095 | 1559 | 1637 | 1548–1777 | 0 |
| casual | 940 | 1313 | 1390 | 1291–1539 | 1 |
| skilled | 710 | 935 | 1020 | 851–1188 | 3 |
| engaged | 655 | 790 | 895 | 702–1080 | 3 |
| weak | 580 | 550 | 470 | 205–824 | 3 |

- **Income** for an engaged GM is about 550 a season (240 allowance, 250 weekly, 62 placement); three tickets cost 480.
- **Inflation:** net inflow before carryover decay is 249 per GM per season and does not fall. Balances still level off,
  because carryover keeps only 40% above 800.
- **Concentration** (Gini within a league, season 10): 0.12. It reflects who spends more than who wins.
- **Fantasy success barely controls event access.** The weak profile still averages 3.0 tickets. The count limit, not
  the balance, is what binds for most players.
- **Late joiner** (season 4, start 600): median 775 at the end of season 6 against 866 for an engaged veteran. Starting
  balance is close to a veteran's holding, so a newcomer is not far behind, and is ahead of weak veterans.
- **League size:** fantasy takes 10 humans. In a 16-GM league the other six end each season at 120 against a median of
  852 for those enrolled (Gini 0.33).
- **Humans-only, 4 or 10 teams** has the NFL's 18 weeks and four windows, so the baseline above applies.
- **Humans-only, other sizes** have shorter seasons and two windows. In an 8-team league (14 weeks) an engaged GM
  earns 195 in weekly pay, not 250, and ends season 10 at a median 716 (mean 671 against 889 in the NFL shape); the
  weak profile ends at 250. The allowance is equal across formats; weekly pay is not. This assumes fantasy runs the
  league's own regular season with AI filling ten teams.
- **1, 2 or 10 humans** (the rest AI): an engaged human earns about 335, 328 and 297 in fantasy a season, falling as
  stronger humans replace autopilot opponents. Total issuance scales with the number of humans, as approved.

## Findings, in priority order

### 1. The betting margin cannot absorb the pricing error being discussed
A bet pays better than break-even when the true probability exceeds the quoted one by more than a threshold that
depends on how odds are built: `p × m` for the design's `1/(p(1+m))`, and `p × h/(1−h)` for the #156 code's `(1−h)/p`.

| Quoted p | Design, 8% | #156 singles, 4.5% | #156 two-leg parlay, about 8.8% compounded |
|---|---|---|---|
| 75% | 6.0 points | 3.5 | 7.2 |
| 50% | 4.0 | 2.4 | 4.8 |
| 25% | 2.0 | 1.2 | 2.4 |

This is arithmetic, not simulation. A flat ±5-point tolerance on the mean would allow
profitable 50% and 25% offerings (the calibration analyst has replaced it with an expected-value rule, `976dd73` on
their branch). Mean calibration alone also understates the edge, because an exclusive draft takes the most underpriced
offerings first; the model's selective bettor does that, with a simple random error per offering. In the model, a GM who sees the true probability and bets only good offerings gains
about 40, 175 or 270 a season at an offering-level error spread of 3, 7 or 10 points (100 stakes, no events). At 10
points that exceeds fantasy weekly income. Seeing the error exactly is an upper bound.

With no edge, **passing beats every betting policy tested**. Random betting loses the profiles about 27 to 45 a
season (up to about 120 at 100 stakes on 25% offerings), and takes the weak profile's season-10 median from 470 to 290.

### 2. Who gets paid while absent is the largest open balance choice

| Season-10 mean | weekly pays autopilot, allowance paid to inactive | lineup required | no inactive allowance | both |
|---|---|---|---|---|
| inactive | 1652 | 1265 | 1252 | 855 |
| casual | 1405 | 1248 | 1405 | 1248 |
| engaged | 889 | 889 | 889 | 889 |

Under the permissive reading, doing nothing ends with more Credits than playing and spending. Part of that is simply
not buying tickets (compare the hoarder, 1714). Even with both gates an absent member still receives placement
(approved: absence does not disqualify).

### 3. Event price and count decide whether balances feel scarce

| Change from baseline (engaged, season-10 median 895) | Median |
|---|---|
| price 100 / 250 | 1204 / 310 (at 250 the ticket is affordable at only 59% of window opens) |
| limit 2 / 4 tickets | 1171 / 270 |
| weekly win 10 / 30 (mean) | 433 / 1075 |
| allowance 160 / 320 (mean) | 532 / 1052 |
| placement halved / doubled (mean) | 814 / 1009 |
| starting balance 300 / 900 (mean) | 816 / 909 (affects season 1 mostly) |
| carry rate above 800: 0% / 100% (mean) | 837 / 1223; hoarder 1347 / 1926 |
| balance cap 1,200 / 4,000 (mean) | 889 / 890; hoarder 1200 / 1708 |

The 2,000 cap almost never binds in ten seasons. There is no issuance clamp (approved); allowance, weekly and
placement pay cannot exceed 980 a season. The carryover rule is what bounds hoarding.

### 4. Credits to football: the effect is real, the loop back is weak
Engine probe, 51,200 paired games, talent scale 1.5, without staffs, weather or carried injuries:

| +3 on one starter | Margin per game (95%) | Win probability per game (95%) |
|---|---|---|
| quarterback | +1.90 (1.64 to 2.17) | +4.7 pts (4.0 to 5.5) |
| top receiver | +0.99 (0.78 to 1.20) | +2.5 pts (1.7 to 3.2) |

Held for a full season, the quarterback figure is roughly 0.8 wins (a straight extrapolation). The E3 ticket draws +1 to
+3, so its expected effect is smaller. Fantasy success buys little extra access (above), and NFL success earns Credits
only through own-team bets, which a buyer is barred from for that season. So no self-reinforcing loop was found in
release 1.

**Coordinated pair** (hypothetical, later betting): A buys a lift for A's team and B backs that team. If the quote
ignored the lift (not verified), a +4.7-point gain at 8% margin is worth about +0.01 per Credit staked at a 50% quote
and +0.10 at 25%, and is still negative at 75%. At 100 stake and a few games, that does not repay a 250 ticket through
the pair alone; futures were not modelled.

### 5. Corrections and recovery
Checkpoints (four a season) to clear a debt at 50% of eligible income:

| Debt | allowance only | allowance and average weekly | no eligible income |
|---|---|---|---|
| 70 | 3 | 2 | never |
| 130 | 5 | 3 | never |
| 200 | 7 | 4 | never |

"Never" is the approved no-expiry rule meeting an unpaid inactive member. Random weekly flips at 1% or 10% left no debt
outstanding at season ends, because balances are rarely near zero; debt needs a large downward correction after
spending, such as a placement restated from 200 to 70. After an ordinary loss (not a debt), 100 is earned back within one window and 250 in three.

### 6. Spec problems, now fixed
The six problems first reported against `fc22b2a` (bets per window, payment timing, assumed tie rate, stale text,
missing clamp in the script, independent reward draws) are addressed in `a4518e3`; its `check` command passes here.
Its earlier tables are withdrawn by the designer. Its model and this one make different behaviour assumptions, so their
balances are not directly comparable.

Still open: `correct()` on #156 (`852f1ba`) records a shortfall without keeping an amount owed.

## Proposed tuning (not approved; for the designer and owner)

1. **Keep betting off** until calibration shows no band with positive expected value. State the acceptance rule per band
   as on expected value at the quoted odds, not a flat ±5 points.
2. **Decide the absent-member rules** before rewards go on. Requiring a human-set (or delegated) lineup for weekly
   rewards is the smaller change; it also lowers casual income by about 160.
3. **Playtest 160 per ticket with a limit of 3** as they stand. Treat price and limit as the first knobs to turn.
4. Decide what a GM beyond fantasy's 10 places earns.
5. Carryover as proposed does its job. The 2,000 cap can stay as a safety limit; it is not a tuning tool.
6. Decide whether weekly pay should differ between season lengths.

## Limits

- Six fixed profiles and a small strategy grid **do not show the economy is exploit-proof**. No adaptive or learning
  adversary, reward-timing search, tanking, parlay, futures or multi-account draft blocking was modelled.
- Not modelled: the worst-record draft order after the first window, parlays and futures, own-team stake halving,
  futures (approved: they sit in the first window's board and use a pick), relief beyond the profiles' behaviour, members leaving (the approved forfeiture), opponent-targeted events, and the
  non-rating events (cap, injury return, appeal, fan goodwill).
- Fantasy scores are a random-draw stand-in, not engine box scores. Skill differences are assumed.
- No real account or financial data was used.
