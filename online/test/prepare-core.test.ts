import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";

import { deferBlockJobs, runBlockJob, takeBlockJobs } from "../src/blockJobs.js";
import { advanceStage } from "../src/phases.js";
import { PREPARABLE_STAGES, PREPARE_DEFAULTS, readPrepareConfig } from "../src/prepare.js";
import { applyDelta, canonical, deltaOf, fingerprint, inputDigest, inputParts, isPreparableJob, SIM_IRRELEVANT_KEYS } from "../src/prepareCore.js";

function league(stage: LeagueState["stage"]): LeagueState {
  const s = createLeague(90210, { ...DEFAULT_CONFIG, humanGmCount: 2, draftHumanRounds: 1 });
  fillRosterGaps(s);
  ["KC", "BUF"].forEach((c, i) => {
    s.gms[i]!.teamCode = c;
    s.gms[i]!.isHuman = true;
    s.teams[c]!.controlledBy = { kind: "human", gmId: s.gms[i]!.id } as never;
  });
  for (let i = 2; i < s.gms.length; i++) s.gms[i]!.isHuman = false;
  s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
  s.stage = stage;
  s.week = 1;
  s.reveal = emptyReveal();
  s.gamePlans = { KC: { passRate: 6 } as never };
  return s;
}
const everyoneReady = (s: LeagueState) => void s.gms.forEach((g) => g.isHuman && (s.readiness[g.id] = true));

describe("the fingerprint", () => {
  it("is the same document in any key order, and sees every change to a simulation input", () => {
    const s = league("offseasonDepthChart");
    const same = JSON.parse(JSON.stringify(s)) as LeagueState;
    const reordered = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(s)) as object).reverse()) as unknown as LeagueState;
    expect(inputDigest(reordered)).toBe(inputDigest(s));
    expect(inputDigest(same)).toBe(inputDigest(s));
    expect(canonical({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"x":2,"y":1}]},"b":1}');

    const changed = (edit: (x: LeagueState) => void) => {
      const x = JSON.parse(JSON.stringify(s)) as LeagueState;
      edit(x);
      return inputDigest(x);
    };
    const base = inputDigest(s);
    expect(changed((x) => (x.gamePlans!.KC!.passRate = 7))).not.toBe(base);
    expect(changed((x) => (x.gamePlans!.BUF = { passRate: 1 } as never))).not.toBe(base);
    expect(changed((x) => (Object.values(x.players)[0]!.overall += 1))).not.toBe(base);
    expect(changed((x) => (x.depthChart.KC = { QB: ["a"] }))).not.toBe(base);
    expect(changed((x) => (x.config = { ...x.config, talentImpact: 2 } as never))).not.toBe(base);
    expect(changed((x) => (x.offenseAdjust = 1))).not.toBe(base);
    expect(changed((x) => (x.season += 1))).not.toBe(base);
    expect(changed((x) => (x.stage = "preseason"))).not.toBe(base);
    expect(changed((x) => ((x as unknown as Record<string, unknown>).aKeyAddedNextYear = 1))).not.toBe(base); // unclassified keys count
  });

  it("ignores only the declared irrelevant keys, and the jobs and the build are part of it", () => {
    const s = league("offseasonDepthChart");
    const base = inputDigest(s);
    for (const key of SIM_IRRELEVANT_KEYS) {
      const x = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
      x[key] = { touched: true };
      expect(inputDigest(x as unknown as LeagueState), key).toBe(base);
    }
    const parts = inputParts(s);
    const job = { kind: "block", phase: "PRE", from: 1, to: 3 } as const;
    const a = fingerprint(parts, [job], "build-1");
    expect(fingerprint(parts, [{ ...job, to: 4 }], "build-1")).not.toBe(a);
    expect(fingerprint(parts, [job], "build-2")).not.toBe(a);
    expect(fingerprint(parts, [{ ...job, phase: "REG" }], "build-1")).not.toBe(a);
    // a job that carries anything the prepared one did not (the league's hidden-draw key, where the server holds one) is another job
    expect(fingerprint(parts, [{ ...job, key: "00ff" } as never], "build-1")).not.toBe(a);
  });
});

describe("what a block reads and writes", () => {
  it("never touches a key declared irrelevant, preseason or regular season (human teams, so game plans are read too)", () => {
    deferBlockJobs(true);
    try {
      const s = league("offseasonDepthChart");
      const reads = new Set<string>();
      for (let i = 0; i < 4; i++) {
        everyoneReady(s);
        advanceStage(s);
        for (const job of takeBlockJobs(s)) {
          const ignoredBefore = inputParts(s, true);
          const before = inputParts(s);
          const proxy = new Proxy(s, {
            get(t, k, r) {
              if (typeof k === "string") reads.add(k);
              return Reflect.get(t, k, r);
            },
            ownKeys() {
              throw new Error("a block must not enumerate the document: the fingerprint could not cover what it reads");
            },
          });
          runBlockJob(proxy, job);
          // the same check the worker makes: nothing irrelevant was changed, and the delta is computable
          const delta = deltaOf(before, ignoredBefore, s);
          expect(delta, JSON.stringify(job)).not.toBeNull();
          expect([...ignoredBefore.keys()].every((k) => inputParts(s, true).get(k) === ignoredBefore.get(k))).toBe(true);
        }
      }
      for (const key of SIM_IRRELEVANT_KEYS) expect(reads.has(key), `a block read "${key}"`).toBe(false);
      expect(reads.has("gamePlans")).toBe(true);
    } finally {
      deferBlockJobs(false);
    }
  }, 120_000);

  it("a delta carries exactly what a block changed, applies in place, and refuses a block that touched an irrelevant key", () => {
    const s = league("regularSeason");
    s.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
    deferBlockJobs(true);
    try {
      everyoneReady(s);
      advanceStage(s); // plays nothing: queues the segment
      const jobs = takeBlockJobs(s);
      expect(jobs).toHaveLength(1);
      const copy = JSON.parse(JSON.stringify(s)) as LeagueState;
      const before = inputParts(s);
      const ignored = inputParts(s, true);
      runBlockJob(s, jobs[0]!);
      const delta = deltaOf(before, ignored, s)!;
      expect(Object.keys(delta.changed).sort()).toEqual(expect.arrayContaining(["games", "players", "statLedger", "teams"]));
      expect(Object.keys(delta.changed)).not.toContain("gms");
      applyDelta(copy, delta);
      expect(JSON.stringify(canonical(copy))).toBe(JSON.stringify(canonical(s)));

      const tampered = JSON.parse(JSON.stringify(s)) as LeagueState;
      tampered.reveal = { touched: true } as never;
      expect(deltaOf(before, ignored, tampered)).toBeNull();
    } finally {
      deferBlockJobs(false);
    }
  }, 120_000);
});

describe("what may be prepared at all", () => {
  it("only preseason and regular-season blocks; never a playoff round, never the playoffs or any other offseason stage", () => {
    expect(isPreparableJob({ kind: "block", phase: "PRE", from: 1, to: 3 })).toBe(true);
    expect(isPreparableJob({ kind: "block", phase: "REG", from: 5, to: 9 })).toBe(true);
    expect(isPreparableJob({ kind: "playoffs" })).toBe(false);
    expect(isPreparableJob({ kind: "playoffRound" })).toBe(false);
    expect([...PREPARABLE_STAGES].sort()).toEqual(["leagueDevelopments", "midseasonDepthChart", "offseasonDepthChart", "preseason", "regularSeason"]);
    for (const stage of ["playoffs", "offseasonDraft", "offseasonFreeAgency", "offseasonSignings", "offseasonRetirement", "tradeDeadline", "endOfSeasonAnnounce"]) {
      expect(PREPARABLE_STAGES.has(stage)).toBe(false);
    }
  });
});

describe("the configuration switch", () => {
  it("is on by default, off for PREPARE_BLOCKS=off, and rejects nonsense without half-applying it", () => {
    expect(readPrepareConfig({}).config).toEqual(PREPARE_DEFAULTS);
    for (const off of ["off", "OFF", "0", "false", "no", "disabled"]) expect(readPrepareConfig({ PREPARE_BLOCKS: off }).config.enabled, off).toBe(false);
    expect(readPrepareConfig({ PREPARE_BLOCKS: "on" }).config.enabled).toBe(true);
    const bad = readPrepareConfig({ PREPARE_DEBOUNCE_MS: "-5", PREPARE_MAX_ENTRIES: "lots", PREPARE_TTL_MS: "60000" });
    expect(bad.config).toMatchObject({ debounceMs: PREPARE_DEFAULTS.debounceMs, maxEntries: PREPARE_DEFAULTS.maxEntries, ttlMs: 60000 });
    expect(bad.warnings).toHaveLength(2);
  });
});
