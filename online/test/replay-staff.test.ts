import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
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
});
