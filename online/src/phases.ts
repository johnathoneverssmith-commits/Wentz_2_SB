/**
 * Moving the league forward when everybody is in a different time zone and
 * half of them are asleep.
 *
 * Single-player, a stage advanced the moment the one human clicked ready.
 * Online that model has an obvious failure: one GM who stops logging in
 * freezes a league of eight people indefinitely, and "everyone has to be
 * here" is precisely what asynchronous play is supposed to avoid.
 *
 * So every phase carries a real-world deadline. A GM who shows up acts for
 * themselves; a GM who doesn't gets played by the same AI that runs the
 * unclaimed teams — `planAutopicks` for a draft pick, the bidding resolver
 * for a free-agency day. Nobody is punished for going on holiday, and nobody
 * can hold the league hostage by refusing to click a button.
 *
 * `sweep()` is the whole mechanism. It runs on a timer and, for any league
 * whose deadline has passed, takes the absent GMs' turns and moves on. It is
 * idempotent and takes the same row lock the action endpoints do, so running
 * it twice, or while somebody is mid-action, is safe.
 */
import {
  beginContractEvent,
  contractEventKindOf,
  contractOnTheClock,
  contractTurnToken,
  finishContractEvent,
  runContractCpuTurns,
  staffContractMove,
} from "@/state/contractEvents.ts";
import { pruneReplayBook } from "./replayBook.js";
import { coachingMarketOnTheClock, coachingTurnToken, beginCoachingHiring, closeCoachingMarket, coachingMarketOpen, runCoachingCpuTurns } from "@/state/coachingMarket.ts";
import { checkTrade,
  signUnresolvedHumanPicks,
} from "@/state/rules.ts";
import { generateAiTradeOffers } from "@/state/aiTrades.ts";
import type { LeagueState } from "@/domain";
import { TEAMS_BY_CODE } from "@/data/teams";
import { andList, posLabel } from "@/util/format";
import { formHumansOnlyLeague, humansOnlySchedule, isHumansOnly, seasonShape } from "@/state/leagueFormat.ts";
import { resolveTransition, STAGE_LABEL } from "@/state/stageMachine.ts";
import { beginTradeDeadline, runCpuTurns as runDeadlineTurns } from "@/state/tradeDeadline.ts";
import { currentBlock } from "@/state/revealBlocks.ts";
import { checkpointToken, inSegmentAdvance, segmentEndsFor } from "@/state/seasonSegments.ts";
import { NO_DRAFT_DUE, draftHold, openDueDraft } from "./betting/gate.js";
import { emptyReveal } from "@/state/reveal.ts";

import { readyEliminated, runOrDefer } from "./blockJobs.js";
import type { Press } from "./stepRunner.js";
import { wipePreseason } from "@/state/preseasonWipe.ts";
import {
  advanceBiddingDayOn,
  beginDraft,
  clearReadiness,
  commitRetirements,
  humanGate,
  finishDraftBoard,
  isInSeason,
  openSlots,
  openStandingMarketFromUndrafted,
  planAutopicks,
  rosterGate,
  runAiPicks,
  sbWonByHuman,
  finalizeSeason,
  signAiDraftPicks,
  signUndraftedAsFreeAgents,
  applyPick,
} from "@/state/rules.ts";
import { campCuts, fillRosterGaps, fitDraftedPayrolls, leagueSalt, recomputeTeamRatings, trimRosters } from "@/state/seed.ts";

import { beginCoachingDraft, coachingOnTheClock, runAiCoachingPicks, suggestedCoachingPick } from "@/state/coachingDraft.ts";
import { onTheClock as faOnTheClock } from "@/state/freeAgencyEvent.ts";
import { RECONCILE_STAGES, reconciliationOnTheClock } from "@/state/reconciliationTurns.ts";
import { pendingFor } from "@/state/tradeDeadline.ts";
import { assertReconcileTurn,
  decideCoachingPick,
  decideCoachingMarketTurn,
  decideDeadlineTurn,
  decideDraftPick,
  decideFreeAgencyTurn,
  runPendingCpuTurns,
  decideContractTurn,
} from "./decide.js";
import { beginFreeAgencyEvent, runCpuTurns } from "@/state/freeAgencyEvent.ts";
import { reconciliationIssues } from "@/state/reconciliation.ts";
import { applyRosterRepair, authorizeRosterRepair, type RepairCheckpoint } from "./rosterRepair.js";
import { describeRepair, runRepairCheckpoint } from "@/state/rosterRepair.ts";
import { openTrainingCamp, runCpuTrainingCamps } from "@/state/trainingCamp.ts";
import { clearInjuries, healOneWeek } from "@/state/injuries.ts";
import { rolloverRandomEvents } from "@/state/randomEvents.ts";
import { rollEventsWithFortune } from "@/state/fortune.ts";
import { ensureHoodedFigureEncounters, hoodedFigureEncounterFor } from "@/state/hoodedFigure.ts";
import { ensureDraftPicks, forgetSpentPicks } from "@/state/draftPicks.ts";
import { applySeasonAging, forgetOldRetirees, pruneFreeAgentMarket } from "@/state/seed.ts";
import { resetSeasonStats } from "@/state/standings.ts";
import { draftClassTilt } from "@/state/draftSupply.ts";
import { classDnaForLeague } from "@/sim/leagueDna";
import { refreshClassProfile } from "@/state/classProfile.ts";
import { compactRetired } from "@/state/saveCompaction.ts";
import { archiveSeasonGames } from "@/state/gameHistory.ts";
import { MockSimulationService } from "@/sim/MockSimulationService";

import { ActionError, pool, withLeague, type Applied, type LoadedLeague } from "./db.js";
import { noteEvent } from "./notes.js";
import { assertSeatHeld, type Seat } from "./seat.js";
import { endHoldouts } from "@/state/contracts.ts";
import { ensureHotSeat, placeUnemployed, reopenedSeats } from "@/state/hotSeat.ts";
import { syncAiGms } from "@/state/aiGms.ts";

/**
 * Only ever asked for things it computes rather than invents: seeding a
 * bracket from the standings, and building a schedule. The games themselves
 * are played by the real engine in `simulate.ts`.
 */
const sim = new MockSimulationService();

/** How long this stage should stay open for, from now. */
export function deadlineFor(state: LeagueState, league: { phaseTimeoutHours: number; pickTimeoutHours: number }): Date {
  // The draft is the one stage where order matters, so it runs on a shorter,
  // per-pick clock rather than a single deadline for the whole round.
  const hours = isTurnStage(state.stage) ? league.pickTimeoutHours : league.phaseTimeoutHours;
  return new Date(Date.now() + hours * 3_600_000);
}

/** Stages played one turn at a time, where the clock is a per-turn clock. */
export function isTurnStage(stage: string): boolean {
  return (
    stage === "fantasyDraft" ||
    stage === "offseasonDraft" ||
    stage === "coachingDraft" ||
    stage === "coachingHiring" ||
    stage === "freeAgency" ||
    stage === "midseasonFreeAgency" ||
    stage === "offseasonContracts" ||
    stage === "offseasonResign" ||
    stage === "tradeDeadline" ||
    RECONCILE_STAGES.has(stage)
  );
}

/**
 * Whose turn it is, as a key that changes every time the turn does — so the
 * per-turn clock can restart for the next GM rather than running on from
 * the last one's.
 */
export function turnKey(state: LeagueState): string {
  const d = state.draft;
  const fa = state.freeAgencyEvent;
  const td = state.tradeDeadline;
  return [
    state.stage,
    d ? d.currentPickIndex : "",
    state.coachingDraft ? state.coachingDraft.currentPickIndex : "",
    fa ? `${fa.round}.${fa.turnIndex}` : "",
    contractEventKindOf(state.stage) ? contractTurnToken(state) : "",
    state.stage === "coachingHiring" ? `m${coachingTurnToken(state)}${state.coachingMarket?.hiring?.complete ? "!" : ""}` : "",
    td ? `${td.round}.${td.index}.${td.active?.id ?? ""}.${td.active?.awaiting ?? ""}` : "",
    reconciliationOnTheClock(state) ?? "",
  ].join("|");
}

/** Which GMs still have to act before this stage can close. */
export function waitingOn(state: LeagueState): string[] {
  return state.gms
    .filter((g) => g.isHuman && g.teamCode && !state.readiness[g.id])
    .map((g) => g.teamCode);
}

/**
 * Why a stage is being held, when it isn't a GM who hasn't clicked.
 *
 * Only setup has such a reason, and only ever the one: seats nobody has
 * taken. Null means the stage is held by readiness alone, which the GM chips
 * already explain.
 */
export function heldBy(state: LeagueState): { openSlots: number } | null {
  return rosterGate(state) ? null : { openSlots: openSlots(state) };
}

export interface AdvanceOutcome {
  moved: boolean;
  stage: string;
  /** Teams the AI played for because their GM didn't show. */
  autopiloted: string[];
}

/** Stages whose advance is the commissioner's alone, online: they are the season's blocks. */
export const COMMISSIONER_ADVANCE_STAGES: ReadonlySet<string> = new Set(["preseason", "regularSeason", "playoffs"]);

/**
 * Marks one GM ready and, if that was the last one, advances the stage.
 *
 * The advance itself is the client's `tryAdvance` minus the client: same
 * transition table, same readiness rule.
 */
export async function readyUp(
  leagueId: string,
  gmId: string,
  ready: boolean,
  /** The stage the GM was looking at when they pressed. */
  seenStage?: string,
  /** Who is asking, when it is a request rather than the server's own doing: re-checked under the lock. */
  seat?: Seat,
  /** The checkpoint the GM saw (`checkpointToken`): a repeat of a press that already moved the league is refused. */
  seenCheckpoint?: string,
): Promise<AdvanceOutcome> {
  const due = ready ? await openDueDraft(leagueId, playsSeasonBlock) : NO_DRAFT_DUE;
  const { result } = await withLeague(leagueId, async ({ state, league }, client) => {
    if (seat) await assertSeatHeld(client, seat, state);
    // A ready is for the stage on the GM's screen. When the league has
    // already left it (their click raced the last GM's), applying it to the
    // new stage committed them to something they had not seen — twice in a
    // playthrough that skipped a whole free-agency market. Leave the new
    // stage untouched and let the client catch up.
    // Refused, not quietly ignored: the GM's screen is a stage behind and
    // they should be told so, rather than believe they have checked in.
    if (seenStage && seenStage !== state.stage) {
      throw new ActionError(
        `The league has already moved on to ${stageName(state.stage)} — reload to catch up, then check in there.`,
        409,
      );
    }
    // A block or round inside the season leaves the stage unchanged, so the stage check above cannot tell a first
    // press from its repeat (a response lost on the way back, a double click). A person's check-in there must name
    // the checkpoint it saw, and it is compared here, under the row lock that also commits the advance: a missing,
    // malformed or earlier token is refused before anything is marked or played. (The server's own sweep and the
    // commissioner's force-advance pass no seat and are not a press.)
    if (ready && seat && COMMISSIONER_ADVANCE_STAGES.has(state.stage)) {
      if (!seenCheckpoint) {
        throw new ActionError("This page is out of date \u2014 reload it, then advance.", 409);
      }
      if (checkpointToken(state) !== seenCheckpoint) {
        throw new ActionError("The league has already advanced past that checkpoint \u2014 reload to see where it is now.", 409);
      }
    }
    // The free-agency summaries are where a GM's roster has to be legal to
    // check in. Only the button enforced it: the server took the check-in
    // regardless, so a stale tab or a scripted request left a team a guard
    // short into the depth chart ("Vacant" in the starting line).
    if (ready && (state.stage === "freeAgencySummary" || state.stage === "midseasonFreeAgencySummary")) {
      const team = state.gms.find((g) => g.id === gmId)?.teamCode;
      const issues = team ? reconciliationIssues(state, team) : [];
      if (issues.length > 0) {
        throw new ActionError(`Your roster isn't legal yet: ${issues.map((i) => i.message).join(" ")}`);
      }
    }
    // The season's own checkpoints (preseason, regular season, playoffs) belong to the commissioner: the GMs agree
    // out loud, and their one press moves the league without waiting on anyone else's check-in.
    const commissionerAdvance = COMMISSIONER_ADVANCE_STAGES.has(state.stage) && !!seat;
    if (commissionerAdvance && ready) {
      if (seat!.userId !== league.commissioner) {
        throw new ActionError("Only the commissioner advances the league during the season. Tell him you're ready.", 403);
      }
      for (const g of state.gms) if (g.isHuman && g.teamCode) state.readiness[g.id] = true;
    }
    const already = (state.readiness[gmId] ?? false) === ready;
    // after free agency a check-in ends that GM's turn: it is given in turn, and not taken back
    if (!already && RECONCILE_STAGES.has(state.stage)) {
      if (!ready) throw new ActionError("Your roster turn is finished.", 409);
      const team = state.gms.find((g) => g.id === gmId)?.teamCode;
      if (team) assertReconcileTurn(state, { teamCode: team });
    }
    state.readiness[gmId] = ready;
    // `rosterGate` is what stops one GM starting a league by themselves while
    // the other seats are still empty — see its note in `rules.ts`.
    const gateOpen = ready && humanGate(state) && rosterGate(state);
    if (gateOpen && playsSeasonBlock(state)) {
      // the betting draft for the block this press would simulate: ordinary advancement waits for it (betting/gate.ts)
      const hold = await draftHold(client, leagueId, state, due);
      if (hold) throw new ActionError(`${hold} Nothing was advanced; the commissioner can skip betting for this block and advance.`, 409);
    }
    const outcome: { moved: boolean; autopiloted: string[]; playedRound?: boolean; playedSegment?: boolean } = gateOpen
      ? advanceOrTurnDay(state)
      : { moved: false, autopiloted: [] as string[] };
    // Online, each GM already sees their camp results as a step inside
    // training camp, and the only check-in there is on that results screen —
    // so the league-wide results stage that follows asked every GM to press
    // the same button on the same screen a second time. When everyone checked
    // in to get here, they have all seen it: carry on. (A commissioner's
    // force-advance doesn't come through here and still stops for it.)
    if (outcome.moved && state.stage === "trainingCampResults") advanceStage(state);
    return {
      result: { moved: outcome.moved, stage: state.stage, autopiloted: outcome.autopiloted },
      state,
      // a repeated press that opened nothing
      unchanged: already && !gateOpen,
      // (and the next GM's roster turn starts its own clock)
      phaseEndsAt:
        outcome.moved || outcome.playedRound || outcome.playedSegment || (!already && RECONCILE_STAGES.has(state.stage))
          ? deadlineFor(state, league)
          : undefined,
      events: outcome.moved
        ? [{ kind: "phase.advanced", summary: `The league moved on to ${stageName(state.stage)}.` }]
        : outcome.playedRound
          ? [{ kind: "phase.round", summary: "Everyone was set: the next playoff round has been played." }]
          : [],
    } satisfies { result: AdvanceOutcome } & Applied;
  }, ready && seat ? { press: { kind: "ready", gmId, stage: seenStage ?? "", checkpoint: seenCheckpoint, seat } } : {});
  return result;
}

/** Finishes a press whose server stopped while its games were being played, through the checks a new press gets (`stepRunner.ts`). */
export async function pressAgain(leagueId: string, press: Press): Promise<AdvanceOutcome> {
  return press.kind === "ready"
    ? readyUp(leagueId, press.gmId, true, press.stage || undefined, press.seat, press.checkpoint)
    : forceAdvance(leagueId, press.userId, press.stage, press.checkpoint, true, press.closeBetting);
}

/**
 * The transition a readiness gate should apply, or null when there isn't one.
 *
 * In-season stages used to be excluded outright, because a week advanced by
 * being played rather than by anyone pressing a button. Changes 6 through 11
 * changed that: a block is played at a checkpoint and then *revealed*, so the
 * only thing that ends the preseason, either half of the regular season, or
 * the postseason is every human GM committing — and with the old exclusion
 * that press did nothing at all. A league reaching the end of its preseason
 * simply stopped.
 *
 * The week is not the test any more either. Reveals do not move `state.week`,
 * so a preseason that has been watched to the end still reads week 1. What
 * says a block is over is the block itself, so the transition is resolved
 * against the block's last week rather than against the league's.
 */
function inSeasonTransition(state: LeagueState) {
  const opts = { humanGmWonSuperBowl: sbWonByHuman(state) };
  if (!isInSeason(state.stage)) return resolveTransition(state, opts);

  const block = currentBlock(state);
  if (state.stage === "playoffs") {
    // the postseason ends when it has been played, which after Change 11 is
    // true the moment the stage opens — the readiness gate is what releases
    // the GMs, not what decides the games
    const t = resolveTransition(state, opts);
    return t.stage === state.stage ? null : t;
  }
  if (!block) return null;
  const t = resolveTransition({ ...state, week: block.lastWeek }, opts);
  return t.stage === state.stage ? null : t;
}

/**
 * Whether advancing this league now plays a block of regular-season games: the checkpoints after weeks 4 and 13, and every stage that
 * leads INTO the regular season (the preseason, the developments screen after it, the depth chart after the trade deadline). Entering the
 * trade deadline or the playoffs plays none. It is what the betting draft holds up (`betting/gate.ts`).
 */
export function playsSeasonBlock(state: LeagueState): boolean {
  if (inSegmentAdvance(state, seasonShape(state))) return true;
  if (state.stage === "regularSeason") return false;
  return ["preseason", "leagueDevelopments", "midseasonDepthChart"].includes(state.stage) && inSeasonTransition(state)?.stage === "regularSeason";
}

/**
 * Inside a sealed-bid window, "everyone is ready" means the day resolves —
 * not that the stage is over.
 *
 * Single-player the day turns on a twelve-minute countdown in the browser.
 * That cannot be the rule online: every client runs its own clock, and the
 * first one to reach zero would resolve a day the others were still bidding
 * in, against its own copy of the league. So the day turns when every GM says
 * they are done with it, or when the phase deadline runs out — the same two
 * things that move everything else in an asynchronous league.
 */
function advanceOrTurnDay(state: LeagueState): { moved: boolean; autopiloted: string[]; playedRound?: boolean; playedSegment?: boolean } {
  const subject =
    state.stage === "coachingHiring"
      ? ("coaches" as const)
      : state.stage === "offseasonFreeAgency"
        ? ("players" as const)
        : null;
  const fa = subject ? state[subject === "coaches" ? "coachingHire" : "freeAgency"] : null;
  if (subject && fa && fa.mode === "main") {
    advanceBiddingDayOn(state, subject);
    // a new day needs everybody's attention again
    clearReadinessOnline(state);
    return { moved: false, autopiloted: [] };
  }
  return advanceStage(state);
}

/**
 * What `readyUp` decides, without a database — the seam the tests use.
 * Returns whether the *stage* moved (a bidding day turning is not that).
 */
export function readyUpLocal(state: LeagueState): boolean {
  return advanceIfReadyLocal(state).stageMoved;
}

/**
 * `readyUpLocal`, saying more: whether the league *progressed* so the next checkpoint needs its own clock. That is a
 * stage change, or a playoff round played (the stage stays `playoffs`; `readyUp` resets the deadline for the same
 * outcome). `readyUpLocal` keeps answering "did the stage move" for the callers and tests that rely on that.
 */
export function advanceIfReadyLocal(state: LeagueState): { stageMoved: boolean; progressed: boolean } {
  if (!humanGate(state) || !rosterGate(state)) return { stageMoved: false, progressed: false };
  const before = state.stage;
  const out = advanceOrTurnDay(state);
  const stageMoved = state.stage !== before;
  return { stageMoved, progressed: stageMoved || out.playedRound === true || out.playedSegment === true };
}

/**
 * The postseason's checkpoint: with every GM checked in (or the clock out),
 * the next round is played with the plans saved right now, and everybody
 * still alive checks in again for the one after. False once there is a
 * champion — then the checkpoint is the stage's own, and the league leaves.
 */
export function playNextPlayoffRound(state: LeagueState): boolean {
  if (state.stage !== "playoffs" || !state.bracket || state.bracket.champion) return false;
  clearReadinessOnline(state);
  runOrDefer(state, { kind: "playoffRound" });
  return true;
}

/**
 * A regular-season checkpoint that is not a stage change (after week 4 and after week 13): play the next block and
 * stay in the regular season. False when this block ends at the deadline or the season, which leave by stage.
 */
export function playNextSegment(state: LeagueState): boolean {
  if (!inSegmentAdvance(state, seasonShape(state))) return false;
  const seg = state.seasonSegments!;
  const from = seg.ends[seg.index]! + 1;
  const to = seg.ends[seg.index + 1]!;
  state.seasonSegments = { ends: seg.ends, index: seg.index + 1 };
  clearReadinessOnline(state);
  runOrDefer(state, { kind: "block", phase: "REG", from, to });
  return true;
}

/**
 * Applies the stage transition to a state in hand.
 *
 * Deliberately thin: the one thing it must not do is re-implement the
 * transition rules, which live in `stageMachine.ts` and are unit-tested
 * there. In-season stages are excluded because a week advances by being
 * *simulated*, not by a gate opening — see `simulateWeek`.
 */
export function advanceStage(state: LeagueState): { moved: boolean; autopiloted: string[]; playedRound?: boolean; playedSegment?: boolean } {
  if (playNextPlayoffRound(state)) return { moved: false, autopiloted: [], playedRound: true };
  if (playNextSegment(state)) return { moved: false, autopiloted: [], playedSegment: true };
  const from = state.stage;
  const t = inSeasonTransition(state);
  if (!t) return { moved: false, autopiloted: [] };
  // a draft leaves with its board full — a threshold met on an autopick, or
  // a commissioner pushing the league on, drafts the rest first
  finishDraftBoard(state);
  // and a contract window with every turn played: a forced advance forfeits nobody's re-signings
  finishContractEvent(state);
  if (t.seasonRollover) rollOverSeason(state);
  if (t.resetStats) resetSeasonStats(state);
  state.stage = t.stage;
  state.week = t.week;
  onStageEntered(state, from);
  clearReadinessOnline(state);
  return { moved: true, autopiloted: [] };
}

/**
 * What the commissioner's press does to a document at a season checkpoint, applied to a COPY, for block precomputation
 * (`prepare.ts`). The same `advanceOrTurnDay` / `advanceStage` the press runs, with every human GM checked in, so the
 * block jobs it queues (`takeBlockJobs`) are the ones the real press will queue. False when the gates would refuse a press.
 * Nothing here is written anywhere: the caller owns the copy and discards it.
 */
export function advanceAsIfEveryoneReady(state: LeagueState): boolean {
  for (const g of state.gms) if (g.isHuman && g.teamCode) state.readiness[g.id] = true;
  if (!humanGate(state) || !rosterGate(state)) return false;
  const outcome = advanceOrTurnDay(state);
  // `readyUp` carries on past the league-wide camp results the same way
  if (outcome.moved && state.stage === "trainingCampResults") advanceStage(state);
  return true;
}

/**
 * Turn the page on a season.
 *
 * The single-player `tryAdvance` does all of this and online none of it ran,
 * so a league that finished its first year would have walked into the next
 * one carrying last year's schedule, last year's records, last year's
 * injuries and no draft class — which is to say it would not have worked at
 * all. Everything here is deliberate housekeeping rather than rules, and it
 * is kept in the same order as the single-player version so the two leagues
 * age identically.
 */
/**
 * `finalizeSeason`, plus a wire line for each GM whose players' deals just
 * ran out. They used to leave without a word: a GM found a starter missing
 * from the depth chart months later, or never noticed at all.
 */
function finalizeSeasonNoting(state: LeagueState): void {
  const humans = new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
  const before = new Map<string, string>();
  for (const p of Object.values(state.players)) {
    if (!p.retired && !p.free_agent && p.contract && humans.has(p.nfl_team)) before.set(p.id, p.nfl_team);
  }
  finalizeSeason(state);
  const gone = new Map<string, { name: string; overall: number }[]>();
  for (const [id, team] of before) {
    const p = state.players[id];
    if (!p || !p.free_agent) continue;
    gone.set(team, [...(gone.get(team) ?? []), { name: `${p.name} (${posLabel(p.position)} ${p.overall})`, overall: p.overall }]);
  }
  for (const [team, list] of gone) {
    // the best of them by name; a deep roster can lose fifteen at once
    const sorted = list.sort((a, b) => b.overall - a.overall).map((x) => x.name);
    const names = sorted.length > 6 ? [...sorted.slice(0, 6), `${sorted.length - 6} more`] : sorted;
    noteEvent(state, {
      teamCode: team,
      kind: "contracts.expired",
      summary: `${TEAMS_BY_CODE[team]?.label ?? team}'s ${sorted.length === 1 ? "contract" : "contracts"} ran out: ${andList(names)}. You get the first chance to re-sign ${sorted.length === 1 ? "him" : "them"} in the off-season, before free agency.`,
    });
  }
}

function rollOverSeason(state: LeagueState): void {
  finalizeSeasonNoting(state);
  archiveSeasonGames(state, { gated: true }); // tagged with the season they were played in
  state.season += 1;
  rolloverRandomEvents(state); // last year's modifiers go, reputation fades a quarter
  state.bracket = null;
  // the deadline only opens when there isn't one — keep last year's and no
  // season after the first ever has a deadline or a midseason market
  state.tradeDeadline = null;
  state.seasonSegments = null;
  state.games = [];
  pruneReplayBook(state); // the season's replay inputs go with its games (past seasons are not replayed)
  state.draft = null;
  state.draftTargets = {};
  state.freeAgency = null;
  state.coachingHire = null;
  state.trades = [];
  state.rookieOutcomes = {};
  state.pendingGameDay = null;
  forgetSpentPicks(state, state.season); // that draft has happened
  ensureDraftPicks(state, state.season); // and two more are now tradeable
  clearInjuries(state); // an offseason outlasts any injury
  pruneFreeAgentMarket(state); // careers that stopped going anywhere end
  compactRetired(state);
  forgetOldRetirees(state); // and a save shouldn't carry them forever
  applySeasonAging(state, state.season);
  reportStaffMoves(state, "for the new season", () => fillRosterGaps(state));
  state.draftClass = sim.generateDraftClass(state.season + leagueSalt(state), state.season, draftClassTilt(state), classDnaForLeague(state.dna, state.season));
  refreshClassProfile(state);
  for (const code of Object.keys(state.teams)) {
    const team = state.teams[code]!;
    team.wins = team.losses = team.ties = 0;
    team.pointsFor = team.pointsAgainst = 0;
    team.playoffSeed = 0;
  }
  // a humans-only league plays its own round robin, reshuffled each season
  state.schedule = isHumansOnly(state)
    ? humansOnlySchedule(state)
    : sim.generateSchedule(state.season, Object.keys(state.teams));
}

/**
 * Step the clock once a week has actually been played.
 *
 * Single-player this is `finishGameDay`: the Game Day screen shows the
 * scores, the player hits continue, and the league moves to the next week or
 * out of the season entirely. Online there was no equivalent at all —
 * `simulateWeekForLeague` pushed the results and stopped. The week never
 * advanced, so the next request found the games already on file and answered
 * "that week has already been played", forever. An online league could play
 * week one and nothing else.
 *
 * Kept beside `onStageEntered` because it is the same idea from the other
 * side: that one opens a stage, this one closes a week.
 */
export function finishPlayedWeek(state: LeagueState): { stage: string; week: number } {
  const t = resolveTransition(state, { humanGmWonSuperBowl: sbWonByHuman(state) });
  if (t.stage === "playoffs" && !state.bracket) {
    // seeding is a pure reading of the standings, so the server can do it
    state.bracket = sim.seedBracket(state);
  }
  if (t.resetStats) resetSeasonStats(state);
  healOneWeek(state); // a week has passed; everyone hurt is a week closer
  const from = state.stage;
  state.stage = t.stage;
  state.week = t.week;
  // `pendingGameDay` is deliberately left alone. It is what the Game Day
  // screen renders, and clearing it here meant the server played a week and
  // then immediately threw away the only record that there was anything to
  // watch — online you got new scores in the standings and never saw a game.
  // Single-player clears it when the player hits continue; online each GM
  // reads it in their own time, so it stands until the next week replaces it.
  onStageEntered(state, from);
  clearReadinessOnline(state);
  return { stage: state.stage, week: state.week };
}

/**
 * The work a stage needs doing before anybody can play it.
 *
 * Single-player this happens lazily, on the screen: the draft room opens,
 * finds no draft, and makes one. That is fine when there is one client and it
 * owns the league. Online it meant the server advanced into the fantasy draft
 * holding no draft at all — every GM's client built its own private board
 * from its own copy of the league, and the server answered every pick with
 * "there's no draft running". The league became unplayable at exactly the
 * stage the start gate had just worked so hard to enter together.
 *
 * The server owns the league, so the server opens the stage. One draft order,
 * made once, from the state alone.
 */
/** Teams a person is running, for anything that must stop and ask. */
function humanTeamsOf(state: LeagueState): Set<string> {
  return new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
}

export function onStageEntered(state: LeagueState, from?: string): void {
  // whoever the people took, the CPU teams each have a GM (and an older league gets its GMs)
  syncAiGms(state);
  // Random events (`state/randomEvents.ts`): a checkpoint is rolled once, as its stage opens and
  // before the block it affects is simulated (`runOrDefer` below, and the worker it hands to, see
  // the state this leaves). Stored, so a retry, a duplicate request or a restart that replays this
  // entry reads the same events back. Rosters are final here: camp cuts ran when the preseason opened.
  if (from) rollEventsWithFortune(state, from, state.stage); // the checkpoint's random events, tilted by the fortune shop where there is one
  // leaving setup in a humans-only league: the league becomes the claimed
  // teams plus the fewest CPU teams that make it even (and at least four),
  // before the draft builds anyone's roster — the same step the local store
  // takes in `applyStageEntry`
  if (from === "setup" && isHumansOnly(state)) {
    formHumansOnlyLeague(state);
    // the franchises that just went had CPU GMs; they go back to the pool
    syncAiGms(state);
  }

  // job security after the season (`hotSeat.ts`): made as the stage opens;
  // a fired GM who never chose takes the worst job on offer as it closes
  if (state.stage === "offseasonHotSeat") ensureHotSeat(state, reopenedSeats(state));
  if (from === "offseasonHotSeat") {
    for (const m of placeUnemployed(state, reopenedSeats(state))) {
      noteEvent(state, {
        teamCode: m.to,
        kind: "hotseat.placed",
        summary: `${state.gms.find((g) => g.id === m.gmId)?.name ?? "A GM"} was fired by ${TEAMS_BY_CODE[m.from]?.label ?? m.from} and took over ${TEAMS_BY_CODE[m.to]?.label ?? m.to}.`,
        detail: m,
      });
    }
    recomputeTeamRatings(state);
  }

  // the offseason coaching market: candidates arrive as the window opens, and
  // it closes (humans' fallbacks, CPU hires) however the league leaves it
  if (state.stage === "coachingHiring" && from !== "coachingHiring") {
    beginCoachingHiring(state);
    runCoachingCpuTurns(state, humanTeamsOf(state));
    // a board with nobody to wait for (no coach to hire, every GM seat empty) is over on the spot
    runPendingCpuTurns(state);
  }
  if (from === "coachingHiring" || state.stage === "trainingCamp" || state.stage === "preseason") {
    if (coachingMarketOpen(state)) {
      closeCoachingMarket(state);
      recomputeTeamRatings(state);
    }
  }

  if (state.stage === "fantasyDraft" && state.draft?.mode !== "fantasy") {
    beginDraft(state, "fantasy");
  }
  if (state.stage === "offseasonDraft" && state.draft?.mode !== "rookie") {
    beginDraft(state, "rookie");
  }
  // whoever opens the board, the league plays its own teams up to the first
  // pick a person actually owes
  runAiPicks(state);

  // The timed sealed-bid windows are gone: signing is asynchronous and lives
  // on the hub, so there is no window to open here.

  // Change 3: the coaching draft opens with the stage, the same way the player
  // draft does — the board is league state and belongs to the server, not to
  // whichever client happened to load the screen first.
  if (state.stage === "coachingDraft") {
    beginCoachingDraft(state);
    runAiCoachingPicks(state, humanTeamsOf(state));
  }

  // Change 4: the market opens with the stage, and the CPU teams ahead of the
  // first human take their turns straight away.
  if (state.stage === "freeAgency" && from !== "freeAgency") {
    // Change 13: the saved event is midseason's by now, so it is cleared for
    // the same reason midseason cleared the offseason's — this is a different
    // five rounds, with an order recalculated from post-draft roster strength
    // and a pool that no longer contains the rookies who just signed.
    state.freeAgencyEvent = null;
    beginFreeAgencyEvent(state, "offseason");
    runCpuTurns(state, humanTeamsOf(state));
    // The draft class is signed (and the undrafted sent to the market) before anything can end the market. With no
    // human on the clock, `runPendingCpuTurns` below closes it on the spot and the league lands on the summary
    // stage inside this very call, where the `state.stage === "freeAgency"` check this used to wait behind never held:
    // about 320 rookies a season were never created. Both signers skip anyone already handled, so a second pass is a no-op.
    if (from === "offseasonDraftSummary") {
      reportStaffMoves(state, "— the draft picks left unsigned", () => signUnresolvedHumanPicks(state));
      signAiDraftPicks(state);
      signUndraftedAsFreeAgents(state);
    }
    // every human may have skipped it: nothing left to wait for
    runPendingCpuTurns(state);
  }

  // the off-season contract window, then re-signing: worst team first, CPU turns up to the first human's
  const contractKind = contractEventKindOf(state.stage);
  if (contractKind && from !== state.stage) {
    for (const p of beginContractEvent(state, contractKind)) {
      noteEvent(state, {
        teamCode: p.nfl_team,
        kind: "contract.holdout",
        summary: `${p.name} (${p.position}, ${TEAMS_BY_CODE[p.nfl_team]?.label ?? p.nfl_team}) is holding out for a new contract.`,
        detail: { playerId: p.id },
      });
    }
    runContractCpuTurns(state, humanTeamsOf(state));
    // a window nobody owes a turn in is over on the spot
    runPendingCpuTurns(state);
  }

  // Change 9: the same market again, halfway through the season. The old
  // event is cleared first rather than resumed — it is a different five
  // rounds with a different order and a different pool, and reusing the
  // saved one would reopen the offseason's offers.
  if (state.stage === "midseasonFreeAgency" && from !== "midseasonFreeAgency") {
    state.freeAgencyEvent = null;
    beginFreeAgencyEvent(state, "midseason");
    runCpuTurns(state, humanTeamsOf(state));
    runPendingCpuTurns(state);
  }

  // Change 4: the cap and the roster limits come back here. The CPU teams
  // sort themselves out on the way in, so a human arriving at the summary is
  // the only one with anything left to fix — and the league is never carrying
  // thirty-one illegal rosters while one person reads their signings.
  // Change 5: the CPU teams run their camps as the stage opens, so a human
  // arriving at the depth chart is the only one with anything outstanding.
  if (state.stage === "trainingCamp") {
    // a fresh camp each season — it used to open once ever, so from year two
    // every team read as having already trained
    openTrainingCamp(state, humanTeamsOf(state));
  }
  // Leaving camp with a GM who never ran theirs — the commissioner moved the
  // league on, or the GM was away — their players simply got no camp that
  // year. The staff runs it the way a CPU team's does.
  if (from === "trainingCamp" && state.trainingCamp) {
    const ran = new Set(
      [...humanTeamsOf(state)].filter((t) => state.trainingCamp!.plans[t]?.submitted),
    );
    const skipped = [...humanTeamsOf(state)].filter((t) => !ran.has(t));
    if (skipped.length > 0) {
      runCpuTrainingCamps(state, ran);
      for (const team of skipped) {
        noteEvent(state, {
          teamCode: team,
          kind: "camp.run",
          summary: `${TEAMS_BY_CODE[team]?.label ?? team}'s staff ran their training camp.`,
        });
      }
    }
  }

  // The catch-up mechanic's offer: CPU teams never receive it (§3), so there
  // is nothing to sweep here — just generate the encounter for whichever
  // human GMs are eligible, once, the moment the stage opens.
  // The league goes shopping at the two moments it would: the day the season
  // ends and the preseason depth chart — the same offers a single-player GM
  // gets (store.ts). Online never generated them, so an online GM's phone
  // only ever rang at the trade deadline.
  if ((state.stage === "offseasonRetirement" || state.stage === "offseasonDepthChart") && from !== state.stage) {
    const fresh = generateAiTradeOffers(state, state.stage === "offseasonRetirement" ? 1 : 2, 1);
    for (const offer of fresh) {
      if (!checkTrade(state, offer).ok) continue;
      if (!state.trades.some((x) => x.id === offer.id)) state.trades.push(offer);
    }
  }

  // (idempotent; on the depth chart too, for the seasons the encounter stage
  // is skipped — it is also where last season's bargains end)
  if (state.stage === "hoodedFigureEncounter" || state.stage === "offseasonDepthChart") {
    ensureHoodedFigureEncounters(state);
  }

  // the fantasy draft filled every roster and year one has no market (see
  // `resolveTransition`): the fill it queued has nothing to do
  if (from === "coachingDraftSummary" && state.stage === "trainingCamp") state.rosterFillPending = false;

  if (state.stage === "freeAgencySummary" && state.rosterFillPending) {
    reportStaffMoves(state, "after free agency", () => fillRosterGaps(state, { spareGmRosters: true }));
    state.rosterFillPending = false;
  }
  // leaving a summary the check-in didn't cover — a commissioner's force, an
  // absent GM's autopilot — the staff squares the roster up, as it does for
  // the CPU, rather than send a team into the season a guard short
  if (from === "freeAgencySummary" || from === "midseasonFreeAgencySummary") {
    for (const team of humanTeamsOf(state)) {
      if (reconciliationIssues(state, team).length === 0) continue;
      reportStaffMoves(state, "to make the roster legal", () =>
        applyRosterRepair(state, authorizeRosterRepair(state, team, from as RepairCheckpoint)),
      );
    }
  }
  if (state.stage === "freeAgencySummary" || state.stage === "midseasonFreeAgencySummary") {
    const humans = humanTeamsOf(state);
    for (const teamCode of Object.keys(state.teams)) {
      if (humans.has(teamCode)) continue;
      applyRosterRepair(state, authorizeRosterRepair(state, teamCode, state.stage as RepairCheckpoint));
    }
  }

  // before a block of games is played the staff fills any positional hole, for every team, human or
  // CPU (state/rosterRepair.ts). A GM is told afterwards; there is nothing for them to choose.
  for (const record of runRepairCheckpoint(state)) {
    if (!record.human) continue;
    noteEvent(state, {
      teamCode: record.team,
      kind: "roster.repair",
      summary: describeRepair(record),
      detail: record,
    });
  }

  // The rest mirrors the single-player `tryAdvance`, which does this work in
  // the same order. Online it was simply absent: the server set a stage field
  // and nothing else, so a league left the draft with twenty-man rosters and
  // reached the preseason unable to field a legal lineup.
  // every undrafted player opens year-one free agency; the fill waits for
  // that market to close (same as the store)
  if (from === "fantasyDraft" && state.stage === "fantasyDraftSummary") {
    openStandingMarketFromUndrafted(state);
    fitDraftedPayrolls(state);
    state.rosterFillPending = true;
  }
  // the draft summary now leads straight into free agency (Change 13): the
  // CPU classes are signed and the undrafted go to the market here, or they
  // never are — the branch below hangs off a stage the league no longer enters
  // this season's draft is over: its picks are spent (see the store)
  if (from === "offseasonDraft") {
    forgetSpentPicks(state, state.season + 1);
    // the scouting reports were for this draft's decisions; nothing reads them once the stage is left
    delete state.scouting;
  }

  // see the same note in the store: the free-agency stage is gone, so the AI's
  // draft-class signings and the roster trim hang off the depth-chart gate
  if (from === "offseasonSignings" && state.stage === "offseasonDepthChart") {
    signAiDraftPicks(state);
    reportStaffMoves(state, "for the depth chart", () => trimRosters(state));
  }
  // Change 12: retirements are applied and the draft class is built on the
  // way *into* the offseason rather than on the way out of the retirement
  // screen. The review is a review — it shows what already happened — and
  // every GM has to be shown the same set, which cannot be true if it is
  // computed when the first one leaves the screen.
  if (state.stage === "offseasonRetirement" && from !== "offseasonRetirement") {
    commitRetirements(state);
    state.draftClass ??= sim.generateDraftClass(state.season + 1 + leagueSalt(state), state.season, draftClassTilt(state), classDnaForLeague(state.dna, state.season));
    refreshClassProfile(state);
  }
  // nobody takes the field short — free agency is optional, so a team can
  // arrive here still missing a position entirely
  if (state.stage === "preseason" && from !== "preseason") campCuts(state);
  if (state.stage === "preseason") {
    reportStaffMoves(state, "before the preseason", () => fillRosterGaps(state, { lateMarket: true }));
  }

  // Change 6: the whole preseason is played here, once, before anybody sees
  // it. Everything afterwards is a reveal of what this produced — which is
  // what lets four GMs watch the same three weeks at four different speeds
  // without any of them changing the result.
  if (state.stage === "preseason" && from !== "preseason") {
    const alreadyPlayed = state.games.some((g) => g.phase === "PRE" && g.played);
    if (!alreadyPlayed) {
      runOrDefer(state, { kind: "block", phase: "PRE", from: 1, to: seasonShape(state).preseasonWeeks });
      state.reveal = emptyReveal();
    }
  }

  // Change 6: the preseason is deleted on the way into the regular season,
  // once, after every GM has committed — which is exactly here, since this
  // only runs when the stage actually moved. Change 7: weeks 1-9 are then
  // precomputed the same way the preseason was, and week 10 deliberately is
  // not; the trade deadline sits between them and has to be able to change
  // what happens after it.
  // The hooded-figure mechanic's League Developments screen now sits between
  // preseason and the regular season (it has to be shown only after preseason
  // is simulated), so `from` is "leagueDevelopments" here, not "preseason" —
  // both have to trigger this, since a league with nobody eligible for an
  // encounter still passes straight through that stage in one plain click.
  if (state.stage === "regularSeason" && (from === "preseason" || from === "leagueDevelopments")) {
    archiveSeasonGames(state, { gated: true, only: "PRE" }); // the wipe is deliberate; the games stay reachable, to those who watched them
    wipePreseason(state);
    const alreadyPlayed = state.games.some((g) => g.phase === "REG" && g.played);
    // an NFL-shaped season is played as four blocks (weeks 1-4, 5-9, 10-13, 14-18; `seasonSegments.ts`)
    const ends = segmentEndsFor(seasonShape(state));
    if (!alreadyPlayed) {
      if (ends) state.seasonSegments = { ends, index: 0 };
      runOrDefer(state, { kind: "block", phase: "REG", from: 1, to: ends ? ends[0]! : seasonShape(state).deadlineWeek });
    }
  }

  // Change 8: the deadline builds its order from the week 1-9 standings and
  // then runs itself forward until a human is on the clock. Every CPU turn in
  // the league can resolve before anyone sees the screen, which is the point
  // — a GM opens it and it is their move or it is over.
  if (state.stage === "tradeDeadline" && from !== "tradeDeadline") {
    for (const p of endHoldouts(state)) {
      noteEvent(state, {
        teamCode: p.nfl_team,
        kind: "contract.holdoutEnds",
        summary: `${p.name} ended his holdout and reported to ${TEAMS_BY_CODE[p.nfl_team]?.label ?? p.nfl_team}.`,
        detail: { playerId: p.id },
      });
    }
    beginTradeDeadline(state);
    runDeadlineTurns(state);
    // every human may have skipped it, and the CPU teams finish three rounds
    runPendingCpuTurns(state);
  }

  // Change 7's second block: weeks 10 through 18, precomputed with the
  // rosters the deadline left behind.
  if (state.stage === "regularSeason" && from === "midseasonDepthChart") {
    const alreadyPlayed = state.games.some(
      (g) => g.phase === "REG" && g.played && g.week > seasonShape(state).deadlineWeek,
    );
    if (!alreadyPlayed) {
      const seg = state.seasonSegments;
      // segmented: the block after the deadline (weeks 10-13), then 14-18 at the next checkpoint
      const at = seg ? seg.ends.indexOf(seasonShape(state).deadlineWeek) + 1 : -1;
      if (seg && at > 0 && seg.ends[at] !== undefined) {
        state.seasonSegments = { ends: seg.ends, index: at };
        runOrDefer(state, { kind: "block", phase: "REG", from: seasonShape(state).deadlineWeek + 1, to: seg.ends[at]! });
      } else {
        runOrDefer(state, {
          kind: "block",
          phase: "REG",
          from: seasonShape(state).deadlineWeek + 1,
          to: seasonShape(state).regularSeasonWeeks,
        });
      }
    }
  }

  // The season is scored the moment the playoffs end, so the end-of-season
  // screens, the score tracker and next year's roasts all have this year's
  // row to read.
  //
  // It lives here rather than beside the transition because there are two
  // ways into this stage now — a played week and a readiness gate — and it
  // was only wired to the first. A league that revealed its way to the Super
  // Bowl reached the end-of-season screens with no season on the books.
  // `finalizeSeason` already refuses to write the same year twice, so being
  // called from the shared path is free.
  if (state.stage === "endOfSeasonAnnounce") {
    finalizeSeasonNoting(state);
    // Online the announcement is the awards splash each GM sees on the way
    // to the season screen, not a gate of its own: as a stage it made every
    // GM ready up twice on the same /season-complete page ("Continue", then
    // "Ready to advance to the offseason"). Pass straight through.
    const t = resolveTransition(state, { humanGmWonSuperBowl: sbWonByHuman(state) });
    state.stage = t.stage;
    state.week = t.week;
  }

  // Change 11: the whole postseason is decided here, in one pass, for the
  // same reason the regular season is — except that a bracket has no partial
  // state worth saving. The divisional round does not exist until the wild
  // card is settled, so it is all four rounds or none.
  // The postseason is played a round at a time, each one a checkpoint: a GM
  // still alive sets their game plan for the next game, checks in, and the
  // round is simulated once everybody has (or the clock runs out) — see
  // `playNextPlayoffRound`. It used to be all four rounds here, in one pass,
  // which left a GM no say in any playoff game at all.
  if (state.stage === "playoffs" && from !== "playoffs") {
    // seeding is a pure reading of the completed standings, so the server
    // does it here rather than waiting for a screen to ask
    state.bracket ??= sim.seedBracket(state);
  }

  recomputeTeamRatings(state);
}

/**
 * The roster fill and trim run on every team, a GM's included — they are what
 * stops anyone taking the field short or over 53. They used to do it
 * silently: a GM left free agency at 45 players and found 53 at the
 * preseason, eight of them strangers, with nothing anywhere saying who or
 * why. Now each human team gets a line on the wire naming them.
 */
function reportStaffMoves(state: LeagueState, when: string, run: () => void): void {
  const humans = state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode!);
  const before = new Map(humans.map((t) => [t, rosterIds(state, t)]));
  run();
  for (const team of humans) {
    const was = before.get(team)!;
    const now = rosterIds(state, team);
    const added = [...now].filter((id) => !was.has(id)).map((id) => state.players[id]!);
    const cut = [...was].filter((id) => !now.has(id)).map((id) => state.players[id]);
    if (added.length === 0 && cut.length === 0) continue;
    const name = TEAMS_BY_CODE[team]?.label ?? team;
    const list = (ps: ({ name: string; position: string; overall: number } | undefined)[]) => {
      // best first, with the rating: five names in id order said nothing
      // about which of them would play
      const named = ps
        .filter((p): p is { name: string; position: string; overall: number } => !!p)
        .sort((a, b) => b.overall - a.overall);
      const shown = named.slice(0, 5).map((p) => `${p.name} (${posLabel(p.position)} ${p.overall})`);
      return named.length > 5 ? `${shown.join(", ")} and ${named.length - 5} more` : shown.join(", ");
    };
    const parts = [
      added.length ? `signed ${list(added)}` : "",
      // named like the signings: "released 6 players" left a GM to find out
      // from the roster which of theirs had gone
      cut.length ? `released ${cut.every(Boolean) ? list(cut) : `${cut.length} ${cut.length === 1 ? "player" : "players"}`}` : "",
    ].filter(Boolean);
    noteEvent(state, {
      teamCode: team,
      kind: "roster.staff",
      summary: `${name}'s staff ${parts.join(" and ")} ${when}.`,
    });
  }
}

function rosterIds(state: LeagueState, team: string): Set<string> {
  return new Set(
    Object.values(state.players)
      .filter((p) => p.nfl_team === team && !p.retired && !p.free_agent)
      .map((p) => p.id),
  );
}

/**
 * Online, nobody is "the viewer", so everyone starts a stage not-ready.
 *
 * The single-player version marks every GM but the one at the keyboard ready,
 * which is right for a hot seat and wrong here — it would advance a league of
 * eight the instant one person clicked.
 */
export function clearReadinessOnline(state: LeagueState): void {
  for (const g of state.gms) state.readiness[g.id] = false;
  // an AI-run team is always ready; there's nobody to wait for
  for (const g of state.gms) if (!g.isHuman || !g.teamCode) state.readiness[g.id] = true;
  // The Hooded Figure visits one losing franchise; every other GM was shown
  // "Nothing unusual this year" and still had to check in before the league
  // could reach the depth chart. They have nothing to decide, so they start
  // checked in and the league waits only on the GM with the visitor.
  if (state.stage === "hoodedFigureEncounter") {
    for (const g of state.gms) {
      if (g.isHuman && g.teamCode && !hoodedFigureEncounterFor(state, g.teamCode)) state.readiness[g.id] = true;
    }
  }
  // a GM already out of the postseason has no game to plan for
  if (state.stage === "playoffs") readyEliminated(state);
}

/**
 * Takes the turn of whoever didn't show, then advances.
 *
 * What "taking their turn" means depends on the stage. In a draft it's the
 * pick the AI would have made. Everywhere else it's simply marking them
 * ready: the stage's own automation (the roster fill, the bidding resolver)
 * already covers a team that did nothing, because that's exactly what an
 * AI-controlled team does all season.
 */
export function autopilotAbsent(state: LeagueState, by: "clock" | "commissioner" = "clock"): string[] {
  // Change 2: a checkpoint has no clock. Marking an absent GM ready is exactly
  // the thing committing was supposed to rule out — the league moving without
  // you — so the deadline no longer stands in for anybody at a stage gate.
  // The consequence is deliberate and recorded in the change log: a GM who
  // never returns ends that league. Only the draft, where a turn genuinely
  // blocks a queue, still plays for someone who is not there.
  const played: string[] = [];

  const draft = state.draft;
  if (draft && (state.stage === "fantasyDraft" || state.stage === "offseasonDraft")) {
    // only the team actually on the clock is holding anyone up
    const onTheClock = draft.pickOrder[draft.currentPickIndex];
    const gm = state.gms.find((g) => g.teamCode === onTheClock);
    if (onTheClock && gm?.isHuman) {
      const pick = planAutopicks(state)[0];
      if (pick) {
        const who =
          state.players[pick]?.name ??
          state.draftClass.find((x) => x.id === pick)?.name ??
          "the best player on their board";
        // the same path a GM's own pick takes: it runs the CPU teams after it
        // and, when this was the last pick anyone owed by hand, completes the
        // board and moves the league on. Placed directly, an absent GM's
        // last hand pick left the draft waiting for a pick nobody owed.
        try {
          decideDraftPick(state, { userId: "", leagueId: "", teamCode: onTheClock, gmId: gm.id }, pick);
          played.push(onTheClock);
          tookTurn(onTheClock, `drafted ${who}`);
        } catch (err) {
          console.error("autopilot pick refused", err);
        }
      }
    }
    // and then the league's own teams, so the clock lands on a person again —
    // not reported as anyone running out of time (every CPU pick after an
    // expired clock put "Dallas ran out of time" on the wire)
    if (state.draft && (state.stage === "fantasyDraft" || state.stage === "offseasonDraft")) runAiPicks(state);
    return played;
  }

  // The other turn-based events queue the same way the draft does: one GM
  // who went quiet on the clock held every other GM in the coaching draft,
  // the market or the deadline until the commissioner forced the whole stage
  // past — skipping everyone's turns. So an expired clock takes *that* GM's
  // turn the plain way (best-value coach, pass, decline), through the same
  // decisions their own click would run. Stage check-ins still wait.
  // a refused move is logged and skipped rather than failing the sweep's
  // transaction, which would retry — and fail — every minute
  // what the staff did, named: "their staff acted for them" left a GM coming
  // back to find out for themselves which coach or pick they'd been given
  function tookTurn(teamCode: string, did: string): void {
    noteEvent(state, {
      teamCode,
      kind: "phase.autopiloted",
      summary:
        by === "commissioner"
          ? `The commissioner had ${TEAMS_BY_CODE[teamCode]?.label ?? teamCode}'s staff take their turn: they ${did}.`
          : `${TEAMS_BY_CODE[teamCode]?.label ?? teamCode} ran out of time; their staff ${did}.`,
    });
  }
  const tryTurn = (take: () => unknown): boolean => {
    try {
      take();
      return true;
    } catch (err) {
      console.error("autopilot turn refused", err);
      return false;
    }
  };
  const actorFor = (teamCode: string) => {
    const gm = state.gms.find((g) => g.isHuman && g.teamCode === teamCode);
    return gm ? { userId: "", leagueId: "", teamCode, gmId: gm.id } : null;
  };
  // a market or deadline that already finished and never left its stage (a
  // save from before `runPendingCpuTurns` moved finished events on): move it now
  if (
    (contractEventKindOf(state.stage) && state.contractEvent?.complete) ||
    ((state.stage === "freeAgency" || state.stage === "midseasonFreeAgency") && state.freeAgencyEvent?.complete) ||
    (state.stage === "tradeDeadline" && state.tradeDeadline?.done)
  ) {
    runPendingCpuTurns(state);
    return played;
  }
  // a CPU team on the clock (a seat reopened mid-event) — nothing else prompts it
  const onClock =
    state.stage === "coachingDraft"
      ? coachingOnTheClock(state)
      : state.stage === "coachingHiring"
        ? coachingMarketOnTheClock(state)
        : state.stage === "freeAgency" || state.stage === "midseasonFreeAgency"
        ? faOnTheClock(state)
        : contractEventKindOf(state.stage)
          ? (contractOnTheClock(state) ?? null)
          : null;
  if (onClock && !actorFor(onClock)) {
    runPendingCpuTurns(state);
    return played;
  }
  // a roster turn: the staff makes the roster legal, as it would on leaving the stage, and checks the GM in
  if (RECONCILE_STAGES.has(state.stage)) {
    const on = reconciliationOnTheClock(state);
    const actor = on ? actorFor(on) : null;
    const take = () => {
      if (reconciliationIssues(state, actor!.teamCode).length > 0) {
        reportStaffMoves(state, "to make the roster legal", () =>
          applyRosterRepair(state, authorizeRosterRepair(state, actor!.teamCode, state.stage as RepairCheckpoint)),
        );
      }
      state.readiness[actor!.gmId] = true;
    };
    if (actor && tryTurn(take)) {
      played.push(actor.teamCode);
      tookTurn(actor.teamCode, "squared their roster and checked in");
    }
    return played;
  }
  // the offseason coaching market: a timed-out GM's staff takes the turn the
  // way the coaching draft's does — the best-value coach for an open job —
  // and passes when nothing is open (free agency's convention)
  if (state.stage === "coachingHiring" && state.coachingMarket?.hiring && !state.coachingMarket.hiring.complete) {
    const on = coachingMarketOnTheClock(state);
    const actor = on ? actorFor(on) : null;
    if (actor && tryTurn(() => decideCoachingMarketTurn(state, actor, { staff: true }))) {
      played.push(actor.teamCode);
      tookTurn(actor.teamCode, "took their turn in the coaching market");
    }
    return played;
  }
  if (state.stage === "coachingDraft") {
    const on = coachingOnTheClock(state);
    const actor = on ? actorFor(on) : null;
    const pick = actor ? suggestedCoachingPick(state, actor.teamCode) : null;
    if (actor && pick && tryTurn(() => decideCoachingPick(state, actor, pick.id))) {
      played.push(actor.teamCode);
      tookTurn(actor.teamCode, `hired ${pick.name}`);
    }
    return played;
  }
  if ((state.stage === "freeAgency" || state.stage === "midseasonFreeAgency") && state.freeAgencyEvent && !state.freeAgencyEvent.complete) {
    const on = faOnTheClock(state);
    const actor = on ? actorFor(on) : null;
    if (actor && tryTurn(() => decideFreeAgencyTurn(state, actor, { pass: true }))) {
      played.push(actor.teamCode);
      tookTurn(actor.teamCode, "passed on their free-agency turn");
    }
    return played;
  }
  // an absent GM's staff makes their one move (or passes): a re-signing window passed in silence would cost players
  if (contractEventKindOf(state.stage) && state.contractEvent && !state.contractEvent.complete) {
    const on = contractOnTheClock(state);
    const actor = on ? actorFor(on) : null;
    if (actor) {
      const move = staffContractMove(state, actor.teamCode) ?? ({ kind: "pass" } as const);
      if (tryTurn(() => decideContractTurn(state, actor, move))) {
        played.push(actor.teamCode);
        const name = move.kind === "pass" ? "" : (state.players[move.playerId]?.name ?? "a player");
        tookTurn(actor.teamCode, move.kind === "pass" ? "passed on their contract turn" : `made a contract move (${move.kind}: ${name})`);
      }
    }
    return played;
  }
  if (state.stage === "tradeDeadline" && state.tradeDeadline && !state.tradeDeadline.done) {
    for (const gm of state.gms) {
      if (!gm.isHuman || !gm.teamCode) continue;
      const duty = pendingFor(state, gm.teamCode);
      if (!duty) continue;
      const move = duty === "propose" ? ({ kind: "skip" } as const) : ({ kind: "deny" } as const);
      if (tryTurn(() => decideDeadlineTurn(state, actorFor(gm.teamCode)!, move))) {
        played.push(gm.teamCode);
        tookTurn(gm.teamCode, duty === "propose" ? "passed on their deadline turn" : "turned down the offer waiting on them");
      }
      break;
    }
    return played;
  }

  return played;
}

/** Leagues whose current phase has run out of time. */
export async function expiredLeagues(): Promise<string[]> {
  const rows = await pool.query<{ league_id: string }>(
    `SELECT league_id FROM league_state
      WHERE phase_ends_at IS NOT NULL AND phase_ends_at <= now()
        AND league_id NOT IN (SELECT id FROM leagues WHERE archived_at IS NOT NULL)`,
  );
  return rows.rows.map((r) => r.league_id);
}

/**
 * One pass over every league whose deadline has passed.
 *
 * Safe to run concurrently with player actions and with itself: each league
 * is handled inside the same locked transaction an action would use, and the
 * deadline is rewritten as part of that transaction, so a second sweeper
 * arriving a millisecond later finds nothing to do.
 */
export async function sweep(): Promise<{ leagueId: string; autopiloted: string[] }[]> {
  const out: { leagueId: string; autopiloted: string[] }[] = [];
  for (const leagueId of await expiredLeagues()) {
    try {
      const dueDraft = await openDueDraft(leagueId, playsSeasonBlock);
      const { result } = await withLeague(leagueId, async ({ state, league }, client) => {
        // `expiredLeagues` read the deadline BEFORE this lock. By the time we
        // hold it, another sweep (a second instance during a rolling deploy,
        // an overlapping interval, the start-up pass) or a GM's own move may
        // have handled that turn and started a new one with a fresh clock.
        // Acting on the stale reading would take the next GM's turn, so ask
        // again, under the lock, against the database's own clock (`clock_timestamp()`: `now()` is the
        // transaction's start, which a sweep that waited on the lock would read as stale).
        const due = await client.query<{ due: boolean }>(
          `SELECT phase_ends_at IS NOT NULL AND phase_ends_at <= clock_timestamp() AS due
             FROM league_state WHERE league_id = $1`,
          [leagueId],
        );
        if (!due.rows[0]?.due) {
          return {
            result: { autopiloted: [] as string[], moved: false, inSeason: false },
            state,
            unchanged: true,
          } satisfies { result: { autopiloted: string[]; moved: boolean; inSeason: boolean } } & Applied;
        }
        // Betting holds the season's checkpoint here too (betting/gate.ts): a phase timeout does not skip it. The clock restarts,
        // nothing moves, and only the commissioner's explicit skip gets past it.
        if (playsSeasonBlock(state)) {
          if (await draftHold(client, leagueId, state, dueDraft)) {
            return {
              result: { autopiloted: [] as string[], moved: false, inSeason: false },
              state,
              phaseEndsAt: deadlineFor(state, league),
              events: [],
            } satisfies { result: { autopiloted: string[]; moved: boolean; inSeason: boolean } } & Applied;
          }
        }
        const autopiloted = autopilotAbsent(state);
        // a deadline may not start a league that nobody has finished joining
        const moved =
          humanGate(state) && rosterGate(state) ? advanceOrTurnDay(state).moved : false;
        return {
          result: { autopiloted, moved, inSeason: isInSeason(state.stage) },
          state,
          // whether or not the stage moved, the clock restarts: a draft that
          // autopicked has a new team on the clock and its own fresh window
          phaseEndsAt: deadlineFor(state, league),
          // (each turn the staff took is on the wire already, saying what it was)
          events: [],
        } satisfies {
          result: { autopiloted: string[]; moved: boolean; inSeason: boolean };
        } & Applied;
      });
      out.push({ leagueId, autopiloted: result.autopiloted });

      // A game week has no stage gate to open — it advances by being played.
      // The autopilot above marked the absent GMs ready, so if the league is
      // in season and now unblocked, the week itself is what the deadline was
      // waiting on. Deliberately outside the transaction above: this takes
      // the league's lock itself, and refuses when the week is already on
      // file, so it is safe to reach here twice.
      if (result.inSeason) {
        const { simulateWeekForLeague } = await import("./simulate.js");
        await simulateWeekForLeague(leagueId).catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.error(`sweep could not play the week for ${leagueId}`, err);
          return null;
        });
      }
    } catch (err) {
      // one bad league must not stop the sweep for the rest
      // eslint-disable-next-line no-console
      console.error(`sweep failed for league ${leagueId}`, err);
    }
  }
  return out;
}

/**
 * The stage a request says it is acting on, checked at the door.
 *
 * Missing is refused as well as unknown: a request that does not say which
 * stage it was made for cannot be told apart from a stale one, and applying it
 * to whatever stage is current is how a double click or an old tab skipped a
 * stage (audit D4, D7).
 */
export function requireStage(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new ActionError("That request didn't say which stage it was for — reload the page and try again.", 400);
  }
  if (!Object.prototype.hasOwnProperty.call(STAGE_LABEL, value)) {
    throw new ActionError("That request named a stage this league doesn't have — reload the page and try again.", 400);
  }
  return value;
}

/**
 * Commissioner override: move on now, whoever is or isn't ready.
 *
 * `expectedStage` is the stage the commissioner was looking at. Under the
 * league lock it must still be the current one: a second press of the same
 * button (a double click, a retry after a dropped response, a tab a stage
 * behind) finds the league already moved and is refused instead of moving it
 * again past a stage nobody saw.
 */
export async function forceAdvance(leagueId: string, actorUserId?: string, expectedStage?: string, seenCheckpoint?: string, commissionerOnly = false, closeBetting = false): Promise<AdvanceOutcome> {
  // (opened even when the commissioner is about to close it, so the window's allowance is credited either way; but closing is the way past
  // a betting fault too, so there a draft that cannot be opened is logged and never refuses the advance)
  const due = await openDueDraft(leagueId, playsSeasonBlock).catch((err: unknown) => {
    if (!closeBetting) throw err;
    // eslint-disable-next-line no-console
    console.error(`league ${leagueId}: the betting draft could not be opened before it was closed`, err instanceof Error ? err.message : err);
    return { on: true, window: null, exempt: true };
  });
  const { result } = await withLeague(leagueId, async ({ state, league }, client) => {
    if (expectedStage !== undefined && expectedStage !== state.stage) {
      throw new ActionError(
        `The league has already moved on to ${stageName(state.stage)}, so that advance was not applied. Reload to see where things stand.`,
        409,
      );
    }
    // Inside the season a block or round leaves the stage unchanged, so a repeat of this press (its reply lost on the
    // way back) passes the stage check above and would play the next block. The commissioner's screen names the
    // checkpoint it saw, compared here under the row lock, exactly as `readyUp` does.
    if (actorUserId && COMMISSIONER_ADVANCE_STAGES.has(state.stage)) {
      if (!seenCheckpoint) throw new ActionError("This page is out of date \u2014 reload it, then advance.", 409);
      if (checkpointToken(state) !== seenCheckpoint) {
        throw new ActionError("The league has already advanced past that checkpoint \u2014 reload to see where it is now.", 409);
      }
    }
    // Betting holds ordinary advancement, the commissioner's plain force-advance included (the rule: betting/gate.ts). The ONE way
    // past it is this explicit skip (`closeBetting`): selections already made stand and nothing more is offered for the block.
    let closedBetting: string | null = null;
    if (playsSeasonBlock(state)) {
      const closing = closeBetting && !!actorUserId;
      const hold = await draftHold(client, leagueId, state, due, closing);
      if (hold && !closing) throw new ActionError(`${hold} Wait, or skip betting for this block and advance.`, 409);
      closedBetting = hold;
    }
    // leaving a free-agency summary already squares every roster up; no turn needs taking first
    const autopiloted = RECONCILE_STAGES.has(state.stage) ? [] : autopilotAbsent(state);
    const outcome = advanceStage(state);
    if (!outcome.moved && !outcome.playedRound && !outcome.playedSegment && !autopiloted.length) {
      throw new ActionError("There's nothing to advance past right now.");
    }
    return {
      result: { moved: outcome.moved, stage: state.stage, autopiloted },
      state,
      phaseEndsAt: deadlineFor(state, league),
      events: [
        {
          kind: "phase.forced",
          summary: `The commissioner moved the league on to ${stageName(state.stage)}${closedBetting ? `, ${closedBetting}` : ""}.`,
        },
      ],
    } satisfies { result: AdvanceOutcome } & Applied;
  }, actorUserId
    ? {
        actorUserId,
        commissionerOnly: commissionerOnly ? actorUserId : undefined,
        ...(commissionerOnly ? { press: { kind: "force", userId: actorUserId, stage: expectedStage, checkpoint: seenCheckpoint, closeBetting } } : {}),
      }
    : {});
  return result;
}

/**
 * The commissioner's staff turn, for the team the commissioner SAW on the clock (`expectedTeam`).
 *
 * Without that, a repeat of the press (a double click, a retry after a lost reply) lands after the first one has already
 * moved the clock to the next GM, and takes THAT GM's turn, who was never overdue and may be mid-decision. When the
 * team named is not the one that would be played, nothing is played: this throws, and the caller's transaction rolls
 * back whatever the attempt did to the state.
 */
export function takeTurnChecked(state: LeagueState, expectedTeam?: string): string[] {
  const played = autopilotAbsent(state, "commissioner");
  if (played.length === 0) throw new ActionError("No GM's turn is holding the league up right now.");
  if (expectedTeam !== undefined && played[0] !== expectedTeam) {
    throw new ActionError("The turn you were looking at has already been played \u2014 reload to see who is on the clock now.", 409);
  }
  return played;
}

/**
 * The commissioner takes the turn of the GM on the clock — exactly what their
 * expired clock would do (the pick or hire on their board, a pass, a no).
 *
 * In a draft, a market or the deadline, one GM gone quiet held everyone for
 * the length of a turn's clock, every turn; the only lever was forcing the
 * whole stage past, which skipped every other GM's turns as well.
 */
export async function takeTurnForAbsent(leagueId: string, actorUserId?: string, expectedTeam?: string, commissionerOnly = false): Promise<{ played: string[] }> {
  const { result } = await withLeague(leagueId, async ({ state, league }) => {
    if (!isTurnStage(state.stage)) throw new ActionError("Nobody is on a turn clock right now.");
    const played = takeTurnChecked(state, expectedTeam);
    // a check-in stage ends when its last turn does: nothing else would move it
    if (RECONCILE_STAGES.has(state.stage) && humanGate(state) && rosterGate(state)) advanceStage(state);
    return {
      result: { played },
      state,
      // the next team's turn starts its own clock
      phaseEndsAt: deadlineFor(state, league),
      events: [],
    } satisfies { result: { played: string[] } } & Applied;
  }, actorUserId ? { actorUserId, commissionerOnly: commissionerOnly ? actorUserId : undefined } : {});
  return result;
}

/** How long is left, for the client to show a countdown. */
export function timeLeft(loaded: LoadedLeague): number | null {
  if (!loaded.phaseEndsAt) return null;
  return Math.max(0, loaded.phaseEndsAt.getTime() - Date.now());
}

/** A stage as the screens name it, for feed text. */
export function stageName(stage: string): string {
  return (STAGE_LABEL as Record<string, string>)[stage] ?? stage;
}
