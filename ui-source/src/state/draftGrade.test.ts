import { describe, expect, it } from "vitest";

import type { DraftProspect } from "@/domain";
import { publishedClassRank } from "./draftGrade.ts";

const prospect = (id: string, projectedRound: number, collegeOverall: number, trueOverall: number): DraftProspect =>
  ({ id, name: id, position: "WR", projectedRound, projection: `Round ${projectedRound}`, collegeOverall, trueOverall, age: 22 }) as unknown as DraftProspect;

describe("the published rookie class ranking", () => {
  it("follows the public board, not the hidden ratings", () => {
    const star = prospect("a", 1, 90, 60);
    const bust = prospect("b", 6, 62, 95);
    const classes = new Map([["KC", [{ p: star }]], ["BUF", [{ p: bust }]]]);
    expect(publishedClassRank([star, bust], classes, ["BUF", "KC"])).toEqual(["KC", "BUF"]);
  });
});
