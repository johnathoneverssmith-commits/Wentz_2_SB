import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";
import { positionalMinimums, rosterOf } from "@/state/reconciliation.ts";

import { ActionError } from "../src/db.js";
import { decideContractMove, decideStaffFix } from "../src/decide.js";
import { itemsFor } from "../src/inbox.js";

/** Practice-squad moves through the league server: the block lock, the positional floor, and the inbox's cap line. */
const actor = { gmId: "gm", teamCode: "KC" } as Parameters<typeof decideContractMove>[1];

function league(stage: LeagueState["stage"]): LeagueState {
  const s = createLeague(5, { ...DEFAULT_CONFIG, humanGmCount: 1, fantasyDraft: false });
  fillRosterGaps(s);
  s.gms[0]!.isHuman = true;
  s.gms[0]!.teamCode = "KC";
  s.stage = stage;
  s.teams.KC!.cap.total = 400;
  recomputeTeamRatings(s);
  return s;
}
function cheap(p: Player): void {
  p.years_pro = 1;
  p.contract = { team_id: "KC", years_remaining: 1, total_value: 1, guaranteed: 0, cap_hit_by_year: [1], signing_bonus: 0 };
}

describe("practice-squad moves on the league server", () => {
  it.each(["preseason", "regularSeason"] as const)("are locked while a %s block is being revealed", (stage) => {
    const s = league(stage);
    const p = rosterOf(s, "KC").filter((x) => x.position === "WR").at(-1)!;
    cheap(p);
    expect(() => decideContractMove(s, actor, p.id, { kind: "practiceSquad" })).toThrow(ActionError);
    expect(p.nfl_team).toBe("KC");
    s.stage = "midseasonDepthChart";
    decideContractMove(s, actor, p.id, { kind: "practiceSquad" });
    expect(p.nfl_team).toBe("PS:KC");
    s.stage = stage;
    expect(() => decideContractMove(s, actor, p.id, { kind: "promote" })).toThrow(ActionError);
    expect(p.nfl_team).toBe("PS:KC");
  });

  it("cannot empty a position so the staff signs a star for it at the minimum", () => {
    const s = league("freeAgencySummary");
    const star = Object.values(s.players)
      .filter((x) => x.position === "QB" && x.nfl_team !== "KC" && !x.retired)
      .sort((a, b) => b.overall - a.overall)[0]!;
    star.free_agent = true;
    star.nfl_team = "FA";
    star.contract = null;
    for (const q of rosterOf(s, "KC").filter((x) => x.position === "QB")) {
      cheap(q);
      try {
        decideContractMove(s, actor, q.id, { kind: "practiceSquad" });
      } catch (e) {
        expect(e).toBeInstanceOf(ActionError);
      }
    }
    expect(rosterOf(s, "KC").filter((x) => x.position === "QB")).toHaveLength(positionalMinimums().QB!);
    decideStaffFix(s, actor);
    expect(star.nfl_team).toBe("FA");
  });
});

describe("the inbox's cap line", () => {
  const facts = (capUsed: number, capDead: number): Parameters<typeof itemsFor>[0] =>
    ({
    onTheClock: false,
    pickNumber: 0,
    draftMode: null,
    offeredBy: [],
    ready: false,
    othersPending: 0,
    othersPendingNames: [],
    openSeats: 0,
    capUsed,
    capTotal: 255,
    capDead,
    rosterCount: 53,
    stage: "freeAgencySummary",
    turn: null,
    paused: false,
  });
  const cap = (x: Parameters<typeof itemsFor>[0]) => itemsFor(x).find((i) => /over the cap/.test(i.title));
  it("counts dead money, as the check-in gate does", () => {
    expect(cap(facts(260, 20))?.title).toBe("You're $5.0M over the cap.");
    expect(cap(facts(255, 20))).toBeUndefined();
  });
});
