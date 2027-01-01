import { beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";
import { extensionAsk } from "@/state/contracts.ts";

import { decideContractMove, type Actor } from "../src/decide.js";

/**
 * An extension arrives as a raw JSON object (`field(ctx, "move", "object")`), so every number in it is whatever the client
 * sent. The ruling has to refuse the ones that mean nothing, and must never change a contract when it does.
 */
let state: LeagueState;
let alice: Actor;

beforeEach(() => {
  state = createLeague(101, DEFAULT_CONFIG);
  fillRosterGaps(state);
  recomputeTeamRatings(state);
  const code = Object.keys(state.teams)[0]!;
  alice = { userId: "u1", leagueId: "l", teamCode: code, gmId: "gm_you" };
  state.gms[0]!.teamCode = code;
});

const target = () => {
  const p = Object.values(state.players).find((x) => x.nfl_team === alice.teamCode && !x.retired && !x.free_agent && x.contract)!;
  // outside the contract window an extension is only open to end a holdout
  p.holdout = alice.teamCode;
  return p;
};

describe("extension inputs", () => {
  const bad: [string, (ask: ReturnType<typeof extensionAsk>) => Record<string, unknown>][] = [
    ["fractional years", (a) => ({ years: 2.5, baseSalary: a.baseSalary, guaranteed: a.guaranteed })],
    ["huge years", (a) => ({ years: 1e9, baseSalary: a.baseSalary, guaranteed: a.guaranteed })],
    ["six years", (a) => ({ years: 6, baseSalary: a.baseSalary, guaranteed: a.guaranteed })],
    ["NaN-ish string salary", (a) => ({ years: a.years, baseSalary: "abc", guaranteed: a.guaranteed })],
    ["numeric string years", (a) => ({ years: String(a.years), baseSalary: a.baseSalary, guaranteed: a.guaranteed })],
    ["null salary", (a) => ({ years: a.years, baseSalary: null, guaranteed: a.guaranteed * 10 })],
    ["negative salary, huge guarantee", (a) => ({ years: a.years, baseSalary: -50, guaranteed: 1e6 })],
    ["negative guarantee", (a) => ({ years: a.years, baseSalary: a.baseSalary * 3, guaranteed: -10 })],
    ["salary far above any deal", (a) => ({ years: a.years, baseSalary: 1e9, guaranteed: a.guaranteed })],
    ["Infinity-sized salary", (a) => ({ years: a.years, baseSalary: 1e308 * 10, guaranteed: 0 })],
    ["unknown move kind", (a) => ({ kind: "bogus", years: a.years, baseSalary: a.baseSalary, guaranteed: a.guaranteed })],
  ];
  for (const [name, make] of bad) {
    it(`refuses ${name} and leaves the contract alone`, () => {
      const p = target();
      const before = JSON.stringify(p.contract);
      const move = { kind: "extend", ...make(extensionAsk(p)) } as never;
      expect(() => decideContractMove(state, alice, p.id, move)).toThrow();
      expect(JSON.stringify(p.contract)).toBe(before);
    });
  }

  it("still accepts the player's own ask", () => {
    const p = target();
    const a = extensionAsk(p);
    p.contract!.cap_hit_by_year = [p.contract!.cap_hit_by_year[0] ?? 1];
    p.contract!.years_remaining = 1;
    expect(() => decideContractMove(state, alice, p.id, { kind: "extend", ...a })).not.toThrow();
  });
});
