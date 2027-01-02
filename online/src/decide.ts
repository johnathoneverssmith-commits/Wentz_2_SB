/**
 * What each action *decides*, with no database in sight.
 *
 * Every one of these takes the league as it currently is, plus who is asking
 * and what they want, and returns the league as it should become — or throws
 * with a sentence explaining why not. None of them read or write anything.
 *
 * The split is worth the extra file. The interesting part of a multiplayer
 * action is the ruling ("you can't, you're $4M short"), and the boring part
 * is the transaction around it. Keeping the ruling pure means it can be
 * tested exhaustively without a Postgres, which matters because the rulings
 * are where the bugs that lose a league actually live — a trade that
 * shouldn't have gone through is unrecoverable in a way a dropped connection
 * isn't.
 *
 * `actions.ts` wraps each of these in `withLeague`, which supplies the row
 * lock, the version check and the event log.
 */
import {
  checkOutOfWindowMove,
  contractEventKindOf,
  contractOnTheClock,
  contractTurnToken,
  leaveContractEvent,
  runContractCpuTurns,
  takeContractTurn,
  type ContractTurnMove,
} from "@/state/contractEvents.ts";
import { budgetFor, scoutBatch, suggestTargets, type ScoutBatchResult } from "@/state/scouting.ts";
import { onlineScoutingAllowed, scoutContext, ScoutingUnavailable } from "./scouting.js";
import { chooseGmStrategy } from "@/state/aiGms.ts";
import { setSkip } from "@/state/skips.ts";
import { bracketRounds, COACH_ROLE_LABEL, ROUND_ORDER, roundLabelFor } from "@/domain";
import type { ContractOffer, LeagueState, Position, TradeAsset } from "@/domain";
import { TEAMS_BY_CODE } from "@/data/teams";
import {
  applyPick,
  checkBid,
  checkStandingSign,
  checkCoachHire,
  checkRookieOutcome,
  completeDraft,
  toggleDraftTargetFor,
  draftThresholdMet,
  applyRookieOutcome,
  applyCoachHire,
  offerToContract,
  runAiPicks,
  type Subject,
} from "@/state/rules.ts";
import { marketScale, minSalaryM } from "@/state/capEconomy.ts";
import { termsProblem } from "@/state/contractTerms.ts";
import { isStructure } from "@/state/contractStructure.ts";
import { MAX_CONTRACT_M } from "@/sim/MockSimulationService";
import { exerciseFifthYearOption, extendContract, franchiseTag, restructureContract } from "@/state/contracts.ts";
import { cleanPlan, type GamePlan } from "@/state/gamePlan.ts";
import { reopenedSeats, takeNewJob } from "@/state/hotSeat.ts";
import { practiceSquadTeam, promoteFromPracticeSquad } from "@/state/practiceSquad.ts";
import {
  applyOffer,
  applyPass,
  checkOffer,
  onTheClock,
  runCpuTurns,
  freeAgencyTurnToken,
} from "@/state/freeAgencyEvent.ts";
import {
  beginCoachingHiring,
  applyCoachingMarketHire,
  applyCoachingMarketPass,
  checkCoachingMarketHire,
  coachingMarketOnTheClock,
  checkMarketDelegation,
  delegateMarketTurns,
  resumeMarketTurns,
  isMarketDelegated,
  coachingTurnToken,
  runCoachingCpuTurns,
  takeStaffTurn,
} from "@/state/coachingMarket.ts";
import {
  applyCoachingPick,
  checkCoachingPick,
  checkDelegation,
  coachingDraftComplete,
  delegateRemainingPicks,
  runAiCoachingPicks,
} from "@/state/coachingDraft.ts";
import {
  FREE_AGENCY_WINDOW_MESSAGE,
  TRADE_WINDOW_MESSAGE,
} from "@/state/transactionWindows.ts";
import {
  checkCampSubmission,
  runTrainingCamp,
  type TrainingCampPlan,
} from "@/state/trainingCamp.ts";
import {
  checkHoodedFigurePayment,
  hoodedFigureEncounterFor,
  resolveHoodedFigureEncounter,
} from "@/state/hoodedFigure.ts";
import {
  markRevealed,
  markRoundRevealed,
  markStep,
  revealedRounds,
  revealedWeek,
} from "@/state/reveal.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { currentBlock } from "@/state/revealBlocks.ts";
import { resolveTransition } from "@/state/stageMachine.ts";
import {
  proposeAtDeadline,
  respondAtDeadline,
  runCpuTurns as runDeadlineTurns,
  skipTurn,
  deadlineTurnToken,
} from "@/state/tradeDeadline.ts";

import { clearReadinessOnline, onStageEntered } from "./phases.js";
import { applyRosterRepair, authorizeRosterRepair, type RepairCheckpoint } from "./rosterRepair.js";
import { applyRelease, checkRelease, demotePlayer, positionalMinimums, reconciliationIssues, recordDeparture, rosterOf } from "@/state/reconciliation.ts";
import { onInjuredReserve } from "@/state/injuries.ts";
import { RECONCILE_STAGES, reconciliationOnTheClock } from "@/state/reconciliationTurns.ts";
import { recomputeTeamRatings, releaseToMarket } from "@/state/seed.ts";

import { ActionError } from "./db.js";
import { posLabel } from "@/util/format";

/** Who is asking. Resolved from the database, never from the request body. */
export interface Actor {
  userId: string;
  leagueId: string;
  teamCode: string;
  gmId: string;
}

export interface Decision {
  events: { teamCode?: string | undefined; kind: string; summary: string; detail?: unknown }[];
  /** Nothing changed: roll back rather than bump the version and send every GM to re-download. */
  unchanged?: boolean | undefined;
  /** A proposal that repeated one still open: the id of the offer already there. */
  existingTradeId?: string | undefined;
}

const city = (code: string): string => TEAMS_BY_CODE[code]?.label ?? code;

/**
 * Sign a standing free agent.
 *
 * The check runs against the state handed in, which the caller has just read
 * under a lock — so "he's still available" and "you still have the money"
 * are answered as of now, not as of whenever the client last refreshed.
 */
export function decideSignFreeAgent(
  state: LeagueState,
  _actor: Actor,
  _playerId: string,
  _offer: Omit<ContractOffer, "teamCode">,
): Decision {
  // There is no voluntary, instant signing any more. A human GM signs free
  // agents only through the simultaneous rounds (`decideFreeAgencyTurn`),
  // which keeps the round order, turn ownership and offer resolution. This
  // endpoint stays so an old client gets a clear refusal instead of a 404.
  // The one narrow exception — a CPU team's roster repair — is
  // `decideCpuRepairSigning`, which has no route.
  void state;
  throw new ActionError(FREE_AGENCY_WINDOW_MESSAGE, 409);
}

/** Place or replace a bid in the live window. */
export function decidePlaceBid(
  state: LeagueState,
  actor: Actor,
  subject: Subject,
  targetId: string,
  offer: Omit<ContractOffer, "teamCode">,
): Decision {
  // The old open-bid window is gone (nothing opens it); offers are made on the
  // GM's own turn in the rounds. Refuse by name rather than by accident.
  if (subject === "players") throw new ActionError(FREE_AGENCY_WINDOW_MESSAGE, 409);
  // the offer is whatever the client sent: every figure is checked before it is stored or added up
  const o = (offer ?? {}) as Record<string, unknown>;
  const problem = termsProblem(
    { salary: o.baseSalary, years: o.years, guaranteed: o.guaranteed, bonus: o.signingBonus },
    Math.round(MAX_CONTRACT_M * marketScale(state) * 10) / 10,
  );
  if (problem) throw new ActionError(problem);
  if (o.structure !== undefined && !isStructure(o.structure)) throw new ActionError("Unknown contract structure.");
  const full: ContractOffer = { ...offer, teamCode: actor.teamCode };
  const check = checkBid(state, subject, targetId, full);
  if (!check.ok) throw new ActionError(check.reason ?? "That bid isn't allowed.");

  const fa = state.coachingHire;
  if (!fa) throw new ActionError("The coaching hiring window has closed.");
  const list = (fa.bids[targetId] ??= []);
  const mine = list.findIndex((o) => o.teamCode === actor.teamCode);
  if (mine >= 0) list[mine] = full;
  else list.push(full);

  return {
    events: [
      {
        teamCode: actor.teamCode,
        // sealed until the day resolves — the feed says a bid happened, not
        // what it was, or the auction becomes a staring contest
        kind: "fa.bid",
        summary: `${city(actor.teamCode)} made an offer.`,
        detail: { subject, targetId },
      },
    ],
  };
}

function assetsFrom(state: LeagueState, ids: string[]): TradeAsset[] {
  // a package is a list of distinct ids; the client is not trusted to send one
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) throw new ActionError("That offer is malformed.");
  if (new Set(ids).size !== ids.length) throw new ActionError("An offer can't list the same asset twice.");
  return ids.map((x) => {
    if (!x.startsWith("pick:")) return { kind: "player" as const, playerId: x };
    const pick = state.draftPicks[x.slice(5)];
    if (!pick) throw new ActionError(`No such draft pick: ${x.slice(5)}`, 404);
    return { kind: "pick" as const, pick };
  });
}

/**
 * Ad-hoc trade proposals are closed.
 *
 * The only designated trading window is the Trade Deadline event, whose
 * turns, counters, league-vote guard and one-trade-per-team-per-round
 * bookkeeping live in `decideDeadlineTurn`. This route used to let a GM build
 * an instant offer at any time outside the games; that was exactly the
 * unrestricted, unsynchronised trading the multiplayer structure exists to
 * prevent, and it also bypassed the deadline's turn order. It stays so an old
 * client gets a clear refusal rather than a 404.
 */
export function decideProposeTrade(
  _state: LeagueState,
  _actor: Actor,
  _tradeId: string,
  _toTeam: string,
  _give: string[],
  _get: string[],
): Decision {
  throw new ActionError(TRADE_WINDOW_MESSAGE, 409);
}

/** Answer a trade offered to you. Acceptance re-checks both sides. */
export function decideRespondToTrade(
  state: LeagueState,
  actor: Actor,
  tradeId: string,
  accept: boolean,
): Decision {
  const t = state.trades.find((x) => x.id === tradeId);
  if (!t) throw new ActionError("No such offer.", 404);
  if (t.toTeam !== actor.teamCode) throw new ActionError("That offer isn't yours.", 403);
  if (t.status !== "offered") throw new ActionError("That offer has already been answered.");

  if (!accept) {
    t.status = "rejected";
    return {
      events: [
        {
          teamCode: actor.teamCode,
          kind: "trade.declined",
          summary: `${city(actor.teamCode)} turned down a trade with ${city(t.fromTeam)}.`,
          detail: { tradeId },
        },
      ],
    };
  }
  // Declining a stale offer is always allowed. Accepting is a trade, and
  // trades happen only in the Trade Deadline window, on its own turns.
  throw new ActionError(TRADE_WINDOW_MESSAGE, 409);
}

/** Settling a drafted rookie, online: sign him or let him go. */
export function decideRookieOutcome(
  state: LeagueState,
  actor: Actor,
  prospectId: string,
  released: boolean,
): Decision {
  const check = checkRookieOutcome(state, prospectId, actor.teamCode);
  if (!check.ok) throw new ActionError(check.reason ?? "You can't settle that pick.");
  const name = state.draftClass.find((d) => d.id === prospectId)?.name ?? "the pick";
  applyRookieOutcome(state, prospectId, actor.teamCode, released);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: released ? "rookie.released" : "rookie.signed",
        summary: `${city(actor.teamCode)} ${released ? "released" : "signed"} ${name}.`,
        detail: { prospectId },
      },
    ],
  };
}

/**
 * A coaching-draft pick, online.
 *
 * Mirrors the player draft: the human's pick, then the league takes its own
 * until the clock reaches another person. Without that second half the board
 * stops dead on the first AI team, which with thirty-two teams and three GMs
 * is almost immediately.
 */
export function decideCoachingPick(
  state: LeagueState,
  actor: Actor,
  coachId: string,
): Decision {
  const check = checkCoachingPick(state, actor.teamCode, coachId);
  if (!check.ok) throw new ActionError(check.reason ?? "You can't take him.");
  const coach = state.coaches[coachId]!;
  applyCoachingPick(state, actor.teamCode, coachId);

  const humans = new Set(
    state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode),
  );
  const aiPicks = runAiCoachingPicks(state, humans);

  // When the last job is filled the stage is over — there is nothing left to
  // decide, so nobody is asked to confirm it, the same as the player draft.
  const finished = coachingDraftComplete(state);
  if (finished) {
    const t = resolveTransition(state, {});
    state.stage = t.stage;
    state.week = t.week;
    onStageEntered(state, "coachingDraft");
    clearReadinessOnline(state);
  }

  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "coach.drafted",
        summary: `${city(actor.teamCode)} hired ${coach.name} as ${COACH_ROLE_LABEL[coach.role] ?? coach.role}.`,
        detail: { coachId },
      },
      ...(aiPicks > 0 && !finished
        ? [{ kind: "coach.ai", summary: `${aiPicks} staff pick${aiPicks === 1 ? " was" : "s were"} made around the league.` }]
        : []),
      ...(finished
        ? [{ kind: "coach.draft.done", summary: "Every staff is complete." }]
        : []),
    ],
  };
}

/**
 * "Delegate Remaining Picks to Staff".
 *
 * Marks only the actor's team; the staff then picks for it with the CPU logic
 * as each of its turns comes up, in the normal order. If the team is on the
 * clock the delegation is carried out right now, up to the next human who
 * has not delegated — other GMs' turns are never taken for them.
 */
export function decideDelegateCoaching(state: LeagueState, actor: Actor): Decision {
  if (state.coachingDraft?.delegated?.includes(actor.teamCode)) {
    return { events: [], unchanged: true }; // a repeated click
  }
  const check = checkDelegation(state, actor.teamCode);
  if (!check.ok) throw new ActionError(check.reason ?? "You can't delegate right now.");
  delegateRemainingPicks(state, actor.teamCode);
  const humans = new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
  const made = runAiCoachingPicks(state, humans);
  const finished = coachingDraftComplete(state);
  if (finished) {
    const t = resolveTransition(state, {});
    state.stage = t.stage;
    state.week = t.week;
    onStageEntered(state, "coachingDraft");
    clearReadinessOnline(state);
  }
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "coach.delegated",
        summary: `${city(actor.teamCode)} handed the rest of its staff picks to the staff.`,
      },
      ...(made > 0 && !finished
        ? [{ kind: "coach.ai", summary: `${made} staff pick${made === 1 ? " was" : "s were"} made around the league.` }]
        : []),
      ...(finished ? [{ kind: "coach.draft.done", summary: "Every staff is complete." }] : []),
    ],
  };
}

/**
 * One free-agency turn: an offer, or a pass.
 *
 * The turn ends either way, and the CPU teams behind you take theirs before
 * this returns — so the league comes back to the next human rather than
 * stopping on the first computer. When the last team in a round acts the
 * round resolves inside the same transaction, which is what makes "nothing
 * signs mid-round" true rather than merely intended.
 */
export function decideFreeAgencyTurn(
  state: LeagueState,
  actor: Actor,
  move: {
    playerId?: string | undefined;
    salary?: number | undefined;
    years?: number | undefined;
    /** how the money is spread over the years; absent = flat (state/contractStructure.ts) */
    structure?: "even" | "backloaded" | "frontloaded" | undefined;
    pass?: boolean | undefined;
    /** the turn this move was made for (`freeAgencyTurnToken`); absent from older clients, which are not guarded */
    turn?: string | undefined;
  },
): Decision {
  const e = state.freeAgencyEvent;
  if (!e || e.complete) throw new ActionError("Free agency isn't running.");
  if (onTheClock(state) !== actor.teamCode) throw new ActionError("It isn't your turn.", 409);
  if (move.turn !== undefined && move.turn !== freeAgencyTurnToken(state)) {
    throw new ActionError("That was for an earlier turn — free agency has moved on.", 409);
  }

  const roundBefore = e.round;
  let summary: string;

  if (move.pass || !move.playerId) {
    applyPass(state, actor.teamCode);
    summary = `${city(actor.teamCode)} passed.`;
  } else {
    // checked as sent: a string, `true` or an array is not a number just because `Number()` can read it
    const salary = move.salary as number;
    const years = move.years as number;
    const check = checkOffer(state, actor.teamCode, move.playerId, salary, years);
    if (!check.ok) throw new ActionError(check.reason ?? "That offer isn't valid.");
    const name = state.players[move.playerId]?.name ?? "a free agent";
    applyOffer(state, actor.teamCode, move.playerId, salary, years, move.structure);
    summary = `${city(actor.teamCode)} offered ${name} $${salary.toFixed(1)}M a year for ${years} year${years === 1 ? "" : "s"}.`;
  }

  const humans = new Set(
    state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode),
  );
  runCpuTurns(state, humans);

  const resolved = state.freeAgencyEvent!.round !== roundBefore || state.freeAgencyEvent!.complete;
  const signedThisRound = state.freeAgencyEvent!.signed.filter((x) => x.round === roundBefore);

  // The event ending is a stage change, not a prompt — there is nothing left
  // to decide once the fifth round resolves. This event runs twice a season
  // (the opening market and Change 9's midseason window), on two different
  // stages, so the guard has to recognise both — checking only "freeAgency"
  // left a league that played midseason free agency to its natural
  // conclusion stuck there forever, with no other way off the stage.
  const from = state.stage;
  if (state.freeAgencyEvent!.complete && (from === "freeAgency" || from === "midseasonFreeAgency")) {
    const t = resolveTransition(state, {});
    state.stage = t.stage;
    state.week = t.week;
    onStageEntered(state, from);
    clearReadinessOnline(state);
  }

  return {
    events: [
      { teamCode: actor.teamCode, kind: "fa.turn", summary },
      ...(resolved && signedThisRound.length > 0
        ? [
            {
              kind: "fa.round",
              summary: `Round ${roundBefore} closed — ${signedThisRound.length} player${signedThisRound.length === 1 ? "" : "s"} signed.`,
            },
          ]
        : []),
    ],
  };
}

/** Running one team's training camp. */
export function decideContractTurn(
  state: LeagueState,
  actor: Actor,
  move: (ContractTurnMove | { kind: "finish" | "delegate"; letWalk?: boolean }) & { turn?: string | undefined },
): Decision {
  const e = state.contractEvent;
  if (!e || e.complete || contractEventKindOf(state.stage) !== e.kind) throw new ActionError("This window isn't open.");
  if (!move || typeof move.kind !== "string") throw new ActionError("That isn't a move.");
  if (move.turn !== undefined && move.turn !== contractTurnToken(state)) {
    throw new ActionError("That was for an earlier turn — the window has moved on.", 409);
  }
  const what = e.kind === "adjust" ? "contract window" : "re-signing window";
  let summary: string;
  if (move.kind === "finish" || move.kind === "delegate") {
    const out = leaveContractEvent(state, actor.teamCode, move.kind, "letWalk" in move && move.letWalk === true);
    if (!out.ok) throw new ActionError(out.reason ?? "You can't do that now.");
    summary =
      move.kind === "finish"
        ? `${city(actor.teamCode)} is done with the ${what}.`
        : `${city(actor.teamCode)} handed the ${what} to the staff.`;
  } else {
    const turnMove = move as ContractTurnMove;
    if (contractOnTheClock(state) !== actor.teamCode) throw new ActionError("It isn't your turn.", 409);
    if (!["pass", "restructure", "extend", "release", "resign"].includes(turnMove.kind)) throw new ActionError("That isn't a move.");
    if (turnMove.kind !== "pass" && typeof turnMove.playerId !== "string") throw new ActionError("No such player.", 404);
    const name = turnMove.kind === "pass" ? "" : (state.players[turnMove.playerId]?.name ?? "a player");
    const out = takeContractTurn(state, actor.teamCode, turnMove);
    if (!out.ok) throw new ActionError(out.reason ?? "That move isn't allowed.");
    const did = { pass: "passed", restructure: `restructured ${name}'s deal`, extend: `extended ${name}`, release: `released ${name}`, resign: `re-signed ${name}` };
    summary = `${city(actor.teamCode)} ${did[turnMove.kind]}.`;
  }

  const humans = new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
  runContractCpuTurns(state, humans);
  recomputeTeamRatings(state);
  if (state.contractEvent?.complete) runPendingCpuTurns(state);
  return { events: [{ teamCode: actor.teamCode, kind: "contract.turn", summary }] };
}

/** Running one team's training camp. */
export function decideTrainingCamp(
  state: LeagueState,
  actor: Actor,
  plan: TrainingCampPlan,
): Decision {
  if (state.stage !== "trainingCamp") throw new ActionError("It isn't training camp.");
  if (state.trainingCamp?.plans[actor.teamCode]?.submitted) {
    throw new ActionError("You've already run camp.");
  }
  const check = checkCampSubmission(plan);
  if (!check.ok) throw new ActionError(check.reason ?? "Camp can't run yet.");

  runTrainingCamp(state, actor.teamCode, plan);

  // Camp is a single-player section: this GM moves on alone, and the others
  // run theirs whenever they get to it. The checkpoint is later, after the
  // depth chart.
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "camp.run",
        summary: `${city(actor.teamCode)} finished training camp.`,
      },
    ],
  };
}

/**
 * Committing (or declining) the hooded-figure offer.
 *
 * Resolved immediately and permanently, same as every other bargain rule —
 * `resolveHoodedFigureEncounter` is the one place this ever happens, and it
 * refuses outright if this GM's encounter is already resolved.
 */
export function decideHoodedFigurePayment(state: LeagueState, actor: Actor, payment: number): Decision {
  if (state.stage !== "hoodedFigureEncounter") throw new ActionError("The figure is gone — the league has moved past training camp.");
  const existing = hoodedFigureEncounterFor(state, actor.teamCode);
  if (existing?.resolved) throw new ActionError("You've already answered the figure this year.");
  const check = checkHoodedFigurePayment(state, actor.teamCode, payment);
  if (!check.ok) throw new ActionError(check.reason ?? "That offer isn't valid.");

  resolveHoodedFigureEncounter(state, actor.teamCode, payment);
  recomputeTeamRatings(state);

  // §25.5/§29: the event feed is readable by every GM in the league, so this
  // has to be indistinguishable from an ordinary training-camp event —
  // "kind" included. Whatever actually happened is only ever visible to this
  // GM (the encounter record itself) and, once resolved, to everyone equally
  // through the League Developments screen — never through the feed.
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "camp.run",
        summary: `${city(actor.teamCode)} finished training camp.`,
      },
    ],
  };
}

/**
 * Reveal saved results to one GM.
 *
 * Never simulates. The block was played at the checkpoint, so this only moves
 * this GM's marker — which is why one person racing ahead cannot change
 * anybody else's screen or the league's results.
 */
/**
 * Reveal the next playoff round to one GM.
 *
 * One round at a time and no reveal-all, which is the one place the playoffs
 * differ from the regular season on purpose: there are four of them, each
 * decides who is left, and watching them in a batch is watching the season
 * end in a paragraph.
 */
/**
 * Step one GM forward inside a stage that holds several screens.
 *
 * Change 12: the retirement review and the draft preview are one league
 * stage and two screens, and crossing between them is this GM's business
 * alone. Irreversible like every other advance — the marker only moves
 * forward, so a back button lands on the screen they committed to rather
 * than on the one they left.
 */
/** Star or unstar a prospect — private to this GM, stripped from everyone else's view. */
export function decideDraftTarget(state: LeagueState, actor: Actor, prospectId: string): Decision {
  if (!state.draftClass?.some((p) => p.id === prospectId)) {
    throw new ActionError("That prospect isn't in this draft class.");
  }
  toggleDraftTargetFor(state, actor.gmId, prospectId);
  // private: no event, nothing for the other GMs' tickers to read
  return { events: [] };
}

/**
 * Buy scouting reports for the actor's own team. The team comes from the seat, never from the request.
 * Partial batches are fine: ids are deduplicated and taken in request order, and each comes back purchased,
 * already owned, or refused with a reason. Nothing bought = `unchanged`, so a repeat of a finished request
 * (a double click, a retry after a dropped response) spends nothing and does not bump the version.
 * Fails closed: without the host switch, the league's opt-in, or the league's secret, nothing is bought.
 */
export function decideScout(
  state: LeagueState,
  actor: Actor,
  request: { prospectIds?: unknown; needs?: unknown },
): Decision & { outcome: ScoutBatchResult } {
  if (!state.config.scouting) throw new ActionError("Scouting isn't on in this league.");
  if (!onlineScoutingAllowed()) throw new ActionError("Scouting is switched off on this server.");
  const ctx = scoutContext();
  if (ctx?.kind === "unavailable") throw new ScoutingUnavailable(ctx.reason);
  if (ctx?.kind !== "on") throw new ScoutingUnavailable("Online scouting is unavailable: its secret is not loaded. Nothing was changed.");
  const d = state.draft;
  if (state.stage !== "offseasonDraft" || !d || d.mode !== "rookie" || d.currentPickIndex >= d.pickOrder.length) {
    throw new ActionError("Scouting is open while the rookie draft is.");
  }
  const budget = budgetFor(state, actor.teamCode);
  let ids: string[];
  if (request.needs === true) ids = suggestTargets(state, actor.teamCode, budget);
  else if (Array.isArray(request.prospectIds) && request.prospectIds.every((x) => typeof x === "string")) ids = request.prospectIds as string[];
  else throw new ActionError("Say which prospects to scout (prospectIds) or ask for your needs.");
  if (ids.length === 0 && request.needs !== true) throw new ActionError("Nothing to scout.");
  if (ids.length > 400) throw new ActionError("At most 400 at a time.");
  const outcome = scoutBatch(state, actor.teamCode, ids, budget);
  // private: no event, nothing for the other GMs' tickers to read
  return { events: [], outcome, ...(outcome.purchased.length === 0 ? { unchanged: true } : {}) };
}

export function decideStep(state: LeagueState, actor: Actor, step: string): Decision {
  markStep(state, actor.gmId, step);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "step",
        summary: `${city(actor.teamCode)} moved on.`,
      },
    ],
  };
}

export function decideRevealRound(state: LeagueState, actor: Actor): Decision {
  if (state.stage !== "playoffs") throw new ActionError("There's no round to reveal.");
  const seen = revealedRounds(state, actor.gmId);
  // the bracket's own rounds: a humans-only league's is just the final, or a
  // semifinal and a final — not the NFL's four
  const next = (state.bracket ? bracketRounds(state.bracket) : ROUND_ORDER).find((r) => !seen.includes(r));
  if (!next) throw new ActionError("You've watched the whole postseason.");
  // a round a GM has not been given yet cannot be revealed — it exists in
  // saved state, which is exactly why this has to be checked rather than
  // assumed from the button being on screen
  // (a bye is decided before anything is played, so it doesn't count)
  const exists = state.bracket?.matchups.some((m) => m.round === next && m.winner != null && m.highSeed && m.lowSeed);
  if (!exists) throw new ActionError("That round hasn't been played yet.");

  markRoundRevealed(state, actor.gmId, next);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "reveal",
        summary: `${city(actor.teamCode)} watched the ${roundLabelFor(state.bracket, next)}.`,
      },
    ],
  };
}

export function decideReveal(
  state: LeagueState,
  actor: Actor,
  through: number,
): Decision {
  const phase = state.stage === "preseason" ? "PRE" : "REG";
  if (state.stage !== "preseason" && state.stage !== "regularSeason") {
    throw new ActionError("There's nothing to reveal right now.");
  }
  // A reveal moves this GM's own marker through weeks that are already played.
  // It may not go past the end of the block being played: a marker set beyond
  // it would show the next block's results as already watched.
  const block = currentBlock(state);
  if (!Number.isInteger(through) || through < 1 || !block || through > block.lastWeek) {
    throw new ActionError("That week isn't part of this stretch of the season.");
  }
  const already = revealedWeek(state, actor.gmId, phase);
  if (through <= already) throw new ActionError("You've already seen that week.");

  markRevealed(state, actor.gmId, phase, through);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "reveal",
        summary: `${city(actor.teamCode)} watched through ${phase === "PRE" ? "Preseason " : ""}Week ${through}.`,
      },
    ],
  };
}

/**
 * One turn in the offseason coaching market: a hire, or a pass.
 *
 * Everything is checked here, under the league lock `withLeague` holds for the
 * whole request (a `SELECT ... FOR UPDATE` on the league's state row, after an
 * in-process queue): the stage, that the actor's team is on the clock, that the
 * request was meant for *this* turn (`turn`, so a repeated or delayed click from
 * an earlier turn of the same team cannot spend its next one), and — in
 * `checkCoachingMarketHire` — that the coach is available and the job eligible.
 * The turn ends either way and the CPU teams behind it play on to the next
 * person, like free agency. `staff: true` is the server taking a timed-out GM's
 * turn, never reachable from a request.
 */
export function decideCoachingMarketTurn(
  state: LeagueState,
  actor: Actor,
  move: { coachId?: string | undefined; pass?: boolean | undefined; turn?: string | undefined; staff?: boolean | undefined },
): Decision {
  const m = state.coachingMarket;
  const h = m?.hiring;
  if (state.stage !== "coachingHiring" || !m || m.status !== "open" || !h || h.complete) {
    throw new ActionError("The coaching market isn't running.", 409);
  }
  if (coachingMarketOnTheClock(state) !== actor.teamCode) throw new ActionError("It isn't your turn.", 409);
  // A person's request must name the turn it meant (market season + round + turn);
  // only the server's own staff turn is exempt.
  if (!move.staff && move.turn !== coachingTurnToken(state)) {
    throw new ActionError("That was for an earlier turn — the market has moved on.", 409);
  }
  const roundBefore = h.round;
  let summary: string;
  if (move.staff) {
    takeStaffTurn(state, actor.teamCode);
    const last = h.moves[h.moves.length - 1]!;
    summary = last.kind === "hire" ? `${city(actor.teamCode)}'s staff hired ${state.coaches[last.coachId!]?.name}.` : `${city(actor.teamCode)}'s staff passed.`;
  } else if (move.pass) {
    applyCoachingMarketPass(state, actor.teamCode);
    summary = `${city(actor.teamCode)} passed.`;
  } else {
    // a hire names its coach; a request that names neither a coach nor a pass is malformed and must
    // not quietly spend the turn as a pass
    if (!move.coachId) throw new ActionError("Say which coach to hire, or pass.", 400);
    const check = checkCoachingMarketHire(state, actor.teamCode, move.coachId);
    if (!check.ok) throw new ActionError(check.reason ?? "You can't hire him.", 409);
    const coach = state.coaches[move.coachId]!;
    applyCoachingMarketHire(state, actor.teamCode, move.coachId);
    const replaced = h.moves[h.moves.length - 1]?.replaced;
    summary = `${city(actor.teamCode)} hired ${coach.name} as ${COACH_ROLE_LABEL[coach.role] ?? coach.role}${replaced ? `, replacing ${replaced}` : ""}.`;
  }
  playMarketForward(state);
  return {
    events: [
      { teamCode: actor.teamCode, kind: "coach.market.turn", summary },
      ...(h.round !== roundBefore ? [{ kind: "coach.market.round", summary: `Coaching market round ${roundBefore} is over.` }] : []),
    ],
  };
}

/**
 * Play every turn that needs no one's click — CPU teams and GMs whose staff
 * holds their market — and leave the stage if the board ended. Same transaction
 * as whatever action called it, so a delegated turn is taken exactly once.
 */
function playMarketForward(state: LeagueState): void {
  const humans = new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
  runCoachingCpuTurns(state, humans);
  if (state.coachingMarket!.hiring!.complete) {
    const t = resolveTransition(state, {});
    state.stage = t.stage;
    state.week = t.week;
    onStageEntered(state, "coachingHiring");
    clearReadinessOnline(state);
  }
}

/**
 * "Let staff handle the market": this GM's staff takes every remaining turn of
 * the market the way a timed-out turn is taken (fills the most important open
 * job with the suggested coach that is legal for this team, else passes) — the
 * same `takeStaffTurn` — so the GM's roster needs, bars and the turn board's
 * rules apply unchanged. Only this team's turns; reversible with
 * `decideResumeMarket` while the market is open. If it is the GM's turn now,
 * the staff plays it now, in this same locked transaction.
 */
export function decideDelegateMarket(state: LeagueState, actor: Actor): Decision {
  if (isMarketDelegated(state, actor.teamCode)) return { events: [], unchanged: true }; // a repeated click
  const check = checkMarketDelegation(state, actor.teamCode);
  if (!check.ok) throw new ActionError(check.reason ?? "You can't delegate right now.", 409);
  delegateMarketTurns(state, actor.teamCode);
  const before = state.coachingMarket!.hiring!.moves.length;
  playMarketForward(state);
  const mine = state.coachingMarket!.hiring!.moves.slice(before).filter((m) => m.team === actor.teamCode).length;
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "coach.market.delegated",
        summary: `${city(actor.teamCode)} handed its coaching-market turns to the staff${mine > 0 ? ` (${mine} taken already)` : ""}.`,
      },
    ],
  };
}

/** Take the market turns back from the staff. The next turn is the GM's own. */
export function decideResumeMarket(state: LeagueState, actor: Actor): Decision {
  const check = checkMarketDelegation(state, actor.teamCode);
  if (!check.ok) throw new ActionError(check.reason ?? "You can't take the market back right now.", 409);
  if (!resumeMarketTurns(state, actor.teamCode)) return { events: [], unchanged: true };
  return {
    events: [
      { teamCode: actor.teamCode, kind: "coach.market.resumed", summary: `${city(actor.teamCode)} took its coaching-market turns back from the staff.` },
    ],
  };
}

/** Hiring a coach, online: same ruling, applied by the server. */
export function decideCoachHire(state: LeagueState, actor: Actor, coachId: string): Decision {
  // the staff shapes games that are already played this block
  refuseDuringBlock(state, "Hiring coaches");
  const check = checkCoachHire(state, coachId, actor.teamCode);
  if (!check.ok) throw new ActionError(check.reason ?? "You can't hire him.");
  const coach = state.coaches[coachId]!;
  applyCoachHire(state, coachId, actor.teamCode);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "coach.hired",
        summary: `${city(actor.teamCode)} hired ${coach.name} as ${COACH_ROLE_LABEL[coach.role] ?? coach.role}.`,
        detail: { coachId },
      },
    ],
  };
}

export function decideDraftPick(state: LeagueState, actor: Actor, selectedId: string): Decision {
  const draft = state.draft;
  if (!draft) throw new ActionError("There's no draft running.");
  const onTheClock = draft.pickOrder[draft.currentPickIndex];
  // past the last pick nobody is on the clock — it read " is on the clock"
  if (!onTheClock) throw new ActionError("The draft is over.", 409);
  if (onTheClock !== actor.teamCode) {
    throw new ActionError(`${city(onTheClock)} is on the clock, not you.`, 409);
  }
  const takenBy = draft.results.find((r) => r.selectedId === selectedId);
  if (takenBy) throw new ActionError(`${city(takenBy.teamCode)} already drafted him — pick again.`, 409);

  const name =
    state.draftClass.find((p) => p.id === selectedId)?.name ??
    state.players[selectedId]?.name ??
    null;
  if (!name) throw new ActionError("That isn't someone you can pick.", 404);

  applyPick(state, selectedId);
  // then the league takes its own picks, up to the next one a person owes —
  // otherwise the clock stops dead on the first AI team after you
  const aiPicked = runAiPicks(state);

  // Change 1: manual drafting runs until every human GM has taken the number
  // of picks the commissioner asked for. The moment the last of them does,
  // the rest of the board completes at once and the league moves on — there
  // is nothing left for anyone to decide, so nobody is asked to confirm it.
  // A fully manual draft (threshold null) never trips that, but the board
  // can still finish on its own once this human's last pick lets
  // `runAiPicks` sweep every remaining (all-AI) slot — that has to advance
  // the stage too, there's just nothing left for `completeDraft` to do.
  const boardDone = draft.currentPickIndex >= draft.pickOrder.length;
  const finishing = draftThresholdMet(state) || boardDone;
  const autoCompleted = finishing && !boardDone ? completeDraft(state) : 0;
  if (finishing) {
    const was = state.stage;
    const t = resolveTransition(state, {});
    state.stage = t.stage;
    state.week = t.week;
    // the stage it came from, not a guess: the rookie and fantasy drafts both
    // end here and they enter different stages afterwards
    onStageEntered(state, was);
    clearReadinessOnline(state);
  }

  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "draft.pick",
        summary: `${city(actor.teamCode)} selected ${name}.`,
        detail: { selectedId },
      },
      ...(aiPicked.length && !finishing
        ? [
            {
              kind: "draft.ai",
              summary:
                aiPicked.length === 1
                  ? `${city(aiPicked[0]!)} made their pick.`
                  : `${aiPicked.length} teams made their picks.`,
            },
          ]
        : []),
      ...(finishing
        ? [
            {
              kind: "draft.completed",
              summary: autoCompleted
                ? `Every GM has made his picks — the remaining ${autoCompleted} selection${autoCompleted === 1 ? " was" : "s were"} made automatically.`
                : "The draft is complete.",
            },
          ]
        : []),
    ],
  };
}

/** Set the depth order at one position, for your own team only. */
/**
 * Whether the league is inside a precomputed block right now.
 *
 * Changes 6 and 7 lock the roster, the depth chart and the coaching staff for
 * the length of a block, and this is where that lock is actually enforced.
 * The UI already hides the controls, but hiding a button is a courtesy, not a
 * rule: a stale tab, a replayed request or a second device would otherwise
 * change a lineup that games already played against, and every result from
 * that week onward would stop matching the roster it was produced from.
 */
/** When the lock below ends: at the trade deadline, then at the playoffs (the screens' own words: `rosterLock.ts`). */
function lockEnds(state: LeagueState): string {
  const { deadlineWeek } = seasonShape(state);
  const block = currentBlock(state);
  // (a preseason can be followed by one earlier opening: say nothing of it, but promise no later date either)
  if (block?.phase !== "REG") return `the trade deadline, after Week ${deadlineWeek}, at the latest`;
  return block.firstWeek > deadlineWeek ? "the playoffs" : `the trade deadline, after Week ${deadlineWeek}`;
}

function refuseDuringBlock(state: LeagueState, what: string): void {
  if (state.stage === "preseason" || state.stage === "regularSeason") {
    throw new ActionError(
      `${what} is locked — these weeks are already played. It opens again at ${lockEnds(state)}.`,
    );
  }
}

export function decideSetDepth(
  state: LeagueState,
  actor: Actor,
  position: Position,
  playerIds: string[],
): Decision {
  refuseDuringBlock(state, "The depth chart");
  const mine = new Set(
    Object.values(state.players)
      .filter((p) => p.nfl_team === actor.teamCode)
      .map((p) => p.id),
  );
  (state.depthChart[actor.teamCode] ??= {})[position] = playerIds.filter((id) => mine.has(id));
  recomputeTeamRatings(state);
  return { events: [] };
}

/** Release a player. */
/** Rosters are squared after free agency one GM at a time (`state/reconciliationTurns.ts`). */
export function assertReconcileTurn(state: LeagueState, actor: Pick<Actor, "teamCode">): void {
  const on = reconciliationOnTheClock(state);
  if (RECONCILE_STAGES.has(state.stage) && on !== actor.teamCode) {
    throw new ActionError(on ? `It's ${TEAMS_BY_CODE[on]?.label ?? on}'s turn to square their roster.` : "Every roster turn is done.", 409);
  }
}

/**
 * The staff squares a GM's roster up at a free-agency summary: cuts to the
 * cap and the limit, and signs a street free agent into any empty position.
 *
 * The summary's own button only cut. A GM short a guard had no way to fill
 * the hole from that screen and no way past it — the check-in stays locked
 * until the roster is legal — so they were stuck. This is the same
 * reconciliation the CPU teams get, on the GM's say-so.
 */
export function decideStaffFix(state: LeagueState, actor: Actor): Decision {
  assertReconcileTurn(state, actor);
  if (state.stage !== "freeAgencySummary" && state.stage !== "midseasonFreeAgencySummary") {
    throw new ActionError("Your staff only does this at a free-agency summary.");
  }
  const before = new Set(
    Object.values(state.players).filter((p) => p.nfl_team === actor.teamCode && !p.retired && !p.free_agent).map((p) => p.id),
  );
  // (the repair itself never re-signs a player this franchise released this season: see `applyRosterRepair`)
  applyRosterRepair(state, authorizeRosterRepair(state, actor.teamCode, state.stage as RepairCheckpoint));
  recomputeTeamRatings(state);
  const after = Object.values(state.players).filter((p) => p.nfl_team === actor.teamCode && !p.retired && !p.free_agent);
  const named = (ps: { name: string; position: string }[]) => ps.map((p) => `${p.name} (${posLabel(p.position)})`).join(", ");
  const signed = after.filter((p) => !before.has(p.id));
  const cut = [...before].filter((id) => !after.some((p) => p.id === id)).map((id) => state.players[id]).filter((p) => !!p);
  const left = reconciliationIssues(state, actor.teamCode).length;
  // "released 0 and signed 0" when the roster was already legal said nothing
  if (signed.length === 0 && cut.length === 0) return { events: [], unchanged: true };
  const did = [cut.length ? `released ${named(cut)}` : "", signed.length ? `signed ${named(signed)}` : ""].filter(Boolean);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "roster.staff",
        summary: `${city(actor.teamCode)}'s staff ${did.join(" and ")} to make the roster legal${left ? " (some of it couldn't be fixed)" : ""}.`,
      },
    ],
  };
}

export function decideRelease(state: LeagueState, actor: Actor, playerId: string): Decision {
  assertReconcileTurn(state, actor);
  refuseDuringBlock(state, "Releasing players");
  const p = state.players[playerId];
  if (!p) throw new ActionError("No such player.", 404);
  if (p.nfl_team !== actor.teamCode) throw new ActionError("He isn't yours to release.", 403);
  // the same rule and the same dead money as a reconciliation cut — this
  // path used to skip both, so a player signed an hour ago could be cut for
  // nothing
  const check = checkRelease(state, actor.teamCode, playerId);
  if (!check.ok) throw new ActionError(check.reason ?? "You can't release him.");
  const gate = checkOutOfWindowMove(state, actor.teamCode, p, "release");
  if (!gate.ok) throw new ActionError(gate.reason ?? "You can't release him now.");
  // (a release that would open a positional hole is refused inside `checkRelease`, shared with single-player)
  // and whoever a GM does release is not one the staff will sign back for them this season
  recordDeparture(state, actor.teamCode, playerId);
  applyRelease(state, actor.teamCode, playerId);
  recomputeTeamRatings(state);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "roster.released",
        summary: `${city(actor.teamCode)} released ${p.name} (${posLabel(p.position)}).`,
        detail: { playerId },
      },
    ],
  };
}

/** Save this GM's game plan; every dial is clamped here, whatever the client sent. */
export function decideSetStrategy(state: LeagueState, actor: Actor, strategy: string): Decision {
  const out = chooseGmStrategy(state, actor.gmId, strategy);
  if (!out.ok) throw new ActionError(out.reason ?? "You can't choose that.");
  return { events: [] };
}

export function decideGamePlan(state: LeagueState, actor: Actor, plan: unknown): Decision {
  state.gamePlans = { ...(state.gamePlans ?? {}), [actor.teamCode]: cleanPlan(plan as Partial<GamePlan>) };
  return {
    events: [{ teamCode: actor.teamCode, kind: "gameplan.set", summary: `${city(actor.teamCode)} set a new game plan.` }],
  };
}

/** A fired GM takes a new team (`hotSeat.ts`). */
export function decideChooseJob(state: LeagueState, actor: Actor, teamCode: string): Decision {
  const out = takeNewJob(state, actor.gmId, teamCode, reopenedSeats(state));
  if (!out.ok) throw new ActionError(out.reason ?? "You can't take that job.");
  recomputeTeamRatings(state);
  const name = state.gms.find((g) => g.id === actor.gmId)?.name ?? "A GM";
  return {
    events: [
      {
        teamCode,
        kind: "hotseat.hired",
        summary: `${name} was fired by ${city(out.left!)} and took over ${city(teamCode)}.`,
        detail: { gmId: actor.gmId, from: out.left, to: teamCode },
      },
    ],
  };
}

export type ContractMove =
  | { kind: "restructure" }
  | { kind: "tag" }
  | { kind: "option" }
  | { kind: "practiceSquad" }
  | { kind: "promote" }
  | { kind: "extend"; baseSalary: number; years: number; guaranteed: number; structure?: "even" | "backloaded" | "frontloaded" };

/** Restructure or extend one of your contracts. */
export function decideContractMove(
  state: LeagueState,
  actor: Actor,
  playerId: string,
  move: ContractMove,
): Decision {
  const p = state.players[playerId];
  if (!p) throw new ActionError("No such player.", 404);
  if (p.nfl_team !== actor.teamCode && practiceSquadTeam(p) !== actor.teamCode) throw new ActionError("He isn't yours.", 403);
  if (move.kind === "restructure" || move.kind === "extend") {
    const gate = checkOutOfWindowMove(state, actor.teamCode, p, move.kind);
    if (!gate.ok) throw new ActionError(gate.reason ?? "That move isn't allowed now.");
  }
  // these two change who is on the roster, so they wait for the break like a release does (money moves do not)
  if (move.kind === "practiceSquad" || move.kind === "promote") {
    refuseDuringBlock(state, "The practice squad");
    assertReconcileTurn(state, actor);
  }
  const out =
    move.kind === "restructure"
      ? restructureContract(p, state.season, minSalaryM(state))
      : move.kind === "tag"
        ? franchiseTag(state, p)
        : move.kind === "option"
          ? exerciseFifthYearOption(state, p)
          : move.kind === "practiceSquad"
            ? demotePlayer(state, actor.teamCode, p)
            : move.kind === "promote"
              ? promoteFromPracticeSquad(state, p)
              : move.kind === "extend"
                ? extendContract(state, p, move)
                : { ok: false as const, reason: "That isn't a contract move." };
  if (!out.ok) throw new ActionError(out.reason ?? "That contract move isn't allowed.");
  recomputeTeamRatings(state);
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: `contract.${move.kind}`,
        summary:
          move.kind === "restructure"
            ? `${city(actor.teamCode)} restructured ${p.name}'s deal.`
            : move.kind === "tag"
              ? `${city(actor.teamCode)} put the franchise tag on ${p.name}.`
              : move.kind === "option"
                ? `${city(actor.teamCode)} picked up ${p.name}'s fifth-year option.`
                : move.kind === "practiceSquad"
                  ? `${city(actor.teamCode)} moved ${p.name} to the practice squad.`
                  : move.kind === "promote"
                    ? `${city(actor.teamCode)} promoted ${p.name} from the practice squad.`
                    : `${city(actor.teamCode)} extended ${p.name}.`,
        detail: { playerId },
      },
    ],
  };
}

/**
 * A trade-deadline turn, whichever kind it is.
 *
 * All four verbs land here because they share one postcondition: whatever a
 * human just did, the league then runs itself forward to the next human. If
 * that ran anywhere else, a CPU-only stretch of the order would sit there
 * until somebody happened to poll.
 */
export function decideDeadlineTurn(
  state: LeagueState,
  actor: Actor,
  move:
    | { kind: "propose"; toTeam: string; give: string[]; get: string[]; turn?: string }
    | { kind: "skip"; turn?: string }
    | { kind: "accept"; turn?: string }
    | { kind: "deny"; turn?: string }
    /**
     * A counter replaces the whole package, and always in the original
     * orientation: `proposerGives` is what the team that opened the
     * negotiation sends, whichever side is doing the countering. Stating it
     * that way is the only version that survives the offer changing hands.
     */
    | { kind: "modify"; proposerGives: string[]; proposerGets: string[]; turn?: string },
): Decision {
  if (state.stage !== "tradeDeadline") throw new ActionError("The deadline isn't open.");
  // a move that names its turn is applied only at that turn: a retry after a lost reply lands on a later one
  if (move.turn !== undefined && move.turn !== deadlineTurnToken(state)) {
    throw new ActionError("That was for an earlier turn — the deadline has moved on.", 409);
  }

  let result: { ok: boolean; reason?: string };
  let summary: string;
  switch (move.kind) {
    case "propose":
      if (typeof move.toTeam !== "string" || !state.teams[move.toTeam]) throw new ActionError("No such team.");
      result = proposeAtDeadline(
        state,
        actor.teamCode,
        move.toTeam,
        assetsFrom(state, move.give),
        assetsFrom(state, move.get),
      );
      summary = `${city(actor.teamCode)} made an offer to ${city(move.toTeam)}.`;
      break;
    case "skip":
      result = skipTurn(state, actor.teamCode);
      summary = `${city(actor.teamCode)} passed on their turn.`;
      break;
    case "modify":
      result = respondAtDeadline(state, actor.teamCode, {
        kind: "modify",
        fromAssets: assetsFrom(state, move.proposerGives),
        toAssets: assetsFrom(state, move.proposerGets),
      });
      summary = `${city(actor.teamCode)} countered.`;
      break;
    default:
      result = respondAtDeadline(state, actor.teamCode, { kind: move.kind });
      summary =
        move.kind !== "accept"
          ? `${city(actor.teamCode)} turned an offer down.`
          : "blocked" in result && result.blocked
            ? `The league blocked a deadline trade involving ${city(actor.teamCode)}.`
            : `${city(actor.teamCode)} accepted a trade.`;
  }
  if (!result.ok) throw new ActionError(result.reason ?? "That move isn't available.");

  runDeadlineTurns(state);

  // Three rounds and `tradeDeadline.ts` marks itself `done` — nothing ever
  // read that flag, so a league that finished round three simply had no
  // further turns to make and no way off the stage (playtest finding 16).
  if (state.tradeDeadline?.done) {
    const t = resolveTransition(state, {});
    state.stage = t.stage;
    state.week = t.week;
    onStageEntered(state, "tradeDeadline");
    clearReadinessOnline(state);
  }

  return { events: [{ teamCode: actor.teamCode, kind: "trade.deadline", summary }] };
}

/**
 * Play whatever CPU turns are due in the current turn-based event, and end
 * the event if that finishes it — the same steps a human's move triggers.
 *
 * CPU turns only ever ran as a follow-on to a person's move, so a seat
 * reopened while that team was on the clock left the coaching draft, the
 * market or the deadline waiting on a CPU that nothing would prompt.
 */
export function runPendingCpuTurns(state: LeagueState): boolean {
  const humans = new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
  const finish = (from: string): void => {
    const t = resolveTransition(state, {});
    state.stage = t.stage;
    state.week = t.week;
    onStageEntered(state, from);
    clearReadinessOnline(state);
  };
  const stage = state.stage;
  if ((stage === "fantasyDraft" || stage === "offseasonDraft") && state.draft) {
    runAiPicks(state);
    const boardDone = state.draft.currentPickIndex >= state.draft.pickOrder.length;
    if (draftThresholdMet(state) || boardDone) {
      if (!boardDone) completeDraft(state);
      finish(stage);
      return true;
    }
    return false;
  }
  if (stage === "coachingDraft" && state.coachingDraft) {
    runAiCoachingPicks(state, humans);
    if (coachingDraftComplete(state)) {
      finish(stage);
      return true;
    }
    return false;
  }
  if (stage === "coachingHiring" && state.coachingMarket?.status === "open") {
    beginCoachingHiring(state); // a market saved without its board gets one (idempotent)
    if (!state.coachingMarket.hiring!.complete) runCoachingCpuTurns(state, humans);
    if (state.coachingMarket.hiring!.complete) {
      finish(stage);
      return true;
    }
    return false;
  }
  // A market that is already over still has to leave its stage. Every human
  // skipping it ends it on the way in (`onStageEntered` passes their turns
  // before this runs), and this used to ask only about markets still open —
  // so the league sat on a finished market with no turn to take and no ready
  // button, for good (playthrough: Skip Free Agency soft-locked year two).
  if ((stage === "freeAgency" || stage === "midseasonFreeAgency") && state.freeAgencyEvent) {
    if (!state.freeAgencyEvent.complete) runCpuTurns(state, humans);
    if (state.freeAgencyEvent.complete) {
      finish(stage);
      return true;
    }
    return false;
  }
  if (contractEventKindOf(stage) && state.contractEvent) {
    if (!state.contractEvent.complete) runContractCpuTurns(state, humans);
    if (state.contractEvent.complete) {
      finish(stage);
      return true;
    }
    return false;
  }
  if (stage === "tradeDeadline" && state.tradeDeadline) {
    if (!state.tradeDeadline.done) runDeadlineTurns(state);
    if (state.tradeDeadline.done) {
      finish(stage);
      return true;
    }
  }
  return false;
}

/**
 * A GM chooses to sit out free agency, or the trade deadline: from here their
 * own turns are passed for them. Only theirs — and at the deadline, offers made
 * to them still arrive and wait for their answer.
 *
 * If it is their turn right now, it is passed right now, and the event
 * finishes if that was the last thing it was waiting on.
 */
export function decideSkipPreference(
  state: LeagueState,
  actor: Actor,
  kind: "freeAgency" | "tradeDeadline",
  on: boolean,
): Decision {
  if (kind !== "freeAgency" && kind !== "tradeDeadline") throw new ActionError("You can skip free agency or the deadline.");
  if (!setSkip(state, actor.teamCode, kind, on)) throw new ActionError("You don't have a team.", 403);
  runPendingCpuTurns(state);
  const what = kind === "freeAgency" ? "free agency" : "the trade deadline";
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "skip.set",
        summary: on ? `${city(actor.teamCode)} will sit out ${what}.` : `${city(actor.teamCode)} is back in for ${what}.`,
      },
    ],
  };
}

/**
 * Take back an offer nobody has answered yet. It used to stay binding until
 * the other GM got round to it — days, sometimes, after your plans changed.
 */
export function decideWithdrawTrade(state: LeagueState, actor: Actor, tradeId: string): Decision {
  const t = state.trades.find((x) => x.id === tradeId);
  if (!t) throw new ActionError("No such offer.", 404);
  if (t.fromTeam !== actor.teamCode) throw new ActionError("That offer isn't yours to withdraw.", 403);
  if (t.status !== "offered") throw new ActionError("That offer has already been answered.");
  t.status = "withdrawn";
  return {
    events: [
      {
        teamCode: actor.teamCode,
        kind: "trade.withdrawn",
        summary: `${city(actor.teamCode)} withdrew an offer to ${city(t.toTeam)}.`,
        detail: { tradeId },
      },
    ],
  };
}
