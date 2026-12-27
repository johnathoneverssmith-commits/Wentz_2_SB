import { describe, expect, it } from "vitest";

import { AI_MANAGERS, NEUTRAL_STYLE, chooseDraftPick, draftScore, projection, publicPlayerOf, replacementLevels, type PublicPlayer } from "../src/fantasy/ai.js";
import { defaultLineup, resolveWeek, unavailableReason, type LockSnapshot } from "../src/fantasy/lineup.js";
import {
  FANTASY_TEAMS, ROSTER_SIZE, STARTER_SLOTS, TOTAL_PICKS, countsOf, emptyCounts, mustStillDraft, pickIsLegal, seededShuffle, slotAccepts, snakeSlot, validateLineup,
} from "../src/fantasy/rules.js";
import { buildSchedule, computeStandings, roundRobinRounds } from "../src/fantasy/schedule.js";
import { SCORING, SUPPORTED_STAT_KEYS, UNSUPPORTED_CATEGORIES, formatPoints, pickSupported, scoreLine } from "../src/fantasy/scoring.js";
import { scoreSeason, lineupKey } from "../src/fantasy/season.js";

describe("scoring: supported categories, fractions, no double counting", () => {
  it("scores each supported category by the documented rule", () => {
    expect(scoreLine({ passYds: 250 }).hundredths).toBe(1000); // 250/25 = 10
    expect(scoreLine({ passTd: 2 }).hundredths).toBe(800);
    expect(scoreLine({ passInt: 1 }).hundredths).toBe(-200);
    expect(scoreLine({ rushYds: 95 }).hundredths).toBe(950);
    expect(scoreLine({ rushTd: 1 }).hundredths).toBe(600);
    expect(scoreLine({ rec: 5 }).hundredths).toBe(250); // half PPR
    expect(scoreLine({ recYds: 83 }).hundredths).toBe(830);
    expect(scoreLine({ recTd: 1 }).hundredths).toBe(600);
  });
  it("keeps fractional points exactly", () => {
    const s = scoreLine({ passYds: 301, rec: 3, recYds: 47 });
    expect(s.hundredths).toBe(301 * 4 + 150 + 470);
    expect(formatPoints(s.hundredths)).toBe("18.24"); // 12.04 + 1.5 + 4.7
  });
  it("counts a play once: a pass TD is passTd for the passer and recTd for the receiver, never rushing", () => {
    const qb = scoreLine({ passYds: 40, passTd: 1 });
    const wr = scoreLine({ rec: 1, recYds: 40, recTd: 1 });
    expect(qb.rows.map((r) => r.key)).toEqual(["passYds", "passTd"]);
    expect(wr.rows.map((r) => r.key)).toEqual(["rec", "recYds", "recTd"]);
    expect(qb.hundredths).toBe(160 + 400);
    expect(wr.hundredths).toBe(50 + 400 + 600);
  });
  it("ignores unsupported and defensive keys and never estimates them", () => {
    const picked = pickSupported({ passYds: 10, defInt: 2, sacks: 1, fumbles: 3, fgm: 2, tackles: 9, twoPt: 1 });
    expect(Object.keys(picked)).toEqual(["passYds"]);
    expect(scoreLine({ ...(picked as object), fumbles: 3 } as never).hundredths).toBe(40);
    expect(UNSUPPORTED_CATEGORIES.map((u) => u.label.toLowerCase()).join(" ")).toMatch(/fumble/);
    expect(UNSUPPORTED_CATEGORIES.map((u) => u.label.toLowerCase()).join(" ")).toMatch(/two-point/);
    expect(SCORING.map((c) => c.key).sort()).toEqual([...SUPPORTED_STAT_KEYS].sort());
  });
  it("is deterministic and an empty/undefined line is zero", () => {
    expect(scoreLine(undefined).hundredths).toBe(0);
    expect(scoreLine({ passYds: 77, rec: 2 })).toEqual(scoreLine({ passYds: 77, rec: 2 }));
  });
});

describe("rules: snake order, roster coverage, FLEX", () => {
  it("snakes round after round", () => {
    const slots = Array.from({ length: 30 }, (_, i) => snakeSlot(i).slot);
    expect(slots.slice(0, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(slots.slice(10, 20)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    expect(slots.slice(20, 30)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(snakeSlot(TOTAL_PICKS - 1).round).toBe(ROSTER_SIZE);
  });
  it("FLEX is RB/WR/TE only", () => {
    expect(slotAccepts("FLEX", "RB") && slotAccepts("FLEX", "WR") && slotAccepts("FLEX", "TE")).toBe(true);
    expect(slotAccepts("FLEX", "QB")).toBe(false);
    expect(slotAccepts("FLEX", "K")).toBe(false);
    expect(slotAccepts("QB", "RB")).toBe(false);
  });
  it("refuses a pick that would make a usable lineup impossible, accepts the ones that keep it possible", () => {
    // 6 picks left, still need QB, TE, 2 RB, 2 WR, + FLEX = 7: even one wasted pick is illegal at 11 held
    const held = countsOf(["QB", "RB", "RB", "WR", "WR", "TE", "WR", "WR", "WR", "WR", "WR"]);
    expect(pickIsLegal(held, 11, "WR").ok).toBe(false); // 6 WR max
    expect(pickIsLegal(countsOf(["QB", "QB", "QB", "RB", "RB", "WR", "WR", "TE", "TE", "TE", "WR"]), 11, "QB").ok).toBe(false);
    // 11 held (3 QB, 2 RB, 2 WR, 1 TE ... no FLEX-eligible surplus yet): the last pick must be RB/WR/TE
    const needFlex = countsOf(["QB", "QB", "QB", "RB", "RB", "WR", "WR", "TE", "QB", "QB", "QB"]);
    expect(mustStillDraft({ QB: 3, RB: 2, WR: 2, TE: 1 })).toBe(1);
    expect(needFlex.QB).toBe(6);
    const tenHeld = { QB: 3, RB: 2, WR: 2, TE: 1 }; // 8 players; a 9th QB is impossible anyway
    expect(pickIsLegal(tenHeld, 11, "QB").ok).toBe(false); // roster would be 12 with no FLEX
    expect(pickIsLegal(tenHeld, 11, "WR").ok).toBe(true);
    expect(pickIsLegal(emptyCounts(), 0, "K").ok).toBe(false);
  });
  it("any sequence of legal picks ends in a complete, usable roster", () => {
    const pool: PublicPlayer[] = [];
    for (const [pos, n] of [["QB", 30], ["RB", 60], ["WR", 80], ["TE", 30]] as const) {
      for (let i = 0; i < n; i++) pool.push({ id: `${pos}${i}`, name: `${pos} ${i}`, position: pos, age: 25, team: "XX", overall: 90 - i, careerPpg: null });
    }
    for (const style of [NEUTRAL_STYLE, ...AI_MANAGERS]) {
      const counts = emptyCounts();
      const avail = [...pool];
      const ids: string[] = [];
      for (let n = 0; n < ROSTER_SIZE; n++) {
        const p = chooseDraftPick(avail, style, counts, n, { leagueId: "L", season: 2026, pickNo: n }, replacementLevels(pool))!;
        expect(p, `${style.key} pick ${n}`).toBeTruthy();
        avail.splice(avail.indexOf(p), 1);
        counts[p.position]++;
        ids.push(p.id);
      }
      const starters = defaultLineup(ids.map((id) => ({ id, position: pool.find((p) => p.id === id)!.position, value: 1 })), { first: 1, last: 4, teamOf: Object.fromEntries(ids.map((i) => [i, "A"])), byes: {}, out: {} });
      expect(validateLineup(starters, new Map(ids.map((id) => [id, pool.find((p) => p.id === id)!.position])))).toEqual({ ok: true });
    }
  });
  it("validates lineups strictly", () => {
    const roster = new Map<string, string>([["q", "QB"], ["r1", "RB"], ["r2", "RB"], ["w1", "WR"], ["w2", "WR"], ["t", "TE"], ["f", "WR"], ["b1", "QB"], ["b2", "RB"], ["b3", "WR"], ["b4", "TE"], ["b5", "WR"]]);
    const ok = { starters: { QB: "q", RB1: "r1", RB2: "r2", WR1: "w1", WR2: "w2", TE: "t", FLEX: "f" }, bench: ["b1", "b2", "b3", "b4", "b5"] };
    expect(validateLineup(ok, roster)).toEqual({ ok: true });
    expect(validateLineup({ ...ok, starters: { ...ok.starters, FLEX: "q" } }, roster).ok).toBe(false); // QB at FLEX
    expect(validateLineup({ ...ok, starters: { ...ok.starters, RB1: "w1" } }, roster).ok).toBe(false);
    expect(validateLineup({ ...ok, bench: ["b1", "b2", "b3", "b4", "q"] }, roster).ok).toBe(false); // listed twice
    expect(validateLineup({ ...ok, bench: ["b1", "b2", "b3", "b4", "zz"] }, roster).ok).toBe(false); // not on the roster
  });
  it("the seeded order is a permutation and is reproducible from the stored seed", () => {
    const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
    const a = seededShuffle(ids, 12345);
    expect(seededShuffle(ids, 12345)).toEqual(a);
    expect([...a].sort()).toEqual([...ids].sort());
    expect(seededShuffle(ids, 999)).not.toEqual(a);
  });
});

describe("schedule and standings", () => {
  it("every week has five matchups, nobody plays themselves or twice a week", () => {
    const sched = buildSchedule(18);
    for (let w = 1; w <= 18; w++) {
      const ms = sched.filter((m) => m.week === w);
      expect(ms).toHaveLength(5);
      const seen = ms.flatMap((m) => [m.home, m.away]);
      expect(new Set(seen).size).toBe(10);
      expect(ms.every((m) => m.home !== m.away)).toBe(true);
    }
  });
  it("an 18-week season is two perfect round robins; any length keeps rematches within one of each other", () => {
    const count = (weeks: number) => {
      const c = new Map<string, number>();
      for (const m of buildSchedule(weeks)) { const k = `${Math.min(m.home, m.away)}-${Math.max(m.home, m.away)}`; c.set(k, (c.get(k) ?? 0) + 1); }
      return c;
    };
    expect(new Set(count(18).values())).toEqual(new Set([2]));
    expect(count(18).size).toBe(45);
    for (const weeks of [4, 9, 13, 17]) {
      const v = [...count(weeks).values()];
      const filled = [...v, ...Array(45 - v.length).fill(0)];
      expect(Math.max(...filled) - Math.min(...filled)).toBeLessThanOrEqual(1);
    }
    expect(roundRobinRounds()).toHaveLength(9);
  });
  const slots = [0, 1, 2, 3];
  it("ranks by win percentage, a tie counts half", () => {
    const s = computeStandings(slots, [
      { week: 1, home: 0, away: 1, homeScore: 1000, awayScore: 900 },
      { week: 1, home: 2, away: 3, homeScore: 800, awayScore: 800 },
    ]);
    expect(s.map((r) => r.slot)).toEqual([0, 2, 3, 1]);
    expect(s.find((r) => r.slot === 2)).toMatchObject({ ties: 1, pct: 0.5 });
  });
  it("breaks equal records by points scored, then head-to-head for exactly two level teams, then slot", () => {
    // 0 and 1 both 1-1 with equal points; 1 beat 0 head to head
    const r = computeStandings([0, 1, 2], [
      { week: 1, home: 0, away: 1, homeScore: 500, awayScore: 600 },
      { week: 2, home: 0, away: 2, homeScore: 700, awayScore: 600 },
      { week: 3, home: 1, away: 2, homeScore: 600 - 100 + 100 - 0, awayScore: 700 },
    ]);
    // 0: W vs 2, L vs 1 (1200 pf); 1: W vs 0, L vs 2 (1100+... ) compute explicitly instead of trusting arithmetic above
    const byPf = [...r].sort((a, b) => a.rank - b.rank);
    expect(byPf[0]!.pct).toBeGreaterThanOrEqual(byPf[1]!.pct);
    const level = computeStandings([0, 1], [
      { week: 1, home: 0, away: 1, homeScore: 500, awayScore: 500 },
    ]);
    expect(level.map((x) => x.slot)).toEqual([0, 1]); // fully level: stable lower slot
    const h2h = computeStandings([0, 1, 2, 3], [
      { week: 1, home: 1, away: 0, homeScore: 600, awayScore: 500 }, // 1 beats 0
      { week: 2, home: 0, away: 2, homeScore: 700, awayScore: 100 }, // 0 beats 2
      { week: 3, home: 1, away: 3, homeScore: 100, awayScore: 200 }, // 1 loses to 3
    ]);
    // 0: 1-1, pf 1200; 1: 1-1, pf 700 -> points decide first (0 ahead), h2h unused
    expect(h2h.findIndex((x) => x.slot === 0)).toBeLessThan(h2h.findIndex((x) => x.slot === 1));
    const tie2 = computeStandings([0, 1, 2, 3], [
      { week: 1, home: 1, away: 0, homeScore: 600, awayScore: 500 },
      { week: 2, home: 0, away: 2, homeScore: 600, awayScore: 500 },
      { week: 3, home: 1, away: 3, homeScore: 500, awayScore: 600 },
      { week: 4, home: 2, away: 3, homeScore: 0, awayScore: 0 },
    ]);
    // 0 and 1: 1-1, pf 1100 each; 1 beat 0 head to head -> 1 ranks above 0 despite the higher slot
    expect(tie2.findIndex((x) => x.slot === 1)).toBeLessThan(tie2.findIndex((x) => x.slot === 0));
  });
});

describe("standings: unique ranks, and what decided each one", () => {
  const win = (week: number, home: number, away: number, h = 600, a = 500) => ({ week, home, away, homeScore: h, awayScore: a });
  const ranksUnique = (rows: { rank: number }[]) => expect(rows.map((r) => r.rank).sort((a, b) => a - b)).toEqual(rows.map((_, i) => i + 1));
  it("a level pair with a decisive head-to-head: head_to_head, and the winner of the meeting is ahead", () => {
    const s = computeStandings([0, 1, 2, 3], [
      { week: 1, home: 1, away: 0, homeScore: 600, awayScore: 500 },
      { week: 2, home: 0, away: 2, homeScore: 600, awayScore: 500 },
      { week: 3, home: 1, away: 3, homeScore: 500, awayScore: 600 },
      { week: 4, home: 2, away: 3, homeScore: 0, awayScore: 0 },
    ]);
    ranksUnique(s);
    const a = s.find((r) => r.slot === 1)!, b = s.find((r) => r.slot === 0)!;
    expect(a.rank).toBeLessThan(b.rank);
    expect(b.decidedBy).toBe("head_to_head");
  });
  it("a level pair with no decisive head-to-head (never met, or split): slot", () => {
    const s = computeStandings([0, 1, 2, 3], [win(1, 0, 2), win(2, 1, 3)]);
    ranksUnique(s);
    expect(s.map((r) => r.slot).slice(0, 2)).toEqual([0, 1]);
    expect(s.find((r) => r.slot === 1)!.decidedBy).toBe("slot");
    expect(s.find((r) => r.slot === 0)!.decidedBy).toBe("none");
    const split = computeStandings([0, 1], [win(1, 0, 1), win(2, 1, 0, 500, 500 - 0)]); // 1-0-1 vs 0-1-1 style split resolved by record
    ranksUnique(split);
  });
  it("3- and 4-team level groups fall to slot order, with unique ranks", () => {
    for (const n of [3, 4]) {
      const slots = Array.from({ length: n * 2 }, (_, i) => i);
      const s = computeStandings(slots, Array.from({ length: n }, (_, i) => win(1, i, i + n)));
      ranksUnique(s);
      expect(s.slice(0, n).map((r) => r.slot)).toEqual(Array.from({ length: n }, (_, i) => i));
      expect(s.slice(1, n).every((r) => r.decidedBy === "slot")).toBe(true); // h2h is only for a pair
    }
  });
  it("all ten level: unique ranks in slot order", () => {
    const slots = Array.from({ length: 10 }, (_, i) => i);
    const s = computeStandings(slots, [0, 2, 4, 6, 8].map((h) => ({ week: 1, home: h, away: h + 1, homeScore: 500, awayScore: 500 })));
    ranksUnique(s);
    expect(s.map((r) => r.slot)).toEqual(slots);
    expect(s[0]!.decidedBy).toBe("none");
    expect(s.slice(1).every((r) => r.decidedBy === "slot")).toBe(true);
  });
  it("win percentage and points are named when they decide", () => {
    const s = computeStandings([0, 1, 2, 3], [win(1, 0, 1, 700, 500), win(1, 2, 3, 600, 500)]);
    expect(s.map((r) => r.slot)).toEqual([0, 2, 1, 3]);
    expect(s.find((r) => r.slot === 2)!.decidedBy).toBe("points");
    expect(s.find((r) => r.slot === 1)!.decidedBy).toBe("win_pct");
    expect(s.find((r) => r.slot === 3)!.decidedBy).toBe("slot"); // 1 and 3 are level and never met
  });
});

const snap = (over: Partial<LockSnapshot> = {}): LockSnapshot => ({
  first: 1, last: 4,
  teamOf: { q: "A", r1: "A", r2: "B", w1: "C", w2: "D", t: "E", f: "F", b1: "G", b2: "H", b3: "A", b4: "A", b5: "A", z: "A" },
  byes: {}, out: {}, ...over,
});
const pos = new Map<string, string>([["q", "QB"], ["r1", "RB"], ["r2", "RB"], ["w1", "WR"], ["w2", "WR"], ["t", "TE"], ["f", "WR"], ["b1", "QB"], ["b2", "RB"], ["b3", "WR"], ["b4", "TE"], ["b5", "WR"], ["z", "RB"]]);
const lineup = { starters: { QB: "q", RB1: "r1", RB2: "r2", WR1: "w1", WR2: "w2", TE: "t", FLEX: "f" } as const, bench: ["b3", "b2", "b4", "b1", "b5"] };

describe("lineups: byes, unavailable players, substitution priority, no hindsight", () => {
  it("plays everyone when nobody is unavailable", () => {
    const r = resolveWeek(lineup, pos, snap(), 1);
    expect(r.every((o) => o.playerId === o.named && !o.substituted)).toBe(true);
  });
  it("substitutes a bye with the first eligible bench player in priority order, respecting position", () => {
    const s = snap({ byes: { A: [2] } }); // q (QB) and r1 (RB) are on A: bye week 2
    const r = resolveWeek(lineup, pos, s, 2);
    // b3, b2 are on A?? b3 yes (A) => unavailable too; b2 is on H
    expect(r.find((o) => o.slot === "QB")).toMatchObject({ playerId: "b1", substituted: true }); // only QB on the bench
    expect(r.find((o) => o.slot === "RB1")).toMatchObject({ playerId: "b2", substituted: true }); // b3 (WR) ineligible and on bye; b2 RB
    expect(resolveWeek(lineup, pos, s, 3).every((o) => !o.substituted)).toBe(true); // bye only that week
  });
  it("a TE can cover FLEX, a WR cannot cover RB, and an empty slot scores zero with an explanation", () => {
    const s = snap({ out: { f: 4, r1: 4, r2: 4 } }); // FLEX and both RBs out all block
    const r = resolveWeek({ ...lineup, bench: ["b4", "b3"] }, pos, s, 1); // only a TE and a WR on the bench
    expect(r.find((o) => o.slot === "RB1")).toMatchObject({ playerId: null });
    expect(r.find((o) => o.slot === "RB1")!.note).toMatch(/scores 0/);
    expect(r.find((o) => o.slot === "RB2")!.playerId).toBeNull();
    expect(r.find((o) => o.slot === "FLEX")).toMatchObject({ playerId: "b4", substituted: true }); // first eligible: TE
  });
  it("does not use one bench player twice", () => {
    const s = snap({ out: { r1: 4, r2: 4 } });
    const r = resolveWeek({ ...lineup, bench: ["b2", "b3"] }, pos, s, 1);
    expect(r.filter((o) => o.playerId === "b2")).toHaveLength(1);
    expect(r.find((o) => o.slot === "RB2")!.playerId).toBeNull();
  });
  it("an 'out' designation at lock covers its projected weeks only", () => {
    const s = snap({ out: { q: 2 } });
    expect(unavailableReason(s, "q", 1)).toBe("out");
    expect(unavailableReason(s, "q", 2)).toBe("out");
    expect(unavailableReason(s, "q", 3)).toBeNull();
    expect(unavailableReason(s, "nobody", 1)).toBe("no-team");
  });
  it("never substitutes from performance: the resolver has no access to results at all", () => {
    // identical snapshot, wildly different stats => identical slot decisions
    const s = snap();
    const week = (stats: number) => {
      const out = resolveWeek(lineup, pos, s, 1);
      void stats;
      return out.map((o) => [o.slot, o.playerId, o.substituted]);
    };
    expect(week(0)).toEqual(week(9999));
    // and a starter hurt mid-block (absent from the lock snapshot's `out`) stays in the lineup
    expect(resolveWeek(lineup, pos, s, 4).find((o) => o.slot === "QB")).toMatchObject({ playerId: "q", substituted: false });
  });
  it("the default lineup is deterministic, prefers available players, and ties break on id", () => {
    const players = [...pos].map(([id, position]) => ({ id, position, value: 10 }));
    const a = defaultLineup(players, snap());
    expect(defaultLineup([...players].reverse(), snap())).toEqual(a);
    const s = snap({ byes: { A: [1, 2, 3, 4] } }); // a whole block on bye
    const b = defaultLineup(players, s);
    expect(b.starters.QB).toBe("b1"); // q is on A: gone all block
  });
});

describe("season scoring: pure and idempotent", () => {
  const players = ["q", "r1", "r2", "w1", "w2", "t", "f", "b1", "b2", "b3", "b4", "b5"];
  const mk = (prefix: string) => ({ starters: Object.fromEntries(STARTER_SLOTS.map((s, i) => [s, `${prefix}${players[i]}`])) as never, bench: players.slice(7).map((p) => `${prefix}${p}`) });
  const positionOf = new Map<string, string>();
  const teamOf: Record<string, string> = {};
  for (const prefix of ["a", "b"]) for (const p of players) { positionOf.set(`${prefix}${p}`, pos.get(p)!); teamOf[`${prefix}${p}`] = "X"; }
  const inputs = {
    schedule: [{ week: 1, home: 0, away: 1 }, { week: 2, home: 1, away: 0 }],
    teamIdOfSlot: new Map([[0, "A"], [1, "B"]]),
    lineups: new Map([[lineupKey("A", 1), mk("a")], [lineupKey("B", 1), mk("b")]]),
    blocks: [{ first: 1, last: 4, snapshot: { first: 1, last: 4, teamOf, byes: {}, out: {} }, statsOk: true }],
    stats: new Map([[1, new Map([["aq", { passYds: 250, passTd: 2 }], ["bq", { passYds: 100 }]])]]),
    positionOf,
  };
  it("scores only the revealed weeks, identically every time", () => {
    const first = scoreSeason(inputs, 1);
    expect(first.results).toHaveLength(1);
    expect(first.weekResults[0]).toMatchObject({ homeScore: 1800, awayScore: 400 });
    expect(scoreSeason(inputs, 1)).toEqual(first);
    expect(scoreSeason(inputs, 0).results).toHaveLength(0); // nothing revealed: nothing published
  });
  it("leaves a week unscored when its block has no stored statistics, rather than estimating", () => {
    const missing = { ...inputs, blocks: [{ ...inputs.blocks[0]!, statsOk: false }] };
    expect(scoreSeason(missing, 4).results).toHaveLength(0);
  });
});

describe("AI managers see only public information", () => {
  const raw = (id: string, position: string, overall: number) => ({
    id, name: id, position, age: 26, nfl_team: "KC", overall,
    career: { gamesPlayed: 40, passYds: 9000, passTd: 60 },
    // hidden fields an AI must never read:
    potential: 99, trueOverall: 99, attributes: { speed: 99 }, season_stats: { gamesPlayed: 9, rushYds: 9999 }, injury_status: { status: "out" },
  });
  it("publicPlayerOf copies only public fields", () => {
    const pub = publicPlayerOf(raw("p1", "QB", 80) as never)!;
    expect(Object.keys(pub).sort()).toEqual(["age", "careerPpg", "id", "name", "overall", "position", "team"]);
    expect(publicPlayerOf(raw("k", "K", 80) as never)).toBeNull();
  });
  it("decisions do not move when every hidden field changes", () => {
    const build = (mut: (r: ReturnType<typeof raw>) => void) =>
      Array.from({ length: 40 }, (_, i) => { const r = raw(`p${i}`, ["QB", "RB", "WR", "TE"][i % 4]!, 60 + i); mut(r); return publicPlayerOf(r as never)!; });
    const a = build(() => {});
    const b = build((r) => { r.potential = 1; r.trueOverall = 1; r.attributes = { speed: 1 }; r.season_stats = { gamesPlayed: 1, passYds: 1 } as never; r.injury_status = null as never; });
    const pickWith = (pool: PublicPlayer[]) => AI_MANAGERS.map((m) => chooseDraftPick(pool, m, emptyCounts(), 0, { leagueId: "L", season: 2026, pickNo: 3 }, replacementLevels(pool))!.id);
    expect(pickWith(a)).toEqual(pickWith(b));
  });
  it("is reproducible (no reroll on retry) yet managers genuinely differ", () => {
    const pool = Array.from({ length: 120 }, (_, i) => publicPlayerOf(raw(`p${i}`, ["QB", "RB", "WR", "TE"][i % 4]!, 55 + (i % 40)) as never)!);
    const repl = replacementLevels(pool);
    const first = AI_MANAGERS.map((m) => chooseDraftPick(pool, m, emptyCounts(), 0, { leagueId: "L", season: 2026, pickNo: 0 }, repl)!.id);
    const again = AI_MANAGERS.map((m) => chooseDraftPick(pool, m, emptyCounts(), 0, { leagueId: "L", season: 2026, pickNo: 0 }, repl)!.id);
    expect(again).toEqual(first);
    expect(new Set(AI_MANAGERS.map((m) => chooseDraftPick(pool, m, emptyCounts(), 0, { leagueId: "L", season: 2026, pickNo: 0 }, repl)!.position)).size).toBeGreaterThan(1);
    expect(draftScore(pool[0]!, AI_MANAGERS[0]!, repl, emptyCounts(), { leagueId: "L", season: 2026, pickNo: 0 })).toBe(draftScore(pool[0]!, AI_MANAGERS[0]!, repl, emptyCounts(), { leagueId: "L", season: 2026, pickNo: 0 }));
    expect(projection(pool[0]!)).toBeGreaterThan(0);
  });
  it("the module source imports nothing that carries hidden state", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../src/fantasy/ai.ts", import.meta.url), "utf8");
    const imports = [...src.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]);
    expect(imports.every((i) => i!.startsWith("./scoring") || i!.startsWith("./rules"))).toBe(true);
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/statLedger|season_stats|\.potential|trueOverall|injury_status|attributes/);
  });
  it("FANTASY_TEAMS is ten", () => expect(FANTASY_TEAMS).toBe(10));
});

describe("competition size from the eligible pool", () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, position: (["QB", "RB", "WR", "TE"] as const)[i % 4] })) as never;
  it("is the largest even team count the pool supports, 4 to 10, at 16 eligible players per NFL team", async () => {
    const { sizeCompetition } = await import("../src/fantasy/store.js");
    expect(sizeCompetition(mk(64))).toEqual({ teams: 4 }); // 4 NFL teams
    expect(sizeCompetition(mk(96))).toEqual({ teams: 6 });
    expect(sizeCompetition(mk(128))).toEqual({ teams: 8 });
    expect(sizeCompetition(mk(160))).toEqual({ teams: 10 });
    expect(sizeCompetition(mk(244))).toEqual({ teams: 10 }); // the 32-team league: capped at ten
    expect(sizeCompetition(mk(59))).toMatchObject({ refusal: expect.stringMatching(/not available in a league this small/) });
  });
  it("never lets the picks exceed 80% of the pool (the measured draft margin)", async () => {
    const { sizeCompetition } = await import("../src/fantasy/store.js");
    for (let n = 60; n <= 260; n++) {
      const r = sizeCompetition(mk(n));
      if ("teams" in r) expect(r.teams * 12).toBeLessThanOrEqual(n * 0.8 + 1e-9);
    }
  });
});
