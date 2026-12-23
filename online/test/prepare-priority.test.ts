import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import type { BlockJob } from "../src/blockJobs.js";
import { joinRunning, noteCommit, noteOpened, prepareStats, scanForCandidates, setPrepWorkerFactoryForTest, setSmallHostForTest, shutdownPreparation, startPreparation, takePrepared, type PrepareConfig } from "../src/prepare.js";
import { runBlockJobs, setWorkerFactoryForTest, shutdownSimPool } from "../src/simPool.js";

/**
 * When background preparation starts, gives way and starts again. No database, no simulation: both workers are fakes that
 * answer only when a test tells them to, so every order of events here is chosen, not raced.
 */
const A = "league-a";
const B = "league-b";
const DEBOUNCE_MS = 10;
const JOBS: BlockJob[] = [{ kind: "block", phase: "REG", from: 5, to: 9 }];

class FakeWorker extends EventEmitter {
  stopped = false;
  sent: { id: number; state: LeagueState }[] = [];
  postMessage(m: { id: number; state: LeagueState }) { this.sent.push(m); }
  terminate() { this.stopped = true; return Promise.resolve(0); }
  unref() {}
}
let prepWorkers: FakeWorker[] = [];
let simWorkers: FakeWorker[] = [];
const lastPrep = () => prepWorkers.at(-1)!;
/** The preparation worker answers its current run. */
const answer = (week: number) => {
  const w = lastPrep();
  w.emit("message", { id: w.sent.at(-1)!.id, outcome: "prepared", fingerprint: `f${week}`, keys: {}, delta: { changed: {}, removed: [], size: 1 }, jobs: ["REG5-9"], transitionMs: 0, simMs: 0 });
};

const doc = (week: number, stage = "regularSeason") => ({ stage, season: 2026, week }) as unknown as LeagueState;
const rows = new Map<string, { state: LeagueState; version: string }>();
const events: Record<string, any>[] = [];
const realLog = console.log;
const of = (name: string, league?: string) => events.filter((e) => e.event === name && (!league || e.league === league));
const wait = async (pred: () => boolean, label: string) => {
  const end = Date.now() + 10_000;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(events)}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};
const quiet = () => new Promise((r) => setTimeout(r, DEBOUNCE_MS * 6));

function start(overrides: Partial<PrepareConfig> = {}): void {
  shutdownPreparation();
  startPreparation(
    {
      readLeague: async (id) => structuredClone(rows.get(id) ?? null),
      readKey: async () => "aa",
      listCandidates: async () => [...rows.keys()],
    },
    { enabled: true, debounceMs: DEBOUNCE_MS, ...overrides },
  );
}
let v = 1;
function commit(league: string, state: LeagueState): void {
  const loaded = rows.get(league)?.version ?? "v0";
  const version = `v${++v}`;
  rows.set(league, { state, version });
  noteCommit(league, state, loaded, version);
}
const checkIn = (league: string) => commit(league, { ...rows.get(league)!.state, readiness: { gm: true } } as unknown as LeagueState);
/** Commit a document and let it be prepared. */
async function prepared(league: string, week: number): Promise<void> {
  const before = of("prepared", league).length;
  commit(league, doc(week));
  await wait(() => prepareStats().running === league, `${league} to run`);
  answer(week);
  await wait(() => of("prepared", league).length > before, `${league} to be prepared`);
}

beforeEach(() => {
  events.length = 0;
  rows.clear();
  prepWorkers = [];
  simWorkers = [];
  console.log = (...a: unknown[]) => {
    const line = a.join(" ");
    if (line.startsWith("block-prep ")) events.push(JSON.parse(line.slice("block-prep ".length)));
  };
  const fake = (list: FakeWorker[]) => () => {
    const w = new FakeWorker();
    list.push(w);
    return w as unknown as Worker;
  };
  setPrepWorkerFactoryForTest(() => fake(prepWorkers)());
  setWorkerFactoryForTest(() => fake(simWorkers)());
  start();
});
afterEach(() => {
  shutdownPreparation();
  shutdownSimPool();
  setPrepWorkerFactoryForTest(null);
  setWorkerFactoryForTest(null);
  setSmallHostForTest(null);
  console.log = realLog;
});

describe("a result that lapsed is made again when somebody is about", () => {
  it("expired: opening the league prepares it again, once; nobody there, nothing runs", async () => {
    start({ ttlMs: 20 });
    await prepared(A, 1);
    await new Promise((r) => setTimeout(r, 30));
    await quiet();
    expect(of("queued", A), "expiry alone starts nothing").toHaveLength(1);
    noteOpened(A);
    noteOpened(A);
    await wait(() => of("queued", A).length === 2, "the second preparation");
    await quiet();
    expect(of("queued", A)).toHaveLength(2);
  });

  it("expired: a check-in, which changes no input, prepares it again too", async () => {
    start({ ttlMs: 20 });
    await prepared(A, 1);
    await new Promise((r) => setTimeout(r, 30));
    noteOpened(A); // what the page does; the result is dropped here rather than by the 30-second sweep
    checkIn(A);
    await wait(() => prepareStats().running === A, "the second preparation");
    answer(1);
    await wait(() => prepareStats().entries.includes(A), "a result again");
  });

  it("evicted to make room for another league: prepared again when opened", async () => {
    start({ maxEntries: 1 });
    await prepared(A, 1);
    await prepared(B, 1);
    expect(prepareStats().entries).toEqual([B]);
    noteOpened(A);
    await wait(() => prepareStats().running === A, "the evicted league to run again");
  });

  it("opening a league with a good result, a failed run, or no history does nothing", async () => {
    await prepared(A, 1);
    commit(B, doc(1));
    await wait(() => prepareStats().running === B, "B to run");
    lastPrep().emit("message", { id: lastPrep().sent.at(-1)!.id, outcome: "error", error: "boom" });
    await wait(() => of("failed", B).length === 1, "the failure");
    for (const id of [A, B, "never-seen"]) noteOpened(id);
    await quiet();
    expect(of("queued")).toHaveLength(2);
    expect(prepareStats().entries).toEqual([A]);
  });
});

describe("what a restart prepared survives the first check-in", () => {
  it("a neutral commit keeps the start-up result; a real change still drops it", async () => {
    rows.set(A, { state: doc(3), version: "v1" });
    await scanForCandidates();
    await wait(() => prepareStats().running === A, "the start-up run");
    answer(3);
    await wait(() => prepareStats().entries.includes(A), "the start-up result");
    checkIn(A);
    expect(prepareStats().entries).toEqual([A]);
    commit(A, doc(4));
    expect(prepareStats().entries).toEqual([]);
  });
});

describe("a league that leaves the checkpoint takes its place in the queue with it", () => {
  it("queued behind another league, then gone to the playoffs: never run", async () => {
    commit(A, doc(1));
    await wait(() => prepareStats().running === A, "A to run");
    commit(B, doc(1));
    await wait(() => prepareStats().queued.includes(B), "B to queue");
    commit(B, doc(1, "playoffs"));
    expect(prepareStats().queued).toEqual([]);
    answer(1);
    await quiet();
    expect(prepareStats().running).toBeNull();
    expect(prepareStats().entries).toEqual([A]);
  });
});

describe("a real press comes first", () => {
  it("stops the speculative run while the pool works, and starts it again afterwards", async () => {
    commit(A, doc(1));
    await wait(() => prepareStats().running === A, "A to run");
    const speculative = lastPrep();
    const press = runBlockJobs(doc(9), JOBS, { key: B });
    expect(speculative.stopped).toBe(true);
    expect(prepareStats()).toMatchObject({ running: null, queued: [A], worker: false });
    // an edit elsewhere during the press waits as well
    commit("league-c", doc(1));
    await quiet();
    expect(prepareStats().running).toBeNull();
    // a late answer from the stopped worker is nobody's
    speculative.emit("message", { id: speculative.sent[0]!.id, outcome: "prepared" });
    expect(prepareStats().entries).toEqual([]);

    const sim = simWorkers.at(-1)!;
    sim.emit("message", { id: sim.sent.at(-1)!.id, state: doc(10) });
    await press;
    expect(prepareStats().running, "carries on at once, the interrupted league first").toBe(A);
    answer(1);
    await wait(() => prepareStats().entries.includes(A), "A to be prepared in the end");
    await wait(() => prepareStats().running === "league-c", "and then the other");
  });

  it("a press that fails gives the CPU back too", async () => {
    commit(A, doc(1));
    await wait(() => prepareStats().running === A, "A to run");
    const press = runBlockJobs(doc(9), JOBS, { key: B, budgetMs: 1 }).catch((e: Error) => e.message);
    expect(await press).toMatch(/refused|did not finish/);
    expect(prepareStats().running).toBe(A);
  });

  it("a press that has to simulate drops its own league's preparation, and a press that then fails leaves it prepared again", async () => {
    commit(A, doc(1));
    await wait(() => prepareStats().running === A, "A to run");
    expect(takePrepared(A, doc(1), JOBS)).toBeNull();
    expect(prepareStats()).toMatchObject({ running: null, queued: [] });
    expect(lastPrep().stopped).toBe(true);
    // no commit follows: the press rolled back
    await wait(() => prepareStats().running === A, "A to be prepared again");
  });
});

describe("a host with room for one worker", () => {
  const playBlock = async (league: string) => {
    const press = runBlockJobs(doc(9), JOBS, { key: league });
    const sim = simWorkers.at(-1)!;
    sim.emit("message", { id: sim.sent.at(-1)!.id, state: doc(10) });
    await press;
    return sim;
  };
  it.each([[true, "one at a time: whichever is idle goes before the other starts"], [false, "with room for both, both stay warm"]])("small=%s: %s", async (small) => {
    setSmallHostForTest(small);
    const sim = await playBlock(B);
    expect(sim.stopped).toBe(false);
    await prepared(A, 1);
    expect(sim.stopped, "the press worker, while a block is prepared").toBe(small);
    const prep = lastPrep();
    expect(prep.stopped).toBe(false);
    const next = await playBlock(B);
    expect(prep.stopped, "the preparation worker, while a block is played").toBe(small);
    expect(next === sim).toBe(!small);
    expect(prepareStats().entries, "what was prepared is kept either way").toEqual([A]);
  });
});

describe("a press during its own league's preparation waits for it", () => {
  const joining = () => {
    const seen = { done: false };
    const p = joinRunning(A, JOBS, 5_000).then(() => void (seen.done = true));
    return { seen, p };
  };
  it("until the result is there", async () => {
    commit(A, doc(1));
    await wait(() => prepareStats().running === A, "A to run");
    const j = joining();
    await quiet();
    expect(j.seen.done).toBe(false);
    answer(1);
    await j.p;
    expect(prepareStats().entries, "stored before the press looks").toEqual([A]);
  });
  it("or the run fails, or its time is up", async () => {
    commit(A, doc(1));
    await wait(() => prepareStats().running === A, "A to run");
    const j = joining();
    lastPrep().emit("error", new Error("died"));
    await j.p;
    commit(A, doc(2));
    await wait(() => prepareStats().running === A, "A to run again");
    await joinRunning(A, JOBS, 15);
    expect(of("joined").at(-1)).toMatchObject({ ended: false });
  });
  it("never for another league, or a block that is not prepared", async () => {
    commit(B, doc(1));
    await wait(() => prepareStats().running === B, "B to run");
    await joinRunning(A, JOBS, 5_000);
    await joinRunning(B, [{ kind: "playoffRound" }], 5_000);
    expect(of("joined")).toHaveLength(0);
  });
});
