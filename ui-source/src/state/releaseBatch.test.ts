import { describe, expect, it } from "vitest";
import type { LeagueState } from "@/domain";
import { fillRosterGaps } from "./seed.ts";
import { reconciliationIssues } from "./reconciliation.ts";
import { createLeague, DEFAULT_CONFIG } from "./seed.ts";
import { useStore } from "./store.ts";

describe("cutting several players at once outside the contract window", () => {
  it("refuses the whole batch for a legal team, even though the batch would be one move", () => {
    const league = createLeague(777, { ...DEFAULT_CONFIG, humanGmCount: 1 });
    fillRosterGaps(league);
    const me = "KC";
    league.stage = "regularSeason" as LeagueState["stage"];
    useStore.setState(league);
    expect(reconciliationIssues(useStore.getState(), me).filter((i) => i.kind !== "position")).toEqual([]);
    const cheap = Object.values(useStore.getState().players)
      .filter((p) => p.nfl_team === me && !p.free_agent && !p.retired)
      .sort((a, b) => a.overall - b.overall)
      .slice(0, 2)
      .map((p) => p.id);
    expect(useStore.getState().releaseBatch(cheap).ok).toBe(false);
    for (const id of cheap) expect(useStore.getState().players[id]!.nfl_team).toBe(me);
  });
});
