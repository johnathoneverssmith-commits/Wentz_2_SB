/**
 * Game-plan audit: what does changing ONE dial do to winning, and for whom?
 *
 *   npx tsx analysis/44_game_plan_audit.ts --plans 'passRate=15;blitz=100' [--n 400] [--talent 1.5] [--cells even,strong,weak,fitTop,fitBot]
 *
 * Paired seeds. Each game is simulated twice with the same seed, the same two
 * rosters, the same venue, the same staffs (none: both teams league-average)
 * and the same weather (none). Only the focal team's plan differs between the
 * two runs; the opponent always plays the standard plan, so the number is
 * "what does this dial do to a team against a standard-plan opponent".
 * RNG streams diverge once the plans change a decision, so the pairing is
 * common-random-numbers (variance reduction), not an identity; the standard
 * error reported is the paired SE (sd of per-game differences / sqrt(n)).
 *
 * Cells (focal team vs opponent):
 *  - even:   adjacent teams in strength rank, mid-table
 *  - strong: a top-8 team against a bottom-8 team
 *  - weak:   a bottom-8 team against a top-8 team
 *  - fitTop / fitBot: the 8 rosters whose strengths do / do not suit the dial
 *    (pass dials: QB + WR + OL; run dials: RB + OL + TE; blitz: front seven + secondary),
 *    against mid-table opponents
 *
 * A plan spec is `dial=value,dial=value` and several are separated by `;`.
 */
import { cleanPlan, DEFAULT_PLAN, type GamePlan } from "../src/engine/gameplan.js";
import { roster, teamList } from "../src/engine/roster.js";
import { simulateGame } from "../src/engine/sim.js";
import { strengthIndex } from "../src/engine/team-strength.js";

const arg = (n: string, f: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1]! : f; };
const N = Number(arg("n", "400"));
const TALENT = Number(arg("talent", "1.5"));
const SEED0 = Number(arg("seed", "700000"));
const CELLS = arg("cells", "even,strong,weak,fitTop,fitBot").split(",");
const SPECS = arg("plans", "passRate=15").split(";").filter(Boolean);

const teams = teamList();
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const ovr = (t: string, pos: string[], n: number) => mean(pos.flatMap((p) => (roster(t).depth.get(p) ?? []).slice(0, n).map((x) => x.overall ?? 0)));
const strength = (t: string) => { const s = strengthIndex(roster(t)); return s.offense + s.defense; };
const ranked = [...teams].sort((a, b) => strength(b) - strength(a));

const FIT: Record<string, (t: string) => number> = {
  pass: (t) => 0.5 * ovr(t, ["QB"], 1) + 0.3 * ovr(t, ["WR"], 3) + 0.2 * ovr(t, ["OT", "OG", "C"], 2),
  run: (t) => 0.4 * ovr(t, ["RB"], 1) + 0.4 * ovr(t, ["OT", "OG", "C"], 2) + 0.2 * ovr(t, ["TE"], 1),
  blitz: (t) => 0.4 * ovr(t, ["EDGE", "DT"], 2) + 0.3 * ovr(t, ["ILB"], 2) + 0.3 * ovr(t, ["CB", "S"], 2),
};

function parse(spec: string): { label: string; plan: GamePlan; fit: string } {
  const partial: Record<string, number> = {};
  for (const kv of spec.split(",")) { const [k, v] = kv.split("="); partial[k!] = Number(v); }
  const plan = cleanPlan(partial as Partial<GamePlan>);
  const keys = Object.keys(partial);
  const fit = keys.some((k) => k === "blitz") ? "blitz"
    : keys.some((k) => ["p12", "p13", "rbCommittee"].includes(k)) || (partial.passRate ?? 0) < 0 ? "run"
    : keys.some((k) => k === "passRate" || k === "p11") ? "pass" : "";
  return { label: spec, plan, fit };
}

interface Pair { focal: string; opp: string; home: boolean }
function cellPairs(cell: string, fit: string): Pair[] {
  const out: Pair[] = [];
  const mid = ranked.slice(8, 24);
  const pick = (list: string[], i: number) => list[(i * 5 + (i >> 3)) % list.length]!;
  for (let i = 0; i < N; i++) {
    const home = i % 2 === 0;
    let focal: string, opp: string;
    if (cell === "even") { const k = i % (mid.length - 1); focal = mid[k]!; opp = mid[k + 1]!; }
    else if (cell === "strong") { focal = pick(ranked.slice(0, 8), i); opp = pick(ranked.slice(-8), i + 3); }
    else if (cell === "weak") { focal = pick(ranked.slice(-8), i); opp = pick(ranked.slice(0, 8), i + 3); }
    else {
      const f = FIT[fit];
      if (!f) return [];
      const byFit = [...teams].sort((a, b) => f(b) - f(a));
      focal = pick(cell === "fitTop" ? byFit.slice(0, 8) : byFit.slice(-8), i);
      opp = pick(mid, i + 1);
      if (opp === focal) opp = pick(mid, i + 2);
    }
    out.push({ focal, opp, home });
  }
  return out;
}

interface Obs { win: number; margin: number; pf: number; pa: number; plays: number; to: number }
function play(seed: number, p: Pair, plan: GamePlan): Obs {
  const h = p.home ? p.focal : p.opp, a = p.home ? p.opp : p.focal;
  const g = simulateGame(seed, h, a, {
    homeRoster: roster(h), awayRoster: roster(a), overtime: "nfl", injuries: true, talentScale: TALENT,
    ...(p.home ? { homePlan: plan } : { awayPlan: plan }),
  });
  const me = p.home ? 0 : 1;
  const pf = g.score[me]!, pa = g.score[1 - me]!;
  let plays = 0, to = 0;
  for (const d of g.drivesLog) if (d.team === me) { plays += d.plays; if (d.result === "interception" || d.result === "fumble") to++; }
  return { win: pf > pa ? 1 : pf < pa ? 0 : 0.5, margin: pf - pa, pf, pa, plays, to };
}

const se = (xs: number[]) => { const m = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)) / Math.max(1, xs.length - 1)); };
const sg = (x: number, d: number) => (x >= 0 ? "+" : "") + x.toFixed(d);

console.log(`talent ${TALENT}, ${N} paired games per cell. Δ = plan minus standard plan, same seed/rosters/venue. ±1.96 SE in brackets.\n`);
console.log("plan | cell | base win% | Δwin% (95% CI) | Δmargin | Δpts for | Δpts against | Δplays | Δturnovers");
console.log("--- | --- | --- | --- | --- | --- | --- | --- | ---");
for (const spec of SPECS) {
  const { label, plan, fit } = parse(spec);
  for (const cell of CELLS) {
    const pairs = cellPairs(cell, fit);
    if (!pairs.length) continue;
    const d: Record<keyof Obs, number[]> = { win: [], margin: [], pf: [], pa: [], plays: [], to: [] };
    const bw: number[] = [];
    pairs.forEach((p, i) => {
      const seed = SEED0 + i * 7919 + teams.indexOf(p.focal) * 31;
      const b = play(seed, p, cleanPlan(DEFAULT_PLAN));
      const v = play(seed, p, plan);
      bw.push(b.win);
      for (const k of Object.keys(d) as (keyof Obs)[]) d[k].push(v[k] - b[k]);
    });
    const ci = (k: keyof Obs, scale = 1, dig = 2) => `${sg(mean(d[k]) * scale, dig)}`;
    console.log([
      label, cell + (fit && cell.startsWith("fit") ? `(${fit})` : ""),
      (mean(bw) * 100).toFixed(1),
      `${sg(mean(d.win) * 100, 1)} [±${(1.96 * se(d.win) * 100).toFixed(1)}]`,
      `${ci("margin")} [±${(1.96 * se(d.margin)).toFixed(2)}]`,
      ci("pf"), ci("pa"), ci("plays", 1, 1), ci("to", 1, 2),
    ].join(" | "));
  }
}
