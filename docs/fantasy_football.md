# Fantasy football (prototype)

**Status: prototype. Unmerged, undeployed.** An optional, per-league side game that scores the
simulated NFL players' regular-season stat lines. It never touches NFL rosters, contracts,
strategy, simulation, randomness or cadence.

Code: `online/src/fantasy/` (rules, scoring, schedule, lineup, ai, season, store, routes), tables
appended to `online/schema.sql`, UI in `ui-source/src/screens/FantasyFootball.tsx`.

## Rules

- Off by default; the commissioner enables it per league. 10 fantasy teams: 1-10 human accounts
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
- **Not built / agreed with nobody**: the consumer itself, a wallet, reward amounts and rule versions are another workstream's. This interface was specified by the economy session and **not yet agreed with the betting session**; it is a proposal.

## League formats

Plan and length come from `seasonShape` / `blockPlan`, never assumed. Verified by running them (`fantasy-formats.test.ts`):

| format | regular-season weeks | block ends | fantasy |
|---|---|---|---|
| NFL | 18 | 4, 9, 13, 18 | full season tested in fantasy-checkpoints.test.ts |
| humans-only, 4 teams | 18 | 4, 9, 13, 18 | **refused**: 64 eligible players |
| humans-only, 6 teams | 15 | 7, 15 | **refused**: 96 eligible players |
| humans-only, 8 teams | 14 | 7, 14 | plan verified; **marginal**: 128 eligible players against 120 needed, so some leagues (ambiguous names, thin positions) are closed by the pool check. No full season run |
| humans-only, 10 teams | 18 | 4, 9, 13, 18 | full season tested |
| humans-only, 12 teams | 22 | 11, 22 | full season tested (the non-18-week complete season) |

A ten-team draft needs 120 distinct players and enough at every position, so a league whose NFL teams hold fewer eligible players cannot run it. Enablement
is refused in plain words (409, "not available in a league this small"); the draft start re-checks and closes fantasy with that note rather than stalling.
For each format that can hold fantasy, a complete season is played one block per transaction, and after every block exactly the weeks played so far have facts
(each once, ten teams a week), block locks equal the plan, and `season.completed` appears only after the final scheduled week.
**Caveat:** the humans-only *state* in these tests is the standard league cut down the way `formHumansOnlyLeague` cuts one but keeping real rosters (the real
stage flow needs a whole NFL player draft; `humans-only-circuit.test.ts` covers that flow without fantasy). Fantasy has not been played through that real flow.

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
