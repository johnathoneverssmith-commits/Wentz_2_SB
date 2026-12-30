# Points shop: smallest buildable version (Agent C), 2026-12-30

For a playthrough about two weeks out. A spec, not an approval: nothing here may be merged, deployed or switched on
without the owner, and **no number below is approved** by writing it. Source: `docs/points_economy_design.md` §3.3, §7, §14
on `claude/dreamy-mendel-jfpg6q` `88598391`. Code checked: `master` `45328b7c`.

## What a GM can buy (own team only)

| ticket | price | effect | drawn at random | refund in full if |
|---|---|---|---|---|
| Cap windfall | 120 | cap room this league year | $1M / $2M / $3M (50/35/15%) | never needed |
| Early return | 150 | one injured player comes back sooner | 1 week / 2-3 weeks / rest of season (50/35/15%) | nobody can come back early at that point |
| Rating lift | 250 | one player better for the rest of the season (regular season and playoffs, not preseason) | +1 / +2 / +3 (50/35/15%); the player is drawn, starters favoured; a repeat on the same player counts half | no eligible player |

Left out to stay small: free-agent appeal (100), fan goodwill (80), every opponent-targeted event (not approved).

**Limits:** 3 tickets per GM per season; rating lift once a season; one of each kind per checkpoint. CPU teams never buy.

## When

Buy at any time before a checkpoint; it takes effect at that checkpoint, on the games that follow. Two checkpoints:
**end of preseason** and **the trade deadline**. No buying for the end-of-season checkpoint (its effects fall in next year).
Nothing can be bought while the league is paused or a block is being played.

## What exists and what must be built

| exists | where |
|---|---|
| wallet with `spend` and `refundSpend`, 600 starting balance | `online/src/economy/ledger.ts` |
| the three effects, their storage, replay, and the 50/35/15 tiers | `ui-source/src/state/randomEvents.ts` (`applyEvent`, `TIER_ODDS`) |
| hidden per-league draws | `streamFor`, `hiddenDraws.ts` |
| the checkpoints | `checkpointOnEntry`, called from `online/src/phases.ts` |
| betting's two hooks: refuse a purchase against an open bet; bar that team from the buyer's later bets | `assertNoDependentOpenBets`, `recordEventPurchaseExclusion` |

| to build | note |
|---|---|
| `event_purchases` table (additive) and buy / list / cancel routes, with an idempotency key | spend and both betting hooks in one transaction; repeat-click safe |
| a draw with category and sign fixed | tier, player and variant from the hidden key, label includes the purchase id, so a retry cannot reroll |
| apply at the checkpoint, inside the advance | **must happen before the block is simulated**, must invalidate a prepared block, must respect #166's seal; refund when nothing applies |
| `purchased` and `buyer` on the event record | for the news and for redaction |
| league switch for the shop | off unless set for that league when it is created; a server switch too (avoid R167-1) |
| shop screen, `howItWorks.ts` text, a full-circuit test | refunds on leaving the league, seat change and pause-voided purchases |

The shop works with random events set to Off.

## Money: read this first

With betting off, a GM's only points are the **600 starting balance** plus fantasy rewards if that runner ships. The
approved 240 seasonal allowance is paid only when betting windows open (`betting/draft.ts`), so no betting means no
allowance. 600 buys, for example, one of each (520).

## Not measured

How much a +3 lift changes results at each talent setting. Talent impact amplifies rating changes, so Extreme makes the
250 ticket stronger.

## Decisions for the owner

| # | decision | recommendation |
|---|---|---|
| S1 | prices 120 / 150 / 250 | use them for the playtest |
| S2 | limits above (3 a season, lift once) | use them |
| S3 | three tickets only, own team only | yes; opponent events later or never |
| S4 | starting balance 600 (not approved today) | approve for the playtest |
| S5 | pay the 240 allowance when betting is off | yes: pay it at the same checkpoints regardless, so the shop does not depend on betting |
| S6 | 25% discount for the bottom third of fantasy (designed, not approved) | leave out: needs standings wiring and means little with three GMs |
| S7 | who sees a purchase | everyone, after it has been revealed, marked as bought and by whom (today's rule for human-team events) |
| S8 | on by default for new leagues | no: off unless chosen for that league |

## Priority

The betting pricing review comes first. If time runs short, ship rating lift and early return and drop the cap windfall.
