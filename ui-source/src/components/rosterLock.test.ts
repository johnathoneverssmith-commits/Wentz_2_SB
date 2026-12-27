import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { lockedUntil } from "./rosterLock";

const league = (over: Partial<LeagueState>): LeagueState =>
  ({ stage: "regularSeason", config: {}, teams: {}, games: [], tradeDeadline: null, ...over }) as unknown as LeagueState;
const segment = (index: number) => ({ ends: [4, 9, 13, 18], index });

describe("lockedUntil names the moment the server really unlocks", () => {
  it("says the trade deadline before it, in every block, not the next checkpoint", () => {
    const deadline = "the trade deadline, after Week 9";
    expect(lockedUntil(league({ stage: "preseason" }))).toBe(`${deadline}, at the latest`);
    expect(lockedUntil(league({}))).toBe(deadline);
    // weeks 1-4 end at a checkpoint that unlocks nothing
    expect(lockedUntil(league({ seasonSegments: segment(0) } as never))).toBe(deadline);
    expect(lockedUntil(league({ seasonSegments: segment(1) } as never))).toBe(deadline);
  });
  it("says the playoffs once the deadline has passed", () => {
    expect(lockedUntil(league({ seasonSegments: segment(2) } as never))).toBe("the playoffs begin");
    expect(lockedUntil(league({ seasonSegments: segment(3) } as never))).toBe("the playoffs begin");
    expect(lockedUntil(league({ tradeDeadline: {} } as never))).toBe("the playoffs begin");
  });
});
