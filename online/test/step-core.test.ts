import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";

import { type BlockJob, runBlockJob } from "../src/blockJobs.js";
import { applyDelta, canonical } from "../src/prepareCore.js";
import { pack, pieceLabel, piecesOf, playStep, unpack, begin } from "../src/stepCore.js";

/**
 * A block played one week at a time is the same block (`stepCore.ts`). Real leagues, real games: the whole document is
 * compared, including the ledgers, the injury report, the replay inputs and the transient fantasy capture.
 */
const KEY = "ab".repeat(32);

function league(stage: LeagueState["stage"]): LeagueState {
  const s = createLeague(4242, { ...DEFAULT_CONFIG, humanGmCount: 3 });
  fillRosterGaps(s);
  s.gms.slice(0, 3).forEach((g, i) => { g.isHuman = true; g.teamCode = ["KC", "BUF", "GB"][i]!; });
  s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
  s.stage = stage;
  s.week = 1;
  return JSON.parse(JSON.stringify(s)) as LeagueState; // as it comes out of the database
}
const copy = (s: LeagueState) => JSON.parse(JSON.stringify(s)) as LeagueState;

/** `restart`: every piece starts from the saved form, as after a restart, instead of from what the worker still holds. */
function inPieces(before: LeagueState, jobs: BlockJob[], restart: boolean): LeagueState {
  const pieces = piecesOf(jobs);
  let saved: Uint8Array | undefined;
  for (let done = 0; ; ) {
    const r = playStep({ pieces, done, run: restart ? `r${done}` : "same", ...(saved ? { saved } : { base: copy(before) }) });
    expect(r.done).toBe(done + 1);
    ({ saved, done } = r);
    if (!r.delta) continue;
    const live = copy(before);
    applyDelta(live, r.delta);
    // and an outcome asked for again, from the saved form alone, is the same one
    expect(canonical(playStep({ pieces, done, run: "later", saved }).delta)).toBe(canonical(r.delta));
    return live;
  }
}

describe("a block played piece by piece", () => {
  const cases: [string, LeagueState["stage"], BlockJob[], BlockJob[]][] = [
    ["the preseason", "preseason", [], [{ kind: "block", phase: "PRE", from: 1, to: 3, key: KEY }]],
    ["weeks 1-4", "regularSeason", [], [{ kind: "block", phase: "REG", from: 1, to: 4, key: KEY }]],
    ["weeks 5-9, after a first block", "regularSeason", [{ kind: "block", phase: "REG", from: 1, to: 4, key: KEY }], [{ kind: "block", phase: "REG", from: 5, to: 9, key: KEY }]],
  ];
  for (const [name, stage, earlier, jobs] of cases) {
    it(`${name}: is the block played whole, to the byte`, () => {
      const before = league(stage);
      for (const j of earlier) runBlockJob(before, j);
      const whole = copy(before);
      for (const j of jobs) runBlockJob(whole, j);
      const expected = canonical(copy(whole));
      expect(whole.games.length).toBeGreaterThan(before.games.length);
      expect(canonical(copy(inPieces(before, jobs, false)))).toBe(expected);
      expect(canonical(copy(inPieces(before, jobs, true)))).toBe(expected);
    }, 120_000);
  }

  it("each round of the postseason, with the check-ins it writes", () => {
    const s = league("playoffs");
    runBlockJob(s, { kind: "block", phase: "REG", from: 1, to: 2, key: KEY });
    s.bracket = new MockSimulationService().seedBracket(s);
    let state = copy(s);
    for (let round = 0; round < 4; round++) {
      for (const g of state.gms) if (g.isHuman) state.readiness[g.id] = false;
      const job: BlockJob = { kind: "playoffRound", key: KEY };
      const whole = copy(state);
      runBlockJob(whole, job);
      const pieces = inPieces(state, [job], true);
      expect(canonical(copy(pieces))).toBe(canonical(copy(whole)));
      state = copy(whole);
    }
    expect(state.bracket!.champion).toBeTruthy();
  }, 120_000);

  it("names its pieces without saying anything about a result", () => {
    const pieces = piecesOf([{ kind: "block", phase: "REG", from: 5, to: 7 }, { kind: "playoffRound" }]);
    expect(pieces.map(pieceLabel)).toEqual(["week 5", "week 6", "week 7", "the playoff round"]);
  });

  it("refuses a saved block of another format", () => {
    const w = { ...begin(league("preseason")), format: 99 };
    expect(() => unpack(pack(w))).toThrow(/format 99/);
  });
});
