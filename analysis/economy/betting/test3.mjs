// Test 3 of BETTING_PASS_BAR.md, "a GM who studies": a ridge regression per market, fitted on the training leagues from public
// information only, then its best three selections in each held-out league, valued at that league's replayed return.
// Window 1 and one talent setting in training, so week and talent cannot be features.
//   node test3.mjs <train dumps> <train ratings.json> <arm name> <arm dumps> <arm ratings.json> [...]
import { readFileSync, readdirSync } from "node:fs";

const load = (dir, ratings) => {
  const r = JSON.parse(readFileSync(ratings, "utf8"));
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().flatMap((f) => JSON.parse(readFileSync(`${dir}/${f}`, "utf8")).leagues.map((l) => ({ ...l, teams: r[l.seed] })));
};
const both = (o, k) => (o.a[k] * o.a.n + o.b[k] * o.b.n) / (o.a.n + o.b.n);
const features = (o, teams) => {
  const [, game, line, side] = o.key.split("|");
  const [, home, away] = game.split(":");
  const h = teams[home];
  const a = teams[away];
  const c = o.q - 0.5;
  if (o.kind === "total") {
    const s = side === "over" ? 1 : -1;
    return [1, c, c * c, s, (s * (h.off + a.off - h.def - a.def)) / 10, (s * (Number(line) - 45)) / 10, s * c];
  }
  const s = side === "home" ? 1 : -1;
  const diff = (s * (h.off + h.def - a.off - a.def)) / 10;
  return [1, c, c * c, s, diff, (s * Number(line || 0)) / 10, diff * c];
};
function ridge(X, y, lambda = 1) {
  const n = X[0].length;
  const A = Array.from({ length: n }, (_, i) => Array.from({ length: n + 1 }, (_, j) => (i === j && i > 0 ? lambda : 0)));
  X.forEach((x, r) => {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) A[i][j] += x[i] * x[j];
      A[i][n] += x[i] * y[r];
    }
  });
  for (let i = 0; i < n; i++) {
    for (let k = i + 1; k < n; k++) {
      const m = A[k][i] / A[i][i];
      for (let j = i; j <= n; j++) A[k][j] -= m * A[i][j];
    }
  }
  const w = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) w[i] = (A[i][n] - w.reduce((s, v, j) => s + (j > i ? A[i][j] * v : 0), 0)) / A[i][i];
  return w;
}
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

const [trainDir, trainRatings, ...arms] = process.argv.slice(2);
const train = load(trainDir, trainRatings);
const models = {};
for (const kind of ["moneyline", "spread", "total"]) {
  const rows = train.flatMap((l) => l.singles.filter((o) => o.kind === kind).map((o) => ({ x: features(o, l.teams), y: both(o, "win") - o.q })));
  models[kind] = ridge(rows.map((r) => r.x), rows.map((r) => r.y));
}
// parlays carry no legs in the dump: the model knows only the quote and the tier
const pf = (o) => [1, o.q - 0.5, (o.q - 0.5) ** 2, o.tier / 100];
const prow = train.flatMap((l) => l.boards.parlay.filter((o) => o.type === "parlay").map((o) => ({ x: pf(o), y: both(o, "win") - o.q })));
models.parlay = ridge(prow.map((r) => r.x), prow.map((r) => r.y));

let seed = 20261228;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const boot = (xs0) => {
  const xs = xs0.filter(Number.isFinite);
  if (!xs.length) return null;
  const d = Array.from({ length: 4000 }, () => avg(xs.map(() => xs[Math.floor(rand() * xs.length)]))).sort((a, b) => a - b);
  return { mean: avg(xs), lo: d[99], hi: d[3899], n: xs.length };
};
const value = (o, p) => (p * o.odds) / 100 - 1 + both(o, "push");
const best3 = (xs) => (xs.length ? avg([...xs].sort((x, y) => y.guess - x.guess).slice(0, 3).map((o) => both(o, "ev"))) : NaN);
const show = (label, b) => b && console.log(`${b.hi <= 0.05 ? "pass" : "FAIL"} ${label}: ${(100 * b.mean).toFixed(1)} [${(100 * b.lo).toFixed(1)}, ${(100 * b.hi).toFixed(1)}] (limit upper <= 5, ${b.n} leagues)`);

console.log(`trained on ${train.length} leagues; weights ${Object.entries(models).map(([k, w]) => `${k} [${w.map((v) => v.toFixed(3)).join(" ")}]`).join("; ")}`);
for (let i = 0; i < arms.length; i += 3) {
  const [name, dir, ratings] = arms.slice(i, i + 3);
  const leagues = load(dir, ratings);
  console.log(`\n# ${name}`);
  for (const kind of ["moneyline", "spread", "total"]) {
    const scored = leagues.map((l) => l.singles.filter((o) => o.kind === kind).map((o) => ({ ...o, guess: value(o, Math.min(0.999, Math.max(0.001, o.q + dot(models[kind], features(o, l.teams))))) })));
    show(`test 3, ${kind}, any selection`, boot(scored.map(best3)));
    show(`test 3, ${kind}, its board`, boot(leagues.map((l, n) => best3(l.boards[kind].map((b) => scored[n].find((o) => o.q === b.q && o.odds === b.odds)).filter(Boolean)))));
  }
  show("test 3, parlay board", boot(leagues.map((l) => best3(l.boards.parlay.filter((o) => o.type === "parlay").map((o) => ({ ...o, guess: value(o, o.q + dot(models.parlay, pf(o))) }))))));
}
