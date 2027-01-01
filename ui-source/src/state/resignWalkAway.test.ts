import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { beginContractEvent, expiredPlayersOf, leaveContractEvent, runContractCpuTurns, walkingAway } from "./contractEvents.ts";
import { createLeague, DEFAULT_CONFIG, expireContracts, fillRosterGaps } from "./seed.ts";

/** A league at the start of its first re-signing window, with the GM's best players out of contract. */
function window_(): { s: LeagueState; starIds: string[] } {
  const s = createLeague(7, { ...DEFAULT_CONFIG, humanGmCount: 1 });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "MIN";
  s.gms[0]!.isHuman = true;
  s.teams.MIN!.controlledBy = { kind: "human", gmId: s.gms[0]!.id };
  const mine = Object.values(s.players)
    .filter((p) => p.nfl_team === "MIN" && !p.free_agent && !p.retired)
    .sort((a, b) => b.overall - a.overall);
  for (const p of mine) p.contract!.years_remaining = 3;
  const stars = mine.slice(0, 5);
  for (const p of stars) {
    p.overall = Math.max(p.overall, 84);
    p.age = 26;
    p.contract!.years_remaining = 1;
  }
  expireContracts(s);
  s.stage = "offseasonResign";
  beginContractEvent(s, "resign");
  runContractCpuTurns(s, new Set(["MIN"]));
  return { s, starIds: stars.map((p) => p.id) };
}

describe("closing the re-signing window", () => {
  it("does not give players up on one press", () => {
    const { s, starIds } = window_();
    expect(walkingAway(s, "MIN").map((p) => p.id).sort()).toEqual([...starIds].sort());
    const out = leaveContractEvent(s, "MIN", "finish");
    expect(out.ok).toBe(false);
    expect(out.reason).toContain("walk");
    expect(s.contractEvent!.done).not.toContain("MIN");
    expect(expiredPlayersOf(s, "MIN")).toHaveLength(5);
  });

  it("closes once the GM says to let them walk", () => {
    const { s } = window_();
    expect(leaveContractEvent(s, "MIN", "finish", true).ok).toBe(true);
    expect(s.contractEvent!.done).toContain("MIN");
  });

  it("re-signs them when the staff is handed the window", () => {
    const { s, starIds } = window_();
    expect(leaveContractEvent(s, "MIN", "delegate").ok).toBe(true);
    runContractCpuTurns(s, new Set(["MIN"]));
    const back = starIds.filter((id) => s.players[id]!.nfl_team === "MIN" && !s.players[id]!.free_agent);
    expect(back.length).toBeGreaterThanOrEqual(4);
  });

  it("asks nothing when nobody worth keeping is left", () => {
    const { s } = window_();
    for (const p of expiredPlayersOf(s, "MIN")) delete p.expired_from;
    expect(leaveContractEvent(s, "MIN", "finish").ok).toBe(true);
  });
});
