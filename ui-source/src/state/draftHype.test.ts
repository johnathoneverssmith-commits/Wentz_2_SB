import { describe, expect, it } from "vitest";

import { MockSimulationService } from "@/sim/MockSimulationService";

import { classLean, draftHype, HYPE_HEADLINE } from "./draftHype";

const sim = new MockSimulationService();
const classes = Array.from({ length: 120 }, (_, i) => sim.generateDraftClass(i + 1, 2027));

describe("the draft headline", () => {
  it("is the same every time and never reads a true rating", () => {
    const c = classes[0]!;
    const masked = c.map((p) => ({ ...p, trueOverall: 0 }));
    const shuffled = c.map((p, i) => ({ ...p, trueOverall: c[c.length - 1 - i]!.trueOverall }));
    expect(draftHype(masked, 5, 2027)).toBe(draftHype(c, 5, 2027));
    expect(draftHype(shuffled, 5, 2027)).toBe(draftHype(c, 5, 2027));
    expect(HYPE_HEADLINE[draftHype(c, 5, 2027)!]).toMatch(/^Projected to be/);
  });

  it("varies from class to class, and is sometimes wrong about the board", () => {
    const calls = classes.map((c, i) => draftHype(c, i, 2027)!);
    expect(new Set(calls).size).toBeGreaterThan(5);
    const lean = classes.map((c) => Object.entries(classLean(c)).sort((a, b) => b[1] - a[1])[0]!);
    const clear = lean.map((l, i) => ({ l, call: calls[i]! })).filter((x) => x.l[1] > 1);
    const right = clear.filter((x) => x.call === x.l[0]).length / clear.length;
    // more often than chance, and not always
    expect(right).toBeGreaterThan(0.3);
    expect(right).toBeLessThan(0.9);
  });

  it("says nothing about an empty class", () => {
    expect(draftHype([], 1, 2027)).toBeNull();
  });
});
