import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { carriedLineup, resolveWeek } from "../src/fantasy/lineup.js";
import { blockPlan, buildLockSnapshot, buildPool, planBlocks } from "../src/fantasy/store.js";

/** A small synthetic league document: just the fields the lock snapshot reads. */
function fakeState(over: Partial<LeagueState> = {}): LeagueState {
  const players: Record<string, unknown> = {
    qb1: { id: "qb1", position: "QB", nfl_team: "KC", retired: false, free_agent: false, name: "A", age: 27, overall: 90 },
    rb1: { id: "rb1", position: "RB", nfl_team: "BUF", retired: false, free_agent: false, name: "B", age: 25, overall: 80, injury_status: { status: "out", weeks_out_est: [6, 6] } }, // hurt DURING the block
    wr1: { id: "wr1", position: "WR", nfl_team: "KC", retired: false, free_agent: false, name: "C", age: 25, overall: 80 },
    te1: { id: "te1", position: "TE", nfl_team: "PS:KC", retired: false, free_agent: false, name: "D", age: 25, overall: 70 },
    k1: { id: "k1", position: "K", nfl_team: "KC", retired: false, free_agent: false, name: "E", age: 30, overall: 80 },
    fa: { id: "fa", position: "WR", nfl_team: "FA", retired: false, free_agent: true, name: "F", age: 25, overall: 80 },
  };
  return {
    players,
    teams: { KC: {}, BUF: {}, MIA: {} },
    // week 2: MIA has no game (bye); weeks 1,3,4: everyone listed plays
    schedule: [
      { week: 1, phase: "REG", homeTeam: "KC", awayTeam: "BUF" }, { week: 1, phase: "REG", homeTeam: "MIA", awayTeam: "KC" },
      { week: 2, phase: "REG", homeTeam: "KC", awayTeam: "BUF" },
      { week: 3, phase: "REG", homeTeam: "KC", awayTeam: "BUF" }, { week: 3, phase: "REG", homeTeam: "MIA", awayTeam: "NY" },
      { week: 4, phase: "REG", homeTeam: "KC", awayTeam: "BUF" }, { week: 4, phase: "REG", homeTeam: "MIA", awayTeam: "NY" },
    ],
    // the injury report AT THE START of the block: the lock point. qb1 is out for 2 weeks; rb1 was healthy then.
    injuryLedger: { phase: "REG", fromWeek: 1, start: { qb1: { status: { status: "out", weeks_out_est: [2, 2] }, history: [] } } },
    config: { leagueFormat: "nfl" },
    ...over,
  } as unknown as LeagueState;
}

describe("the lock snapshot: only what is public at the checkpoint", () => {
  const ids = ["qb1", "rb1", "wr1", "te1", "fa"];
  it("takes byes from the schedule and 'out' only from the injury report at the START of the block", () => {
    const { snapshot, injuriesKnown } = buildLockSnapshot(fakeState(), { first: 1, last: 4 }, ids);
    expect(injuriesKnown).toBe(true);
    expect(snapshot.out).toEqual({ qb1: 2 }); // rb1's in-block injury (status on the player now) is NOT read
    expect(snapshot.byes.MIA).toEqual([2]);
    expect(snapshot.byes.KC).toBeUndefined();
    // not on an NFL roster at lock: practice squad and free agents have no team
    expect(snapshot.teamOf).toEqual({ qb1: "KC", rb1: "BUF", wr1: "KC" });
  });
  it("a hurt-during-the-block starter stays in the lineup: there is no hindsight substitution", () => {
    const { snapshot } = buildLockSnapshot(fakeState(), { first: 1, last: 4 }, ids);
    const pos = new Map([["qb1", "QB"], ["rb1", "RB"], ["wr1", "WR"], ["bq", "QB"], ["brb", "RB"]]);
    const lineup = { starters: { QB: "qb1", RB1: "rb1", RB2: "x", WR1: "wr1", WR2: "y", TE: "z", FLEX: "w" }, bench: ["bq", "brb"] } as never;
    // week 3: qb1's lock-time absence (2 weeks) is over; rb1 got hurt in week 2 or so, which the lock cannot know
    const wk3 = resolveWeek(lineup, pos, snapshot, 3);
    expect(wk3.find((o) => o.slot === "RB1")).toMatchObject({ playerId: "rb1", substituted: false });
    expect(wk3.find((o) => o.slot === "QB")).toMatchObject({ playerId: "qb1", substituted: false });
    // week 1-2: qb1 was out at the lock, so the first eligible bench player covers
    expect(resolveWeek(lineup, pos, snapshot, 1).find((o) => o.slot === "QB")).toMatchObject({ substituted: false, playerId: null }); // bench "bq" has no NFL team in this snapshot: unavailable
  });
  it("without a ledger for THIS block the injuries are unknown, and nobody is assumed out", () => {
    const stale = fakeState({ injuryLedger: { phase: "REG", fromWeek: 5, start: { qb1: { status: { status: "out", weeks_out_est: [2, 2] }, history: [] } } } as never });
    const { snapshot, injuriesKnown } = buildLockSnapshot(stale, { first: 1, last: 4 }, ids);
    expect(injuriesKnown).toBe(false);
    expect(snapshot.out).toEqual({});
  });
});

describe("pool, plan, carry-over", () => {
  it("the pool holds fantasy positions on NFL rosters only, as public fields", () => {
    const pool = buildPool(fakeState());
    expect(pool.map((p) => p.id).sort()).toEqual(["qb1", "rb1", "wr1"]); // no K, no practice squad, no free agent
    for (const p of pool) expect(Object.keys(p).sort()).toEqual(["age", "careerPpg", "id", "name", "overall", "position", "team"]);
  });
  it("plans follow the NFL's four online blocks, and a humans-only league keeps two", () => {
    const nfl = blockPlan(fakeState({ teams: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`T${i}`, {}])) as never }));
    expect(nfl.ends).toEqual([4, 9, 13, 18]);
    expect(planBlocks(nfl)).toEqual([{ first: 1, last: 4 }, { first: 5, last: 9 }, { first: 10, last: 13 }, { first: 14, last: 18 }]);
    const small = blockPlan(fakeState({ config: { leagueFormat: "humansOnly" } as never, teams: Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`T${i}`, {}])) as never }));
    expect(planBlocks(small)).toHaveLength(2);
    expect(small.ends.at(-1)).toBe(small.weeks);
  });
  it("carries the last lineup over only while every player in it is still on the roster", () => {
    const prev = { starters: { QB: "a", RB1: "b" }, bench: ["c"] } as never;
    expect(carriedLineup(prev, new Set(["a", "b", "c"]))).toBe(prev);
    expect(carriedLineup(prev, new Set(["a", "b", "x"]))).toBeNull();
    expect(carriedLineup(null, new Set(["a"]))).toBeNull();
  });
});
