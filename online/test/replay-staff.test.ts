import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { openCoachingMarket } from "@/state/coachingMarket.ts";
import { regenerateBroadcast, simulateBlock } from "../src/blocks.js";

/**
 * A replay is re-derived from the game's seed, so anything it reads from the
 * league *now* can make it a different game. Staffs turn over every offseason
 * and between blocks. This pins that a played game keeps the staffs it was
 * played with (as it does its game plans), and that a result saved before
 * that was recorded still replays the way it always did.
 */
function played(): LeagueState {
  const s = createLeague(3141, { ...DEFAULT_CONFIG, humanGmCount: 2 });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[1]!.teamCode = "BUF";
  for (const g of s.gms.slice(0, 2)) g.isHuman = true;
  simulateBlock(s, "PRE", 1, 1);
  return s;
}
/** Every team's head coach, coordinators and nothing else, swung hard the other way. */
function overhaulStaffs(s: LeagueState): void {
  for (const c of Object.values(s.coaches)) {
    if (c.role === "HC") {
      c.gameManagement = c.gameManagement! > 75 ? 55 : 95;
      c.discipline = c.discipline! > 75 ? 55 : 95;
      c.aggressiveness = c.aggressiveness! > 65 ? 40 : 95;
    } else if (c.role === "OC" || c.role === "DC") {
      c.playCallIq = c.playCallIq! > 75 ? 55 : 95;
    }
  }
}
const casts = (s: LeagueState) => s.games.filter((g) => g.phase === "PRE").map((g) => JSON.stringify(regenerateBroadcast(s, g.id)));

describe("replays keep the staffs the game was played with", () => {
  it("stores the staffs on every result", () => {
    const s = played();
    const games = s.games.filter((g) => g.phase === "PRE");
    expect(games.length).toBeGreaterThan(0);
    for (const g of games) expect(g.staffs?.home.headCoach.name).toBeTruthy();
  }, 300_000);

  it("a later staff change does not change a replay", () => {
    const s = played();
    const before = casts(s);
    overhaulStaffs(s);
    expect(casts(s)).toEqual(before);
  }, 300_000);

  it("an older result with no stored staffs replays with today's staffs (and that is what used to go wrong)", () => {
    const s = played();
    const before = casts(s);
    for (const g of s.games) delete g.staffs;
    expect(casts(s)).toEqual(before); // nothing changed yet: the live staff is the original
    overhaulStaffs(s);
    expect(casts(s)).not.toEqual(before); // confirmed: replays drifted with staff changes
  }, 300_000);

  it("the stored staffs are snapshots, not references to the coaches", () => {
    const s = played();
    const g = s.games.find((x) => x.phase === "PRE")!;
    const frozen = structuredClone(g.staffs);
    const hc = Object.values(s.coaches).find((c) => c.team === g.homeTeam && c.role === "HC")!;
    // nothing inside the snapshot is the coach's own object, and no coach id is stored in it
    expect(JSON.stringify(g.staffs)).not.toContain(hc.id);
    hc.gameManagement = 1;
    hc.name = "Someone Else";
    expect(g.staffs).toEqual(frozen);
    // two games of one team do not share one mutable object either
    const mine = s.games.filter((x) => x.phase === "PRE" && x.homeTeam === g.homeTeam);
    if (mine.length > 1) expect(mine[0]!.staffs!.home).not.toBe(mine[1]!.staffs!.home);
  }, 300_000);

  it("replays survive a replacement of every coach", () => {
    const s = played();
    const before = casts(s);
    const staffed = Object.values(s.coaches).filter((c) => c.team);
    const teams = staffed.map((c) => c.team);
    staffed.forEach((c, i) => { c.team = teams[(i + 7) % teams.length]!; });
    expect(casts(s)).toEqual(before);
  }, 300_000);

  it("replays survive coach aging and retirement across offseasons", () => {
    const s = played();
    const before = casts(s);
    const coachesOnly = structuredClone(s.coaches);
    // the lifecycle alone (ages, retirements, pruning) — the league's calendar is left alone
    const season = s.season;
    for (let i = 0; i < 6; i++) {
      s.season += 1;
      openCoachingMarket(s);
    }
    s.season = season;
    expect(Object.values(s.coaches).some((c) => c.status === "retired")).toBe(true);
    expect(JSON.stringify(s.coaches)).not.toBe(JSON.stringify(coachesOnly));
    expect(casts(s)).toEqual(before);
  }, 300_000);

  it("replays survive the coaches leaving the collection altogether", () => {
    const s = played();
    const before = casts(s);
    for (const id of Object.keys(s.coaches)) delete s.coaches[id];
    expect(casts(s)).toEqual(before);
  }, 300_000);

  it("a result with no stored staffs is best-effort only: it replays with whoever coaches now, not the staff that played it", () => {
    // documented limitation (docs/coaching_turnover_contract.md §6): only results written after
    // this change carry their staffs; older ones fall back to the live staff and can drift
    const s = played();
    for (const g of s.games) delete g.staffs;
    for (const id of Object.keys(s.coaches)) delete s.coaches[id];
    // with no coaches at all the fallback is the engine's league-average staff — it still replays, it is just not the original
    expect(() => casts(s)).not.toThrow();
  }, 300_000);
});
