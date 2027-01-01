import { appendFileSync } from "node:fs";

import type { LeagueConfig, LeagueState, Player } from "@/domain";
import { bracketRounds } from "@/domain";
import { marketScale } from "@/state/capEconomy.ts";
import { contractOnTheClock, contractTurnToken } from "@/state/contractEvents.ts";
import { availableCoaches, coachingOnTheClock, vacantRoles } from "@/state/coachingDraft.ts";
import { coachingMarketOnTheClock, coachingTurnToken } from "@/state/coachingMarket.ts";
import { extensionAsk } from "@/state/contracts.ts";
import { chooseFaMove, freeAgencyTurnToken, offerRoomFor, onTheClock as faOnTheClock } from "@/state/freeAgencyEvent.ts";
import { hoodedFigureEncounterFor } from "@/state/hoodedFigure.ts";
import { awaitingNewJob } from "@/state/hotSeat.ts";
import { reconciliationIssues, positionalMinimums } from "@/state/reconciliation.ts";
import { currentBlock } from "@/state/revealBlocks.ts";
import { releaseCharge } from "@/state/releaseCost.ts";
import { revealedRounds } from "@/state/reveal.ts";
import { bestAvailable } from "@/state/rules.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";
import { deadlineTurnToken, pendingFor, staffDeadlineMove } from "@/state/tradeDeadline.ts";

import { ActionError } from "../../src/db.js";
import * as d from "../../src/decide.js";
import { advanceStage, autopilotAbsent, readyUpLocal } from "../../src/phases.js";
import { checkRosters, checkState, checkStep, DevelopmentLedger, emptyFlow, readBooks, type Flow, type Violation } from "./lifecycle-audit.js";

/**
 * Plays a league, season after season, the way its screens do: every GM's own moves through the server's decisions, the
 * league moving only on a check-in, and the server's own engine playing every block. After every single step the books
 * are audited (`lifecycle-audit.ts`). The policy below is written once and runs over a `Table`: the state in memory, or
 * a league in Postgres.
 */
export type Actor = d.Actor;
/** One request a GM can make, named as `online/src/decide.ts` names it. */
export type Move =
  | { do: "draft"; id: string }
  | { do: "coach"; id: string }
  | { do: "market"; move: Parameters<typeof d.decideCoachingMarketTurn>[2] }
  | { do: "fa"; move: Parameters<typeof d.decideFreeAgencyTurn>[2] }
  | { do: "deadline"; move: Parameters<typeof d.decideDeadlineTurn>[2] }
  | { do: "camp"; plan: Parameters<typeof d.decideTrainingCamp>[2] }
  | { do: "figure"; payment: number }
  | { do: "reveal"; through: number }
  | { do: "round" }
  | { do: "step"; step: string }
  | { do: "rookie"; id: string; released: boolean }
  | { do: "contract"; id: string; move: d.ContractMove }
  | { do: "window"; move: Parameters<typeof d.decideContractTurn>[2] }
  | { do: "release"; id: string }
  | { do: "staffFix" }
  | { do: "job"; team: string };

export interface Table {
  state(): LeagueState;
  /** throws `ActionError` when the server refuses */
  move(actor: Actor, move: Move): Promise<void>;
  /** everyone checks in (or the commissioner presses, in the season) */
  ready(actors: Actor[]): Promise<void>;
  /** the commissioner moves the league on past somebody who cannot check in (`forceAdvance`) */
  force(): Promise<void>;
}

export function decideMove(s: LeagueState, a: Actor, m: Move): void {
  switch (m.do) {
    case "draft": return void d.decideDraftPick(s, a, m.id);
    case "coach": return void d.decideCoachingPick(s, a, m.id);
    case "market": return void d.decideCoachingMarketTurn(s, a, m.move);
    case "fa": return void d.decideFreeAgencyTurn(s, a, m.move);
    case "deadline": return void d.decideDeadlineTurn(s, a, m.move);
    case "camp": return void d.decideTrainingCamp(s, a, m.plan);
    case "figure": return void d.decideHoodedFigurePayment(s, a, m.payment);
    case "reveal": return void d.decideReveal(s, a, m.through);
    case "round": return void d.decideRevealRound(s, a);
    case "step": return void d.decideStep(s, a, m.step);
    case "rookie": return void d.decideRookieOutcome(s, a, m.id, m.released);
    case "contract": return void d.decideContractMove(s, a, m.id, m.move);
    case "window": return void d.decideContractTurn(s, a, m.move);
    case "release": return void d.decideRelease(s, a, m.id);
    case "staffFix": return void d.decideStaffFix(s, a);
    case "job": return void d.decideChooseJob(s, a, m.team);
  }
}

/** The league in memory: the same decisions the server runs under its lock, and `readyUp`'s own rule for a check-in. */
export function memoryTable(s: LeagueState): Table {
  return {
    state: () => s,
    move: async (a, m) => decideMove(s, a, m),
    ready: async (actors) => {
      if (s.stage === "freeAgencySummary" || s.stage === "midseasonFreeAgencySummary")
        for (const a of actors) if (reconciliationIssues(s, a.teamCode).length > 0) throw new ActionError(`${a.teamCode}'s roster isn't legal yet`);
      for (const a of actors) s.readiness[a.gmId] = true;
      readyUpLocal(s);
    },
    force: async () => {
      autopilotAbsent(s);
      advanceStage(s);
    },
  };
}

export interface LeagueSpec {
  name: string;
  seed: number;
  seasons: number;
  humans: string[];
  /** GMs, by place in `humans`, who only ever check in, pass and take the default */
  passive?: number[];
  /** bid without looking at the cap, which the market allows */
  reckless?: boolean;
  config?: Partial<LeagueConfig>;
  /** full audit log, one JSON object a line */
  log?: string;
}

export function seatedLeague(spec: LeagueSpec): LeagueState {
  const s = createLeague(spec.seed, { ...DEFAULT_CONFIG, ...spec.config, humanGmCount: spec.humans.length });
  for (const g of s.gms) {
    g.teamCode = "";
    g.isHuman = false;
  }
  for (const t of Object.values(s.teams)) t.controlledBy = { kind: "ai" };
  spec.humans.forEach((code, i) => {
    const g = s.gms[i]!;
    g.teamCode = code;
    g.isHuman = true;
    s.teams[code]!.controlledBy = { kind: "human", gmId: g.id };
  });
  s.stage = "setup";
  return s;
}

export interface SeasonRow {
  season: number;
  seconds: number;
  champion: string | null;
  bytes: number;
  archiveGames: number;
  archiveSeasons: number;
  archivePreseasons: number;
  players: number;
  rostered: number;
  deadM: number;
  flow: Flow;
}
export interface Report {
  spec: LeagueSpec;
  steps: number;
  violations: Violation[];
  /**
   * Known shapes worth counting that break no rule of the game as written: a team at 54 or 55 when men come off
   * injured reserve, a club its own dead money keeps over the cap, a 0-rated stand-in where the cap cannot hold a real one,
   * a position short only because its men went on injured reserve inside a block
   */
  watch: Violation[];
  /** a GM who could not check in at a free-agency summary by any move open to him; the commissioner had to force the league on */
  deadEnds: string[];
  /** what the GMs asked for and were given or refused, `kind.verb` */
  done: Record<string, number>;
  refused: Record<string, number>;
  seasons: SeasonRow[];
  fired: string[];
  /** playoff checkpoints where every human was already checked in before anybody pressed (issue #132) */
  readyWithoutAPress: number;
  stages: string[];
}

const CONTRACT_STAGES = new Set(["freeAgencySummary", "trainingCampResults", "offseasonDepthChart", "midseasonFreeAgencySummary", "offseasonHotSeat", "offseasonDraftSummary"]);
const PLAYING = new Set(["preseason", "regularSeason", "playoffs", "midseasonDepthChart"]);
/** What letting him go opens this year: his hit less this year's share of what the release costs. */
const roomFrom = (p: Player): number => (p.contract!.cap_hit_by_year[0] ?? 0) - releaseCharge(p).now;
const STRUCTURES = ["even", "backloaded", "frontloaded"] as const;

export async function playLeague(spec: LeagueSpec, table: Table, hooks: { afterStep?: (s: LeagueState, where: string) => Promise<void> | void } = {}): Promise<Report> {
  const report: Report = { spec, steps: 0, violations: [], watch: [], deadEnds: [], done: {}, refused: {}, seasons: [], fired: [], readyWithoutAPress: 0, stages: [] };
  const development = new DevelopmentLedger();
  let flow = emptyFlow();
  const lineup = positionalMinimums();
  const note = (vs: Violation[]): void => {
    report.violations.push(...vs);
    if (spec.log && vs.length) appendFileSync(spec.log, vs.map((v) => JSON.stringify({ league: spec.name, ...v }) + "\n").join(""));
  };
  const humans = (): Actor[] => {
    const s = table.state();
    return s.gms.filter((g) => g.isHuman && g.teamCode).map((g) => ({ leagueId: "t", gmId: g.id, teamCode: g.teamCode, userId: `u-${g.id}` }));
  };
  const seatOf = (team: string | null | undefined): Actor | null => humans().find((a) => a.teamCode === team) ?? null;
  const placeOf = (a: Actor): number => table.state().gms.filter((g) => g.isHuman && g.teamCode).findIndex((g) => g.id === a.gmId);
  const passive = (a: Actor): boolean => (spec.passive ?? []).includes(placeOf(a));

  const step = async (label: string, run: () => Promise<void>, paid: Record<string, number> = {}): Promise<boolean> => {
    const was = table.state();
    const before = readBooks(was);
    const where = `${was.season} ${was.stage}${was.stage === "regularSeason" ? ` w${was.week}` : ""} ${label}`;
    let ok = true;
    try {
      await run();
    } catch (err) {
      ok = false;
      if (!(err instanceof ActionError)) note([{ code: "exception", where, detail: err instanceof Error ? (err.stack ?? err.message) : String(err) }]);
      const key = `${label.split(" ")[0]}: ${err instanceof Error ? err.message.replace(/[0-9.$]+/g, "#").slice(0, 90) : "?"}`;
      report.refused[key] = (report.refused[key] ?? 0) + 1;
    }
    const s = table.state();
    report.steps++;
    if (ok) report.done[label.split(" ")[0]!] = (report.done[label.split(" ")[0]!] ?? 0) + 1;
    // no team owns anybody, on terms that count, until the league has formed and the first draft has been held
    const formed = before.stage === "setup" || before.stage === "fantasyDraft";
    if (!formed) note(checkStep(before, s, where, flow, ok ? paid : {}));
    note(checkState(s, where));
    if (!formed) note(development.note(before, s, where, label.startsWith("figure")));
    if (s.stage !== before.stage) {
      report.stages.push(s.stage);
      if (PLAYING.has(s.stage)) {
        const found = checkRosters(s, lineup, `${where} -> ${s.stage}`);
        const known = (v: Violation): boolean => (v.code.startsWith("roster-size") && / 5[45] active/.test(v.detail)) || v.code.startsWith("over-cap") || v.code.startsWith("placeholder") || v.code.startsWith("position-hurt");
        report.watch.push(...found.filter(known));
        note(found.filter((v) => !known(v)));
      }
    }
    await hooks.afterStep?.(s, where);
    return ok;
  };
  const move = (a: Actor, m: Move, label: string, paid?: Record<string, number>): Promise<boolean> => step(`${label} ${a.teamCode}`, () => table.move(a, m), paid);

  const mine = (team: string): Player[] => Object.values(table.state().players).filter((p) => p.nfl_team === team && !p.retired && !p.free_agent && p.contract && !p.id.startsWith("emg_"));
  const squad = (team: string): Player[] => mine(`PS:${team}`);

  /** What an active GM does with contracts at a stage where nothing is being played: a little of everything, by turns. */
  const manageContracts = async (a: Actor): Promise<void> => {
    const s = table.state();
    const turn = s.season * 7 + s.stage.length + placeOf(a);
    const byHit = (ps: Player[]): Player[] => [...ps].sort((x, y) => (y.contract!.cap_hit_by_year[0] ?? 0) - (x.contract!.cap_hit_by_year[0] ?? 0) || x.id.localeCompare(y.id));
    const thin = new Set(Object.entries(lineup).filter(([pos, need]) => mine(a.teamCode).filter((p) => p.position === pos).length <= need + 1).map(([pos]) => pos));
    // a release that owes a guarantee, and one that owes little
    const owing = byHit(mine(a.teamCode)).filter((p) => p.contract!.guaranteed > 1 && !thin.has(p.position));
    if (owing.length) await move(a, { do: "release", id: owing[(turn * 3) % owing.length]!.id }, "release-guaranteed");
    // several years at each shape
    const expiring = byHit(mine(a.teamCode)).filter((p) => p.contract!.years_remaining === 1 && p.overall >= 70 && p.age < 32 && !p.contract!.franchise_tag_price);
    for (const [i, p] of expiring.slice(0, 3).entries()) {
      const ask = extensionAsk(p, marketScale(s));
      const years = Math.max(2, ask.years);
      await move(a, { do: "contract", id: p.id, move: { kind: "extend", baseSalary: ask.baseSalary, years, guaranteed: Math.round(ask.baseSalary * years * 4.5) / 10, structure: STRUCTURES[(turn + i) % 3]! } }, "extend");
    }
    // somebody with years left and money unpaid: the old guarantee meets a new deal
    const locked = byHit(mine(a.teamCode)).find((p) => p.contract!.years_remaining >= 2 && p.contract!.guaranteed > (p.contract!.cap_hit_by_year[0] ?? 0) + 1 && p.age < 33);
    if (locked && turn % 2 === 0) {
      const ask = extensionAsk(locked, marketScale(s));
      await move(a, { do: "contract", id: locked.id, move: { kind: "extend", ...ask, structure: STRUCTURES[turn % 3]! } }, "extend-early");
    }
    for (const p of byHit(mine(a.teamCode)).filter((x) => x.contract!.years_remaining >= 2).slice(0, 2)) {
      await move(a, { do: "contract", id: p.id, move: { kind: "restructure" } }, "restructure");
      // straight back for more: refused, or conserved
      await move(a, { do: "contract", id: p.id, move: { kind: "restructure" } }, "restructure-again");
    }
    const rookies = mine(a.teamCode).filter((p) => p.years_pro <= 2 && !thin.has(p.position)).sort((x, y) => y.contract!.guaranteed - x.contract!.guaranteed || x.id.localeCompare(y.id));
    if (rookies.length) await move(a, { do: "contract", id: rookies[turn % Math.min(4, rookies.length)]!.id, move: { kind: "practiceSquad" } }, "demote");
    const down = squad(a.teamCode);
    if (down.length > 1) await move(a, { do: "contract", id: down[turn % down.length]!.id, move: { kind: "promote" } }, "promote");
    const option = mine(a.teamCode).find((p) => p.contract!.rookie_deal && p.contract!.years_remaining === 1 && p.overall >= 72);
    if (option) await move(a, { do: "contract", id: option.id, move: { kind: "option" } }, "option");
  };
  const tagSomebody = async (a: Actor): Promise<void> => {
    const best = mine(a.teamCode).filter((p) => p.contract!.years_remaining === 1 && !p.contract!.franchise_tag_price).sort((x, y) => y.overall - x.overall || x.id.localeCompare(y.id));
    if (best[0]) await move(a, { do: "contract", id: best[0].id, move: { kind: "tag" } }, "tag");
    if (best[1]) await move(a, { do: "contract", id: best[1].id, move: { kind: "tag" } }, "tag-second");
  };
  /** Legal again, by hand or by the staff, by turns. False when neither can do it. */
  const reconcile = async (a: Actor): Promise<boolean> => {
    const s0 = table.state();
    if (!reconciliationIssues(s0, a.teamCode).length) return true;
    if (!passive(a) && (s0.season + placeOf(a)) % 2 === 0) {
      for (let i = 0; i < 25; i++) {
        const issues = reconciliationIssues(table.state(), a.teamCode);
        if (!issues.some((x) => x.kind !== "position")) break;
        const cheap = mine(a.teamCode).sort((x, y) => (issues.some((q) => q.kind === "cap") ? roomFrom(y) - roomFrom(x) : x.overall - y.overall) || x.id.localeCompare(y.id));
        let cut = false;
        for (const p of cheap.slice(0, 12)) if ((cut = await move(a, { do: "release", id: p.id }, "release-by-hand"))) break;
        if (!cut) break;
      }
    }
    if (reconciliationIssues(table.state(), a.teamCode).length) await move(a, { do: "staffFix" }, "staffFix");
    const left = reconciliationIssues(table.state(), a.teamCode);
    if (left.length) report.deadEnds.push(`${s0.season} ${s0.stage} ${a.teamCode} after the staff's fix: ${left.map((x) => x.message).join(" ")}`);
    return left.length === 0;
  };

  let blocked = false;
  /** Every human does what this stage asks. */
  const act = async (): Promise<void> => {
    const stage = table.state().stage;
    const here = (): boolean => table.state().stage === stage;
    if (CONTRACT_STAGES.has(stage)) for (const a of humans()) if (!passive(a)) await manageContracts(a);
    switch (stage) {
      // the contract window and re-signing: on the clock, a GM passes once; then hands the rest to the staff
      case "offseasonContracts":
      case "offseasonResign":
        for (const a of humans()) {
          const e = table.state().contractEvent;
          if (!here() || !e || e.complete || e.delegated.includes(a.teamCode) || e.done.includes(a.teamCode)) continue;
          if (!passive(a) && contractOnTheClock(table.state()) === a.teamCode) await move(a, { do: "window", move: { kind: "pass", turn: contractTurnToken(table.state()) } }, "window-pass");
          if (here()) await move(a, { do: "window", move: { kind: "delegate" } }, "window-delegate");
        }
        break;
      case "fantasyDraft":
      case "offseasonDraft":
        for (let i = 0; i < 900 && here(); i++) {
          const dr = table.state().draft;
          const a = dr ? seatOf(dr.pickOrder[dr.currentPickIndex]) : null;
          const pick = a ? bestAvailable(table.state()) : null;
          if (!a || !pick || !(await move(a, { do: "draft", id: pick }, "draft"))) break;
        }
        break;
      case "coachingDraft":
        for (let i = 0; i < 200 && here(); i++) {
          const s = table.state();
          const a = seatOf(coachingOnTheClock(s));
          if (!a) break;
          const open = vacantRoles(s, a.teamCode);
          const c = availableCoaches(s).find((x) => open.includes(x.role));
          if (!c || !(await move(a, { do: "coach", id: c.id }, "coach"))) break;
        }
        break;
      case "coachingHiring":
        for (let i = 0; i < 200 && here(); i++) {
          const s = table.state();
          const a = seatOf(coachingMarketOnTheClock(s));
          if (!a || !(await move(a, { do: "market", move: { pass: true, turn: coachingTurnToken(s) } }, "coach-market"))) break;
        }
        break;
      case "freeAgency":
      case "midseasonFreeAgency":
        for (let i = 0; i < 400 && here(); i++) {
          const s = table.state();
          const a = seatOf(faOnTheClock(s));
          if (!a) break;
          const turn = freeAgencyTurnToken(s);
          const want = passive(a) ? null : chooseFaMove(s, a.teamCode);
          // the evaluator gives a person's staff no budget (the market suspends the cap), so the GM keeps to one himself
          if (want?.kind === "offer" && (spec.reckless || want.salary * 1.3 <= offerRoomFor(s, a.teamCode))) {
            const { kind: _kind, ...offer } = want;
            if (await move(a, { do: "fa", move: { ...offer, years: Math.max(2, offer.years), structure: STRUCTURES[i % 3]!, turn } }, "offer")) continue;
          }
          if (!(await move(a, { do: "fa", move: { pass: true, turn } }, "fa-pass"))) break;
        }
        break;
      case "freeAgencySummary":
      case "midseasonFreeAgencySummary":
        for (const a of humans()) if (!(await reconcile(a))) blocked = true;
        break;
      case "tradeDeadline":
        for (let i = 0; i < 300 && here(); i++) {
          const s = table.state();
          const a = humans().find((h) => pendingFor(s, h.teamCode));
          if (!a) break;
          const turn = deadlineTurnToken(s);
          const plan = passive(a) ? null : staffDeadlineMove(s, a.teamCode);
          if (plan) {
            const { summary: _summary, ...m } = plan;
            // one human answers another's offer with a yes, so that players change hands between people too
            const from = s.tradeDeadline?.active?.fromTeam;
            const m2 = m.kind === "deny" && from && seatOf(from) && s.tradeDeadline?.active?.awaiting === "recipient" ? { kind: "accept" as const } : m;
            if (await move(a, { do: "deadline", move: { ...m2, turn } }, `deadline-${m2.kind}`)) continue;
          }
          if (!(await move(a, { do: "deadline", move: { kind: pendingFor(s, a.teamCode) === "propose" ? "skip" : "deny", turn } }, "deadline-out"))) break;
        }
        break;
      case "trainingCamp":
        for (const a of humans()) {
          if (table.state().trainingCamp?.plans[a.teamCode]?.submitted) continue;
          await move(a, { do: "camp", plan: { offensiveFocus: "QB", defensiveFocus: "DL", submitted: true } }, "camp");
        }
        break;
      case "hoodedFigureEncounter":
        for (const a of humans()) {
          const e = hoodedFigureEncounterFor(table.state(), a.teamCode);
          if (!e || e.resolved) continue;
          const payment = passive(a) ? 0 : 6;
          await move(a, { do: "figure", payment }, "figure", { [a.teamCode]: payment });
        }
        break;
      case "preseason":
      case "regularSeason": {
        const last = currentBlock(table.state())!.lastWeek;
        for (const a of humans()) await move(a, { do: "reveal", through: last }, "reveal");
        // before the season's last block is over is the time to tag and extend for next year
        if (stage === "regularSeason" && table.state().tradeDeadline)
          for (const a of humans()) if (!passive(a) && !mine(a.teamCode).some((p) => p.contract!.franchise_tag_season === table.state().season)) await tagSomebody(a);
        break;
      }
      case "playoffs": {
        const s = table.state();
        const played = (s.bracket ? bracketRounds(s.bracket) : []).filter((r) => s.bracket!.matchups.some((m) => m.round === r && m.winner != null)).length;
        for (const a of humans()) while (revealedRounds(table.state(), a.gmId).length < played) if (!(await move(a, { do: "round" }, "round"))) break;
        if (!table.state().bracket?.champion && humans().every((a) => table.state().readiness[a.gmId])) report.readyWithoutAPress++;
        break;
      }
      case "offseasonHotSeat":
        for (const e of awaitingNewJob(table.state())) {
          report.fired.push(`${table.state().season} ${e.teamCode}`);
          const a = seatOf(e.teamCode);
          // half take a job, half are placed when the stage closes
          if (a && !passive(a) && e.options.length > 1) await move(a, { do: "job", team: e.options[1]! }, "job");
        }
        break;
      case "offseasonDraftSummary":
        for (const a of humans()) {
          await move(a, { do: "step", step: "rookieSignings" }, "step");
          const s = table.state();
          const picks = (s.draft?.results ?? []).filter((r) => r.teamCode === a.teamCode && r.selectedId && !s.rookieOutcomes[r.selectedId]);
          for (const [i, r] of picks.entries()) await move(a, { do: "rookie", id: r.selectedId!, released: !passive(a) && i === picks.length - 1 }, "rookie");
        }
        break;
      default:
        break;
    }
  };

  let started = Date.now();
  let champion: string | null = null;
  let idle = 0;
  const season0 = table.state().season;
  while (table.state().season < season0 + spec.seasons || table.state().stage !== "preseason") {
    const s = table.state();
    const [stage, season, mark] = [s.stage, s.season, checkpointToken(s)];
    await act();
    if (table.state().stage === stage && blocked) {
      blocked = false;
      await step("force", () => table.force());
    } else if (table.state().stage === stage) {
      if (!(await step("ready", () => table.ready(humans()))) && ++idle > 3) {
        note([{ code: "stuck", where: `${season} ${stage}`, detail: JSON.stringify(report.refused) }]);
        break;
      }
    }
    const now = table.state();
    if (now.bracket?.champion) champion = now.bracket.champion;
    if (now.stage === stage && checkpointToken(now) === mark && now.season === season) {
      if (++idle > 5) {
        note([{ code: "stuck", where: `${season} ${stage}`, detail: `nothing moves it; ready ${JSON.stringify(now.readiness)}` }]);
        break;
      }
    } else idle = 0;
    if (now.season !== season) {
      const archive = now.gameArchive ?? [];
      const row: SeasonRow = {
        season,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        champion,
        bytes: JSON.stringify(now).length,
        archiveGames: archive.length,
        archiveSeasons: new Set(archive.filter((g) => g.phase !== "PRE").map((g) => g.season)).size,
        archivePreseasons: new Set(archive.filter((g) => g.phase === "PRE").map((g) => g.season)).size,
        players: Object.keys(now.players).length,
        rostered: Object.values(now.players).filter((p) => !p.retired && !p.free_agent).length,
        deadM: Math.round(Object.values(now.teams).reduce((n, t) => n + (t.cap.dead ?? 0), 0)),
        flow,
      };
      if (row.archiveSeasons > 5 || row.archivePreseasons > 2) note([{ code: "archive-window", where: `${season}`, detail: `${row.archiveSeasons} seasons, ${row.archivePreseasons} preseasons` }]);
      report.seasons.push(row);
      flow = emptyFlow();
      champion = null;
      started = Date.now();
      if (spec.log) appendFileSync(spec.log, JSON.stringify({ league: spec.name, row }) + "\n");
    }
  }
  return report;
}
