import { describe, expect, it } from "vitest";

import { useStore } from "./store.ts";
import { beginTradeDeadline, pendingFor, runCpuTurns } from "./tradeDeadline.ts";
import { pruneSelection } from "./tradeSelection.ts";

/**
 * "You are capped at 1 trade per season": the deadline form kept what had just
 * been traded ticked, those rows were no longer listed, and every later offer
 * was refused as already moved.
 */
describe("two trades in a row at the deadline", () => {
  it("leaves nothing of the first ticked, and the second goes through", () => {
    const s0 = useStore.getState();
    s0.pickTeam(s0.viewerGmId, "GB");
    useStore.setState((s) => {
      for (const g of s.gms) if (g.id !== s.viewerGmId) g.isHuman = false;
      // a roster to trade from
      const free = Object.values(s.players);
      let i = 0;
      for (const code of Object.keys(s.teams)) for (let n = 0; n < 20; n++) free[i++]!.nfl_team = code;
      for (const p of free.slice(0, i)) p.free_agent = false;
      s.stage = "tradeDeadline";
      beginTradeDeadline(s);
      runCpuTurns(s);
    });

    const roster = (team: string) =>
      Object.values(useStore.getState().players)
        .filter((p) => p.nfl_team === team && !p.retired && !p.free_agent && p.position !== "QB")
        .sort((a, b) => b.overall - a.overall);

    /** What the screen holds: ticked ids, pruned whenever the league changes. */
    let give: string[] = [];
    let get: string[] = [];
    const trade = (): { partner: string; sent: string[] } => {
      const s = useStore.getState();
      while (pendingFor(useStore.getState(), "GB") !== "propose") {
        expect(useStore.getState().deadlineTurn({ kind: "deny" }).ok).toBe(true);
      }
      // a partner who takes two good players for one poor one
      for (const partner of Object.keys(s.teams).filter((c) => c !== "GB")) {
        const sent = roster("GB").slice(0, 2).map((p) => p.id);
        const back = roster(partner).at(-1)!.id;
        give = [...give, ...sent];
        get = [...get, back];
        const res = useStore.getState().deadlineTurn({ kind: "propose", toTeam: partner, give, get });
        expect(res).toEqual({ ok: true });
        const after = useStore.getState();
        const accepted = after.players[back]!.nfl_team === "GB";
        give = pruneSelection(after, "GB", give);
        get = pruneSelection(after, partner, get);
        if (accepted) return { partner, sent };
        give = [];
        get = [];
        if (after.tradeDeadline!.done) break;
        while (pendingFor(useStore.getState(), "GB") !== "propose") {
          expect(useStore.getState().deadlineTurn({ kind: "deny" }).ok).toBe(true);
        }
      }
      throw new Error("no partner accepted");
    };

    const first = trade();
    expect(give).toEqual([]);
    expect(get).toEqual([]);
    const second = trade();
    expect(give).toEqual([]);
    expect(get).toEqual([]);
    expect(second.sent.some((id) => first.sent.includes(id))).toBe(false);
    const made = useStore.getState().tradeDeadline!.resolved.filter((r) => r.outcome === "accepted" && r.fromTeam === "GB");
    expect(made).toHaveLength(2);
  });
});
