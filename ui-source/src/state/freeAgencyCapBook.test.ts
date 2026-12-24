import { describe, expect, it } from "vitest";

import { applyOffer, applyPass, beginFreeAgencyEvent, onTheClock, unsignedPool } from "./freeAgencyEvent.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";

/**
 * A round of free agency signs players onto rosters. `cap.used` is what the free-agency board shows a GM as cap room,
 * and it was only recomputed once the market had closed: for the rest of the rounds a GM bid against room he had
 * already spent (a soak found the board $74M out).
 */
describe("the cap book while the market is open", () => {
  it("counts a signing as soon as its round closes", () => {
    const s = createLeague(61, { ...DEFAULT_CONFIG, humanGmCount: 1, fantasyDraft: false, playerPool: "legacy" });
    fillRosterGaps(s);
    recomputeTeamRatings(s);
    s.stage = "freeAgency";
    beginFreeAgencyEvent(s);
    const bidder = onTheClock(s)!;
    const target = [...unsignedPool(s)].sort((a, b) => b.overall - a.overall || a.id.localeCompare(b.id))[0]!;
    const before = s.teams[bidder]!.cap.used;

    applyOffer(s, bidder, target.id, 40, 1);
    while (s.freeAgencyEvent!.round === 1) applyPass(s, onTheClock(s)!);

    expect(target.nfl_team).toBe(bidder);
    expect(s.freeAgencyEvent!.complete, "the market is still open").toBeFalsy();
    expect(s.teams[bidder]!.cap.used).toBeCloseTo(before + target.contract!.cap_hit_by_year[0]!, 1);
  });
});
