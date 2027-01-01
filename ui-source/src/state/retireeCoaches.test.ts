import { describe, expect, it } from "vitest";

import type { Coach, CoachRole, LeagueState, Player } from "@/domain";
import { COACH_ROLES } from "@/domain";

import { COACH_CANDIDATE_SOURCES, closeCoachingMarket, openCoachingMarket, seedCoachingMarket } from "./coachingMarket.ts";
import { ratingOf } from "./coachingDraft.ts";
import {
  ELIGIBLE_GAP,
  MAX_ENTRANTS_PER_SEASON,
  MAX_UNHIRED_RETIREES,
  type RetireeEvidence,
  legacyScore,
  recordRetireeEvidence,
  retiredPlayerSource,
  rolesForRetiree,
} from "./retireeCoaches.ts";
import { compactRetired } from "./saveCompaction.ts";
import { createLeague, DEFAULT_CONFIG, forgetOldRetirees } from "./seed.ts";

const SEASON = 2030;
const needAll = (n = 2): Record<CoachRole, number> => Object.fromEntries(COACH_ROLES.map((r) => [r, n])) as Record<CoachRole, number>;
const ctxFor = (season: number, seed: number, need = needAll()) => ({ season, seed, need });

/** A bare league: enough for the pure source and the evidence recorder. */
function bare(seed = 7, season = SEASON): LeagueState {
  return { seed, season, players: {}, coaches: {}, awards: [], allPro: [], hallOfFame: [], coachSourcePlayerIds: [], standingFreeAgents: [] } as unknown as LeagueState;
}
function evidence(i: number, over: Partial<RetireeEvidence> = {}): RetireeEvidence {
  return { playerId: `p${i}`, name: `Player ${i}`, position: "QB", retiredSeason: SEASON - 3, age: 36, legacy: 80, hallOfFame: false, ...over };
}
function retiree(id: string, position: string, retiredSeason: number, extra: Partial<Player> = {}): Player {
  return {
    id,
    name: `Name ${id}`,
    position,
    age: 35,
    retired: true,
    retired_season: retiredSeason,
    overall: 70,
    career: { seasons: 12, peak: 95 },
    attributes: { a: 1 },
    injury_history: [],
    ...extra,
  } as unknown as Player;
}
const allPro = (id: string, n: number) => Array.from({ length: n }, (_, i) => ({ season: i + 1, playerId: id, name: id, position: "QB", team: "X" }));
const sourced = (s: LeagueState, ctx = ctxFor(s.season, 11)) => retiredPlayerSource(s, ctx);

describe("elite evidence", () => {
  it("uses career history, not the diminished final rating", () => {
    const s = bare();
    s.allPro = allPro("a", 3) as never;
    expect(legacyScore(s, retiree("a", "QB", SEASON - 3, { overall: 61 })).elite).toBe(true);
    expect(legacyScore(s, retiree("b", "QB", SEASON - 3, { overall: 61, career: { seasons: 4, peak: 72 } as never })).elite).toBe(false);
  });
});

describe("evidence capture survives compaction", () => {
  it("records only real elite retirees and keeps them after the player records are deleted", () => {
    const s = bare(7, SEASON - 3 + 1); // the rollover after the retirement season
    s.allPro = allPro("a", 2) as never;
    s.players = {
      a: retiree("a", "QB", SEASON - 3),
      b: retiree("b", "WR", SEASON - 3, { career: { seasons: 2, peak: 70 } as never }),
    };
    compactRetired(s); // the real rollover order: compact, then forget
    s.season += 1; // forgetOldRetirees only drops retirees older than a season
    forgetOldRetirees(s);
    expect(s.players.a).toBeUndefined();
    expect(s.retireeEvidence!.map((r) => r.playerId)).toEqual(["a"]);
    expect(s.retireeEvidence![0]).toMatchObject({ position: "QB", retiredSeason: SEASON - 3, age: 35 });
  });

  it("is idempotent, and either hook alone is enough", () => {
    const s = bare();
    s.allPro = allPro("a", 2) as never;
    s.players = { a: retiree("a", "QB", SEASON - 1) };
    recordRetireeEvidence(s);
    recordRetireeEvidence(s);
    compactRetired(s);
    expect(s.retireeEvidence).toHaveLength(1);
    const t = bare();
    t.allPro = allPro("a", 2) as never;
    t.players = { a: retiree("a", "QB", SEASON - 3) };
    forgetOldRetirees(t); // no compactRetired first
    expect(t.retireeEvidence!.map((r) => r.playerId)).toEqual(["a"]);
  });

  it("an older save with no evidence and no retirees stays empty and offers nobody", () => {
    const s = bare();
    expect(sourced(s)).toEqual([]);
    forgetOldRetirees(s);
    expect(s.retireeEvidence ?? []).toEqual([]);
    expect(sourced(s)).toEqual([]);
  });

  it("drops evidence once its window is over", () => {
    const s = bare();
    s.retireeEvidence = [evidence(1, { retiredSeason: SEASON - 9 }), evidence(2)];
    recordRetireeEvidence(s);
    expect(s.retireeEvidence.map((r) => r.playerId)).toEqual(["p2"]);
  });
});

describe("the source is pure and deterministic", () => {
  const league = () => {
    const s = bare();
    s.retireeEvidence = Array.from({ length: 40 }, (_, i) => evidence(i, { position: ["QB", "WR", "ILB", "CB", "K", "OT"][i % 6]!, legacy: 60 + (i % 35) }));
    return s;
  };
  it("returns identical candidates for identical inputs and does not touch state", () => {
    const s = league();
    const before = JSON.stringify(s);
    const a = sourced(s);
    const b = sourced(s);
    expect(a.length).toBeGreaterThan(0);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(s)).toBe(before);
  });
  it("does not depend on evidence order or process history", () => {
    const s = league();
    const t = league();
    t.retireeEvidence!.reverse();
    sourced(t, ctxFor(SEASON, 99)); // an unrelated earlier call changes nothing
    expect(JSON.stringify(sourced(t))).toBe(JSON.stringify(sourced(s)));
  });
  it("differs by seed", () => {
    const s = league();
    const ids = (seed: number) => sourced(s, ctxFor(SEASON, seed)).map((c) => c.id).join();
    expect(new Set([1, 2, 3, 4, 5, 6].map(ids)).size).toBeGreaterThan(1);
  });
});

describe("the eligibility window (3-5 seasons after retirement)", () => {
  const entered = (gap: number): number => {
    let total = 0;
    for (let seed = 1; seed <= 80; seed++) {
      const s = bare(seed);
      s.retireeEvidence = [evidence(1, { retiredSeason: SEASON - gap, legacy: 95 })];
      total += sourced(s, ctxFor(SEASON, seed)).length;
    }
    return total;
  };
  it("nobody enters before year three or after year five", () => {
    for (const gap of [0, 1, 2, 6, 9]) expect(entered(gap), `gap ${gap}`).toBe(0);
    for (let gap = ELIGIBLE_GAP.min; gap <= ELIGIBLE_GAP.max; gap++) expect(entered(gap), `gap ${gap}`).toBeGreaterThan(0);
  });
  it("eligible is not guaranteed: most eligible retirees do not enter in a given year", () => {
    expect(entered(3)).toBeLessThan(80 * 0.5);
  });
  it("the window follows the market's season, so a later market sees the same player one year on", () => {
    const s = bare();
    s.retireeEvidence = Array.from({ length: 60 }, (_, i) => evidence(i, { retiredSeason: SEASON - 5, legacy: 90 }));
    expect(sourced(s, ctxFor(SEASON, 5)).length).toBeGreaterThan(0);
    expect(retiredPlayerSource({ ...s, season: SEASON + 1 }, ctxFor(SEASON + 1, 5))).toEqual([]); // year six
  });
});

describe("role mapping and supply", () => {
  it("maps position to a role the game hires, K/P to special teams, never HC or MED", () => {
    const rec = (position: string) => ({ position, legacy: 60, hallOfFame: false });
    expect(rolesForRetiree(rec("QB"), 0.99)).toEqual(["QB"]);
    expect(rolesForRetiree(rec("K"), 0)).toEqual(["ST"]);
    expect(rolesForRetiree(rec("P"), 0)).toEqual(["ST"]);
    expect(rolesForRetiree({ position: "QB", legacy: 90, hallOfFame: true }, 0.1)).toEqual(["OC", "QB"]);
    expect(rolesForRetiree({ position: "ILB", legacy: 90, hallOfFame: true }, 0.1)[0]).toBe("DC");
    for (const pos of ["QB", "RB", "WR", "TE", "OT", "OG", "C", "EDGE", "DT", "ILB", "CB", "S", "K", "P"]) {
      for (const role of [...rolesForRetiree({ position: pos, legacy: 99, hallOfFame: true }, 0), ...rolesForRetiree({ position: pos, legacy: 60, hallOfFame: false }, 0.9)]) {
        expect(COACH_ROLES).toContain(role);
        expect(["HC", "MED"]).not.toContain(role);
      }
    }
  });

  it("respects the market's need: a role with no slot yields no candidate, a closed coordinator slot falls back to the position role", () => {
    const s = bare();
    s.retireeEvidence = Array.from({ length: 80 }, (_, i) => evidence(i, { position: "QB", legacy: 95, hallOfFame: true }));
    expect(sourced(s, ctxFor(SEASON, 3, { ...needAll(), QB: 0, OC: 0 }))).toEqual([]);
    const noOc = sourced(s, ctxFor(SEASON, 3, { ...needAll(), OC: 0 }));
    expect(noOc.length).toBeGreaterThan(0);
    expect(noOc.every((c) => c.role === "QB")).toBe(true);
    expect(sourced(s, ctxFor(SEASON, 3, { ...needAll(0), QB: 1 })).length).toBeLessThanOrEqual(1);
  });

  it("bounds supply: per season, unhired, and by the total need", () => {
    const s = bare();
    s.retireeEvidence = Array.from({ length: 120 }, (_, i) => evidence(i, { position: "ILB", legacy: 95, hallOfFame: true }));
    expect(sourced(s).length).toBe(MAX_ENTRANTS_PER_SEASON);
    expect(sourced(s, ctxFor(SEASON, 11, { ...needAll(0), LB: 1 })).length).toBe(1);
    // unhired retiree-coaches already on the market use up the room
    for (let i = 0; i < MAX_UNHIRED_RETIREES - 1; i++) {
      s.coaches[`cp_old${i}`] = { id: `cp_old${i}`, name: "x", role: "LB", team: null, contract: null, origin: "retiredPlayer", sourcePlayerId: `old${i}`, enteredSeason: SEASON - 1 } as Coach;
    }
    expect(sourced(s).length).toBe(1);
    // ... but hired ones do not
    for (const c of Object.values(s.coaches)) c.team = "KC";
    expect(sourced(s).length).toBe(MAX_ENTRANTS_PER_SEASON);
  });

  it("builds valid, role-appropriate coaches with full provenance", () => {
    const s = bare();
    s.retireeEvidence = ["QB", "ILB", "K", "WR", "CB"].flatMap((pos, i) =>
      Array.from({ length: 40 }, (_, j) => evidence(i * 100 + j, { position: pos, legacy: 90, hallOfFame: j % 2 === 0, age: 36 })),
    );
    const seen = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      for (const c of sourced(s, ctxFor(SEASON, seed))) {
        seen.add(c.role);
        expect(c.id).toBe(`cp_${c.sourcePlayerId}`);
        expect(c).toMatchObject({ team: null, contract: null, status: "active", origin: "retiredPlayer", enteredSeason: SEASON });
        expect(c.sourceRetiredSeason).toBe(SEASON - 3);
        expect(typeof c.sourcePosition).toBe("string");
        expect(c.age).toBe(39);
        const r = ratingOf(c);
        expect(r).toBeGreaterThanOrEqual(35);
        expect(r).toBeLessThanOrEqual(99);
        if (c.role === "OC") expect(c).toMatchObject({ playCallIq: expect.any(Number), scheme: expect.any(String), tendencyPassRate: expect.any(Number) });
        else if (c.role === "DC") expect(c).toMatchObject({ playCallIq: expect.any(Number), scheme: expect.any(String), tendencyBlitzRate: expect.any(Number) });
        else expect(c.overall).toEqual(expect.any(Number));
      }
    }
    expect(seen.has("ST")).toBe(true);
    expect(seen.size).toBeGreaterThan(2);
  });
});

describe("quality: positively correlated with the player, far from determined by him", () => {
  it("measured on the generated coach ratings (eligibility, entry filter and clamping included)", () => {
    const xs: number[] = [];
    const ys: number[] = [];
    let clamped = 0;
    for (let seed = 1; seed <= 2500; seed++) {
      const s = bare(seed);
      // an elite pool: legacy 35 .. 75, the spread measured on real elite retirees (mean 55, sd 12), mixed positions
      s.retireeEvidence = Array.from({ length: 12 }, (_, i) =>
        evidence(i, { position: ["QB", "WR", "ILB", "CB", "OT", "S"][i % 6]!, legacy: 35 + ((i * 7 + seed * 13) % 41) }),
      );
      for (const c of retiredPlayerSource(s, ctxFor(SEASON, seed * 31))) {
        const e = s.retireeEvidence.find((r) => r.playerId === c.sourcePlayerId)!;
        xs.push(e.legacy);
        const rating = ratingOf(c);
        ys.push(rating);
        if (rating <= 35 || rating >= 99) clamped++;
      }
    }
    const n = xs.length;
    expect(n).toBeGreaterThan(1500);
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    const mx = mean(xs);
    const my = mean(ys);
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      sxy += (xs[i]! - mx) * (ys[i]! - my);
      sxx += (xs[i]! - mx) ** 2;
      syy += (ys[i]! - my) ** 2;
    }
    const r = sxy / Math.sqrt(sxx * syy);
    if (process.env.RETIREE_STATS) console.log(`n=${n} r=${r.toFixed(3)} clamped=${(clamped / n).toFixed(3)} sd=${Math.sqrt(syy / n).toFixed(1)}`);
    expect(r).toBeGreaterThan(0.2);
    expect(r).toBeLessThan(0.5);
    expect(clamped / n).toBeLessThan(0.08);
    // elite players can be mediocre coaches, lesser players excellent ones
    expect(ys.some((y, i) => xs[i]! >= 68 && y < 60)).toBe(true);
    expect(ys.some((y, i) => xs[i]! <= 45 && y > 85)).toBe(true);
    // and on average the greats do coach better
    const hi = ys.filter((_, i) => xs[i]! >= 65);
    const lo = ys.filter((_, i) => xs[i]! <= 45);
    expect(mean(hi)).toBeGreaterThan(mean(lo) + 3);
    expect(mean(hi)).toBeLessThan(mean(lo) + 22);
  });
});

describe("the market owns insertion", () => {
  function market(seed = 21) {
    const s = createLeague(seed, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 1 });
    const gm = s.gms.find((g) => g.isHuman)!;
    gm.teamCode = "GB";
    s.teams.GB!.controlledBy = { kind: "human", gmId: gm.id };
    for (const t of Object.keys(s.teams)) {
      for (const r of COACH_ROLES) {
        if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
        const c = Object.values(s.coaches).filter((x) => x.team === null && x.role === r).sort((a, b) => a.id.localeCompare(b.id))[0]!;
        c.team = t;
        c.contract = { yearsRemaining: 2, annualValue: 3 };
      }
    }
    s.retireeEvidence = Array.from({ length: 60 }, (_, i) =>
      evidence(i, { playerId: i % 2 ? `p_real_${i}` : `p_depth_${i}`, position: ["QB", "WR", "ILB", "CB", "K"][i % 5]!, retiredSeason: s.season - 3 - (i % 3), legacy: 80 }),
    );
    openCoachingMarket(s);
    return s;
  }
  const retireeCoaches = (s: LeagueState) => Object.values(s.coaches).filter((c) => c.origin === "retiredPlayer");

  it("is registered, enters the shared pool unassigned, and the market records it in the ledger and entrants", () => {
    expect(COACH_CANDIDATE_SOURCES).toContain(retiredPlayerSource);
    const s = market();
    seedCoachingMarket(s);
    const added = retireeCoaches(s);
    expect(added.length).toBeGreaterThan(0);
    expect(added.length).toBeLessThanOrEqual(MAX_ENTRANTS_PER_SEASON);
    for (const c of added) {
      expect(c.team).toBeNull();
      expect(c.contract).toBeNull();
      expect(s.coachingMarket!.entrants).toContain(c.id);
      expect(s.coachSourcePlayerIds).toContain(c.sourcePlayerId);
    }
    // the evidence stays; the ledger, not the evidence, is the memory
    expect(s.retireeEvidence).toHaveLength(60);
  });

  it("real-style and fictional-style player ids are treated identically", () => {
    const s = market();
    const real = s.retireeEvidence!.filter((_, i) => i % 2).map((e) => ({ ...e, playerId: e.playerId.replace("p_real_", "x") }));
    const fict = s.retireeEvidence!.filter((_, i) => i % 2).map((e) => ({ ...e, playerId: e.playerId.replace("p_real_", "p_depth_") }));
    const run = (ev: RetireeEvidence[]) => {
      let n = 0;
      for (let seed = 1; seed <= 60; seed++) {
        const t = bare(seed);
        t.retireeEvidence = ev;
        n += sourced(t, ctxFor(SEASON, seed)).length;
      }
      return n;
    };
    expect(Math.abs(run(real) - run(fict))).toBeLessThan(run(real) * 0.25 + 5);
  });

  it("seeding twice, reloading from JSON and forcing a re-run never duplicates a coach", () => {
    const s = market();
    seedCoachingMarket(s);
    const ids = retireeCoaches(s).map((c) => c.id).sort();
    seedCoachingMarket(s);
    const t = JSON.parse(JSON.stringify(s)) as LeagueState;
    seedCoachingMarket(t);
    expect(retireeCoaches(t).map((c) => c.id).sort()).toEqual(ids);
    expect(retiredPlayerSource(t, ctxFor(t.season, 5)).some((c) => ids.includes(c.id))).toBe(false);
    t.coachingMarket!.seeded = false; // a second server that lost the guard
    seedCoachingMarket(t);
    expect(retireeCoaches(t).filter((c) => ids.includes(c.id))).toHaveLength(ids.length);
    expect(new Set(retireeCoaches(t).map((c) => c.sourcePlayerId)).size).toBe(retireeCoaches(t).length);
  });

  it("a pruned coach is never regenerated, because the ledger outlives the coach", () => {
    const s = market();
    seedCoachingMarket(s);
    const gone = retireeCoaches(s)[0]!;
    delete s.coaches[gone.id]; // what pruning does three seasons after retiring
    for (let seed = 1; seed <= 30; seed++) {
      const u = JSON.parse(JSON.stringify(s)) as LeagueState;
      u.seed = seed;
      u.coachingMarket!.seeded = false;
      seedCoachingMarket(u);
      expect(u.coaches[gone.id]).toBeUndefined();
    }
  });

  it("the market keeps its own supply: every staff is full after close, generated coaches still fill gaps", () => {
    const s = market();
    seedCoachingMarket(s);
    closeCoachingMarket(s);
    for (const t of Object.keys(s.teams)) for (const r of COACH_ROLES) expect(Object.values(s.coaches).filter((c) => c.team === t && c.role === r)).toHaveLength(1);
    expect(Object.values(s.coaches).filter((c) => c.origin === "generated").length).toBeGreaterThan(0);
  });
});

describe("evidence is never rewritten by a later capture", () => {
  it("a second capture cannot overwrite richer evidence, move the retirement date or lose eligibility", () => {
    const s = bare(7, SEASON - 2);
    s.allPro = allPro("a", 4) as never;
    s.players = { a: retiree("a", "QB", SEASON - 3, { age: 35 }) };
    recordRetireeEvidence(s);
    const first = JSON.stringify(s.retireeEvidence);
    expect(JSON.parse(first)[0].legacy).toBeGreaterThan(55);
    // the record is later diminished: fewer honours on file, a thinner career, another retirement season, an older age
    s.allPro = [] as never;
    s.players.a!.career = { seasons: 3, peak: 60 } as never;
    s.players.a!.retired_season = SEASON - 1;
    s.players.a!.age = 40;
    s.season = SEASON - 1;
    recordRetireeEvidence(s);
    compactRetired(s);
    forgetOldRetirees(s);
    expect(JSON.stringify(s.retireeEvidence)).toBe(first);
    // and the player is still a candidate three seasons after his real retirement
    s.season = SEASON;
    const any = Array.from({ length: 60 }, (_, seed) => retiredPlayerSource(s, ctxFor(SEASON, seed + 1)).length).some((n) => n > 0);
    expect(any).toBe(true);
  });

  it("a player who was not elite when first seen is not recorded later, and one on file is recorded once", () => {
    const s = bare(7, SEASON - 2);
    s.players = { b: retiree("b", "WR", SEASON - 3, { career: { seasons: 2, peak: 70 } as never }) };
    recordRetireeEvidence(s);
    expect(s.retireeEvidence ?? []).toEqual([]);
  });
});

describe("coaching age counts the years since retirement", () => {
  it("age = age when he retired + seasons since, for 3, 4 and 5", () => {
    for (const gap of [3, 4, 5]) {
      const s = bare(1, SEASON);
      s.retireeEvidence = Array.from({ length: 80 }, (_, i) => evidence(i, { retiredSeason: SEASON - gap, age: 35 }));
      const got = sourced(s, ctxFor(SEASON, 4));
      expect(got.length, `gap ${gap}`).toBeGreaterThan(0);
      for (const c of got) expect(c.age).toBe(35 + gap);
    }
  });
  it("uses the market's season, the one that just ended, which is also the season the retirement was stamped in", () => {
    const s = createLeague(21, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 1 });
    const retiredIn = s.season; // commitRetirements stamps `s.season`, the season in progress
    s.season = retiredIn + 3; // three offseasons later the market opens with `s.season` the season that just ended
    s.retireeEvidence = Array.from({ length: 60 }, (_, i) => evidence(i, { retiredSeason: retiredIn }));
    openCoachingMarket(s);
    seedCoachingMarket(s);
    const added = Object.values(s.coaches).filter((c) => c.origin === "retiredPlayer");
    expect(added.length).toBeGreaterThan(0);
    for (const c of added) expect(c.enteredSeason! - c.sourceRetiredSeason!).toBe(3);
  });
});

describe("permanent identity and shared supply", () => {
  it("a retired-player coach pruned by the real offseason pruning is never made again", () => {
    const s = createLeague(21, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 1 });
    const ev = Array.from({ length: 60 }, (_, i) => evidence(i, { retiredSeason: s.season - 3 }));
    s.retireeEvidence = ev;
    openCoachingMarket(s);
    seedCoachingMarket(s);
    const made = Object.values(s.coaches).find((c) => c.origin === "retiredPlayer")!;
    // he retires from coaching, and three seasons later the offseason deletes him
    made.status = "retired";
    made.team = null;
    made.retiredSeason = s.season;
    for (let y = 0; y < 3; y++) {
      s.season += 1;
      s.retireeEvidence = ev; // the evidence outlives him, so the only guard left is the ledger
      openCoachingMarket(s);
    }
    expect(s.coaches[made.id]).toBeUndefined();
    expect(s.coachSourcePlayerIds).toContain(made.sourcePlayerId);
    s.retireeEvidence = ev.map((e) => ({ ...e, retiredSeason: s.season - 4 }));
    for (let seed = 1; seed <= 25; seed++) {
      const t = JSON.parse(JSON.stringify(s)) as LeagueState;
      t.seed = seed;
      t.coachingMarket!.seeded = false;
      seedCoachingMarket(t);
      expect(t.coaches[made.id]).toBeUndefined();
    }
  });

  it("sources after another source see only the need that is left, per role", () => {
    const s = createLeague(21, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 1 });
    s.retireeEvidence = Array.from({ length: 120 }, (_, i) => evidence(i, { position: "ILB", retiredSeason: s.season - 3, legacy: 95, hallOfFame: true }));
    const seenNeed: number[] = [];
    const filler = (_s: Readonly<LeagueState>, ctx: { season: number; need: Record<CoachRole, number> }): Coach[] => {
      seenNeed.push(ctx.need.LB);
      return Array.from({ length: ctx.need.LB }, (_, n) => ({ id: `cx_${n}`, name: `X${n}`, role: "LB" as const, team: null, contract: null, overall: 60 }));
    };
    COACH_CANDIDATE_SOURCES.unshift(filler);
    try {
      openCoachingMarket(s);
      seedCoachingMarket(s);
    } finally {
      COACH_CANDIDATE_SOURCES.shift();
    }
    expect(seenNeed[0]).toBeGreaterThanOrEqual(2);
    // every LB slot went to the first source, so no retiree could be a linebacker coach; coordinators may still be taken
    expect(Object.values(s.coaches).filter((c) => c.origin === "retiredPlayer" && c.role === "LB")).toEqual([]);
  });
});

describe("role opportunity: the source's own probabilities, apart from the market's vacancies", () => {
  /** Large deterministic sample: the share of drawn candidates by role, for one position and legacy class. */
  const shares = (position: string, legacy: number, hallOfFame: boolean, need = needAll()) => {
    const counts: Record<string, number> = {};
    let n = 0;
    for (let seed = 1; seed <= 6000; seed++) {
      const s = bare(seed);
      s.retireeEvidence = [evidence(1, { position, legacy, hallOfFame })];
      for (const c of retiredPlayerSource(s, ctxFor(SEASON, seed, need))) {
        counts[c.role] = (counts[c.role] ?? 0) + 1;
        n++;
      }
    }
    return { counts, n };
  };
  it("a position coach by default, a coordinator at the stated rate, whatever the position", () => {
    const qb = shares("QB", 60, false);
    expect(qb.n).toBeGreaterThan(500);
    expect(qb.counts.OC! / qb.n).toBeGreaterThan(0.02);
    expect(qb.counts.OC! / qb.n).toBeLessThan(0.09);
    expect(qb.counts.QB! / qb.n).toBeGreaterThan(0.9);
    const hof = shares("EDGE", 90, true);
    expect(hof.counts.DC! / hof.n).toBeGreaterThan(0.2);
    expect(hof.counts.DC! / hof.n).toBeLessThan(0.4);
    expect(hof.counts.DL! / hof.n).toBeGreaterThan(0.6);
    for (const [pos, role] of [["RB", "RB"], ["WR", "WR"], ["TE", "WR"], ["OT", "OL"], ["CB", "DB"], ["S", "DB"], ["ILB", "LB"], ["K", "ST"], ["P", "ST"]] as const) {
      const r = shares(pos, 60, false);
      expect(r.n, pos).toBeGreaterThan(300);
      expect(Object.keys(r.counts).every((k) => k === role || k === "OC" || k === "DC"), pos).toBe(true);
      expect(r.counts[role]! / r.n, pos).toBeGreaterThan(0.9);
    }
    // special teams can never be a coordinator
    expect(Object.keys(shares("K", 90, true).counts)).toEqual(["ST"]);
  });
  it("nothing in the source blocks a role while the market asks for the usual two or more", () => {
    // every role reachable from some position
    const reached = new Set<string>();
    for (const pos of ["QB", "RB", "WR", "OT", "EDGE", "ILB", "CB", "K"]) for (const k of Object.keys(shares(pos, 95, true).counts)) reached.add(k);
    expect([...reached].sort()).toEqual(["DB", "DC", "DL", "LB", "OC", "OL", "QB", "RB", "ST", "WR"]);
    expect(reached.has("HC")).toBe(false);
    expect(reached.has("MED")).toBe(false);
  });
});

describe("a crowded pool: cap, recovery and expiring eligibility", () => {
  const crowded = (unhired: number) => {
    const s = bare();
    s.retireeEvidence = Array.from({ length: 150 }, (_, i) => evidence(i, { position: "ILB", legacy: 95, hallOfFame: true, retiredSeason: SEASON - 5 }));
    for (let i = 0; i < unhired; i++) {
      s.coaches[`cp_u${i}`] = { id: `cp_u${i}`, name: "u", role: "LB", team: null, contract: null, status: "active", origin: "retiredPlayer", sourcePlayerId: `u${i}`, enteredSeason: SEASON - 1 } as Coach;
    }
    return s;
  };
  it("at the cap nobody enters, one below it one may, and hires free the room again", () => {
    expect(sourced(crowded(MAX_UNHIRED_RETIREES)).length).toBe(0);
    expect(sourced(crowded(MAX_UNHIRED_RETIREES + 3)).length).toBe(0);
    expect(sourced(crowded(MAX_UNHIRED_RETIREES - 1)).length).toBe(1);
    const s = crowded(MAX_UNHIRED_RETIREES);
    expect(sourced(s).length).toBe(0);
    Object.values(s.coaches).slice(0, 5).forEach((c) => (c.team = "KC")); // five get jobs
    expect(sourced(s).length).toBe(Math.min(MAX_ENTRANTS_PER_SEASON, 5));
    for (const c of Object.values(s.coaches)) c.team = "KC";
    expect(sourced(s).length).toBe(MAX_ENTRANTS_PER_SEASON);
  });
  it("a retired (aged-out) coach does not hold a slot", () => {
    const s = crowded(MAX_UNHIRED_RETIREES);
    Object.values(s.coaches).slice(0, 4).forEach((c) => (c.status = "retired"));
    expect(sourced(s).length).toBeGreaterThan(0);
  });
  it("eligibility expires on schedule: a player held out by the cap in year five is gone in year six", () => {
    const s = crowded(MAX_UNHIRED_RETIREES);
    expect(sourced(s)).toEqual([]);
    const next = { ...s, season: SEASON + 1 } as LeagueState;
    for (const c of Object.values(next.coaches)) c.team = "KC"; // room is free by then
    expect(retiredPlayerSource(next, ctxFor(SEASON + 1, 11))).toEqual([]);
  });
});
