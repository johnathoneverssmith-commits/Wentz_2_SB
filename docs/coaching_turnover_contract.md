# Coaching turnover — interface contract (Agent 3 → Agent 4)

Agent 3 owns the coach lifecycle, the annual market and the offseason
orchestration (`ui-source/src/state/coachingMarket.ts`). Agent 4 owns
**retired-player coach candidates** only: turning elite players who retired
**three to five seasons earlier** into `Coach` records the market can offer
(`ui-source/src/state/retireeCoaches.ts`). Nothing else in this file needs Agent 4 to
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
| `sourcePosition`, `sourceRetiredSeason` | `retiredPlayer` coaches: the position played and the season retired (with `enteredSeason`, the full provenance) |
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
  seeded: boolean;                   // candidate sources have run (the guard: a reload cannot re-run them)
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

**Market identity.** A market is identified by `coachingMarket.season` (the season
that just ended; one market per season, replaced the next year). Every turn
carries the token `m<season>.<round>.<turnIndex>` (`coachingTurnToken`). A request
must send it; the server (`decideCoachingMarketTurn`, inside the league lock) and
the local store both refuse a missing or different token, so a click captured in
one offseason can never act in a later market even when team, coach, round and
turn index match. Only the server's own staff turn is exempt.

**Source ledger.** `LeagueState.coachSourcePlayerIds?: string[]` records every
player ever turned into a coach. It is never pruned: retired coaches are dropped
three seasons after retiring, and without the ledger a pruned `cp_<id>` could be
minted again. A source need not check it — `seedCoachingMarket` rejects anything
whose `id` exists, whose `sourcePlayerId` is on a live coach, or whose
`sourcePlayerId` is in the ledger.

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
  three seasons after retiring — except one still named by the coaching draft's
  pick list, which keeps history readable. A `cp_` coach is never regenerated
  for the same player, pool or no pool (the ledger above).
* The order is "best record first" because it is the reverse of the rookie
  draft's round 1 (when a traded first-round pick leaves the owner-resolved list
  unusable, the reverse of the slots the teams earned — never a plain wins sort), exactly the coaching draft's existing convention (the draft
  is built from the completed season's standings before the rollover resets
  them). It is a deliberate carry-over, not a new design choice; changing it
  would change both.

## 5. Save compatibility and determinism

* Everything above is additive and optional; no existing field changes type.
* `ensureCoachLifecycle(s)` (called from `upgradeLeagueState`) backfills `age`,
  `status`, `origin`, `enteredSeason` from a hash of `coach.id` — it never
  moves, fires or re-contracts anyone.
* All turnover and generation is seeded from `league.seed`, the season and ids
  (never wall-clock or call order), so server, client and replays agree.

## 6. Replay snapshots (what pruning may and may not touch)

Each stored `GameResult` carries `staffs`: the home and away HC/OC/DC as plain
engine-unit values (names and numbers — no coach ids, no references to coach
objects), written when the block is simulated. A replay (`regenerateBroadcast`)
uses them, so replacing, aging, retiring or deleting a coach cannot change a
played game (`online/test/replay-staff.test.ts`).

**Old results are best-effort, not exact.** A result written before this change
has no `staffs`; its replay uses whoever coaches the team *now* (or the engine's
league-average staff if no coach is there), the way replays always worked. That
can differ from the original game and this is documented, not fixed.

Historical coach ids elsewhere: `coachingChanges` stores names; the market's own
`moves`/`hires` exist only for the current market and render `"a coach"` for a
missing id; the coaching draft's pick list is protected from pruning.

## 7. Handoff for Agent 4 (self-contained)

The retired-player source is implemented (`retireeCoaches.ts`) and registered in
`COACH_CANDIDATE_SOURCES`; the notes below are its contract. It touches no other lifecycle code.

* **Signature:** `(s: Readonly<LeagueState>, ctx: {season; need: Record<CoachRole, number>; seed}) => Coach[]` — pure, deterministic from `(s, ctx)`, no wall clock, no mutation of `s`.
* **Who qualifies is Agent 4's rule, not the market's.** The market assumes nothing about *when* a player becomes eligible: an earlier draft of this handoff said "retired this season", which is superseded — a source that offers a player 3–5 seasons after retirement (from retained retirement evidence) is compatible as is. The market only requires: the player is not in `s.coachSourcePlayerIds` (skipped silently if he is), the output is a pure function of `(s, ctx)` so a re-run offers the same people, and the player's retirement record is still readable *when the source runs* — the league drops old retirees (`forgetOldRetirees`, `compactRetired`) so any retained evidence has to live outside what those delete.
* **Input to read:** `s.retireeEvidence` (see §8) — elite retirees whose `ctx.season - retiredSeason` is 3, 4 or 5 and whose id is not in `s.coachSourcePlayerIds`. Not `players`: a retiree's record is deleted a season after retirement, so the delay is only possible from the evidence.
* **Output per coach:** `id: "cp_" + playerId` (permanent, one per player ever), `team: null`, `contract: null`, `status: "active"`, `origin: "retiredPlayer"`, `sourcePlayerId: playerId`, `age`, `role`, and role-appropriate ratings (HC `discipline`/`gameManagement`/`aggressiveness`; OC/DC `scheme`/`playCallIq` + `tendencyPassRate` (OC) or `tendencyBlitzRate` (DC); development roles `overall`). Return at most `sum(ctx.need)`; the market keeps at most `ctx.need[role]` per role and drops duplicates.
* **When it runs:** exactly once per market, inside `beginCoachingHiring`, as the `coachingHiring` stage opens — after the rookie draft's retirements are final and before any team is on the clock. Never in later rounds, never on reload (`market.seeded`). Newly added coaches are in `LeagueState.coaches` for round 1.
* **Pruning/dedup:** do not keep your own coach store. Retired coaches are pruned after three seasons; `coachSourcePlayerIds` stops the same player returning. Do not read `coachingMarket` from outside the hook.
* **Files:** `ui-source/src/state/coachingMarket.ts` (hook, seeding, ledger), `ui-source/src/domain/coach.ts` (fields), `ui-source/src/domain/league.ts` (`coachSourcePlayerIds`), tests in `ui-source/src/state/coachingMarket.test.ts` ("registered sources…", "a player who became a coach is never offered again…").

## 8. Retired-player coaches as built (`retireeCoaches.ts`)

* **Canonical representation:** `origin: "retiredPlayer"` + `sourcePlayerId` + `sourcePosition` + `sourceRetiredSeason` (+ `enteredSeason`) on `Coach`; id `cp_<playerId>`. No object-valued origin.
* **Two stores, two jobs.** `LeagueState.retireeEvidence?: RetireeEvidence[]` is *evidence only* (id, name, position, retired season, last age, legacy score, Hall-of-Fame flag), captured by `recordRetireeEvidence` at the top of `compactRetired` and `forgetOldRetirees` — the rollover's first compaction, shared by solo (`store.ts`) and online (`phases.ts`) — and pruned six seasons after retirement. Only elite retirees really on file are recorded: an older save starts empty and fills as seasons pass; nothing is invented. `coachSourcePlayerIds` stays the only permanent "has been a coach" memory; evidence is never flagged.
* **The source is pure** (`retiredPlayerSource`): each candidate's entry roll and ratings are keyed by `(ctx.seed, playerId, season)`, ties break on id, nothing is mutated. The market inserts, ledgers and de-duplicates.
* **Eligible is not entry:** per-market entry chance 18% / 14% / 10% at 3 / 4 / 5 seasons (scaled 0.8–1.2 by legacy); at most 3 a market, at most 8 unhired retiree-coaches, at most `ctx.need[role]` per role. A role with no slot is skipped (the player may roll again next year); a coordinator pick whose slot is closed falls back to the position role.
* **Roles:** position coach for the group (`COACH_POSITION_GROUPS`), K/P to ST, QB/RB/OL/WR group to OC and defenders to DC with 5% (30% for a Hall of Famer, 15% at legacy 70+). Never HC or MED.
* **Quality (provisional, pending approval):** `74 + 4.5·z(legacy) + 13·noise` with z centred on the measured elite-retiree legacy (mean 55, sd 12), clamped 35–99 on `overall` / `playCallIq`. No potential field exists, so none is invented.
* **How it was measured.** Lifecycle runs (`online/test/retiree-coaches-stress.test.ts`, opt-in) drive the server's own stage machine: regular-season and preseason games are played by the real engine (`simulateBlock`); retirement, honours, evidence capture and the market are the production rules. The default run forces a champion rather than playing the postseason; `RETIREE_PLAYOFFS=1` plays it. On seeds 7001/7002 the two modes gave the same shape: no eligible player until about season 5, first entrants in seasons 6–10, 6–9 entrants over 12 seasons, unhired peak 1–4. Elite retirements start at 1–3 a season (a new league has no honours history) and grow to 5–14.
