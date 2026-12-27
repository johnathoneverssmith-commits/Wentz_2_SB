# Independent integration review: betting (#156) and fantasy (#157)

**Reviewed build: `ad4177d`** (`ad4177db295de7d370ffedfc8cf993af3bf98dc7`), which contains betting `58d7518` and
fantasy `750f733` through #159 (head `271d5cd`). Diff reviewed from `ed29776`. Both PRs were already merged, so
this was not a pre-merge gate. No integration commit, fix, merge, deploy or activation came out of it.

Findings describe `ad4177d` only. **Owners must check them against current master before acting.** At close-out
(master `5c9d145`), a path diff showed `online/src/betting/`, `online/src/fantasy/`, `online/src/economy/`,
`online/src/actions.ts`, `online/src/db.ts` and `online/schema.sql` unchanged since `ad4177d`; the repros were not
rerun there.

## Summary

| # | Severity | Finding | Evidence | Proposed owner | Priority |
|---|---|---|---|---|---|
| 3 | Medium (before rewards) | Enabling fantasy for a new season erases prior records and unpaid reward events | Reproduced, synthetic rows | Fantasy, with wallet (reader) | Before reward/betting activation |
| 2 | Medium (persistent fault) | A season that cannot be finalized strands reserved stakes | Reproduced, injected fault | Betting/wallet | Before activation |
| 7 | Low | A signed-in non-member can trigger overdue fantasy picks | Code reading | Fantasy | Verify explicitly |
| 1 | Medium | Declining the Hooded Figure creates a season-long betting exclusion | Reproduced | Betting | |
| 4 | Low-Medium | No production void/correction path despite documented re-settlement | Code search | Betting/wallet | |
| 5 | Low | Retrying an accepted wager can return an error (charged once) | Reproduced | Betting | |
| 6 | Low | Allowance is issued only if someone opens betting in the window | Code reading | Betting/wallet | |

No critical or high findings.

## Test environment

PostgreSQL 16.16 (native), Node 22.24, detached worktree at `ad4177d`.

- `npx vitest run --root online --no-file-parallelism betting economy fantasy prepare-db`:
  22 files, 308 passed, 1 skipped (a conditional `skipIf` case).
- Repros used a two-GM league from `online/test/helpers/betting-fixture.ts` (`makeFixture`): GM A holds GB,
  GM B holds KC. They printed outcomes; they were not committed as tests.

## Findings

### 1. Declining the Hooded Figure records an exclusion (Medium, reproduced)

Code: `online/src/actions.ts` `submitHoodedFigurePayment` (about lines 185-196). The `after` callback calls
`recordEventPurchaseExclusion` whatever the payment, including 0. `decideHoodedFigurePayment`
(`online/src/decide.ts`) accepts 0.

Repro:
1. Put the league at stage `hoodedFigureEncounter` with an unresolved encounter for GB
   (`hoodedFigure.losingStreaks.GB = 2`, `encountersBySeason[season].GB`).
2. `submitHoodedFigurePayment(actorA, 0)`.
3. `betting_team_exclusions` now holds `{user: A, team: GB, relation: "for"}`.
4. At `preseason`, `quoteBet` for `{kind: "division", team: "GB"}` or `{kind: "champion", team: "GB"}` is refused:
   "You can't bet on anything that depends on GB this season, because you bought an event for GB."

Impact: the GM loses all own-team betting for that season without buying anything. The row is written even while
betting is disabled. A fix should also consider rows already written.

A decline is also refused while the GM has an open own-team bet. That was forced in the test by rewinding the
stage; it does not look reachable in the normal stage order.

### 2. An unfinalized season strands stakes (Medium, reproduced with an injected fault)

Code: `online/src/db.ts`, the `betting_seal` and `betting_settle` savepoints (about lines 535-573) log and
continue on error. `settleAtCheckpoint` (`online/src/betting/service.ts`) only settles `season = s.season`.

Repro:
1. GM B bets 40 on KC to win the title.
2. Make every update of that league's `bets` rows fail:
   ```sql
   CREATE FUNCTION fail_bets() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
   CREATE TRIGGER fail_bets BEFORE UPDATE ON bets FOR EACH ROW
     WHEN (OLD.league_id = '<league>') EXECUTE FUNCTION fail_bets();
   ```
3. Play the season and playoffs, move to `offseasonDepthChart`, run `advanceStage`.
4. Drop the trigger and advance through two more stages.

Result: league in 2027; the 2026 bet is still `open`; wallet shows 560 available, 40 reserved.

Impact: nothing retries a previous season. All of a league's bets share one savepoint, so one bad bet would
strand all of them (reasoned from the code, not separately reproduced). Only a log line records it. It needs a
fault that persists across every offseason checkpoint.

### 3. Enabling fantasy erases the previous season (Medium before rewards, reproduced)

Code: `online/src/fantasy/store.ts` `enableFantasy` runs `DELETE FROM fantasy_leagues` for a finished season.
In `online/schema.sql` the fantasy tables, including `fantasy_events`, `fantasy_week_facts`,
`fantasy_season_facts`, `fantasy_event_cursors` and `fantasy_journal`, are `ON DELETE CASCADE` from it.

Repro:
1. Insert a `fantasy_leagues` row for season N-1 with status `closed`, and one `fantasy_events` row
   (`season.completed`).
2. With the league in `preseason` of season N, the commissioner calls `enableFantasy(league, commissioner, true)`.
3. `fantasy_events` rows: 1 before, 0 after.

Impact: history is lost, and unconsumed reward events would be lost unpaid once rewards exist. The repro used a
synthetic row, not a played season.

### 4. No production void or correction path (Low-Medium, code search)

`voidGame`, `correctSettledBet` and `openBetsAgainst` (`online/src/betting/service.ts`) have no callers outside
tests. The server's rules text (`settlementRules`, about line 468) says a corrected result is re-settled and the
difference posted. No route or job can do that. A game with no result is still voided at a checkpoint.

Before wiring `correctSettledBet`: it passes no `rewardKey` to `wallet.correct` (so a later upward correction
would not cancel its own recovery) and does not lock the wallet before `correct` reads the balance.

### 5. Retrying an accepted wager can return an error (Low, reproduced)

Code: `placeBet` (`online/src/betting/service.ts`) looks up the idempotency key (about line 647) only after the
quote, price and window checks.

Repro: quote, place with key K, then call `placeBet` again with the same token, key and turn:

| Before the retry | Result |
|---|---|
| nothing | replay (correct) |
| quote past its 2-minute expiry | "That quote expired. Ask for a new one." |
| window lock set to `closed` | "That market has closed at the league's checkpoint." |
| league stage moved to free agency | "That game isn't on the board." |

One bet is stored and debited in every case. The betting screen reloads after an error, so the bet appears.

### 6. Allowance depends on someone opening betting (Low, code reading)

Code: `ensureWindowDraft` grants each window's allowance installment in its `opened` hook, which runs only when
the window's draft is first created.

- **Against the approved policy:** the policy is an equal 240 per season. If nobody opens betting in a window,
  that installment is never credited, so participants receive less than 240. On its face that is an
  implementation gap, unless the owner intends "only windows in which betting is used".
- **Still a policy question:** whether late joiners or inactive members get an installment is not covered by the
  approval.
- Related: once a draft exists, ordinary advancement waits on it with no clock, so an absent or vacated GM needs
  a commissioner close. The no-timer rule is approved; this is an operating risk, not a defect.

### 7. Non-member can trigger fantasy picks (Low, code reading)

Code: `online/src/fantasy/routes.ts`, `GET /leagues/:id/fantasy`, calls `settleDraft` before `fantasyView`
checks membership. Any signed-in user who knows the league id can cause due AI and expired-clock picks to be
made. The response itself is refused. Not reproduced; it is a state change by a non-member, so verify it
explicitly.

## Note for reward activation

No production code calls `consumeLeague` (`online/src/economy/fantasyRewards.ts`); only tests do. A runner added
later starts at cursor 0 and would pay retained past events retroactively. That needs a decision.

## Policies (owner-confirmed at close-out)

1. Block results are disclosed to everyone at the shared checkpoint leaving the block.
2. Equal seasonal allowance of 240 Credits across supported formats.
3. Recovery of 50% of eligible allowances and fantasy rewards, rounded down and capped at the outstanding
   obligation.
4. Fantasy placement table 200 / 120 / 70 / 70 / 40 / 20 / 10 / 10 / 0 / 0, with the separately approved
   equal-area mapping for smaller competitions.

**This approval does not authorize production activation, and does not approve other numerical defaults**
(starting balance, stake and exposure limits, pricing and tier values, and so on). A code comment in
`fantasyRewards.ts` scopes the equal-area mapping to first-playtest modelling and playtesting; this review does
not widen that.

## Verified areas

Through the suites above, including two-process wallet spending, placement against window close, four concurrent
claims on one offering, and betting against block preparation. By reading, alongside those suites: lock order
(league, window, draft, wallet); claim, stake and turn are atomic; ledger idempotency keys; wager payouts do not
repay recovery; betting and fantasy writes do not touch the league document; fantasy AI managers see only public
player fields.

## Uncertainty and missing evidence

- Production environment flags were not checked; "disabled in production" rests on the env gates in code.
- No browser check of the betting or fantasy screens.
- Fantasy races (lineup lock against advance, two processes) rest on reading and existing tests.
- No adversarial privacy probe beyond existing tests.
- Parlay legs are not covered by the both-sides rule (`claimOffering`). The one sampled board had no opposing
  leg; that the builder never produces one is unproven.
- A fantasy journal write failure aborts an NFL advance by design; not fault-injected.
- Findings 4, 6 and 7 have no runtime reproduction.
- The full online suite and statistical checks were not rerun.

## Historical note: CI on `0036065`

During the review, CI `test` on master `0036065` failed two cases in `online/test/prepare-http.test.ts` and that
run skipped `deploy`. The suite passed twice locally at both `ad4177d` and `0036065`. **This is history, not a
current verdict:** at close-out, master `5c9d145` had passing `test` and `deploy` checks.
