import { describe, expect, it } from "vitest";

import { tradeAssetValue } from "@/sim/MockSimulationService";

import { pickKey, pickSlotFactor, projectedPick } from "./draftPicks.ts";
import { useStore } from "./store.ts";

/** Each pick is priced and labelled by where it would fall today; a later draft's sits closer to average. */
describe("projected pick numbers", () => {
  const league = () => {
    const s0 = useStore.getState();
    s0.pickTeam(s0.viewerGmId, "GB");
    useStore.setState((s) => {
      Object.keys(s.teams).forEach((code, i) => {
        const t = s.teams[code]!;
        t.wins = Math.floor(i / 4);
        t.losses = 9 - t.wins;
        t.pointsFor = i;
        t.pointsAgainst = 0;
      });
    });
    const s = useStore.getState();
    const codes = Object.keys(s.teams);
    return { s, worst: codes[0]!, best: codes.at(-1)!, n: codes.length };
  };
  const pick = (team: string, year: number, round = 1) => ({ year, round, ownedBy: team, originalTeam: team });

  it("numbers the worst team first and prices its pick above the best team's", () => {
    const { s, worst, best, n } = league();
    const first = projectedPick(s, pick(worst, s.season))!;
    const last = projectedPick(s, pick(best, s.season))!;
    expect(first.overall).toBeLessThan(5);
    expect(last.overall).toBeGreaterThan(n - 4);
    expect(projectedPick(s, pick(worst, s.season, 2))!.overall).toBeGreaterThan(n);
    const value = (team: string) => tradeAssetValue(s, { kind: "pick", pick: s.draftPicks?.[pickKey(s.season, 1, team)] ?? pick(team, s.season) });
    expect(value(worst)).toBeGreaterThan(value(best) * 2);
  });

  it("pulls a later draft's pick toward the middle", () => {
    const { s, worst } = league();
    const factors = [0, 1, 2].map((y) => pickSlotFactor(s, pick(worst, s.season + y)));
    expect(factors[0]!).toBeGreaterThan(factors[1]!);
    expect(factors[1]!).toBeGreaterThan(factors[2]!);
    expect(factors[2]!).toBeGreaterThan(1);
    const slots = [0, 1, 2].map((y) => projectedPick(s, pick(worst, s.season + y))!.overall);
    expect(slots[0]!).toBeLessThan(slots[1]!);
    expect(slots[1]!).toBeLessThan(slots[2]!);
  });

  it("says nothing before three games are in", () => {
    const { s, worst } = league();
    useStore.setState((d) => {
      const t = d.teams[worst]!;
      t.wins = 0;
      t.losses = 2;
    });
    const now = useStore.getState();
    expect(projectedPick(now, pick(worst, s.season))).toBeNull();
    expect(pickSlotFactor(now, pick(worst, s.season))).toBe(1);
  });
});
