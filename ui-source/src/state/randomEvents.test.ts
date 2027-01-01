import { describe, expect, it } from "vitest";

import type { EventCheckpoint, LeagueState, Player, RandomEvent, SeasonOutcome } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, capUsedOf, recomputeTeamRatings } from "./seed.ts";
import { bestOfferFor, expectedSalary, scoreOffer, type Offer } from "./freeAgencyValues.ts";
import { offerScore } from "./rules.ts";
import { marketScale } from "./capEconomy.ts";
import { nextYearCommitments } from "./contracts.ts";
import { capUsed as reconciliationCapUsed, reconciliationIssues } from "./reconciliation.ts";
import { aiSecurity, syncAiGms } from "./aiGms.ts";
import { jobSecurity, securityOfTenure } from "./hotSeat.ts";
import { seasonShape } from "./leagueFormat.ts";
import {
  applyEvent,
  applyRatingDeltas,
  checkpointOnEntry,
  checkpointRolled,
  eventAbsentIds,
  eventAppealFor,
  eventCapPendingFor,
  eventCapReliefFor,
  eventRatingDeltas,
  eventRatingsOfGame,
  EVENT_CHECKPOINTS,
  firstWeekAfter,
  REPUTATION_LIMIT,
  reputationOf,
  reputationPoints,
  RETURN_WEEKS,
  eventFrequencyOf,
  eventsUnavailableNotice,
  rollCheckpointEvents,
  rolloverRandomEvents,
  runCheckpointOnEntry,
  SETBACK_WEEKS,
  squadForGame,
  turnEventCapYear,
} from "./randomEvents.ts";

/** Random events, engine layer (docs/random_events_design.md). */

function fixture(frequency: "off" | "low" | "medium" | "high" = "medium", seed = 4242): LeagueState {
  const s = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: 2, eventFrequency: frequency });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  s.gms[1]!.teamCode = "BUF";
  s.gms[1]!.isHuman = true;
  return s;
}

function all(s: LeagueState) {
  return EVENT_CHECKPOINTS.map((cp) => rollCheckpointEvents(s, cp));
}

/** A hand-made event, for the effects that are easier to pin down than to wait for. */
function ev(s: LeagueState, over: Partial<RandomEvent> & Pick<RandomEvent, "category" | "sign" | "amount">): RandomEvent {
  return {
    id: over.id ?? `${s.season}|${over.checkpoint ?? "preseason"}|KC|${Math.random()}`,
    season: s.season,
    checkpoint: "preseason",
    teamCode: "KC",
    slot: 2,
    tier: "minor",
    variant: 0,
    ...over,
  };
}

const kc = (s: LeagueState, position?: string): Player[] =>
  Object.values(s.players).filter((p) => p.nfl_team === "KC" && !p.retired && !p.free_agent && (!position || p.position === position));

function season(n: number, wins = 8): SeasonOutcome {
  return { season: 2020 + n, gmId: "g", teamCode: "KC", madePlayoffs: false, furthestRound: "none", wonSuperBowl: false, regularSeasonRecord: { wins, losses: 17 - wins, ties: 0 } } as unknown as SeasonOutcome;
}

describe("rolling", () => {
  it("is deterministic: the same league rolls the same events", () => {
    expect(all(fixture())).toEqual(all(fixture()));
  });

  it("never rerolls: a second call, a reload, or a restart returns what was stored and changes nothing", () => {
    const s = fixture();
    const first = rollCheckpointEvents(s, "preseason");
    const snapshot = JSON.stringify(s);
    expect(rollCheckpointEvents(s, "preseason")).toBe(first);
    expect(JSON.stringify(s)).toBe(snapshot);
    // the server restarts and replays the stage entry against the saved state
    const reloaded = JSON.parse(snapshot) as LeagueState;
    rollCheckpointEvents(reloaded, "preseason");
    runCheckpointOnEntry(reloaded, "preseason", "regularSeason");
    expect(JSON.stringify(reloaded)).toBe(snapshot);
  });

  it("does not depend on who acts first: GM order and team order cannot change a roll", () => {
    const a = fixture();
    const b = fixture();
    b.gms.reverse();
    b.teams = Object.fromEntries(Object.entries(b.teams).reverse());
    for (const cp of EVENT_CHECKPOINTS) {
      rollCheckpointEvents(a, cp);
      rollCheckpointEvents(b, cp);
    }
    expect(b.randomEvents!.rolls).toEqual(a.randomEvents!.rolls);
  });

  it("records a checkpoint even when nothing rolled, so a later setting change cannot roll one that has passed", () => {
    const s = fixture("off");
    expect(rollCheckpointEvents(s, "preseason")).toEqual({});
    expect(checkpointRolled(s, s.season, "preseason")).toBe(true);
    s.config.eventFrequency = "high";
    expect(rollCheckpointEvents(s, "preseason")).toEqual({});
    expect(Object.values(rollCheckpointEvents(s, "deadline")).length).toBeGreaterThan(0);
    const t = fixture();
    delete t.config.eventFrequency;
    expect(rollCheckpointEvents(t, "preseason")).toEqual({});
  });

  it("with events off, nothing about the league changes but the record of the checkpoint", () => {
    const a = fixture("off");
    const b = fixture("off");
    all(a);
    const strip = (s: LeagueState) => JSON.stringify({ ...s, randomEvents: undefined });
    expect(strip(a)).toBe(strip(b));
  });

  it("gives each team the count its frequency allows", () => {
    for (const [freq, lo, hi] of [["low", 0, 2], ["medium", 1, 3], ["high", 2, 4]] as const) {
      const s = fixture(freq);
      for (const cp of EVENT_CHECKPOINTS) {
        for (const r of Object.values(rollCheckpointEvents(s, cp))) {
          expect(r.count).toBeGreaterThanOrEqual(lo);
          expect(r.count).toBeLessThanOrEqual(hi);
          expect(r.events.length).toBeLessThanOrEqual(r.count);
          expect(r.countRoll).toBeGreaterThanOrEqual(1);
          expect(r.countRoll).toBeLessThanOrEqual(6);
        }
      }
    }
  });

  it("keeps a rating change out of a team's first event", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const s = fixture("high", seed);
      for (const cp of EVENT_CHECKPOINTS) {
        for (const r of Object.values(rollCheckpointEvents(s, cp))) {
          for (const e of r.events) if (e.slot === 1) expect(e.category).not.toBe("ratings");
        }
      }
    }
  });
});

describe("checkpoints are the stage entries", () => {
  it("maps exactly the three entries, and only them", () => {
    expect(checkpointOnEntry("preseason", "regularSeason")).toBe("preseason");
    expect(checkpointOnEntry("leagueDevelopments", "regularSeason")).toBe("preseason");
    expect(checkpointOnEntry("regularSeason", "tradeDeadline")).toBe("deadline");
    expect(checkpointOnEntry("regularSeason", "playoffs")).toBe("season");
    expect(checkpointOnEntry("midseasonDepthChart", "regularSeason")).toBeNull();
    expect(checkpointOnEntry("tradeDeadline", "tradeDeadline")).toBeNull();
    expect(checkpointOnEntry("playoffs", "playoffs")).toBeNull();
    expect(checkpointOnEntry("playoffs", "endOfSeasonAnnounce")).toBeNull();
  });

  it("rolls through the entry and is idempotent across repeats of it", () => {
    const s = fixture();
    expect(runCheckpointOnEntry(s, "regularSeason", "tradeDeadline")).toBe("deadline");
    const once = JSON.stringify(s.randomEvents);
    runCheckpointOnEntry(s, "regularSeason", "tradeDeadline");
    expect(JSON.stringify(s.randomEvents)).toBe(once);
    expect(runCheckpointOnEntry(s, "regularSeason", "freeAgency")).toBeNull();
  });
});

describe("availability", () => {
  it("draws setbacks and returns in the agreed tiers", () => {
    const seen = { setback: new Set<string>(), back: new Set<string>() };
    for (let seed = 1; seed <= 6; seed++) {
      const s = fixture("high", seed);
      for (const r of all(s).flatMap((x) => Object.values(x))) {
        for (const e of r.events.filter((x) => x.category === "availability")) {
          if (e.sign === -1) {
            const [lo, hi] = SETBACK_WEEKS[e.tier];
            expect(e.weeks).toBeGreaterThanOrEqual(lo);
            expect(e.weeks).toBeLessThanOrEqual(hi);
            seen.setback.add(`${e.tier}:${e.weeks}`);
          } else {
            expect(e.weeks).toBeGreaterThanOrEqual(1);
            expect(e.weeks).toBeLessThanOrEqual(RETURN_WEEKS[e.tier][1]);
            seen.back.add(e.tier);
          }
        }
      }
    }
    // Minor 1 week, Moderate 2-3, Major 4+
    expect([...seen.setback].some((k) => k === "minor:1")).toBe(true);
    expect([...seen.setback].some((k) => k.startsWith("moderate:"))).toBe(true);
    expect([...seen.setback].some((k) => k.startsWith("major:") && Number(k.split(":")[1]) >= 4)).toBe(true);
    expect(SETBACK_WEEKS).toEqual({ minor: [1, 1], moderate: [2, 3], major: [4, 6] });
  });

  it("a one-week setback costs exactly one game, even though the engine only sits players listed 'out'", () => {
    const s = fixture();
    const p = kc(s, "WR")[0]!;
    const from = firstWeekAfter(s, "preseason");
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -1, weeks: 1, playerId: p.id }));
    expect(p.injury_status?.status).toBe("questionable");
    expect(p.injury_status?.weeks_out_est).toEqual([1, 1]);
    const plays = (week: number) => squadForGame(s, kc(s), "REG", week).squad.some((x) => x.id === p.id);
    expect(plays(from)).toBe(false);
    expect(plays(from + 1)).toBe(true);
    // the preseason is over by then, and never carries an event
    expect(eventAbsentIds(s, "PRE", from).size).toBe(0);
  });

  it("a two-week setback covers two games and a four-week one four, across the deadline checkpoint's own weeks", () => {
    const s = fixture();
    const [a, b] = kc(s, "RB");
    const from = firstWeekAfter(s, "deadline");
    applyEvent(s, ev(s, { checkpoint: "deadline", category: "availability", sign: -1, amount: -2, weeks: 2, playerId: a!.id }));
    applyEvent(s, ev(s, { checkpoint: "deadline", category: "availability", sign: -1, amount: -4, weeks: 4, playerId: b!.id }));
    const out = (w: number) => eventAbsentIds(s, "REG", w);
    expect([out(from).has(a!.id), out(from + 1).has(a!.id), out(from + 2).has(a!.id)]).toEqual([true, true, false]);
    expect([out(from + 3).has(b!.id), out(from + 4).has(b!.id)]).toEqual([true, false]);
    expect(out(from - 1).size).toBe(0);
  });

  it("a stripped position still fields its least-hurt man rather than crashing the game", () => {
    const s = fixture();
    const kickers = kc(s, "K");
    for (const k of kickers) applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -1, weeks: 1, playerId: k.id }));
    const squad = squadForGame(s, kc(s), "REG", firstWeekAfter(s, "preseason")).squad;
    expect(squad.some((p) => p.position === "K")).toBe(true);
  });

  it("a bad event never shortens or changes an injury he already has", () => {
    const s = fixture();
    const p = kc(s, "WR")[0]!;
    p.injury_status = { status: "out", weeks_out_est: [5, 6], description: "ankle" };
    const before = JSON.stringify(p.injury_status);
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -2, weeks: 2, playerId: p.id }));
    expect(JSON.stringify(p.injury_status)).toBe(before);
    expect(s.randomEvents!.absences).toHaveLength(0);
    // a longer setback than the injury he has extends it, and keeps what the report called it
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -4, weeks: 4, playerId: kc(s, "RB")[0]!.id }));
    const q = kc(s, "TE")[0]!;
    q.injury_status = { status: "doubtful", weeks_out_est: [2, 2], description: "calf" };
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -3, weeks: 3, playerId: q.id }));
    expect(q.injury_status!.weeks_out_est).toEqual([3, 3]);
    expect(q.injury_status!.description).toBe("calf");
  });

  it("a good event never worsens an injury, and never invents one", () => {
    const s = fixture();
    const p = kc(s, "WR")[0]!;
    p.injury_status = { status: "out", weeks_out_est: [5, 6], description: "ankle" };
    applyEvent(s, ev(s, { category: "availability", sign: 1, amount: 2, weeks: 2, playerId: p.id }));
    expect(p.injury_status!.weeks_out_est![1]).toBe(4);
    applyEvent(s, ev(s, { category: "availability", sign: 1, amount: 99, weeks: 99, playerId: p.id }));
    expect(p.injury_status).toBeNull();
    // a healthy player: nothing to shave, nothing changes
    const q = kc(s, "RB")[0]!;
    applyEvent(s, ev(s, { category: "availability", sign: 1, amount: 2, weeks: 2, playerId: q.id }));
    expect(q.injury_status ?? null).toBeNull();
    expect(s.randomEvents!.absences).toHaveLength(0);
  });

  it("an early return also shaves the event's own absence", () => {
    const s = fixture();
    const p = kc(s, "WR")[0]!;
    const from = firstWeekAfter(s, "preseason");
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -4, weeks: 4, playerId: p.id }));
    applyEvent(s, ev(s, { category: "availability", sign: 1, amount: 3, weeks: 3, playerId: p.id }));
    expect(eventAbsentIds(s, "REG", from).has(p.id)).toBe(true);
    expect(eventAbsentIds(s, "REG", from + 1).has(p.id)).toBe(false);
  });

  it("over many rolled seasons a bad event never leaves a player less hurt, a good one never more", () => {
    for (let seed = 1; seed <= 5; seed++) {
      const s = fixture("high", seed);
      Object.values(s.players).filter((_, i) => i % 6 === 0).forEach((p) => (p.injury_status = { status: "out", weeks_out_est: [4, 6], description: "knee" }));
      const before = new Map(Object.values(s.players).map((p) => [p.id, p.injury_status?.weeks_out_est?.[1] ?? 0]));
      const events = Object.values(rollCheckpointEvents(s, "preseason")).flatMap((r) => r.events).filter((e) => e.category === "availability");
      const byPlayer = new Map<string, RandomEvent[]>();
      for (const e of events) byPlayer.set(e.playerId!, [...(byPlayer.get(e.playerId!) ?? []), e]);
      for (const [id, evs] of byPlayer) {
        const now = s.players[id]!.injury_status?.weeks_out_est?.[1] ?? 0;
        if (evs.every((e) => e.sign === -1)) expect(now).toBeGreaterThanOrEqual(before.get(id)!);
        if (evs.every((e) => e.sign === 1)) expect(now).toBeLessThanOrEqual(before.get(id)!);
      }
    }
  });
});

describe("Hooded Figure", () => {
  const figure = (s: LeagueState, filedUnder: number, target: string, unavailable: { playerId: string; untilWeek: number | null }[] = []) => {
    s.hoodedFigure = {
      losingStreaks: {},
      firstNegativeConsumed: true,
      unavailable,
      encountersBySeason: {
        [filedUnder]: {
          BUF: { teamCode: "BUF", season: filedUnder, thresholds: { tier1: 1, tier2: 2, tier3: 3, tier4: 4 } as never, payment: 5, resolved: true, swindle: false, branch: "negative", tier: 2, outcome: { eventId: "x", publicText: "", targetTeam: target } },
        },
      },
    };
  };

  it("leaves a team the Figure targeted without a bad event, at every checkpoint (bargains are filed the year before)", () => {
    const s = fixture("high");
    figure(s, s.season - 1, "DAL");
    const dal = EVENT_CHECKPOINTS.flatMap((cp) => rollCheckpointEvents(s, cp).DAL!.events);
    expect(dal.length).toBeGreaterThan(0);
    for (const e of dal) expect(e.sign).toBe(1);
    // other teams still get bad ones
    const bad = EVENT_CHECKPOINTS.flatMap((cp) => Object.values(rollCheckpointEvents(s, cp))).filter((r) => r.teamCode !== "DAL").flatMap((r) => r.events).filter((e) => e.sign === -1);
    expect(bad.length).toBeGreaterThan(0);
  });

  it("does not mistake a bargain filed this year's season for a protection on the year being played", () => {
    const s = fixture("high");
    figure(s, s.season, "DAL");
    const bad = EVENT_CHECKPOINTS.flatMap((cp) => rollCheckpointEvents(s, cp).DAL!.events).filter((e) => e.sign === -1);
    expect(bad.length).toBeGreaterThan(0);
  });

  it("never touches a player the Figure has taken, and does once his absence is over", () => {
    const s = fixture("high");
    const roster = kc(s);
    // out all season for half the roster, back after week 3 for the rest
    figure(s, s.season - 1, "DAL", roster.map((p, i) => ({ playerId: p.id, untilWeek: i % 2 ? null : 3 })));
    const permanent = new Set(roster.filter((_, i) => i % 2).map((p) => p.id));
    const targeted = EVENT_CHECKPOINTS.flatMap((cp) => rollCheckpointEvents(s, cp).KC!.events).filter((e) => e.playerId);
    expect(targeted.length).toBeGreaterThan(0);
    for (const e of targeted) expect(permanent.has(e.playerId!)).toBe(false);
    // the preseason checkpoint lands before week 3 ends, so a player out until week 3 is still taken then;
    // the deadline's effects start after it, so by then he is available again
    const preseason = rollCheckpointEvents(s, "preseason").KC!.events.filter((e) => e.playerId);
    const early = new Set(roster.filter((_, i) => i % 2 === 0).map((p) => p.id));
    for (const e of preseason) expect(early.has(e.playerId!)).toBe(false);
  });
});

describe("ratings", () => {
  const rating = (s: LeagueState, playerId: string, amount: number, over: Partial<RandomEvent> = {}) =>
    ev(s, { category: "ratings", sign: amount > 0 ? 1 : -1, amount, playerId, ...over });

  it("shifts a rating only from the week it lands, never in the preseason, and never touches the real rating", () => {
    const s = fixture();
    const p = kc(s, "QB")[0]!;
    const base = p.overall;
    applyEvent(s, rating(s, p.id, 2, { checkpoint: "deadline" }));
    const from = firstWeekAfter(s, "deadline");
    const get = (phase: "PRE" | "REG" | "POST", week: number) => squadForGame(s, kc(s), phase, week).squad.find((x) => x.id === p.id)!;
    expect(get("PRE", from).overall).toBe(base);
    expect(get("REG", from - 1).overall).toBe(base);
    expect(get("REG", from).overall).toBe(Math.min(99, base + 2));
    expect(get("POST", seasonShape(s).regularSeasonWeeks + 2).overall).toBe(Math.min(99, base + 2));
    expect(p.overall).toBe(base);
    // the attributes the engine reads move with it
    const attr = Object.keys(p.attributes)[0]!;
    expect(get("REG", from).attributes[attr]).toBe(Math.min(99, Math.max(1, p.attributes[attr]! + 2)));
  });

  it("expires at the rollover, and clamps to 1-99", () => {
    const s = fixture();
    const p = kc(s, "QB")[0]!;
    applyEvent(s, rating(s, p.id, 3));
    s.season += 1;
    rolloverRandomEvents(s);
    expect(s.randomEvents!.ratingMods).toHaveLength(0);
    expect(eventRatingDeltas(s, "REG", 5).size).toBe(0);
    const star = { ...p, overall: 98 };
    expect(applyRatingDeltas([star], { [star.id]: 3 })[0]!.overall).toBe(99);
    expect(applyRatingDeltas([{ ...p, overall: 2 }], { [p.id]: -3 })[0]!.overall).toBe(1);
  });

  it("halves a repeat on the same player, and the half of a half", () => {
    const s = fixture();
    const p = kc(s, "WR")[0]!;
    applyEvent(s, rating(s, p.id, 2));
    applyEvent(s, rating(s, p.id, 2));
    applyEvent(s, rating(s, p.id, 2));
    expect(s.randomEvents!.ratingMods.map((m) => m.delta)).toEqual([2, 1, 0.5]);
    // a different player is untouched by his repeats
    const q = kc(s, "WR")[1]!;
    applyEvent(s, rating(s, q.id, 2));
    expect(s.randomEvents!.ratingMods.at(-1)!.delta).toBe(2);
    // and a new season starts from full strength
    s.season += 1;
    applyEvent(s, rating(s, p.id, 2));
    expect(s.randomEvents!.ratingMods.at(-1)!.delta).toBe(2);
  });

  it("rounds the net shift half away from zero, so a good and a bad repeat are symmetric", () => {
    const s = fixture();
    const [p, q] = kc(s, "WR");
    applyEvent(s, rating(s, p!.id, 1));
    applyEvent(s, rating(s, p!.id, 1)); // net 1.5
    applyEvent(s, rating(s, q!.id, -1));
    applyEvent(s, rating(s, q!.id, -1)); // net -1.5
    const wk = firstWeekAfter(s, "preseason");
    expect(eventRatingDeltas(s, "REG", wk).get(p!.id)).toBe(2);
    expect(eventRatingDeltas(s, "REG", wk).get(q!.id)).toBe(-2);
    const [r] = kc(s, "TE");
    applyEvent(s, rating(s, r!.id, 1));
    applyEvent(s, rating(s, r!.id, -1)); // net 0.5
    expect(eventRatingDeltas(s, "REG", wk).get(r!.id)).toBe(1);
  });

  it("survives a reload: the same shifts after a save and load", () => {
    const s = fixture();
    const p = kc(s, "WR")[0]!;
    applyEvent(s, rating(s, p.id, 2));
    applyEvent(s, rating(s, p.id, -1));
    const wk = firstWeekAfter(s, "preseason");
    const before = [...eventRatingDeltas(s, "REG", wk)];
    const reloaded = JSON.parse(JSON.stringify(s)) as LeagueState;
    expect([...eventRatingDeltas(reloaded, "REG", wk)]).toEqual(before);
  });

  it("halves a repeat inside an actual roll (a team with two players, many seasons)", () => {
    const s = fixture("high", 77);
    // a team of two: any rating event must land on one of them
    const keep = new Set(kc(s).slice(0, 2).map((p) => p.id));
    for (const p of kc(s)) if (!keep.has(p.id)) p.retired = true;
    let found = false;
    for (let year = 3000; year < 3150 && !found; year++) {
      s.season = year;
      s.randomEvents = undefined;
      for (const p of Object.values(s.players)) p.injury_status = null;
      for (const cp of EVENT_CHECKPOINTS) rollCheckpointEvents(s, cp);
      const mine = s.randomEvents!.ratingMods.filter((m) => keep.has(m.playerId));
      const rolled = EVENT_CHECKPOINTS.flatMap((cp) => s.randomEvents!.rolls[`${year}|${cp}`]!.KC!.events).filter((e) => e.category === "ratings");
      const byPlayer = new Map<string, number[]>();
      for (const e of rolled) byPlayer.set(e.playerId!, [...(byPlayer.get(e.playerId!) ?? []), e.amount]);
      for (const [id, amounts] of byPlayer) {
        if (amounts.length < 2) continue;
        const mods = mine.filter((m) => m.playerId === id).map((m) => m.delta);
        expect(mods).toEqual(amounts.map((a, i) => a * Math.pow(0.5, i)));
        found = true;
      }
    }
    expect(found).toBe(true);
  }, 120_000);
});

describe("cap", () => {
  it("good news helps this year; costs wait, and are charged once as dead money when the year turns", () => {
    const s = fixture();
    const base = capUsedOf(s, "KC");
    applyEvent(s, ev(s, { category: "cap", sign: 1, amount: 2 }));
    applyEvent(s, ev(s, { category: "cap", sign: -1, amount: -3 }));
    expect(eventCapReliefFor(s, "KC")).toBe(2);
    expect(eventCapPendingFor(s, "KC")).toBe(3);
    expect(capUsedOf(s, "KC")).toBeCloseTo(base - 2, 1);
    expect(s.teams.KC!.cap.dead ?? 0).toBe(0);
    s.teams.KC!.cap.dead = 0; // contracts have aged and dead money has cleared, as finalizeSeason does
    turnEventCapYear(s);
    expect(s.teams.KC!.cap.dead).toBe(3);
    expect(eventCapReliefFor(s, "KC")).toBe(0); // last year's relief is over
    turnEventCapYear(s); // a retry in the same season
    expect(s.teams.KC!.cap.dead).toBe(3);
    // and the charge is dead money: it survives a recompute of the cap
    expect(capUsedOf(s, "KC")).toBeCloseTo(base + 3, 1);
  });

  it("a good event at the end of the season waits for the next league year, then helps it, then ends", () => {
    const s = fixture();
    applyEvent(s, ev(s, { checkpoint: "season", category: "cap", sign: 1, amount: 3 }));
    expect(eventCapReliefFor(s, "KC")).toBe(0);
    expect(eventCapPendingFor(s, "KC")).toBe(-3);
    turnEventCapYear(s);
    expect(eventCapReliefFor(s, "KC")).toBe(3);
    expect(capUsedOf(s, "KC")).toBeLessThan(capUsedOf({ ...s, randomEvents: undefined } as LeagueState, "KC"));
    s.season += 1;
    turnEventCapYear(s);
    expect(eventCapReliefFor(s, "KC")).toBe(0);
    expect(s.randomEvents!.capEntries).toHaveLength(0);
  });

  it("survives a reload without applying twice", () => {
    const s = fixture();
    applyEvent(s, ev(s, { category: "cap", sign: -1, amount: -2 }));
    s.teams.KC!.cap.dead = 0;
    turnEventCapYear(s);
    const reloaded = JSON.parse(JSON.stringify(s)) as LeagueState;
    turnEventCapYear(reloaded);
    expect(reloaded.teams.KC!.cap.dead).toBe(2);
  });
});

describe("cap accounting is one number everywhere", () => {
  it("the cap screen, the signing check, reconciliation and next year's commitments agree, and survive a recompute", () => {
    const s = fixture();
    const base = { used: capUsedOf(s, "KC"), next: nextYearCommitments(s, "KC"), rec: reconciliationCapUsed(s, "KC") };
    applyEvent(s, ev(s, { category: "cap", sign: 1, amount: 3 })); // relief, this year
    applyEvent(s, ev(s, { category: "cap", sign: -1, amount: -2 })); // cost, next year
    recomputeTeamRatings(s);
    expect(s.teams.KC!.cap.used).toBeCloseTo(base.used - 3, 1);
    expect(capUsedOf(s, "KC")).toBeCloseTo(s.teams.KC!.cap.used, 1);
    expect(reconciliationCapUsed(s, "KC")).toBeCloseTo(base.rec - 3, 1);
    expect(nextYearCommitments(s, "KC")).toBeCloseTo(base.next + 2, 1);
    // a recompute does not apply anything twice
    recomputeTeamRatings(s);
    recomputeTeamRatings(s);
    expect(s.teams.KC!.cap.used).toBeCloseTo(base.used - 3, 1);
    // legality: a team right at the line is legal with the relief and illegal without it
    s.teams.KC!.cap.total = reconciliationCapUsed(s, "KC") + 0.05;
    expect(reconciliationIssues(s, "KC").some((i) => i.kind === "cap")).toBe(false);
    s.randomEvents!.capEntries = [];
    expect(reconciliationIssues(s, "KC").some((i) => i.kind === "cap")).toBe(true);
  });

  it("after the league year turns the cost is dead money next year's number carries, once, and the old relief is gone", () => {
    const s = fixture();
    applyEvent(s, ev(s, { category: "cap", sign: 1, amount: 3 }));
    applyEvent(s, ev(s, { category: "cap", sign: -1, amount: -2 }));
    s.teams.KC!.cap.dead = 0; // finalizeSeason: contracts age, dead money clears...
    turnEventCapYear(s); // ...then the held-back news lands
    recomputeTeamRatings(s);
    expect(s.teams.KC!.cap.dead).toBe(2);
    expect(eventCapReliefFor(s, "KC")).toBe(0);
    expect(eventCapPendingFor(s, "KC")).toBe(0);
    expect(s.teams.KC!.cap.used).toBeCloseTo(capUsedOf(s, "KC"), 1);
  });
});

describe("free-agent appeal", () => {
  it("applies only in its own market and season", () => {
    const s = fixture();
    applyEvent(s, ev(s, { checkpoint: "deadline", category: "appeal", sign: 1, amount: 0.025 }));
    applyEvent(s, ev(s, { checkpoint: "season", category: "appeal", sign: -1, amount: -0.01 }));
    expect(eventAppealFor(s, "KC", "midseason")).toBe(0.025);
    expect(eventAppealFor(s, "KC", "offseason")).toBe(-0.01);
    expect(eventAppealFor(s, "BUF", "midseason")).toBe(0);
    s.season += 1;
    expect(eventAppealFor(s, "KC", "midseason")).toBe(0);
    rolloverRandomEvents(s);
    expect(s.randomEvents!.appeal).toHaveLength(0);
  });
});

describe("appeal reaches the signing evaluators", () => {
  const offer = (teamCode: string, salary: number, sequence: number): Offer => ({ teamCode, salary, years: 3, round: 1, sequence });

  it("moves a team's offer score in the market it was struck for, and not in the other one", () => {
    const s = fixture();
    const p = Object.values(s.players).find((x) => x.nfl_team === "DAL" && x.overall > 70)!;
    const o = offer("KC", 10, 1);
    s.stage = "midseasonFreeAgency";
    const plainMid = scoreOffer(s, p, o);
    s.stage = "freeAgency";
    const plainOff = scoreOffer(s, p, o);
    applyEvent(s, ev(s, { checkpoint: "deadline", category: "appeal", sign: 1, amount: 0.04 }));
    expect(scoreOffer(s, p, o)).toBeCloseTo(plainOff, 5); // a deadline event is the mid-season market's
    s.stage = "midseasonFreeAgency";
    expect(scoreOffer(s, p, o) - plainMid).toBeCloseTo(0.04, 5);
    expect(scoreOffer(s, p, offer("BUF", 10, 1))).toBeCloseTo(scoreOffer({ ...s, randomEvents: undefined } as LeagueState, p, offer("BUF", 10, 1)), 5);
  });

  it("settles a close contest between two equal offers, and cannot rescue a much worse one", () => {
    const s = fixture();
    s.stage = "midseasonFreeAgency";
    const p = Object.values(s.players).find((x) => x.nfl_team === "DAL" && x.overall > 70)!;
    const money = expectedSalary(p, marketScale(s)) * 1.3;
    const win = (a: number, b: number) => bestOfferFor(s, p, [offer("KC", money * a, 1), offer("BUF", money * b, 2)])!.teamCode;
    // with nothing between them the better fit takes it; the other team is the one an event can help
    const favoured = win(1, 1);
    const other = favoured === "KC" ? "BUF" : "KC";
    const mix = (team: string, f: number) => (team === "KC" ? win(f, 1) : win(1, f));
    const score = (team: string) => scoreOffer(s, p, offer(team, money, 1));
    const gap = score(favoured) - score(other);
    if (process.env.EVENT_REPORT) console.log(`offer-score gap between two equal-money offers: ${gap.toFixed(3)} (a Major appeal is 0.04)`);
    // enough appeal to cross the gap: the mechanism, whatever size the fit gap is
    const boost = Math.max(0.04, gap + 0.06);
    applyEvent(s, ev(s, { teamCode: other, checkpoint: "deadline", category: "appeal", sign: 1, amount: boost }));
    expect(win(1, 1)).toBe(other);
    // a team a few percent worse on money but better liked can win; one far worse cannot
    expect(mix(other, 0.95)).toBe(other);
    expect(mix(other, 0.05)).toBe(favoured);
    // and a bad name costs the same way
    applyEvent(s, ev(s, { teamCode: other, checkpoint: "deadline", category: "appeal", sign: -1, amount: -boost * 2, id: "bad" }));
    expect(win(1, 1)).toBe(favoured);
  });

  it("the older player market reads it too", () => {
    const s = fixture();
    s.stage = "midseasonFreeAgency";
    const p = Object.values(s.players).find((x) => x.nfl_team === "DAL" && x.overall > 70)!;
    const o = { teamCode: "KC", baseSalary: 10, years: 3, signingBonus: 0 } as never;
    const plain = offerScore(o, "players", p.id, s);
    applyEvent(s, ev(s, { checkpoint: "deadline", category: "appeal", sign: 1, amount: 0.04 }));
    expect(offerScore(o, "players", p.id, s)).toBeGreaterThan(plain);
    s.stage = "freeAgency";
    expect(offerScore(o, "players", p.id, s)).toBeCloseTo(plain, 5);
  });
});

describe("reputation and job security", () => {
  it("is a signed offset from neutral, bounded at +-40", () => {
    const s = fixture();
    for (let i = 0; i < 20; i++) applyEvent(s, ev(s, { category: "owner", sign: 1, amount: 10 }));
    for (let i = 0; i < 20; i++) applyEvent(s, ev(s, { category: "fans", sign: -1, amount: -10 }));
    expect(reputationOf(s, "KC")).toMatchObject({ owner: REPUTATION_LIMIT, fans: -REPUTATION_LIMIT });
    expect(reputationOf(s, "BUF")).toMatchObject({ owner: 0, fans: 0 });
    expect(reputationPoints(s, "KC")).toBe(0.5 * 40 - 0.25 * 40);
  });

  it("persists across a rollover, fading a quarter, and starts again for a new GM", () => {
    const s = fixture();
    applyEvent(s, ev(s, { category: "owner", sign: 1, amount: 20 }));
    applyEvent(s, ev(s, { category: "fans", sign: -1, amount: -8 }));
    s.season += 1;
    rolloverRandomEvents(s);
    expect(reputationOf(s, "KC")).toMatchObject({ owner: 15, fans: -6 });
    s.gms[0]!.id = "a_new_gm";
    expect(reputationOf(s, "KC")).toMatchObject({ owner: 0, fans: 0 });
    // and what the new GM earns is theirs alone
    applyEvent(s, ev(s, { category: "owner", sign: 1, amount: 6 }));
    expect(reputationOf(s, "KC").owner).toBe(6);
  });

  it("starts a CPU team's reputation over when its GM is replaced", () => {
    const s = fixture();
    syncAiGms(s);
    const gm = s.aiGms!.find((g) => g.teamCode === "DAL")!;
    applyEvent(s, ev(s, { teamCode: "DAL", category: "fans", sign: 1, amount: 10 }));
    expect(reputationOf(s, "DAL").fans).toBe(10);
    gm.teamCode = null;
    const next = s.aiGms!.find((g) => g.teamCode === null && g.id !== gm.id)!;
    next.teamCode = "DAL";
    expect(reputationOf(s, "DAL").fans).toBe(0);
  });

  it("moves the score uncapped, the same way for a person and a CPU GM, and never fires anyone in their first two seasons", () => {
    const s = fixture();
    syncAiGms(s);
    const tenure = [season(0), season(1), season(2), season(3)];
    const human = s.gms[0]!;
    s.history = tenure.map((o) => ({ ...o, gmId: human.id })) as never;
    const ai = s.aiGms!.find((g) => g.teamCode === "DAL")!;
    ai.hiredSeason = 2020;
    ai.seasons = tenure.map((o) => ({ ...o, gmId: ai.id, teamCode: "DAL" })) as never;
    const plain = jobSecurity(s, human.id)!.score;
    expect(aiSecurity(ai, s)!.score).toBe(plain);
    applyEvent(s, ev(s, { category: "owner", sign: 1, amount: 40 }));
    applyEvent(s, ev(s, { teamCode: "DAL", category: "owner", sign: 1, amount: 40 }));
    const lifted = jobSecurity(s, human.id)!;
    expect(lifted.reputation).toBe(20);
    expect(lifted.score).toBe(Math.min(100, plain + 20));
    expect(aiSecurity(ai, s)!.score).toBe(lifted.score);
    // no cap at 10
    expect(lifted.score - plain).toBeGreaterThan(10);
    // and the same point on the clock: neither reads a fade before the rollover
    s.season += 1;
    rolloverRandomEvents(s);
    expect(jobSecurity(s, human.id)!.reputation).toBe(15);
    expect(aiSecurity(ai, s)!.reputation).toBe(15);
    expect(securityOfTenure([season(0)], -60)!.level).not.toBe("fired");
    expect(securityOfTenure([season(0), season(1)], -60)!.level).not.toBe("fired");
  });
});

describe("what a game records", () => {
  it("records only the shifts of the two teams' players, and nothing when there were none", () => {
    const s = fixture();
    const [a] = kc(s, "WR");
    const other = Object.values(s.players).find((p) => p.nfl_team === "DAL")!;
    expect(eventRatingsOfGame(s, "REG", 5, ["KC", "BUF"])).toBeUndefined();
    applyEvent(s, ev(s, { category: "ratings", sign: 1, amount: 2, playerId: a!.id }));
    applyEvent(s, ev(s, { teamCode: "DAL", category: "ratings", sign: 1, amount: 2, playerId: other.id }));
    expect(eventRatingsOfGame(s, "REG", 5, ["KC", "BUF"])).toEqual({ [a!.id]: 2 });
    expect(eventRatingsOfGame(s, "PRE", 5, ["KC", "BUF"])).toBeUndefined();
  });

  it("checks the shape: a rolled league's events all carry what the UI needs", () => {
    const s = fixture("high");
    for (const r of all(s).flatMap((x) => Object.values(x))) {
      for (const e of r.events as RandomEvent[]) {
        const cp: EventCheckpoint = e.checkpoint;
        expect(EVENT_CHECKPOINTS).toContain(cp);
        expect(e.variant).toBeGreaterThanOrEqual(0);
        expect(e.variant).toBeLessThan(10);
        expect(e.sign === 1 ? e.amount > 0 : e.amount < 0).toBe(true);
        if (["availability", "ratings"].includes(e.category)) expect(s.players[e.playerId!]?.nfl_team).toBe(e.teamCode);
      }
    }
  });
});

describe("the Mock simulator", () => {
  it("rolls no events, because it applies none of their effects, and still records the checkpoint", () => {
    const s = fixture("high");
    s.simEngine = "mock";
    const rolls = rollCheckpointEvents(s, "preseason");
    expect(Object.values(rolls).every((r) => r.events.length === 0)).toBe(true);
    const e = fixture("high");
    e.simEngine = "engine";
    expect(Object.values(rollCheckpointEvents(e, "preseason")).some((r) => r.events.length > 0)).toBe(true);
  });
});

describe("frequency versus behaviour on the Mock simulator", () => {
  it("says so whenever a non-Off level will not be honoured, and only then", () => {
    const m = fixture("medium");
    m.simEngine = "mock";
    expect(eventFrequencyOf(m)).toBe("off");
    expect(eventsUnavailableNotice(m)).toMatch(/set to Medium.*simplified simulator.*none will happen/);
    m.config.eventFrequency = "off";
    expect(eventsUnavailableNotice(m)).toBeNull();
    const e = fixture("medium");
    e.simEngine = "engine";
    expect(eventFrequencyOf(e)).toBe("medium");
    expect(eventsUnavailableNotice(e)).toBeNull();
  });
});

describe("a setback has to be one the game can honour", () => {
  it("never sits the only healthy man at a position, whatever the seed", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const s = fixture("high", 700 + seed);
      const punters = Object.values(s.players).filter((p) => p.nfl_team === "KC" && p.position === "P" && !p.retired);
      for (const p of punters.slice(1)) p.nfl_team = "FA";
      expect(Object.values(s.players).filter((p) => p.nfl_team === "KC" && p.position === "P").length).toBe(1);
      const only = punters[0]!;
      // everyone else is already hurt, so the punter is the only name a new setback could take
      for (const p of Object.values(s.players)) if (p.nfl_team === "KC" && p.id !== only.id) p.injury_status = { status: "out", weeks_out_est: [10, 10], description: "test" };
      for (const roll of all(s)) {
        for (const e of roll["KC"]?.events ?? []) if (e.category === "availability" && e.sign < 0) expect(e.playerId).not.toBe(only.id);
      }
    }
  });
});

describe("archived games keep what a replay needs", () => {
  it("carries the rating shifts, the sit-outs and the plans into the archive", async () => {
    const { archiveSeasonGames } = await import("./gameHistory.ts");
    const s = fixture("off");
    const game = { id: "g1", week: 3, phase: "REG", homeTeam: "KC", awayTeam: "DAL", played: true, homeScore: 20, awayScore: 17, eventRatings: { p1: 3, p2: -2 }, sidelined: { home: ["p3"], away: [] }, plans: { home: {}, away: {} } } as never;
    s.games = [game];
    archiveSeasonGames(s);
    const kept = s.gameArchive!.find((g) => g.id === "g1")!;
    expect(kept.eventRatings).toEqual({ p1: 3, p2: -2 });
    expect(kept.sidelined).toEqual({ home: ["p3"], away: [] });
    expect(kept.plans).toBeTruthy();
    expect(kept.season).toBe(s.season);
  });
});

describe("the frequency setting", () => {
  it("is accepted from setup and from a later patch, refused when it is not a level, and survives a reload into the rolls", async () => {
    const { cleanConfigPatch } = await import("./rules.ts");
    const s = fixture("off");
    s.stage = "setup";
    for (const f of ["off", "low", "medium", "high"] as const) {
      const r = cleanConfigPatch(s, { eventFrequency: f });
      expect(r.ok && r.patch.eventFrequency).toBe(f);
    }
    expect(cleanConfigPatch(s, { eventFrequency: "constant" }).ok).toBe(false);
    s.config = { ...s.config, ...(cleanConfigPatch(s, { eventFrequency: "high" }) as { patch: object }).patch };
    const reloaded = JSON.parse(JSON.stringify(s)) as LeagueState;
    expect(reloaded.config.eventFrequency).toBe("high");
    reloaded.simEngine = "engine";
    const counts = Object.values(rollCheckpointEvents(reloaded, "preseason")).map((r) => r.count);
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(2); // High never rolls fewer than two (die 1-6 + base 2, floor((r-1)/2))
    expect(Math.max(...counts)).toBeLessThanOrEqual(4);
  });
});

describe("a setback is judged against the men who would actually dress", () => {
  it("does not take the last dressed man at a position when his partner is holding out or already hurt", () => {
    for (let seed = 1; seed <= 15; seed++) {
      const s = fixture("high", 900 + seed);
      const punters = Object.values(s.players).filter((p) => p.nfl_team === "KC" && p.position === "P" && !p.retired);
      for (const p of punters.slice(2)) p.nfl_team = "FA";
      const a = punters[0]!;
      const b: Player = { ...a, id: `${a.id}_second`, holdout: "KC" }; // a second punter, on the roster but not playing
      s.players[b.id] = b;
      for (const p of Object.values(s.players)) if (p.nfl_team === "KC" && p.id !== a.id && p.id !== b.id) p.injury_status = { status: "out", weeks_out_est: [10, 10], description: "test" };
      for (const roll of all(s)) {
        for (const e of roll["KC"]?.events ?? []) if (e.category === "availability" && e.sign < 0) expect([a.id, b.id]).not.toContain(e.playerId);
      }
    }
  });
});
