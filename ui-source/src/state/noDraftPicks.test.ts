import { describe, expect, it } from "vitest";

import { beginDraft, runAiPicks } from "./rules.ts";
import { ensureDraftPicks } from "./draftPicks.ts";
import { DEFAULT_CONFIG, createLeague, fillRosterGaps } from "./seed.ts";
import { useStore } from "./store.ts";

/** A GM who traded every pick owes nothing at the rookie draft, so nothing they click can move it along. */
const league = (keep: (round: number) => boolean, handRounds: number | null = 1) => {
  const s = createLeague(11, { ...DEFAULT_CONFIG, fantasyDraft: false, draftHumanRounds: handRounds });
  fillRosterGaps(s);
  const gm = s.gms[0]!;
  gm.teamCode = "GB";
  s.teams.GB!.controlledBy = { kind: "human", gmId: gm.id } as never;
  s.viewerGmId = gm.id;
  s.stage = "offseasonDraft";
  ensureDraftPicks(s, s.season);
  for (const p of Object.values(s.draftPicks!)) if (p.ownedBy === "GB" && !keep(p.round)) p.ownedBy = "CHI";
  return s;
};

describe("a rookie draft nobody owes a pick in", () => {
  for (const [name, keep] of [["no picks at all", () => false], ["only late picks", (r: number) => r > 3]] as const) {
    it(`moves on by itself with ${name}`, () => {
      useStore.setState(league(keep));
      useStore.getState().startDraft("rookie");
      const s = useStore.getState();
      expect(s.stage).toBe("offseasonDraftSummary");
      expect(s.draft!.currentPickIndex).toBe(s.draft!.pickOrder.length);
    });
  }

  it("frees a save already left on a finished board", () => {
    const stuck = league(() => false);
    beginDraft(stuck, "rookie");
    runAiPicks(stuck);
    expect(stuck.draft!.currentPickIndex).toBe(stuck.draft!.pickOrder.length);
    useStore.setState(stuck);
    useStore.getState().startDraft("rookie");
    expect(useStore.getState().stage).toBe("offseasonDraftSummary");
  });

  it("waits for a late pick in a league that hand-picks every round", () => {
    useStore.setState(league((r) => r > 3, null));
    useStore.getState().startDraft("rookie");
    expect(useStore.getState().stage).toBe("offseasonDraft");
  });

  it("still waits for a GM who holds a first-round pick", () => {
    useStore.setState(league(() => true));
    useStore.getState().startDraft("rookie");
    expect(useStore.getState().stage).toBe("offseasonDraft");
  });
});
