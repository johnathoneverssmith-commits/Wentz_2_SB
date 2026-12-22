import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState, Position } from "@/domain";
import { DEFAULT_PLAN } from "@/state/gamePlan.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { setDepthOrder, setDepthOrders, saveGamePlan, setStrategy, staffFix, releasePlayer, revealThrough } from "../src/actions.js";
import { pool, withLeague } from "../src/db.js";
import { forceAdvance, readyUp, takeTurnForAbsent } from "../src/phases.js";
import { noteCommit, prepareStats, setPrepWorkerFactoryForTest, PREPARABLE_STAGES } from "../src/prepare.js";
import { dropFixture, makeFixture, readRow, writeRow, type Fixture } from "./helpers/prepare-fixture.js";
import { hasEntry, prepLog, realPrepWorker, recordPrepLog, settle, startRealPreparation, stopPreparation, until } from "./helpers/prepare-harness.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Block precomputation on a real database with real worker threads: what is prepared is exactly what an ordinary press
 * would have committed, every change to a simulation input unprepares it and prepares again from the new document, and
 * nothing a background run does can change a league. (prepare.ts explains the design; prepare-core.test.ts covers the
 * pure parts; prepare-http.test.ts the same through a real server process.)
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
let f: Fixture;
let restoreLog = () => {};

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  f = await makeFixture(pool, "prep");
  restoreLog = recordPrepLog();
});
afterAll(async () => {
  restoreLog();
  stopPreparation();
  if (reachable) await dropFixture(pool, f);
  await pool.end().catch(() => {});
});
afterEach(() => {
  stopPreparation();
  prepLog.length = 0;
});
const maybe = (name: string, fn: () => Promise<void>, timeout = 180_000) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => { if (reachable) await fn(); }, timeout);

const gb = () => f.seat("GB");
const kc = () => f.seat("KC");
const now = async () => readRow(pool, f.leagueId);

/** Parks the league at a checkpoint (a stage hop written straight into the row, as the timeout suites do). */
async function park(stage: LeagueState["stage"], mutate?: (s: LeagueState) => void): Promise<void> {
  const { state } = await now();
  state.stage = stage;
  state.readiness = {};
  state.games = [];
  state.week = 1;
  state.gamePlans = {};
  delete (state as { statLedger?: unknown }).statLedger;
  // a league fresh from creation has no rosters at all: give every team a full one, so the blocks are real games
  if (!Object.values(state.players).some((p) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
  mutate?.(state);
  await writeRow(pool, f.leagueId, state);
}
const regSegment = (index: number) => (s: LeagueState) => {
  s.seasonSegments = { ends: [4, 9, 13, 18], index };
};

let planTick = 0;
/** A real commit through a real action (a game plan nobody has used): what a GM does, and what wakes the preparer. */
const touch = () => saveGamePlan(gb(), { ...DEFAULT_PLAN, passRate: (planTick++ % 9) - 4 });
const prepared = () => prepLog.filter((e) => e.event === "prepared");
const waitPrepared = (n = 1, label = "a prepared block") => until(() => prepared().length >= n && hasEntry(f.leagueId), 120_000, label);

async function pressBoth(stage: string, token?: string) {
  await readyUp(f.leagueId, f.gm.GB, true, stage, gb(), token);
  return readyUp(f.leagueId, f.gm.KC, true, stage, kc(), token);
}
const pressCommissioner = (stage: string) => async (token: string) => readyUp(f.leagueId, f.gm.GB, true, stage, gb(), token);

/** What a press committed, with nothing but the games' own bytes compared. */
const committed = async () => {
  const r = await now();
  return { version: r.version, doc: JSON.stringify(r.state) };
};

/** Which top-level keys (and the first differing element inside) two committed documents disagree on. */
function differences(a: string, b: string): string[] {
  const x = JSON.parse(a) as Record<string, unknown>;
  const y = JSON.parse(b) as Record<string, unknown>;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
}

describe("a prepared block is the block an ordinary press commits", () => {
  const cases: { name: string; stage: LeagueState["stage"]; mutate?: (s: LeagueState) => void; press: () => Promise<unknown>; jobs: string }[] = [
    { name: "preseason (the depth-chart checkpoint opens it)", stage: "offseasonDepthChart", press: () => pressBoth("offseasonDepthChart"), jobs: "PRE1-3" },
    { name: "regular season, weeks 1-4 (from the preseason)", stage: "preseason", press: async () => pressCommissioner("preseason")(checkpointToken((await now()).state)!), jobs: "REG1-4" },
    { name: "regular season, weeks 5-9 (a segment)", stage: "regularSeason", mutate: regSegment(0), press: async () => pressCommissioner("regularSeason")(checkpointToken((await now()).state)!), jobs: "REG5-9" },
    { name: "regular season, weeks 10-13 (after the deadline)", stage: "midseasonDepthChart", press: () => pressBoth("midseasonDepthChart"), jobs: "REG10-13" },
  ];
  for (const c of cases) {
    maybe(`${c.name}: the prepared press and the ordinary press commit identical documents`, async () => {
      startRealPreparation();
      await park(c.stage, c.mutate);
      await touch();
      await waitPrepared();
      expect(prepared()[0]!.jobs).toEqual([c.jobs]);
      const before = await now();

      // 1. with the prepared result
      const t0 = Date.now();
      await c.press();
      const preparedMs = Date.now() - t0;
      expect(prepLog.filter((e) => e.event === "hit")).toHaveLength(1);
      expect(prepLog.some((e) => e.event === "league-tx" && e.sim === "prepared")).toBe(true); // the transaction says it used one
      const withPrepared = await committed();

      // 2. the same document, preparation off: the ordinary press
      stopPreparation();
      await writeRow(pool, f.leagueId, before.state);
      const t1 = Date.now();
      await c.press();
      const ordinaryMs = Date.now() - t1;
      const ordinary = await committed();

      expect(differences(withPrepared.doc, ordinary.doc)).toEqual([]);
      expect(withPrepared.doc).toBe(ordinary.doc);
      // not vacuous: the identical documents carry the keyed server-only replay inputs and the replay book
      const doc = JSON.parse(withPrepared.doc) as { games?: { replayInputs?: unknown; seedKeyed?: boolean }[]; replayBook?: unknown };
      const played = (doc.games ?? []).filter((g) => g.replayInputs);
      expect(played.length).toBeGreaterThan(0);
      expect(played.every((g) => g.seedKeyed === true)).toBe(true);
      expect(doc.replayBook).toBeTruthy();
      console.info(`[timing] ${c.name}: prepared press ${preparedMs} ms, ordinary press ${ordinaryMs} ms`);
    });
  }
});

/** The roster and game-plan changes a person (or the server on a person's behalf) can make, each through its real path. */
const qbs = async (team: string) =>
  Object.values((await now()).state.players)
    .filter((p) => p.nfl_team === team && p.position === "QB" && !p.retired)
    .sort((a, b) => b.overall - a.overall);
const withDoc = (change: (s: LeagueState) => void) =>
  withLeague(f.leagueId, async ({ state }) => {
    change(state);
    return { result: null, state };
  });

describe("every change to a simulation input unprepares the block and prepares it again from the new document", () => {
  type Mutation = { name: string; run: () => Promise<unknown>; mayRefuse?: boolean };
  const mutations: Mutation[] = [
    { name: "a depth chart, one position (setDepthOrder)", run: async () => setDepthOrder(gb(), "QB" as Position, (await qbs("GB")).map((p) => p.id).reverse()) },
    { name: "a depth chart, several positions (setDepthOrders)", run: async () => setDepthOrders(gb(), [{ position: "QB" as Position, playerIds: (await qbs("GB")).map((p) => p.id) }, { position: "RB" as Position, playerIds: [] }]) },
    { name: "a game plan (saveGamePlan)", run: () => saveGamePlan(gb(), { ...DEFAULT_PLAN, blitz: 37 + (planTick++ % 7) }) },
    { name: "the other GM's game plan", run: () => saveGamePlan(kc(), { ...DEFAULT_PLAN, passRate: 5 + (planTick++ % 7) }) },
    { name: "a roster move (release)", mayRefuse: true, run: async () => releasePlayer(gb(), (await qbs("GB")).at(-1)!.id) },
    { name: "an AI-strategy setting (setStrategy)", mayRefuse: true, run: () => setStrategy(gb(), "run-heavy") },
    { name: "a staff trim (staffFix)", mayRefuse: true, run: () => staffFix(gb()) },
    { name: "an automatic repair of a roster (a player moved by the server)", run: () => withDoc((s) => { const p = Object.values(s.players).find((x) => x.nfl_team === "KC" && !x.retired)!; p.overall = Math.max(40, p.overall - 3); }) },
    { name: "an injury", run: () => withDoc((s) => { const p = Object.values(s.players).find((x) => x.nfl_team === "GB" && !x.retired)!; p.injury_status = { status: "out", weeks_out_est: [3, 3], description: "test" } as never; }) },
    { name: "a league setting (talent impact, as /admin/config writes it)", run: () => withDoc((s) => { s.config = { ...s.config, talentImpact: s.config.talentImpact === "amplified" ? "realistic" : "amplified" }; }) },
    { name: "the CPU's own moves (autopilot for an absent GM)", run: async () => { const { autopilotAbsent } = await import("../src/phases.js"); return withDoc((s) => { autopilotAbsent(s, "commissioner"); const q = Object.values(s.players).filter((x) => x.nfl_team === "KC" && x.position === "QB").map((x) => x.id); s.depthChart.KC = { ...(s.depthChart.KC ?? {}), QB: (s.depthChart.KC?.QB?.length ? s.depthChart.KC.QB : q).slice().reverse() }; }); } },
  ];

  maybe("each path unprepares at once, prepares again from the new inputs, and the new result is what a press commits", async () => {
    startRealPreparation({ debounceMs: 150 });
    // the break where depth charts are open (in a segment checkpoint they are locked: the refused edit is checked below)
    await park("midseasonDepthChart");
    await touch();
    await waitPrepared(1);
    let done = 1;
    for (const m of mutations) {
      const versionBefore = (await now()).version;
      const events = prepLog.length;
      let refused = false;
      await m.run().catch((e) => {
        if (!m.mayRefuse) throw e;
        refused = true;
      });
      const after = await now();
      if (refused || after.version === versionBefore) {
        // nothing was applied: nothing to unprepare, and the prepared block is still the one for these inputs
        expect(hasEntry(f.leagueId), `${m.name} was refused but unprepared the block`).toBe(true);
        continue;
      }
      // the instant the commit returns the old result is unusable...
      expect(hasEntry(f.leagueId), `${m.name} left a stale prepared block`).toBe(false);
      expect(prepLog.slice(events).some((e) => e.event === "invalidated" || e.event === "cancelled")).toBe(true);
      // ...and a fresh one is made from the document the change produced
      await waitPrepared(++done, `a fresh block after ${m.name}`);
      expect(prepareStats().versions[f.leagueId]).toBe((await now()).version);
    }
    expect(done).toBeGreaterThanOrEqual(8);
    // and what is committed is the block for the FINAL inputs: a hit
    await pressBoth("midseasonDepthChart");
    expect(prepLog.filter((e) => e.event === "hit")).toHaveLength(1);
  });

  maybe("a refused edit changes nothing and unprepares nothing", async () => {
    startRealPreparation({ debounceMs: 150 });
    await park("regularSeason", regSegment(0)); // depth charts are locked here
    await touch();
    await waitPrepared(1);
    const events = prepLog.length;
    const v = (await now()).version;
    await expect(setDepthOrder(gb(), "QB" as Position, (await qbs("GB")).map((p) => p.id).reverse())).rejects.toThrow(/locked/);
    expect((await now()).version).toBe(v);
    expect(hasEntry(f.leagueId)).toBe(true);
    expect(prepLog.slice(events).filter((e) => ["invalidated", "cancelled", "queued"].includes(e.event))).toEqual([]);
  });

  maybe("unrelated actions leave a valid preparation alone (a GM checking in; reading; the league being fetched)", async () => {
    startRealPreparation({ debounceMs: 150 });
    await park("offseasonDepthChart");
    await touch();
    await waitPrepared(1);
    const events = prepLog.length;
    const v0 = (await now()).version;
    await readyUp(f.leagueId, f.gm.KC, true, "offseasonDepthChart", kc()); // a check-in commits (readiness), but is not a simulation input
    expect((await now()).version).not.toBe(v0);
    await settle(600);
    expect(hasEntry(f.leagueId)).toBe(true);
    expect(prepLog.slice(events).filter((e) => ["invalidated", "cancelled", "queued", "prepared"].includes(e.event))).toEqual([]);
    // the second check-in is the press: and it uses what was prepared
    await readyUp(f.leagueId, f.gm.GB, true, "offseasonDepthChart", gb());
    expect(prepLog.filter((e) => e.event === "hit")).toHaveLength(1);
  });

  maybe("rapid edits prepare once, from the last one", async () => {
    startRealPreparation({ debounceMs: 600 });
    await park("regularSeason", regSegment(0));
    await touch();
    await waitPrepared(1);
    const start = prepLog.length;
    for (let i = 0; i < 6; i++) {
      await touch();
      await settle(60);
    }
    const last = (await now()).version;
    await waitPrepared(2, "the fresh preparation after the burst");
    const burst = prepLog.slice(start);
    expect(burst.filter((e) => e.event === "queued")).toHaveLength(1); // one run for six edits
    expect(burst.filter((e) => e.event === "prepared")).toHaveLength(1);
    expect(prepareStats().versions[f.leagueId]).toBe(last);
  });

  maybe("an edit while a run is in flight cancels it, and only the fresh run becomes current", async () => {
    startRealPreparation({ debounceMs: 50 });
    await park("regularSeason", regSegment(0));
    await touch();
    await until(() => prepareStats().running === f.leagueId, 60_000, "a run in flight");
    const events = prepLog.length;
    await touch();
    expect(prepLog.slice(events).some((e) => e.event === "cancelled")).toBe(true);
    expect(hasEntry(f.leagueId)).toBe(false);
    await waitPrepared(1);
    expect(prepareStats().versions[f.leagueId]).toBe((await now()).version);
    expect(prepLog.filter((e) => e.event === "prepared")).toHaveLength(1); // the cancelled run never produced a result
  });

  maybe("late output from an invalidated run cannot become current", async () => {
    let fakes = 0;
    const slowBogus = () => {
      fakes++;
      const w = new EventEmitter() as EventEmitter & { postMessage(m: { id: number }): void; terminate(): Promise<number>; unref(): void };
      w.unref = () => undefined;
      w.terminate = async () => 0;
      // it answers after the league has changed, with a result that would be wrong in every way
      w.postMessage = (m) => void setTimeout(() => w.emit("message", { id: m.id, outcome: "prepared", fingerprint: "bogus", keys: {}, delta: { changed: { games: [{ id: "LATE", played: true }] }, removed: [], size: 10 }, jobs: ["REG5-9"], transitionMs: 0, simMs: 0 }), 700);
      return w as unknown as Worker;
    };
    startRealPreparation({ debounceMs: 50 });
    setPrepWorkerFactoryForTest(slowBogus);
    await park("regularSeason", regSegment(0));
    await touch();
    await until(() => prepareStats().running === f.leagueId, 30_000, "the slow run");
    await touch(); // invalidates it; the next run is made by the real worker below
    setPrepWorkerFactoryForTest(realPrepWorker);
    await settle(900); // the bogus answer arrives now
    expect(fakes).toBe(1);
    await waitPrepared(1);
    await pressCommissioner("regularSeason")(checkpointToken((await now()).state)!);
    const doc = (await now()).state;
    expect(doc.games.some((g) => g.id === "LATE")).toBe(false);
    expect(prepLog.filter((e) => e.event === "hit")).toHaveLength(1);
  });
});

describe("what a press commits when preparation cannot help", () => {
  const ordinaryAfter = async (setup: () => Promise<void> | void) => {
    await park("regularSeason", regSegment(0));
    await setup();
    const token = checkpointToken((await now()).state)!;
    const before = await now();
    await pressCommissioner("regularSeason")(token);
    const after = await now();
    expect(after.version).not.toBe(before.version);
    const weeks = new Set(after.state.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week));
    expect([...weeks].sort((a, b) => a - b)).toEqual([5, 6, 7, 8, 9]);
    return after;
  };

  maybe("a preparation worker that crashes, errors or hangs leaves the league untouched and the press ordinary", async () => {
    const broken: [string, () => Worker, number][] = [
      ["throws", () => new Worker("require('node:worker_threads').parentPort.on('message', () => { throw new Error('boom'); });", { eval: true }), 60_000],
      ["exits", () => new Worker("require('node:worker_threads').parentPort.on('message', () => process.exit(3));", { eval: true }), 60_000],
      ["hangs", () => new Worker("require('node:worker_threads').parentPort.on('message', () => { for (;;) {} });", { eval: true }), 800],
    ];
    for (const [name, factory, timeout] of broken) {
      prepLog.length = 0;
      startRealPreparation({ debounceMs: 400, jobTimeoutMs: timeout });
      setPrepWorkerFactoryForTest(factory);
      await park("regularSeason", regSegment(0));
      const v = (await now()).version;
      await touch();
      await until(() => prepLog.some((e) => e.event === "failed"), 30_000, `the ${name} failure`);
      expect(hasEntry(f.leagueId)).toBe(false);
      // That a failed run is not repeated for the same inputs is asserted deterministically, without a clock, in
      // prepare-epochs.test.ts. It is not asserted here: a run left over from the previous test's session, or a no-op commit
      // landing while the document is being read, can queue a second run for the same inputs on a slow machine (the two
      // known gaps documented there), which made a count of `queued` events here flaky. What this test owns is that the
      // failure leaves the league untouched and the press ordinary.
      expect(prepLog.filter((e) => e.event === "failed" && e.league === f.leagueId).length, `${name}: a failure was logged`).toBeGreaterThanOrEqual(1);
      expect((await now()).version).not.toBe(v); // only the touch committed: the failed run changed nothing
      expect((await now()).state.games).toHaveLength(0);
      await ordinaryAfter(() => undefined);
      expect(prepLog.filter((e) => e.event === "miss").length).toBeGreaterThanOrEqual(1);
      stopPreparation();
    }
  });

  maybe("a restart (an empty cache) or an expired result is a miss, never a stale hit", async () => {
    startRealPreparation({ debounceMs: 50, ttlMs: 1_000 });
    await park("regularSeason", regSegment(0));
    await touch();
    await waitPrepared(1);
    await settle(1_200);
    const token = checkpointToken((await now()).state)!;
    await pressCommissioner("regularSeason")(token);
    expect(prepLog.some((e) => e.event === "hit")).toBe(false);
    expect(prepLog.some((e) => e.event === "expired")).toBe(true);
    // a "restart": nothing in memory at all
    stopPreparation();
    startRealPreparation({ debounceMs: 60_000 });
    await park("regularSeason", regSegment(0));
    await pressCommissioner("regularSeason")(checkpointToken((await now()).state)!);
    expect(prepLog.some((e) => e.event === "hit")).toBe(false);
    expect((await now()).state.games.length).toBeGreaterThan(0);
  });

  maybe("another process changed the roster behind this one's back: the stale result misses on the fingerprint", async () => {
    startRealPreparation({ debounceMs: 50 });
    await park("regularSeason", regSegment(0));
    await touch();
    await waitPrepared(1);
    // a second server process commits a roster change; this process's cache never hears of it
    const other = await now();
    const p = Object.values(other.state.players).find((x) => x.nfl_team === "KC" && !x.retired)!;
    p.overall = Math.max(40, p.overall - 9);
    await writeRow(pool, f.leagueId, other.state);
    expect(hasEntry(f.leagueId)).toBe(true); // this process does not know
    const token = checkpointToken((await now()).state)!;
    const withEdit = (await now()).state;
    await pressCommissioner("regularSeason")(token);
    const miss = prepLog.find((e) => e.event === "miss");
    expect(miss).toMatchObject({ reason: "fingerprint-mismatch", differingKeys: ["players"] });
    expect(prepLog.some((e) => e.event === "hit")).toBe(false);
    // and the result is the ordinary one for the edited document
    const committedDoc = JSON.stringify((await now()).state);
    stopPreparation();
    await writeRow(pool, f.leagueId, withEdit);
    await pressCommissioner("regularSeason")(token);
    expect(JSON.stringify((await now()).state)).toBe(committedDoc);
  });

  maybe("duplicate and concurrent presses apply the prepared block exactly once", async () => {
    startRealPreparation({ debounceMs: 50 });
    await park("regularSeason", regSegment(0));
    await touch();
    await waitPrepared(1);
    const token = checkpointToken((await now()).state)!;
    const v0 = Number((await now()).version);
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => pressCommissioner("regularSeason")(token)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").every((r) => /already advanced/.test(String((r as PromiseRejectedResult).reason?.message)))).toBe(true);
    const after = await now();
    expect(Number(after.version)).toBe(v0 + 1);
    expect(prepLog.filter((e) => e.event === "hit")).toHaveLength(1);
    const ids = after.state.games.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length); // no game played twice
  });

  maybe("a retry cannot reroll: the prepared and the recomputed block are the same games", async () => {
    startRealPreparation({ debounceMs: 50 });
    await park("regularSeason", regSegment(0));
    await touch();
    await waitPrepared(1);
    const snap = await now();
    const token = checkpointToken(snap.state)!;
    await pressCommissioner("regularSeason")(token);
    const first = (await now()).state.games.map((g) => [g.id, g.homeScore, g.awayScore]);
    // an unrelated edit and a rollback of the document, then the same press with nothing prepared
    stopPreparation();
    await writeRow(pool, f.leagueId, snap.state);
    await pressCommissioner("regularSeason")(token);
    expect((await now()).state.games.map((g) => [g.id, g.homeScore, g.awayScore])).toEqual(first);
  });
});

describe("what is never prepared", () => {
  maybe("the switch turns it off entirely", async () => {
    startRealPreparation({ enabled: false });
    await park("regularSeason", regSegment(0));
    await touch();
    await settle(700);
    expect(prepareStats()).toMatchObject({ enabled: false, entries: [], queued: [], running: null, worker: false });
    await pressCommissioner("regularSeason")(checkpointToken((await now()).state)!);
    expect((await now()).state.games.length).toBeGreaterThan(0);
  });

  maybe("the playoffs and every offseason stage but the depth-chart checkpoint never start a run", async () => {
    startRealPreparation({ debounceMs: 20 });
    const stages: LeagueState["stage"][] = [
      "setup", "fantasyDraft", "fantasyDraftSummary", "coachingDraft", "coachingDraftSummary", "freeAgency", "freeAgencySummary", "trainingCamp",
      "trainingCampResults", "hoodedFigureEncounter", "coachingHiring", "tradeDeadline", "tradeDeadlineSummary", "midseasonFreeAgency", "midseasonFreeAgencySummary",
      "playoffs", "endOfSeasonAnnounce", "endOfSeasonWin", "endOfSeasonConsolation", "offseasonHotSeat", "offseasonRetirement", "offseasonDraftPrep",
      "offseasonDraft", "offseasonDraftSummary", "offseasonSignings", "offseasonFreeAgency",
    ];
    for (const stage of stages) {
      expect(PREPARABLE_STAGES.has(stage), stage).toBe(false);
      await park(stage);
      const row = await now();
      noteCommit(f.leagueId, row.state, "0", String(Number(row.version) + 1));
      await withDoc((s) => { s.gamePlans = { ...(s.gamePlans ?? {}), GB: { ...DEFAULT_PLAN, blitz: 11 } }; }).catch(() => undefined);
    }
    await settle(500);
    expect(prepLog.filter((e) => e.event === "queued" || e.event === "prepared")).toEqual([]);
    expect(prepareStats()).toMatchObject({ entries: [], queued: [], running: null, worker: false });
  });

  maybe("leaving the preparable stages drops what was prepared", async () => {
    startRealPreparation({ debounceMs: 50 });
    await park("regularSeason", regSegment(0));
    await touch();
    await waitPrepared(1);
    await pressCommissioner("regularSeason")(checkpointToken((await now()).state)!);
    // the segment index moved on: the committed document is a different checkpoint, so a fresh preparation (not the old one)
    expect(prepLog.filter((e) => e.event === "invalidated").length).toBeGreaterThanOrEqual(1);
    expect(hasEntry(f.leagueId)).toBe(false);
  });
});

describe("what the logs and the stream reveal", () => {
  maybe("logs carry identifiers, timings and reasons, never a plan, a score or a roster", async () => {
    startRealPreparation({ debounceMs: 50 });
    await park("regularSeason", regSegment(0));
    await saveGamePlan(gb(), { ...DEFAULT_PLAN, blitz: 71, passRate: -9 });
    await waitPrepared(1);
    await pressCommissioner("regularSeason")(checkpointToken((await now()).state)!);
    const text = JSON.stringify(prepLog);
    expect(text).not.toMatch(/homeScore|awayScore|"plan"|blitz|passRate|"players"|"games":\[|password|cookie|p_depth|"id":"[A-Z]{2,3}-/);
    const state = (await now()).state;
    for (const g of state.games.slice(0, 5)) expect(text).not.toContain(g.id);
    expect(prepLog.every((e) => typeof e.event === "string")).toBe(true);
  });
});
