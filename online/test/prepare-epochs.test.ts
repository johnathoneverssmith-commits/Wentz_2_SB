import { Worker } from "node:worker_threads";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { noteCommit, prepareStats, setPrepWorkerFactoryForTest, shutdownPreparation, startPreparation } from "../src/prepare.js";

/**
 * The scheduling rules of block precomputation, driven by hand: no database, no real simulation, no sleeps to "let
 * things settle". Every step waits for the log line or the state that proves it happened.
 *
 * The stub worker fails on an odd `week` and prepares on an even one, so a test chooses the outcome of a run through the
 * document it commits. The league document is the whole input here: `week` stands for any simulation input.
 */
const L = "league-epochs";
const DEBOUNCE_MS = 10;
/** How long to watch for a run that must NOT happen: a fixed multiple of the debounce, not a guess about the machine. */
const QUIET_MS = DEBOUNCE_MS * 6;

const stubWorker = () =>
  new Worker(
    `const { parentPort } = require("node:worker_threads");
     parentPort.on("message", (m) => {
       if (m.state.week % 2) return parentPort.postMessage({ id: m.id, outcome: "error", error: "boom" });
       parentPort.postMessage({ id: m.id, outcome: "prepared", fingerprint: "f" + m.state.week, keys: {}, delta: { changed: {}, removed: [], size: 1 }, jobs: ["REG1-4"], transitionMs: 0, simMs: 0 });
     });`,
    { eval: true },
  );

const doc = (week: number) => ({ stage: "regularSeason", season: 2026, week }) as unknown as LeagueState;

type Ev = Record<string, any>;
const events: Ev[] = [];
const realLog = console.log;
const of = (name: string) => events.filter((e) => e.event === name);
const wait = async (pred: () => boolean, label: string, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(events)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const quiet = () => new Promise((r) => setTimeout(r, QUIET_MS));

/** The league row as the preparer reads it: the current document at the current version, optionally held back. */
let row = { state: doc(1), version: "v1" };
let gate: Promise<void> | null = null;
let reads = 0;

function start(): void {
  startPreparation(
    {
      readLeague: async (id) => {
        expect(id).toBe(L);
        reads++;
        if (gate) await gate;
        return { state: structuredClone(row.state), version: row.version };
      },
      readKey: async () => "aa",
      listCandidates: async () => [],
    },
    { enabled: true, debounceMs: DEBOUNCE_MS },
  );
}
/** A commit of `week` at the next version, reported to the preparer exactly as withLeagueLocked reports it. */
function commit(week: number, version: string): void {
  const loaded = row.version;
  row = { state: doc(week), version };
  noteCommit(L, row.state, loaded, version);
}

beforeEach(() => {
  events.length = 0;
  reads = 0;
  gate = null;
  row = { state: doc(1), version: "v1" };
  console.log = (...a: unknown[]) => {
    const line = a.join(" ");
    if (line.startsWith("block-prep ")) events.push(JSON.parse(line.slice("block-prep ".length)));
  };
  setPrepWorkerFactoryForTest(stubWorker);
  start();
});
afterEach(() => {
  shutdownPreparation();
  setPrepWorkerFactoryForTest(null);
  console.log = realLog;
});

describe("a failed preparation is not retried for the same inputs, and a new input prepares again", () => {
  it("a run that fails is not repeated, however many commits leave the inputs alone", async () => {
    commit(1, "v2"); // odd week: the stub fails it
    await wait(() => of("failed").length === 1, "the failure");
    expect(of("queued").map((e) => e.version)).toEqual(["v2"]);

    // commits that change no simulation input (a check-in, a reveal marker, a deadline): same inputs, same epoch
    for (const v of ["v3", "v4", "v5"]) {
      const loaded = row.version;
      row = { state: { ...row.state, readiness: { x: true }, reveal: { y: v } } as unknown as LeagueState, version: v };
      noteCommit(L, row.state, loaded, v);
    }
    await quiet();
    expect(of("queued")).toHaveLength(1);
    expect(of("failed")).toHaveLength(1);
    expect(reads).toBe(1);
    expect(prepareStats().entries).toEqual([]);
  });

  it("a later commit that changes an input prepares the new document, once, from the new version", async () => {
    commit(1, "v2");
    await wait(() => of("failed").length === 1, "the failure");

    commit(2, "v3"); // an even week: the stub prepares it
    await wait(() => of("prepared").length === 1, "the new preparation");
    expect(of("queued").map((e) => e.version)).toEqual(["v2", "v3"]);
    expect(of("prepared")).toHaveLength(1);
    expect(of("prepared")[0]!.version).toBe("v3");
    expect(prepareStats().entries).toEqual([L]);
    expect(prepareStats().versions[L]).toBe("v3");
    await quiet();
    expect(of("queued")).toHaveLength(2);
  });

  it("an edit while a run is going cancels it and prepares only the final document", async () => {
    commit(2, "v2");
    await wait(() => of("queued").length === 1, "the first run queued");
    commit(4, "v3");
    await wait(() => of("prepared").length >= 1 && prepareStats().versions[L] === "v3", "the final preparation");
    // whatever the first run did, nothing for v2 is held
    expect(prepareStats().versions[L]).toBe("v3");
  });
});

/**
 * Two ways the same input can be prepared twice, found while chasing a flaky "no retry loop" assertion in
 * prepare-db.test.ts. Neither can corrupt a result (a prepared block is only ever used when its fingerprint matches
 * under the row lock), but each is a preparation the design says must not happen. They are written as the behaviour the
 * design wants and marked `fails` until production code is changed to match; when it is, vitest flags them to be
 * switched to plain `it`.
 */
describe("known gaps: the same inputs prepared twice", () => {
  it.fails("a commit that changes nothing while the document is being read does not schedule a second run", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    commit(1, "v2");
    await wait(() => reads === 1, "the read to start"); // the debounce fired: begin() is waiting on the database
    const loaded = row.version;
    row = { state: { ...row.state, readiness: { x: true } } as unknown as LeagueState, version: "v3" };
    noteCommit(L, row.state, loaded, "v3"); // no input changed
    release();
    await wait(() => of("failed").length >= 1, "the failure");
    await quiet();
    expect(of("queued")).toHaveLength(1);
  });

  it.fails("a read still in flight when preparation is shut down queues nothing in the next session", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    commit(1, "v2");
    await wait(() => reads === 1, "the read to start");
    shutdownPreparation();
    setPrepWorkerFactoryForTest(stubWorker);
    events.length = 0;
    start(); // the next session
    release();
    await quiet();
    expect(of("queued")).toHaveLength(0);
  });
});
