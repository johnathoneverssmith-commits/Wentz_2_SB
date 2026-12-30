// FEASIBILITY STUDY, not product code: what would a book that SIMULATES each matchup score on Agent C's pass bar
// (BETTING_PASS_BAR.md on claude/funny-pascal-7pz3rz), and how many replays would it need?
//
// Input: data/sim-truth-9801-9808.json.gz (the replay scores of eight leagues, 800 per game, made by truth.mjs). The first
// TRUTH_FROM replays are the book's (independent study keys, so as good as its own seeds); the rest are truth, split in half
// (select on one, value on the other). The book is the idealised one: it simulates the very document the block is played
// from, so it has no model error, only sampling error. Test 4 is scored per board, as Agent C's analyze.mjs does.
//
//   DATABASE_URL=postgres://unused@127.0.0.1:1/unused npx tsx --tsconfig online/tsconfig.json \
//     analysis/economy/betting-fit/sim-bar.mjs <truth .json.gz> --n 100,200,400 [--price empirical|normal] [--lines half] [--hold 0.045]
//     [--dump <dir>]   (calibrate.mjs's output format, so `analyze.mjs <dir>/<n> --bar` scores it independently)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import { buildOfferings } from "../../../online/src/betting/offerings.ts";
import { MAX_ODDS_X100, MIN_ODDS_X100 } from "../../../online/src/betting/config.ts";
import { phi, roundHalf } from "../../../online/src/betting/pricing.ts";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const source = process.argv[2];
const halfOnly = arg("lines", "any") === "half";
const dump = arg("dump", "");
// a larger margin than the book's 4.5% (which is provisional), e.g. `--hold 0.1`
const hold = Number(arg("hold", "0.045"));
const sizes = arg("n", "100,200,400").split(",").map(Number);
const method = arg("price", "empirical");
const TRUTH_FROM = 400;
const TARGETS = [0.25, 0.5, 0.75];
const HUMANS = 3;

const leagues = JSON.parse(gunzipSync(readFileSync(source)));
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs, m) => Math.sqrt(avg(xs.map((x) => (x - m) ** 2)));

let seed = 20261230;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
function boot(perLeague) {
  const xs = perLeague.filter(Number.isFinite);
  const draws = Array.from({ length: 4000 }, () => avg(xs.map(() => xs[Math.floor(rand() * xs.length)]))).sort((a, b) => a - b);
  return { mean: avg(xs), lo: draws[99], hi: draws[3899] };
}

/** The line whose chance of `value > line` is nearest `target`, on the half points around the sample. */
const lineFor = (mean, spreadSd, target) => {
  let lo = -6 * spreadSd;
  let hi = 6 * spreadSd;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (phi(mid / spreadSd) < 1 - target) lo = mid;
    else hi = mid;
  }
  // `--lines half`: only x.5 lines, so no bet can push
  return halfOnly ? Math.floor(mean + lo) + 0.5 : roundHalf(mean + lo);
};

/** win and push of `value > line` in a sample, or in the normal fitted to it. */
function chance(values, mean, spreadSd, line) {
  if (method === "empirical") {
    const win = values.filter((v) => v > line).length;
    const push = values.filter((v) => v === line).length;
    return { win: (win + 0.5) / (values.length + 1), push: push / values.length };
  }
  const whole = Number.isInteger(line);
  const push = whole ? phi((line + 0.5 - mean) / spreadSd) - phi((line - 0.5 - mean) / spreadSd) : 0;
  return { win: 1 - phi((line + (whole ? 0.5 : 0) - mean) / spreadSd), push };
}

/** the offered odds: the book's own rounding and limits, at `hold` */
const priced = (o) => {
  const q = o.win / Math.max(o.win + (1 - o.win - o.push), 1e-9);
  return Math.min(MAX_ODDS_X100, Math.max(MIN_ODDS_X100, Math.round((100 * (1 - hold)) / Math.max(q, 1e-6)))) / 100;
};

/** every selection the simulating book would quote for one league, from its first n replays. */
function quotes(league, n) {
  const games = Object.entries(league.games).map(([game, scores]) => {
    const book = scores.slice(0, n);
    const margins = book.map(([h, a]) => h - a);
    const totals = book.map(([h, a]) => h + a);
    return { game, scores, margins, totals, m: avg(margins), t: avg(totals) };
  });
  // within-game spread pooled over the block: far less noisy than one game's own
  const mSd = Math.sqrt(avg(games.map((g) => sd(g.margins, g.m) ** 2)));
  const tSd = Math.sqrt(avg(games.map((g) => sd(g.totals, g.t) ** 2)));
  const out = [];
  for (const g of games) {
    const [, home, away] = g.game.split(":");
    const add = (kind, side, line, o, settle) => out.push({ kind, side, line, game: g.game, home, away, q: o.win, odds: priced(o), scores: g.scores, settle });
    // moneyline: a tie is a push, but ties are far rarer (overtime) than a normal margin says, so none is priced
    const won = method === "empirical" ? chance(g.margins, g.m, mSd, 0).win : phi(g.m / mSd);
    const ml = { win: won, push: 0 };
    const mlNeg = { win: 1 - won, push: 0 };
    add("moneyline", "home", undefined, ml, ([h, a]) => (h > a ? 1 : h === a ? 0 : -1));
    add("moneyline", "away", undefined, mlNeg, ([h, a]) => (a > h ? 1 : h === a ? 0 : -1));
    for (const target of TARGETS) {
      // home covers `line` when margin + line > 0, i.e. margin > -line
      const need = lineFor(g.m, mSd, target);
      const home_ = chance(g.margins, g.m, mSd, need);
      const sign = (d) => (d > 0 ? 1 : d === 0 ? 0 : -1);
      add("spread", "home", -need, home_, ([h, a]) => sign(h - a - need));
      add("spread", "away", -need, { win: 1 - home_.win - home_.push, push: home_.push }, ([h, a]) => sign(need - (h - a)));
      const over = lineFor(g.t, tSd, target);
      const o = chance(g.totals, g.t, tSd, over);
      add("total", "over", over, o, ([h, a]) => sign(h + a - over));
      add("total", "under", over, { win: 1 - o.win - o.push, push: o.push }, ([h, a]) => sign(over - (h + a)));
    }
  }
  return out;
}

/** replayed win frequency and return per point staked of a slip, over replays [from, to). */
function evaluate(legs, from, to) {
  let ret = 0;
  let won = 0;
  for (let i = from; i < to; i++) {
    let odds = 1;
    let lost = false;
    let live = 0;
    for (const l of legs) {
      const r = l.settle(l.scores[i]);
      if (r < 0) lost = true;
      if (r > 0) (live++, (odds *= l.odds));
    }
    if (lost) continue;
    ret += odds;
    if (live) won++;
  }
  return { ev: ret / (to - from) - 1, win: won / (to - from), n: to - from };
}
const record = (legs, q) => {
  const reps = legs[0].scores.length;
  const half = TRUTH_FROM + Math.floor((reps - TRUTH_FROM) / 2);
  return { q, a: evaluate(legs, TRUTH_FROM, half), b: evaluate(legs, half, reps) };
};
const both = (o, k) => (o.a[k] + o.b[k]) / 2;
const noise = (o) => Math.sqrt((2 / Math.PI) * ((o.q * (1 - o.q)) / (o.a.n + o.b.n)));

/** the product's own board builder over these quotes (tiers, one side per game, parlays). */
function board(league, list, kinds, parlays) {
  const cands = list.filter((x) => kinds.includes(x.kind)).map((x) => {
    const leg = { kind: x.kind, game: { week: Number(x.game.split(":")[0]), home: x.home, away: x.away }, side: x.side, ...(x.line !== undefined ? { line: x.line } : {}), oddsX100: 100, affects: [x.home, x.away], text: x.kind };
    return { req: { kind: x.kind, game: x.game, side: x.side }, key: `${x.kind}|${x.game}|${x.line ?? ""}|${x.side}`, game: x.game, market: `${x.kind}|${x.game}`, p: x.q, future: false, leg, x };
  });
  const mine = new Set(league.humanTeams);
  const own = (c) => c.x.kind !== "moneyline" && (mine.has(c.x.home) || mine.has(c.x.away));
  const built = buildOfferings(cands, HUMANS, `${league.leagueId}`, { parlays, futures: false, takeableByAll: (c) => !own(c) });
  return built.map((o) => {
    // by identity: a game has several lines per side, and a request names none
    const legs = o.reqs.map((r) => cands.find((c) => c.req === r).x);
    return { tier: o.tier, type: o.type, kinds: o.reqs.map((r) => r.kind), ...record(legs, o.p) };
  });
}

const pc = (x) => (100 * x).toFixed(1);
for (const n of sizes) {
  const data = leagues.map((l) => {
    const list = quotes(l, n);
    return {
      singles: list.map((x) => ({ kind: x.kind, side: x.side, key: `${x.kind}|${x.game}|${x.line ?? ""}|${x.side}`, ...record([x], x.q) })),
      boards: { moneyline: board(l, list, ["moneyline"], false), spread: board(l, list, ["spread"], false), total: board(l, list, ["total"], false), parlay: board(l, list, ["moneyline", "spread", "total"], true) },
    };
  });
  if (dump) {
    mkdirSync(`${dump}/${n}`, { recursive: true });
    data.forEach((d, i) => writeFileSync(`${dump}/${n}/main-${leagues[i].seed}.json`, JSON.stringify({ meta: leagues[i].meta, leagues: [{ seed: leagues[i].seed, ...d }] })));
  }
  console.log(`\n## book of ${n} replays per game, ${method} pricing, ${leagues.length} leagues`);
  for (const market of ["moneyline", "spread", "total", "parlay"]) {
    const pick = (d) => (market === "parlay" ? d.boards.parlay.filter((o) => o.type === "parlay") : d.singles.filter((o) => o.kind === market));
    const upper = (name, f, limit) => {
      const b = boot(data.map((d) => { const xs = f(d); return xs.length ? avg(xs.map((o) => both(o, "ev"))) : NaN; }));
      return `${b.hi <= limit ? "pass" : "FAIL"} ${name} ${pc(b.mean)} [${pc(b.lo)}, ${pc(b.hi)}]`;
    };
    const rules = [["all", () => true], ["q<30", (o) => o.q < 0.3], ["q30-70", (o) => o.q >= 0.3 && o.q <= 0.7], ["q>70", (o) => o.q > 0.7]];
    if (market === "moneyline" || market === "spread") rules.push(["home", (o) => o.side === "home"], ["away", (o) => o.side === "away"]);
    if (market === "total") rules.push(["over", (o) => o.side === "over"], ["under", (o) => o.side === "under"]);
    if (market === "moneyline") rules.push(["favourite", (o) => o.q >= 0.5], ["underdog", (o) => o.q < 0.5]);
    const blind = rules.map(([name, f]) => upper(name, (d) => pick(d).filter(f), 0));
    for (const tier of TARGETS.map((t) => 100 * t)) blind.push(upper(`board ${tier}`, (d) => d.boards[market].filter((o) => o.tier === tier), 0));
    // test 4: the best three PER BOARD (the parlay market: the parlays on the parlay board), chosen on one half, valued on the other
    const top = (xs) => avg([...xs].sort((x, y) => y.a.ev - x.a.ev).slice(0, 3).map((o) => o.b.ev));
    const best = boot(data.map((d) => top(market === "parlay" ? pick(d) : d.boards[market])));
    const ofAll = boot(data.map((d) => top(pick(d))));
    const signed = boot(data.map((d) => avg(pick(d).map((o) => both(o, "win") - o.q))));
    const excess = boot(data.map((d) => avg(pick(d).map((o) => Math.abs(both(o, "win") - o.q) - noise(o)))));
    const tiers = TARGETS.map((t) => {
      const all = data.flatMap((d) => d.boards[market].filter((o) => o.tier === 100 * t));
      const off = all.filter((o) => Math.abs(o.q - t) > 0.1).length;
      const gap = all.length ? avg(all.map((o) => both(o, "win") - o.q)) : NaN;
      return `${all.length && !off && Math.abs(gap) <= 0.05 ? "pass" : "FAIL"} ${100 * t}: ${off}/${all.length} off tier, gap ${pc(gap)}`;
    });
    console.log(`### ${market}`);
    console.log(`  test 2: ${blind.join("; ")}`);
    console.log(`  test 4: ${best.hi <= 0.15 ? "pass" : "FAIL"} best 3 per board ${pc(best.mean)} [${pc(best.lo)}, ${pc(best.hi)}] (limit upper 15); not the bar's test, best 3 of every selection ${pc(ofAll.mean)} [${pc(ofAll.lo)}, ${pc(ofAll.hi)}]`);
    console.log(`  test 5: ${Math.abs(signed.mean) <= 0.015 && excess.hi <= 0.02 ? "pass" : "FAIL"} signed ${pc(signed.mean)} (limit 1.5); abs error above noise ${pc(excess.mean)}, upper ${pc(excess.hi)} (limit 2)`);
    console.log(`  test 6: ${tiers.join("; ")}`);
  }
}
process.exit(0);
