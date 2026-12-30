import { afterEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { FORTUNE, pricesFor, rollFortune, setFortuneProvider, tiltFor, type FortuneKind, type FortunePurchase } from "./fortune";
import { setHiddenDrawProvider } from "./hiddenDraws";
import { redactRandomEventsFor } from "./randomEvents";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "./seed";

let seq = 0;
const buy = (kind: FortuneKind, price: number, target = "KC", buyer = "KC"): FortunePurchase => ({ id: `p${++seq}`, window: "preseason", kind, buyer, target, price, seq });

afterEach(() => {
  setFortuneProvider(null);
  setHiddenDrawProvider(null);
});

describe("the odds a purchase buys", () => {
  it("is the base without a purchase, and never above the cap with any combination", () => {
    expect(tiltFor([], false).good).toEqual({ chance: 0.15, sizes: FORTUNE.base.sizes, rolls: 1 });
    const prices = [undefined, ...pricesFor("boost")];
    for (const b of prices) for (const j of [undefined, ...pricesFor("jinx")]) for (const pr of [undefined, 100, 300]) for (const r of [false, true]) {
      const t = tiltFor([...(b ? [buy("boost", b)] : []), ...(j ? [buy("jinx", j, "KC", "GB")] : []), ...(pr ? [buy("protect", pr)] : []), ...(r ? [buy("raise", 50)] : [])], false);
      for (const o of [t.good, t.bad]) {
        expect(o.chance).toBeLessThanOrEqual(FORTUNE.cap);
        expect(o.sizes.minor + o.sizes.moderate + o.sizes.major).toBe(100);
      }
    }
  });
  it("protect halves or quarters the bad chance, after the jinx", () => {
    expect(tiltFor([buy("protect", 100)], false).bad.chance).toBeCloseTo(0.075);
    expect(tiltFor([buy("jinx", 1000, "KC", "GB"), buy("protect", 300)], false).bad.chance).toBeCloseTo(0.1875);
  });
  it("raise moves odds to severe, and is refunded where everything is severe already", () => {
    expect(tiltFor([buy("boost", 750), buy("raise", 50)], false).good.sizes).toEqual({ minor: 0, moderate: 5, major: 95 });
    const all = tiltFor([buy("boost", 1000), buy("jinx", 1000, "KC", "GB"), buy("raise", 50)], false);
    expect(all.superseded.map((p) => p.kind)).toEqual(["raise"]);
  });
  it("only the dearer of two jinxes counts, and a shielded team takes none", () => {
    const small = buy("jinx", 100, "KC", "GB");
    const big = buy("jinx", 500, "KC", "NE");
    const t = tiltFor([small, big], false);
    expect(t.applied).toEqual([big]);
    expect(t.superseded).toEqual([small]);
    const s = tiltFor([big], true);
    expect(s.applied).toEqual([]);
    expect(s.bad.chance).toBe(0.15);
  });
});

describe("the roll", () => {
  const league = (): LeagueState => {
    const s = createLeague(7, { ...DEFAULT_CONFIG, humanGmCount: 1 });
    fillRosterGaps(s);
    s.gms.find((g) => g.isHuman)!.teamCode = "KC";
    s.stage = "regularSeason";
    return s;
  };
  const secret = (salt: number) => setHiddenDrawProvider((label) => [...`${salt}|${label}`].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 0x01000193), 0x811c9dc5) >>> 0);

  it("does nothing without a shop", () => {
    const s = league();
    rollFortune(s, "preseason");
    expect(s.randomEvents?.fortune).toBeUndefined();
  });

  it("runs once, lands about as often as the odds say, and never touches owner or fan standing", () => {
    let boosted = 0;
    let base = 0;
    let n = 0;
    for (let salt = 0; salt < 40; salt++) {
      secret(salt);
      const s = league();
      setFortuneProvider(() => [buy("boost", 500)]);
      rollFortune(s, "preseason");
      const once = JSON.stringify(s.randomEvents);
      rollFortune(s, "preseason");
      expect(JSON.stringify(s.randomEvents)).toBe(once);
      for (const [team, roll] of Object.entries(s.randomEvents!.rolls[`${s.season}|preseason`]!)) {
        for (const e of roll.events) expect(["availability", "ratings", "cap"]).toContain(e.category);
        const good = roll.events.some((e) => e.sign === 1);
        if (team === "KC") boosted += good ? 1 : 0;
        else base += good ? 1 : 0;
      }
      n++;
    }
    expect(boosted / n).toBeGreaterThan(0.55);
    expect(base / (n * 31)).toBeGreaterThan(0.11);
    expect(base / (n * 31)).toBeLessThan(0.19);
  });

  it("supersedes (so refunds) a jinx that could not land: the hooded figure already hit that team", () => {
    secret(1);
    const s = league();
    const hit = { resolved: true, branch: "negative", outcome: { targetTeam: "GB" } };
    s.hoodedFigure = { ...s.hoodedFigure, unavailable: [], encountersBySeason: { [s.season - 1]: { x: hit } } } as unknown as LeagueState["hoodedFigure"];
    const jinx = buy("jinx", 1000, "GB", "KC");
    setFortuneProvider(() => [jinx]);
    rollFortune(s, "preseason");
    const gb = s.randomEvents!.fortune![`${s.season}|preseason`]!["GB"]!;
    expect(gb.applied).toEqual([]);
    expect(gb.superseded).toEqual([jinx.id]);
  });

  it("buying can only add to a team's luck: a roll that hit at the base odds still hits", () => {
    for (let salt = 0; salt < 20; salt++) {
      secret(salt);
      const hit = (bought: FortunePurchase[]) => {
        const s = league();
        setFortuneProvider(() => bought);
        rollFortune(s, "preseason");
        return !!s.randomEvents!.rolls[`${s.season}|preseason`]!["KC"]?.events.some((e) => e.sign === 1);
      };
      if (hit([])) expect(hit([buy("boost", 100)])).toBe(true);
    }
  });

  it("says who bought what only once the roll is revealed, and never who was not used", () => {
    secret(3);
    const s = league();
    setFortuneProvider(() => [buy("jinx", 1000, "KC", "GB"), buy("jinx", 100, "KC", "NE")]);
    rollFortune(s, "preseason");
    const hidden = structuredClone(s);
    redactRandomEventsFor(hidden, "x", "KC", () => 0);
    expect(hidden.randomEvents!.fortune).toEqual({});
    expect(JSON.stringify(hidden)).not.toContain('"buyer"');
    const seen = structuredClone(s);
    redactRandomEventsFor(seen, "x", "KC", () => 99);
    const kc = seen.randomEvents!.fortune![`${s.season}|preseason`]!["KC"]!;
    expect(kc.applied.map((a) => a.buyer)).toEqual(["GB"]);
    expect(kc.superseded).toEqual([]);
  });
});
