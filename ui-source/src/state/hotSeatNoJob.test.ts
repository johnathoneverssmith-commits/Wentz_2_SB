import { describe, expect, it } from "vitest";
import type { LeagueState } from "@/domain";
import { awaitingNewJob, ensureHotSeat, placeUnemployed, takeNewJob } from "./hotSeat";
import { createLeague } from "./seed";

/** Three GMs and one CPU team; KC and PIT have both earned the sack. */
function league(): LeagueState {
  const s = createLeague(4242);
  s.teams = Object.fromEntries(["GB", "KC", "PIT", "LAR"].map((c) => [c, s.teams[c]!]));
  s.season = 2029;
  s.gms = ["GB", "KC", "PIT"].map((c) => ({ ...s.gms[0]!, id: "gm" + c, name: c, isHuman: true, teamCode: c }));
  for (const c of Object.keys(s.teams)) s.teams[c]!.controlledBy = c === "LAR" ? { kind: "ai" } : { kind: "human", gmId: "gm" + c };
  s.history = [2027, 2028, 2029].flatMap((season) =>
    s.gms.map((g) => ({
      season, gmId: g.id, teamCode: g.teamCode, madePlayoffs: false, seed: 0, furthestRound: "none" as const, wonSuperBowl: false,
      regularSeasonRecord: g.teamCode === "GB" ? { wins: 13, losses: 5, ties: 0 } : { wins: 3, losses: 15, ties: 0 },
      eliminationMargin: null, pointDifferential: 0, rivalsEliminated: [],
    })),
  );
  ensureHotSeat(s);
  return s;
}

describe("two GMs fired with one job open", () => {
  it("leaves the second one a job: the team the first one left", () => {
    const s = league();
    expect(awaitingNewJob(s).map((e) => e.options)).toEqual([["LAR"], ["LAR"]]);
    expect(takeNewJob(s, "gmKC", "LAR").ok).toBe(true);
    const [left] = awaitingNewJob(s);
    expect(left).toMatchObject({ gmId: "gmPIT", options: ["KC"] });
    expect(takeNewJob(s, "gmPIT", "KC").ok).toBe(true);
    expect(awaitingNewJob(s)).toEqual([]);
    expect(Object.values(s.teams).filter((t) => t.controlledBy.kind === "ai")).toHaveLength(1);
  });

  it("places both when neither chooses", () => {
    const s = league();
    expect(placeUnemployed(s)).toHaveLength(2);
    expect(awaitingNewJob(s)).toEqual([]);
  });

  it("does not change the choices of a GM who still has one", () => {
    const s = league();
    s.hotSeat!.entries.find((e) => e.gmId === "gmPIT")!.options = ["LAR", "GB"];
    s.teams.GB!.controlledBy = { kind: "ai" };
    takeNewJob(s, "gmKC", "LAR");
    expect(awaitingNewJob(s)[0]!.options).toEqual(["LAR", "GB"]);
  });

  it("offers the same teams every time, and never a team a person holds", () => {
    const run = () => {
      const s = league();
      takeNewJob(s, "gmKC", "LAR");
      ensureHotSeat(s); // a reload mid-stage
      expect(takeNewJob(s, "gmKC", "LAR").ok).toBe(false); // a retried request changes nothing
      const { options } = awaitingNewJob(s)[0]!;
      for (const c of options) expect(s.teams[c]!.controlledBy.kind).toBe("ai");
      expect(takeNewJob(s, "gmPIT", "LAR").ok).toBe(false);
      return options;
    };
    expect(run()).toEqual(run());
  });

  it("never re-offers a reopened seat, only the other open team", () => {
    const s = league();
    // GB's seat was reopened: the CPU minds it, but it is waiting for a person
    s.teams.GB!.controlledBy = { kind: "ai" };
    expect(takeNewJob(s, "gmKC", "LAR", ["GB"]).ok).toBe(true);
    expect(awaitingNewJob(s)).toMatchObject([{ gmId: "gmPIT", options: ["KC"] }]);
  });
});
