import { describe, expect, it } from "vitest";

import { COACH_ROLES } from "@/domain";
import type { LeagueState, Player } from "@/domain";
import { beginCoachingHiring, openCoachingMarket } from "@/state/coachingMarket.ts";
import type { RetireeEvidence } from "@/state/retireeCoaches.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";
import { advanceStage } from "../src/phases.js";

function league(): LeagueState {
  const s = createLeague(33, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 1, draftHumanRounds: 1 });
  s.gms[0]!.teamCode = "KC";
  for (const g of s.gms.slice(1)) g.isHuman = false;
  s.gms[0]!.isHuman = true;
  for (const t of Object.values(s.teams)) {
    t.wins = 9;
    t.losses = 8;
  }
  for (const t of Object.keys(s.teams)) {
    for (const r of COACH_ROLES) {
      if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
      const c = Object.values(s.coaches).filter((x) => x.team === null && x.role === r).sort((a, b) => a.id.localeCompare(b.id))[0]!;
      c.team = t;
      c.contract = { yearsRemaining: 2, annualValue: 3 };
    }
  }
  return s;
}
const ev = (i: number, retiredSeason: number): RetireeEvidence => ({
  playerId: `p_real_${i}`, name: `Great ${i}`, position: ["QB", "ILB", "CB", "WR", "K"][i % 5]!, retiredSeason, age: 36, legacy: 90, hallOfFame: i % 3 === 0,
});
const entrants = (s: LeagueState) => Object.values(s.coaches).filter((c) => c.origin === "retiredPlayer").map((c) => c.id).sort();

describe("retired-player coaches online", () => {
  it("the season rollover records an elite retiree's evidence before his player record is forgotten", () => {
    const s = league();
    const p = Object.values(s.players).find((x) => !x.retired && x.position === "QB")!;
    const mutable = p as Player;
    mutable.retired = true;
    mutable.retired_season = s.season - 1;
    mutable.career = { ...(mutable.career ?? {}), seasons: 14, peak: 97 } as never;
    s.hallOfFame = [{ season: s.season, playerId: p.id, name: p.name, position: p.position } as never];
    s.stage = "offseasonDepthChart";
    advanceStage(s); // the rollover
    expect(s.retireeEvidence!.map((r) => r.playerId)).toContain(p.id);
    expect(s.retireeEvidence!.find((r) => r.playerId === p.id)).toMatchObject({ retiredSeason: s.season - 2, position: "QB" });
  });

  it("the online market stage and the solo market stage bring in the same retired players, and none before year three or after year five", () => {
    const base = league();
    base.retireeEvidence = Array.from({ length: 90 }, (_, i) => ev(i, base.season - (i % 8)));
    openCoachingMarket(base);
    const online = structuredClone(base);
    online.stage = "freeAgencySummary";
    advanceStage(online); // -> coachingHiring
    const solo = structuredClone(base);
    beginCoachingHiring(solo); // what the single-player stage entry runs
    expect(entrants(online).length).toBeGreaterThan(0);
    expect(entrants(online)).toEqual(entrants(solo));
    for (const c of Object.values(online.coaches).filter((x) => x.origin === "retiredPlayer")) {
      const gap = online.season - c.sourceRetiredSeason!;
      expect(gap).toBeGreaterThanOrEqual(3);
      expect(gap).toBeLessThanOrEqual(5);
    }
  });

  it("a saved and reloaded league does not mint a second coach for the same player", () => {
    const s = league();
    s.retireeEvidence = Array.from({ length: 90 }, (_, i) => ev(i, s.season - 3));
    openCoachingMarket(s);
    s.stage = "freeAgencySummary";
    advanceStage(s);
    const ids = entrants(s);
    const reloaded = JSON.parse(JSON.stringify(s)) as LeagueState;
    beginCoachingHiring(reloaded);
    expect(entrants(reloaded)).toEqual(ids);
  });
});
