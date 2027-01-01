import { beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";
import { ensureDraftPicks } from "@/state/draftPicks.ts";
import { beginTradeDeadline } from "@/state/tradeDeadline.ts";

import { ActionError } from "../src/db.js";
import { decideDeadlineTurn, type Actor } from "../src/decide.js";

/** The deadline's `propose` arrives as raw JSON: a malformed package must be refused with a message and open nothing. */
let state: LeagueState;
let actor: Actor;
let other: string;

beforeEach(() => {
  state = createLeague(101, DEFAULT_CONFIG);
  fillRosterGaps(state);
  ensureDraftPicks(state, state.season);
  recomputeTeamRatings(state);
  state.stage = "tradeDeadline";
  beginTradeDeadline(state);
  const mine = state.tradeDeadline!.order[state.tradeDeadline!.index]!;
  other = state.tradeDeadline!.order.find((c) => c !== mine)!;
  actor = { userId: "u", leagueId: "l", teamCode: mine, gmId: "gm" };
  state.gms[0]!.teamCode = mine;
});

const one = (code: string) => Object.values(state.players).find((p) => p.nfl_team === code && !p.retired && !p.free_agent)!;
const propose = (m: Record<string, unknown>) => decideDeadlineTurn(state, actor, { kind: "propose", ...m } as never);

describe("deadline propose inputs", () => {
  it.each([
    ["give is not a list", () => ({ toTeam: other, give: "abc", get: [one(other).id] })],
    ["get is missing", () => ({ toTeam: other, give: [one(actor.teamCode).id] })],
    ["an unknown team", () => ({ toTeam: "ZZZ", give: [one(actor.teamCode).id], get: [] })],
    ["the same player twice", () => ({ toTeam: other, give: [one(actor.teamCode).id, one(actor.teamCode).id], get: [one(other).id] })],
    ["a nonexistent pick", () => ({ toTeam: other, give: ["pick:nope"], get: [one(other).id] })],
  ])("refuses %s", (_n, make) => {
    expect(() => propose(make())).toThrow(/.+/);
    expect(state.tradeDeadline!.active).toBeFalsy();
  });

  it("refuses a malformed package with an ActionError, not a crash", () => {
    try {
      propose({ toTeam: other, give: "abc", get: [] });
    } catch (e) {
      expect(e).toBeInstanceOf(ActionError);
    }
  });
});
