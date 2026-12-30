# Fortune shop as tilts on the random events: spec (Agent C), 2026-12-30, revision 3

Replaces revision 2 (separate fortune rolls), which is what `fortune.ts` builds today. Owner direction, relayed by Agent A:
purchases change how likely a team's **existing** random events are to be good or bad, and how big they are; they replace
nothing; a team nobody invests in keeps the default odds; 75% ceiling on good or bad; saving should pay. The ladder is approved for the
playtest (owner's answer relayed by Agent A, 2026-12-30); refunds are still my recommendation, not ruled on. Nothing here is merged, deployed or switched on.

## The rule

The league's events are drawn exactly as today (same count die, categories and sizes). **With no purchase on a team, the
existing code path runs unchanged**, so its events are what they would have been.

With a purchase, a tilted event is drawn in two steps: first its side (good or bad), then which event among those possible
on that side, by the existing weights. The side's chance is the event's default chance plus what was bought:

`good = default good + Boost - Jinx + Protect`, held between 25% and 75%.

**The default** is 49% good when every category is possible. It is lower when one is not: with nobody hurt, "back early"
cannot happen and the default is about 43%. The shop must show "adds N points", not a fixed total.

**Owner and fans events are never tilted** (a Jinx on them can get a GM fired). Their chance stays as it is; the shift
comes out of the injury, rating, cap and free-agent appeal events.

## Ladder (per team, per checkpoint; preseason and trade deadline)

| price | events tilted | added to the bought side | sizes minor / moderate / severe | value per 100 points |
|---|---|---|---|---|
| 100 | one | +6 | default 50/35/15 | 0.20 |
| 250 | one | +21 | default | 0.28 |
| 500 | all | +21 | 35/45/20 | 0.33 |
| 750 | all | +26 (Jinx +24) | 10/45/45 | 0.37 (Jinx 0.35) |
| 1100, Boost only | all, at **both** checkpoints of a season | +26 | 10/45/45 | 0.50 |

"Value" is the expected gain in (good size minus bad size), in size steps (minor 1, moderate 2, severe 3), with two events
per checkpoint (Medium). It rises with price, so **saving pays**. It is arithmetic, not simulated wins. Sizes change only
on the bought side. "One" means one of the team's events, picked by the hidden draw.

- **Protect** (own team, blind): 100 adds 5 points of good to every event, 300 adds 15. Same ceiling.
- **Raise the stakes is dropped.** The ladder now sells size directly.
- One Boost, one Protect per team per checkpoint. Two Jinxes on one target: the dearer applies, the other is refunded at
  the reveal. A team jinxed at one checkpoint cannot be jinxed at the next (public by then).
- Kept from revision 2: any other team may be jinxed; buyers are named at the reveal; the Jinx buyer's two betting bars;
  a team the hooded figure hit gets no bad event, so a Jinx on it is refunded; the sealed-card suspense screen; drawn on
  the server from the league's hidden key at the checkpoint.

## Zero events, and events Off

| case | what happens (recommended) |
|---|---|
| league has events **Off** | no shop: hidden, purchases refused (the setting locks when the league starts) |
| team gets **no event** (only on Low: 1 chance in 3; Medium and High always give at least one) | full refund at the reveal |
| 1100 tier, one of its two checkpoints gives no event | half refunded |
| "all events" bought, team gets just one | no refund: the price covers the window, whatever it brings |
| mock simulator (no events there) | no shop |

I recommend refunds over forcing an event: forcing one would add to the default events, which the owner ruled out.

## Never sell without a chance

Owner rule (relayed): no event is ever forced, but a buyer must always have a real chance of one.

| case where a buyer could have **zero** chance | handling |
|---|---|
| events Off | refuse. **The built `buy()` does not check this**; it must, along with the shop view |
| mock simulator (rolls no events) | refuse. `buy()` does not check this either |
| Jinx on a team the hooded figure hit (no bad event possible) | refund at the reveal |
| the checkpoint has already been rolled | refused today (`windowFor`) |

Low is not such a case: a team still has a 2 in 3 chance of an event. Every other team and side has at least one possible
event (cap is always possible). Read from code, not exercised.

## Money

Start 600; an average 10-team GM earns about 537 a season (fantasy weekly pay about 243, placement 54, allowance 240).
Weekly fantasy pay is now paid even with no lineup set (owner, 2026-12-30), and lineups are per block. So a GM who never
spends has about 850 at the first deadline and 1137 after season 1: **750 is reachable in a one-season playthrough, 1100
only just after it.** Fantasy pay must actually be running, and the allowance is paid only when betting is open unless
the owner decides otherwise (O4).

## What it costs to build

`fortune.ts` changes from extra rolls to a tilt inside `drawEvent` (slots 11 and 21 go away); the ladder, the Raise
removal, refunds for no-event windows, the two-checkpoint purchase, shop text and `howItWorks.ts`. Tests needed: with no
purchases the events are identical to today's; realised good share matches default plus purchase over many seeds; never
above 75% or below 25%; owner and fan odds unchanged. Purchases table, ledger, betting hooks and redaction stay.

## Decisions for the owner

| # | decision | recommendation |
|---|---|---|
| O1 | the ladder above | yes, as a playtest start |
| O2 | owner and fans events untouchable by Boost and Jinx | yes (simpler than letting only Boost move them) |
| O3 | zero events: refund | yes |
| O4 | pay the allowance with betting off; 600 start | yes to both |
| O5 | shop on by default | no: chosen per league |
| O6 | buy at the season-end checkpoint too | no: it only reaches the playoffs |

**Not measured:** the value of each tier in wins; how often a category is impossible in real seasons. For scale, a
starting quarterback out costs about 18.6 win-rate points a game (`analysis/economy/shop/impact.ts`), and a severe Jinx
on all of a team's events can do that.
