/**
 * The fortune shop's rules (odds tilting): GMs pay points to tilt the league's EXISTING random events (`randomEvents.ts`), at the
 * end of the preseason and at the trade deadline. A purchase changes how likely a team's events are to be good or bad, and how
 * big they are; it never adds an event, and a team nobody bought anything on draws exactly what it would have drawn with no shop.
 * Spec: Agent C's `SHOP_SPEC_SMALLEST.md`, revision 3; the ladder is approved as a PLAYTEST starting point. Every number lives in
 * `FORTUNE` below and in `TILT_LIMITS`, and nowhere else.
 *
 * Pure rules. The server supplies the purchases (`setFortuneProvider`) for the length of a league transaction and the dice
 * come off the league's hidden key (`hiddenDraws.ts`), so nothing here can be predicted or replayed by a client.
 */
import type { EventCheckpoint, EventTier, FortuneApplied, LeagueState } from "@/domain";
import {
  checkpointKey,
  checkpointOnEntry,
  checkpointRolled,
  eventFrequencyOf,
  figureHitThisSeason,
  rollCheckpointEvents,
  streamFor,
  type TeamTilts,
} from "./randomEvents.ts";

/** Percent of the time each size is drawn. "major" is what the shop calls severe. */
export type Sizes = Record<EventTier, number>;

export interface Tier {
  price: number;
  /** added to the chance of the bought side (good for a Boost) */
  add: number;
  /** the same for a Jinx (the bad side) */
  jinxAdd: number;
  /** every one of the team's events at the checkpoint, or one of them */
  all: boolean;
  /** how big a tilted event is when it falls on the bought side */
  sizes: Sizes;
  /** may it be bought against another team */
  jinx: boolean;
  /** how many of a season's checkpoints it covers, paid in equal parts */
  windows: 1 | 2;
}

const sizes = (minor: number, moderate: number, major: number): Sizes => ({ minor, moderate, major });

export const FORTUNE = {
  ladder: [
    { price: 100, add: 0.06, jinxAdd: 0.06, all: false, sizes: sizes(50, 35, 15), jinx: true, windows: 1 },
    { price: 250, add: 0.21, jinxAdd: 0.21, all: false, sizes: sizes(50, 35, 15), jinx: true, windows: 1 },
    { price: 500, add: 0.21, jinxAdd: 0.21, all: true, sizes: sizes(35, 45, 20), jinx: true, windows: 1 },
    { price: 750, add: 0.26, jinxAdd: 0.24, all: true, sizes: sizes(10, 45, 45), jinx: true, windows: 1 },
    { price: 1100, add: 0.26, jinxAdd: 0, all: true, sizes: sizes(10, 45, 45), jinx: false, windows: 2 },
  ] as readonly Tier[],
  /** own team, bought blind: added to the chance that every event is good */
  protect: [
    { price: 100, add: 0.05 },
    { price: 300, add: 0.15 },
  ],
} as const;

export const FORTUNE_WINDOWS = ["preseason", "deadline"] as const;
export type FortuneWindow = (typeof FORTUNE_WINDOWS)[number];
export type FortuneKind = "boost" | "jinx" | "protect";
export const FORTUNE_KINDS: readonly FortuneKind[] = ["boost", "jinx", "protect"];

export interface FortunePurchase {
  id: string;
  window: FortuneWindow;
  kind: FortuneKind;
  buyer: string;
  target: string;
  /** what was paid for this checkpoint (half the price of a two-checkpoint purchase) */
  price: number;
  /** order of purchase, smaller first */
  seq: number;
}

/** The prices each kind can be bought at. */
export function pricesFor(kind: FortuneKind): number[] {
  if (kind === "protect") return FORTUNE.protect.map((p) => p.price);
  return FORTUNE.ladder.filter((t) => kind === "boost" || t.jinx).map((t) => t.price);
}

/** The tier a row was bought at, whether it holds the whole price or one checkpoint's part of it. */
export const tierOf = (paid: number): Tier | undefined => FORTUNE.ladder.find((t) => t.price === paid) ?? FORTUNE.ladder.find((t) => t.windows > 1 && t.price / t.windows === paid);

export interface Plan {
  boost?: FortunePurchase | undefined;
  jinx?: FortunePurchase | undefined;
  protect?: FortunePurchase | undefined;
  /** bought but of no use (a cheaper jinx, a shielded team, a team that can get no bad event): refunded at the reveal */
  superseded: FortunePurchase[];
}

/** Which of the purchases on one team count. `shielded`: jinxed at the last checkpoint. `figured`: the hooded figure hit it. */
export function planFor(purchases: readonly FortunePurchase[], shielded: boolean, figured: boolean): Plan {
  const plan: Plan = { superseded: [] };
  for (const kind of FORTUNE_KINDS) {
    const [first, ...rest] = purchases.filter((p) => p.kind === kind).sort((a, b) => b.price - a.price || a.seq - b.seq);
    plan.superseded.push(...rest);
    if (!first) continue;
    // a team the figure hit gets no bad event at all, so there is nothing to jinx or protect against
    if ((kind === "jinx" && (shielded || figured)) || (kind === "protect" && figured)) plan.superseded.push(first);
    else plan[kind] = first;
  }
  return plan;
}

const odds = (s: Sizes): [EventTier, number][] => [["minor", s.minor / 100], ["moderate", s.moderate / 100], ["major", s.major / 100]];

/** The tilt on each of a team's events. A tier that covers one event picks it with its own hidden draw. */
export function tiltsFor(plan: Plan, pick: (kind: "boost" | "jinx", count: number) => number): TeamTilts | undefined {
  if (!plan.boost && !plan.jinx && !plan.protect) return undefined;
  const protect = FORTUNE.protect.find((p) => p.price === plan.protect?.price)?.add ?? 0;
  return (slot, count) => {
    const on = (kind: "boost" | "jinx"): Tier | undefined => {
      const t = plan[kind] && tierOf(plan[kind]!.price);
      return t && (t.all || slot === pick(kind, count)) ? t : undefined;
    };
    const boost = on("boost");
    const jinx = on("jinx");
    if (!boost && !jinx && !protect) return undefined;
    return {
      delta: (boost?.add ?? 0) - (jinx?.jinxAdd ?? 0) + protect,
      ...(boost ? { goodSizes: odds(boost.sizes) } : {}),
      ...(jinx ? { badSizes: odds(jinx.sizes) } : {}),
    };
  };
}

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
 * The checkpoint's random events, tilted by what was bought, and the record of which purchases took part. Without a shop, outside
 * the two windows or a second time it is exactly `rollCheckpointEvents`. Call where the stage entry's events are rolled.
 */
export function rollEventsWithFortune(state: LeagueState, from: string, to: string): EventCheckpoint | null {
  const cp = checkpointOnEntry(from, to);
  if (!cp) return null;
  const season = state.season;
  const bought = cp === "season" ? null : provider?.(season);
  if (!bought || cp === "season" || eventFrequencyOf(state) === "off" || checkpointRolled(state, season, cp)) {
    rollCheckpointEvents(state, cp);
    return cp;
  }
  const plans = new Map<string, Plan>();
  for (const team of Object.keys(state.teams)) {
    const own = bought.filter((p) => p.window === cp && p.target === team);
    if (own.length) plans.set(team, planFor(own, shieldedAt(state, season, cp, team), figureHitThisSeason(state, team)));
  }
  const rolls = rollCheckpointEvents(state, cp, (team) => {
    const plan = plans.get(team);
    return plan && tiltsFor(plan, (kind, count) => 1 + Math.floor(streamFor(state, season, cp, team, `tilt-pick-${kind}`)() * count));
  });
  const out: NonNullable<NonNullable<LeagueState["randomEvents"]>["fortune"]>[string] = {};
  for (const [team, plan] of [...plans].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let used = [plan.boost, plan.jinx, plan.protect].filter((p): p is FortunePurchase => !!p);
    const superseded = [...plan.superseded];
    // no event this time (only the Low setting can give none): everything bought on the team goes back
    if (!rolls[team]?.events.length) {
      superseded.push(...used);
      used = [];
    }
    const applied: FortuneApplied[] = used.map((p) => ({ id: p.id, kind: p.kind, buyer: p.buyer, price: p.price }));
    out[team] = { applied, superseded: superseded.map((p) => p.id), jinxLanded: used.some((p) => p.kind === "jinx") };
  }
  (state.randomEvents!.fortune ??= {})[checkpointKey(season, cp)] = out;
  return cp;
}
