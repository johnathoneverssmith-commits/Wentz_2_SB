import { describe, expect, it } from "vitest";

import { beginFreeAgencyEvent, chooseFaMove, staffFaOptions } from "./freeAgencyEvent.ts";
import { DEFAULT_CONFIG, capUsedOf, createLeague, fillRosterGaps } from "./seed.ts";

const market = () => {
  const s = createLeague(71, { ...DEFAULT_CONFIG, humanGmCount: 1, playerPool: "legacy" });
  fillRosterGaps(s);
  const code = Object.keys(s.teams)[0]!;
  s.teams[code]!.controlledBy = { kind: "human", gmId: s.gms[0]!.id } as never;
  Object.assign(s.gms[0]!, { isHuman: true, teamCode: code });
  s.stage = "freeAgency";
  // a market with somebody in it: a few mid-level players from other teams
  Object.values(s.players)
    .filter((p) => p.nfl_team !== code && !p.retired && !p.free_agent && p.overall >= 68 && p.overall <= 74)
    .slice(0, 40)
    .forEach((p) => Object.assign(p, { free_agent: true, nfl_team: "FA", contract: null }));
  beginFreeAgencyEvent(s, "offseason");
  return { s, code };
};

describe("staff free agency options", () => {
  it("offers three, each with a reason, and says when one goes over the cap", () => {
    const { s, code } = market();
    s.teams[code]!.cap.total = capUsedOf(s, code) + 1;
    const options = staffFaOptions(s, code);
    expect(options).toHaveLength(3);
    for (const o of options) {
      expect(o.why.length).toBeGreaterThan(10);
      expect(o.salary).toBeLessThanOrEqual(6 + 1e-9);
      expect(o.cap).toMatch(o.salary > 1 ? /^Exceeds the cap limit by \$/ : /^Leaves/);
    }
  });
  it("recommends nobody who would take the team more than $5M over", () => {
    const { s, code } = market();
    s.teams[code]!.cap.total = capUsedOf(s, code) - 6;
    expect(staffFaOptions(s, code)).toEqual([]);
    expect(chooseFaMove(s, code)).toEqual({ kind: "pass" });
  });
});
