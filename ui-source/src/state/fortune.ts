/**
 * The fortune shop's rules (odds tilting): one fortune roll per team at the end of the preseason and at the trade deadline,
 * which GMs can pay points to tilt. Spec: Agent C's `SHOP_SPEC_SMALLEST.md`; the ladder is approved as a PLAYTEST starting
 * point, the Protect and Raise numbers are proposals. Every number lives in `FORTUNE` below and nowhere else.
 *
 * Pure rules. The server supplies the purchases (`setFortuneProvider`) for the length of a league transaction and the dice
 * come off the league's hidden key (`hiddenDraws.ts`), so nothing here can be predicted or replayed by a client. Good and bad
 * are two separate rolls; a purchase only ever raises or lowers the chance its own roll is compared with, so buying never
 * re-draws anything.
 */
import type { EventCheckpoint, EventTier, FortuneApplied, LeagueState, RandomEvent } from "@/domain";
import { engineOf } from "@/sim/engineMode.ts";
import { applyEvent, checkpointKey, drawEvent, emptyRandomEvents, streamFor } from "./randomEvents.ts";

/** Percent of the time each size is drawn. "major" is what the shop calls severe. */
export type Sizes = Record<EventTier, number>;

export interface Tier {
  price: number;
  /** chance of each roll this tier buys */
  chance: number;
  sizes: Sizes;
  rolls: number;
  /** may it be bought against another team */
  jinx: boolean;
}

const sizes = (minor: number, moderate: number, major: number): Sizes => ({ minor, moderate, major });

export const FORTUNE = {
  base: { chance: 0.15, sizes: sizes(50, 35, 15) },
  /** no good or bad chance is ever above this */
  cap: 0.75,
  ladder: [
    { price: 100, chance: 0.35, sizes: sizes(50, 35, 15), rolls: 1, jinx: true },
    { price: 300, chance: 0.6, sizes: sizes(20, 60, 20), rolls: 1, jinx: true },
    { price: 500, chance: 0.75, sizes: sizes(10, 45, 45), rolls: 1, jinx: true },
    { price: 750, chance: 0.75, sizes: sizes(0, 25, 75), rolls: 1, jinx: true },
    { price: 1000, chance: 0.75, sizes: sizes(0, 0, 100), rolls: 1, jinx: true },
    { price: 2000, chance: 0.75, sizes: sizes(0, 0, 100), rolls: 2, jinx: false },
  ] as readonly Tier[],
  protect: [
    { price: 100, factor: 0.5 },
    { price: 300, factor: 0.25 },
  ],
  raise: { price: 50, points: 20 },
} as const;

export const FORTUNE_WINDOWS = ["preseason", "deadline"] as const;
export type FortuneWindow = (typeof FORTUNE_WINDOWS)[number];
export type FortuneKind = "boost" | "jinx" | "protect" | "raise";
export const FORTUNE_KINDS: readonly FortuneKind[] = ["boost", "jinx", "protect", "raise"];

export interface FortunePurchase {
  id: string;
  window: FortuneWindow;
  kind: FortuneKind;
  buyer: string;
  target: string;
  price: number;
  /** order of purchase, smaller first */
  seq: number;
}

/** The prices each kind can be bought at. */
export function pricesFor(kind: FortuneKind): number[] {
  if (kind === "protect") return FORTUNE.protect.map((p) => p.price);
  if (kind === "raise") return [FORTUNE.raise.price];
  return FORTUNE.ladder.filter((t) => kind === "boost" || t.jinx).map((t) => t.price);
}

const tierAt = (price: number): Tier | undefined => FORTUNE.ladder.find((t) => t.price === price);

/** Would a Raise change anything on a roll with these sizes? */
export const raisable = (s: Sizes): boolean => s.minor > 0 || s.moderate > 0;

function raise(s: Sizes, points: number): Sizes {
  const fromMinor = Math.min(points, s.minor);
  const fromModerate = Math.min(points - fromMinor, s.moderate);
  return sizes(s.minor - fromMinor, s.moderate - fromModerate, s.major + fromMinor + fromModerate);
}

export interface Odds {
  chance: number;
  sizes: Sizes;
  rolls: number;
}

export interface Tilt {
  good: Odds;
  bad: Odds;
  applied: FortunePurchase[];
  /** bought but not used (a dearer jinx, a second raise, a shielded target, nothing that could happen): refunded at the reveal */
  superseded: FortunePurchase[];
}

/** One team's odds from what was bought on it. Order: tier, then Raise, then Protect, then the cap. */
export function tiltFor(purchases: readonly FortunePurchase[], shielded: boolean): Tilt {
  const applied: FortunePurchase[] = [];
  const superseded: FortunePurchase[] = [];
  const of = (kind: FortuneKind) => purchases.filter((p) => p.kind === kind).sort((a, b) => b.price - a.price || a.seq - b.seq);
  const take = (list: FortunePurchase[], use: boolean): FortunePurchase | undefined => {
    const [first, ...rest] = list;
    superseded.push(...rest);
    if (first) (use ? applied : superseded).push(first);
    return use ? first : undefined;
  };
  const boost = take(of("boost"), true);
  const jinx = take(of("jinx"), !shielded);
  const protect = take(of("protect"), true);
  const oddsOf = (p: FortunePurchase | undefined): Odds => {
    const t = p && tierAt(p.price);
    return t ? { chance: t.chance, sizes: t.sizes, rolls: t.rolls } : { chance: FORTUNE.base.chance, sizes: FORTUNE.base.sizes, rolls: 1 };
  };
  const good = oddsOf(boost);
  const bad = oddsOf(jinx);
  if (take(of("raise"), raisable(good.sizes) || raisable(bad.sizes))) {
    good.sizes = raise(good.sizes, FORTUNE.raise.points);
    bad.sizes = raise(bad.sizes, FORTUNE.raise.points);
  }
  const factor = FORTUNE.protect.find((p) => p.price === protect?.price)?.factor ?? 1;
  good.chance = Math.min(FORTUNE.cap, good.chance);
  bad.chance = Math.min(FORTUNE.cap, bad.chance * factor);
  return { good, bad, applied, superseded };
}

export function sizeFrom(s: Sizes, u: number): EventTier {
  const x = u * (s.minor + s.moderate + s.major);
  return x < s.minor ? "minor" : x < s.minor + s.moderate ? "moderate" : "major";
}

/** What a fortune roll may hit: never an owner's or the fans' standing (it could get a GM fired). */
const CATEGORIES = ["availability", "ratings", "cap"] as const;
/** Fortune events sit beside the ordinary ones, in slots the count die never reaches. */
export const FORTUNE_SLOT = { good: 11, bad: 21 } as const;

let provider: ((season: number) => readonly FortunePurchase[] | null) | null = null;
/** Installed by the server. Null (from the call, or no provider) means this league has no fortune shop. */
export function setFortuneProvider(fn: ((season: number) => readonly FortunePurchase[] | null) | null): void {
  provider = fn;
}

/** The roll before this one: the preseason follows last season's deadline, the deadline follows the preseason. */
export const previousKey = (season: number, window: FortuneWindow): string => (window === "deadline" ? checkpointKey(season, "preseason") : checkpointKey(season - 1, "deadline"));

export const shieldedAt = (state: LeagueState, season: number, window: FortuneWindow, team: string): boolean =>
  !!state.randomEvents?.fortune?.[previousKey(season, window)]?.[team]?.jinxLanded;

/**
 * Roll the fortune of every team for this checkpoint, once. Does nothing outside the two windows, without a shop, or a second
 * time. Call right after the checkpoint's ordinary events (`runCheckpointOnEntry`) and before the block is simulated.
 */
export function rollFortune(state: LeagueState, checkpoint: EventCheckpoint | null): void {
  if (checkpoint !== "preseason" && checkpoint !== "deadline") return;
  const season = state.season;
  const bought = provider?.(season);
  if (!bought || engineOf(state) === "mock") return;
  const re = (state.randomEvents ??= emptyRandomEvents());
  const key = checkpointKey(season, checkpoint);
  if (re.fortune?.[key]) return;
  const out: NonNullable<typeof re.fortune>[string] = {};
  const rolls = (re.rolls[key] ??= {});
  for (const team of Object.keys(state.teams).sort()) {
    const tilt = tiltFor(
      bought.filter((p) => p.window === checkpoint && p.target === team),
      shieldedAt(state, season, checkpoint, team),
    );
    const squad = Object.values(state.players).filter((p) => p.nfl_team === team && !p.retired && !p.free_agent);
    const events: RandomEvent[] = [];
    let jinxLanded = false;
    const nothingCanHappen = new Set<"good" | "bad">();
    for (const [name, sign] of [["good", 1], ["bad", -1]] as const) {
      const odds = tilt[name];
      // asked before the die, so a purchase that could not land is refunded whether or not its roll would have hit
      // (e.g. the hooded figure has already hit this team, so nothing bad can). A probe: it applies and draws nothing shared.
      if (!drawEvent(state, season, checkpoint, team, FORTUNE_SLOT[name], squad, { sign, tier: "minor", categories: CATEGORIES })) nothingCanHappen.add(name);
      for (let k = 0; k < odds.rolls; k++) {
        const die = streamFor(state, season, checkpoint, team, `fortune-${name}-${k}`);
        if (die() >= odds.chance) continue;
        const e = drawEvent(state, season, checkpoint, team, FORTUNE_SLOT[name] + k, squad, { sign, tier: sizeFrom(odds.sizes, die()), categories: CATEGORIES });
        if (!e) continue;
        events.push(e);
        applyEvent(state, e);
        if (sign === -1 && tilt.applied.some((p) => p.kind === "jinx")) jinxLanded = true;
      }
    }
    if (events.length) {
      const roll = (rolls[team] ??= { teamCode: team, countRoll: 0, count: 0, events: [] });
      roll.events = [...roll.events, ...events];
    }
    const wasted = (p: FortunePurchase): boolean =>
      p.kind === "boost" ? nothingCanHappen.has("good") : p.kind === "raise" ? nothingCanHappen.size === 2 : nothingCanHappen.has("bad");
    tilt.superseded.push(...tilt.applied.filter(wasted));
    tilt.applied = tilt.applied.filter((p) => !wasted(p));
    if (tilt.applied.length || tilt.superseded.length) {
      const applied: FortuneApplied[] = tilt.applied.map((p) => ({ id: p.id, kind: p.kind, buyer: p.buyer, price: p.price }));
      out[team] = { applied, superseded: tilt.superseded.map((p) => p.id), jinxLanded };
    }
  }
  (re.fortune ??= {})[key] = out;
}
