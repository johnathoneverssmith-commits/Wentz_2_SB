# Fantasy football (prototype)

**Status: prototype. Unmerged, undeployed.** An optional, per-league side game that scores the
simulated NFL players' regular-season stat lines. It never touches NFL rosters, contracts,
strategy, simulation, randomness or cadence.

Code: `online/src/fantasy/` (rules, scoring, schedule, lineup, ai, season, store, routes), tables
appended to `online/schema.sql`, UI in `ui-source/src/screens/FantasyFootball.tsx`.

## Rules

- A new season's enrollment (and switching off before its draft) replaces only the working tables: events, cursors, week and season facts, journals and repairs are kept, and event keys carry the season.
- A competition that has locked no block follows the league when its season number rolls over, drafted or not (a new league drafts before its first rollover).
- **On by default in a new league** (`league_side_games.fantasy`; a league from before the switch has no row, which means off, and nothing is
  back-filled). On means the first season's enrollment **opens by itself** once setup closes (in a humans-only league, after its player draft).
  It enrolls nobody: each GM still chooses. The creator can leave it out and the commissioner can switch it off until the fantasy draft
  starts. A later season is opened by the commissioner. If nobody has enrolled when the
  season starts, there is no competition that season.
- The operator's switch: `FANTASY_ENABLED=0` stops new enrollments, drafts and automatic openings on that server. A competition already
  drafted plays on. Rewards are a separate, unapproved switch.
- 10 fantasy teams: 1-10 human accounts
  (one team each) and named AI managers fill the rest to exactly 10. Ownership belongs to the
  account, not the NFL seat, so a seat change, leave/rejoin or GM firing never moves a team.
- The 10-human limit is stated before enrolment; an 11th person is refused with that explanation,
  never silently dropped. Participation and the seeded draft order freeze when the draft starts.
- One NFL player per fantasy roster (unique per league). Roster: QB, 2 RB, 2 WR, TE, FLEX
  (RB/WR/TE) + 5 bench = 12. No K/DEF.
- Half-PPR, weekly head-to-head, regular-season NFL games only. 10 teams -> 5 matchups a week,
  circle-method schedule (two full round robins over 18 weeks). Ties allowed. Standings: win% ->
  points scored -> head-to-head (only if exactly two teams are level and it is unambiguous) ->
  lower draft slot.
- Out of scope: waivers, trades, fantasy playoffs, keepers, prizes, chat, notifications.

### Scoring (integer hundredths of a point)

pass 1/25 yd, 4/TD, -2/INT; rush and receiving 1/10 yd, 6/TD; 0.5/reception.

## Statistic coverage audit

| Category | Persisted per player? | Scored |
|---|---|---|
| passing yds/TD/INT | `statLedger` | yes |
| rushing yds/TD | `statLedger` | yes |
| receptions, rec yds, rec TD | `statLedger` | yes |
| fumbles lost | no | **no** (not estimated) |
| individual 2-pt conversions | no | **no** (not estimated) |

### Player identity

The box score aggregates lines **by name** (`playerLinesFrom`, `src/sim-service/boxscore-map.ts`: the engine's
play trace carries names only), so two players of one NFL team who share a name cannot be told apart. Changing the
engine's trace to carry ids is a shared-engine change that this prototype deliberately does not make. Instead:

- such players (`ambiguousPlayerIds`, same NFL team + same name, any position) are **not draftable**;
- if it arises after the draft (a signing, a rename), the checkpoint journal lists them as `ambiguous`; for that
  block they are *unavailable at lock* (a bench player steps in, by the ordinary substitution rule) and their
  statistics are **never stored for either player**. Nothing is guessed or split.
- players on different teams are unaffected (the aggregation is per team), and ledger rows are keyed by the stable
  player id, so a trade moves the player and his statistics together.

Owner of a real fix (ids in the trace) should be the engine owner; until then this is a documented limitation.

## Checkpoint journal, multi-block commits and recovery

**Fantasy owns its bookkeeping; nothing of it is in the NFL league document.** `simulateBlock` (online/src/blocks.ts) ends with `recordCheckpoint`
(online/src/fantasy/journal.ts), one added line. After each regular-season block it leaves **one journal entry** (the team of every fantasy-position
player and the injury report **at the start of the block**, the ambiguous names, the block's supported statistics) on a *transient* key of the in-memory
state, which rides the worker's reply and a prepared block's delta like any other key. `withLeague` (db.ts) takes it off the state **before the document
is serialised** (`takeFantasyCapture`) and writes it to `fantasy_journal` in the same transaction that commits the games, and only for a league whose
fantasy switch is on (a `fantasy_leagues` row for the season). That row is not in the savepoint: if it cannot be written the advance is refused and rolled
back (retry is safe), because losing a block's journal would lose its statistics for good. This is the one coupling of the NFL advance to fantasy storage.
The switch itself is that `fantasy_leagues` row, so enabling or disabling fantasy writes nothing to the document and does not change its version.
Consequences, all tested: the document never holds a `fantasy*` key; **no fantasy action (enable, enroll, autopilot, draft pick, lineup edit, correction,
journal write) changes a byte of the document or its version**, and the prepared-block fingerprint covers every top-level key, so none of them can unprepare a
block; the prepared-block test makes fantasy writes between preparation and the press and still gets a hit. The capture runs after the games, reads
nothing it could change, draws no random numbers; a test shows the committed games are identical with fantasy on or off. The journal holds unrevealed
results, so it is in no client view because it is in no document. Whole-season retention in its own table (about 100-200 KB a season, deleted with the season's fantasy row).

`processCheckpoints` (store.ts) is the only thing that locks blocks. It runs in the NFL commit hook **and** is what recovery
repeats: it locks *every* played, unlocked block, in order, from each block's own journal entry. So:

- **Several blocks in one transaction** each keep their statistics (a regression plays all four in one transaction and checks the
  sum of the weekly rows against the engine's independent cumulative season totals; re-running changes nothing).
- **A failed hook** (it runs in a SAVEPOINT, so the NFL commit still lands) leaves `fantasy_leagues.hook_version` behind
  `league_state.version`. The next fantasy request, or the next NFL commit, catches up first, in its own committed transaction, from the journal only.
  Recovery uses only checkpoint-time facts: a later trade, injury report or rewritten ledger cannot change a lock. A lineup request that cannot confirm
  the lock state is refused (503) rather than accepted; one for a block that proves to have locked is refused as late.
- A league that enabled fantasy before journals existed falls back to the old ledger path (last block only; earlier weeks left unscored, never estimated).

## Finality, corrections, completion, provenance

Three states, kept separate. **Recorded**: the block's statistics snapshot (`fantasy_week_stats`), taken at the lock from the checkpoint journal in the
committed document, never from a prepared cache. **Revealed**: per account (`reveal.regularWeek[gm]`); it gates the fantasy *view* only. **Finalized**: a
`fantasy_week_facts` row exists for the week, which happens in the same transaction that records the statistics. Nobody has to watch anything for a week to finalize.

- **Lineups.** Set during the decision window; the advance that opens the block locks them atomically. Setting or not setting one never affects readiness.
  Fantasy adds no stage, clock or readiness. Fantasy's tables (including its switch and journal) are separate from `league_state`, which carries no fantasy key.
- **Provenance** per (team, week), immutable once locked (a trigger refuses an UPDATE of a locked lineup): `human_submitted` (the owner submitted it),
  `human_delegated` (the owner switched autopilot on, recorded with who and when), `automatic_fallback` (an AI manager, or an owner who set and delegated nothing).
  The facts carry the actor and timestamp; the view shows only owner / carry-over / default / AI, never an account. Fantasy does not decide what any of them earns.
- **Season completion** is derived from the league's own schedule (`plan.weeks`, from `seasonShape`, so a humans-only league is shorter than 18): complete only
  when every scheduled week has facts. It is durable (`completed_at`, season facts, one `season.completed` outbox row). The view shows `seasonComplete` only after the viewer reveals the last week.
- **Permissions.** View: league members. Enroll/withdraw/autopilot/lineup: the account's own team only, members only. Enable, start draft, repair: commissioner.
  **Ownership is not access**: a team stays owned by its account across a leave or a GM change (facts still name the account), but every read and write checks the *current* seat; re-claiming one restores access.

### The facts interface (read-only; for a reward layer or any consumer)

`online/src/fantasy/facts.ts`. Server-only: no HTTP route returns any of it, and the view never reads these tables. There is no wallet, balance, amount,
entitlement or reward-rule version in fantasy, and no `grant()` call anywhere. `REWARDS_APPROVED` is `false` (`rewards.ts` holds only that constant), and a test pins it.

- **Week fact** (`fantasy_week_facts`, one per team per week per revision): `key` = `fantasy:{league}:{season}:w{week}:{team}:r{revision}`, `leagueId`, `season`,
  `week`, `teamId`, `owner`, `hundredths`, `opponentTeamId`, `result` (W/L/T), `highScore`, `lineup {provenance, actor, at}`, `revision`, `supersedes`, `batchId`,
  `finalisedAt`, `visibleAt {phase:'REG', week}`.
- **Season fact** (`fantasy_season_facts`): `key` = `fantasy:{league}:{season}:final:{team}:r{revision}`, rank (always unique; no shared places), W/L/T, points, `decidedBy` (what separated this team from the one ranked directly above: `win_pct`, `points`, `head_to_head` for a level pair that met decisively, or `slot`; `none` for rank 1), `memberAtCompletion` and `completionCheckpoint`, revision, supersedes, batchId, finalisedAt, `visibleAt`. **Membership is frozen**: whether the account was a *current* league member is resolved inside the checkpoint transaction that completes the season (`{league}:{season}:v{NFL version}`), stored in the revision-1 fact, and carried unchanged by every later revision; a later departure, readmission, GM firing or seat change alters nothing, and an AI team's is `null` (no account). Week facts also carry `highScoreHolders`, the number of teams sharing the top score (every holder has `highScore: true`).
- **Owner**: `{kind:'user', userId}` or `{kind:'ai'}` (no `userId` property at all). One builder (`ownerOf`) makes it, and a CHECK constraint makes a user id on a non-user row impossible.
- **Immutable and monotonic.** A trigger refuses UPDATE on facts and events. A logical reward is (league, season, kind, week, team); revisions only go up, are never reused, and the original and every revision are kept. A revision is a *complete restated fact*, never a patch.
- **Outbox** (`fantasy_events`): kinds `week.finalized`, `week.revised`, `season.completed`, `season.revised`. Append-only, unique `eventId`, unique `batchId`, gapless `seq` per league (assigned under the fantasy row lock, so a consumer cannot skip a late commit and a hole is detectable). The payload is the complete facts for every affected team.
- **A correction is one batch.** Both matchup teams, the old and new high-score holder, and every re-ranked team are restated together: one `week.revised` row per week, plus one `season.revised` row if the season had completed (all ten teams, complete), all in one transaction. A consumer never sees half a batch.
- **Reads**: `currentWeekFacts`, `weekFactHistory`, `currentSeasonFacts`, `readEvents(league, afterSeq)`, and per-consumer cursors (`getCursor`, `advanceCursor`: forward only, never past the last event, idempotent; `leaguesWithUnread`). Reading never writes a wallet.
- **Repairs**: `POST /leagues/:id/fantasy/correct {blockFirst, reason, requestId?}`, commissioner only. It re-derives the block's statistics from the journal (nobody can enter a number), rewrites any that differ with an audit row each (old, new, actor, reason, `repair_id`), bumps the block revision, and restates only the facts whose content changed. A repeated `requestId` returns the first answer and writes nothing; a repair that finds nothing different writes nothing.
- **The consumer is the wallet's** (`economy/fantasyRewards.ts`, `economy/rewardsRunner.ts`; off, see docs/POINTS_BETTING.md). Whether a team whose GM set no lineup gets weekly pay is **not decided by the owner**; the reader defaults to no. This interface was specified by the economy session and **not yet agreed with the betting session**; it is a proposal.

## League formats

Plan and length come from `seasonShape` / `blockPlan`, never assumed. Verified by running them (`fantasy-formats.test.ts`):

| format | regular-season weeks | block ends | fantasy |
|---|---|---|---|
| NFL | 18 | 4, 9, 13, 18 | full season tested in fantasy-checkpoints.test.ts |
| humans-only, 4 teams | 18 | 4, 9, 13, 18 | **4 fantasy teams**; full season tested |
| humans-only, 6 teams | 15 | 7, 15 | **6 fantasy teams**; full season tested |
| humans-only, 8 teams | 14 | 7, 14 | **8 fantasy teams**; full season tested |
| humans-only, 10 teams | 18 | 4, 9, 13, 18 | full season tested, and a complete real-path journey (below) |
| humans-only, 12 teams | 22 | 11, 22 | 10 fantasy teams (the cap); full season tested (a non-18-week season) |

### Small leagues: fewer fantasy teams (decided by the owner)

Traced through the real humans-only flow: every NFL team contributes exactly **16 fantasy-eligible players** (3 QB, 4 RB, 6 WR, 3 TE), so a humans-only league of 4, 6, 8 or 10 teams holds
64, 96, 128 or 160. The approved ten-team competition needs 120 picks and, measured, a pool at least 1.25x the picks: at 1.07x (8 teams drafting 10 teams' worth from 128) the AI draft
got stuck at picks 110-118 in 5 of 6 runs; at 1.33x it never did. Of the options (keep refusing; fewer teams; smaller rosters; shared players; wider eligibility; a generated pool)
the owner chose **fewer teams**. Roster size (12), lineup (QB, 2 RB, 2 WR, TE, FLEX + 5 bench), scoring, one player per roster and eligibility are unchanged.

`sizeCompetition(pool)` picks the largest **even** number of fantasy teams, at most 10, with `teams x 12 <= pool / 1.25` and enough at each position for every team's starters: 4, 6, 8 or
10 teams for 64, 96, 128 or 160+ players. It is stored at enablement as `fantasy_leagues.team_count` (default 10), re-checked when the draft starts (closing with a note if the league can
no longer support it), and used for the draft length and snake order, the schedule (n/2 matchups a week), the enrollment cap (a league cannot enroll more people than it has fantasy teams),
AI fill, standings and facts. Fewer than four teams' worth (under 60 eligible players) is refused in plain words. Tested: complete seasons for 4, 6, 8, 10 and 12 NFL teams (4, 6, 8, 10 and 10
fantasy teams), each repeated four times for the small three with no stuck draft (12 of 12), plus pure tests of the sizing rule.
A schedule of four or six teams repeats opponents sooner (three or five distinct rounds), which is inherent to a smaller league. 
**A draft that cannot finish.** `advanceDraft` closes it, whichever path drove it (the start, a pick, a settle, or the commit hook that finishes it by rule): fantasy closes with a note
naming the pick and how many were made (`... could not be completed (no legal pick for X at pick N) after N of 120 picks ...`). Every pick already made stays as it was (nothing is rolled
back), `team_count` is not rewritten, nothing is locked, scored or published, the NFL advance that triggered it lands and the hook's version is the live one (no recovery loop), and the screen reads
it as `closed` with the note. Nothing later redoes it: restoring the missing players and advancing again leaves the same closed league with the same picks. Likewise a league that can no longer
support its stored size when the draft starts is **closed** ("can now support only 6 fantasy teams, fewer than the 10 it was set up for"), never shrunk, with no AI fillers or picks.
Both are tested (`fantasy-checkpoints.test.ts`, "a draft that cannot finish..."). The checkpoint journal row of a block that played before the league closed is kept as captured.

**When the competition is frozen.** *Size* is fixed at enablement (`fantasy_leagues.team_count`, before anyone enrolls) and never changes afterwards: a later check can only close fantasy.
*Human/AI counts* are not a snapshot of enablement: enrollment is open until the draft starts (first come, first served, up to the size), a person may enroll and withdraw, and the counts on the
season facts are those of the final fantasy teams (humans enrolled when the draft started, AI fillers for the rest), written with the facts at the completing checkpoint. Tested: size at enable equals
size at completion; a person who enrolled and withdrew before the draft does not count; the facts' `competition` equals the final teams on every revision.

**Schema.** `fantasy-schema-upgrade.test.ts` (throwaway databases, the real `migrate()` in a child process): a fresh database; a database built from master `57f5116` (no fantasy tables;
`fixtures/schema-master-57f5116.sql`) upgraded in place with its rows intact and a second run changing nothing; and a database from the earlier fantasy head `54e908a`
(`fixtures/schema-fantasy-54e908a.sql`) upgraded with its fantasy rows intact, the existing league defaulting to a ten-team competition, its old season fact keeping a null competition
(never invented), the outbox now accepting `block.disclosable` and still refusing an unknown kind, immutability surviving, and a second run changing nothing.

### The 8-team CI failure, as actually diagnosed

The first CI run of `4fef073` failed `fantasy-formats.test.ts` (8-team full season: no week facts after block 1). I first attributed it to the pool check; that was wrong
and unproven. Reproduced locally in 5 of 6 runs (the three with captured logs are quoted): fantasy's row stayed `enrollment` with no note and `hook_version` 4 behind NFL version 5, and the
server logged `a post-write hook failed and was skipped ... no legal pick for ai-4 at 111` (110, 118, 111 in different runs). So the guard that stopped it was the AI draft's own
"no legal pick" error inside the commit hook (rolled back by the savepoint, retried by recovery, failing again), **not** the eligible-count guard (128 >= 120 passed it) and
**not** contention. The NFL commit was unaffected. Fixes: a pool margin (now expressed as the competition size), the stuck-draft closure, and a failure message in the test that names status, note, version and pool size.

### The local `prepare-http.test.ts` failures (evidence, not a verdict)

Two tests failed in one local run of the whole online suite on `fcbd25a`'s successor (full run in parallel on one database, as CI does); both passed alone, twice, and again in a later full run
on the same code plus later commits (1224 passed). What the saved log shows:
- Test 1 (`a GM's journey ...`): `expected +0 to be 1` for `hit`. Its logged events, in order: `queued` (league 7222345a, v5), `invalidated`, `queued` (v6), **`miss` reason `still-running`**,
  `prepared` (v6, simMs 3849, waitMs 2514), `invalidated`. So the press reached the server while that league's preparation was still running; nothing was reusable; the real transaction ran instead.
- Test 2 (`a second process ...`): a cascade. Its own expected `miss ... fingerprint-mismatch ... ["players"]` DID appear (the test edits a player on purpose); the failing assertion was that
  the `hit` count from test 1 is still 1, which test 1's failure had left at 0.
- Likely mechanism, **inferred from the log, not proven**: the test waits with `A.count("prepared") >= 1` / `> preparedBefore`, which counts `prepared` events of **every league** the server logs. The same
  log contains `prepared` events for two other leagues (`341cf4cf...` REG1-4 v3, `615cbe56...` REG5-9 v77) that belong to other suites running at the same time against the shared database. Such an event can
  satisfy the wait before the test's own league is prepared, and the press then lands on a still-running preparation. That is a test-isolation weakness in #155's test (it predates fantasy),
  made more likely by any additional suite that leaves leagues at preparable checkpoints, which my new suites do.
- Not established: whether the fantasy hook or my schema/outbox changes affect preparation (the 10-12 fantasy and prepared-block suites assert they do not), and whether load alone would reproduce it.
  I did not change `prepare-http.test.ts` (it is #155's); a fix is to count only events for the test's own league. Evidence kept: the failing run's log (`/tmp/online-full4.log`, ephemeral) and the excerpts above.

### Checkpoint timeline

Five different moments, never conflated:

| moment | when | what happens | where it is visible |
|---|---|---|---|
| lineup lock | the NFL advance that SIMULATES block k, in its transaction | every team's lineup for block k is frozen (provenance recorded) | `fantasy_lineups.locked_at`, `fantasy_blocks` row |
| stats capture | the same transaction | the block's persisted statistics are journaled from the saved league, never estimated | `fantasy_journal`, `fantasy_week_stats` |
| internal finality | the same transaction | each week of block k is scored; week facts r1 and `week.finalized` events are written | `fantasy_week_facts`, outbox |
| disclosure | the checkpoint that LEAVES block k: the advance that starts block k+1 (its first week is played); for the block that ENDS AT THE TRADE DEADLINE (`seasonShape.deadlineWeek`: block 2 of `[4,9,13,18]`, block 1 of `[7,15]`, `[7,14]`, `[11,22]`) the advance INTO the deadline stage, where nothing is simulated; for the last block the advance out of the regular season | `block.disclosable` event, carrying the current revision of every fact of the block (plus the season facts for the last block) | outbox, `fantasy_blocks.exit_version` |
| Credit eligibility | the wallet's decision, **keyed on `block.disclosable` only** | not computed in fantasy; no amount exists here; rewards stay disabled | the wallet |

Simulating a block therefore publishes nothing rewardable: its facts are final but not disclosable until the league has moved past it. This matches the betting module's own
funds timeline (a bet on block k settles at the checkpoint that leaves block k). Tested for the 10- and 12-team seasons, including the deadline-entry disclosure (a block is absent from the disclosures after its own advance,
present with exact weeks and the exit version after the next one, and the last block after the stage reaches the playoffs), and in the real-path journey below.

### A complete journey through the real paths (10 teams)

`fantasy-humans-only-journey.test.ts`: nine users claim seats in a new `humansOnly` league; setup closes (the league forms as 9 people + 1 CPU team); the league's own player draft,
coaching draft and training camp are played with the same `decide*` actions the screens call; every advance is the real `readyUp` transaction (block simulation, the
fantasy commit hook inside it); enabling before the league has formed is refused with its reason; fantasy is switched on and nine enroll after the player draft; the **turn-based
fantasy snake draft** runs (AI turns settle, each human takes their own pick: 9 x 12 human picks, 12 AI); one human submits block 1's lineup before the advance that locks it; the
regular season is played to the playoffs. It asserts 18 weeks x 10 teams of facts, once each, four blocks locked and disclosed at [1,4],[5,9],[10,13],[14,18], one
`season.completed`, ranks 1 to 10, provenance (the person who submitted is `human_submitted`, the others `automatic_fallback`), and no fantasy key in the NFL document. It is **not HTTP**
(the browser journey covers HTTP, for an NFL-format league) and it stops at the playoffs.

**It found a real defect:** the league's season number rolls over (2026 to 2027) in the offseason, after enrollment may open, so a fantasy row enabled in the offseason was bound to
the old season and every block's journal was refused as belonging to a season fantasy was not in: nothing locked or scored. A row still in enrollment now follows the league's season.
Also from the same flow: in a humans-only league fantasy can be switched on only after the league has formed and drafted (the eligible count is not knowable before).

### Competition facts on every season fact

Each `SeasonFact` carries `competition: { size, humanTeams, aiTeams, formatVersion }`: the number of fantasy teams the ranks belong to (ranks are exactly 1..size), how many are
human and how many AI (an AI team never carries an account), and `formatVersion` (`fantasy-comp-1`: even team counts 4-10 from 16 eligible players per NFL team at a 1.25x margin,
12-player rosters, no byes), so a consumer can pin the rule it applied. Stored as columns on `fantasy_season_facts`, restated unchanged on every revision (a correction batch
restates the whole competition), and carried in `season.completed`, `season.revised` and the last block's `block.disclosable`. Week facts do not carry it (a week fact's league-level
context is the season fact). Change `COMPETITION_FORMAT_VERSION` whenever the sizing or format rule changes. Fantasy still states facts only: no amount, no entitlement.

### Consumer contract (stand-in reader)

`fantasy-checkpoints.test.ts` runs a reference consumer that uses only `readEvents` and a cursor: it keys each fact by its logical id (league, season, kind, week,
team), keeps the highest revision, and ignores a repeated fact key. It converges on the facts tables under duplicate delivery, reversed (out-of-order) delivery
and restarts from a stored cursor. **This is not the wallet's reader**: #156 contains a ledger with an idempotent `grant(key)` but no fantasy reader, so no joint
test against it is possible yet; agreement with the wallet owner on the read shape is outstanding.

## Draft

Snake, optional, never blocks NFL advancement. Every pick (human, AI, autopick) goes through one
function, `applyPick`, under the fantasy row lock. Turn token = `pickNo`; a stale token is
refused, a duplicate of an applied pick is an idempotent no-op. Picks and turns are persisted.
Completion rule (server-side): at the NFL commit that locks regular-season block 1, any
unfinished draft is completed by autopick, and rosters are guaranteed complete and usable.

## Lineups and locking

One lineup per sim block (the NFL regular season has four blocks). The lock is the NFL commit that
contains the block's played games; the hook runs inside that transaction (SAVEPOINT), so a
privately prepared block cannot lock early and there is no clock-based lock. Substitution is a
pure function of (lineup, bench order, lock snapshot): a starter who is on bye or listed out at
the lock is replaced by the first eligible bench player. No in-block or hindsight information.

## AI managers

Separate from NFL GMs. Input is a `PublicPlayer` (name, position, age, public rating/draft info,
team); no contract, strategy, hidden seed or simulation data. Randomness is seeded from public ids.
Deterministic and non-hindsight. Abandoned human teams run on an **autopilot** policy (same
chooser); the owner can resume at any time; there is no silent transfer.

## Authority, privacy, consistency

- Fantasy never writes `league_state` and never bumps the NFL version. Lock order is
  `league_state FOR SHARE` then `fantasy_leagues FOR UPDATE`, the same order as the NFL hook.
- A hook failure rolls back only the fantasy savepoint; the NFL commit still lands.
- Scores are never stored; they are recomputed from immutable stat rows, so scoring is idempotent.
  Scores are shown only up to the viewer's own reveal marker (`reveal.regularWeek[gmId]`).
  The private draft seed is never sent to clients. Responses are bounded (fixed roster/pool caps:
  QB 36, RB 72, WR 96, TE 40).
- **Corrected results:** committed games are final; stat rows are first-write-wins and change only through the audited, commissioner-only re-derivation above.

## Integration with #152 and #155

#155's head (a81a97d) contains #152's (9b40831) and is the integration base; this branch merges it (master b8fb516). Runtime, not just textual,
compatibility is tested on native PostgreSQL: `fantasy-prepared.test.ts` runs a real background-prepared block (real worker thread) and shows fantasy locks
nothing while it is only prepared, then locks and scores exactly the block's statistics when the prepared delta is applied at commit, with the journal
carried inside the delta and written to `fantasy_journal`. Shared-file edits are additive: the transaction hook and the capture take/persist calls in `db.ts` (kept alongside #155's `noteCommit`), tables appended to `schema.sql`, one line in `blocks.ts`, a nav item/route, a How It Works topic. The per-league hidden-draw secret
(#152) is why a test that compares two copies of a league must copy `league_secrets` too.

## Limitations

- Fumbles lost and 2-pt conversions are unsupported. Same-team same-name players are withheld, not resolved (needs ids in the engine trace).
- If no injury report was recorded for a block, nobody is treated as out at lock; in-block injuries never trigger substitution.
- One competition per league per season; enrolment requires league membership. Fantasy writes nothing to the NFL document; the journal is persisted by the advance transaction itself.
- No waivers/trades/playoffs; draft pool capped. Rewards are not enabled and their rules are not approved.
- A block played partially and retried loses the earlier weeks' ledger (pre-existing behaviour of `simulateBlock`); those weeks would be left unscored.
- No SSE for fantasy (polling/reload). The browser journey (`online/dev/fantasy-browser-journey.mjs`) uses HTTP for league plumbing and is not part of `npm run e2e`.
