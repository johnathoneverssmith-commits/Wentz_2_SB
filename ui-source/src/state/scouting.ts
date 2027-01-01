/**
 * Scouting: one report per prospect, a small budget, the same menu and the same price for a person and for the
 * league's CPU GMs.
 *
 * What a report is. A best guess at the prospect's rookie rating, a range around it, and a confidence: the chance
 * that the true rating is inside the range. Confidence is 60 to 90 percent. A report is wrong exactly that often by
 * construction: it first draws its confidence, then whether it is wrong (with chance 100 - confidence), then where the
 * range sits. A right report's range holds the true rating, anywhere in it with equal chance; a wrong one misses it,
 * by up to `MISS_SPREAD` points beyond the end.
 *
 * The draws are seeded by (league seed, season, prospect), not by who asks and not by when: asking twice returns the
 * same report, and two teams that scout the same prospect read the same one. There is no re-roll to exploit.
 *
 * What is stored is only `{ estimate, lo, hi, confidence }`: the true rating is not recoverable from it.
 *
 * Budget. Everyone spends 1 point per report. A person has `HUMAN_POINTS`; a CPU GM has `CPU_POINTS` (the same
 * number), at every difficulty. CPU teams choose targets from public information only (`suggestTargets`), the same
 * function a person can press as "Scout my needs".
 *
 * Plain data in, plain data out. `makeReport` is the one function that reads a hidden rating; it runs where the class
 * is generated (the browser in a solo game, the server online) and its output is the only thing that travels.
 */
import type { DraftProspect, LeagueState, Position } from "@/domain";
import { POSITION_VALUE, expectedRatings } from "./draftBoard.ts";

/** Reports a person can buy per draft. */
export const HUMAN_POINTS = 5;
/** Price of one report, in points. */
export const BASIC_COST = 1;
/** The range is the estimate plus and minus this many rating points. */
export const HALF_RANGE = 4;
/** How far beyond the end of its range a wrong report can miss. */
export const MISS_SPREAD = 8;
export const MIN_CONFIDENCE = 60;
export const MAX_CONFIDENCE = 90;

export interface ScoutReport {
  /** the best estimate of his rookie rating, the middle of the range */
  estimate: number;
  lo: number;
  hi: number;
  /** the chance, in percent, that the true rating is inside the range (absent on reports bought before it existed) */
  confidence?: number;
}

/**
 * Where a league's report draws come from.
 *
 * A solo league has no secret from its only player, so it keeps the seed-derived draw (`uniform`). An online server cannot do that: the seed travels in every pull. It registers a provider that
 * answers per request, from inside the league's own transaction:
 *   undefined  no provider answer: the solo default (also what a test outside any league sees)
 *   null       scouting is switched off here: no ledger opens, no report can be bought, CPU teams buy nothing
 *   {draw}     a number in [0, 1) for (draft year, prospect id, what it is for), from a server-held secret
 * A provider may throw to say the secret is unavailable; that refuses the move with its message.
 */
export interface ScoutingEnv {
  draw: (year: number, prospectId: string, what: string) => number;
}
let scoutingProvider: (() => ScoutingEnv | null | undefined) | null = null;
export function setScoutingProvider(p: (() => ScoutingEnv | null | undefined) | null): void {
  scoutingProvider = p;
}
export function scoutingEnv(): ScoutingEnv | null | undefined {
  return scoutingProvider ? scoutingProvider() : undefined;
}

export interface ScoutingState {
  /** the draft year these reports belong to; a new class starts a clean ledger */
  year: number;
  /** team -> prospect id -> report */
  reports: Record<string, Record<string, ScoutReport>>;
}

function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}
/** mulberry32: a small PRNG; two successive draws from one seed are independent uniforms on [0, 1). */
function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
/** A number in [0, 1) from a key. Same key, same value. */
export function uniform(key: string): number {
  return mulberry32(hash(key))();
}
/** A standard normal from a key: Box-Muller on two independent draws of a PRNG seeded from the key. Same key, same value. */
export function gauss(key: string): number {
  const next = mulberry32(hash(key));
  const u1 = next() || 1e-9;
  const u2 = next();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Public rank of every prospect: by the public projection, ties by id. */
export function publicRanks(prospects: readonly DraftProspect[], expected = expectedRatings(prospects, 1)): Map<string, number> {
  return new Map(
    [...prospects]
      .sort((a, b) => expected.get(b.id)! - expected.get(a.id)! || (a.id < b.id ? -1 : 1))
      .map((p, i) => [p.id, i + 1]),
  );
}

/** The one reader of a hidden rating. Pure: the same inputs give the same report. */
export function makeReport(args: {
  seed: number;
  year: number;
  prospect: Pick<DraftProspect, "id" | "trueOverall">;
  /** draws from a server-held secret; absent = the seed-derived ones (solo) */
  draw?: ScoutingEnv["draw"];
}): ScoutReport {
  const { prospect, year } = args;
  const draw = args.draw ?? ((y, id, what) => uniform(`${args.seed}|${y}|${id}|${what}`));
  const u = (what: string) => draw(year, prospect.id, what);
  const confidence = MIN_CONFIDENCE + Math.floor(u("confidence") * (MAX_CONFIDENCE - MIN_CONFIDENCE + 1));
  const wrong = u("wrong") >= confidence / 100;
  // where the middle of the range sits, measured from the truth
  const offset = wrong
    ? (u("side") < 0.5 ? -1 : 1) * (HALF_RANGE + 1 + Math.floor(u("place") * MISS_SPREAD))
    : Math.floor(u("place") * (2 * HALF_RANGE + 1)) - HALF_RANGE;
  const estimate = prospect.trueOverall + offset;
  const onScale = (x: number) => Math.max(0, Math.min(99, x));
  return { estimate: onScale(estimate), lo: onScale(estimate - HALF_RANGE), hi: onScale(estimate + HALF_RANGE), confidence };
}

/** Reports each CPU GM buys, at every difficulty: the same as a person. */
export const CPU_POINTS = 5;

/** Points this team may spend this draft: a person gets `HUMAN_POINTS`, a CPU GM `CPU_POINTS`, whatever the difficulty. A league that bought more under an older limit keeps them and can buy no more. */
export function budgetFor(s: Pick<LeagueState, "gms" | "teams">, team: string): number {
  return s.gms.some((g) => g.isHuman && g.teamCode === team) ? HUMAN_POINTS : CPU_POINTS;
}

function ledger(s: LeagueState, year: number): ScoutingState {
  if (!s.scouting || s.scouting.year !== year) s.scouting = { year, reports: {} };
  return s.scouting;
}

export function reportsFor(s: Pick<LeagueState, "scouting">, team: string, year: number): Record<string, ScoutReport> {
  return s.scouting && s.scouting.year === year ? s.scouting.reports[team] ?? {} : {};
}
export function pointsSpent(s: Pick<LeagueState, "scouting">, team: string, year: number): number {
  return Object.keys(reportsFor(s, team, year)).length * BASIC_COST;
}

export type SpendResult =
  | { ok: true; report: ScoutReport; left: number }
  | { ok: false; reason: "no-draft" | "unknown-prospect" | "taken" | "already-scouted" | "no-points" | "disabled" };

/**
 * Spend one report on a prospect. The ledger is the only state: a repeat is refused (it would return the same
 * report), a drafted prospect is refused (nothing left to decide), and the budget is checked here, not in the screen.
 */
export function spendReport(s: LeagueState, team: string, prospectId: string, budget: number): SpendResult {
  const d = s.draft;
  if (!d || d.mode !== "rookie" || d.currentPickIndex >= d.pickOrder.length) return { ok: false, reason: "no-draft" };
  const env = scoutingEnv();
  if (env === null) return { ok: false, reason: "disabled" };
  const p = s.draftClass.find((x) => x.id === prospectId);
  if (!p) return { ok: false, reason: "unknown-prospect" };
  if (d.results.some((r) => r.selectedId === prospectId)) return { ok: false, reason: "taken" };
  const mine = ledger(s, d.year).reports[team] ?? {};
  if (mine[prospectId]) return { ok: false, reason: "already-scouted" };
  if ((Object.keys(mine).length + 1) * BASIC_COST > budget) return { ok: false, reason: "no-points" };
  const report = makeReport({ seed: s.seed ?? 0, year: d.year, prospect: p, ...(env ? { draw: env.draw } : {}) });
  (ledger(s, d.year).reports[team] ??= {})[prospectId] = report;
  return { ok: true, report, left: budget - (Object.keys(mine).length + 1) * BASIC_COST };
}

export type ScoutRefusal = "no-draft" | "unknown-prospect" | "taken" | "no-points" | "disabled";
export interface ScoutBatchResult {
  /** bought by this request, in request order */
  purchased: { id: string; report: ScoutReport }[];
  /** already in the team's ledger before or earlier in this request (not charged again) */
  owned: { id: string; report: ScoutReport }[];
  refused: { id: string; reason: ScoutRefusal }[];
  /** points left after this request */
  left: number;
}

/**
 * Buy reports for a list, partial batches allowed. Ids are deduplicated and processed in request order; each ends up
 * purchased, already owned, or refused with a reason, and a refusal never stops the ones after it. A repeat of a
 * finished request buys nothing: everything is already owned.
 */
export function scoutBatch(s: LeagueState, team: string, ids: readonly string[], budget: number): ScoutBatchResult {
  const out: ScoutBatchResult = { purchased: [], owned: [], refused: [], left: budget };
  const year = s.draft?.year ?? s.season;
  for (const id of [...new Set(ids)]) {
    const have = reportsFor(s, team, year)[id];
    if (have) {
      out.owned.push({ id, report: have });
      continue;
    }
    const r = spendReport(s, team, id, budget);
    if (r.ok) out.purchased.push({ id, report: r.report });
    else out.refused.push({ id, reason: r.reason as ScoutRefusal });
  }
  out.left = budget - pointsSpent(s, team, year);
  return out;
}

const POS12: Position[] = ["QB", "RB", "WR", "TE", "OT", "OG", "C", "EDGE", "DT", "ILB", "CB", "S"];

/**
 * Where a team's roster is thinnest against the league, from public rosters only: its best player at each position
 * minus the mean of the league's best-per-team there. Lowest first.
 */
export function needPositions(s: LeagueState, team: string, count = 4): Position[] {
  const best = new Map<string, number>();
  // each rival team's best player at each position, so a team's backups never enter the league benchmark
  const rivals = new Map<string, Map<string, number>>();
  for (const p of Object.values(s.players)) {
    if (p.retired) continue;
    if (p.nfl_team === team) best.set(p.position, Math.max(best.get(p.position) ?? 0, p.overall));
    else if (p.nfl_team !== "FA" && !String(p.nfl_team).startsWith("PS:")) {
      const byPos = rivals.get(p.position) ?? new Map<string, number>();
      byPos.set(p.nfl_team, Math.max(byPos.get(p.nfl_team) ?? 0, p.overall));
      rivals.set(p.position, byPos);
    }
  }
  return POS12.map((pos) => {
    const tops = [...(rivals.get(pos)?.values() ?? [])];
    const mean = tops.length ? tops.reduce((a, b) => a + b, 0) / tops.length : 70;
    return [pos, (best.get(pos) ?? 40) - mean] as const;
  })
    .sort((a, b) => a[1] - b[1])
    .slice(0, count)
    .map((x) => x[0]);
}

/** A team's own first picks, as 1-based overall slots (this draft's first rounds). */
function ownSlots(s: LeagueState, team: string, n = 5): number[] {
  return (s.draft?.pickOrder ?? []).map((t, i) => (t === team ? i + 1 : 0)).filter(Boolean).slice(0, n);
}

/**
 * The prospects a team should buy reports on: at its positions of need, near where it picks (a few slots above its
 * first pick through the first-round-and-a-bit below it), best public projection first. Public data only. Top-of-board
 * scouting is deliberately not what this returns (it measured 0.00 in PR #107; see the validation).
 */
export function suggestTargets(s: LeagueState, team: string, budget: number): string[] {
  const expected = expectedRatings(s.draftClass, 1);
  const ranks = publicRanks(s.draftClass, expected);
  const need = new Set(needPositions(s, team));
  const slots = ownSlots(s, team);
  const done = reportsFor(s, team, s.draft?.year ?? s.season);
  const taken = new Set((s.draft?.results ?? []).map((r) => r.selectedId));
  const near = (r: number) => slots.some((pk) => r >= pk - 8 && r <= pk + 40);
  return [...s.draftClass]
    .filter((p) => need.has(p.position) && near(ranks.get(p.id)!) && !done[p.id] && !taken.has(p.id))
    .sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!)
    .slice(0, Math.max(0, budget - Object.keys(done).length * BASIC_COST))
    .map((p) => p.id);
}

/** A CPU team buys its reports once, when the draft opens, with the same function and prices as a person. */
export function runCpuScouting(s: LeagueState, team: string, budget: number): number {
  let n = 0;
  for (const id of suggestTargets(s, team, budget)) if (spendReport(s, team, id, budget).ok) n++;
  return n;
}

/**
 * A team's board: the public projection, with the report's estimate in place of it where the team bought one.
 * The only place a report changes a decision; `draftBoard.ts` is untouched.
 */
export function applyReports(expected: Map<string, number>, reports: Record<string, ScoutReport>): Map<string, number> {
  const out = new Map(expected);
  for (const [id, r] of Object.entries(reports)) if (out.has(id)) out.set(id, r.estimate);
  return out;
}

// Re-exported so a screen needs one import for the position weight it already shows.
export { POSITION_VALUE };

/**
 * What a viewer's copy of the league may carry of the scouting ledger: their own team's reports and no one else's.
 * Reports are the same number for every team that buys one, so another team's ledger would be free scouting on
 * every prospect it covers (and a map of what the CPU is targeting). A solo save keeps the whole ledger, which
 * is the league's own; a pull for an online GM must pass through this.
 */
export function scoutingViewFor(
  scouting: LeagueState["scouting"],
  team: string | null | undefined,
): LeagueState["scouting"] {
  if (!scouting) return undefined;
  return { year: scouting.year, reports: team && scouting.reports[team] ? { [team]: scouting.reports[team]! } : {} };
}
