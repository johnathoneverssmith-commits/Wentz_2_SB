/**
 * Measures block precomputation on a real database: an ordinary press, a press that reuses a prepared block, a press
 * right after an edit invalidated it, what preparing costs, and what a foreground press costs while a preparation runs.
 *
 *   DATABASE_URL=postgres://... npx tsx dev/bench-prepare.ts [runs]
 *
 * Same document, same machine, same process, same worker pool for every row; only whether a prepared block exists differs.
 */
import { Worker } from "node:worker_threads";

import { fillRosterGaps } from "@/state/seed.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { DEFAULT_PLAN } from "@/state/gamePlan.ts";

import { readHiddenKey } from "../src/hiddenDraws.js";
import { deferBlockJobs } from "../src/blockJobs.js";
import { pool, readLeague } from "../src/db.js";
import { actorFor, saveGamePlan } from "../src/actions.js";
import { readyUp } from "../src/phases.js";
import { prepareStats, setPrepWorkerFactoryForTest, shutdownPreparation, startPreparation } from "../src/prepare.js";
import { setWorkerFactoryForTest, shutdownSimPool } from "../src/simPool.js";
import { dropFixture, makeFixture, readRow, writeRow } from "../test/helpers/prepare-fixture.js";

const runs = Number(process.argv[2] ?? 3);
const real = (file: string) => () => new Worker(new URL(file, import.meta.url), { execArgv: ["--import", "tsx"] }); // run from online/
deferBlockJobs(true);
setWorkerFactoryForTest(real("../src/simWorker.ts")); // the foreground pool, as in production
setPrepWorkerFactoryForTest(real("../src/prepWorker.ts"));

const log: Record<string, any>[] = [];
const original = console.log;
console.log = (...a: unknown[]) => {
  const line = a.join(" ");
  if (line.startsWith("block-prep ")) log.push(JSON.parse(line.slice(11)));
};
const say = (s: string) => process.stdout.write(s + "\n");
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 120_000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

const f = await makeFixture(pool, "bench");
const gb = f.seat("GB");
let tick = 0;
const touch = () => saveGamePlan(gb, { ...DEFAULT_PLAN, blitz: 5 + (tick++ % 60) });

async function park(kind: "PRE" | "REG"): Promise<() => Promise<void>> {
  const { state } = await readRow(pool, f.leagueId);
  if (!Object.values(state.players).some((p) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
  state.stage = kind === "PRE" ? "offseasonDepthChart" : "regularSeason";
  state.readiness = {};
  state.games = [];
  state.week = 1;
  state.gamePlans = {};
  delete (state as { statLedger?: unknown }).statLedger;
  if (kind === "REG") state.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
  await writeRow(pool, f.leagueId, state);
  return async () => {
    const { state: s } = await readRow(pool, f.leagueId);
    Object.assign(s, JSON.parse(JSON.stringify(state)));
    await writeRow(pool, f.leagueId, s);
  };
}
async function press(kind: "PRE" | "REG"): Promise<number> {
  const t = Date.now();
  if (kind === "PRE") {
    await readyUp(f.leagueId, f.gm.GB, true, "offseasonDepthChart", gb);
    await readyUp(f.leagueId, f.gm.KC, true, "offseasonDepthChart", f.seat("KC"));
  } else {
    await readyUp(f.leagueId, f.gm.GB, true, "regularSeason", gb, checkpointToken((await readRow(pool, f.leagueId)).state)!);
  }
  return Date.now() - t;
}
const start = (on: boolean) =>
  startPreparation({ readLeague: (id) => readLeague(id), readKey: async (id) => (await readHiddenKey(pool, id))?.toString("hex") ?? null, listCandidates: async () => [] }, { enabled: on, debounceMs: 100 });

say(`block precomputation benchmark: ${runs} runs per row, native PostgreSQL, one process, real worker threads\n`);
const rows: Record<string, Record<string, number[]>> = { PRE: {}, REG: {} };
for (const kind of ["PRE", "REG"] as const) {
  const r = rows[kind]!;
  for (const key of ["ordinary", "hit", "afterInvalidation", "prepWall", "prepTransition", "prepSim", "pressDuringPrep", "loopLagDuringPrep"]) r[key] = [];
  for (let i = 0; i < runs; i++) {
    // ordinary: preparation off
    shutdownPreparation();
    shutdownSimPool();
    let restore = await park(kind);
    await press(kind); // warm the foreground worker once per run (fresh process / worker start-up is not what is compared)
    await restore();
    r.ordinary!.push(await press(kind));

    // a prepared hit
    start(true);
    restore = await park(kind);
    let n = log.filter((e) => e.event === "prepared").length;
    const t0 = Date.now();
    await touch();
    await until(() => log.filter((e) => e.event === "prepared").length > n && prepareStats().entries.includes(f.leagueId));
    r.prepWall!.push(Date.now() - t0);
    const prepared = log.filter((e) => e.event === "prepared").at(-1)!;
    r.prepTransition!.push(prepared.transitionMs);
    r.prepSim!.push(prepared.simMs);
    const hits = log.filter((e) => e.event === "hit").length;
    r.hit!.push(await press(kind));
    if (log.filter((e) => e.event === "hit").length !== hits + 1) throw new Error("the press did not reuse the prepared block");

    // after an invalidation: edit, then press at once (the new preparation has not finished)
    restore = await park(kind);
    n = log.filter((e) => e.event === "prepared").length;
    await touch();
    await until(() => log.filter((e) => e.event === "prepared").length > n);
    await touch(); // invalidates what was prepared
    r.afterInvalidation!.push(await press(kind));
    await sleep(300);
    shutdownPreparation();

    // a foreground press WHILE a preparation of a different league's checkpoint is running
    start(true);
    restore = await park(kind);
    const lags: number[] = [];
    let last = Date.now();
    const timer = setInterval(() => {
      const t = Date.now();
      lags.push(t - last - 10);
      last = t;
    }, 10);
    n = log.filter((e) => e.event === "queued").length;
    await touch();
    await until(() => prepareStats().running === f.leagueId, 60_000);
    // the speculative run is now on its worker; a real press for ANOTHER checkpoint of this league's family must not wait for it
    const other = await makeFixture(pool, "bench2");
    const { state: os } = await readRow(pool, other.leagueId);
    fillRosterGaps(os);
    os.stage = "regularSeason";
    os.readiness = {};
    os.games = [];
    os.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
    await writeRow(pool, other.leagueId, os);
    const tp = Date.now();
    await readyUp(other.leagueId, other.gm.GB, true, "regularSeason", other.seat("GB"), checkpointToken((await readRow(pool, other.leagueId)).state)!);
    r.pressDuringPrep!.push(Date.now() - tp);
    clearInterval(timer);
    r.loopLagDuringPrep!.push(Math.max(0, ...lags));
    await dropFixture(pool, other);
    shutdownPreparation();
    await sleep(200);
  }
}
console.log = original;
const label = { PRE: "preseason block (weeks 1-3, with the camp-cut transition)", REG: "regular-season block (weeks 5-9)" };
for (const kind of ["PRE", "REG"] as const) {
  const r = rows[kind]!;
  const m = (k: string) => `${median(r[k]!)} ms`;
  say(`${label[kind]}`);
  say(`  press, ordinary (nothing prepared)         ${m("ordinary")}   [${r.ordinary!.join(", ")}]`);
  say(`  press, prepared block reused               ${m("hit")}   [${r.hit!.join(", ")}]`);
  say(`  press right after an edit invalidated it   ${m("afterInvalidation")}   [${r.afterInvalidation!.join(", ")}]`);
  say(`  preparing: edit to result                  ${m("prepWall")}  (transition ${m("prepTransition")}, simulation ${m("prepSim")}, plus debounce and a worker start)`);
  say(`  another league's press while a preparation ran   ${m("pressDuringPrep")}   [${r.pressDuringPrep!.join(", ")}]   worst event-loop stall ${median(r.loopLagDuringPrep!)} ms`);
}
await dropFixture(pool, f);
shutdownPreparation();
shutdownSimPool();
await pool.end();
process.exit(0);
