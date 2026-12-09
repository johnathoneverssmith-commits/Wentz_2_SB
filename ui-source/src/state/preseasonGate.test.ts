import { describe, expect, it } from "vitest";

import type { Player } from "@/domain";
import { onInjuredReserve } from "./injuries.ts";
import { DEFAULT_CONFIG } from "./seed.ts";
import { useStore } from "./store.ts";

/**
 * The preseason gate (camp cuts, then the roster fill and trim) runs once, on the way in. Stepping between preseason
 * weeks reruns only the staff's repair. Before this, each step reran the trim after the week's injuries, and a club
 * that had signed a replacement for an injured-reserve punter then cut the injured punter as "surplus".
 */
describe("the preseason gate between preseason weeks", () => {
  it("a replacement signed for an injured-reserve player does not get the injured player cut", async () => {
    await useStore.getState().newLeague(31, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 1 });
    const g0 = useStore.getState();
    g0.pickTeam(g0.viewerGmId, "GB");
    useStore.setState((s) => {
      s.stage = "preseason";
      s.week = 1;
    });
    // a CPU club with exactly one punter, and a better one waiting on the market
    const st = useStore.getState();
    const cpu = Object.keys(st.teams).filter((c) => c !== "GB");
    const club = cpu.find((c) => Object.values(st.players).filter((p) => p.nfl_team === c && !p.retired && p.position === "P").length === 1)!;
    expect(club).toBeTruthy();
    const vet = Object.values(st.players).find((p) => p.nfl_team === club && !p.retired && p.position === "P")!;
    const better = Object.values(st.players).filter((p) => p.free_agent && !p.retired && p.position === "P").sort((a, b) => b.overall - a.overall)[0];
    expect(better, "a punter on the market for the staff to sign").toBeTruthy();
    const before = Object.values(st.players).filter((p) => p.nfl_team === club && !p.retired).length;

    // the preseason's first game hurts him for the season: injured reserve, a hole at punter
    useStore.setState((s) => {
      s.players[vet.id]!.overall = Math.min(s.players[vet.id]!.overall, better!.overall - 8); // the worse punter, as the surplus trim ranks by rating
      s.players[vet.id]!.injury_status = { status: "out", weeks_out_est: [8, 15], description: "shoulder" } as Player["injury_status"];
    });
    expect(onInjuredReserve(useStore.getState().players[vet.id]!, "preseason")).toBe(true);

    const step = async () => {
      const g = useStore.getState();
      g.setReady(g.viewerGmId, true);
      g.autoReadyNonViewers();
      await g.tryAdvance();
    };
    await step(); // week 1 to 2: the staff's repair signs a punter into the hole
    let s = useStore.getState();
    expect([s.stage, s.week]).toEqual(["preseason", 2]);
    const repair = (s.rosterRepairs ?? []).find((r) => r.team === club && r.stage === "preseason");
    expect(repair?.signed.some((x) => x.position === "P"), "the staff signed a punter").toBe(true);
    expect(s.players[vet.id]!.nfl_team, "the injured punter is still his club's").toBe(club);

    await step(); // week 2 to 3: the gate must not run again and cut the injured punter
    s = useStore.getState();
    expect([s.stage, s.week]).toEqual(["preseason", 3]);
    expect(s.players[vet.id]!.nfl_team, "still there after the next week").toBe(club);
    expect(s.players[vet.id]!.free_agent).toBe(false);
    const roster = Object.values(s.players).filter((p) => p.nfl_team === club && !p.retired);
    expect(roster.length, "the injured player and the replacement both stay on the books").toBe(before + 1);
    expect(roster.filter((p) => !onInjuredReserve(p, "preseason")).length, "the active roster is within the limit").toBeLessThanOrEqual(53);
  }, 120_000);
});
