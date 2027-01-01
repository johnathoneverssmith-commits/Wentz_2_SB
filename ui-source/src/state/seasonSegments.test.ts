import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { NFL_SEASON_SHAPE, seasonShapeFor } from "./leagueFormat";
import { currentBlock } from "./revealBlocks";
import { inSegmentAdvance, segmentBlock, segmentEndsFor } from "./seasonSegments";

const state = (index: number, stage = "regularSeason"): LeagueState =>
  ({ stage, config: {}, teams: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`T${i}`, {}])), seasonSegments: { ends: [4, 9, 13, 18], index }, games: [] }) as unknown as LeagueState;

describe("the online regular season in four blocks", () => {
  it("splits the NFL shape 4 / 5 / 4 / 5 and leaves other shapes alone", () => {
    expect(segmentEndsFor(NFL_SEASON_SHAPE)).toEqual([4, 9, 13, 18]);
    expect(segmentEndsFor(seasonShapeFor("humansOnly", 8))).toBeNull();
  });

  it("names each block's weeks and what its advance button does; the deadline stays at week 9", () => {
    const blocks = [0, 1, 2, 3].map((i) => currentBlock(state(i))!);
    expect(blocks.map((b) => [b.firstWeek, b.lastWeek])).toEqual([[1, 4], [5, 9], [10, 13], [14, 18]]);
    expect(blocks.map((b) => b.advanceLabel)).toEqual(["Advance to Week 5", "Advance to Trade Deadline", "Advance to Week 14", "Advance to Playoffs"]);
    expect(blocks.every((b) => b.phase === "REG")).toBe(true);
    expect(segmentBlock({ ends: [4, 9, 13, 18], index: 9 }, NFL_SEASON_SHAPE)).toBeNull();
  });

  it("only the blocks ending at week 4 and week 13 advance without leaving the regular season", () => {
    expect([0, 1, 2, 3].map((i) => inSegmentAdvance(state(i), NFL_SEASON_SHAPE))).toEqual([true, false, true, false]);
    expect(inSegmentAdvance(state(0, "tradeDeadline"), NFL_SEASON_SHAPE)).toBe(false);
  });

  it("a league without segments keeps the two blocks either side of the deadline", () => {
    const s = { ...state(0), seasonSegments: undefined } as LeagueState;
    expect(currentBlock(s)!.lastWeek).toBe(9);
  });
});
