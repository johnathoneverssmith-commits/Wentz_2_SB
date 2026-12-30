// What a jinx does to one team: paired seeds, full player pool, amplified talent. Run:
//   NFL_POOL_PATH=$PWD/ui-source/src/data/pool-2026.json npx tsx --tsconfig online/tsconfig.json analysis/economy/shop/impact.ts
import { Roster, roster, referencePoolInfo } from "../../../src/engine/roster.js";
import { simulateGame } from "../../../src/engine/sim.js";
import { applyRatingDeltas } from "../../../ui-source/src/state/randomEvents.ts";

const TEAMS = ["ARI","ATL","BAL","BUF","CAR","CHI","CIN","CLE","DAL","DEN","DET","GB","HOU","IND","JAX","KC","LAC","LA","LV","MIA","MIN","NE","NO","NYG","NYJ","PHI","PIT","SEA","SF","TB","TEN","WAS"];
const GAMES = Number(process.env.GAMES ?? 200);
const scale = Number(process.env.TALENT ?? 1.5);
const players = (r: Roster) => [...r.depth.values()].flat();
const qb1 = (r: Roster) => r.depth.get("QB")![0]!;
const best = (r: Roster) => players(r).filter((p) => p.position !== "QB").sort((a, b) => (b.overall ?? 0) - (a.overall ?? 0))[0]!;
const variants: Record<string, (r: Roster) => Roster> = {
  base: (r) => r,
  "starting QB out": (r) => new Roster(r.team, players(r).filter((p) => p.id !== qb1(r).id)),
  "starting QB -3": (r) => new Roster(r.team, applyRatingDeltas(players(r) as never, { [qb1(r).id]: -3 }) as never),
  "best non-QB out": (r) => new Roster(r.team, players(r).filter((p) => p.id !== best(r).id)),
  "best non-QB -3": (r) => new Roster(r.team, applyRatingDeltas(players(r) as never, { [best(r).id]: -3 }) as never),
};
const out: Record<string, { win: number[]; margin: number[] }> = {};
for (const [ti, team] of TEAMS.entries()) {
  const mine = roster(team);
  for (const [name, f] of Object.entries(variants)) {
    const r = f(mine);
    let w = 0, m = 0;
    for (let i = 0; i < GAMES; i++) {
      const opp = TEAMS[(ti + 1 + (i % 31)) % 32]!;
      const home = i % 2 === 0;
      const g = simulateGame(1000 + ti * 10000 + i, home ? team : opp, home ? opp : team, { homeRoster: home ? r : roster(opp), awayRoster: home ? roster(opp) : r, talentScale: scale }) as unknown as { score: [number, number]; teams: [string, string] };
      const d = home ? g.score[0] - g.score[1] : g.score[1] - g.score[0];
      m += d; w += d > 0 ? 1 : d === 0 ? 0.5 : 0;
    }
    (out[name] ??= { win: [], margin: [] }).win.push(w / GAMES);
    out[name]!.margin.push(m / GAMES);
  }
}
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
console.log(JSON.stringify({ reference: referencePoolInfo().players, games: GAMES, scale }));
for (const [name, v] of Object.entries(out)) {
  const dw = v.win.map((x, i) => x - out.base!.win[i]!), dm = v.margin.map((x, i) => x - out.base!.margin[i]!);
  console.log(name, "win%", (100 * mean(v.win)).toFixed(1), "change", (100 * mean(dw)).toFixed(1), "worst team", (100 * Math.min(...dw)).toFixed(1), "margin change", mean(dm).toFixed(2));
}
