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

`statLedger` (per week, per player id, cleared at the start of each regular-season block) is the
only complete source; box-score `playerLines` are deleted for games with no human team and
attribute by name. Fantasy therefore snapshots the ledger at the lock. If a block's ledger is
missing the weeks are left unscored (`stats_ok=false`) rather than guessed.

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
- **Corrected results:** committed games are final; stat rows are first-write-wins. To repair a
  block, delete its `fantasy_blocks` / `fantasy_week_stats` rows and re-snapshot; scores follow.

## Coordination with open PRs #152 and #155

Shared-file edits are small and additive: a transaction hook in `db.ts`, one import line in
`index.ts`, tables appended to `schema.sql`, a nav item/route, and a How It Works topic.
`git merge-tree` against both branches reports no conflicts. #155's prepared-block path applies
inside `withLeagueLocked`, so the hook still fires at the committing transaction. This was
checked by reading the diff and a textual merge only; the merged result was not run.

## Limitations

- Fumbles lost and 2-pt conversions unsupported. Same-name players on one roster can collide in
  attribution. Two blocks committed in one transaction lose the earlier block's ledger (weeks
  unscored). No injury ledger -> nobody is treated as out at lock; in-block injuries never
  trigger substitution.
- One competition per league per season; enrolment requires league membership.
- No waivers/trades/playoffs; draft pool capped.
- Lineup locking depends on the hook running at the NFL commit.
- No SSE for fantasy (polling/reload). The browser journey (`online/dev/fantasy-browser-journey.mjs`)
  uses HTTP for league plumbing and is not part of `npm run e2e`.
