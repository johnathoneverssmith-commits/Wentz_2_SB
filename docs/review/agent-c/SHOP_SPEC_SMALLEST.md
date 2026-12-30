# Fortune shop (odds tilting): buildable spec (Agent C), 2026-12-30

Replaces the ticket shop of `af8f25ed`. Owner direction reaches me through Agent A. Nothing here may be merged, deployed
or switched on without the owner. The ladder is approved **as a playtest starting point**; other numbers are proposals.

## The roll

At the **end of preseason** and at the **trade deadline**, every team gets one fortune roll: 15% good, 15% bad, 70%
nothing. This replaces today's event count (die and Off/Low/Medium/High) and the end-of-season roll in a league with the
shop on.

Sizes: minor / moderate / severe = 1 / 2 / 3 rating points or $M, or 1 / 2-3 / 4-6 weeks out (early return: 1 / 2-3 /
rest of season), as `randomEvents.ts` has them. A roll with no tilt draws sizes 50/35/15.

## What can be bought (for one named roll)

| item | price | effect |
|---|---|---|
| Boost (own team) or Jinx (another team) | ladder below | sets that team's good (Boost) or bad (Jinx) chance and sizes |
| Protect (own team) | 100 / 300 | halves / quarters the bad chance, applied last |
| Raise the stakes (any team) | 50 | moves 20 points of size odds from minor to severe (from moderate if minor runs out), good and bad alike |

| price | chance | minor / moderate / severe | expected size bought, per 1000 points |
|---|---|---|---|
| 100 | 35% | 50 / 35 / 15 | 3.30 |
| 300 | 60% | 20 / 60 / 20 | 3.18 |
| 500 | 75% | 10 / 45 / 45 | 3.03 |
| 750 | 75% | 0 / 25 / 75 | 2.42 |
| 1000 | 75% | severe | 2.00 |
| 2000 (Boost only) | two rolls, 75% each | severe | 2.13 |

No chance ever exceeds **75%**, however purchases combine. No refund on a miss. Points never expire.

## Combining rules (my proposals)

1. Good and bad are **two separate rolls**, each 15% unless tilted, so a Boost and a Jinx on one team cannot exceed
   100% between them. It means 2.25% of untilted rolls give both.
2. One Boost, one Protect and one Raise per team per roll. Two Jinxes on one target: the dearer applies and the other is
   refunded **at the reveal**, never before (a refusal at purchase would tell the buyer someone else jinxed that team).
3. Order: tier, then Raise, then Protect, then the 75% cap.
4. After a jinx **lands**, its target cannot be jinxed for the next roll.
5. A Raise that would change nothing (1000 and 2000 tiers) cannot be bought on them.
6. Buyers are named when the roll is revealed. A Jinx buyer cannot bet on that team for the rest of the season and
   cannot jinx a team they hold an open bet on (the two hooks exist).

## Buying: the suspense moment

After a Boost or Jinx the buyer can roll a die (or watches it). It is theatre only: it ends on a **sealed card**, not a
number.

- The outcome is not drawn yet and nothing about it reaches the browser. It is drawn on the server at the checkpoint from
  the league's hidden key, with the purchase id in the label.
- The same animation whatever will happen. A reload shows the sealed card; a reload or repeat click cannot charge or roll
  again (idempotency key per purchase).
- The target sees nothing early: a purchase must not change the league document or send a notification.
- Reduced motion: the sealed card appears at once.
- The sealed card stays until the checkpoint reveal, which opens it.

## Money

| season earnings, 10-team fantasy, 18 weeks | points |
|---|---|
| fantasy weekly pay, average team (win 20, loss 5, high score +10) | about 243 |
| fantasy placement, average over ten places | 54 |
| allowance | 240 |
| **average total** / strong (12-6, champion) / weak (6-12, last) | **about 537** / 740 / 420 |

Start 600, once. Fantasy pay is **not approved and nothing pays it yet**; the allowance is paid only when betting is open.
With neither, a GM has 600 for life.

| average GM who never spends | 600+537 per season | without the allowance |
|---|---|---|
| season 1 deadline (approx.) | 850 | 735 |
| end of season 1 | 1137 | 897 |
| end of season 2 | 1674 | 1194 |
| end of season 3 | 2211 | 1491 |

So in a one-season playthrough, 500 is easy, 750 needs the allowance, and 1000 and 2000 cannot really be tested.

**Carry-over already works in code:** wallets are keyed by league and user (`points_accounts`), with no season column and
no expiry or decay. Only deleting the league or account removes them.

## Balance flags

**F1. Saving does not pay.** You asked for saving across seasons to be more cost-effective. In the approved ladder each
dearer tier buys **less** per point (table above), mostly because of the 75% cap. A way to get your intent without
breaking the cap is to add rolls at the top:

| price | what it buys | per 1000 |
|---|---|---|
| 100 | 35%, 50/35/15 | 3.3 |
| 250 | 60%, 20/60/20 | 3.8 |
| 375 | 75%, 10/45/45 | 4.0 |
| 750 | two rolls of the 375 kind | 4.4 |
| 950 | two rolls, 75%, severe | 4.5 |
| 1400 (Boost only) | three rolls, 75%, severe | 4.6 |

**F2. Raise the stakes is the best buy on a high tier**: on the 750 tier it adds about 6 per 1000, twice anything in the
ladder. Either make it 15 points, or price it by the tier it sits on.

**F3. Protect is strong against expensive jinxes**: 300 points cuts a 1000-point jinx from 75% to 19%. I would keep it
(it is bought blind), but it is worth watching.

**F4. A severe jinx hurts but does not cripple.** Measured with `analysis/economy/shop/impact.ts`: every team, 200 paired
games per variant, full player pool, talent amplified (the new-league default).

| change to one team | win rate per game | points margin | worst single team | rough cost over a season |
|---|---|---|---|---|
| starting QB out | -18.6 points | -7.8 | -39 points | severe injury (4-6 games): about 0.7 to 1.1 wins |
| starting QB -3 rating | -5.5 | -2.2 | -14 | from preseason, 17 games: about 0.9 wins |
| best non-QB out | -6.7 | -2.9 | -20 | 4-6 games: about 0.3 wins |
| best non-QB -3 rating | -1.4 | -0.4 | -9 | 17 games: about 0.2 wins |

The averages are over 6,400 games each; the single worst team rests on 200 games and is noisy. The season costs are
arithmetic on the per-game figures, not simulated seasons. The "best" non-QB is picked by rating alone, and a real
jinx draws its player, so most jinxes will do less. I would leave quarterbacks eligible: the worst case is about one
win, the target is shielded for the next roll, and Protect exists. Not measured: depth-poor teams late in a season,
or two injuries at one position.

## To build

Purchases table (additive) with buy, list and cancel-before-checkpoint routes; a ledger `spend` with both betting hooks in
one transaction; tilted draws in `randomEvents.ts`; applied inside the advance, **before the block is simulated**,
invalidating a prepared block and respecting #166's seal; `purchased` and `buyer` on the event record with redaction;
a league switch and a server switch, off by default; shop screen, animation, `howItWorks.ts`, a full-circuit test.

## Decisions for the owner

| # | decision | recommendation |
|---|---|---|
| O1 | keep the approved ladder or make saving pay (F1) | the F1 ladder |
| O2 | two separate good and bad rolls | yes |
| O3 | what a Jinx may hit | ratings, injuries (QB included, F4) and cap only; **never** owner or fan standing (it can get a GM fired) |
| O4 | which teams may be jinxed | any other team |
| O5 | Raise the stakes (F2) | 15 points, 50 |
| O6 | pay the allowance with betting off; approve 600 start | yes to both |
| O7 | shop on by default | no: chosen per league |
