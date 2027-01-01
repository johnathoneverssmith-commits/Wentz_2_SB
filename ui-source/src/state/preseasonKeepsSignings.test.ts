import { describe, expect, it } from "vitest";

import { offerToContract } from "./rules.ts";
import { DEFAULT_CONFIG, capUsedOf, createLeague, fillRosterGaps } from "./seed.ts";

describe("the preseason roster fill and a GM's legal roster", () => {
  it("keeps the players just signed, and adds depth only while there is cap room", () => {
    const s = createLeague(71, { ...DEFAULT_CONFIG, humanGmCount: 1, playerPool: "legacy" });
    fillRosterGaps(s);
    const code = Object.keys(s.teams)[0]!;
    s.teams[code]!.controlledBy = { kind: "human", gmId: s.gms[0]!.id } as never;
    Object.assign(s.gms[0]!, { isHuman: true, teamCode: code });
    const mine = () => Object.values(s.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent);
    mine().sort((a, b) => a.overall - b.overall).slice(0, mine().length - 40).forEach((p) => Object.assign(p, { free_agent: true, nfl_team: "FA", contract: null }));
    const signed = (["QB", "RB"] as const).map((pos) => {
      const p = Object.values(s.players).find((x) => x.nfl_team !== code && !x.retired && x.position === pos && x.overall >= 70 && x.overall < 80)!;
      // as the market writes a deal: no bonus, no guarantee
      Object.assign(p, { nfl_team: code, free_agent: false });
      p.contract = offerToContract({ teamCode: code, baseSalary: 14, years: 3, signingBonus: 0, guaranteed: 0 }, 1);
      return p.id;
    });
    s.teams[code]!.cap.total = capUsedOf(s, code) + 1;
    const before = mine().map((p) => p.id);
    fillRosterGaps(s, { lateMarket: true });
    const after = new Set(mine().map((p) => p.id));
    expect(before.filter((id) => !after.has(id))).toEqual([]);
    for (const id of signed) expect(after.has(id)).toBe(true);
  });
});
