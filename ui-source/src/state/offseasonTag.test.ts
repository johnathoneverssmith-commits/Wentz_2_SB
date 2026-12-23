import { describe, expect, it } from "vitest";

import { franchiseTag, previewFranchiseTag } from "./contracts.ts";
import { applySeasonAging, createLeague, DEFAULT_CONFIG, expireContracts, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";

/**
 * The league year turns when a season is scored, the season number only at the next preseason. A tag placed between the
 * two (any offseason stage) was stamped with the number of the season already over, so when the player's last year did
 * run out nobody recognised it: the screen had said "tagged" and he walked. It has to hold him all the same.
 */
describe("a franchise tag placed in the offseason", () => {
  it("still holds the player when his last year runs out", () => {
    const s = createLeague(29, { ...DEFAULT_CONFIG, humanGmCount: 1, fantasyDraft: false, playerPool: "legacy" });
    fillRosterGaps(s);
    s.stage = "offseasonDepthChart";
    const [p, other] = Object.values(s.players).filter((x) => x.nfl_team === "GB" && !x.retired && x.contract);
    p!.contract!.years_remaining = 2;
    p!.contract!.cap_hit_by_year = [5, 5];
    other!.contract!.years_remaining = 2;
    other!.contract!.cap_hit_by_year = [2, 2];
    recomputeTeamRatings(s);
    s.teams.GB!.cap.total = 900;

    expireContracts(s); // the season is scored: the last year of his deal is now the one ahead
    expect(p!.contract!.years_remaining).toBe(1);
    expect(franchiseTag(s, p!).ok).toBe(true);
    const price = p!.contract!.franchise_tag_price!;

    s.season += 1; // the preseason opens
    applySeasonAging(s, s.season);
    expect(previewFranchiseTag(s, p!).reason, "the tag is this season's now").toMatch(/already tagged/);
    expect(previewFranchiseTag(s, other!).reason, "and the team's only one").toMatch(/One tag a season/);

    expireContracts(s); // that season is scored
    expect(p!.nfl_team).toBe("GB");
    expect(p!.free_agent).toBeFalsy();
    expect(p!.contract!.cap_hit_by_year).toEqual([price]);
  });
});
