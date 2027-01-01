/**
 * Do the game-plan dials pay the right rosters, on rosters they were never tuned on?
 *
 *   npx tsx analysis/50_strategy_holdout.ts --plans 'passRate=15;blitz=100' [--leagues 6] [--games 96] [--seed 61000000] [--talent 1.5] [--opp default|cpu]
 *
 * `42`, `43` and `44` measure the 32 real 2026 depth charts, which are also the rosters the dials were tuned on.
 * Here every league is a reshuffle: each player keeps his position and ratings and is dealt to a random team, so the
 * strength, the fit and the pairings are all new. The reference pool (what every rating is centred on) stays the real one.
 *
 * Each game is played twice on the same seed, rosters and venue: the focal team on the standard plan, then on the plan.
 * The unit of analysis is the focal team-league (a cluster), not the game: games of one roster are not independent
 * evidence about a dial, so intervals are 1.96 x the standard error of the cluster means.
 *
 * Reported: points of margin a game over all rosters and by the third of rosters the dial suits best / worst, the slope
 * of margin on fit (z) with its interval, and what moved per play (yards a carry, yards a dropback, sacks) apart from
 * what moved because the game got shorter or longer (snaps, possessions, points a possession).
 */
import { readFileSync } from "node:fs";

import type { Player } from "../src/schema/player.js";
import { cleanPlan, type GamePlan, STRATEGY_PLANS } from "../src/engine/gameplan.js";
import { Rng } from "../src/engine/rng.js";
import { Roster, setReferencePool, teamList } from "../src/engine/roster.js";
import { simulateGame } from "../src/engine/sim.js";
import { blockingZ, kickerLegZ, qbMobilityZ, receivingZ, returnerZ, styleGrades } from "../src/engine/synergy.js";

const arg = (n: string, f: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1]! : f; };
const LEAGUES = Number(arg("leagues", "6")), GAMES = Number(arg("games", "8")), SEED = Number(arg("seed", "61000000"));
const FIRST = Number(arg("first", "0")), TALENT = Number(arg("talent", "1.5")), OPP = arg("opp", "default");
const SPECS = arg("plans", "passRate=15").split(";").filter(Boolean);

const pool = JSON.parse(readFileSync(new URL("../ui-source/src/data/pool-2026.json", import.meta.url), "utf8")) as Player[];
setReferencePool(pool);
const teams = teamList();
const STRATS = Object.keys(STRATEGY_PLANS);

/** Every rostered player dealt to a random team, position by position (so every team keeps a legal depth chart). */
function reshuffled(league: number): Map<string, Roster> {
  const rng = new Rng(SEED + league * 1_000_003);
  const by = new Map<string, Player[]>();
  for (const p of pool) if (p.nfl_team && teams.includes(p.nfl_team)) by.set(p.position, [...(by.get(p.position) ?? []), p]);
  const squads = new Map<string, Player[]>(teams.map((t) => [t, []]));
  for (const list of by.values()) {
    // deal in rating order, one round at a time, each round in a new random team order: spread like a league's, not flat
    const sorted = [...list].sort((a, b) => (b.overall ?? 0) - (a.overall ?? 0));
    for (let i = 0; i < sorted.length; i += 32) {
      const order = [...teams];
      for (let k = order.length - 1; k > 0; k--) { const j = Math.floor(rng.random() * (k + 1)); [order[k], order[j]] = [order[j]!, order[k]!]; }
      sorted.slice(i, i + 32).forEach((p, k) => squads.get(order[k]!)!.push(p));
    }
  }
  return new Map(teams.map((t) => [t, new Roster(t, squads.get(t)!)]));
}

type Fit = (r: Roster) => number;
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const ovr = (r: Roster, pos: string[], n: number) => avg(pos.flatMap((p) => (r.depth.get(p) ?? []).slice(0, n).map((x) => x.overall ?? 0)));
const FITS: Record<string, Fit> = {
  pass: (r) => styleGrades(r.offense()).pass,
  run: (r) => styleGrades(r.offense()).run,
  te: (r) => { const o = r.offense(), t2 = r.depthAt("TE", 1); return (blockingZ(o.TE1) + blockingZ(t2 ?? o.TE1)) / 2 + 0.4 * (receivingZ(t2 ?? o.TE1) - receivingZ(o.WR3)); },
  qb: (r) => qbMobilityZ(r.offense().QB1),
  blitz: (r) => 0.5 * ovr(r, ["EDGE", "DT"], 2) + 0.25 * ovr(r, ["ILB"], 2) + 0.25 * ovr(r, ["CB", "S"], 2),
  rb2: (r) => (r.depthAt("RB", 1)?.overall ?? 0) - (r.depthAt("RB", 0)?.overall ?? 0),
  leg: (r) => kickerLegZ(r.kicker()),
  ret: (r) => { const o = r.offense(); return Math.max(...[o.WR3, o.RB1, o.WR2].map((p) => returnerZ(p))); },
  strength: (r) => ovr(r, ["QB", "RB", "WR", "TE", "OT", "OG", "C", "EDGE", "DT", "ILB", "CB", "S"], 2),
};
function fitFor(p: Record<string, number>): string {
  if (p.blitz) return "blitz";
  if (p.qbRun) return "qb";
  if (p.p12 || p.p13 || p.p11) return "te";
  if (p.passRate) return p.passRate > 0 ? "pass" : "run";
  if (p.rbCommittee !== undefined) return "rb2";
  if (p.kickoff) return "leg";
  if (p.returns) return "ret";
  return "strength";
}

const KEYS = ["margin", "win", "pf", "pa", "drives", "plays", "rushAtt", "rushYds", "db", "netPass", "sack", "to", "top"] as const;
type Obs = Record<(typeof KEYS)[number], number>;
function play(seed: number, me: Roster, opp: Roster, home: boolean, plan: GamePlan, oppPlan: GamePlan): Obs {
  const g = simulateGame(seed, home ? me.team : opp.team, home ? opp.team : me.team, {
    homeRoster: home ? me : opp, awayRoster: home ? opp : me, overtime: "nfl", injuries: true, talentScale: TALENT,
    homePlan: home ? plan : oppPlan, awayPlan: home ? oppPlan : plan,
  });
  const k = home ? 0 : 1, s = g.teams[k]!.s as Record<string, number>, pf = g.score[k]!, pa = g.score[1 - k]!;
  return {
    margin: pf - pa, win: pf > pa ? 1 : pf < pa ? 0 : 0.5, pf, pa, drives: g.drivesLog.filter((d) => d.team === k).length, plays: s.plays ?? 0,
    rushAtt: s.rush_att ?? 0, rushYds: s.rush_yards ?? 0, db: s.dropbacks ?? 0, netPass: s.pass_yards ?? 0, sack: s.sack ?? 0, to: s.turnover ?? 0, top: s.top ?? 0,
  };
}

const specs = SPECS.map((label) => {
  if (STRATEGY_PLANS[label]) return { label, plan: cleanPlan(STRATEGY_PLANS[label]), fit: label.includes("pass") || label === "offense_heavy" ? "pass" : label.includes("run") || label === "high_floor" ? "run" : label === "defense_heavy" ? "blitz" : "strength" };
  const [body, forced] = label.split("@");
  const p = Object.fromEntries(body!.split(",").map((kv) => { const [k, v] = kv.split("="); return [k!, Number(v)]; }));
  return { label, plan: cleanPlan(p), fit: forced ?? fitFor(p) };
});
const rows: { spec: string; fitName: string; fit: number; base: Obs; alt: Obs; n: number }[] = [];
const zero = (): Obs => Object.fromEntries(KEYS.map((k) => [k, 0])) as Obs;
for (let l = FIRST; l < FIRST + LEAGUES; l++) {
  const squads = reshuffled(l);
  teams.forEach((t, ti) => {
    const me = squads.get(t)!; const base = zero(); const alts = specs.map(() => zero());
    for (let i = 0; i < GAMES; i++) {
      const oppCode = teams[(ti + 1 + ((i * 7 + l * 3) % 31)) % 32]!; const opp = squads.get(oppCode)!; const home = i % 2 === 0;
      const seed = (SEED + l * 100_000 + ti * 500 + i) >>> 0;
      const oppPlan = OPP === "cpu" ? cleanPlan(STRATEGY_PLANS[STRATS[(ti + i + l) % STRATS.length]!]) : cleanPlan({});
      const b = play(seed, me, opp, home, cleanPlan({}), oppPlan);
      for (const k of KEYS) base[k] += b[k];
      specs.forEach((s, si) => { const a = play(seed, me, opp, home, s.plan, oppPlan); for (const k of KEYS) alts[si]![k] += a[k]; });
    }
    specs.forEach((s, si) => rows.push({ spec: s.label, fitName: s.fit, fit: FITS[s.fit]!(me), base, alt: alts[si]!, n: GAMES }));
  });
}
console.log(JSON.stringify({ config: { LEAGUES, FIRST, GAMES, SEED, TALENT, OPP }, rows }));
