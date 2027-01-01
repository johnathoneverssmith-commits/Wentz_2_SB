/**
 * The game actions, as endpoints.
 *
 * Thin on purpose. Each one resolves who is asking, opens the transaction,
 * and hands the state to the matching `decide*` function in `decide.ts` —
 * which is where the actual ruling lives, and which is pure so it can be
 * tested without a database.
 *
 * The inversion this file represents is the whole point of the online build.
 * Single-player, the client computed the next state and told the server about
 * it. Here the client sends an *intent* and the server decides, re-running
 * the same legality functions the client used to grey out the button —
 * against the league as it is at commit time, not as the client last saw it.
 */
import type { ContractOffer, Position } from "@/domain";
import { planAutopicks, type Subject } from "@/state/rules.ts";
import type { TrainingCampPlan } from "@/state/trainingCamp.ts";
import type { LeagueState } from "@/domain";

import { TEAMS_BY_CODE } from "@/data/teams";
import { franchiseOf, isCommissioner } from "./auth.js";
import { ActionError, withLeague, type Applied } from "./db.js";
import type { ScoutBatchResult } from "@/state/scouting.ts";
import { assertSeatHeld } from "./seat.js";
import { assertNoDependentOpenBets, recordEventPurchaseExclusion } from "./betting/service.js";
import { hoodedFigureEncounterFor } from "@/state/hoodedFigure.ts";
import { deadlineFor, turnKey } from "./phases.js";
import {
  decideChooseJob,
  decideGamePlan,
  decideSetStrategy,
  decideContractMove,
  decideCoachHire,
  decideCoachingMarketTurn,
  decideCoachingPick,
  decideDelegateCoaching,
  decideDelegateMarket,
  decideResumeMarket,
  decideFreeAgencyTurn,
  decideHoodedFigurePayment,
  decideTrainingCamp,
  decideReveal,
  decideRevealRound,
  decideStep,
  decideDraftTarget,
  decideScout,
  decideDeadlineTurn,
  decideSkipPreference,
  decideRookieOutcome,
  decideDraftPick,
  decidePlaceBid,
  decideProposeTrade,
  decideRelease,
  decideContractTurn,
  decideStaffFix,
  decideRespondToTrade,
  decideWithdrawTrade,
  decideSetDepth,
  decideSignFreeAgent,
  type Actor,
  type ContractMove,
  type Decision,
} from "./decide.js";

export type { Actor } from "./decide.js";

/** Resolve the caller's franchise. Ownership is read from the database. */
export async function actorFor(leagueId: string, userId: string): Promise<Actor> {
  const f = await franchiseOf(leagueId, userId);
  if (!f || f.teamCode.startsWith("unclaimed:")) {
    throw new ActionError("You don't have a team in this league.", 403);
  }
  return { userId, leagueId, teamCode: f.teamCode, gmId: f.gmId };
}

/**
 * Which actions check the league version.
 *
 * Every GM's every move bumps the version, so an exact-version check on an
 * action that only touches the actor's own team or view — signing their own
 * rookies, stepping to the next screen, their depth chart — bounced
 * constantly ("the league moved on") whenever anyone else was active. Those,
 * and the turn-based moves (already guarded by whose turn it is and whether
 * the player or coach is still there), pass no version. Trades, standing
 * signings and bids keep it: they act on a view of other teams' rosters.
 */
/** The shape every action here shares: lock, decide, persist, log. */
async function run(
  actor: Actor,
  expectedVersion: string | undefined,
  decide: (state: LeagueState) => Decision,
  /** inside the same transaction, after the decision: may refuse it (and so roll it back) */
  after?: (state: LeagueState, client: import("pg").PoolClient) => Promise<void>,
): Promise<{ ok: true; version: string }> {
  const { version } = await withLeague(
    actor.leagueId,
    async ({ state, league }, client) => {
      // the seat as it is now, under the lock — not as it was when the
      // request was accepted (audit D5)
      await assertSeatHeld(client, actor, state);
      const before = turnKey(state);
      const decision = decide(state);
      if (after) await after(state, client);
      // a new turn (or a new stage the move finished into) starts its own
      // clock — it used to inherit whatever the last GM's turn left of it
      const moved = turnKey(state) !== before;
      return {
        result: { ok: true } as const,
        state,
        events: decision.events,
        ...(decision.unchanged && !moved ? { unchanged: true } : {}),
        ...(moved ? { phaseEndsAt: deadlineFor(state, league) } : {}),
      } satisfies { result: { ok: true } } & Applied;
    },
    { expectedVersion, actorUserId: actor.userId },
  );
  return { ok: true, version };
}

export const signFreeAgent = (
  actor: Actor,
  playerId: string,
  offer: Omit<ContractOffer, "teamCode">,
  expectedVersion?: string,
) => run(actor, expectedVersion, (s) => decideSignFreeAgent(s, actor, playerId, offer));

export const placeBid = (
  actor: Actor,
  subject: Subject,
  targetId: string,
  offer: Omit<ContractOffer, "teamCode">,
  expectedVersion?: string,
) => run(actor, expectedVersion, (s) => decidePlaceBid(s, actor, subject, targetId, offer));

export async function proposeTrade(
  actor: Actor,
  toTeam: string,
  give: string[],
  get: string[],
  expectedVersion?: string,
): Promise<{ ok: true; version: string; tradeId: string }> {
  const tradeId = `trade_${Date.now()}_${actor.teamCode}`;
  // A repeat of an offer that is still open (a double click, a retry after a
  // dropped response) is answered with the offer already there, not a second
  // copy (audit D6); the decision says which one that is.
  let existing: string | undefined;
  const out = await run(actor, expectedVersion, (s) => {
    const decision = decideProposeTrade(s, actor, tradeId, toTeam, give, get);
    existing = decision.existingTradeId;
    return decision;
  });
  return { ...out, tradeId: existing ?? tradeId };
}

export const withdrawTrade = (actor: Actor, tradeId: string) =>
  run(actor, undefined, (s) => decideWithdrawTrade(s, actor, tradeId));

export const respondToTrade = (
  actor: Actor,
  tradeId: string,
  accept: boolean,
  expectedVersion?: string,
) => run(actor, expectedVersion, (s) => decideRespondToTrade(s, actor, tradeId, accept));

export const makeDraftPick = (actor: Actor, selectedId: string, expectedVersion?: string) =>
  run(actor, undefined, (s) => decideDraftPick(s, actor, selectedId));

export const settleRookie = (
  actor: Actor,
  prospectId: string,
  released: boolean,
  expectedVersion?: string,
) => run(actor, undefined, (s) => decideRookieOutcome(s, actor, prospectId, released));

export const revealThrough = (actor: Actor, through: number, expectedVersion?: string) =>
  run(actor, undefined, (s) => decideReveal(s, actor, through));

export const submitTrainingCamp = (
  actor: Actor,
  plan: TrainingCampPlan,
  expectedVersion?: string,
) => run(actor, undefined, (s) => decideTrainingCamp(s, actor, plan));

export const submitHoodedFigurePayment = (
  actor: Actor,
  payment: number,
  expectedVersion?: string,
) =>
  run(actor, undefined, (s) => decideHoodedFigurePayment(s, actor, payment), async (s, client) => {
    // A purchased event is the exclusion rule's trigger (online/src/betting): the team it is for and the team it is against
    // can no longer be bet on by this GM this season, and a wager that depends on either blocks the purchase outright.
    // Declining (a payment of zero) buys nothing, so it neither blocks nor excludes.
    if (!(payment > 0)) return;
    const outcome = hoodedFigureEncounterFor(s, actor.teamCode)?.outcome as { targetTeam?: string } | null | undefined;
    const target = outcome?.targetTeam;
    const teams = [{ team: actor.teamCode, relation: "for" as const }, ...(target && target !== actor.teamCode ? [{ team: target, relation: "against" as const }] : [])];
    await assertNoDependentOpenBets(client, actor.leagueId, actor.userId, teams.map((t) => t.team), s.season);
    await recordEventPurchaseExclusion(client, { leagueId: actor.leagueId, season: s.season, userId: actor.userId, teams, sourceRef: `hooded-figure:${s.season}` });
  });

export const freeAgencyTurn = (
  actor: Actor,
  move: {
    playerId?: string | undefined;
    salary?: number | undefined;
    years?: number | undefined;
    structure?: "even" | "backloaded" | "frontloaded" | undefined;
    pass?: boolean | undefined;
    turn?: string | undefined;
  },
  expectedVersion?: string,
) => run(actor, undefined, (s) => decideFreeAgencyTurn(s, actor, move));

export const contractTurn = (actor: Actor, move: Parameters<typeof decideContractTurn>[2]) =>
  run(actor, undefined, (s) => decideContractTurn(s, actor, move));

export const setSkipPreference = (
  actor: Actor,
  kind: "freeAgency" | "tradeDeadline",
  on: boolean,
  expectedVersion?: string,
) => run(actor, undefined, (s) => decideSkipPreference(s, actor, kind, on));

export const draftCoach = (actor: Actor, coachId: string, expectedVersion?: string) =>
  run(actor, undefined, (s) => decideCoachingPick(s, actor, coachId));

export const delegateCoaching = (actor: Actor) =>
  run(actor, undefined, (s) => decideDelegateCoaching(s, actor));

export const delegateMarket = (actor: Actor) => run(actor, undefined, (s) => decideDelegateMarket(s, actor));
export const resumeMarket = (actor: Actor) => run(actor, undefined, (s) => decideResumeMarket(s, actor));
export const coachingMarketTurn = (
  actor: Actor,
  move: { coachId?: string | undefined; pass?: boolean | undefined; turn?: string | undefined },
) => run(actor, undefined, (s) => decideCoachingMarketTurn(s, actor, { ...move, staff: false }));

export const hireCoach = (actor: Actor, coachId: string, expectedVersion?: string) =>
  run(actor, undefined, (s) => decideCoachHire(s, actor, coachId));

export const setDepthOrder = (actor: Actor, position: Position, playerIds: string[]) =>
  run(actor, undefined, (s) => decideSetDepth(s, actor, position, playerIds));

export const releasePlayer = (actor: Actor, playerId: string, expectedVersion?: string) =>
  run(actor, undefined, (s) => decideRelease(s, actor, playerId));

/**
 * The batch forms: "Sign all remaining", a staff trim, a whole depth chart.
 * They used to go out as one request per item — each its own commit, each
 * sending every GM in the league to re-download it — so signing seven
 * rookies was seven league reloads for everybody and a screen that counted
 * up one at a time. One transaction, one commit, all or nothing.
 */
const BATCH_MAX = 80;
function batchOf<T>(items: T[]): T[] {
  if (!Array.isArray(items) || items.length === 0) throw new ActionError("Nothing to do.");
  if (items.length > BATCH_MAX) throw new ActionError(`At most ${BATCH_MAX} at a time.`);
  return items;
}

export const settleRookies = (actor: Actor, prospectIds: string[], released: boolean) =>
  run(actor, undefined, (s) => {
    const ids = batchOf(prospectIds);
    for (const id of ids) decideRookieOutcome(s, actor, id, released);
    const team = TEAMS_BY_CODE[actor.teamCode]?.label ?? actor.teamCode;
    return {
      events: [
        {
          teamCode: actor.teamCode,
          kind: released ? "rookie.released" : "rookie.signed",
          summary: `${team} ${released ? "released" : "signed"} ${ids.length} rookie${ids.length === 1 ? "" : "s"}.`,
        },
      ],
    };
  });

export const staffFix = (actor: Actor) => run(actor, undefined, (s) => decideStaffFix(s, actor));

export const releasePlayers = (actor: Actor, playerIds: string[]) =>
  run(actor, undefined, (s) => ({
    // every cut is judged on the roster the ones before it left, so a batch stops being allowed once the team is legal;
    // one refusal refuses the whole batch (nothing is saved)
    events: batchOf(playerIds).flatMap((id) => decideRelease(s, actor, id).events),
  }));

export const setDepthOrders = (actor: Actor, orders: { position: Position; playerIds: string[] }[]) =>
  run(actor, undefined, (s) => {
    for (const o of batchOf(orders)) decideSetDepth(s, actor, o.position, Array.isArray(o.playerIds) ? o.playerIds : []);
    return { events: [] };
  });

export const setStrategy = (actor: Actor, strategy: string) =>
  run(actor, undefined, (s) => decideSetStrategy(s, actor, strategy));

export const saveGamePlan = (actor: Actor, plan: unknown) =>
  run(actor, undefined, (s) => decideGamePlan(s, actor, plan));

export const chooseJob = (actor: Actor, teamCode: string, expectedVersion?: string) =>
  run(actor, expectedVersion, (s) => decideChooseJob(s, actor, teamCode));

export const contractMove = (
  actor: Actor,
  playerId: string,
  move: ContractMove,
  expectedVersion?: string,
) => run(actor, undefined, (s) => decideContractMove(s, actor, playerId, move));

/** The pick the AI would make — what the deadline sweeper uses, nothing else. */
export function autopickFor(state: LeagueState, teamCode: string): string | null {
  const draft = state.draft;
  if (!draft || draft.pickOrder[draft.currentPickIndex] !== teamCode) return null;
  return planAutopicks(state)[0] ?? null;
}

export { isCommissioner };

/** One trade-deadline turn: propose, skip, accept, deny or counter. */
export const deadlineTurn = (
  actor: Actor,
  move: Parameters<typeof decideDeadlineTurn>[2],
  expectedVersion?: string,
) => run(actor, undefined, (s) => decideDeadlineTurn(s, actor, move));

/** Reveal the next playoff round to this GM alone. */
export const revealRound = (actor: Actor, expectedVersion?: string) =>
  run(actor, undefined, (s) => decideRevealRound(s, actor));

/** Move this GM to the next screen inside the current stage. */
// no version: a star is private and can't conflict with anyone's move
export const toggleDraftTarget = (actor: Actor, prospectId: string) =>
  run(actor, undefined, (s) => decideDraftTarget(s, actor, prospectId));

/** Buy scouting reports; answers with what was purchased, already owned and refused (`decideScout`). */
export async function scoutProspects(
  actor: Actor,
  request: { prospectIds?: unknown; needs?: unknown },
): Promise<{ ok: true; version: string } & ScoutBatchResult> {
  let outcome: ScoutBatchResult | undefined;
  const out = await run(actor, undefined, (s) => {
    const decision = decideScout(s, actor, request);
    outcome = decision.outcome;
    return decision;
  });
  return { ...out, ...outcome! };
}

export const stepForward = (actor: Actor, step: string, expectedVersion?: string) =>
  run(actor, undefined, (s) => decideStep(s, actor, step));
