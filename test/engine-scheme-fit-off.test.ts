import { describe, expect, it } from "vitest";

import { Roster } from "../src/engine/roster.js";
import { simulateGame } from "../src/engine/sim.js";
import { teamStaff } from "../src/engine/staff-data.js";
import type { Staff } from "../src/engine/staff.js";

/** `schemeFit: "off"`: the coaches still coach, and no player's tags change anything. */
describe("scheme fit off", () => {
  const staff = (team: string, scheme: "west_coast" | "power_run", mode: Staff["schemeFit"]): Staff => {
    const s = teamStaff(team)!;
    return { ...s, schemeFit: mode, oc: { ...s.oc, scheme } };
  };
  const play = (mode: Staff["schemeFit"], scheme: "west_coast" | "power_run") => {
    const out: string[] = [];
    for (let seed = 1; seed <= 12; seed++) {
      const g = simulateGame(seed, "KC", "BUF", { homeStaff: staff("KC", scheme, mode), awayStaff: staff("BUF", scheme, mode) });
      out.push(g.score.join("-"));
    }
    return out;
  };

  it("ignores which scheme the roster would suit", () => {
    expect(play("off", "west_coast")).toEqual(play("off", "power_run"));
  });

  it("is not the same as counting it", () => {
    expect(play("off", "west_coast")).not.toEqual(play("derived", "west_coast"));
  });
});
