/**
 * Summarise online/dev/strategy_floor.audit.ts output: per-strategy margin tail metrics with
 * team-season cluster bootstrap CIs, and differences vs balanced and vs the other seven.
 *   npx tsx analysis/49_strategy_floor_summary.ts <strategy_floor.json>
 */
import { readFileSync } from "node:fs";

const d = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { rows: { strategy: string; cond: string; margins: number[]; ageMean: number; ovr: number }[] };
let seed = 7;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const sd = (x: number[]) => { const m = mean(x); return Math.sqrt(mean(x.map((v) => (v - m) ** 2))); };
const q = (x: number[], p: number) => { const s = [...x].sort((a, b) => a - b); return s[Math.floor(p * (s.length - 1))]!; };
type Row = (typeof d.rows)[number];
const METRICS: [string, (m: number[]) => number][] = [
  ["mean margin", mean],
  ["win % (ties 0.5)", (m) => 100 * mean(m.map((v) => (v > 0 ? 1 : v === 0 ? 0.5 : 0)))],
  ["margin SD", sd],
  ["lost by >=17 %", (m) => 100 * mean(m.map((v) => (v <= -17 ? 1 : 0)))],
  ["lost by >=14 %", (m) => 100 * mean(m.map((v) => (v <= -14 ? 1 : 0)))],
  ["5th pct margin", (m) => q(m, 0.05)],
  ["one-score win % (|m|<=8)", (m) => { const c = m.filter((v) => Math.abs(v) <= 8 && v !== 0); return c.length ? 100 * mean(c.map((v) => (v > 0 ? 1 : 0))) : NaN; }],
];
const stat = (rows: Row[], f: (m: number[]) => number) => f(rows.flatMap((r) => r.margins));
function boot(a: Row[], b: Row[] | null, f: (m: number[]) => number, B = 1000): [number, number, number] {
  const est = b ? stat(a, f) - stat(b, f) : stat(a, f);
  const xs: number[] = [];
  const re = (r: Row[]) => Array.from({ length: r.length }, () => r[Math.floor(rnd() * r.length)]!);
  for (let i = 0; i < B; i++) xs.push(b ? stat(re(a), f) - stat(re(b), f) : stat(re(a), f));
  return [est, q(xs, 0.025), q(xs, 0.975)];
}
const fmt = (t: [number, number, number]) => `${t[0].toFixed(2)} [${t[1].toFixed(2)}, ${t[2].toFixed(2)}]`;
const strategies = [...new Set(d.rows.map((r) => r.strategy))];
const out: Record<string, unknown> = {};
for (const cond of ["roster", "plan"]) {
  const rows = d.rows.filter((r) => r.cond === cond);
  const by = (s: string) => rows.filter((r) => r.strategy === s);
  console.log(`\n=== ${cond === "roster" ? "ROSTER ONLY (default game plan)" : "ROSTER + STRATEGY PLAN"}: ${rows.length / strategies.length} team-seasons / strategy, ${by("balanced")[0]!.margins.length} games each ===`);
  console.log(`roster age / top-30 ovr by strategy: ` + strategies.map((s) => `${s} ${mean(by(s).map((r) => r.ageMean)).toFixed(2)}/${mean(by(s).map((r) => r.ovr)).toFixed(2)}`).join("  "));
  for (const [name, f] of METRICS) {
    console.log(`\n${name}`);
    for (const s of strategies) console.log(`  ${s.padEnd(15)} ${fmt(boot(by(s), null, f)).padEnd(26)} vs balanced ${s === "balanced" ? "-" : fmt(boot(by(s), by("balanced"), f))}`);
  }
  // blowout losses are driven by mean margin: adjust with a pooled team-season regression
  const ts = rows.map((r) => ({ s: r.strategy, m: mean(r.margins), b: mean(r.margins.map((v) => (v <= -17 ? 100 : 0))), sdv: sd(r.margins) }));
  const mx = mean(ts.map((t) => t.m));
  const reg = (key: "b" | "sdv") => { const my = mean(ts.map((t) => t[key])); const beta = ts.reduce((a, t) => a + (t.m - mx) * (t[key] - my), 0) / ts.reduce((a, t) => a + (t.m - mx) ** 2, 0); return { beta, my }; };
  for (const key of ["b", "sdv"] as const) {
    const { beta, my } = reg(key);
    console.log(`\nresidual of team-season ${key === "b" ? "blowout-loss %" : "margin SD"} after linear adjustment for team-season mean margin (slope ${beta.toFixed(2)}/pt): mean residual, SE`);
    for (const s of strategies) {
      const rs = ts.filter((t) => t.s === s).map((t) => t[key] - my - beta * (t.m - mx));
      console.log(`  ${s.padEnd(15)} ${mean(rs).toFixed(2)} (SE ${(sd(rs) / Math.sqrt(rs.length)).toFixed(2)})`);
    }
  }
  out[cond] = "printed";
}
