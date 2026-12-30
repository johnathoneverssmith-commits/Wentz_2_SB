// Ground truth for the betting book: one league per seed, the same block replayed many times under study-only keys.
// The method (league set-up and replay) is Agent C's harness (analysis/economy/betting/calibrate.mjs on
// claude/funny-pascal-7pz3rz); unlike it, this file stores the outcomes and the PUBLIC pricing inputs, so any pricing
// model can be scored afterwards (score.mjs) on the same worlds without simulating again.
//
//   DATABASE_URL=postgres://unused@127.0.0.1:1/unused [NFL_POOL_PATH=<reference pool>] npx tsx --tsconfig online/tsconfig.json \
//     analysis/economy/betting-fit/truth.mjs --seeds 8101 --reps 200 --talent amplified --window 1 [--futures] --out f.json
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "../../../ui-source/src/state/seed.ts";
import { talentScaleOf } from "../../../ui-source/src/state/talentImpact.ts";
import { TEAMS_BY_CODE } from "../../../ui-source/src/data/teams.ts";
import { MockSimulationService } from "../../../ui-source/src/sim/MockSimulationService.ts";
import { referencePoolInfo } from "../../../src/engine/roster.ts";
import { deferBlockJobs, runBlockJob, takeBlockJobs } from "../../../online/src/blockJobs.ts";
import { advanceStage } from "../../../online/src/phases.ts";
import { windowOf } from "../../../online/src/betting/windows.ts";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const seed = Number(arg("seeds", "8001"));
const reps = Number(arg("reps", "20"));
const talent = arg("talent", "amplified");
const windowNo = Number(arg("window", "1"));
const withFutures = process.argv.includes("--futures");
const outPath = arg("out", "truth.json");
const HUMANS = 3;

const clone = (x) => JSON.parse(JSON.stringify(x));
const run = (state, job) => runBlockJob(state, { ...job, key: randomBytes(32).toString("hex") });

const state = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: HUMANS, talentImpact: talent });
fillRosterGaps(state);
const codes = Object.keys(state.teams).sort();
state.gms.filter((g) => g.isHuman).forEach((g, i) => (g.teamCode = codes[(seed * 7 + i * 11) % codes.length]));
Object.assign(state, { stage: "coachingHiring", week: 0, coachingMarket: null, readiness: {} });
deferBlockJobs(true);
const step = () => {
  for (const g of state.gms) state.readiness[g.id] = true;
  advanceStage(state);
  return takeBlockJobs(state);
};
for (const job of step()) run(state, job);
if (state.stage !== "preseason") throw new Error(`expected preseason, got ${state.stage}`);
let quote = clone(state);
let jobs = [];
for (let i = 0; i < 4 && !jobs.some((j) => j.phase === "REG"); i++) jobs = step();
if (windowNo === 2) {
  for (const job of jobs) run(state, job);
  quote = clone(state);
  jobs = step();
}
const win = windowOf(quote);
const job = jobs.find((j) => j.kind === "block" && j.phase === "REG");
if (!win || !job || job.from !== win.firstWeek) throw new Error(`window/job mismatch: ${JSON.stringify({ win, job })}`);

const signed = Object.values(quote.players).filter((p) => !p.retired && !p.free_agent);
const out = {
  meta: { seed, reps, talent, window: windowNo, reference: referencePoolInfo().version.slice(0, 16), referencePlayers: referencePoolInfo().players },
  win,
  humanTeams: quote.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode),
  input: {
    leagueId: `study-${seed}`,
    season: quote.season,
    players: signed,
    schedule: quote.schedule.filter((g) => g.phase === "REG").map((g) => ({ week: g.week, homeTeam: g.homeTeam, awayTeam: g.awayTeam })),
    teams: Object.fromEntries(Object.keys(quote.teams).map((c) => [c, { conference: TEAMS_BY_CODE[c]?.conference ?? "?", division: TEAMS_BY_CODE[c]?.division ?? "?" }])),
    talentScale: talentScaleOf(quote.config),
  },
  games: {},
};

const base = JSON.stringify(state);
const t0 = Date.now();
for (let r = 0; r < reps; r++) {
  const s = JSON.parse(base);
  run(s, job);
  for (const g of s.games) {
    if (g.phase !== "REG" || g.week < job.from || g.week > job.to) continue;
    (out.games[`${g.week}:${g.homeTeam}:${g.awayTeam}`] ??= []).push([g.homeScore, g.awayScore]);
  }
}
if (withFutures && win.futures) {
  const counts = { division: {}, champion: {} };
  for (let r = 0; r < reps; r++) {
    const s = JSON.parse(base);
    run(s, { ...job, from: 1, to: 18 });
    s.bracket = new MockSimulationService().seedBracket(s);
    run(s, { kind: "playoffs" });
    const winners = new Set(["AFC", "NFC"].flatMap((c) => s.bracket.seeds[c].slice(0, 4).map((x) => (typeof x === "string" ? x : x.code))));
    if (winners.size !== 8 || !s.bracket.champion) throw new Error("season did not finish");
    for (const t of winners) counts.division[t] = (counts.division[t] ?? 0) + 1;
    counts.champion[s.bracket.champion] = (counts.champion[s.bracket.champion] ?? 0) + 1;
  }
  out.futures = counts;
}
writeFileSync(outPath, JSON.stringify(out));
process.stdout.write(`seed ${seed}: ${Object.keys(out.games).length} games x ${reps} in ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
process.exit(0);
