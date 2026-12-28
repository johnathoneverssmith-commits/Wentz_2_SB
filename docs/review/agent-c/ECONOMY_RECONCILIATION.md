# Economy: approved versus pending (Agent C)

Written 2026-12-28. A reconciliation, **not** a merge of the economy documents and not an approval. It enables nothing.

**Sources.** Code: `master` `5c9d145`. Design: `claude/dreamy-mendel-jfpg6q` `88598391`
(`docs/points_economy_design.md`, register §14.0). Balance analysis: `claude/dreamy-wozniak-ksdsf9` `b2960b25`
(`docs/ECONOMY_BALANCE.md`). Calibration method: `claude/exciting-franklin-ysgrws` `976dd73b`. Approval record:
`docs/handoff/APPROVALS.md` on `claude/affectionate-ritchie-024n57` `994ce7d3` (A owns it; where this file and that
record differ, that record wins). The designer's later, uncommitted addendum (§14.3) was sent to the owner as a patch and
is not reconciled here.

## 1. Approved (for playtesting and modelling only)

| Decision | Value | In code on `master` | Checked |
|---|---|---|---|
| Shared checkpoint disclosure; no viewing required | | betting settlement; reward posting only on `block.disclosable` | code read |
| Seasonal allowance, equal per human, split over the format's windows | 240 | `economy/config.ts`; paid only as betting windows open, so not at all with betting off | code read |
| Recovery | 50% of each eligible grant, floored, capped at the debt; payouts and refunds never | `ledger.ts`, `RECOVERY_ELIGIBLE` | code read |
| Season placement, ten places | 200/120/70/70/40/20/10/10/0/0 | `fantasyRewards.ts` `TEN_PLACE` | run |
| Equal-area mapping for F < 10 | totals exactly 54F; F=4 is 142/58/14/2 | `placementTable` | run for F=1..10 |
| AI ranked, never paid; its amount unissued | | no entitlement row for an AI or ownerless team | code read |
| Weekly win/tie/loss, high score | 20/10/5, +10 to each tied human; every format | `RULE_VERSIONS` | code read |
| Three picks per window; a parlay or future is one pick | 3 | draft | not re-checked here |

Placement tables the mapping produces (F = teams in the fantasy competition):

| F | ranks 1.. |
|---|---|
| 2 | 100/8 |
| 3 | 124/34/4 |
| 4 | 142/58/14/2 |
| 6 | 168/80/52/16/8/0 |
| 8 | 184/100/70/46/18/10/4/0 |
| 10 | 200/120/70/70/40/20/10/10/0/0 |

**Rewards cannot be paid today:** `REWARDS_APPROVED` is false, `FANTASY_REWARDS_ENABLED` is also required, and nothing in
`online/src` calls `consumeLeague`. Turning rewards on therefore needs a runner as well as a switch, and as written it
would read the outbox from cursor 0 and pay every past week.

The design register also records owner approval for betting form (exclusive draft, futures inside the board, own-team
rule, fail closed when validated markets cannot fill the board, futures timing). The handoff record restates only some of
these; the rest rest on the design session's record.

## 2. Not approved: decisions for the owner

"Default" is my recommendation, not a decision. Code values are what a server would use today if switched on.

| # | Decision | Code today | Recommended default | Consequence of the default |
|---|---|---|---|---|
| 1 | Production activation of betting | off (`BETTING_ENABLED`, per-market `BETTING_MARKETS`) | stay off; decide per market from the calibration results | no betting in live leagues yet |
| 2 | Production activation of rewards | off, and no runner | stay off until (3) is decided and a runner exists | no fantasy pay |
| 3 | Weekly pay to a team whose GM set no lineup | paid | require a human-set or delegated lineup before rewards go on | model: inactive season-10 mean 1652 falls to 1265; casual 1405 to 1248 |
| 4 | Allowance to an inactive member | paid | decide together with (3) | model: inactive 1652 falls to 855 with both gates |
| 5 | Starting balance | 600 | keep for playtest | a late joiner starts close to a veteran |
| 6 | Event ticket price and limit (release with events) | not on `master` | 160 and 3, as first knobs | model median 895; price is the most sensitive single value |
| 7 | Margin | 4.5% games, 15% futures | do not set until calibrated; see the calibration report | a margin smaller than the pricing error loses to a selective drafter |
| 8 | Stake and exposure limits | 10 to 100; parlay 50; 25% of available; 250 open; futures 200 a season; payout cap 800 | keep for playtest | bounds the loss from any mispricing |
| 9 | Odd team counts, byes, competition sizing, season-length scaling of weekly pay | mapping covers 1 to 10 | leave unscaled for playtest | short seasons earn less weekly pay (8-team: 195 against 250) |
| 10 | Carryover, balance cap, relief | not on `master` | carryover as proposed; cap 2000 as a safety limit | the cap almost never binds in the model |

Model figures in rows 3, 4, 6, 9 and 10 are the balance analyst's, under invented behaviour profiles, on an 8% margin and
the earlier spec. I have not rerun them; they show direction, not size.

## 3. Checks run

- `points_economy_model.py check` on `88598391` (Python, about 35 s): **all checks passed**, including conservation and
  the funds-gap timeline for every modelled format.
- `placementTable` for F = 1..10: whole numbers, totals 54F.
- Balance analyst's `balance.py`, `formats.py`, `sizing.py` and engine probe: **not rerun**.

## 4. Stale or conflicting text (for the file owners to fix)

1. `docs/POINTS_BETTING.md` still says a settlement is posted when the owner's reveal marker covers the result, and that
   a departed GM's bets settle "by the reveals of every human GM". The code settles at the league checkpoint and reads no
   reveal marker.
2. `online/src/betting/config.ts` says a future never uses single-game room. `service.ts` counts every open stake,
   futures included, against the 250 limit, and futures also against their own 200. The code matches the design rule
   ("seasonal futures budget and the overall exposure limit"); the comment is wrong.
3. The model and the balance analysis use an 8% margin; the code holds 4.5% on games and 15% on futures.
