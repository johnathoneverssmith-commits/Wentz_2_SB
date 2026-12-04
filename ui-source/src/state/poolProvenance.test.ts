import { describe, expect, it } from "vitest";
import pool from "@/data/pool-2026.json";
import { UNIVERSE_HINT } from "./universe.ts";

/**
 * What can be checked about the shipped real-player pool, and what the wording claims about it.
 *
 * The file has no season or as-of field and no snapshot date, so none is asserted here. The first block is dataset
 * facts that can be read straight from the file. The second is the limit on what player-facing wording may claim.
 * If the pool is refreshed, the first block is expected to fail: review the wording in the same change.
 */
type P = { name: string; nfl_team: string; years_pro: number; free_agent?: boolean };
const players = (pool as { players?: P[] }).players ?? (pool as unknown as P[]);
const by = (n: string) => players.find((p) => p.name === n);

describe("confirmed facts about the shipped pool", () => {
  it("is a full league's worth of players", () => {
    expect(players.length).toBeGreaterThan(1900);
  });
  it("carries no season or as-of metadata", () => {
    expect(Array.isArray(pool)).toBe(true); // a bare list: nothing in the file says when it was taken
    expect(players.some((p) => "season" in p || "as_of" in p)).toBe(false);
  });
  it("includes the 2025 rookie class (zero years in the league)", () => {
    for (const n of ["Cam Ward", "Ashton Jeanty", "Jaxson Dart", "Travis Hunter"]) expect(by(n)?.years_pro, n).toBe(0);
  });
  it("does not include the 2026 draft class", () => {
    for (const n of ["Fernando Mendoza", "Jeremiyah Love", "Arch Manning"]) expect(by(n), n).toBeUndefined();
  });
  it("contains a move made in August 2025 (Micah Parsons on Green Bay)", () => {
    expect(by("Micah Parsons")?.nfl_team).toBe("GB");
  });
});

describe("what the wording may claim", () => {
  it("names 2025 and does not call the roster current, live or up to date", () => {
    const text = UNIVERSE_HINT.legacy;
    expect(text).toMatch(/2025/);
    expect(text).not.toMatch(/\b(current|up[- ]to[- ]date|latest|live)\b(?!\s+roster feed)/i);
  });
  it("tells players that generated depth fills short rosters", () => {
    expect(UNIVERSE_HINT.legacy).toMatch(/depth/i);
  });
});
