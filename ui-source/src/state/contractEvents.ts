/**
 * The two turn-based windows that open each off-season, before the rookie draft and free agency:
 *
 *  - **Contract adjustments** (`adjust`): restructures, extensions and releases, at most `CONTRACT_MOVE_LIMIT` per team.
 *  - **Re-signing** (`resign`): each team's players whose deals just ran out, one player a turn, before anybody else
 *    can bid. A player accepts a fair offer: at least `FAIR_OFFER_FRACTION` of the salary he asks for.
 *
 * Turns run worst record first, one move or pass each, like free agency. CPU turns (and a delegated or timed-out GM's)
 * run between the human ones; past the league's by-hand rounds the staff takes a GM's turns too.
 */
import type { LeagueState, Player } from "@/domain";

import { marketScale, minSalaryM } from "./capEconomy.ts";
import { type ContractMoveResult, extendContract, extensionAsk, previewRestructure, restructureContract, startHoldouts } from "./contracts.ts";
import { type ContractStructure, buildSchedule, isStructure } from "./contractStructure.ts";
import { termsProblem } from "./contractTerms.ts";
import { commitmentsOf } from "./contractValue.ts";
import { chooseStructure, cpuExtension } from "./cpuContracts.ts";
import { difficultyFor } from "./aiGms.ts";
import { outlookFor } from "./faValue.ts";
import { expectedSalary } from "./freeAgencyValues.ts";
import { eventCapReliefFor } from "./randomEvents.ts";
import { applyRelease, checkRelease, reconciliationIssues, needsConsent, STAR_OVERALL } from "./reconciliation.ts";
import { releaseCharge } from "./releaseCost.ts";
import {
  CONTRACT_MOVE_LIMIT,
  RESIGN_ROUNDS,
  draftValue,
  humanContractRounds,
  offerToContract,
} from "./rules.ts";
import { readTeamTimeline } from "./teamTimeline.ts";
import { MAX_CONTRACT_M } from "@/sim/MockSimulationService";
import { ROSTER_SIZE, ROSTER_TEMPLATE } from "@/sim/roster-template.ts";

export type ContractEventKind = "adjust" | "resign";

export const FAIR_OFFER_FRACTION = 0.96;

export interface ContractEventState {
  kind: ContractEventKind;
  season: number;
  round: number;
  /** Worst record first, fixed for the whole window. */
  order: string[];
  turnIndex: number;
  /** Teams with no more turns in this window. */
  done: string[];
  /** Human teams that handed the window to their staff. */
  delegated: string[];
  /** Moves made per team (a pass is not a move). */
  used: Record<string, number>;
  log: { teamCode: string; kind: "restructure" | "extend" | "release" | "resign"; playerId: string; round: number; salary?: number; years?: number }[];
  complete: boolean;
}

export type ContractTurnMove =
  | { kind: "pass" }
  | { kind: "restructure"; playerId: string }
  | { kind: "release"; playerId: string }
  | { kind: "extend"; playerId: string; baseSalary: number; years: number; guaranteed: number; structure?: ContractStructure }
  | { kind: "resign"; playerId: string; salary: number; years: number; structure?: ContractStructure };

const r1 = (n: number): number => Math.round(n * 10) / 10;

export function contractEventKindOf(stage: string): ContractEventKind | null {
  return stage === "offseasonContracts" ? "adjust" : stage === "offseasonResign" ? "resign" : null;
}

export function contractRounds(kind: ContractEventKind): number {
  return kind === "adjust" ? CONTRACT_MOVE_LIMIT : RESIGN_ROUNDS;
}

function winPct(t: { wins: number; losses: number; ties: number }): number {
  const n = t.wins + t.losses + t.ties;
  return n ? (t.wins + t.ties / 2) / n : 0.5;
}

/** Worst record first (then worst point difference, then code, so it is the same on every client). */
export function contractOrder(s: LeagueState): string[] {
  return Object.keys(s.teams).sort((a, b) => {
    const x = s.teams[a]!;
    const y = s.teams[b]!;
    return winPct(x) - winPct(y) || x.pointsFor - x.pointsAgainst - (y.pointsFor - y.pointsAgainst) || a.localeCompare(b);
  });
}

/**
 * Opens a window. The adjustments window is also the one time holdouts begin (`startHoldouts`): the underpaid stars say
 * so as it opens, and it is where a GM pays them. Returns them, for the news feed.
 */
export function beginContractEvent(s: LeagueState, kind: ContractEventKind): Player[] {
  if (s.contractEvent && s.contractEvent.kind === kind && s.contractEvent.season === s.season) return [];
  s.contractEvent = { kind, season: s.season, round: 1, order: contractOrder(s), turnIndex: 0, done: [], delegated: [], used: {}, log: [], complete: false };
  return kind === "adjust" ? startHoldouts(s, new Set(s.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode))) : [];
}

export function contractOnTheClock(s: LeagueState): string | undefined {
  const e = s.contractEvent;
  return !e || e.complete ? undefined : e.order[e.turnIndex];
}

/** Names the turn a move was made for, so a repeat of a press cannot spend a later turn. */
export function contractTurnToken(s: LeagueState): string {
  const e = s.contractEvent;
  return e ? `c.${e.kind}.${e.season}.${e.round}.${e.turnIndex}` : "";
}

/** The players whose deals with this team just ran out and who have not signed anywhere. */
export function expiredPlayersOf(s: LeagueState, teamCode: string): Player[] {
  return Object.values(s.players).filter((p) => isExpiredOf(s, p, teamCode));
}

const isExpiredOf = (s: LeagueState, p: Player, teamCode: string): boolean =>
  p.free_agent && !p.retired && p.expired_from === teamCode && p.expired_season === s.season;

/** What he asks to come back: the same number an extension is quoted at. */
export function resignAsk(s: LeagueState, p: Player): { salary: number; years: number } {
  const ask = extensionAsk(p, marketScale(s));
  return { salary: ask.baseSalary, years: ask.years };
}

/** The team's players, its squad and its expired men, read once per sweep. */
interface Index {
  roster: Map<string, Player[]>;
  squad: Map<string, Player[]>;
  expired: Map<string, Player[]>;
  timeline: Map<string, number> | null;
}

function indexOf(s: LeagueState): Index {
  const idx: Index = { roster: new Map(), squad: new Map(), expired: new Map(), timeline: null };
  const add = (m: Map<string, Player[]>, k: string, p: Player) => {
    const l = m.get(k);
    if (l) l.push(p);
    else m.set(k, [p]);
  };
  for (const p of Object.values(s.players)) {
    if (p.retired) continue;
    if (p.free_agent) {
      if (p.expired_season === s.season && p.expired_from) add(idx.expired, p.expired_from, p);
    } else if (p.nfl_team.startsWith("PS:")) add(idx.squad, p.nfl_team.slice(3), p);
    else add(idx.roster, p.nfl_team, p);
  }
  return idx;
}

function usedCap(s: LeagueState, idx: Index, teamCode: string): number {
  let n = s.teams[teamCode]?.cap.dead ?? 0;
  for (const p of idx.roster.get(teamCode) ?? []) n += p.contract?.cap_hit_by_year[0] ?? 0;
  for (const p of idx.squad.get(teamCode) ?? []) n += p.contract?.cap_hit_by_year[0] ?? 0;
  return r1(n - eventCapReliefFor(s, teamCode));
}

/** The first year's cap hit of a re-signing on these terms. */
function firstHit(s: LeagueState, salary: number, years: number, structure?: ContractStructure): number {
  return structure && years >= 2 ? buildSchedule({ salary, years, structure, minSalary: minSalaryM(s) }).cap_hit_by_year[0]! : salary;
}

/** Whether this team may re-sign him on these terms. */
export function checkResign(
  s: LeagueState,
  teamCode: string,
  playerId: string,
  salary: number,
  years: number,
  structure?: ContractStructure,
  idx: Index = indexOf(s),
): ContractMoveResult {
  const p = s.players[playerId];
  const team = s.teams[teamCode];
  if (!p || !team) return { ok: false, reason: "No such player." };
  if (!isExpiredOf(s, p, teamCode)) return { ok: false, reason: "He isn't one of your expiring players." };
  const max = r1(MAX_CONTRACT_M * marketScale(s));
  const problem = termsProblem({ salary, years }, Math.max(max, resignAsk(s, p).salary));
  if (problem) return { ok: false, reason: problem };
  if (!Number.isInteger(years) || years < 1 || years > 5) return { ok: false, reason: "A deal runs one to five whole years." };
  if (structure !== undefined && !isStructure(structure)) return { ok: false, reason: "Unknown contract structure." };
  const ask = resignAsk(s, p);
  if (salary < ask.salary * FAIR_OFFER_FRACTION) {
    return { ok: false, reason: `He turned it down. ${p.name} is asking about $${ask.salary.toFixed(1)}M a year.` };
  }
  if ((idx.roster.get(teamCode)?.length ?? 0) >= ROSTER_SIZE) return { ok: false, reason: `Your roster already has ${ROSTER_SIZE} players.` };
  const over = r1(usedCap(s, idx, teamCode) + firstHit(s, salary, years, structure) - team.cap.total);
  if (over > 0) return { ok: false, reason: `That would put you $${over.toFixed(1)}M over the cap.` };
  return { ok: true };
}

function signBack(s: LeagueState, teamCode: string, p: Player, salary: number, years: number, structure?: ContractStructure): void {
  p.free_agent = false;
  p.nfl_team = teamCode;
  p.contract = offerToContract(
    {
      teamCode,
      baseSalary: salary,
      years,
      signingBonus: 0,
      guaranteed: r1(salary * years * 0.45),
      ...(structure && years >= 2 ? { structure } : {}),
    },
    minSalaryM(s),
  );
  delete p.expired_from;
  delete p.expired_season;
  s.standingFreeAgents = s.standingFreeAgents.filter((id) => id !== p.id);
}

/** Make one move for a team (no turn bookkeeping). Mutates only when it succeeds. */
function perform(s: LeagueState, idx: Index, teamCode: string, move: Exclude<ContractTurnMove, { kind: "pass" }>): ContractMoveResult {
  const p = s.players[move.playerId];
  const team = s.teams[teamCode];
  if (!p || !team) return { ok: false, reason: "No such player." };
  let out: ContractMoveResult;
  if (move.kind === "resign") {
    out = checkResign(s, teamCode, p.id, move.salary, move.years, move.structure, idx);
    if (!out.ok) return out;
    signBack(s, teamCode, p, move.salary, move.years, move.structure);
    idx.expired.set(teamCode, (idx.expired.get(teamCode) ?? []).filter((x) => x.id !== p.id));
    idx.roster.set(teamCode, [...(idx.roster.get(teamCode) ?? []), p]);
  } else {
    if (p.retired || p.free_agent || (p.nfl_team !== teamCode && p.nfl_team !== `PS:${teamCode}`)) return { ok: false, reason: "He isn't yours." };
    if (move.kind === "restructure") out = restructureContract(p, s.season, minSalaryM(s));
    else if (move.kind === "extend") out = extendContract(s, p, move);
    else {
      if (p.nfl_team !== teamCode) return { ok: false, reason: "He isn't on your roster." };
      out = checkRelease(s, teamCode, p.id);
      if (out.ok) {
        applyRelease(s, teamCode, p.id);
        idx.roster.set(teamCode, (idx.roster.get(teamCode) ?? []).filter((x) => x.id !== p.id));
      }
    }
    if (!out.ok) return out;
  }
  team.cap.used = usedCap(s, idx, teamCode);
  return out;
}

function record(s: LeagueState, teamCode: string, move: Exclude<ContractTurnMove, { kind: "pass" }>): void {
  const e = s.contractEvent!;
  e.used[teamCode] = (e.used[teamCode] ?? 0) + 1;
  e.log.push({
    teamCode,
    kind: move.kind,
    playerId: move.playerId,
    round: e.round,
    ...(move.kind === "resign" ? { salary: move.salary, years: move.years } : {}),
  });
}

function hasOptions(s: LeagueState, idx: Index, teamCode: string): boolean {
  const e = s.contractEvent!;
  return e.kind === "resign" ? (idx.expired.get(teamCode)?.length ?? 0) > 0 : (e.used[teamCode] ?? 0) < CONTRACT_MOVE_LIMIT;
}

function markDone(e: ContractEventState, teamCode: string): void {
  if (!e.done.includes(teamCode)) e.done.push(teamCode);
}

function advance(s: LeagueState): void {
  const e = s.contractEvent!;
  e.turnIndex += 1;
  if (e.turnIndex >= e.order.length) {
    e.turnIndex = 0;
    e.round += 1;
  }
  if (e.round > contractRounds(e.kind) || e.order.every((t) => e.done.includes(t))) e.complete = true;
}

/** A GM's turn: one move, or a pass. */
export function takeContractTurn(s: LeagueState, teamCode: string, move: ContractTurnMove): ContractMoveResult {
  const e = s.contractEvent;
  if (!e || e.complete || contractEventKindOf(s.stage) !== e.kind) return { ok: false, reason: "This window isn't open." };
  if (contractOnTheClock(s) !== teamCode) return { ok: false, reason: "It isn't your turn." };
  let out: ContractMoveResult = { ok: true };
  const idx = indexOf(s);
  if (move.kind !== "pass") {
    if ((move.kind === "resign") !== (e.kind === "resign")) return { ok: false, reason: "That move belongs to the other window." };
    if (e.kind === "adjust" && (e.used[teamCode] ?? 0) >= CONTRACT_MOVE_LIMIT) return { ok: false, reason: `You have made all ${CONTRACT_MOVE_LIMIT} of your contract moves.` };
    out = perform(s, idx, teamCode, move);
    if (!out.ok) return out;
    record(s, teamCode, move);
    if (!hasOptions(s, idx, teamCode)) markDone(e, teamCode);
  }
  advance(s);
  return out;
}

/**
 * The expiring players a GM would lose by closing the re-signing window now: everybody the staff would want back, and
 * anyone rated `STAR_OVERALL` or better. Best first. Empty outside that window.
 */
export function walkingAway(s: LeagueState, teamCode: string): Player[] {
  if (s.contractEvent?.kind !== "resign" || s.contractEvent.complete) return [];
  const roster = Object.values(s.players).filter((p) => p.nfl_team === teamCode && !p.retired && !p.free_agent);
  return expiredPlayersOf(s, teamCode)
    .filter((p) => p.overall >= STAR_OVERALL || wantsBack(p, roster))
    .sort((a, b) => b.overall - a.overall || a.id.localeCompare(b.id));
}

/**
 * A GM is finished with this window, or hands the rest of it to their staff. Either may be done off turn.
 *
 * Finishing the re-signing window gives up every player not yet re-signed, so while `walkingAway` is not empty it takes
 * an explicit `letWalk`. One press used to do it, from the same button that had just closed the adjustments window.
 */
export function leaveContractEvent(s: LeagueState, teamCode: string, how: "finish" | "delegate", letWalk = false): ContractMoveResult {
  const e = s.contractEvent;
  if (!e || e.complete || contractEventKindOf(s.stage) !== e.kind) return { ok: false, reason: "This window isn't open." };
  if (!e.order.includes(teamCode)) return { ok: false, reason: "You don't have a team." };
  if (e.done.includes(teamCode)) return { ok: true };
  if (how === "delegate") {
    if (!e.delegated.includes(teamCode)) e.delegated.push(teamCode);
  } else {
    const walking = letWalk === true ? [] : walkingAway(s, teamCode);
    if (walking.length > 0) {
      const names = walking.slice(0, 5).map((p) => `${p.name} (${p.overall})`).join(", ");
      const more = walking.length > 5 ? ` and ${walking.length - 5} more` : "";
      return { ok: false, reason: `You haven't re-signed ${names}${more}. Finishing lets them walk: confirm that, or hand the window to your staff.` };
    }
    markDone(e, teamCode);
    if (contractOnTheClock(s) === teamCode) advance(s);
    else if (e.order.every((t) => e.done.includes(t))) e.complete = true;
  }
  return { ok: true };
}

// ---- the front office ------------------------------------------------------

const starterCount = (position: string): number => ROSTER_TEMPLATE.find((r) => r.pos === position)?.starters ?? 0;

/** Whether a front office wants him back, given who else it has at his position. */
export function wantsBack(p: Player, roster: readonly Player[]): boolean {
  const better = roster.filter((x) => x.position === p.position && x.overall > p.overall).length;
  const starters = starterCount(p.position);
  if (p.overall >= 85) return p.age <= 36;
  if (p.overall >= 78) return better < starters + 1 && p.age <= 33;
  if (p.overall >= 70) return better < starters ? p.age <= 31 : better < starters + 1 && p.age <= 27;
  return p.overall >= 64 && p.age <= 26 && better < starters + 1;
}

/** Cap room a CPU club keeps back from re-signing: minimum deals for its empty spots, and for all but its stars, its draft class. */
function reserveFor(s: LeagueState, idx: Index, teamCode: string, p: Player): number {
  const empty = Math.max(0, 47 - (idx.roster.get(teamCode)?.length ?? 0) - 1);
  return empty * minSalaryM(s) + (p.overall >= 85 ? 0 : 8 * marketScale(s));
}

/** The next deal the staff would sign, or null when there is nobody left it wants and can fit. */
function staffResign(s: LeagueState, idx: Index, teamCode: string): Extract<ContractTurnMove, { kind: "resign" }> | null {
  const team = s.teams[teamCode]!;
  const roster = idx.roster.get(teamCode) ?? [];
  if (roster.length >= ROSTER_SIZE) return null;
  const wanted = (idx.expired.get(teamCode) ?? [])
    .filter((p) => wantsBack(p, roster))
    .sort((a, b) => draftValue(b.overall, b.position) - draftValue(a.overall, a.position));
  if (wanted.length === 0) return null;
  const room = team.cap.total - usedCap(s, idx, teamCode);
  const owed = commitmentsOf(roster).get(teamCode) ?? [];
  idx.timeline ??= readTeamTimeline(s);
  const difficulty = difficultyFor(s, teamCode);
  const outlook = outlookFor(idx.timeline.get(teamCode), difficulty.longTermWeight);
  for (const p of wanted) {
    const asked = extensionAsk(p, marketScale(s));
    // the same evaluator an extension uses reads how long the deal is worth running
    const terms = cpuExtension(s, teamCode, p, asked, difficulty.longTermWeight, {
      commitments: owed,
      horizon: outlook?.horizon,
      growthYears: 0,
      skip: 0,
    });
    // the market would not pay for his later years: a good player is still kept at his ask
    const deal = terms ?? (p.overall >= 80 ? asked : null);
    if (!deal) continue;
    const spare = room - reserveFor(s, idx, teamCode, p);
    let structure = chooseStructure(s, teamCode, p, deal.baseSalary, deal.years);
    // a player who only fits with a low first year is still kept, when every later year can carry him
    if (firstHit(s, deal.baseSalary, deal.years, structure) > spare && deal.years >= 2) {
      const hits = buildSchedule({ salary: deal.baseSalary, years: deal.years, structure: "backloaded", minSalary: minSalaryM(s) }).cap_hit_by_year;
      if (p.overall >= 80 && p.age <= 31 && hits.every((h, t) => t === 0 || (owed[t] ?? 0) + h <= team.cap.total * 0.97)) structure = "backloaded";
    }
    if (firstHit(s, deal.baseSalary, deal.years, structure) > spare) continue;
    return { kind: "resign", playerId: p.id, salary: deal.baseSalary, years: deal.years, ...(structure ? { structure } : {}) };
  }
  return null;
}

/**
 * The next contract move the staff would make: only what it takes to fit the expiring players worth keeping (and to
 * get under the cap). An overpriced backup is released first; otherwise the biggest restructure that the later years
 * can carry. Null when there is room enough already.
 */
function staffAdjust(s: LeagueState, idx: Index, teamCode: string): Exclude<ContractTurnMove, { kind: "pass" | "resign" }> | null {
  const team = s.teams[teamCode]!;
  const roster = idx.roster.get(teamCode) ?? [];
  const scale = marketScale(s);
  const minSalary = minSalaryM(s);
  const keep = (idx.expired.get(teamCode) ?? []).filter((p) => p.overall >= 78 && wantsBack(p, roster));
  const bill = keep.reduce((n, p) => n + resignAsk(s, p).salary, 0);
  const spots = Math.max(0, 47 - roster.length - keep.length);
  const need = bill + (keep.length ? spots * minSalary + 8 * scale : 0) - (team.cap.total - usedCap(s, idx, teamCode));
  if (need <= 0) return null;

  let cut: { p: Player; saves: number } | null = null;
  for (const p of roster) {
    const hit = p.contract?.cap_hit_by_year[0] ?? 0;
    const saves = hit - releaseCharge(p).now;
    if (saves < 1.5 * scale || p.overall >= 82 || needsConsent(s, teamCode, p) || hit < expectedSalary(p, scale) * 1.35) continue;
    if (roster.filter((x) => x.position === p.position).length <= starterCount(p.position)) continue;
    if (!checkRelease(s, teamCode, p.id).ok) continue;
    if (!cut || saves > cut.saves) cut = { p, saves };
  }
  if (cut) return { kind: "release", playerId: cut.p.id };

  const owed = commitmentsOf(roster).get(teamCode) ?? [];
  let best: { p: Player; freed: number } | null = null;
  for (const p of roster) {
    if (p.overall < 75 || p.age > 31) continue;
    const check = previewRestructure(p, s.season, minSalary);
    if (!check.ok || (check.freed ?? 0) < 1 * scale) continue;
    // pushed money must fit under the cap where it lands
    const perYear = (check.freed ?? 0) / Math.max(1, (p.contract?.years_remaining ?? 2) - 1);
    let fits = true;
    for (let t = 1; t < (p.contract?.years_remaining ?? 0); t++) if ((owed[t] ?? 0) + perYear > team.cap.total * 0.93) fits = false;
    if (fits && (!best || check.freed! > best.freed)) best = { p, freed: check.freed! };
  }
  return best ? { kind: "restructure", playerId: best.p.id } : null;
}

/** What this team's staff would do with its turn, without doing it (null: it is finished). */
export function staffContractMove(s: LeagueState, teamCode: string, idx: Index = indexOf(s)): Exclude<ContractTurnMove, { kind: "pass" }> | null {
  const e = s.contractEvent;
  if (!e || !s.teams[teamCode] || !hasOptions(s, idx, teamCode)) return null;
  return e.kind === "resign" ? staffResign(s, idx, teamCode) : staffAdjust(s, idx, teamCode);
}

/**
 * Play every turn that is not a person's: CPU teams, delegated GMs, and every GM once the by-hand rounds are over.
 * Stops at the first turn somebody owes.
 */
export function runContractCpuTurns(s: LeagueState, humanTeams: Set<string>): number {
  const e = s.contractEvent;
  if (!e || e.complete) return 0;
  const idx = indexOf(s);
  const byHand = humanContractRounds(s.config, e.kind);
  let acted = 0;
  for (let guard = 0; !e.complete && guard <= contractRounds(e.kind) * e.order.length; guard++) {
    const team = contractOnTheClock(s);
    if (!team) break;
    if (!e.done.includes(team)) {
      if (!hasOptions(s, idx, team)) markDone(e, team);
      else if (humanTeams.has(team) && !e.delegated.includes(team) && (byHand === null || e.round <= byHand)) break;
      else {
        const move = staffContractMove(s, team, idx);
        if (move && perform(s, idx, team, move).ok) {
          record(s, team, move);
          acted++;
          if (!hasOptions(s, idx, team)) markDone(e, team);
        } else markDone(e, team);
      }
    }
    advance(s);
  }
  return acted;
}

/** The window is being left early (the commissioner moved the league on): every remaining turn is played by the staffs. */
export function finishContractEvent(s: LeagueState): void {
  if (contractEventKindOf(s.stage) && s.contractEvent && !s.contractEvent.complete) runContractCpuTurns(s, new Set());
}

// ---- outside the window ----------------------------------------------------

/** The stages where the league asks a GM to get legal, so cuts and restructures are open. */
const RECONCILIATION_STAGES = new Set(["freeAgencySummary", "midseasonFreeAgencySummary"]);
/** From the first preseason game to the Super Bowl. */
const IN_SEASON = new Set(["preseason", "regularSeason", "tradeDeadline", "tradeDeadlineSummary", "midseasonFreeAgency", "midseasonFreeAgencySummary", "midseasonDepthChart", "playoffs"]);

/**
 * Whether a contract move may be made away from the contract window. No contract is reworked in season: extensions
 * (only to end a holdout) and restructures are off-season moves. Releases stay open when the rules require one (a
 * reconciliation stage, or a team over the cap or the roster limit), as restructures do in the off-season.
 */
export function checkOutOfWindowMove(
  s: LeagueState,
  teamCode: string,
  p: Player,
  kind: "restructure" | "extend" | "release",
): ContractMoveResult {
  const inSeason = IN_SEASON.has(s.stage);
  if (kind !== "release" && inSeason) return { ok: false, reason: "Contracts can't be changed during the season; use the off-season contract window." };
  if (kind === "extend") {
    return p.holdout === teamCode
      ? { ok: true }
      : { ok: false, reason: "Extensions are made in the contract window at the start of each off-season." };
  }
  if (RECONCILIATION_STAGES.has(s.stage) || reconciliationIssues(s, teamCode).some((i) => i.kind !== "position")) return { ok: true };
  return {
    ok: false,
    reason: `${kind === "release" ? "Releases" : "Restructures"} are made in the contract window at the start of each off-season, or when you are over the cap or the roster limit.`,
  };
}
