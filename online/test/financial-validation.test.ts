import { beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { beginFreeAgencyEvent, onTheClock } from "@/state/freeAgencyEvent.ts";
import { extensionAsk } from "@/state/contracts.ts";
import { toPracticeSquad } from "@/state/practiceSquad.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";

import { ActionError } from "../src/db.js";
import { decideContractMove, decideFreeAgencyTurn, decidePlaceBid, type Actor } from "../src/decide.js";

/**
 * Every place a client can put a number on a contract: the value is checked before it is stored or used in arithmetic,
 * and a refusal leaves the league exactly as it was. (`contract-input-validation.test.ts` covers the extension's
 * existing cases; this file is the rest of the financial surface plus the extension's magnitude and combination rules.)
 */
const actorFor = (teamCode: string): Actor => ({ userId: teamCode, leagueId: "l", teamCode, gmId: teamCode });

describe("free-agency offers (fa-turn)", () => {
  let s: LeagueState;
  let me: Actor;
  let fa: string;
  beforeEach(() => {
    s = createLeague(1471, { ...DEFAULT_CONFIG, humanGmCount: 1 });
    fillRosterGaps(s);
    s.gms[0]!.teamCode = "KC";
    s.gms[0]!.isHuman = true;
    s.stage = "freeAgency";
    beginFreeAgencyEvent(s);
    // let the CPU teams ahead of KC take their turns by passing as them
    let guard = 0;
    while (onTheClock(s) !== "KC" && guard++ < 40) decideFreeAgencyTurn(s, actorFor(onTheClock(s)!), { pass: true });
    me = actorFor("KC");
    fa = Object.values(s.players).find((p) => p.free_agent && !p.retired)!.id;
  });

  const offers: [string, unknown, unknown][] = [
    ["NaN salary", NaN, 2],
    ["Infinity salary", Infinity, 2],
    ["negative salary", -5, 2],
    ["negative zero salary", -0, 2],
    ["zero salary", 0, 2],
    ["salary that rounds to nothing", 0.04, 2],
    ["huge salary", 1e308, 2],
    ["string salary", "5", 2],
    ["boolean salary", true, 2],
    ["array salary", [5], 2],
    ["null salary", null, 2],
    ["fractional years", 5, 2.5],
    ["zero years", 5, 0],
    ["negative years", 5, -1],
    ["six years", 5, 6],
    ["huge years", 5, 1e9],
    ["Infinity years", 5, Infinity],
    ["NaN years", 5, NaN],
    ["string years", 5, "2"],
    ["boolean years", 5, true],
    ["null years", 5, null],
    ["undefined years", 5, undefined],
  ];
  for (const [name, salary, years] of offers) {
    it(`refuses ${name} and leaves the turn and offers alone`, () => {
      const before = JSON.stringify([s.freeAgencyEvent!.offers, s.freeAgencyEvent!.turnIndex]);
      expect(() => decideFreeAgencyTurn(s, me, { playerId: fa, salary: salary as number, years: years as number })).toThrow(ActionError);
      expect(JSON.stringify([s.freeAgencyEvent!.offers, s.freeAgencyEvent!.turnIndex])).toBe(before);
    });
  }

  it("still takes an ordinary offer", () => {
    expect(() => decideFreeAgencyTurn(s, me, { playerId: fa, salary: 5, years: 2 })).not.toThrow();
  });
});

describe("coaching bids (placeBid)", () => {
  it("refuses a malformed offer before it is stored", () => {
    const s = createLeague(1472, DEFAULT_CONFIG);
    const hire = { subject: "coaches", mode: "main", day: 1, bids: {}, signed: [] } as never as NonNullable<LeagueState["coachingHire"]>;
    s.coachingHire = hire;
    const me = actorFor("KC");
    const bad: Record<string, unknown>[] = [
      { baseSalary: NaN, signingBonus: 0, years: 2, guaranteed: 0 },
      { baseSalary: 5, signingBonus: Infinity, years: 2, guaranteed: 0 },
      { baseSalary: 5, signingBonus: -1, years: 2, guaranteed: 0 },
      { baseSalary: 5, signingBonus: 0, years: 2.5, guaranteed: 0 },
      { baseSalary: 5, signingBonus: 0, years: 99, guaranteed: 0 },
      { baseSalary: 5, signingBonus: 0, years: 2, guaranteed: -1 },
      { baseSalary: "5", signingBonus: 0, years: 2, guaranteed: 0 },
      { baseSalary: 1e308, signingBonus: 1e308, years: 5, guaranteed: 0 },
    ];
    for (const offer of bad) {
      expect(() => decidePlaceBid(s, me, "coaches", "c1", offer as never), JSON.stringify(offer)).toThrow(ActionError);
      expect(hire.bids).toEqual({});
    }
  });
});

describe("contract moves", () => {
  let state: LeagueState;
  let alice: Actor;
  beforeEach(() => {
    state = createLeague(101, DEFAULT_CONFIG);
    fillRosterGaps(state);
    recomputeTeamRatings(state);
    const code = Object.keys(state.teams)[0]!;
    alice = actorFor(code);
    state.gms[0]!.teamCode = code;
  });
  // outside the contract window an extension is only open to end a holdout, so this player is holding out
  const mine = () => {
    const p = Object.values(state.players).find((x) => x.nfl_team === alice.teamCode && !x.retired && !x.free_agent && x.contract)!;
    p.holdout = alice.teamCode;
    return p;
  };

  it("refuses a guarantee larger than the deal can hold, even when salary is tiny", () => {
    const p = mine();
    const a = extensionAsk(p);
    const before = JSON.stringify(p.contract);
    // nothing but a gigantic guarantee: previously `salary*years + guarantee` made any salary look generous
    for (const g of [1e300, a.baseSalary * a.years * 1000]) {
      expect(() => decideContractMove(state, alice, p.id, { kind: "extend", baseSalary: 0.5, years: a.years, guaranteed: g })).toThrow(ActionError);
    }
    expect(JSON.stringify(p.contract)).toBe(before);
  });

  it("refuses combinations whose sums overflow", () => {
    const p = mine();
    const before = JSON.stringify(p.contract);
    for (const move of [
      { baseSalary: 1e308, years: 5, guaranteed: 1e308 },
      { baseSalary: 1e308, years: 5, guaranteed: 0 },
      { baseSalary: Number.MAX_VALUE, years: 2, guaranteed: Number.MAX_VALUE },
    ]) {
      expect(() => decideContractMove(state, alice, p.id, { kind: "extend", ...move })).toThrow(ActionError);
    }
    expect(JSON.stringify(p.contract)).toBe(before);
  });

  it("refuses -0 and a salary above the biggest deal in the game", () => {
    const p = mine();
    const a = extensionAsk(p);
    expect(() => decideContractMove(state, alice, p.id, { kind: "extend", baseSalary: -0, years: a.years, guaranteed: 0 })).toThrow(ActionError);
    expect(() => decideContractMove(state, alice, p.id, { kind: "extend", baseSalary: 500, years: 1, guaranteed: 0 })).toThrow(ActionError);
  });

  it("a practice-squad player's extension is held to his club's cap, not waved through", () => {
    const p = mine();
    const code = alice.teamCode;
    p.years_pro = 1;
    p.contract!.cap_hit_by_year = [0.9];
    p.contract!.years_remaining = 1;
    p.contract!.total_value = 0.9;
    expect(toPracticeSquad(state, p).ok).toBe(true);
    // the team is made to be full to the cap, so any real salary does not fit next year
    state.teams[code]!.cap.total = 1;
    const before = JSON.stringify(p.contract);
    expect(() => decideContractMove(state, alice, p.id, { kind: "extend", baseSalary: 30, years: 5, guaranteed: 150 })).toThrow(ActionError);
    expect(JSON.stringify(p.contract)).toBe(before);
  });

  it("a guarantee the deal can hold still extends (the ask itself)", () => {
    const p = mine();
    p.contract!.years_remaining = 1;
    p.contract!.cap_hit_by_year = [p.contract!.cap_hit_by_year[0] ?? 1];
    expect(() => decideContractMove(state, alice, p.id, { kind: "extend", ...extensionAsk(p) })).not.toThrow();
  });
});
