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

// ---- the pass bar (docs/review/agent-c/BETTING_PASS_BAR.md): upper bounds per market ----
if (process.argv.includes("--bar")) {
  const ev = (o) => both(o, "ev");
  const per = (leagues, pick) => boot(leagues.map((l) => { const xs = pick(l); return xs.length ? avg(xs.map(ev)) : NaN; }));
  const show = (label, b, limit) => b && console.log(`${b.hi <= limit ? "pass" : "FAIL"} ${label}: ${(100 * b.mean).toFixed(1)} [${(100 * b.lo).toFixed(1)}, ${(100 * b.hi).toFixed(1)}] (limit upper <= ${100 * limit}, ${b.leagues} leagues)`);
  for (const [arm, { leagues }] of Object.entries(arms)) {
    console.log(`\n# pass bar, arm ${arm}`);
    const groups = {
      moneyline: (l) => l.singles.filter((o) => o.kind === "moneyline"),
      spread: (l) => l.singles.filter((o) => o.kind === "spread"),
      total: (l) => l.singles.filter((o) => o.kind === "total"),
      parlay: (l) => l.boards.parlay.filter((o) => o.type === "parlay"),
      division: (l) => (l.futures ?? []).filter((o) => o.kind === "division"),
      champion: (l) => (l.futures ?? []).filter((o) => o.kind === "champion"),
    };
    for (const [name, g] of Object.entries(groups)) {
      if (!leagues.some((l) => g(l).length)) continue;
      console.log(`## ${name}`);
      const rules = { "every selection": () => true, "quoted under 30%": (o) => o.q < 0.3, "quoted 30-70%": (o) => o.q >= 0.3 && o.q <= 0.7, "quoted over 70%": (o) => o.q > 0.7 };
      if (name === "moneyline") Object.assign(rules, { "every home": (o) => o.key.endsWith("|home"), "every away": (o) => o.key.endsWith("|away"), "every favourite": (o) => o.q >= 0.5, "every underdog": (o) => o.q < 0.5 });
      if (name === "spread") Object.assign(rules, { "every home": (o) => o.key.endsWith("|home"), "every away": (o) => o.key.endsWith("|away") });
      if (name === "total") Object.assign(rules, { "every over": (o) => o.key.endsWith("|over"), "every under": (o) => o.key.endsWith("|under") });
      for (const [r, f] of Object.entries(rules)) show(`test 2, ${r}`, per(leagues, (l) => g(l).filter(f)), 0);
      for (const tier of [75, 50, 25]) show(`test 2, board tier ${tier}`, per(leagues, (l) => (l.boards[name] ?? []).filter((o) => o.tier === tier)), 0);
      // The bar's text says best three PER BOARD. A game market is read off its own board (the parlay market: the parlays on
      // the parlay board). Futures boards are not built by the harness, so for them it is every selection (stricter).
      const offered = (l) => (name === "parlay" ? g(l) : (l.boards[name] ?? g(l)));
      show("test 4, best 3 per board", boot(leagues.map((l) => best(offered(l), 3))), 0.15);
      const anySelection = boot(leagues.map((l) => best(g(l), 3)));
      console.log(`info, best 3 of every selection (not the bar's test): ${(100 * anySelection.mean).toFixed(1)} [${(100 * anySelection.lo).toFixed(1)}, ${(100 * anySelection.hi).toFixed(1)}]`);
      const L = leagues.map(g).filter((x) => x.length);
      const signed = boot(L.map((x) => avg(x.map((o) => both(o, "win") - o.q))));
      const excess = boot(L.map((x) => avg(x.map((o) => Math.abs(both(o, "win") - o.q) - Math.sqrt((2 / Math.PI) * ((o.q * (1 - o.q)) / (o.a.n + o.b.n)))))));
      console.log(`${Math.abs(signed.mean) <= 0.015 ? "pass" : "FAIL"} test 5, mean signed error ${(100 * signed.mean).toFixed(1)} points (limit 1.5)`);
      console.log(`${excess.hi <= 0.02 ? "pass" : "FAIL"} test 5, abs error above noise floor ${(100 * excess.mean).toFixed(1)}, upper ${(100 * excess.hi).toFixed(1)} (limit 2)`);
      const boards = leagues.map((l) => l.boards[name]).filter(Boolean);
      for (const tier of boards.length ? [75, 50, 25] : []) {
        const t = boards.map((b) => b.filter((o) => o.tier === tier));
        const all = t.flat();
        if (!all.length) { console.log(`FAIL test 6, tier ${tier}: no offerings`); continue; }
        const off = all.filter((o) => Math.abs(o.q - tier / 100) > 0.1).length;
        const gap = avg(t.filter((x) => x.length).map((x) => avg(x.map((o) => both(o, "win"))) - avg(x.map((o) => o.q))));
        console.log(`${off === 0 && Math.abs(gap) <= 0.05 ? "pass" : "FAIL"} test 6, tier ${tier}: ${off}/${all.length} quoted over 10 points from the tier; replayed minus quoted ${(100 * gap).toFixed(1)} (limit 5)`);
      }
    }
  }
}
