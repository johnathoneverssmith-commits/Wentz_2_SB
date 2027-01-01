/** Pools the shards `analysis/50_strategy_holdout.ts` prints: npx tsx analysis/50_strategy_holdout_summary.ts shard1.json shard2.json ... */
import { readFileSync } from "node:fs";
type Obs = Record<string, number>;
interface Row { spec: string; fitName: string; fit: number; base: Obs; alt: Obs; n: number }
const rows = process.argv.slice(2).flatMap((f) => (JSON.parse(readFileSync(f, "utf8")) as { rows: Row[] }).rows);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const ci = (xs: number[]) => { const m = mean(xs); return 1.96 * Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1) / xs.length); };
const f = (x: number, d = 2) => (x >= 0 ? "+" : "") + x.toFixed(d);
console.log("plan | clusters x games | margin | win pp | best-fit third | worst-fit third | slope per 1 sd of fit | mechanism (standard -> plan)");
for (const spec of [...new Set(rows.map((r) => r.spec))]) {
  const rs = rows.filter((r) => r.spec === spec); const d = rs.map((r) => (r.alt.margin! - r.base.margin!) / r.n), w = rs.map((r) => (100 * (r.alt.win! - r.base.win!)) / r.n);
  const order = rs.map((_, i) => i).sort((a, b) => rs[b]!.fit - rs[a]!.fit), k = Math.floor(rs.length / 3);
  const top = order.slice(0, k).map((i) => d[i]!), bot = order.slice(-k).map((i) => d[i]!);
  const mf = mean(rs.map((r) => r.fit)), sf = Math.sqrt(mean(rs.map((r) => (r.fit - mf) ** 2))), md = mean(d);
  const z = rs.map((r) => (r.fit - mf) / (sf || 1)); const slope = mean(z.map((x, i) => x * (d[i]! - md))); const res = d.map((y, i) => y - md - slope * z[i]!);
  const se = Math.sqrt(res.reduce((a, x) => a + x * x, 0) / (rs.length - 2) / rs.length);
  const S = (o: "base" | "alt", key: string) => rs.reduce((a, r) => a + r[o][key]!, 0), G = rs.reduce((a, r) => a + r.n, 0);
  const pair = (fn: (o: "base" | "alt") => number, dig = 2) => `${fn("base").toFixed(dig)}->${fn("alt").toFixed(dig)}`;
  console.log(`${spec} | ${rs.length}x${rs[0]!.n} | ${f(md)} ±${ci(d).toFixed(2)} | ${f(mean(w), 1)} ±${ci(w).toFixed(1)} | ${f(mean(top))} ±${ci(top).toFixed(2)} | ${f(mean(bot))} ±${ci(bot).toFixed(2)} | ${f(slope)} ±${(1.96 * se).toFixed(2)} (${rs[0]!.fitName}) | ypc ${pair((o) => S(o, "rushYds") / S(o, "rushAtt"))}, yds/db ${pair((o) => S(o, "netPass") / S(o, "db"))}, sack% ${pair((o) => (100 * S(o, "sack")) / S(o, "db"), 1)}, run share ${pair((o) => (100 * S(o, "rushAtt")) / (S(o, "rushAtt") + S(o, "db")), 0)}, snaps ${pair((o) => S(o, "plays") / G, 1)}, drives ${pair((o) => S(o, "drives") / G)}, pts/drive ${pair((o) => S(o, "pf") / S(o, "drives"))}, TO ${pair((o) => S(o, "to") / G)}, TOP ${pair((o) => S(o, "top") / G / 60, 1)}`);
}
