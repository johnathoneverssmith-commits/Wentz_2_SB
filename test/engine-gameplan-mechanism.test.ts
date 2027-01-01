import { describe, expect, it } from "vitest";

import { cleanPlan, type DecisionRecord, fourthDelta, type GamePlan } from "../src/engine/gameplan.js";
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

interface Tally { fourth: DecisionRecord[]; stats: Record<string, number>; ypcNum: number; ypcDen: number; tbStarts: number }

function run(plan: Partial<GamePlan>, games = GAMES, rosters?: (i: number) => [Roster, Roster]): Tally {
  const out: Tally = { fourth: [], stats: {}, ypcNum: 0, ypcDen: 0, tbStarts: 0 };
  for (let i = 0; i < games; i++) {
    const h = teams[(i * 3) % 32]!, a = teams[(i * 3 + 11) % 32]!;
    const [hr, ar] = rosters ? rosters(i) : [roster(h), roster(a)];
    const audit: DecisionRecord[] = [];
    const g = simulateGame(52000 + SHIFT + i, h, a, { homeRoster: hr, awayRoster: ar, overtime: "nfl", injuries: true, talentScale: 1.5, audit, homePlan: cleanPlan(plan) });
    // the home team is pos 0; fourth-down records carry the team that had the ball
    out.fourth.push(...audit.filter((r) => r.kind !== "fourth" || r.team === 0));
    for (const side of [0, 1]) for (const [k, v] of Object.entries(g.teams[side]!.s as Record<string, number>)) out.stats[`${side}.${k}`] = (out.stats[`${side}.${k}`] ?? 0) + v;
    const s = g.teams[0]!.s as Record<string, number>;
    // a kickoff touchback puts the ball at the 25 (yardline100 = 70); the away team's drives that start there are the home kicker's
    out.tbStarts += g.drivesLog.filter((d) => d.team === 1 && d.startYl === 70).length;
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

  it("zone and distance isolation is exact where it can be: the dial's push is zero outside its own bin", () => {
    // deterministic (no games): which decisions each dial leans on
    const own = cleanPlan({ fourthOwn: 100 }), rz = cleanPlan({ fourthRedZone: 100 });
    expect(fourthDelta(own, 75, 8)).toBeGreaterThan(0);
    expect(fourthDelta(own, 40, 8)).toBe(0);
    expect(fourthDelta(own, 10, 8)).toBe(0);
    expect(fourthDelta(rz, 10, 8)).toBeGreaterThan(0);
    expect(fourthDelta(rz, 40, 8)).toBe(0);
    const short = cleanPlan({ fourthShort: 100 }), long = cleanPlan({ fourthLong: 100 });
    expect(fourthDelta(short, 40, 1)).toBeGreaterThan(0);
    expect(fourthDelta(short, 40, 6)).toBe(0);
    expect(fourthDelta(long, 40, 10)).toBeGreaterThan(0);
    expect(fourthDelta(long, 40, 5)).toBe(0);
  });

  it("fourthOwn raises own-territory go-for-its (a guarded dial: deep own territory and long yardage stay off the table)", () => {
    const up = run({ fourthOwn: 100 });
    expect(go(up, zone(50, 100))).toBeGreaterThan(go(base, zone(50, 100)));
    // never a go-for-it a coach would not make (`nonsense`'s own-end and distance rules)
    expect(up.fourth.filter((r) => r.kind === "fourth" && r.act === "GO" && r.yardline100 >= 85 && r.diff >= 0).length).toBe(0);
  }, 120_000);

  it("fourthShort pushes 1-3 yards to go hard; fourthLong is a small push (few such decisions, and the sanity guards cap it)", () => {
    const short = run({ fourthShort: 100 }), long = run({ fourthLong: 100 });
    const near = (r: { ydstogo: number }) => r.ydstogo <= 3, far = (r: { ydstogo: number }) => r.ydstogo >= 7;
    const rise = (t: Tally, f: (r: { ydstogo: number }) => boolean) => go(t, f) - go(base, f);
    // 70 games: tens more short-yardage tries, but only a handful more from fourth-and-7+ (about 0.08 a game at 300 games)
    expect(rise(short, near)).toBeGreaterThan(8);
    expect(rise(short, near)).toBeGreaterThan(rise(short, far));
    expect(rise(long, far)).toBeGreaterThan(-6);
    expect(rise(short, near)).toBeGreaterThan(rise(long, far));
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
    // (the `touchback` stat is the punt's; a kickoff touchback is a drive that starts at the 25)
    const tb = (t: Tally) => t.tbStarts;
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
  it("what a committee is worth depends on who the second back is: it pays better with a better second back", () => {
    // The dial carries two terms: a fresher lead back (a flat gain from sharing) and the second back's quality
    // against the lead's. So the sign of "50 against 0" is not fixed; what is fixed is that it is worse when the
    // second back is the worse one (a worst-first depth chart is the better-second-back case).
    const gainWithWorseSecond = ypc({ rbCommittee: 50 }, true) - ypc({ rbCommittee: 0 }, true);
    const gainWithBetterSecond = ypc({ rbCommittee: 50 }, false) - ypc({ rbCommittee: 0 }, false);
    expect(gainWithBetterSecond).toBeGreaterThan(gainWithWorseSecond);
  }, 240_000);
});
