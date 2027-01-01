import { describe, expect, it } from "vitest";

import { broadcastGame } from "../src/engine/broadcast.js";
import { cleanPlan, DEFAULT_PLAN, type GamePlan } from "../src/engine/gameplan.js";
import { roster, teamList } from "../src/engine/roster.js";
import { simulateGame } from "../src/engine/sim.js";

/**
 * Wiring guard for the game plan (audit: analysis/44_game_plan_audit.ts, docs/decisions.md -> "Game plan audit").
 *
 *  - every dial reaches the engine: set alone to an extreme, it changes games
 *  - a dial reaches only the side that set it (the opponent's games stay the standard plan's)
 *  - a replay (`broadcastGame`, what online's `regenerateBroadcast` calls) with the stored
 *    plans is the game that was played, and a different plan is a different game
 */
const teams = teamList();
const GAMES = 24;

/** Everything a game's outcome is made of, to compare two runs: the score and each side's stat line. */
function fingerprint(seed: number, h: string, a: string, opts: { homePlan?: GamePlan; awayPlan?: GamePlan }): string {
  const g = simulateGame(seed, h, a, { homeRoster: roster(h), awayRoster: roster(a), overtime: "nfl", injuries: true, talentScale: 1.5, ...opts });
  return JSON.stringify([g.score, g.teams[0]!.s, g.teams[1]!.s]);
}

const pairs = Array.from({ length: GAMES }, (_, i) => ({ seed: 41000 + i, h: teams[(i * 3) % 32]!, a: teams[(i * 3 + 11) % 32]! }));
const base = pairs.map((p) => fingerprint(p.seed, p.h, p.a, {}));

/** The extreme each dial can be set to, alone. The personnel mix is three linked dials: it moves as one. */
const EXTREMES: Record<string, Partial<GamePlan>> = {
  passRate: { passRate: 15 },
  fourthRedZone: { fourthRedZone: 100 },
  fourthOpp: { fourthOpp: 100 },
  fourthOwn: { fourthOwn: 100 },
  blitz: { blitz: 100 },
  personnel: { p11: 40, p12: 40, p13: 20 },
  rbCommittee: { rbCommittee: 50 },
  qbRun: { qbRun: 100 },
  twoPoint: { twoPoint: 100 },
  fourthShort: { fourthShort: 100 },
  fourthLong: { fourthLong: 100 },
  kickoff: { kickoff: 100 },
  returns: { returns: 100 },
  rookies: { rookies: 100 },
};

describe("every game-plan dial reaches the engine", () => {
  it("covers every dial in GamePlan", () => {
    const covered = new Set(Object.values(EXTREMES).flatMap((p) => Object.keys(p)));
    for (const k of Object.keys(DEFAULT_PLAN)) expect(covered.has(k), `${k} has no wiring check`).toBe(true);
  });

  for (const [name, partial] of Object.entries(EXTREMES)) {
    it(`${name} changes games for the team that sets it, and only that team's plan is used`, () => {
      const plan = cleanPlan(partial);
      let changed = 0;
      pairs.forEach((p, i) => {
        if (fingerprint(p.seed, p.h, p.a, { homePlan: plan }) !== base[i]) changed++;
      });
      expect(changed, `${name} alone changed none of ${GAMES} games`).toBeGreaterThan(0);
    });
  }

  it("a plan set for the away team is not applied to the home team", () => {
    const plan = cleanPlan({ blitz: 100, passRate: 15 });
    // the same plan on both sides is a different game from the plan on one side only
    const p = pairs[0]!;
    const awayOnly = fingerprint(p.seed, p.h, p.a, { awayPlan: plan });
    const homeOnly = fingerprint(p.seed, p.h, p.a, { homePlan: plan });
    const both = fingerprint(p.seed, p.h, p.a, { homePlan: plan, awayPlan: plan });
    expect(new Set([awayOnly, homeOnly, both, base[0]]).size).toBe(4);
  });
});

describe("replay uses the plans the game was played with", () => {
  const plans = { home: cleanPlan({ blitz: 70, passRate: -10, fourthOpp: 60 }), away: cleanPlan({ passRate: 12, qbRun: 60 }) };
  const opts = (p: { home: GamePlan; away: GamePlan }) => ({ overtime: "nfl" as const, talentScale: 1.5, homePlan: p.home, awayPlan: p.away });

  it("the broadcast of a game is its final score, with and without plans", () => {
    for (const p of pairs.slice(0, 6)) {
      const o = { homeRoster: roster(p.h), awayRoster: roster(p.a), ...opts(plans) };
      const played = simulateGame(p.seed, p.h, p.a, { ...o, trace: true, injuries: true });
      const replay = broadcastGame(p.seed, p.h, p.a, o);
      expect(replay.finalScore).toEqual([played.score[0], played.score[1]]);
    }
  });

  it("replaying with a different plan is a different game, so the stored plan is what keeps the replay honest", () => {
    let differ = 0;
    for (const p of pairs.slice(0, 12)) {
      const mk = (pl: { home: GamePlan; away: GamePlan }) => broadcastGame(p.seed, p.h, p.a, { homeRoster: roster(p.h), awayRoster: roster(p.a), ...opts(pl) });
      const stored = mk(plans);
      const edited = mk({ home: DEFAULT_PLAN, away: DEFAULT_PLAN });
      if (JSON.stringify(stored.drives) !== JSON.stringify(edited.drives)) differ++;
    }
    expect(differ).toBeGreaterThan(8);
  });
});

describe("the decision audit is observation only", () => {
  it("recording decisions leaves the whole game identical (score, stats, drives, trace), with and without a plan", () => {
    const plan = cleanPlan({ fourthOpp: 100, fourthRedZone: 100, fourthShort: 100, twoPoint: 100, returns: 100 });
    for (const [i, p] of [undefined, plan].entries()) {
      const run = (audit?: unknown[]) => {
        const g = simulateGame(88000 + i, "KC", "BUF", { homeRoster: roster("KC"), awayRoster: roster("BUF"), overtime: "nfl", injuries: true, talentScale: 1.5, trace: true, ...(p ? { homePlan: p, awayPlan: p } : {}), ...(audit ? { audit: audit as never } : {}) } as never);
        const { audit: _recorded, ...rest } = g as unknown as Record<string, unknown>; // the result holds the recording array itself
        // the comparison really spans the score, both stat lines, the RNG state, the drives and the play trace
        for (const k of ["score", "teams", "rng", "drivesLog", "eventLog", "playTrace"]) expect(JSON.stringify(rest[k] ?? null).length, k).toBeGreaterThan(2);
        return JSON.stringify(rest);
      };
      const records: unknown[] = [];
      expect(run(records)).toBe(run());
      expect(records.length).toBeGreaterThan(0); // it did record
    }
  }, 120_000);
});
