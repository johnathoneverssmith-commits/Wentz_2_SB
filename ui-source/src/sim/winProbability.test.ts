import { describe, expect, it } from "vitest";

import { winChance, winProbability } from "./win-probability.ts";

/**
 * The measured curve, checked against the measurement: home-team win rates by
 * rating gap from the engine on a fantasy-drafted league (the buckets with at
 * least eight matchups of 160 games), not the fit's own output.
 */
const MEASURED: Readonly<Record<number, ReadonlyArray<readonly [gap: number, actualPct: number]>>> = {
  1: [[0, 48.5], [1, 53.1], [2, 56.2], [3, 62.0]],
  1.5: [[0, 50.8], [1, 53.1], [2, 57.6], [3, 60.6]],
  2: [[0, 50.7], [1, 52.4], [2, 61.5], [3, 62.7]],
};

describe("win probability", () => {
  it("is close to what the engine did at every talent setting", () => {
    for (const [talent, rows] of Object.entries(MEASURED)) {
      for (const [gap, actual] of rows) {
        expect(Math.abs(winProbability(75 + gap, 75, "home", Number(talent)) - actual)).toBeLessThan(7);
      }
    }
  });

  it("does not call a four-point favourite a near certainty", () => {
    expect(winProbability(85, 81, "home", 1.5)).toBeLessThan(75);
    expect(winProbability(78, 75, "neutral", 2)).toBeGreaterThan(winProbability(78, 75, "neutral", 1));
  });

  it("gives an even matchup an even chance — the engine has no home field", () => {
    // 49.7% measured over 7,980 games; the old formula claimed 54%
    expect(winProbability(80, 80)).toBe(50);
    expect(winProbability(68, 68)).toBe(50);
  });

  it("is symmetric: one team's chance is the other's, inverted", () => {
    for (let gap = -12; gap <= 12; gap += 3) {
      expect(winProbability(75 + gap, 75) + winProbability(75, 75 + gap)).toBe(100);
    }
  });

  it("rises with the gap and never leaves 1–99", () => {
    let prev = 0;
    for (let gap = -40; gap <= 40; gap += 1) {
      const p = winProbability(75 + gap, 75);
      expect(p).toBeGreaterThanOrEqual(prev);
      expect(p).toBeGreaterThanOrEqual(1);
      expect(p).toBeLessThanOrEqual(99);
      prev = p;
    }
  });

  it("stops extrapolating past the gaps that were measured", () => {
    // beyond ±12 the logistic keeps climbing and the data doesn't, so a
    // 25-point mismatch reads the same as an 18-point one rather than 99%
    expect(winProbability(75 + 18, 75)).toBe(winProbability(75 + 40, 75));
    expect(winProbability(75 - 18, 75)).toBe(winProbability(75 - 40, 75));
  });

  it("says nothing useful rather than crashing on a number that isn't one", () => {
    expect(winProbability(NaN, 75)).toBe(50);
    expect(winProbability(75, undefined as unknown as number)).toBe(50);
  });

  it("leaves the fallback simulator's results on the curve they were always drawn from", () => {
    expect(winChance(85, 75, "neutral")).toBe(0.99);
    expect(winChance(80, 80, "home")).toBe(0.54);
  });
});

/**
 * The venue.
 *
 * The engine gives the home team a real advantage now (OQ-10), fitted so it
 * wins 54% of games against an even opponent — the league's own rate over
 * 2018-2025. These check that the display agrees with the simulator, and that
 * asking about a matchup from both ends gives two answers that add up.
 */
describe("home field", () => {
  it("makes an even matchup at home about a 54% proposition", () => {
    expect(winProbability(76, 76, "home")).toBe(54);
    expect(winProbability(76, 76, "away")).toBe(46);
  });

  it("is worth nothing at a neutral site — which the Super Bowl is", () => {
    expect(winProbability(76, 76, "neutral")).toBe(50);
    // the same two-point favourite, three ways round
    expect(winProbability(78, 76, "neutral")).toBeLessThan(winProbability(78, 76, "home"));
    expect(winProbability(78, 76, "neutral")).toBeGreaterThan(winProbability(78, 76, "away"));
  });

  it("gives two views of one game that add to 100", () => {
    for (let gap = -10; gap <= 10; gap += 5) {
      expect(
        winProbability(75 + gap, 75, "home") + winProbability(75, 75 + gap, "away"),
      ).toBe(100);
    }
  });

  it("is worth more than a rating point", () => {
    // 0.1611 of log-odds against a slope of about 0.11 a point
    expect(winProbability(75, 76, "home")).toBeGreaterThan(50);
    expect(winProbability(75, 78, "home")).toBeLessThan(50);
  });
});
