# Economy balance analysis: required inputs

Owner of this file: the economy balance analyst. Written 2026-12-22.

**Status: blocked. No modelling has been run.** It starts when (1) the owner approves the numerical defaults and
(2) the economy designer supplies a stable specification at a commit SHA. This file is not a specification and sets no
value. The economy design is the single source of truth; the model will read its values from that spec.

Heads read: `claude/points-betting` (#156) `852f1ba`, `claude/elegant-noether-gfx4z6` (#157) `ec63efa`.

## What counts as approved today

Structure only, as recorded in the economy session: points have no cash value; fantasy earnings and positive
self-targeted events ship before betting; every human gets the same starting balance (amount not approved); betting is
an exclusive draft with three selections each from a 3×N board split around 75/50/25% estimated success, parlays
counting as one selection; a pass leaves the window; own-team bets are win-only; settlement is at league checkpoints.

Also approved (owner message in the economy session, 2026-12-22 03:41 UTC):

- Corrections: recover shortfalls, taking 50% of each eligible grant (rounded down, capped at what is owed) from block
  allowances, fantasy weekly and fantasy placement rewards only; no forgiveness or expiry. A positive correction first
  cancels the recovery tied to that reward.
- The checkpoint that leaves a block discloses its results and settles; settled amounts become spendable then. Fantasy
  results are withheld until every contributing game may be disclosed.
- Division futures settle at the end of the regular season, championship futures at the end of the playoffs.

Approved (owner message in the economy session, 2026-12-22 04:36 UTC):

- Stake only Credits available at your betting turn. Proceeds never fund a window that has closed, including one closing
  in the same advance. No new stage.
- Every eligible human gets the same seasonal allowance total, whatever the block count, split deterministically so the
  installments sum exactly. The designer's split: installment i of n is floor(S·i/n) − floor(S·(i−1)/n), credited when
  window i opens. **S is unapproved**; the earlier 240 proposal is withdrawn as a baseline.

Approved (owner message in the economy session, 2026-12-22 04:39 UTC):

- Placement pays by the published overall rank among all ten fantasy teams; no shared places or splitting. AI teams rank
  but are never paid, and their awards are unissued, not redistributed.
- Weekly results against AI count. The high score is judged across all ten; an AI holder's award is unissued. Weekly
  head-to-head ties stay ties.
- Placement goes only to accounts that are league members at the season-completion checkpoint (delegated and fallback
  teams included). Losing an NFL seat or GM job does not disqualify.

**The 50% recovery rate is approved. No income amount, price, margin, cap or limit is.** Also undecided: allowance
eligibility (late join, inactivity, departure, delegation), weekly participation rewards by lineup provenance, and ties
for weekly high score (scenarios: each paid in full, split, none).

Model: 1 human + 9 AI, 2 + 8, 10 humans; a membership-loss rate; issued fantasy Credits varying with the number of
humans.

The designer sent its proposed defaults on 2026-12-22. They are not copied here (the design is the source of truth, and
they are unapproved). Where they differ from the #156 code (margin, stake floor, futures budget), model both as scenarios.

## Provisional values found in code (not approved, do not model as baseline)

| Value | Provisional | Where (#156) |
|---|---|---|
| Starting balance | 600 | `online/src/economy/config.ts` |
| Stake min / max / parlay max | 10 / 100 / 50 | `online/src/betting/config.ts` |
| Max stake share of available | 25% | same |
| Open exposure, singles+parlays / futures | 250 / 200 | same |
| Max total return per bet | 800 | same |
| Book margin, game / future | 4.5% / 15% | same |

Pricing in `pricing.ts` states it is not calibrated against the engine. #157 has no reward amounts
(`REWARDS_APPROVED = false`).

## Inputs needed

Each needs a value or rule, its owner-approval status, and the spec SHA.

### 1. Income (economy designer)
- Starting balance, and what a late joiner or rejoining user receives.
- Allowance: the seasonal total S, and whether a late, absent, departed or delegating user receives it.
- Fantasy weekly and season-placement reward amounts, and the weekly high-score tie rule.
- Which lineup provenance earns: `human_submitted`, `human_delegated`, `automatic_fallback`. This decides whether
  delegating or doing nothing can beat playing.
- Relief grants: trigger, amount, frequency.
- Income for GMs beyond fantasy's 10-human limit, and in leagues with fantasy or betting off.

### 2. Spending and carryover (economy designer)
- Event catalogue: price, effect (in units the engine can be run with), duration, stacking, per-user and per-team
  limits, targeting, refund rule.
- Carryover, balance cap, expiry and season-rollover rules.

### 3. Betting (economy designer and betting agent)
- Stake, exposure, payout-cap, margin and futures limits, under the current 3×N draft rules.
- Probability-band tolerances, parlays per board, leftover and fail-closed behaviour.
- Draft-order record metric and tie-breakers.

### 4. Probabilities (betting calibration analyst)
- Per market and band: quoted against empirical win and push frequency, with confidence intervals, sample sizes and
  seeds; correlation for parlay legs.
- Whether a user with better information than the public pricing inputs (their own depth chart, injuries, plans) can
  find positive expected value, and how large it is.
- How often a valid 3×N board cannot be formed.

Until this exists, betting scenarios are labelled hypothetical.

### 5. Corrections and timing (owner)
- Correction, disclosure and timing policies are approved (above).
- Scenario range for how often corrections happen and how large they are (economy designer and fantasy agent).

### 6. League shapes to cover (economy designer)
- Range of human GMs (1 to 32), NFL and humans-only formats, blocks per season.
- Designer and #156 code agree: one window per regular-season block, three selections each, so at most 12 per user per
  season with four blocks (humans-only leagues have two blocks). Futures ride the first window and use selections.

## Planned model (after the gate)

Deterministic worked examples plus seeded stochastic multi-season runs over casual, engaged, successful, unlucky,
inactive, late-joining, hoarding and coordinated users, and strategy search (pass, abstain, selective, reward timing).
Outputs: inflation, concentration, event affordability, recovery time, Credits↔NFL-success feedback, with sensitivity
and uncertainty. A finite set of strategies cannot show the economy is exploit-proof, and the report will say so.
Proposed tuning stays separate from approved values. Model code stays outside wallet and event code.
