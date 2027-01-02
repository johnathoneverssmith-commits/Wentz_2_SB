import { describe, expect, it } from "vitest";

import { deadlineOptions, noTradeReason } from "./deadlineAdvice.ts";
import { DEFAULT_CONFIG, createLeague, fillRosterGaps } from "./seed.ts";
import { beginTradeDeadline } from "./tradeDeadline.ts";

const league = () => {
  const s = createLeague(5, { ...DEFAULT_CONFIG, fantasyDraft: false });
  fillRosterGaps(s);
  s.teams.GB!.controlledBy = { kind: "human", gmId: s.gms[0]!.id } as never;
  s.week = 9;
  s.stage = "tradeDeadline";
  beginTradeDeadline(s);
  return s;
};

describe("deadline advice", () => {
  it("recommends no trade for a losing team, and says why", () => {
    const s = league();
    Object.assign(s.teams.GB!, { wins: 2, losses: 7 });
    expect(deadlineOptions(s, "GB")).toEqual([]);
    expect(noTradeReason(s, "GB")).toContain("2-7");
  });

  it("gives a contender at most three ideas, each for a different player from a different staff member", () => {
    let seen = 0;
    for (const code of ["GB", "BUF", "KC", "SF", "DAL", "PHI"]) {
      const s = league();
      for (const [i, t] of Object.values(s.teams).entries()) Object.assign(t, i % 2 ? { wins: 2, losses: 7 } : { wins: 6, losses: 3 });
      s.teams[code]!.controlledBy = { kind: "human", gmId: s.gms[0]!.id } as never;
      Object.assign(s.teams[code]!, { wins: 8, losses: 1 });
      const options = deadlineOptions(s, code);
      seen = Math.max(seen, options.length);
      expect(options.length).toBeLessThanOrEqual(3);
      expect(new Set(options.map((o) => o.staff)).size).toBe(options.length);
      expect(new Set(options.map((o) => o.get[0]!.playerId)).size).toBe(options.length);
      for (const o of options) expect(o.why.length).toBeGreaterThan(10);
    }
    process.stderr.write(`most ideas seen: ${seen}\n`);
    expect(seen).toBeGreaterThan(0);
  });
});
