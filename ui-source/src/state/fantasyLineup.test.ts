import { describe, expect, it } from "vitest";

import { ACCEPTS, SLOT_ORDER, isCompleteLineup, moveOnBench, placeInSlot, type EditableLineup } from "./fantasyLineup";

const pos = new Map<string, string>(Object.entries({ q: "QB", r1: "RB", r2: "RB", w1: "WR", w2: "WR", t: "TE", f: "WR", b1: "QB", b2: "RB", b3: "WR", b4: "TE", b5: "WR" }));
const base: EditableLineup = { starters: { QB: "q", RB1: "r1", RB2: "r2", WR1: "w1", WR2: "w2", TE: "t", FLEX: "f" }, bench: ["b1", "b2", "b3", "b4", "b5"] };

describe("fantasy lineup editing (pure; the server re-validates every save)", () => {
  it("a complete lineup covers all twelve players exactly once", () => {
    expect(isCompleteLineup(base, 12)).toBe(true);
    expect(isCompleteLineup({ ...base, bench: ["b1", "b2", "b3", "b4", "q"] }, 12)).toBe(false);
    expect(SLOT_ORDER).toHaveLength(7);
  });
  it("FLEX accepts RB/WR/TE and never a QB", () => {
    expect(ACCEPTS.FLEX).toEqual(["RB", "WR", "TE"]);
    expect(placeInSlot(base, pos, "FLEX", "b1")).toBe(base); // a QB is refused: unchanged
  });
  it("swapping a starter with a bench player keeps the bench position of the one displaced", () => {
    const next = placeInSlot(base, pos, "RB1", "b2");
    expect(next.starters.RB1).toBe("b2");
    expect(next.bench).toEqual(["b1", "r1", "b3", "b4", "b5"]);
    expect(isCompleteLineup(next, 12)).toBe(true);
  });
  it("moving a starter into another slot swaps them when both are eligible, else benches the displaced one", () => {
    const swapped = placeInSlot(base, pos, "RB1", "r2");
    expect(swapped.starters).toMatchObject({ RB1: "r2", RB2: "r1" });
    const toFlex = placeInSlot(base, pos, "FLEX", "t"); // TE (TE slot) -> FLEX; the old FLEX WR cannot play TE
    expect(toFlex.starters.FLEX).toBe("t");
    expect(toFlex.starters.TE).toBeUndefined();
    expect(toFlex.bench).toContain("f");
    expect(isCompleteLineup(toFlex, 12)).toBe(false); // TE is empty: the save button stays off
  });
  it("reorders the bench and stops at the ends", () => {
    expect(moveOnBench(base, 1, -1).bench.slice(0, 2)).toEqual(["b2", "b1"]);
    expect(moveOnBench(base, 0, -1)).toBe(base);
    expect(moveOnBench(base, 4, 1)).toBe(base);
  });
});
