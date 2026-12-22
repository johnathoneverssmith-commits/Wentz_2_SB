# Betting calibration (Agent B)

**Status: calibration NOT STARTED. No market is validated; recommendation for every market is "leave off".**
Waiting for the betting and economy agents to confirm pricing, offering identity, board rules and reference SHAs.

## References

| What | SHA | State |
|---|---|---|
| `master` | `ed2977602f3055eac99f7500be54e513de1d1c78` | no betting code |
| `claude/points-betting` (PR #156, draft) | `852f1ba86b4543ecb8e1172ed2d6fd71269fd34a` | read only; the fixed 3N board is not in it |
| `claude/elegant-noether-gfx4z6` (PR #157, fantasy) | `ec63efa` | reported by the economy agent |
| PR #155 (preparation) | `6b9dbe8` | reported by its agent to the economy agent |
| Economy design | none | uncommitted, not readable |

## Board conventions (economy agent's reply, 2026-12-22)

**Owner-approved, as relayed by the economy agent:** N offerings near each of 75%, 50% and 25% (estimates, never guarantees); parlays on the board, each counting as one selection; payouts inverse to estimated probability with one pricing and rounding method and consistent margin treatment; division and championship futures, offered in the first eligible window; fail closed rather than replenish or enable unvalidated markets.

**Economy agent's recommendations, NOT approved:** bands of ±5 points around each target; band on the model probability before margin, conditional on no push (push rule stated per market, stake refunded); parlay probability estimated with correlation; one margin applied once to a parlay. All numerical limits are provisional. Whether futures count among the 3N is unstated; assume they do until the betting agent says otherwise.

A ±5 band and a ±5 calibration tolerance together would let an offering's true probability sit 10 points from its target. Both need the owner's decision together.

## Preliminary observations at `852f1ba`

From reading the code plus normal-distribution arithmetic. **No engine simulation was run**, so none of these is a calibration result.

| # | Observation | Proposed change (not approved) |
|---|---|---|
| 1 | Spread and total sit on the posted line, so they are about 50% by construction. With one line per market, a 75% offering can only be a moneyline with an expected margin near 8.9 points (6.9 for 70%, at margin sd 13.2). | None yet; measure how often quotas fill. Fail closed otherwise. |
| 2 | A 75% parlay needs two legs of about 0.87 each. Two 50% legs give a 25% parlay. | Expect parlays mostly in the 25% band. |
| 3 | The discrete normal gives a moneyline tie about 3% mass near an even game; playoff games cannot tie. | Measure the engine tie rate and replace. |
| 4 | Parlays multiply vigged, floored leg odds: hold about 8.8% (2 legs) and 12.9% (3 legs) against 4.5% for singles. | Apply one margin to the combined probability, or document the compounding. |
| 5 | Legs must be in different games, but one team can appear in two weeks of a block. Those legs share pricing error and injuries. | Parlay legs share no team. |
| 6 | The 1.05 odds floor pays above fair when q > 0.952. | Exclude such offerings. |
| 7 | Team strength is rescaled to a 5-point league spread times talent scale, over only the league's teams. | Test small humans-only leagues separately. |
| 8 | Pricing omits coaching, depth charts, injuries, synergy and weather, all of which the engine uses. | The held-out study decides whether public inputs are enough. |

## Planned method (to be fixed before any held-out sample is drawn)

* **Truth:** the TypeScript engine, with the franchise options a real block uses (talent scale, weather, staffs, depth, injuries carried across a block). Seeds come from a study-only namespace. No prepared result, saved game or league random stream is read.
* **Quotes:** the betting module's pure board function, fed only `PricingInput`.
* **Unit of replication:** the generated league. Offerings within a league are dependent, so intervals are bootstrap intervals clustered by league; single-offering frequencies get Wilson 95% intervals.
* **Split:** fit leagues and held-out leagues use disjoint seeds. Any refit uses fit leagues only; held-out is read once per pricing version. A version change means new held-out seeds.
* **Strata:** market type, band, roster spread (balanced / typical / lopsided), CPU strategy mix, talent scale, season stage and weeks ahead within a block, league format and size, N.
* **Sample size:** from a pilot on fit leagues, sized so the half-width of the held-out 95% interval on each band-by-market mean error is below the break-even gap in the table under the activation rule (about ±1 point for 25% singles). Cells that cannot reach it are reported as inconclusive.
* **Metrics:** quoted minus empirical frequency (signed and absolute), reliability table, Brier score against the base-rate reference, share of offerings whose true probability falls outside its band, bettor expected value at the quoted odds.
* **Futures:** whole-season engine replications per league, including the real tiebreakers and bracket, not the pricing module's simplified one.
* **Informed bettor:** re-score each offering with what a GM can see and the pricing cannot (own depth chart, injuries, game plan), and report the expected value of the best selections made that way, per market.
* **Output for the economy study** (`docs/economy_balance_inputs.md` section 4, `claude/dreamy-wozniak-ksdsf9` at `70deb4c`): a machine-readable table in `artifacts/betting/` with quoted and empirical win and push per market and band, intervals, sample sizes, seeds, parlay correlation, informed-bettor edge and failed-board rate.
* **Feasibility:** share of (league, window, N) cases that fill exactly N per band, and why the others fail. No replenishment and no parlay minimum is assumed.

## Proposed activation rule (needs owner approval)

This replaces an earlier flat ±5-point tolerance, which would have admitted profitable offerings (raised by the economy analyst).

At 852f1ba odds are `(1 - hold) / q`, so a bet has positive expected value when the true probability p exceeds the quoted q by more than `q * hold / (1 - hold)`, before odds rounding:

| Quoted q | 75% | 50% | 25% |
|---|---|---|---|
| Singles, 4.5% hold | 3.5 points | 2.4 points | 1.2 points |
| 2-leg parlay as built, 8.8% | 7.2 points | 4.8 points | 2.4 points |

A market kind is recommended only if, on held-out leagues and in every supported stratum:

1. the upper 95% bound of bettor expected value is at or below zero, both for the average offering and for the offerings a drafter would pick first (exclusive drafting selects the most underpriced, so an unbiased average is not enough);
2. the true probability stays inside the approved band for a stated share of offerings (share and band both need approval).

Anything else fails closed. An estimate is never moved into a band by relabeling it.
