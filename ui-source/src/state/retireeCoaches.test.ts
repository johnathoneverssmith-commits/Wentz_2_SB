import { describe, expect, it } from "vitest";

import type { Player } from "@/domain";
import { COACH_ROLES } from "@/domain";

import {
  ELIGIBLE_GAP,
  MAX_ENTRANTS_PER_SEASON,
  MAX_UNHIRED_RETIREES,
  type CoachOrigin,
  type LeagueWithLedger,
  type RetireeCoach,
  type RetireeRecord,
  generateRetireeCoaches,
  legacyScore,
  recordRetirements,
  roleForRetiree,
  runRetireeCoachEntry,
} from "./retireeCoaches";

const SEASON = 2030;

function league(seed = 7): LeagueWithLedger {
  return { seed, season: SEASON, players: {}, coaches: {}, awards: [], allPro: [], hallOfFame: [] } as unknown as LeagueWithLedger;
}

function retiree(id: string, position: string, retiredSeason: number, extra: Partial<Player> = {}): Player {
  return {
    id,
    name: `Name ${id}`,
    position,
    retired: true,
    retired_season: retiredSeason,
    overall: 70,
    career: { seasons: 12, peak: 95 },
    ...extra,
  } as unknown as Player;
}

function ledgerEntry(i: number, over: Partial<RetireeRecord> = {}): RetireeRecord {
  return { playerId: `p${i}`, name: `P ${i}`, position: "QB", retiredSeason: SEASON - 3, legacy: 75, elite: true, hallOfFame: false, ...over };
}

describe("elite evidence", () => {
  it("uses career history, not the diminished final rating", () => {
    const s = league();
    s.allPro = [1, 2, 3].map((n) => ({ season: n, playerId: "a", name: "a", position: "QB", team: "X" }));
    const old = retiree("a", "QB", SEASON - 3, { overall: 61 }); // faded, but a career of honours
    const journeyman = retiree("b", "QB", SEASON - 3, { overall: 61, career: { seasons: 4, peak: 72 } as never });
    expect(legacyScore(s, old).elite).toBe(true);
    expect(legacyScore(s, journeyman).elite).toBe(false);
  });
});

describe("recording history", () => {
  it("records only real, elite retirees and never fabricates any", () => {
    const s = league();
    s.allPro = [1, 2].map((n) => ({ season: n, playerId: "a", name: "a", position: "QB", team: "X" }));
    s.players = { a: retiree("a", "QB", SEASON - 1), b: retiree("b", "WR", SEASON - 1, { career: { seasons: 2, peak: 70 } as never }) };
    recordRetirements(s);
    expect(s.retireeLedger!.map((r) => r.playerId)).toEqual(["a"]);
  });

  it("an older save with no ledger and no retirees stays empty and generates nothing", () => {
    const s = league();
    expect(runRetireeCoachEntry(s)).toEqual([]);
    expect(s.retireeLedger).toEqual([]);
  });

  it("drops entries once their window is over", () => {
    const s = league();
    s.retireeLedger = [ledgerEntry(1, { retiredSeason: SEASON - 7 })];
    recordRetirements(s);
    expect(s.retireeLedger).toEqual([]);
  });
});

describe("the eligibility window", () => {
  const entered = (gap: number): number => {
    let total = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const s = league(seed);
      s.retireeLedger = [ledgerEntry(1, { retiredSeason: SEASON - gap, legacy: 95 })];
      total += generateRetireeCoaches(s).length;
    }
    return total;
  };
  it("excludes gaps 0-2 and 6+, includes 3-5", () => {
    for (const gap of [0, 1, 2, 6, 9]) expect(entered(gap), `gap ${gap}`).toBe(0);
    for (let gap = ELIGIBLE_GAP.min; gap <= ELIGIBLE_GAP.max; gap++) expect(entered(gap), `gap ${gap}`).toBeGreaterThan(0);
  });

  it("is a chance, not a guarantee", () => {
    const s = league();
    s.retireeLedger = Array.from({ length: 40 }, (_, i) => ledgerEntry(i));
    const added = generateRetireeCoaches(s);
    expect(added.length).toBeGreaterThan(0);
    expect(added.length).toBeLessThan(40);
  });
});

describe("role mapping", () => {
  const role = (position: string, over: Partial<Parameters<typeof roleForRetiree>[0]> = {}, roll = 0.99) =>
    roleForRetiree({ position, legacy: 60, hallOfFame: false, ...over }, roll);
  it("starts players as the position coach for their group", () => {
    const map: Record<string, string> = { QB: "QB", RB: "RB", WR: "WR", TE: "WR", OT: "OL", OG: "OL", C: "OL", DT: "DL", EDGE: "DL", ILB: "LB", OLB: "LB", CB: "DB", S: "DB", K: "ST", P: "ST" };
    for (const [pos, r] of Object.entries(map)) expect(role(pos), pos).toBe(r);
  });
  it("lets greats start as a coordinator on their own side of the ball, never HC/MED, never for specialists", () => {
    expect(role("QB", { hallOfFame: true }, 0.01)).toBe("OC");
    expect(role("CB", { hallOfFame: true }, 0.01)).toBe("DC");
    expect(role("K", { hallOfFame: true }, 0.01)).toBe("ST");
    expect(role("LS")).toBeNull();
    for (const pos of ["QB", "RB", "OT", "EDGE", "S", "K"])
      for (const roll of [0, 0.2, 0.5, 0.99]) expect(["HC", "MED"]).not.toContain(role(pos, { hallOfFame: true }, roll));
  });
});

describe("generation", () => {
  const run = (seed: number) => {
    const s = league(seed);
    s.retireeLedger = Array.from({ length: 30 }, (_, i) => ledgerEntry(i, { retiredSeason: SEASON - 3 - (i % 3), legacy: 55 + (i % 40), position: ["QB", "WR", "CB", "OT", "K"][i % 5]! }));
    return s;
  };

  it("is reproducible for a seed and different for another", () => {
    const a = run(3), b = run(3), c = run(4);
    generateRetireeCoaches(a);
    generateRetireeCoaches(b);
    generateRetireeCoaches(c);
    expect(a.coaches).toEqual(b.coaches);
    expect(JSON.stringify(a.coaches)).not.toBe(JSON.stringify(c.coaches));
  });

  it("keeps identity and provenance, joins the open market unassigned, and uses supported roles", () => {
    const s = run(3);
    s.season = SEASON;
    const added = generateRetireeCoaches(s) as RetireeCoach[];
    expect(added.length).toBeGreaterThan(0);
    for (const c of added) {
      const o = c.origin as CoachOrigin;
      expect(o.kind).toBe("retired_player");
      expect(c.team).toBeNull();
      expect(c.contract).toBeNull();
      expect(COACH_ROLES).toContain(c.role);
      expect(s.coaches[c.id]).toBe(c);
      expect(o.enteredSeason).toBe(SEASON);
      expect(o.playingPosition).toBeTruthy();
      expect(c.name).toMatch(/^P \d+$/);
      const rating = c.role === "OC" || c.role === "DC" ? c.playCallIq : c.overall;
      expect(rating).toBeGreaterThanOrEqual(35);
      expect(rating).toBeLessThanOrEqual(99);
    }
  });

  it("does not generate twice: repeated calls, save/load, and later eligible years", () => {
    const s = run(3);
    const first = generateRetireeCoaches(s);
    const snapshot = JSON.stringify(s.coaches);
    expect(generateRetireeCoaches(s)).toEqual([]);
    expect(generateRetireeCoaches(s)).toEqual([]);
    const loaded = JSON.parse(JSON.stringify(s)) as LeagueWithLedger;
    expect(generateRetireeCoaches(loaded)).toEqual([]);
    expect(JSON.stringify(loaded.coaches)).toBe(snapshot);
    // the following seasons (still in the window): nobody who entered re-enters
    const ids = new Set(first.map((c) => c.id));
    for (const year of [1, 2]) {
      loaded.season = SEASON + year;
      for (const c of generateRetireeCoaches(loaded)) expect(ids.has(c.id)).toBe(false);
    }
    const perPlayer = Object.keys(loaded.coaches).filter((id) => id.startsWith("rc_"));
    expect(new Set(perPlayer).size).toBe(perPlayer.length);
  });

  it("keeps the market sustainable and never touches other coaches", () => {
    const s = run(3);
    s.retireeLedger = Array.from({ length: 400 }, (_, i) => ledgerEntry(i, { legacy: 100 }));
    s.coaches = { other: { id: "other", name: "Other", role: "HC", team: "KC", contract: null } as never };
    const before = JSON.stringify(s.coaches.other);
    const added = generateRetireeCoaches(s);
    expect(added.length).toBeLessThanOrEqual(MAX_ENTRANTS_PER_SEASON);
    for (let y = 1; y <= 5; y++) {
      s.season = SEASON + y;
      s.retireeLedger!.forEach((r) => (r.retiredSeason = s.season - 3));
      generateRetireeCoaches(s);
    }
    const unhired = (Object.values(s.coaches) as RetireeCoach[]).filter((c) => c.origin && c.team === null);
    expect(unhired.length).toBeLessThanOrEqual(MAX_UNHIRED_RETIREES);
    expect(JSON.stringify(s.coaches.other)).toBe(before);
  });

  it("works the same for fictional leagues (ids and names are just data)", () => {
    const s = league(11);
    s.retireeLedger = [ledgerEntry(1, { playerId: "p_gen_00041", name: "Quinn Fictional", legacy: 100, retiredSeason: SEASON - 3 })];
    for (let seed = 1; seed < 80 && !Object.keys(s.coaches).length; seed++) {
      s.seed = seed;
      s.retireeLedger[0]!.consideredSeason = undefined;
      generateRetireeCoaches(s);
    }
    expect(s.coaches["rc_p_gen_00041"]?.name).toBe("Quinn Fictional");
  });
});

describe("quality vs. legacy", () => {
  it("is positively correlated but far from perfect, with both tails reachable", () => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (let seed = 1; seed <= 800; seed++) {
      const s = league(seed);
      s.retireeLedger = [ledgerEntry(1, { legacy: 55 + (seed % 45), retiredSeason: SEASON - 3 })];
      // force entry so the sample is about quality, not entry luck
      const rec = s.retireeLedger[0]!;
      for (let k = 0; k < 40 && rec.enteredSeason == null; k++) {
        s.seed = seed * 100 + k;
        rec.consideredSeason = undefined;
        generateRetireeCoaches(s);
      }
      const c = s.coaches["rc_p1"] as RetireeCoach | undefined;
      if (!c) continue;
      xs.push(rec.legacy);
      ys.push((c.overall ?? c.playCallIq)!);
    }
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      sxy += (xs[i]! - mx) * (ys[i]! - my);
      sxx += (xs[i]! - mx) ** 2;
      syy += (ys[i]! - my) ** 2;
    }
    const r = sxy / Math.sqrt(sxx * syy);
    expect(n).toBeGreaterThan(500);
    expect(r).toBeGreaterThan(0.15);
    expect(r).toBeLessThan(0.55);
    // an elite legacy can coach mediocre; a lesser one can coach well
    const top = ys.filter((_, i) => xs[i]! >= 90);
    const low = ys.filter((_, i) => xs[i]! <= 62);
    expect(top.some((y) => y < 65)).toBe(true);
    expect(low.some((y) => y > 85)).toBe(true);
  });
});
