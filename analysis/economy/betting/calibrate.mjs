// Betting calibration harness (Agent C). Method: docs/BETTING_CALIBRATION.md (976dd73b) on claude/exciting-franklin-ysgrws.
//
// TRUTH is the game's own block simulation (`runBlockJob`) on the league document the server would simulate, replayed many
// times under study-only random hidden keys. QUOTES are the betting module's own pricing and board builder, fed only public
// fields from the document the window is open on. No saved league, prepared result or real league secret is read.
//
// Run from the repo root (NFL_POOL_PATH chooses the engine's rating reference; unset = the 8-player sample):
//   DATABASE_URL=postgres://unused@127.0.0.1:1/unused npx tsx --tsconfig online/tsconfig.json \
//     analysis/economy/betting/calibrate.mjs --seeds 7101,7102 --reps 500 --talent amplified --window 1 --out out.json
// (.mjs on purpose: the server imports through the "@/" alias, which the root typecheck does not know.)
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "../../../ui-source/src/state/seed.ts";
import { talentScaleOf } from "../../../ui-source/src/state/talentImpact.ts";
import { TEAMS_BY_CODE } from "../../../ui-source/src/data/teams.ts";
import { MockSimulationService } from "../../../ui-source/src/sim/MockSimulationService.ts";
import { referencePoolInfo } from "../../../src/engine/roster.ts";
import { deferBlockJobs, runBlockJob, takeBlockJobs } from "../../../online/src/blockJobs.ts";
import { advanceStage } from "../../../online/src/phases.ts";
import { buildOfferings, futureCandidates, singleCandidates } from "../../../online/src/betting/offerings.ts";
import { assertLegAllowed, combinedOddsX100, settleFromLegs, settleGameLeg } from "../../../online/src/betting/rules.ts";
import { futureOddsX100, gameBasis, moneyline, oddsX100, spread, teamStrengths, total } from "../../../online/src/betting/pricing.ts";
import { windowOf } from "../../../online/src/betting/windows.ts";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const seeds = arg("seeds", "7001").split(",").map(Number);
const reps = Number(arg("reps", "20"));
const talent = arg("talent", "amplified");
const windowNo = Number(arg("window", "1"));
const withFutures = process.argv.includes("--futures");
const outPath = arg("out", "calibration.json");
const HUMANS = 3;

const clone = (x) => JSON.parse(JSON.stringify(x));
const studyKey = () => randomBytes(32).toString("hex"); // study-only dice; never a league's secret
const run = (state, job) => runBlockJob(state, { ...job, key: studyKey() });

/** A league at the point its `window`-th betting window is open, plus the block job that will close it. */
function leagueAt(seed, window) {
  const state = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: HUMANS, talentImpact: talent });
  fillRosterGaps(state);
  // three human franchises, varied by seed, so own-team rules bite somewhere different each league
  const codes = Object.keys(state.teams).sort();
  state.gms.filter((g) => g.isHuman).forEach((g, i) => (g.teamCode = codes[(seed * 7 + i * 11) % codes.length]));
  Object.assign(state, { stage: "coachingHiring", week: 0, coachingMarket: null, readiness: {} });

  deferBlockJobs(true);
  const step = () => {
    for (const g of state.gms) state.readiness[g.id] = true;
    advanceStage(state);
    return takeBlockJobs(state);
  };
  for (const job of step()) run(state, job); // into the preseason: its games happen before the first window's block
  if (state.stage !== "preseason") throw new Error(`expected preseason, got ${state.stage}`);
  const quoteState1 = clone(state);
  let jobs = [];
  for (let i = 0; i < 4 && !jobs.some((j) => j.phase === "REG"); i++) jobs = step(); // into the regular season
  if (window === 1) return { quote: quoteState1, truthBase: state, jobs };
  // window 2: block 1 is played (once: that is the league's own history), then quoted with what is then public
  for (const job of jobs) run(state, job);
  const quote = clone(state);
  const next = step();
  return { quote, truthBase: state, jobs: next };
}

const pricingInput = (leagueId, s) => ({
  // the fields `pricingInputOf` (betting/service.ts) passes; it is not exported
  leagueId,
  season: s.season,
  players: Object.values(s.players).filter((p) => !p.retired && !p.free_agent).map((p) => ({ id: p.id, position: p.position, overall: p.overall, nfl_team: p.nfl_team, attributes: p.attributes })),
  schedule: s.schedule.filter((g) => g.phase === "REG").map((g) => ({ week: g.week, homeTeam: g.homeTeam, awayTeam: g.awayTeam })),
  teams: Object.fromEntries(Object.keys(s.teams).map((c) => [c, { conference: TEAMS_BY_CODE[c]?.conference ?? "?", division: TEAMS_BY_CODE[c]?.division ?? "?" }])),
  talentScale: talentScaleOf(s.config),
});

/** The quote for one game leg, as `legFromRequest` prices it: posted line = the half point nearest the model. */
function priceLeg(input, strengths, req) {
  const [w, home, away] = req.game.split(":");
  const basis = gameBasis(strengths, home, away);
  const line = req.kind === "spread" ? Math.round(-basis.margin * 2) / 2 : req.kind === "total" ? Math.round(basis.total * 2) / 2 : undefined;
  const o = req.kind === "moneyline" ? moneyline(basis, req.side) : req.kind === "spread" ? spread(basis, line, req.side) : total(basis, line, req.side);
  return {
    kind: req.kind,
    game: { week: Number(w), home, away },
    side: req.side,
    ...(line !== undefined ? { line } : {}),
    oddsX100: oddsX100(o, "game"),
    affects: [home, away],
    modelWin: o.win,
    modelPush: o.push,
  };
}

/** Per-$1 return of one slip in one replayed world: [returned, won, pushed]. */
function returnOf(legs, scores) {
  const results = legs.map((l) => {
    const g = scores.get(`${l.game.week}:${l.game.home}:${l.game.away}`);
    return settleGameLeg(l, { homeScore: g[0], awayScore: g[1] });
  });
  const lost = results.includes("lost");
  const live = legs.filter((_, i) => results[i] === "won");
  if (lost) return [0, 0, 0];
  if (live.length === 0) return [1, 0, 1];
  return [combinedOddsX100(live) / 100, 1, 0];
}

/** mean return - 1, win and push frequency, over one half of the replays. */
function evaluate(legs, worlds, from, to) {
  let ret = 0;
  let win = 0;
  let push = 0;
  for (let i = from; i < to; i++) {
    const [r, w, p] = returnOf(legs, worlds[i]);
    ret += r;
    win += w;
    push += p;
  }
  const n = to - from;
  return { ev: ret / n - 1, win: win / n, push: push / n, n };
}

const out = { meta: { seeds, reps, talent, window: windowNo, humans: HUMANS, referencePlayers: referencePoolInfo().players, referencePool: referencePoolInfo().path ?? null, futures: withFutures }, leagues: [] };

for (const seed of seeds) {
  const t0 = Date.now();
  const { quote, truthBase, jobs } = leagueAt(seed, windowNo);
  const win = windowOf(quote);
  const job = jobs.find((j) => j.kind === "block" && j.phase === "REG");
  if (!win || !job || job.from !== win.firstWeek) throw new Error(`window/job mismatch: ${JSON.stringify({ win, job, stage: quote.stage })}`);
  const leagueId = `study-${seed}`;
  const input = pricingInput(leagueId, quote);
  const strengths = teamStrengths(input, Object.keys(input.teams));
  const teams = quote.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode);

  // TRUTH: the same block, replayed with fresh study keys
  const worlds = [];
  const base = JSON.stringify(truthBase);
  for (let r = 0; r < reps; r++) {
    const s = JSON.parse(base);
    run(s, job);
    const scores = new Map();
    for (const g of s.games) if (g.phase === "REG" && g.week >= job.from && g.week <= job.to) scores.set(`${g.week}:${g.homeTeam}:${g.awayTeam}`, [g.homeScore, g.awayScore]);
    worlds.push(scores);
  }
  const half = Math.floor(reps / 2);
  const record = (legs) => ({ a: evaluate(legs, worlds, 0, half), b: evaluate(legs, worlds, half, reps) });

  // every single-game offering of every kind (the statistical base), then the boards a 3-GM league would actually see
  const cands = singleCandidates(input, win, new Set(["moneyline", "spread", "total"]));
  const singles = cands.map((c) => {
    const leg = priceLeg(input, strengths, c.req);
    return { kind: c.req.kind, key: c.key, q: c.p, odds: leg.oddsX100, game: c.game, ...record([leg]) };
  });

  const takeableByAll = (c) => teams.every((t) => { try { assertLegAllowed(c.leg, { ownTeam: t, excluded: new Map(), teams: input.teams }); return true; } catch { return false; } });
  const boards = {};
  const gateSets = { moneyline: ["moneyline"], spread: ["spread"], total: ["total"], singles: ["moneyline", "spread", "total"], parlay: ["moneyline", "spread", "total", "parlay"] };
  for (const [name, gates] of Object.entries(gateSets)) {
    const set = new Set(gates);
    const board = buildOfferings(singleCandidates(input, win, set), HUMANS, `${leagueId}|${win.lockKey}`, { parlays: set.has("parlay"), futures: false, takeableByAll });
    boards[name] = board.map((o) => {
      const legs = o.reqs.map((req) => priceLeg(input, strengths, req));
      return { tier: o.tier, type: o.type, kinds: o.reqs.map((q) => q.kind), q: o.p, odds: combinedOddsX100(legs), ...record(legs) };
    });
  }

  let futures;
  if (withFutures && win.futures) {
    // whole seasons: weeks 1-18 and the playoffs, no trades or free agency between blocks
    const counts = { division: {}, champion: {} };
    const n = reps;
    for (let r = 0; r < n; r++) {
      const s = JSON.parse(base);
      run(s, { ...job, from: 1, to: 18 });
      s.bracket = new MockSimulationService().seedBracket(s); // as `onStageEntered` does on entering the playoffs
      run(s, { kind: "playoffs" });
      const half2 = r < Math.floor(n / 2) ? 0 : 1;
      const bump = (m, t) => ((m[t] ??= [0, 0])[half2]++);
      // seeds are ordered codes; 1-4 in each conference are the division champions
      const winners = new Set(["AFC", "NFC"].flatMap((c) => s.bracket.seeds[c].slice(0, 4).map((x) => (typeof x === "string" ? x : x.code))));
      // division winners are each conference's top four seeds: 8 distinct teams, and a champion, every season
      if (winners.size !== 8 || !s.bracket.champion) throw new Error(`season did not finish: ${winners.size} division winners, champion ${s.bracket.champion}`);
      for (const t of winners) bump(counts.division, t);
      bump(counts.champion, s.bracket.champion);
    }
    const nA = Math.floor(n / 2);
    futures = futureCandidates(input).map((c) => {
      const got = counts[c.req.kind][c.req.team];
      const a = got ? got[0] / nA : 0;
      const b = got ? got[1] / (n - nA) : 0;
      const odds = futureOddsX100(c.p);
      const side = (p, size) => ({ ev: (p * odds) / 100 - 1, win: p, push: 0, n: size });
      return { kind: c.req.kind, team: c.req.team, q: c.p, odds, a: side(a, nA), b: side(b, n - nA) };
    });
  }

  out.leagues.push({ seed, window: win, teams, games: worlds[0].size, singles, boards, ...(futures ? { futures } : {}) });
  writeFileSync(outPath, JSON.stringify(out));
  process.stdout.write(`seed ${seed}: ${worlds[0].size} games x ${reps} reps in ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
}
process.exit(0);
