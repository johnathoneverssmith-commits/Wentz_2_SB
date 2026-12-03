import { describe, expect, it } from "vitest";

import { cleanPlan, type DecisionRecord, type GamePlan } from "../src/engine/gameplan.js";
import { Roster, roster, teamList } from "../src/engine/roster.js";
import { simulateGame } from "../src/engine/sim.js";

/**
 * Mechanism guard: each dial is checked through the quantity it is *supposed* to move (a decision count,
 * a stat line, the yards a carry), not merely that the game came out different. A dial that only shifted
 * the random stream would pass a "changed the score" test and fail here.
 *
 * Every comparison runs the same seeds both ways with the plan on the home team; the directional claims
 * (+100 against -100) are wide enough that they do not rest on the lucky seeds
 * (`SEED_SHIFT=1000 npx vitest run test/engine-gameplan-mechanism.test.ts` re-checks on another set).
 */
const SHIFT = Number(process.env.SEED_SHIFT ?? "0");
const teams = teamList();
const GAMES = 70;

interface Tally { fourth: DecisionRecord[]; stats: Record<string, number>; ypcNum: number; ypcDen: number }

function run(plan: Partial<GamePlan>, games = GAMES, rosters?: (i: number) => [Roster, Roster]): Tally {
  const out: Tally = { fourth: [], stats: {}, ypcNum: 0, ypcDen: 0 };
  for (let i = 0; i < games; i++) {
    const h = teams[(i * 3) % 32]!, a = teams[(i * 3 + 11) % 32]!;
    const [hr, ar] = rosters ? rosters(i) : [roster(h), roster(a)];
    const audit: DecisionRecord[] = [];
    const g = simulateGame(52000 + SHIFT + i, h, a, { homeRoster: hr, awayRoster: ar, overtime: "nfl", injuries: true, talentScale: 1.5, audit, homePlan: cleanPlan(plan) });
    // the home team is pos 0; fourth-down records carry the team that had the ball
    out.fourth.push(...audit.filter((r) => r.kind !== "fourth" || r.team === 0));
    for (const side of [0, 1]) for (const [k, v] of Object.entries(g.teams[side]!.s as Record<string, number>)) out.stats[`${side}.${k}`] = (out.stats[`${side}.${k}`] ?? 0) + v;
    const s = g.teams[0]!.s as Record<string, number>;
    out.ypcNum += s.rush_yards ?? 0;
    out.ypcDen += s.rush_att ?? 0;
  }
  return out;
}
const go = (t: Tally, f: (r: Extract<DecisionRecord, { kind: "fourth" }>) => boolean) =>
  t.fourth.filter((r): r is Extract<DecisionRecord, { kind: "fourth" }> => r.kind === "fourth" && r.act === "GO" && f(r)).length;
const zone = (lo: number, hi: number) => (r: { yardline100: number }) => r.yardline100 > lo && r.yardline100 <= hi;

describe("fourth down: each dial moves the go-for-it count where it says it does", () => {
  const base = run({}), hi = (p: Partial<GamePlan>) => run(p), lo = (p: Partial<GamePlan>) => run(p);
  it.each([
    ["fourthRedZone", zone(0, 20)],
    ["fourthOpp", zone(20, 50)],
  ] as const)("%s", (key, f) => {
    const up = go(hi({ [key]: 100 }), f), down = go(lo({ [key]: -100 }), f), mid = go(base, f);
    expect(up, `${key} +100 ${up} vs standard ${mid}`).toBeGreaterThan(mid);
    expect(down, `${key} -100 ${down} vs standard ${mid}`).toBeLessThan(mid);
  }, 120_000);

  it("fourthOwn pushes up only (the sanity guard keeps a deep-own-territory go off the table) and never out of its zone", () => {
    const up = run({ fourthOwn: 100 });
    expect(go(up, zone(50, 100))).toBeGreaterThanOrEqual(go(base, zone(50, 100)));
    // the other two zones are not touched by this dial
    expect(go(up, zone(0, 50))).toBe(go(base, zone(0, 50)));
  }, 120_000);

  it("fourthShort acts on 1-3 yards to go and fourthLong on 7+, and neither on the other", () => {
    const short = run({ fourthShort: 100 }), long = run({ fourthLong: 100 });
    const near = (r: { ydstogo: number }) => r.ydstogo <= 3, far = (r: { ydstogo: number }) => r.ydstogo >= 7;
    expect(go(short, near)).toBeGreaterThan(go(base, near));
    expect(go(short, far)).toBe(go(base, far));
    expect(go(long, far)).toBeGreaterThanOrEqual(go(base, far));
    expect(go(long, near)).toBe(go(base, near));
  }, 120_000);
});

describe("the other dials move the quantity they name", () => {
  it("twoPoint: tries for two happen only when the dial is on", () => {
    const tries = (t: Tally) => t.fourth.filter((r) => r.kind === "two" && r.go).length;
    expect(tries(run({ twoPoint: 0 }, 50))).toBe(0);
    expect(tries(run({ twoPoint: 100 }, 50))).toBeGreaterThan(3);
    expect(tries(run({ twoPoint: -100 }, 50))).toBeLessThanOrEqual(tries(run({ twoPoint: 100 }, 50)));
  }, 120_000);

  it("quarterback runs: scrambles and keepers rise with +100 and fall with -100", () => {
    const runs = (t: Tally) => (t.stats["0.scramble"] ?? 0) + (t.stats["0.qb_keeper"] ?? 0);
    const up = runs(run({ qbRun: 100 })), mid = runs(run({})), down = runs(run({ qbRun: -100 }));
    expect(up).toBeGreaterThan(mid);
    expect(down).toBeLessThan(mid);
  }, 120_000);

  it("kickoffs: a deep kick means more touchbacks, a pinned one fewer (kicking-team side only)", () => {
    // `touchback` is credited to the receiving side, so the home kicker's touchbacks are the away team's
    const tb = (t: Tally) => t.stats["1.touchback"] ?? 0;
    expect(tb(run({ kickoff: 100 }))).toBeGreaterThan(tb(run({})));
    expect(tb(run({ kickoff: -100 }))).toBeLessThan(tb(run({})));
  }, 120_000);

  it("returns: fair-catching shows up as fair catches; bringing everything back removes them", () => {
    const fc = (t: Tally) => t.fourth.filter((r) => r.kind === "fair_catch").length;
    expect(fc(run({ returns: -100 }))).toBeGreaterThan(fc(run({ returns: 100 })));
  }, 120_000);

  it("personnel: heavier sets raise the carry share and the yards a carry, and lower the passing rate", () => {
    const mix = { p11: 25, p12: 45, p13: 30 };
    const b = run({}, 120), h = run(mix, 120);
    const share = (t: Tally) => t.stats["0.rush_att"]! / (t.stats["0.rush_att"]! + t.stats["0.dropbacks"]!);
    expect(share(h)).toBeGreaterThan(share(b));
    expect(h.ypcNum / h.ypcDen).toBeGreaterThan(b.ypcNum / b.ypcDen);
  }, 180_000);
});

describe("rbCommittee: the yards a carry follow who gets the carries", () => {
  // a roster whose backs are ordered by the test: the committee's effect has a sign only if the two backs differ
  const withBackOrder = (code: string, firstBest: boolean): Roster => {
    const players = [...roster(code).depth.values()].flat();
    const backs = players.filter((p) => p.position === "RB").sort((a, b) => (b.overall ?? 0) - (a.overall ?? 0));
    const order = (firstBest ? backs : [...backs].reverse()).map((p) => p.id);
    return new Roster(code, players, { RB: order });
  };
  const ypc = (plan: Partial<GamePlan>, firstBest: boolean): number => {
    let y = 0, n = 0;
    for (let i = 0; i < 160; i++) {
      const h = teams[(i * 3) % 32]!, a = teams[(i * 3 + 11) % 32]!;
      const g = simulateGame(63000 + SHIFT + i, h, a, { homeRoster: withBackOrder(h, firstBest), awayRoster: roster(a), overtime: "nfl", talentScale: 1.5, homePlan: cleanPlan(plan) });
      const s = g.teams[0]!.s as Record<string, number>;
      y += s.rush_yards ?? 0; n += s.rush_att ?? 0;
    }
    return y / n;
  };
  it("sharing carries with a worse back costs yards a carry, and with a better back gains them", () => {
    // lead back best, so the second is worse: more committee, fewer yards
    expect(ypc({ rbCommittee: 50 }, true)).toBeLessThan(ypc({ rbCommittee: 0 }, true));
    // lead back worst, so the second is better: more committee, more yards
    expect(ypc({ rbCommittee: 50 }, false)).toBeGreaterThan(ypc({ rbCommittee: 0 }, false));
  }, 240_000);
});
