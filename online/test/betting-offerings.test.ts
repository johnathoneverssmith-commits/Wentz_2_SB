import { describe, expect, it } from "vitest";

import { DRAFT_ROUNDS, afterTurn, draftOrder, isComplete, onTheClock, type DraftCursor } from "../src/betting/draftRules.js";
import { PARLAYS_PER_TIER, TIERS, buildOfferings, type Candidate } from "../src/betting/offerings.js";
import { offeringKey } from "../src/betting/draftRules.js";

/** A synthetic window: `games` games, four selections each (a moneyline pair and a total pair), probabilities spread widely. */
function candidates(games: number, seed = 1): Candidate[] {
  let x = seed;
  const rnd = () => ((x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const out: Candidate[] = [];
  for (let i = 0; i < games; i++) {
    const home = `H${i}`;
    const away = `A${i}`;
    const game = `1:${home}:${away}`;
    const gm = { week: 1, home, away };
    const ph = 0.15 + rnd() * 0.7;
    const mk = (kind: "moneyline" | "total", side: "home" | "away" | "over" | "under", p: number, line?: number) => {
      const leg = { kind, game: gm, side, ...(line !== undefined ? { line } : {}), oddsX100: 200, affects: [home, away], text: `${kind} ${side}` };
      out.push({ req: { kind, game, side }, key: offeringKey(leg), game, market: `${kind}|${game}`, p, future: false, leg });
    };
    mk("moneyline", "home", ph);
    mk("moneyline", "away", 1 - ph);
    mk("total", "over", 0.48 + rnd() * 0.04, 41.5);
    mk("total", "under", 0.48 + rnd() * 0.04, 41.5);
  }
  return out;
}

describe("the fixed board: exactly participants x 3, divided equally across 75 / 50 / 25", () => {
  it.each([1, 2, 3, 4, 6, 8, 12])("%i participants -> %i offerings, N per tier, unique ids and selections", (n) => {
    const board = buildOfferings(candidates(40), n, `lg|w1`);
    expect(board).toHaveLength(n * 3);
    for (const t of TIERS) expect(board.filter((o) => o.tier === t)).toHaveLength(n);
    expect(new Set(board.map((o) => o.id)).size).toBe(board.length);
    const keys = board.flatMap((o) => o.reqs.map((r) => JSON.stringify(r)));
    expect(new Set(keys).size).toBe(keys.length); // no selection appears twice, not even as a parlay leg and a single
  });

  it("each tier sits near its probability, and the tiers are ordered", () => {
    const board = buildOfferings(candidates(60), 6, "lg|w1");
    const mean = (t: number) => board.filter((o) => o.tier === t).reduce((s, o) => s + o.p, 0) / 6;
    expect(Math.abs(mean(75) - 0.75)).toBeLessThan(0.08);
    expect(Math.abs(mean(50) - 0.5)).toBeLessThan(0.08);
    expect(Math.abs(mean(25) - 0.25)).toBeLessThan(0.08);
    expect(mean(75)).toBeGreaterThan(mean(50));
    expect(mean(50)).toBeGreaterThan(mean(25));
  });

  it("is deterministic in its inputs and differs by seed", () => {
    const a = buildOfferings(candidates(30), 4, "s1");
    expect(buildOfferings(candidates(30), 4, "s1")).toEqual(a);
    // the seed only breaks ties: with every selection equally near, a different seed picks different ones
    const tied = candidates(30).map((c) => ({ ...c, p: 0.5 }));
    expect(buildOfferings(tied, 4, "s1").map((o) => o.reqs)).not.toEqual(buildOfferings(tied, 4, "s2").map((o) => o.reqs));
  });

  it("a predetermined parlay is ONE offering of two legs in different games; its legs are not offerings of their own", () => {
    const board = buildOfferings(candidates(40), 3, "lg|w1");
    const parlays = board.filter((o) => o.type === "parlay");
    expect(parlays.length).toBeGreaterThan(0);
    expect(parlays.length).toBeLessThanOrEqual(PARLAYS_PER_TIER * TIERS.length);
    for (const p of parlays) {
      expect(p.reqs).toHaveLength(2);
      expect(new Set(p.reqs.map((r) => r.game)).size).toBe(2);
    }
    const legKeys = new Set(parlays.flatMap((p) => p.reqs.map((r) => JSON.stringify(r))));
    for (const o of board.filter((x) => x.type !== "parlay")) expect(legKeys.has(JSON.stringify(o.reqs[0]))).toBe(false);
    // counting: the board is still exactly 3N, the parlays are among them
    expect(board).toHaveLength(9);
  });

  it("parlays can be switched off, and a lone participant gets singles only", () => {
    expect(buildOfferings(candidates(30), 3, "x", { parlays: false, futures: false }).some((o) => o.type === "parlay")).toBe(false);
    expect(buildOfferings(candidates(30), 1, "x").some((o) => o.type === "parlay")).toBe(false);
  });

  it("prefers selections every participant may take: a board is not spent on offerings some participant is barred from", () => {
    const all = candidates(40);
    const barred = (c: Candidate) => c.game?.startsWith("1:H1:") || c.game?.startsWith("1:H2:") || false; // two games some participant cannot take
    const board = buildOfferings(all, 4, "s", { parlays: true, futures: false, takeableByAll: (c) => !barred(c) });
    const used = board.flatMap((o) => o.reqs.map((r) => r.game));
    expect(used.some((g) => g?.startsWith("1:H1:") || g?.startsWith("1:H2:"))).toBe(false);
    expect(board).toHaveLength(12);
  });

  it("a thin window offers what it has and never repeats a selection", () => {
    const board = buildOfferings(candidates(2), 5, "x");
    expect(board.length).toBeLessThanOrEqual(8);
    expect(new Set(board.flatMap((o) => o.reqs.map((r) => JSON.stringify(r)))).size).toBe(board.flatMap((o) => o.reqs).length);
  });
});

describe("the order: random first window, then worst disclosed betting record first, snake rounds", () => {
  const users = ["u1", "u2", "u3", "u4"];
  it("a season's first window is a seeded shuffle that does not depend on anything but the league and window", () => {
    const a = draftOrder(users, "L", "2026:reg:w1", null);
    expect(draftOrder([...users].reverse(), "L", "2026:reg:w1", null)).toEqual(a);
    expect([...a].sort()).toEqual(users);
    const others = new Set(["A", "B", "C", "D", "E", "F"].map((l) => draftOrder(users, l, "2026:reg:w1", null).join()));
    expect(others.size).toBeGreaterThan(1);
  });
  it("later windows go worst record first; ties keep the seeded order; nobody is skipped", () => {
    const records = new Map([["u1", 120], ["u2", -80], ["u3", 0], ["u4", -80]]);
    const o = draftOrder(users, "L", "2026:reg:w5", records);
    expect(o[3]).toBe("u1");
    expect(o[2]).toBe("u3");
    expect(new Set(o.slice(0, 2))).toEqual(new Set(["u2", "u4"]));
    expect(o.slice(0, 2)).toEqual(draftOrder(users, "L", "2026:reg:w5", new Map()).filter((u) => u === "u2" || u === "u4"));
  });
  it("a participant with no disclosed record counts as zero", () => {
    expect(draftOrder(users, "L", "w", new Map([["u1", -5]]))[0]).toBe("u1");
    expect(draftOrder(users, "L", "w", new Map([["u1", 5]]))[3]).toBe("u1");
  });
});

describe("turns: three picks each, snake, and a pass skips every remaining turn", () => {
  const start = (order: string[]): DraftCursor => ({ order, turn: 0, round: 1, done: [], picks: {} });
  const seq = (cur: DraftCursor, acts: ("pick" | "pass")[]): string[] => {
    const who: string[] = [];
    for (const a of acts) {
      const at = onTheClock(cur);
      if (!at) break;
      who.push(at.user);
      cur = afterTurn(cur, a);
    }
    return who;
  };
  it("snakes: 1,2,3 then 3,2,1 then 1,2,3", () => {
    expect(seq(start(["a", "b", "c"]), Array(9).fill("pick"))).toEqual(["a", "b", "c", "c", "b", "a", "a", "b", "c"]);
  });
  it("is over after N x 3 picks", () => {
    let cur = start(["a", "b"]);
    for (let i = 0; i < 2 * DRAFT_ROUNDS; i++) cur = afterTurn(cur, "pick");
    expect(isComplete(cur)).toBe(true);
  });
  it("a pass skips ALL the passer's remaining turns; the others carry on without waiting for them", () => {
    let cur = start(["a", "b", "c"]);
    cur = afterTurn(cur, "pick"); // a
    cur = afterTurn(cur, "pass"); // b passes (round 1)
    cur = afterTurn(cur, "pick"); // c
    expect(seq(cur, Array(20).fill("pick")).includes("b")).toBe(false);
    expect(isComplete(cur)).toBe(false);
  });
  it("is complete as soon as everyone has passed or used their picks", () => {
    let cur = start(["a", "b"]);
    cur = afterTurn(cur, "pass");
    cur = afterTurn(cur, "pass");
    expect(isComplete(cur)).toBe(true);
    expect(isComplete(start(["a"]), true)).toBe(true); // an exhausted board ends it too
  });
});
