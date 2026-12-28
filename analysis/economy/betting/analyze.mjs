// Summarises calibrate.mjs output as PROTOCOL.md describes. Unit of replication = league; 95% intervals resample leagues.
//   node analysis/economy/betting/analyze.mjs <outdir> [--json f.json]
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const dir = process.argv[2];
const jsonAt = process.argv.indexOf("--json");
const arms = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
  const d = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
  const arm = f.replace(/-\d+\.json$/, "");
  (arms[arm] ??= { meta: d.meta, leagues: [] }).leagues.push(...d.leagues);
}

// deterministic resampling
let seed = 20261228;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function boot(perLeague) {
  const xs = perLeague.filter((x) => Number.isFinite(x));
  if (!xs.length) return null;
  const draws = Array.from({ length: 4000 }, () => avg(xs.map(() => xs[Math.floor(rand() * xs.length)]))).sort((a, b) => a - b);
  return { mean: avg(xs), lo: draws[99], hi: draws[3899], leagues: xs.length };
}

const both = (o, k) => (o.a[k] * o.a.n + o.b[k] * o.b.n) / (o.a.n + o.b.n);
/** selections made on half A, valued on half B */
const best = (offers, k) => {
  if (!offers.length) return NaN;
  return avg([...offers].sort((x, y) => y.a.ev - x.a.ev).slice(0, k).map((o) => o.b.ev));
};

function summarise(perLeagueOffers) {
  const L = perLeagueOffers.filter((o) => o.length);
  if (!L.length) return null;
  const m = (f) => boot(L.map((offers) => avg(offers.map(f))));
  return {
    offerings: L.reduce((s, o) => s + o.length, 0),
    quoted: m((o) => o.q),
    replayed: m((o) => both(o, "win")),
    signedError: m((o) => both(o, "win") - o.q),
    absError: m((o) => Math.abs(both(o, "win") - o.q)),
    // what |error| would average from replay noise alone if every quote were exact
    noiseFloor: m((o) => Math.sqrt((2 / Math.PI) * ((o.q * (1 - o.q)) / (o.a.n + o.b.n)))),
    evAll: m((o) => both(o, "ev")),
    evBest1: boot(L.map((o) => best(o, 1))),
    evBest3: boot(L.map((o) => best(o, 3))),
    positive: boot(L.map((offers) => offers.filter((o) => o.b.ev > 0 && o.a.ev > 0).length / offers.length)),
  };
}

const tierShare = (perLeagueOffers) => {
  const L = perLeagueOffers.filter((o) => o.length);
  const within = (w) => boot(L.map((offers) => offers.filter((o) => Math.abs(both(o, "win") - o.tier / 100) <= w + 1e-12).length / offers.length));
  const quotedOff = boot(L.map((offers) => offers.filter((o) => Math.abs(o.q - o.tier / 100) > 0.1).length / offers.length));
  return { replayedWithin5: within(0.05), replayedWithin10: within(0.1), quotedMoreThan10FromTier: quotedOff };
};

const report = {};
for (const [arm, { meta, leagues }] of Object.entries(arms)) {
  const r = (report[arm] = { meta: { ...meta, seeds: leagues.map((l) => l.seed) }, markets: {}, boards: {} });
  for (const kind of ["moneyline", "spread", "total"]) {
    r.markets[kind] = summarise(leagues.map((l) => l.singles.filter((o) => o.kind === kind)));
  }
  r.markets["all singles"] = summarise(leagues.map((l) => l.singles));
  r.markets["parlay (board)"] = summarise(leagues.map((l) => l.boards.parlay.filter((o) => o.type === "parlay")));
  for (const kind of ["division", "champion"]) {
    const s = summarise(leagues.map((l) => (l.futures ?? []).filter((o) => o.kind === kind)));
    if (s) r.markets[`${kind} future`] = s;
  }
  // POST HOC (added after seeing batch a, not in PROTOCOL.md): rules that need no estimate at all
  const rules = {
    "every over": (o) => o.kind === "total" && o.key.endsWith("|over"),
    "every under": (o) => o.kind === "total" && o.key.endsWith("|under"),
    "every moneyline underdog (quoted < 50%)": (o) => o.kind === "moneyline" && o.q < 0.5,
    "every moneyline favourite": (o) => o.kind === "moneyline" && o.q >= 0.5,
    "every home spread": (o) => o.kind === "spread" && o.key.endsWith("|home"),
  };
  r.rules = Object.fromEntries(Object.entries(rules).map(([name, f]) => [name, boot(leagues.map((l) => avg(l.singles.filter(f).map((o) => both(o, "ev")))))]));
  for (const name of Object.keys(leagues[0].boards)) {
    const per = leagues.map((l) => l.boards[name]);
    const tiers = {};
    for (const tier of [75, 50, 25]) {
      const t = per.map((b) => b.filter((o) => o.tier === tier));
      const s = summarise(t);
      if (s) tiers[tier] = { ...s, ...tierShare(t) };
    }
    r.boards[name] = { ...summarise(per), ...tierShare(per), tiers, size: boot(per.map((b) => b.length)) };
  }
}

const pc = (x) => (x ? `${(100 * x.mean).toFixed(1)} [${(100 * x.lo).toFixed(1)}, ${(100 * x.hi).toFixed(1)}]` : "-");
for (const [arm, r] of Object.entries(report)) {
  console.log(`\n## ${arm}: ${r.meta.seeds.length} leagues (${r.meta.seeds.join(",")}), talent ${r.meta.talent}, window ${r.meta.window}, reference players ${r.meta.referencePlayers}\n`);
  console.log("| market | offerings | signed error | abs error (noise floor) | EV all | EV best 1 | EV best 3 | share positive in both halves |");
  console.log("|---|---|---|---|---|---|---|---|");
  const rows = [...Object.entries(r.markets), ...Object.entries(r.boards).map(([k, v]) => [`board: ${k}`, v])];
  for (const [k, s] of rows) if (s?.offerings) console.log(`| ${k} | ${s.offerings} | ${pc(s.signedError)} | ${pc(s.absError)} (${(100 * s.noiseFloor.mean).toFixed(1)}) | ${pc(s.evAll)} | ${pc(s.evBest1)} | ${pc(s.evBest3)} | ${pc(s.positive)} |`);
  console.log("\nBlind rules (post hoc), EV per unit staked: " + Object.entries(r.rules).map(([k, v]) => `${k} ${pc(v)}`).join("; "));
  console.log("\n| board | tier | quoted | replayed | abs error | within 5 | within 10 | quoted >10 from tier |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const [name, b] of Object.entries(r.boards)) for (const [tier, t] of Object.entries(b.tiers)) console.log(`| ${name} | ${tier} | ${pc(t.quoted)} | ${pc(t.replayed)} | ${pc(t.absError)} | ${pc(t.replayedWithin5)} | ${pc(t.replayedWithin10)} | ${pc(t.quotedMoreThan10FromTier)} |`);
}
if (jsonAt > 0) writeFileSync(process.argv[jsonAt + 1], JSON.stringify(report, null, 1));
