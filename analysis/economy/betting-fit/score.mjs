// Scores a pricing model against stored ground truth (truth.mjs). The measures and the decision rule are Agent C's
// (PROTOCOL.md on claude/funny-pascal-7pz3rz): unit of replication is the league, 95% intervals resample leagues, "best"
// selections are picked on one half of the replays and valued on the other, and the blind rules need no knowledge at all.
//
//   npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/score.mjs <outdir> [--model <dir>] [--json f]
// --model is a folder holding pricing.ts and config.ts; the default is the server's. For the model before this work:
//   git show <base>:online/src/betting/pricing.ts > analysis/economy/betting-fit/_before/pricing.ts   (and config.ts)
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};
const OUT = process.argv[2];
const M = resolve(arg("model", "online/src/betting"));
const P = await import(pathToFileURL(`${M}/pricing.ts`).href);
const { setReferencePool } = await import("../../../src/engine/roster.ts");
const { loadPlayerPool, SAMPLE_POOL_PATH } = await import("../../../src/data/players.ts");
const { buildOfferings } = await import("../../../online/src/betting/offerings.ts");
const { assertLegAllowed, combinedOddsX100, settleGameLeg } = await import("../../../online/src/betting/rules.ts");

const POOLS = { sample: SAMPLE_POOL_PATH, weak: resolve(`${OUT}/pool-weak.json`), full: resolve("ui-source/src/data/pool-2026.json") };
const avg = (x) => x.reduce((a, b) => a + b, 0) / x.length;

let seed = 20261229;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
function boot(per) {
  const xs = per.filter(Number.isFinite);
  if (!xs.length) return null;
  const draws = Array.from({ length: 4000 }, () => avg(xs.map(() => xs[Math.floor(rand() * xs.length)]))).sort((a, b) => a - b);
  return { mean: avg(xs), lo: draws[99], hi: draws[3899] };
}

/** return per unit staked and win frequency of a slip over replays [from, to) */
function evaluate(legs, games, from, to) {
  let ret = 0;
  let win = 0;
  for (let i = from; i < to; i++) {
    const results = legs.map((l) => {
      const [homeScore, awayScore] = games[`${l.game.week}:${l.game.home}:${l.game.away}`][i];
      return settleGameLeg(l, { homeScore, awayScore });
    });
    if (results.includes("lost")) continue;
    const live = legs.filter((_, j) => results[j] === "won");
    if (!live.length) ret += 1;
    else {
      ret += combinedOddsX100(live) / 100;
      win++;
    }
  }
  return { ev: ret / (to - from) - 1, win: win / (to - from) };
}

const arms = {};
for (const f of readdirSync(`${OUT}/truth`).filter((x) => /-9\d{3}\.json$/.test(x)).sort()) {
  const arm = f.replace(/-\d+\.json$/, "");
  const d = JSON.parse(readFileSync(`${OUT}/truth/${f}`, "utf8"));
  setReferencePool(loadPlayerPool(POOLS[arm === "sample" || arm === "weak" ? arm : "full"]));
  const st = P.teamStrengths(d.input, Object.keys(d.input.teams));
  const reps = Object.values(d.games)[0].length;
  const half = Math.floor(reps / 2);
  const rec = (legs) => {
    const a = evaluate(legs, d.games, 0, half);
    const b = evaluate(legs, d.games, half, reps);
    return { a, b, ev: (a.ev + b.ev) / 2, win: (a.win + b.win) / 2 };
  };
  const singles = [];
  const cands = [];
  const lines = [];
  for (const g of d.input.schedule.filter((x) => x.week >= d.win.firstWeek && x.week <= d.win.lastWeek)) {
    const k = `${g.week}:${g.homeTeam}:${g.awayTeam}`;
    if (!d.games[k]) continue;
    const basis = P.gameBasis(st, g.homeTeam, g.awayTeam);
    lines.push({ m: avg(d.games[k].map((x) => x[0] - x[1])) - basis.margin, t: avg(d.games[k].map((x) => x[0] + x[1])) - basis.total });
    const gm = { week: g.week, home: g.homeTeam, away: g.awayTeam };
    const push = (kind, side, o, line) => {
      const leg = { kind, game: gm, side, ...(line !== undefined ? { line } : {}), oddsX100: P.oddsX100(o, "game"), affects: [gm.home, gm.away], text: "" };
      singles.push({ kind, side, q: o.win, ...rec([leg]) });
      cands.push({ req: { kind, game: k, side }, key: `${kind}|${k}|${side}`, game: k, market: `${kind}|${k}`, p: o.win, future: false, leg });
    };
    for (const side of ["home", "away"]) push("moneyline", side, P.moneyline(basis, side));
    const sl = P.roundHalf(-basis.margin);
    for (const side of ["home", "away"]) push("spread", side, P.spread(basis, sl, side), sl);
    const tl = P.roundHalf(basis.total);
    for (const side of ["over", "under"]) push("total", side, P.total(basis, tl, side), tl);
  }
  // three GMs' franchises, varied by seed (a board has parlays only with two or more; truth.mjs's league seats one)
  const codes = Object.keys(d.input.teams).sort();
  const gmTeams = [0, 1, 2].map((i) => codes[(d.meta.seed * 7 + i * 11) % codes.length]);
  const takeableByAll = (c) => gmTeams.every((t) => { try { assertLegAllowed(c.leg, { ownTeam: t, excluded: new Map(), teams: d.input.teams }); return true; } catch { return false; } });
  const byKey = new Map(cands.map((c) => [`${c.req.kind}|${c.req.game}|${c.req.side}`, c]));
  const parlays = buildOfferings(cands, gmTeams.length, `${d.input.leagueId}|${d.win.lockKey}`, { parlays: true, futures: false, takeableByAll })
    .filter((o) => o.type === "parlay")
    .map((o) => ({ q: o.p, ...rec(o.reqs.map((r) => byKey.get(`${r.kind}|${r.game}|${r.side}`).leg)) }));
  let futures = [];
  if (d.futures) {
    const book = P.futuresBook(d.input);
    for (const kind of ["division", "champion"]) {
      for (const team of Object.keys(d.input.teams)) {
        const q = book[kind][team];
        const got = (d.futures[kind][team] ?? 0) / d.meta.reps;
        // one set of seasons: no selection half, so only "every offering" and the error are reported
        futures.push({ kind, q, win: got, ev: (got * P.futureOddsX100(q)) / 100 - 1 });
      }
    }
  }
  (arms[arm] ??= []).push({ singles, parlays, futures, lines, reps, seed: d.meta.seed });
}

const report = {};
for (const [arm, leagues] of Object.entries(arms)) {
  const market = (pick) => {
    const L = leagues.map(pick).filter((x) => x.length);
    if (!L.length) return null;
    const m = (f) => boot(L.map((o) => avg(o.map(f))));
    const paired = L.every((o) => o[0].a);
    return {
      n: L.reduce((s, o) => s + o.length, 0),
      signed: m((o) => o.win - o.q),
      abs: m((o) => Math.abs(o.win - o.q)),
      noise: avg(L.map((o, i) => avg(o.map((x) => Math.sqrt((2 / Math.PI) * ((x.q * (1 - x.q)) / leagues[i].reps)))))),
      ev: m((o) => o.ev),
      ...(paired ? { best1: boot(L.map((o) => [...o].sort((x, y) => y.a.ev - x.a.ev)[0].b.ev)), best3: boot(L.map((o) => avg([...o].sort((x, y) => y.a.ev - x.a.ev).slice(0, 3).map((x) => x.b.ev)))) } : {}),
    };
  };
  const rule = (f) => boot(leagues.map((l) => avg(l.singles.filter(f).map((o) => o.ev))));
  report[arm] = {
    seeds: leagues.map((l) => l.seed),
    reps: leagues[0].reps,
    error: {
      margin: { bias: boot(leagues.map((l) => avg(l.lines.map((x) => x.m)))), rmse: boot(leagues.map((l) => Math.sqrt(avg(l.lines.map((x) => x.m ** 2))))) },
      total: { bias: boot(leagues.map((l) => avg(l.lines.map((x) => x.t)))), rmse: boot(leagues.map((l) => Math.sqrt(avg(l.lines.map((x) => x.t ** 2))))) },
    },
    markets: {
      moneyline: market((l) => l.singles.filter((o) => o.kind === "moneyline")),
      spread: market((l) => l.singles.filter((o) => o.kind === "spread")),
      total: market((l) => l.singles.filter((o) => o.kind === "total")),
      parlay: market((l) => l.parlays),
      division: market((l) => l.futures.filter((o) => o.kind === "division")),
      champion: market((l) => l.futures.filter((o) => o.kind === "champion")),
    },
    rules: {
      "every over": rule((o) => o.kind === "total" && o.side === "over"),
      "every under": rule((o) => o.kind === "total" && o.side === "under"),
      "every underdog": rule((o) => o.kind === "moneyline" && o.q < 0.5),
      "every favourite": rule((o) => o.kind === "moneyline" && o.q >= 0.5),
      "every home spread": rule((o) => o.kind === "spread" && o.side === "home"),
      "every away spread": rule((o) => o.kind === "spread" && o.side === "away"),
      "every home moneyline": rule((o) => o.kind === "moneyline" && o.side === "home"),
      "every away moneyline": rule((o) => o.kind === "moneyline" && o.side === "away"),
    },
  };
}

const pc = (x) => (x ? `${(100 * x.mean).toFixed(1)} [${(100 * x.lo).toFixed(1)}, ${(100 * x.hi).toFixed(1)}]` : "-");
const pt = (x) => (x ? `${x.mean.toFixed(2)} [${x.lo.toFixed(2)}, ${x.hi.toFixed(2)}]` : "-");
for (const [arm, r] of Object.entries(report)) {
  console.log(`\n## ${arm}: ${r.seeds.length} leagues (${r.seeds.join(",")}), ${r.reps} replays`);
  console.log(`points: margin bias ${pt(r.error.margin.bias)} rmse ${pt(r.error.margin.rmse)}; total bias ${pt(r.error.total.bias)} rmse ${pt(r.error.total.rmse)}`);
  console.log("| market | n | signed err % | abs err % (noise) | EV all % | EV best 3 % |");
  console.log("|---|---|---|---|---|---|");
  for (const [k, s] of Object.entries(r.markets)) if (s) console.log(`| ${k} | ${s.n} | ${pc(s.signed)} | ${pc(s.abs)} (${(100 * s.noise).toFixed(1)}) | ${pc(s.ev)} | ${pc(s.best3)} |`);
  console.log("blind rules, EV %: " + Object.entries(r.rules).map(([k, v]) => `${k} ${pc(v)}`).join("; "));
}
if (arg("json")) writeFileSync(arg("json"), JSON.stringify(report, null, 1));
process.exit(0);
