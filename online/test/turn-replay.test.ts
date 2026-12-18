import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";
import { beginFreeAgencyEvent, freeAgencyTurnToken, onTheClock } from "@/state/freeAgencyEvent.ts";
import { beginTradeDeadline, deadlineTurnToken, onTheClock as deadlineClock } from "@/state/tradeDeadline.ts";

import { ActionError } from "../src/db.js";
import { decideDeadlineTurn, decideFreeAgencyTurn, type Actor } from "../src/decide.js";

/**
 * A lost reply makes the client send the same move again. With a lone human GM the CPU teams play on after their move and
 * the clock comes straight back to them, so an untagged repeat lands on the NEXT round's turn and spends it. A move that
 * names the turn it was made for is applied once.
 */
function league(): { s: LeagueState; me: Actor } {
  const s = createLeague(1470, { ...DEFAULT_CONFIG, humanGmCount: 1 });
  fillRosterGaps(s);
  recomputeTeamRatings(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  for (const g of s.gms.slice(1)) g.isHuman = false;
  return { s, me: { userId: "u", leagueId: "l", teamCode: "KC", gmId: s.gms[0]!.id } };
}

describe("free agency turn replay", () => {
  it("a repeated pass naming the same turn is refused and spends nothing", () => {
    const { s, me } = league();
    s.stage = "freeAgency";
    beginFreeAgencyEvent(s);
    const e = s.freeAgencyEvent!;
    while (onTheClock(s) !== "KC") decideFreeAgencyTurn(s, { ...me, teamCode: onTheClock(s)! }, { pass: true });
    const turn = freeAgencyTurnToken(s);
    decideFreeAgencyTurn(s, me, { pass: true, turn });
    expect(onTheClock(s)).toBe("KC"); // the clock is straight back on the lone human
    const at = [e.round, e.turnIndex];
    expect(() => decideFreeAgencyTurn(s, me, { pass: true, turn })).toThrow(ActionError);
    expect([e.round, e.turnIndex]).toEqual(at);
  });
  it("a move that names no turn still plays (older clients)", () => {
    const { s, me } = league();
    s.stage = "freeAgency";
    beginFreeAgencyEvent(s);
    while (onTheClock(s) !== "KC") decideFreeAgencyTurn(s, { ...me, teamCode: onTheClock(s)! }, { pass: true });
    expect(() => decideFreeAgencyTurn(s, me, { pass: true })).not.toThrow();
  });
});

describe("deadline turn replay", () => {
  it("a repeated skip naming the same turn is refused", () => {
    const { s, me } = league();
    s.stage = "tradeDeadline";
    beginTradeDeadline(s);
    s.tradeDeadline!.index = s.tradeDeadline!.order.indexOf("KC");
    expect(deadlineClock(s)).toBe("KC");
    const turn = deadlineTurnToken(s);
    decideDeadlineTurn(s, me, { kind: "skip", turn });
    const d = s.tradeDeadline!;
    const at = [d.round, d.index, d.done];
    expect(() => decideDeadlineTurn(s, me, { kind: "skip", turn })).toThrow(ActionError);
    expect([d.round, d.index, d.done]).toEqual(at);
  });
});
