// Fits the book's linear map from the engine's matchup shifts to expected points, and its two standard deviations, on the
// TRAINING truth only. Refuses a file whose seed is in a held-out range.
//   npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/fit.mjs <outdir>
import { readFileSync, readdirSync } from "node:fs";

const D = `${process.argv[2]}/truth`;
const FULL = `${process.cwd()}/ui-source/src/data/pool-2026.json`;
const avg = (x) => x.reduce((a, b) => a + b, 0) / x.length;

// one process per reference pool: the engine's reference is process state
const { setReferencePool } = await import("../../../src/engine/roster.ts");
const { pointsTerms, TERMS } = await import("../../../online/src/betting/matchup.ts");
const { Roster } = await import("../../../src/engine/roster.ts");
const { loadPlayerPool, SAMPLE_POOL_PATH } = await import("../../../src/data/players.ts");

const rows = [];
const files = readdirSync(D).filter((f) => !/-9\d{3}\.json$/.test(f) && /-8\d{3}\.json$/.test(f)).sort();
for (const f of files) {
  const d = JSON.parse(readFileSync(`${D}/${f}`, "utf8"));
  setReferencePool(loadPlayerPool(d.meta.referencePlayers > 100 ? FULL : SAMPLE_POOL_PATH));
  const by = {};
  for (const p of d.input.players) (by[p.nfl_team] ??= []).push(p);
  const ros = Object.fromEntries(Object.entries(by).map(([c, ps]) => [c, new Roster(c, ps)]));
  const t = d.input.talentScale;
  for (const [k, w] of Object.entries(d.games)) {
    const [, h, a] = k.split(":");
    for (const [off, def, side] of [[h, a, 0], [a, h, 1]]) {
      rows.push({ arm: f.replace(/-\d+\.json$/, ""), terms: pointsTerms(ros[off], ros[def], t, side === 0), pts: avg(w.map((x) => x[side])), world: w });
    }
  }
}

/** ordinary least squares */
function ols(X, y) {
  const n = X[0].length;
  const A = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  X.forEach((x, r) => {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) A[i][j] += x[i] * x[j];
      A[i][n] += x[i] * y[r];
    }
  });
  for (let i = 0; i < n; i++) A[i][i] += 1e-8;
  for (let i = 0; i < n; i++) {
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const m = A[r][i] / A[i][i];
      for (let c = i; c <= n; c++) A[r][c] -= m * A[i][c];
    }
  }
  return A.map((row, i) => row[n] / row[i]);
}

const design = (r) => TERMS.map((n) => r.terms[n]);
const beta = ols(rows.map(design), rows.map((r) => r.pts));
const predict = (r) => design(r).reduce((s, v, i) => s + v * beta[i], 0);
console.log("coefficients", JSON.stringify(Object.fromEntries(TERMS.map((n, i) => [n, +beta[i].toFixed(3)]))));

// pairs: rows come home, away
const games = [];
for (let i = 0; i < rows.length; i += 2) games.push({ arm: rows[i].arm, m: predict(rows[i]) - predict(rows[i + 1]), tot: predict(rows[i]) + predict(rows[i + 1]), world: rows[i].world });
for (const arm of [...new Set(games.map((g) => g.arm))]) {
  const G = games.filter((g) => g.arm === arm);
  const em = G.map((g) => avg(g.world.map((x) => x[0] - x[1])) - g.m);
  const et = G.map((g) => avg(g.world.map((x) => x[0] + x[1])) - g.tot);
  const vm = avg(G.map((g) => avg(g.world.map((x) => (x[0] - x[1] - g.m) ** 2))));
  const vt = avg(G.map((g) => avg(g.world.map((x) => (x[0] + x[1] - g.tot) ** 2))));
  console.log(arm, "games", G.length, "margin err mean", avg(em).toFixed(2), "rmse", Math.sqrt(avg(em.map((e) => e * e))).toFixed(2), "| total err mean", avg(et).toFixed(2), "rmse", Math.sqrt(avg(et.map((e) => e * e))).toFixed(2), "| predictive sd margin", Math.sqrt(vm).toFixed(2), "total", Math.sqrt(vt).toFixed(2));
}
const vm = avg(games.map((g) => avg(g.world.map((x) => (x[0] - x[1] - g.m) ** 2))));
const vt = avg(games.map((g) => avg(g.world.map((x) => (x[0] + x[1] - g.tot) ** 2))));
console.log("pooled predictive sd: margin", Math.sqrt(vm).toFixed(2), "total", Math.sqrt(vt).toFixed(2));
