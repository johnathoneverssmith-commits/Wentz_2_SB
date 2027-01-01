import { describe, expect, it } from "vitest";

import type { RandomEvent } from "@/domain/randomEvents";
import { NARRATIVE_LINE_COUNT, eventEffect, eventLine, visibleEvents } from "./eventNarrative";

const ev = (o: Partial<RandomEvent>): RandomEvent => ({ id: "x", season: 2026, checkpoint: "deadline", teamCode: "KC", slot: 1, category: "ratings", sign: 1, tier: "major", variant: 0, playerId: "p", amount: 3, ...o });
const st = { players: { p: { name: "Dallas Turner" } } };

describe("event narrative", () => {
  it("has twenty lines per category and sign: ten grounded, ten major", () => {
    expect(NARRATIVE_LINE_COUNT).toBe(240);
  });
  it("names the player and the effect with its duration", () => {
    expect(eventLine(st, ev({}))).toContain("Dallas Turner");
    expect(eventEffect(ev({}))).toBe("Ratings +3 for the rest of the season");
    expect(eventEffect(ev({ category: "availability", sign: -1, weeks: 4, amount: 4, tier: "major" }))).toContain("4 weeks");
  });
  it("is pure: the same event reads the same every time", () => {
    expect(eventLine(st, ev({ variant: 7 }))).toBe(eventLine(st, ev({ variant: 7 })));
  });
  it("hides a CPU team's owner and fan events from other viewers", () => {
    const roll = (cat: "owner" | "ratings") => ({ KC: { teamCode: "KC", countRoll: 1, count: 1, events: [ev({ category: cat })] } });
    const mk = (cat: "owner" | "ratings") => ({ gms: [{ isHuman: true, teamCode: "DAL" }], randomEvents: { rolls: { "2026|deadline": roll(cat) } } }) as never;
    expect(visibleEvents(mk("owner"), 2026, "deadline", "DAL")).toHaveLength(0);
    expect(visibleEvents(mk("owner"), 2026, "deadline", "KC")).toHaveLength(1);
    expect(visibleEvents(mk("ratings"), 2026, "deadline", "DAL")).toHaveLength(1);
  });
});

describe("grammar with plural team names", () => {
  it("never writes 'Ravens is', 'Ravens's' or 'Ravens owes'", () => {
    const s = { players: { p: { name: "Dallas Turner" } } };
    for (const category of ["cap", "appeal", "owner", "fans", "ratings", "availability"] as const) {
      for (const sign of [1, -1] as const) {
        for (const tier of ["minor", "major"] as const) {
          for (let variant = 0; variant < 10; variant++) {
            const text = eventLine(s, ev({ category, sign, tier, variant, teamCode: "BAL", playerId: "p" }));
            expect(text, text).not.toMatch(/Ravens (is|has|gets|takes|owes|sells|puts|opens|announces|discovers|pays|signs|wins|hires|settles|clears|loses|finds)\b/);
            expect(text, text).not.toMatch(/Ravens's/);
          }
        }
      }
    }
  });
});
