import { describe, expect, it } from "vitest";

import { keyStops } from "./keyPlays";
import type { Step } from "./Gamecast";

const play = (over: object = {}): Step =>
  ({ type: "play", k: 0, j: 0, quarter: 1, p: { call: "run", outcome: "", touchdown: false, turnover: false, scoreAfter: [0, 0], injuries: [], ...over } }) as unknown as Step;
const snap = { type: "presnap", k: 0, quarter: 1 } as Step;

describe("the plays a key-plays replay stops at", () => {
  it("keeps every score, turnover and ranked moment, and always the last play", () => {
    const steps = [snap, play(), play({ scoreAfter: [7, 0] }), play({ scoreAfter: [7, 0], turnover: true }), play({ scoreAfter: [7, 0] }), play({ scoreAfter: [7, 2] }), play({ scoreAfter: [7, 2] }), play({ scoreAfter: [7, 2] })];
    expect(keyStops(steps, [0], [])).toEqual([3, 4, 6, 8]);
    // the first play of the first drive is position 2
    expect(keyStops(steps, [0], [{ drive: 0, play: 0 }])).toEqual([2, 3, 4, 6, 8]);
  });

  it("reads scores off the plays in a save with no running score", () => {
    const old = (o: object = {}) => play({ scoreAfter: undefined, ...o });
    expect(keyStops([snap, old(), old({ touchdown: true }), old({ call: "field_goal", outcome: "made" }), old({ call: "field_goal", outcome: "missed" }), old()], [0], [])).toEqual([3, 4, 6]);
  });

  it("has nowhere to stop in an empty broadcast", () => {
    expect(keyStops([], [], [])).toEqual([]);
  });
});
