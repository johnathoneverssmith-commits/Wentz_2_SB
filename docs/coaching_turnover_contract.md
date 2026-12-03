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
= no market this year). One market per offseason; the next replaces it.

```ts
interface CoachingMarketState {
  season: number;                    // the season that just ended
  status: "open" | "closed";
  seeded: boolean;                   // candidate sources have run
  barred: Record<string, string>;    // coachId -> team that let him go (fired, or released by a hire-over)
  departures: CoachingChange[];      // fired / expired / retired
  hires: CoachingChange[];           // filled by the board
  entrants: string[];                // ids that joined the pool this year
  hiring?: {                         // the round-and-turn board
    round: number; maxRounds: number;          // 6
    order: string[];                           // round-1 order; even rounds run it backwards
    turnIndex: number; actedThisRound: string[]; hiresThisRound: number;
    moves: { round; team; kind: "hire" | "pass"; coachId?; role?; replaced?; by?: "staff" | "fallback" }[];
    complete: boolean; endedBy?: "quiet" | "limit" | "empty";
    fallback: { team; role; coachId }[];       // jobs the final safety filled
  };
}
```

Candidates are ordinary entries in `LeagueState.coaches` — there is no second pool.

## 4. The hook, and when candidates enter

```ts
export interface CoachSourceContext {
  season: number;                  // the season that just ended
  need: Record<CoachRole, number>; // slots to cover per role (at least 2, more if the pool is short)
  seed: number;                    // deterministic stream seed for this market
}
export type CoachCandidateSource = (s: Readonly<LeagueState>, ctx: CoachSourceContext) => Coach[];
export const COACH_CANDIDATE_SOURCES: CoachCandidateSource[];   // Agent 4 appends one entry
```

**Timing.** `seedCoachingMarket` runs exactly once per market, inside
`beginCoachingHiring`, when the `coachingHiring` stage opens (after the
rookie-draft retirements have committed, so `player.retired === true` is
final) and **before any team is on the clock**. Everyone the sources add is in
`LeagueState.coaches` for round 1. Nothing is generated or added in later
rounds, and a reload or second server cannot re-run it (`market.seeded`).
Registered sources run first; generated coaches fill any per-role shortfall
afterwards, so Agent 4's candidates displace generated ones.

Source rules are unchanged: pure and deterministic from `(s, ctx)`; return new
`Coach` objects with `team: null`, `contract: null`, `status: "active"`,
`origin: "retiredPlayer"`, `sourcePlayerId`, `age`, `id: "cp_" + playerId`;
role-appropriate ratings (HC: `discipline`/`gameManagement`/`aggressiveness`;
OC/DC: `scheme`/`playCallIq`/tendency; development roles: `overall`); at most
`sum(ctx.need)`; the market drops duplicates by `id` and `sourcePlayerId`.

## 4b. The hiring rounds (what a coach is entering)

* Order: reverse of the rookie draft's first round (best record first), the
  coaching draft's convention; each round snakes. No humans-first slot.
* A turn is one hire or a pass, only by the team on the clock. Hiring over an
  incumbent uses the turn, releases him to the pool and bars him from that
  team this market. Everyone acts before the next round.
* The market ends after a round with no hire, after round 6, or when no coach
  is available. A timed-out GM's staff fills their most important vacancy or
  passes. Only after the board ends does the final safety fill any empty job
  (round-1 order, head coach first, best available, generated if none).
* Retired coaches (`status: "retired"`) are never available and are dropped
  three seasons after retiring. A `cp_` coach is therefore not regenerated for
  the same player while he is still in the pool.

## 5. Save compatibility and determinism

* Everything above is additive and optional; no existing field changes type.
* `ensureCoachLifecycle(s)` (called from `upgradeLeagueState`) backfills `age`,
  `status`, `origin`, `enteredSeason` from a hash of `coach.id` — it never
  moves, fires or re-contracts anyone.
* All turnover and generation is seeded from `league.seed`, the season and ids
  (never wall-clock or call order), so server, client and replays agree.
