# Coaching turnover — interface contract (Agent 3 → Agent 4)

Agent 3 owns the coach lifecycle, the annual market and the offseason
orchestration (`ui-source/src/state/coachingMarket.ts`). Agent 4 owns
**retired-player coach candidates** only: turning players who just retired into
`Coach` records the market can offer. Nothing else in this file needs Agent 4 to
touch it.

## 1. Stable identity and role

* `Coach.id` is permanent and never reused. Existing coaches keep `c_<n>`.
  Market-generated coaches are `cg_<season>_<ROLE>_<n>`. **Retired-player
  coaches are `cp_<playerId>`** — one coach per player, ever, so re-running the
  source (reload, retry, second server) can never mint a duplicate.
* `Coach.role` (`CoachRole`) is fixed for the coach's life. A coach never
  changes role; "movement" means changing `team`.
* Ownership is a single field: `coach.team` (`string | null`). One coach, one
  job, by construction. The pair `(team, role)` holds at most one coach —
  `auditCoachOwnership(s)` reports violations and `applyCoachHire` is the only
  mutation path that moves a coach.

## 2. Lifecycle and availability

New **optional** fields on `Coach` (old saves have none; they are backfilled
deterministically, staffs untouched):

| field | meaning |
|---|---|
| `age` | years; +1 each offseason |
| `status` | `"active"` (default when absent) or `"retired"` |
| `origin` | `"league"` \| `"generated"` \| `"retiredPlayer"` |
| `sourcePlayerId` | set only for `retiredPlayer` coaches |
| `enteredSeason` | season the coach first joined the pool |
| `idleSeasons` | consecutive offseasons unsigned |
| `retiredSeason` | set when `status` becomes `"retired"` |

**Available** ⇔ `status !== "retired"` && `team === null` (`isCoachAvailable`).
A fired coach is also not available to the team that fired him until the market
closes (`market.barred[coachId] === team`).

## 3. Annual market storage

`LeagueState.coachingMarket?: CoachingMarketState | null` (absent in old saves
= no market this year).

```ts
interface CoachingMarketState {
  season: number;                    // the season that just ended
  status: "open" | "closed";
  seeded: boolean;                   // candidate sources have run
  barred: Record<string, string>;    // coachId -> team that let him go
  departures: CoachingChange[];      // fired / expired / retired
  hires: CoachingChange[];           // filled at close
  entrants: string[];                // ids that joined the pool this year
}
```

A new market replaces the previous one each offseason. Candidates are ordinary
entries in `LeagueState.coaches` — there is no second pool.

## 4. The hook

```ts
// coachingMarket.ts
export interface CoachSourceContext {
  season: number;                 // the season that just ended
  need: Record<CoachRole, number>; // open slots to cover, per role, incl. buffer
  seed: number;                   // deterministic stream seed for this market
}
export type CoachCandidateSource = (s: Readonly<LeagueState>, ctx: CoachSourceContext) => Coach[];
export const COACH_CANDIDATE_SOURCES: CoachCandidateSource[];   // Agent 4 appends one entry
```

When it runs: once, on entering the `coachingHiring` stage (after the
retirement stage has committed, so `player.retired === true` is final), before
any GM can hire. `seedCoachingMarket(s)` is idempotent (`market.seeded`).
Registered sources run first; generated coaches then fill whatever per-role
shortfall remains, so candidates from Agent 4 displace generated ones.

Source rules:

* **Pure and deterministic** from `(s, ctx)`: no `Math.random`, no `Date`, no
  mutation of `s`. Derive any randomness from `ctx.seed` + `playerId`.
* Return fresh `Coach` objects: `team: null`, `contract: null`,
  `status: "active"`, `origin: "retiredPlayer"`, `sourcePlayerId`, `age`,
  `id: "cp_" + playerId`. Name = the player's name.
* Rating fields per role exactly as elsewhere: HC → `discipline`,
  `gameManagement`, `aggressiveness`; OC/DC → `scheme`, `playCallIq`,
  `tendencyPassRate`/`tendencyBlitzRate`; the nine development roles →
  `overall`. All 0–99 (HC/OC/DC on the UI scale, see `coachScale.ts`).
* Return at most `sum(ctx.need)` coaches; the market dedupes by `id` and by
  `sourcePlayerId` and drops any with a role/field problem.
* A player may only become a coach if `player.retired` and no `cp_<id>` already
  exists in `s.coaches` (the market also enforces this).

## 5. Save compatibility and determinism

* Everything above is additive and optional; no existing field changes type.
* `ensureCoachLifecycle(s)` (called from `upgradeLeagueState`) backfills `age`,
  `status`, `origin`, `enteredSeason` from a hash of `coach.id` — it never
  moves, fires or re-contracts anyone.
* All turnover and generation is seeded from `league.seed`, the season and ids
  (never wall-clock or call order), so server, client and replays agree.
