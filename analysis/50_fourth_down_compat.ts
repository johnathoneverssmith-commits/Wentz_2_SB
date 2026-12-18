/**
 * The fourth-and-long conversion taper, measured before and after on the same seeds.
 *
 *   run on each checkout:  npx tsx analysis/50_fourth_down_compat.ts --games 3000 --out run.json
 *   compare:               npx tsx analysis/50_fourth_down_compat.ts --compare before.json after.json
 *
 * Expected statistical corrections (fourth-and-4+ conversion, and what follows from it) are kept apart from
 * compatibility changes (a game replayed from its seed no longer ends as it did). Every game uses the same seed and
 * the same pair of teams on both sides, so the games that never reach a fourth-and-4+ pass snap are identical and
 * the rest differ only through the taper. Margins use the shipped 2026 pool.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { setReferencePool, teamList } from "../src/engine/roster.js";
import { simulateGame } from "../src/engine/sim.js";

const arg = (n: string, f: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1]! : f; };
const bin = (d: number) => (d <= 1 ? "1" : d <= 3 ? "2-3" : d <= 5 ? "4-5" : d <= 9 ? "6-9" : "10+");
const BINS = ["1", "2-3", "4-5", "6-9", "10+"];
const wilson = (k: number, n: number): [number, number] => {
  if (!n) return [NaN, NaN];
  const z = 1.96, p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), h = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - h) / d, (c + h) / d];
};
const pc = (x: number) => (100 * x).toFixed(1);

if (process.argv.includes("--compare")) {
  const i = process.argv.indexOf("--compare");
  const A = JSON.parse(readFileSync(process.argv[i + 1]!, "utf8")), B = JSON.parse(readFileSync(process.argv[i + 2]!, "utf8"));
  const n = A.scores.length;
  let same = 0, flip = 0, dm = 0, dm2 = 0, dt = 0;
  for (let g = 0; g < n; g++) {
    const [ah, aa] = A.scores[g] as [number, number], [bh, ba] = B.scores[g] as [number, number];
    if (ah === bh && aa === ba) same++;
    if (Math.sign(ah - aa) !== Math.sign(bh - ba)) flip++;
    const d = (bh - ba) - (ah - aa);
    dm += d; dm2 += d * d; dt += (bh + ba) - (ah + aa);
  }
  const mean = (s: number[]) => s.reduce((a, b) => a + b, 0) / s.length;
  const sd = (s: number[]) => { const m = mean(s); return Math.sqrt(mean(s.map((x) => (x - m) ** 2))); };
  const summary = (R: any) => {
    const m = R.scores.map(([h, a]: [number, number]) => h - a), t = R.scores.map(([h, a]: [number, number]) => h + a);
    return { ppg: mean(t) / 2, homeWin: mean(R.scores.map(([h, a]: [number, number]) => (h > a ? 1 : h < a ? 0 : 0.5))), marginSd: sd(m), meanMargin: mean(m), tied: R.scores.filter(([h, a]: [number, number]) => h === a).length };
  };
  console.log(`games ${n}: identical final score ${pc(same / n)}%, different winner ${pc(flip / n)}%`);
  console.log("before", summary(A)); console.log("after ", summary(B));
  const pm = dm / n, pse = Math.sqrt((dm2 / n - pm * pm) / n), pt = dt / n / 2;
  console.log(`paired change: home margin ${pm.toFixed(3)} (SE ${pse.toFixed(3)}), points/team-game ${pt.toFixed(3)}`);
  for (const [title, key] of [["4th-down conversion | go, by distance", "fourth"], ["3rd-down conversion, by distance", "third"]] as const) {
    console.log(`\n${title}\n${"yd".padEnd(6)} ${"before %".padStart(9)} ${"[95%]".padEnd(14)} ${"n".padStart(6)} | ${"after %".padStart(8)} ${"[95%]".padEnd(14)} ${"n".padStart(6)}`);
    for (const b of BINS) {
      const a = A[key][b] ?? { k: 0, n: 0 }, c = B[key][b] ?? { k: 0, n: 0 };
      const [al, ah] = wilson(a.k, a.n), [bl, bh] = wilson(c.k, c.n);
      console.log(`${b.padEnd(6)} ${pc(a.k / a.n).padStart(9)} ${`[${pc(al)},${pc(ah)}]`.padEnd(14)} ${String(a.n).padStart(6)} | ${pc(c.k / c.n).padStart(8)} ${`[${pc(bl)},${pc(bh)}]`.padEnd(14)} ${String(c.n).padStart(6)}`);
    }
  }
  console.log(`\nfourth-down go attempts/game before ${A.goPerGame.toFixed(3)} after ${B.goPerGame.toFixed(3)}; deterministic rerun identical: before=${A.rerunIdentical} after=${B.rerunIdentical}`);
  process.exit(0);
}

setReferencePool(JSON.parse(readFileSync(new URL("../ui-source/src/data/pool-2026.json", import.meta.url), "utf8")));
const GAMES = Number(arg("games", "3000")), OUT = arg("out", "");
const teams = teamList();
const pairs: [string, string][] = [];
for (let i = 0; pairs.length < GAMES; i++) {
  const h = teams[i % teams.length]!, a = teams[(i * 7 + 1 + Math.floor(i / teams.length)) % teams.length]!;
  if (h !== a) pairs.push([h, a]);
}
const run = (trace: boolean) => pairs.map(([h, a], i) => simulateGame(990000 + i, h, a, { trace, overtime: "nfl", talentScale: 1 }));
const first = run(true);
const scores = first.map((g) => [g.score[0]!, g.score[1]!]);
const fourth: Record<string, { k: number; n: number }> = {}, third: Record<string, { k: number; n: number }> = {};
let goes = 0;
for (const g of first) for (const p of g.playTrace ?? []) {
  const into = p.down === 4 && p.call !== "punt" && p.call !== "field_goal" ? fourth : p.down === 3 ? third : null;
  if (!into) continue;
  if (into === fourth) goes++;
  const c = (into[bin(p.ydstogo)] ??= { k: 0, n: 0 });
  c.n++; if (p.firstDown || p.touchdown) c.k++;
}
const again = run(false).map((g) => [g.score[0]!, g.score[1]!]);
const rerunIdentical = JSON.stringify(again) === JSON.stringify(scores);
console.log(`${GAMES} games, rerun identical: ${rerunIdentical}`);
if (OUT) writeFileSync(OUT, JSON.stringify({ games: GAMES, scores, fourth, third, goPerGame: goes / GAMES, rerunIdentical }));
