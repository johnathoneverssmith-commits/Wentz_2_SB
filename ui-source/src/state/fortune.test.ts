import { afterEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { FORTUNE, planFor, pricesFor, rollEventsWithFortune, setFortuneProvider, tierOf, tiltsFor, type FortuneKind, type FortunePurchase } from "./fortune";
import { setHiddenDrawProvider } from "./hiddenDraws";
import { BASE_WEIGHTS, redactRandomEventsFor, rollCheckpointEvents, TILT_LIMITS, tiltWedges, wedgesFor } from "./randomEvents";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "./seed";

let seq = 0;
const buy = (kind: FortuneKind, price: number, target = "KC", buyer = "KC"): FortunePurchase => ({ id: `p${++seq}`, window: "preseason", kind, buyer, target, price, seq });

afterEach(() => {
  setFortuneProvider(null);
  setHiddenDrawProvider(null);
});

const league = (frequency: "off" | "low" | "medium" | "high" = "medium"): LeagueState => {
  const s = createLeague(7, { ...DEFAULT_CONFIG, humanGmCount: 1, eventFrequency: frequency });
  fillRosterGaps(s);
  s.gms.find((g) => g.isHuman)!.teamCode = "KC";
  s.stage = "regularSeason";
  return s;
};
const secret = (salt: number) => setHiddenDrawProvider((label) => [...`${salt}|${label}`].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 0x01000193), 0x811c9dc5) >>> 0);
const KEY = (s: LeagueState) => `${s.season}|preseason`;
const roll = (s: LeagueState) => rollEventsWithFortune(s, "preseason", "regularSeason");

const goodShare = (list: { sign: number; weight: number }[]) => list.filter((w) => w.sign === 1).reduce((a, w) => a + w.weight, 0) / list.reduce((a, w) => a + w.weight, 0);

describe("the tilt", () => {
  it("moves the chance of a good event by what was bought, within the limits, and never touches owner or fans", () => {
    const open = wedgesFor("preseason", 2);
    const base = goodShare(open);
    for (const delta of [-0.24, -0.21, -0.06, 0.05, 0.21, 0.26, 0.41, -0.5]) {
      const tilted = tiltWedges(open, delta);
      expect(goodShare(tilted)).toBeCloseTo(Math.max(TILT_LIMITS.floor, Math.min(TILT_LIMITS.cap, base + delta)), 6);
      const total = tilted.reduce((a, w) => a + w.weight, 0);
      for (const category of ["owner", "fans"] as const) {
        for (const w of tilted.filter((x) => x.category === category)) expect(w.weight / total).toBeCloseTo(open.find((x) => x.category === category && x.sign === w.sign)!.weight / open.reduce((a, x) => a + x.weight, 0), 9);
      }
    }
    expect(Object.keys(BASE_WEIGHTS)).toContain("owner");
  });
  it("counts only the dearer of two jinxes, and gives no tilt to a shielded or already-hit team", () => {
    const small = buy("jinx", 100, "KC", "GB");
    const big = buy("jinx", 500, "KC", "NE");
    expect(planFor([small, big], false, false)).toMatchObject({ jinx: big, superseded: [small] });
    expect(planFor([big], true, false)).toEqual({ superseded: [big] });
    const protect = buy("protect", 100);
    expect(planFor([big, protect], false, true)).toEqual({ superseded: [big, protect] });
    expect(tiltsFor(planFor([], false, false), () => 1)).toBeUndefined();
  });
  it("tilts one event or all of them, as the tier says", () => {
    const one = tiltsFor(planFor([buy("boost", 250)], false, false), () => 2)!;
    expect([one(1, 3), one(2, 3)?.delta, one(3, 3)]).toEqual([undefined, 0.21, undefined]);
    const all = tiltsFor(planFor([buy("boost", 750), buy("jinx", 750, "KC", "GB"), buy("protect", 100)], false, false), () => 1)!;
    expect(all(3, 3)!.delta).toBeCloseTo(0.26 - 0.24 + 0.05);
    expect(tierOf(550)!.price).toBe(1100);
    expect(pricesFor("jinx")).not.toContain(1100);
    expect(FORTUNE.ladder.map((t) => t.price)).toEqual([100, 250, 500, 750, 1100]);
  });
});

describe("the roll", () => {
  it("with nothing bought is byte for byte the ordinary events, and a purchase changes only its target's", () => {
    for (let salt = 0; salt < 12; salt++) {
      secret(salt);
      const frequency = (["low", "medium", "high"] as const)[salt % 3]!;
      const plain = league(frequency);
      rollCheckpointEvents(plain, "preseason");
      const empty = league(frequency);
      setFortuneProvider(() => []);
      roll(empty);
      expect(JSON.stringify(empty.randomEvents!.rolls)).toBe(JSON.stringify(plain.randomEvents!.rolls));
      expect(JSON.stringify(empty.players)).toBe(JSON.stringify(plain.players));
      const bought = league(frequency);
      setFortuneProvider(() => [buy("boost", 750), buy("jinx", 750, "GB", "KC")]);
      roll(bought);
      for (const team of Object.keys(bought.teams)) {
        const [a, b] = [bought.randomEvents!.rolls[KEY(bought)]![team]!, plain.randomEvents!.rolls[KEY(plain)]![team]!];
        expect([a.countRoll, a.count]).toEqual([b.countRoll, b.count]);
        if (team !== "KC" && team !== "GB") expect(JSON.stringify(a)).toBe(JSON.stringify(b));
      }
      setFortuneProvider(null);
    }
  });

  it("runs once, and a tilted team's events are good about as often as bought", () => {
    let good = 0;
    let all = 0;
    for (let salt = 0; salt < 80; salt++) {
      secret(salt);
      const s = league("high");
      setFortuneProvider(() => [buy("boost", 750)]);
      roll(s);
      const once = JSON.stringify(s.randomEvents);
      roll(s);
      expect(JSON.stringify(s.randomEvents)).toBe(once);
      const events = s.randomEvents!.rolls[KEY(s)]!["KC"]!.events;
      good += events.filter((e) => e.sign === 1).length;
      all += events.length;
    }
    expect(good / all).toBeGreaterThan(0.64);
    expect(good / all).toBeLessThan(0.76);
  });

  it("draws nothing and records nothing with events Off", () => {
    secret(2);
    const s = league("off");
    setFortuneProvider(() => [buy("boost", 500)]);
    roll(s);
    expect(s.randomEvents!.rolls[KEY(s)]).toEqual({});
    expect(s.randomEvents!.fortune).toBeUndefined();
  });

  it("returns everything bought on a team that draws no event", () => {
    let checked = 0;
    for (let salt = 0; salt < 30 && !checked; salt++) {
      secret(salt);
      const s = league("low");
      const b = buy("boost", 500);
      setFortuneProvider(() => [b]);
      roll(s);
      if (s.randomEvents!.rolls[KEY(s)]!["KC"]!.events.length) continue;
      expect(s.randomEvents!.fortune![KEY(s)]!["KC"]).toEqual({ applied: [], superseded: [b.id], jinxLanded: false });
      checked++;
    }
    expect(checked).toBe(1);
  });

  it("supersedes (so refunds) a jinx that could not land: the hooded figure already hit that team", () => {
    secret(1);
    const s = league();
    const hit = { resolved: true, branch: "negative", outcome: { targetTeam: "GB" } };
    s.hoodedFigure = { ...s.hoodedFigure, unavailable: [], encountersBySeason: { [s.season - 1]: { x: hit } } } as unknown as LeagueState["hoodedFigure"];
    const jinx = buy("jinx", 750, "GB", "KC");
    setFortuneProvider(() => [jinx]);
    roll(s);
    expect(s.randomEvents!.fortune![KEY(s)]!["GB"]).toEqual({ applied: [], superseded: [jinx.id], jinxLanded: false });
  });

  it("says who bought what only once the roll is revealed, and never who was not used", () => {
    secret(3);
    const s = league();
    setFortuneProvider(() => [buy("jinx", 750, "KC", "GB"), buy("jinx", 100, "KC", "NE")]);
    roll(s);
    const hidden = structuredClone(s);
    redactRandomEventsFor(hidden, "x", "KC", () => 0);
    expect(hidden.randomEvents!.fortune).toEqual({});
    expect(JSON.stringify(hidden)).not.toContain('"buyer"');
    const seen = structuredClone(s);
    redactRandomEventsFor(seen, "x", "KC", () => 99);
    const kc = seen.randomEvents!.fortune![KEY(s)]!["KC"]!;
    expect(kc.applied.map((a) => a.buyer)).toEqual(["GB"]);
    expect(kc.superseded).toEqual([]);
  });
});

describe("preseason events after the preseason is wiped", () => {
  it("become visible to a GM who has watched a regular-season week (their preseason marker is gone by then)", () => {
    secret(4);
    const s = league();
    rollCheckpointEvents(s, "preseason");
    const unwatched = structuredClone(s);
    redactRandomEventsFor(unwatched, "x", "KC", () => 0);
    expect(unwatched.randomEvents!.rolls[KEY(s)]).toBeUndefined();
    const watched = structuredClone(s);
    redactRandomEventsFor(watched, "x", "KC", (phase) => (phase === "REG" ? 1 : 0));
    expect(watched.randomEvents!.rolls[KEY(s)]).toBeDefined();
  });
});
