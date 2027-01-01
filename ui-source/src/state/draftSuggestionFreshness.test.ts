import { beforeEach, describe, expect, it } from "vitest";

import { bestAvailable } from "./rules.ts";
import { useStore } from "./store.ts";

/**
 * The draft room computes its suggested pick once per store state (a `useMemo`
 * keyed on the state object `useStore()` hands it). That is only sound if every
 * way the league can change replaces that object: otherwise a pick, an
 * autopick sweep, a trade, a signing or a server snapshot would leave a stale
 * suggestion on screen. These pin it for each kind of update, and that the
 * suggestion after a pick is the board's next best, not the player just taken.
 */
const changed = (before: object): boolean => useStore.getState() !== before;

describe("draft suggestion freshness", () => {
  // each test starts from a fresh league, not the previous test's finished draft
  beforeEach(() => useStore.setState(useStore.getInitialState(), true));

  it("every kind of league update hands out a new state object; no update keeps it", () => {
    const st = useStore.getState();
    st.pickTeam(st.viewerGmId, "GB");
    useStore.getState().startDraft("fantasy");

    // nothing happened: the same object, so the memo is reused (this is the saving)
    const idle = useStore.getState();
    expect(useStore.getState()).toBe(idle);

    // a human pick (which also sweeps the CPU turns up to the next human one)
    let prev = useStore.getState();
    const first = bestAvailable(prev)!;
    useStore.getState().makePick(first);
    expect(changed(prev)).toBe(true);

    // an autopick sweep
    prev = useStore.getState();
    useStore.getState().autopickRemaining();
    expect(changed(prev)).toBe(true);

    // a signing / trade is an immer producer over players or rosters
    prev = useStore.getState();
    useStore.setState((d) => {
      const p = Object.values(d.players).find((x) => !x.retired)!;
      p.overall = Math.max(40, p.overall - 1);
    });
    expect(changed(prev)).toBe(true);

    // an online snapshot is a shallow merge of whole top-level keys
    prev = useStore.getState();
    useStore.setState({ players: { ...prev.players } } as never);
    expect(changed(prev)).toBe(true);
    prev = useStore.getState();
    useStore.setState({ draft: { ...prev.draft! } } as never);
    expect(changed(prev)).toBe(true);
  });

  it("after the viewer's pick, the next suggestion is the board's next best, not the player just taken", () => {
    const st = useStore.getState();
    st.pickTeam(st.viewerGmId, "GB");
    useStore.getState().startDraft("fantasy");
    const before = useStore.getState();
    const d0 = before.draft!;
    expect(d0.pickOrder[d0.currentPickIndex]).toBe("GB");

    const first = bestAvailable(before)!;
    useStore.getState().makePick(first);

    const after = useStore.getState();
    const d1 = after.draft!;
    expect(d1.results.some((r) => r.selectedId === first)).toBe(true);
    expect(d1.pickOrder[d1.currentPickIndex]).toBe("GB"); // the CPU turns were swept to my next one
    const second = bestAvailable(after)!;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(d1.results.some((r) => r.selectedId === second)).toBe(false);
    // and it is exactly what a fresh read of the new state says (what the memo returns for it)
    expect(bestAvailable(useStore.getState())).toBe(second);
  });

  it("a rookie draft refreshes the same way", () => {
    const st = useStore.getState();
    st.pickTeam(st.viewerGmId, "GB");
    useStore.getState().startDraft("rookie");
    const before = useStore.getState();
    const d0 = before.draft!;
    expect(d0.mode).toBe("rookie");
    const first = bestAvailable(before)!;
    expect(first).toBeTruthy();
    useStore.getState().makePick(first);
    const after = useStore.getState();
    expect(after).not.toBe(before);
    expect(after.draft!.results.some((r) => r.selectedId === first)).toBe(true);
    const d1 = after.draft!;
    if (d1.currentPickIndex < d1.pickOrder.length) {
      expect(bestAvailable(after)).not.toBe(first);
    }
  });
});
