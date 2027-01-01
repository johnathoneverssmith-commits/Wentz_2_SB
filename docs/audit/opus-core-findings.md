# Core audit: shared findings register

Owner: Lead 3 (the only editor; Leads 1 and 2 submit entries by message). Reference build: master `57f51164` (#158).
Out of scope: betting, fantasy football, credits, purchased events (#156, #157, #159) and the held experiment #145.

**Class** is one of *defect* (reproduced, against a stated rule), *bottleneck* (measured), *recommendation*, *hypothesis* (not reproduced).
**Severity**: P0 blocks play or loses data; P1 breaks a core rule or is an exploit any GM can use; P2 wrong but bounded or recoverable; P3 minor.
IDs: `SIM-` Lead 1, `UX-`/`PLAY-`/`STRAT-` Lead 2, `LIFE-` Lead 3.

## Summary

| ID | Sev | Class | Finding | Status |
|---|---|---|---|---|
| REL-001 | P0 | defect | Online NFL playoffs: every advance press is refused as an already-passed checkpoint | fixed `aa8f43e9`, own draft PR `claude/rel-001-playoff-checkpoint` |
| REL-002 | P2 | defect | A saved press is reported as "nothing was saved" when the follow-up league call is refused | fixed `b362c293` on #164 |
| REL-003 | P2 | recommendation | `npm run online:start` does not pass SIGTERM to the server | owner decision (Render start command) |
| REL-004 | P1 | defect | Without a full reference pool the engine drops every sack and completion adjustment, so ratings matter much less | not fixed, owner decision; **production not known** |
| REL-005 | P0 | defect | Online playoffs stall once the commissioner's team is out: their screen has no button to play the round | fixed `4ff762be` on #161, with REL-001 |
| REL-006 | P2 | defect | A server starting up applies the schema beside live presses: a press can fail with 500 (rolled back) and reads freeze for up to 4.9 s | Lead 1, fix `4d3fd6da`; needs the owner's approval (changes how the schema is applied) |
| REL-007 | P2 | defect (reported) | After a failed league download the client does not retry, so a GM stays on the old week until someone moves again | fixed `1abbca38` on #164 |
| REL-008 | P2 | defect | Background preparation competes with real presses; an expired result is never made again | fixed `b362c293` on #164 |
| REL-009 | P2 | defect | A restart cuts off presses in progress without an answer | fixed `b362c293`, `fbf7d9f1` on #164; needs REL-003 to take effect |
| REL-010 | P3 | defect | A frozen server keeps a league locked; an invalid `DB_POOL_MAX` is accepted | fixed `b362c293` on #164 |
| LIFE-1 | P1 | defect | An extension erases the unpaid guarantee | fixed `71fa1788` |
| LIFE-2 | P1 | defect | Demoting to the practice squad empties a position; staff then sign a star at the minimum | fixed `71fa1788` |
| LIFE-3 | P2 | defect | Extending a restructured deal without a split loses or invents deferred money | fixed `71fa1788` |
| LIFE-4 | P2 | defect | Extension cap check ignores another player's franchise-tag tender | fixed `71fa1788` |
| LIFE-5 | P2 | defect | Server accepts practice-squad moves while a block is being revealed | fixed `71fa1788` |
| LIFE-6 | P3 | defect | A deal extended on the practice squad is missing from commitments and erased by promotion (API only) | fixed `71fa1788` |
| LIFE-7 | P3 | defect | Inbox cap warning ignores dead money, so it disagrees with the check-in gate | fixed `71fa1788` |
| LIFE-11 | P1 | defect | Staff cap cuts release players whose release opens no room: 32 players and $106M of dead money for $0.3M | fixed `ed84244d` |
| LIFE-12 | P2 | defect | From the second free-agency round a GM is shown cap room already spent (up to $74M out) | fixed `d929f7a6` |
| LIFE-13 | P2 | defect | A franchise tag placed in the offseason is accepted, shown, then ignored; the player leaves | fixed `fbea3386` |
| LIFE-14 | P2 | defect | Humans-only leagues record every team, champions included, as missing the playoffs, which hurts job security | Lead 2, fix `0d738fb8` on #164 |
| LIFE-15 | P2 | defect | Two GMs fired in one year with one open team: the second has no offer and cannot check in | Lead 2, fix `d6231265`, `df6ea294` on #164 |
| LIFE-16 | P1 | defect | A fired GM takes a reopened seat's team: the save breaks a database key and rolls back every time, so the league cannot leave the review | fixed `14448b99` |
| LIFE-17 | P2 | recommendation | A GM can have no legal way under the cap at the free-agency summaries, so they cannot check in; only the commissioner's force moves on | owner decision |
| LIFE-18 | P3 | defect | The same shaped extension sent twice charges its paper bonus again ($25.0M to $28.8M a year) | open |
| LIFE-19 | P3 | recommendation | At rollover CPU teams cut, re-sign and cut the same player in one step, wasting about $4-14M a team-year | owner decision |
| LIFE-20 | P3 | hypothesis | The once-a-year restructure limit follows the season number, so two may fit in one league year | from code only |
| LIFE-21 | P2 | defect | A fired GM who leaves before choosing a job: their empty seat moves to another team, marked human with nobody in it | fixed on #164 |
| LIFE-22 | P3 | recommendation | A long, cheap extension can lower the cost of releasing an unguaranteed player ($27.8M to $8.2M in one case) | owner decision, with LIFE-8 and LIFE-9 |
| REL-011 | P3 | limitation | Another league's press or preview throws away the preparation a press is waiting for; the result is right, only slower | open |
| LIFE-8 | P3 | recommendation | Rollover pays the finished season's hit out of a new extension's guarantee | owner decision |
| LIFE-9 | P3 | recommendation | Restructuring already-guaranteed salary raises the guarantee owed | owner decision |
| LIFE-10 | P3 | recommendation | Retirement voids what is left of a deal, restructured money included | owner decision |
| UX-101 | P1 | defect | Game Plan screen wipes unsaved dials whenever the league is pulled | fixed `a65c4c07` on #163, reviewed |
| UX-102..114 | see file | mixed | Presentation and accessibility findings | Lead 2, `lead2-presentation.md`, on #163 |
| PLAY-101..113 | see file | mixed | Gameplay findings (PLAY-101 = LIFE-14, PLAY-103 = LIFE-15). PLAY-102, 105, 107, 108, 109, 113 await the owner | Lead 2, `lead2-gameplay.md`, on #163 |
| STRAT-101 | P2 | recommendation | A standard-plan team trailing by 2 late kicks the extra point | owner decision |
| STRAT-102 | P2 | recommendation | End-of-half field goal has no score check: kicks when down 4 or more | owner decision |
| STRAT-103 | P3 | recommendation | A leading team spikes or uses timeouts in the hurry-up | owner decision |
| STRAT-104 | P3 | recommendation | Trailing teams sometimes punt in the last minute | owner decision |

## Entries

All LIFE-1..7 were reproduced on `57f51164`; their tests fail there and pass on the fix. Tests:
`ui-source/src/state/extensionObligations.test.ts`, `online/test/practice-squad-lock.test.ts`. Confidence: high.

### REL-001 (Lead 1; reported by message, mechanism confirmed in the source by Lead 3)
- **Build**: `57f51164`, which Lead 1 states is production.
- **Repro (Lead 1)**: three humans, NFL format, real server over HTTP. At the playoffs the commissioner's advance answers 409 "The league has already advanced past that checkpoint" on every press.
- **Cause**: `GET /leagues/:id` (`online/src/index.ts`) replaces `state.bracket` with the redacted `visibleBracket`, then computes `checkpointToken` from the same object. Byes count as decided on the server (`WC:2`) and are hidden in the redacted copy (`WC:0`), so the client's token never matches.
- **Fix**: compute the token before redaction. Restores approved behaviour (#149); no policy change.
- **Verified**: Lead 3 reviewed `aa8f43e9` and ran its test on native PostgreSQL 16 (pass). Lead 1 reports the test fails on master and that a stuck three-human season then played all four rounds over HTTP.
- **Browser**: Lead 1 played a whole postseason at exactly `4ff762be` in three browsers, commissioner out from the start: passed. Every human out at the Super Bowl passed on `1abbca38` (same UI files). Only way out on master is the phase-deadline sweep.
- **Dependency**: separate from issue #132 / PR #137 (nobody alive to press).

### REL-002, REL-003 (Lead 1, not yet reviewed)
- REL-002: `POST /actions/ready` commits the press, then calls `simulateWeekForLeague`; if that second call is refused the GM is told nothing was saved. Reproduced by Lead 1 with SIGTERM during a press. Fix in that route of `index.ts`.
- REL-003: npm's shell dies first, so a stop is not graceful. A graceful stop on Lead 1's branch only helps if the owner changes the Render start command to run tsx directly.

### REL-004 (Lead 1; mechanism confirmed by Lead 3)
- **Build**: `57f51164`. Workstreams: engine (Lead 2) and hosting (Lead 1); the fix needs the owner's approval.
- **Cause**: with neither `data/players.local.json` nor `NFL_POOL_PATH`, the engine centres itself on `data/players_sample.json` (8 players, no linebackers, linemen or edge rushers). `blitzReference()` (`synergy.ts`) then averages empty groups (0/0), `blitzEffect` is NaN, and `finiteShift()` (`loaders.ts`) drops the whole SACK (M04) and COMPLETE (M09) adjustment: talent, synergy, home field and coaching.
- **Verified by Lead 3**: same matchup, fixture pool gives finite blitz values; the default sample gives NaN for linebackers, rush and protection, and for both effects. `sim.ts` multiplies by the blitz bias, and 0 x NaN is still NaN, so no staff avoids it.
- **Measured by Lead 1, not repeated**: Amplified, 411 games each. Better roster wins 54.7% on the sample, 65.0% on `test/fixtures/pool.json`; margin SD 12.9 and 17.0; points per team 22.3 on both. 15,594 of 15,594 M04/M09 shifts dropped.
- **Production**: unknown. Nothing in the repo sets a pool for the server, and `docs/decisions.md` says the same. Lead 3's read-only Render request was refused (401). Check: look in the API service's log for `engine: non-finite M04 shift on SACK; ignoring it`, printed once per process, and in its environment for `NFL_POOL_PATH`.
- **Tests**: the root suite sets `NFL_POOL_PATH` to the fixture; the online suite does not, so `passing-volume`'s baseline was measured with the defect.
- **Options**: (a) set `NFL_POOL_PATH` on Render to a committed full pool; (b) have the online server call `setReferencePool` with a committed pool; (c) also guard `blitzReference()` against an empty group. (c) alone still centres on 8 players. Each changes balance, refuses older stored replays, and needs the online baseline re-measured. Not between games of a season in progress.
- **Pools used**: STRAT-101..104 ran on `pool-2026.json` (Lead 2), so they stand. Lead 1's timings ran on the sample. The soak ran on the sample, except one league.

### REL-005 (Lead 1; widens issue #132)
- **Repro (Lead 1)**: `57f51164` plus REL-001, three real browser contexts, conference round, commissioner eliminated, another human still alive. No one can play the round.
- **Cause**: only the commissioner may advance the season (`readyUp`, `phases.ts`), but `RoundReveal` (`PostseasonBracket.tsx`) offers the button only to a GM still alive, and `useCheckpoint` (`App.tsx`) holds an eliminated commissioner on the waiting page. The server accepts the press.
- **Ways out today (Lead 1)**: the "move the league on without them" override, or the phase deadline. With every human out, the override is hidden too.
- **Fix**: UI only, those two places. Lead 1's `1abbca38`, playoff part only, reviewed and added to #161 as `4ff762be`. Lead 1 reports a whole postseason played in three browsers on their full branch.
- **PR #137**: Lead 1 recommends not merging it. It conflicts with master and plays rounds nobody pressed for, against the later commissioner rule. Closing it is the owner's call.

### REL-006 (Lead 3)
- **Seen**: native PostgreSQL 16, provisional integration tree, 20:13:07 UTC. A playoff press (`UPDATE league_state`) and `schema.sql` (`ALTER TABLE leagues`, exclusive lock) deadlocked (`40P01`). The press rolled back whole and answered "Something went wrong on our side".
- **Why it happened in the test**: Lead 3's shell exported `DATABASE_URL` while running `test/verify-selector.test.ts` beside the online suite; that test starts a nested vitest whose global setup applies the schema. Confirmed in the PostgreSQL log. Not a code regression: the same test passes alone on the integration tree and on the hotfix head. CI runs the two suites one after the other.
- **Why it may matter**: `index.ts` listens first and then runs `migrate()` on every start, so a deploy that overlaps with the old instance runs the same statement beside live presses. Not reproduced with two servers.
- **Production risk measured by Lead 1** (local, NFL weeks 5-9, schema applied at 8 offsets during a press): 500 in 4 of 8, the schema step was the victim in 2 of 8. With `4d3fd6da` (`migrate()` waits 250 ms for a lock, rolls back, retries) 8 of 8 of each succeed. Lead 1 suggests P1; kept at P2 because nothing is lost and a repeat of the press works.
- **Possible fix**: retry a press once on `40P01`, or skip the DDL when the schema is already current. Low priority; no data is lost.

### REL-007 (Lead 1)
- **Repro (Lead 1)**: browser; a change notice arrives, the download that follows fails, and the screen is still behind 72 s later. `watch()` in `ui-source/src/state/online.ts`. (Lead 1's message called it REL-006; that ID was taken.)

### Withdrawn: "the server is killed at 512 MB when it prepares games"
Lead 1 withdrew this. Cloud containers export `NODE_OPTIONS=--max-old-space-size=8192`, which the benchmark passed to the server. Without it every 512 MB run completed,
peaking at 332-448 MB (master) and 351-380 MB (Lead 1's branch). Clear `NODE_OPTIONS` before any memory measurement here.

### LIFE-1
- **Repro**: a declined WR on [30, 30, 30] with $70M guaranteed owes $70M on release. A one-year extension he accepts left guarantee 0 and $13.2M owed.
- **Policy**: "Releasing a player never makes his guaranteed money disappear" (`howItWorks.ts`); "nothing is cut for free" (#152).
- **Files**: `contracts.ts` `applyExtension`, `extendContract`.
- **Fix**: the unpaid guarantee carries; a deal too small to hold it is refused. New refusal is visible to GMs.

### LIFE-2
- **Repro**: at the free-agency summary, demote every cheap young QB, press "Let my staff fix the roster": a 96-rated free agent signed for $1M.
- **Policy**: `checkRelease`: a GM must not open a hole for the staff to fill.
- **Files**: `reconciliation.ts` `checkDemotion`/`demotePlayer`, `decide.ts`, `store.ts`, the button in `RosterCapManagement.tsx`.

### LIFE-3
- **Repro**: [24, 24, 24, 24] restructured owes $12.9M on later years; extended by 1 / 2 / 5 years it carried $4.3M / $8.6M / $21.5M.
- **Policy**: "Extensions carry the bonus left on the years they replace".
- **Files**: `contractStructure.ts` `planExtension`, `contracts.ts` `applyExtension`.
- **Assertion changed**: `contractMoves.test.ts` "still owes the money it pushed forward" pinned the per-year figure ($8.6M of $12.9M on its fixture). It now checks the conserved total.

### LIFE-4
- **Repro**: after a $36M tag, an extension was accepted that put next year $35M over the cap. The tag and option checks already count other tenders.

### LIFE-5
- **Repro**: `decideContractMove` with `practiceSquad` or `promote` in `preseason` / `regularSeason` succeeded; releases and depth changes are refused there, and the screen disables the buttons.
- **Uncertainty**: no wrong game result was shown; the block's games are already played.

### LIFE-6, LIFE-7
- LIFE-6 has no button in the app; the API accepted it. LIFE-7: `inbox.ts` `itemsFor`.

### LIFE-11 to LIFE-13 (found by the multi-season soak on `57f51164`; fixes reviewed by Lead 3)
- **LIFE-11**: `nextReconcileCut()` (`reconciliation.ts`) took the dearest hit without asking what a release costs, for CPU teams and for "Let my staff fix the roster". It now ranks by room opened, the rule `trimToLegalRoster` already has, and stops when no cut helps, so a team with only guaranteed deals stays over the cap with its roster intact. Test `staffCapCuts.test.ts`. This changes which players CPU teams cut.
- **LIFE-12**: `resolveRound()` (`freeAgencyEvent.ts`) did not recompute `cap.used` until the market closed. CPU bids use a fresh sum and were unaffected. Test `freeAgencyCapBook.test.ts`.
- **LIFE-13**: a tag is matched by season number, and the number turns only at the next preseason. `applySeasonAging()` (`seed.ts`) now carries a standing tag to the new season. A used tag cannot repeat: `expireContracts` replaces the contract. Test `offseasonTag.test.ts`.
- The dollar figures are the soak's; Lead 3 reviewed the code and ran the tests on the merged branch.

### LIFE-16 (soak, native PostgreSQL)
- A reopened seat (`vacateSeat`) keeps its row in `franchises`, so its team is not free. `reopenedSeats()` now keeps such teams off the job list, out of `takeNewJob`, and out of the autopilot's placement; even the commissioner's advance failed before. Online only. `howItWorks.ts` updated. LIFE-15's fix must keep excluding these teams.

### Multi-season soak (subagent E)
Real server engine in process, real `decide.ts` and `phases.ts`, books recomputed independently after every step. Baseline `57f51164`; fixed `fbea3386`/`14448b99`.
Seasons played are one fewer than listed (the first is only the opening offseason). 8-player sample pool unless stated: valid for books, not for balance.

| League | Seed | Setup | Seasons | Baseline | Fixed |
|---|---|---|---|---|---|
| nfl3-casual | 7101 | NFL, casual, 3 humans | 7 | stuck 2028 | 0 violations |
| nfl3-expert | 7202 | NFL, expert, 3 humans (1 passive) | 6 | finished | 0 |
| nfl2-standard | 7303 | NFL, standard, 2 humans | 6 | stuck 2029 | 0 |
| nfl1-master | 7404 | NFL, master, 1 human | 6 | finished | 0 |
| nfl3-passive | 7505 | NFL, master, 3 passive humans | 6 | finished | 0 |
| humans3-expert | 7606 | humans only, expert | 9 | stuck 2028 | 0 |
| humans3-standard | 7707 | humans only, standard | 7 | stuck 2027 | 0 (also on the full fixture pool) |

Baseline leagues were run for 5 seasons; the "Seasons" column is the fixed run.

PostgreSQL 16, every request sent twice, a failure injected at each rollover: humans-only 4 seasons passed (498 repeats, 4 injected failures); humans-only 3 seasons passed through 5 SIGKILLs.
NFL 3 seasons played to the end but **its test failed**, on 28 repeated extensions (LIFE-18) only; the harness now counts those as a known exception and that run was not repeated.
Not reproduced: uncharged release or demotion, dead money twice, repeated aging, development, retirement or awards. No free-cut route found.
Not covered: worker thread, HTTP, browsers, two humans pressing together, NFL beyond 3 seasons on PostgreSQL, kill-and-resume in the NFL format.

**Rerun on the combined tree** (local `a1265470`: master + #160 + #161 + Lead 1 `1abbca38` + Lead 2 candidate `10b24962`), all seven leagues on the full fixture pool (1,987 players): every season finished, 0 violations, no dropped engine adjustments logged. In memory; not CI. Repeated on `50ed1bd6`, after the review's corrections, with the same result.

- **LIFE-17**: dead money outweighs releases, new signings are locked, one restructure a year, no trades. After a force the team plays over the cap, up to $62.9M. The script releases heavily: read "reachable", not a rate.
- **LIFE-18**: `contractMove` accepts `expectedVersion` but does not enforce it. The client does not resend blindly after a dropped connection, so exposure is low.
- **LIFE-16 policy to confirm**: a reopened seat's team stays reserved for the person who claims it.

### Independent review (subagent F, of `a2ce0a32`)
Verdict: approve with conditions; the two conditions are met on #164.
- **Regression in LIFE-11's own fix**: with stars and a cheap bench, the staff cut the quarterback for a $0.5M overage. Lead 3 had reviewed that fix and missed it. The bench now goes first whenever it can cover the shortfall; a starter goes only when it cannot. Tests in `staffCapCuts.test.ts` fail on `a2ce0a32`.
- **Lock wording**: in the preseason the lock can end earlier than the trade deadline. It now says "at the latest", without saying why.
- **LIFE-21** (pre-existing): fixed; `hot-seat-open-seat.test.ts` fails on `a2ce0a32`. The next person to claim the seat no longer inherits the firing.
- Playoff text no longer mentions a ready button that other GMs do not have.
- No data loss, privacy leak, deadlock, engine or replay change found. Local: root 1,248 passed / 3 skipped, online 1,176 / 8, UI 1,522 / 4.
- Not covered: browsers and visual audit, two live servers on one league, the worker under load, real old saves.

### LIFE-8, LIFE-9, LIFE-10 (owner decisions, not changed)
- LIFE-8: an extension signed with $27M guaranteed on a $20M final year has $7M left after the rollover. Applies to CPU re-signings, so changing it moves CPU cut behaviour.
- LIFE-9: $40M guaranteed on [20, 20, 20, 20] becomes $54.3M owed after a restructure. Pinned by `guaranteeFlow.test.ts`.
- LIFE-10: documented as existing behaviour in `docs/decisions.md`; restructuring an old star shortly before he retires avoids the deferred bill.

### UX-101 (Lead 2)
- **Repro**: `e2e/specs/game-planning.spec.ts`, "a refused save...": the dial returned to 0 before the fix, stays at 9 after. Affects GMs who already have a saved plan. Production UI build with controlled HTTP transport, not a live server. Confidence: high (Lead 2).
- **Files**: `GamePlanScreen.tsx`. The same commit closes a read race in the test helper `e2e/support/idb.ts`.

### STRAT-101 to STRAT-104 (Lead 2, all in `src/engine/sim.ts`)
Lead 2's measurements at `57f51164`; not on any branch to be integrated. Any engine edit changes results and the engine stamp, so older
online replays are refused. Bundle whatever is approved into one engine change.
- **101**: forced state, 4,000 paired runs a cell: win rate kicking vs going for two is 0% vs 25% at 0:00, 5.5% vs 23% at 1:55. Occurs in 33 of 4,800 games. `engine-gameplan-levers.test.ts` pins the kick, so it is recorded policy.
- **102**: `endHalfFg()`, fourth quarter, 6 seconds or less: 214 of 4,800 games.
- **103**: `hurryUp()` tests a lead of 8 or less: 946 of 4,800 games; rarely changes the winner.
- **104**: 92 punts at 1:00 or less while trailing in 3,000 games, 30 by one-score teams and 62 by teams down 9 or more; all were lost (corrected by Lead 2 from 77).

## Design proposals (Lead 4)

Recommendations, not defects. Kept separable from the audit fixes at integration. Basis: `57f51164`, one seeded league (seed 4242, BAL, week 17) at 1440 and
390 px. Benefits are Lead 4's judgement, not tested with players; Lead 3 has not verified the measurements. Cost is relative.

**Direction** (relayed by Lead 4): the owner chose C, "Home & Away". Reference: `claude/dazzling-johnson-hqy1gz` @ `7c598a49`, `docs/design/home-away/`; not part of this integration.

**Approved to build** (owner, in Lead 4's session, 23 December; scope as corrected by Lead 4), nothing wider:
DESIGN-01 only "move the stakes to the top of the hub" (moving "Where the game is won" was declined); DESIGN-03 "keep the game plan's Save button visible";
DESIGN-04 "turn on comparison in the franchise draft"; DESIGN-05 "use compact draft rows on phones"; DESIGN-06 "hide injuries and other scores until your final".
Everything else needs approval. Merging and deploying were not included. Not started: Lead 2 needs the owner's word to push a second branch.

| ID | Proposal | Screens | Benefit | Cost | Risk | Depends on |
|---|---|---|---|---|---|---|
| DESIGN-01 | Hub opens on opponent, stakes, head-to-heads | hub | "What's at stake" starts 4,021 px down (phone 5,361) | S-M | lower panels one click further | Lead 2 hub fixes, `stakes.ts` |
| DESIGN-02 | One fixed next-step bar | hub, game plan, draft, game day | next action always visible | M | phone height, 200% text, solo/online wording | readiness, reveal |
| DESIGN-03 | Save always visible, dials grouped, matchup edges alongside | game plan | Save is at 4,328 px | S-M | closed groups hide dials | none |
| DESIGN-04 | Player comparison in the franchise draft | draft | informed picks | S | public ratings only | Lead 2 dossier contrast fix |
| DESIGN-05 | Compact phone draft rows, needs on filters | draft | about 55 px a player, from 232 | S-M | 44 px targets | DESIGN-04 |
| DESIGN-06 | Hold injuries and other scores until the viewer's final | game day | suspense | S-M | reachable via skip to final | owner decision on spoilers |
| DESIGN-07 | Key-plays viewing option | Gamecast | 136 plays become 29 | M | selection must not hint ahead | none in the engine |
| DESIGN-08 | "What it changed" result summary | game day, results | ties a result to the race | M | must read `visibleGames` | DESIGN-06, scenario logic |
| DESIGN-09 | Five-group navigation, phone tab bar | all | replaces 14 links | L | relearning, e2e selectors | owner decision |
| DESIGN-10 | Dark game mode, small mastheads on working screens | game day, management | loud games, quick management | L | contrast, photo credits stay | `gameday.css` owners |
| DESIGN-11 | On-the-clock and victory moments clear of board and field | draft, Gamecast | no blocking | S-M | less spectacle at Full motion | motion settings |

Lead 4's suggested order: 03 (Save), 04, 06, 01 (small part), 05; then 02, 07, 08, 11 and the rest of 01 and 03; then 09, 10.
