// Study data for the server's book (online/src/betting/bookSim.ts), one file per league:
//   truth: the REAL league document, the advance drawn once (as Agent C's harness does), week 1 replayed --truth times;
//   book:  the server's book on the public copy, --book replays with its own dice (default: what the server plays).
//
//   DATABASE_URL=postgres://unused@127.0.0.1:1/unused NFL_POOL_PATH=<pool> npx tsx --tsconfig online/tsconfig.json \
//     analysis/economy/betting-fit/week.mjs --seed 1 --truth 400 --book 400 --talent amplified --window 1 --out f.json
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "../../../ui-source/src/state/seed.ts";
import { publicCopy, replayWeek } from "../../../online/src/betting/bookSim.ts";
import { bookReplays } from "../../../online/src/betting/config.ts";
import { windowOf } from "../../../online/src/betting/windows.ts";
import { deferBlockJobs, runBlockJob, takeBlockJobs } from "../../../online/src/blockJobs.ts";
import { simulateBlock } from "../../../online/src/blocks.ts";
import { withHiddenDraws } from "../../../online/src/hiddenDraws.ts";
import { advanceStage } from "../../../online/src/phases.ts";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const seed = Number(arg("seed", "1"));
const nTruth = Number(arg("truth", "400"));
const talent = arg("talent", "amplified");
// as the server plays it: more at Extreme
const nBook = Number(arg("book", String(bookReplays(talent === "extreme" ? 2 : 1))));
const windowNo = Number(arg("window", "1"));
const HUMANS = Number(arg("humans", "3"));

const run = (s, job) => runBlockJob(s, { ...job, key: randomBytes(32).toString("hex") });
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
const toBlock = () => {
  let jobs = [];
  for (let i = 0; i < 4 && !jobs.some((j) => j.phase === "REG"); i++) jobs = step();
  return jobs;
};
if (windowNo === 2) for (const job of toBlock()) run(state, job);

const quote = structuredClone(state);
const win = windowOf(quote);
const week = win.firstWeek;
const t0 = Date.now();

const text = JSON.stringify(publicCopy(quote));
const book = {};
for (let i = 0; i < nBook; i++) for (const g of replayWeek(text, week, randomBytes(32))) (book[g.game] ??= []).push([g.home, g.away]);
const bookMs = Date.now() - t0;

if (!toBlock().some((j) => j.from === week)) throw new Error("window mismatch");
const base = JSON.stringify(state);
const truth = {};
for (let i = 0; i < nTruth; i++) {
  const s = JSON.parse(base);
  withHiddenDraws(randomBytes(32), () => simulateBlock(s, "REG", week, week, { from: week, to: week + 1 }));
  for (const g of s.games) if (g.phase === "REG" && g.week === week) (truth[`${g.week}:${g.homeTeam}:${g.awayTeam}`] ??= []).push([g.homeScore, g.awayScore]);
}
// every GM's team, for the board's own-team exclusions (the seeded league marks only the first GM human)
const humanTeams = Array.from({ length: HUMANS }, (_, i) => codes[(seed * 7 + i * 11) % codes.length]);
writeFileSync(arg("out", "week.json"), JSON.stringify({ seed, talent, window: windowNo, week, leagueId: `study-${seed}`, humanTeams, book, truth }));
process.stdout.write(`seed ${seed}: ${Object.keys(truth).length} games; book ${nBook} replays ${(bookMs / 1000).toFixed(0)} s; total ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
process.exit(0);
