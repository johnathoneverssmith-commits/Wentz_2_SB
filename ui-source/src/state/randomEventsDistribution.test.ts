import { describe, expect, it } from "vitest";

import type { EventCategory, LeagueState, RandomEvent } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "./seed.ts";
import {
  eventRatingDeltas,
  EVENT_CHECKPOINTS,
  OWNER_WEIGHT,
  FAN_WEIGHT,
  REPUTATION_LIMIT,
  reputationOf,
  rollCheckpointEvents,
  rolloverRandomEvents,
  TIER_ODDS,
  wedgesFor,
} from "./randomEvents.ts";

/**
 * The shape of the table over many deterministic seasons.
 *
 * One league, many season keys: each key is its own seeded stream per team and
 * checkpoint, so this is tens of thousands of independent team-checkpoints for
 * the cost of one league. `EVENT_SEASONS=N` makes it deeper (the default is a
 * quick sample); `EVENT_REPORT=1` prints the report. Nothing here is tuned to pass: the
 * expectations are computed from the table itself, and the bands are a few
 * standard errors wide.
 */
const SEASONS = Number(process.env.EVENT_SEASONS ?? 60);
const REPORT = !!process.env.EVENT_REPORT;

function fixture(freq: "low" | "medium" | "high"): LeagueState {
  const s = createLeague(6060, { ...DEFAULT_CONFIG, humanGmCount: 2, eventFrequency: freq });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  s.gms[1]!.teamCode = "BUF";
  s.gms[1]!.isHuman = true;
  return s;
}

interface Sample {
  teamCheckpoints: number;
  teamSeasons: number;
  events: RandomEvent[];
  perTeamCheckpoint: number[];
  perTeamSeason: Map<string, RandomEvent[]>;
}

function sample(freq: "low" | "medium" | "high"): Sample {
  const s = fixture(freq);
  const out: Sample = { teamCheckpoints: 0, teamSeasons: 0, events: [], perTeamCheckpoint: [], perTeamSeason: new Map() };
  const start = s.season;
  for (let y = 0; y < SEASONS; y++) {
    s.season = start + y;
    s.randomEvents = undefined;
    for (const p of Object.values(s.players)) p.injury_status = null;
    for (const cp of EVENT_CHECKPOINTS) {
      // the games between checkpoints heal everyone (this fixture plays none); a league with injuries is
      // sampled in online/test/random-events-distribution.test.ts
      for (const p of Object.values(s.players)) p.injury_status = null;
      for (const r of Object.values(rollCheckpointEvents(s, cp))) {
        out.teamCheckpoints++;
        out.perTeamCheckpoint.push(r.events.length);
        out.events.push(...r.events);
        const key = `${s.season}|${r.teamCode}`;
        out.perTeamSeason.set(key, [...(out.perTeamSeason.get(key) ?? []), ...r.events]);
      }
    }
    out.teamSeasons += Object.keys(s.teams).length;
  }
  return out;
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const share = (events: RandomEvent[], f: (e: RandomEvent) => boolean): number => events.filter(f).length / Math.max(1, events.length);

describe("the table over many seasons", () => {
  const samples = { low: sample("low"), medium: sample("medium"), high: sample("high") };

  it("gives the agreed counts: Low 0-2 (mean 1), Medium 1-3 (mean 2), High 2-4 (mean 3)", () => {
    for (const [freq, lo, hi, avg] of [["low", 0, 2, 1], ["medium", 1, 3, 2], ["high", 2, 4, 3]] as const) {
      const xs = samples[freq].perTeamCheckpoint;
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(lo);
      expect(Math.max(...xs)).toBeLessThanOrEqual(hi);
      expect(Math.abs(mean(xs) - avg)).toBeLessThan(0.05);
      // each count in range turns up about a third of the time
      for (let n = lo; n <= hi; n++) expect(Math.abs(xs.filter((x) => x === n).length / xs.length - 1 / 3)).toBeLessThan(0.03);
    }
  });

  it("draws category and sign at the table's own shares (once the draws that could not happen are set aside)", () => {
    const events = samples.high.events;
    // expected from the wedges, dropping a wedge that has no one to happen to (nobody hurt to bring back)
    const expected = new Map<string, number>();
    let total = 0;
    for (const cp of EVENT_CHECKPOINTS) {
      for (const slot of [1, 2, 3, 4]) {
        // slots are reached with probability 1 (slot 1), 1, 2/3, 1/3 under High (counts 2,3,4)
        const reach = [1, 1, 2 / 3, 1 / 3][slot - 1]!;
        // the wedges that can happen on a healthy team: no early returns
        const w = wedgesFor(cp, slot).filter((x) => !(x.category === "availability" && x.sign === 1));
        const sum = w.reduce((n, x) => n + x.weight, 0);
        for (const x of w) {
          const k = `${x.category}|${x.sign}`;
          expected.set(k, (expected.get(k) ?? 0) + (reach * x.weight) / sum);
        }
        total += reach;
      }
    }
    // an early return becomes possible once an earlier setback in the same checkpoint has hurt someone; allow for it
    for (const [k, e] of expected) {
      const [cat, sign] = k.split("|") as [EventCategory, string];
      const observed = share(events, (x) => x.category === cat && String(x.sign) === sign);
      expect(Math.abs(observed - e / total), `${k}`).toBeLessThan(0.02);
    }
    // ratings are the rarest category, on both sides
    const byCat = (c: EventCategory): number => share(events, (e) => e.category === c);
    for (const c of ["availability", "owner", "fans", "cap", "appeal"] as const) expect(byCat(c)).toBeGreaterThan(byCat("ratings"));
    // the good share is the table's own (a little under half here, with nobody injured to bring back early;
    // a league with injuries fills that wedge, see online/test/random-events-distribution.test.ts)
    const goodExpected = [...expected].filter(([k]) => k.endsWith("|1")).reduce((n, [, v]) => n + v, 0) / total;
    expect(Math.abs(share(events, (e) => e.sign === 1) - goodExpected)).toBeLessThan(0.015);
  });

  it("draws tiers at 50 / 35 / 15", () => {
    for (const [tier, p] of TIER_ODDS) expect(Math.abs(share(samples.high.events, (e) => e.tier === tier) - p)).toBeLessThan(0.01);
  });

  it("keeps the rare things rare: ratings, and how often the same player is picked twice", () => {
    for (const freq of ["low", "medium", "high"] as const) {
      const sm = samples[freq];
      const ratingsPerTeamSeason = sm.events.filter((e) => e.category === "ratings").length / sm.teamSeasons;
      let teamSeasonsWithRepeat = 0;
      let busiest = 0;
      for (const evs of sm.perTeamSeason.values()) {
        const seen = new Map<string, number>();
        for (const e of evs) if (e.playerId) seen.set(e.playerId, (seen.get(e.playerId) ?? 0) + 1);
        const most = Math.max(0, ...seen.values());
        busiest = Math.max(busiest, most);
        if (most > 1) teamSeasonsWithRepeat++;
      }
      const repeatRate = teamSeasonsWithRepeat / sm.teamSeasons;
      if (REPORT) console.log(`${freq}: ratings events per team-season ${ratingsPerTeamSeason.toFixed(2)}; team-seasons with a repeat target ${(repeatRate * 100).toFixed(1)}%; most events on one player ${busiest}`);
      expect(ratingsPerTeamSeason).toBeLessThan({ low: 0.5, medium: 0.8, high: 1.2 }[freq]);
      // picking the same starter twice is what a weighted draw over a team's best players does at
      // this volume; it should stay occasional, and nobody should be hit over and over
      expect(repeatRate).toBeLessThan({ low: 0.15, medium: 0.3, high: 0.55 }[freq]);
      expect(busiest).toBeLessThanOrEqual(5);
    }
  });

  it("never lets one player's season of rating events run away: the halving bounds the worst case", () => {
    const s = fixture("high");
    const start = s.season;
    let worst = 0;
    let players = 0;
    for (let y = 0; y < SEASONS; y++) {
      s.season = start + y;
      s.randomEvents = undefined;
      for (const cp of EVENT_CHECKPOINTS) {
        for (const p of Object.values(s.players)) p.injury_status = null;
        rollCheckpointEvents(s, cp);
      }
      for (const d of eventRatingDeltas(s, "POST", 99).values()) {
        worst = Math.max(worst, Math.abs(d));
        players++;
      }
    }
    if (REPORT) console.log(`High: worst net rating shift on one player in a season: ${worst} (${players} shifted player-seasons)`);
    // three Majors in a season would be +3, +1.5, +0.75
    expect(worst).toBeLessThanOrEqual(5);
  });
});

describe("reputation over a long tenure", () => {
  it("fades, rarely pins at the bound, and gives job-security shifts that stay modest", () => {
    const s = fixture("high");
    const start = s.season;
    const years = Math.max(30, Math.min(SEASONS, 120));
    const owner: number[] = [];
    const fans: number[] = [];
    const points: number[] = [];
    for (let y = 0; y < years; y++) {
      s.season = start + y;
      for (const cp of EVENT_CHECKPOINTS) {
        for (const p of Object.values(s.players)) p.injury_status = null;
        rollCheckpointEvents(s, cp);
      }
      for (const code of Object.keys(s.teams)) {
        const rep = reputationOf(s, code);
        owner.push(rep.owner);
        fans.push(rep.fans);
        points.push(rep.owner * OWNER_WEIGHT + rep.fans * FAN_WEIGHT);
      }
      s.season = start + y + 1;
      rolloverRandomEvents(s);
    }
    const atBound = (xs: number[]) => xs.filter((x) => Math.abs(x) >= REPUTATION_LIMIT).length / xs.length;
    const sd = (xs: number[]) => Math.sqrt(mean(xs.map((x) => (x - mean(xs)) ** 2)));
    if (REPORT) {
      console.log(`reputation (High, ${years} seasons): owner mean ${mean(owner).toFixed(1)} sd ${sd(owner).toFixed(1)}, at bound ${(atBound(owner) * 100).toFixed(2)}%`);
      console.log(`                         fans  mean ${mean(fans).toFixed(1)} sd ${sd(fans).toFixed(1)}, at bound ${(atBound(fans) * 100).toFixed(2)}%`);
      console.log(`job-security points from reputation: mean ${mean(points).toFixed(2)} sd ${sd(points).toFixed(2)} min ${Math.min(...points).toFixed(1)} max ${Math.max(...points).toFixed(1)}`);
    }
    // symmetric: no drift to one side
    expect(Math.abs(mean(owner))).toBeLessThan(3);
    expect(Math.abs(mean(fans))).toBeLessThan(3);
    // the bound is a safety, not where teams live
    expect(atBound(owner)).toBeLessThan(0.02);
    expect(atBound(fans)).toBeLessThan(0.02);
    // a typical GM's reputation is worth a handful of points, not a firing
    expect(sd(points)).toBeLessThan(12);
  });
});
