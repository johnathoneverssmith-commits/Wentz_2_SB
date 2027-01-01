import { describe, expect, it } from "vitest";

import type { Coach, LeagueState } from "@/domain";
import { COACH_ROLES } from "@/domain";

import { ADVICE_UPGRADE_MIN, coachFit, staffCoachingOptions, unitsForRole } from "./coachingAdvice.ts";
import { ratingOf } from "./coachingDraft.ts";
import { staffCoachingMove } from "./coachingMarket.ts";

const coach = (id: string, role: Coach["role"], team: string | null, ovr: number): Coach => ({
  id,
  name: id,
  role,
  team,
  contract: team ? { yearsRemaining: 2, annualValue: 3 } : null,
  status: "active",
  ...(role === "HC" ? { gameManagement: ovr, discipline: ovr } : role === "OC" || role === "DC" ? { playCallIq: ovr } : { overall: ovr }),
});

/** A staff of 80s for "ME", with whatever free coaches a case adds. */
function league(free: Coach[] = [], vacant: Coach["role"][] = []): LeagueState {
  const staff = COACH_ROLES.filter((r) => !vacant.includes(r)).map((r) => coach(`me_${r}`, r, "ME", 80));
  return {
    seed: 1,
    season: 2026,
    players: {},
    teams: {},
    gms: [],
    config: {},
    coaches: Object.fromEntries([...staff, ...free].map((c) => [c.id, c])),
  } as unknown as LeagueState;
}

describe("staff coaching options", () => {
  it("recommends no hire when every job is filled and nobody free is clearly better", () => {
    const s = league([coach("close", "OC", null, 80 + ADVICE_UPGRADE_MIN - 1)]);
    expect(staffCoachingOptions(s, "ME")).toEqual([]);
  });

  it("puts the staff's own move first when a job is open, and offers at most three, each with a reason", () => {
    const s = league(
      [coach("hc", "HC", null, 85), coach("qb", "QB", null, 90), coach("rb", "RB", null, 70), coach("wr", "WR", null, 99)],
      ["HC", "QB", "RB"],
    );
    const options = staffCoachingOptions(s, "ME");
    const move = staffCoachingMove(s, "ME");
    expect(move.kind).toBe("hire");
    expect(options[0]!.coachId).toBe(move.kind === "hire" ? move.coachId : "");
    expect(options).toHaveLength(3);
    expect(new Set(options.map((o) => o.coachId)).size).toBe(3);
    for (const o of options) expect(o.why.length).toBeGreaterThan(10);
  });

  it("offers clear upgrades, expiring coaches first, and never a coach the team let go", () => {
    const s = league([coach("oc", "OC", null, 99), coach("dc", "DC", null, 90), coach("qb", "QB", null, 99)]);
    s.coaches.me_DC!.contract = { yearsRemaining: 0, annualValue: 3 };
    s.coachingMarket = { status: "open", barred: { qb: "ME" } } as unknown as LeagueState["coachingMarket"];
    const options = staffCoachingOptions(s, "ME");
    expect(options.map((o) => o.coachId)).toEqual(["dc", "oc"]);
    expect(options[0]!.replaces).toBe("me_DC");
    expect(options[0]!.why).toContain("contract is up");
  });
});

describe("coach fit and units", () => {
  it("compares with the man in the job", () => {
    const now = coach("a", "QB", "ME", 70);
    expect(coachFit(now, coach("b", "QB", null, 78)).label).toBe("Upgrade +8");
    expect(coachFit(now, coach("c", "QB", null, 60)).label).toBe("Step down -10");
    expect(coachFit(undefined, coach("d", "QB", null, 60))).toMatchObject({ gain: ratingOf(coach("d", "QB", null, 60)), label: "Fills an empty job" });
  });

  it("maps a position coach to the units he works with", () => {
    expect(unitsForRole("QB")).toEqual(["quarterback"]);
    expect(unitsForRole("OL")).toEqual(["offensiveLine"]);
    expect(unitsForRole("DB").sort()).toEqual(["corners", "safeties"]);
    expect(unitsForRole("MED")).toEqual([]);
  });
});
