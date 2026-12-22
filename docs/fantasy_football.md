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

`simulateBlock` (online/src/blocks.ts) ends with `recordCheckpoint` (online/src/fantasy/journal.ts), one added line.
When fantasy is switched on (`state.fantasyFootball`, set by enabling it) it appends **one journal entry per regular-season block** to
`state.fantasyJournal`: team of every fantasy-position player and the injury report **at the start of the block**,
the ambiguous names, and the block's supported statistics. It runs after the games, reads nothing it could change,
draws no random numbers, and a test shows the committed games are identical with fantasy on or off.
Because it is in the league document it is committed **atomically with the games**, whatever the fantasy hook does,
and it travels inside a prepared block's delta (#155). It holds unrevealed results, so it is stripped from every client view
(`stripFantasyJournal`). Whole-season retention, dropped when the season changes; about 100-200 KB for a season.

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

- **Finality.** A week is final once its block is locked with statistics (committed results do not change). The view shows scores and `final` only for weeks
  the viewer has revealed. Server-side facts (`finalFacts`) are true earlier, so each carries `payable`: every enrolled account that still holds a seat has
  revealed the week (`payableThrough`).
- **Audited corrections.** `POST /leagues/:id/fantasy/correct {blockFirst, reason}`, commissioner only: re-derives the block's statistics from the journal and,
  if stored rows differ, rewrites them, records each change in `fantasy_corrections` (old, new, actor, reason), and bumps `fantasy_blocks.revision`. Nobody can
  enter a number; lock inputs and lineups are never touched. Idempotent.
- **Season completion.** `fantasy_leagues.completed_at` is set when every block is locked with statistics; shown to a viewer (`seasonComplete`) only after they reveal the last week.
- **Lineup provenance.** `fantasy_lineups.source/set_by/locked_at/lock_version`; the view says owner / carry-over rule / default rule / AI manager and when it locked, never an account.
- **Permissions.** View: league members. Enroll/withdraw/autopilot/lineup: the account's own team only, members only. Enable, start draft, correct: commissioner (enable re-checks it under the row lock).

## Shared-wallet interface (not enabled)

`online/src/fantasy/rewards.ts` is a port: week facts keyed `fantasy:{league}:{season}:w{week}:{team}:r{revision}` and season facts
`fantasy:{league}:{season}:final:{team}` (`finalFacts`), human accounts only (AI flagged, no wallet), `grant(wallet, amount, key, kind, refs)` as the call
the wallet owner provides. **`REWARDS_APPROVED` is `false`, no amount exists anywhere, and `settleRewards` refuses to grant**; a test pins it. A correction
produces a new revision key rather than rewriting an old one.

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
carried inside the delta. Shared-file edits are additive: the transaction hook in `db.ts` (kept alongside #155's `noteCommit`), one import in `index.ts` plus
`stripFantasyJournal`, tables appended to `schema.sql`, one line in `blocks.ts`, a nav item/route, a How It Works topic. The per-league hidden-draw secret
(#152) is why a test that compares two copies of a league must copy `league_secrets` too.

## Limitations

- Fumbles lost and 2-pt conversions are unsupported. Same-team same-name players are withheld, not resolved (needs ids in the engine trace).
- If no injury report was recorded for a block, nobody is treated as out at lock; in-block injuries never trigger substitution.
- One competition per league per season; enrolment requires league membership. Enabling fantasy is the one fantasy action that writes the NFL document (a flag).
- No waivers/trades/playoffs; draft pool capped. Rewards are not enabled and their rules are not approved.
- A block played partially and retried loses the earlier weeks' ledger (pre-existing behaviour of `simulateBlock`); those weeks would be left unscored.
- No SSE for fantasy (polling/reload). The browser journey (`online/dev/fantasy-browser-journey.mjs`) uses HTTP for league plumbing and is not part of `npm run e2e`.
