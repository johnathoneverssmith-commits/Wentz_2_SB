import { describe, expect, it } from "vitest";
import { realPlayerNames } from "@/sim/MockSimulationService";
import pool from "@/data/pool-2026.json";
import { UNIVERSE_HINT } from "./universe.ts";

/**
 * What the shipped real-player pool is, pinned so the wording that describes it (UNIVERSE_HINT, How It Works) cannot
 * drift from the data. The file carries no season or as-of field: this is the evidence behind "2025-season snapshot".
 * If the pool is ever refreshed, this fails on purpose: update the wording in the same change.
 */
type P = { name: string; nfl_team: string; years_pro: number };
const players = ((pool as { players?: P[] }).players ?? (pool as unknown as P[]));
const by = (n: string) => players.find((p) => p.name === n);

describe("the shipped real-player pool is a 2025-season snapshot", () => {
  it("has the 2025 rookie class at zero years and no 2026 draftees", () => {
    for (const n of ["Cam Ward", "Ashton Jeanty", "Jaxson Dart", "Travis Hunter"]) expect(by(n)?.years_pro, n).toBe(0);
    for (const n of ["Fernando Mendoza", "Jeremiyah Love", "Arch Manning"]) expect(by(n), n).toBeUndefined();
  });
  it("reflects moves made by August 2025 (for example Micah Parsons on Green Bay)", () => {
    expect(by("Micah Parsons")?.nfl_team).toBe("GB");
  });
  it("is described to players as a 2025 snapshot, with invented depth", () => {
    expect(realPlayerNames().length).toBe(players.length);
    expect(UNIVERSE_HINT.legacy).toMatch(/2025-season/);
    expect(UNIVERSE_HINT.legacy).toMatch(/not a live roster feed/);
  });
});
