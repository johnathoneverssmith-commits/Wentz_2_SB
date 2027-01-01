/**
 * Random events — the engine layer. Design: `docs/random_events_design.md`.
 *
 * At each of three checkpoints (end of preseason, the trade deadline, the end
 * of the regular season) every team rolls a count die for how many events it
 * gets, and each event is then drawn from a weighted table of categories. All
 * of it is decided once, written to `state.randomEvents.rolls`, and read back
 * on every later call: a reload, a retry or a second GM's request never rolls
 * again, and the order GMs act in cannot change a single outcome.
 *
 * The randomness is its own: every draw is seeded from the league seed, the
 * season, the checkpoint, the team and the slot, and never touches the game
 * simulation's streams.
 *
 * Every effect is temporary except the owner and fan reputation, which fades
 * a quarter a year (a change of GM starts it again). Ratings are a modifier
 * layer the roster is read through (`squadForGame`), never an edit to the
 * player, so contracts, trade value and development stay on his true rating.
 * Each game records the shifts it was played with (`GameResult.eventRatings`),
 * and a replay reads those, never the events as they stand now.
 */
import type {
  EventAppeal,
  EventCategory,
  EventCheckpoint,
  EventFrequency,
  EventTier,
  GameResult,
  LeagueState,
  Player,
  RandomEvent,
  RandomEventsState,
  Reputation,
  TeamEventRoll,
} from "@/domain";
import { engineOf } from "@/sim/engineMode.ts";
import { availableRoster, statusFor } from "./injuries.ts";
import { seasonShape } from "./leagueFormat.ts";
import { hiddenSeed } from "./hiddenDraws.ts";

export const EVENT_CHECKPOINTS: readonly EventCheckpoint[] = ["preseason", "deadline", "season"];

export const EVENT_FREQUENCIES: readonly EventFrequency[] = ["off", "low", "medium", "high"];

export const EVENT_FREQUENCY_LABEL: Record<EventFrequency, string> = { off: "Off", low: "Low", medium: "Medium", high: "High" };
/** What each level means in play, for the settings screens. */
export const EVENT_FREQUENCY_HINT: Record<EventFrequency, string> = {
  off: "No random events. The league plays exactly as it did before they existed.",
  low: "At the end of the preseason, the trade deadline and the end of the regular season each team gets about 0 to 2 surprises: an injury, a rating swing for the rest of the season, a cap windfall or bill, free-agent appeal, or an owner or fan mood swing. Most are small; ratings changes are the rarest.",
  medium: "Each team gets about 1 to 3 of those surprises at each of the three checkpoints.",
  high: "Each team gets about 2 to 4 of those surprises at each of the three checkpoints.",
};

/** Events the count die's lowest result gives, by setting: Low 0-2, Medium 1-3, High 2-4. */
const BASE_COUNT: Record<EventFrequency, number> = { off: 0, low: 0, medium: 1, high: 2 };

export const TIER_ODDS: readonly [EventTier, number][] = [
  ["minor", 0.5],
  ["moderate", 0.35],
  ["major", 0.15],
];

export const VARIANTS_PER_SIDE = 10;

/** Share of the table, in points, as [good, bad]. Ratings are the rarest. */
export const BASE_WEIGHTS: Record<EventCategory, [number, number]> = {
  availability: [11, 13],
  owner: [10, 10],
  fans: [8, 8],
  cap: [8, 8],
  appeal: [7, 7],
  ratings: [5, 5],
};

/** A few points either way per checkpoint, so each one has its own flavour. */
export const CHECKPOINT_SHIFT: Record<EventCheckpoint, Partial<Record<EventCategory, number>>> = {
  preseason: { ratings: 1, appeal: 1, owner: -1 },
  deadline: { availability: 1, owner: 1, appeal: -1 },
  // ratings only reach the playoffs by now
  season: { fans: 2, owner: 1, ratings: -3 },
};

/** Magnitude of each effect, by tier. */
export const RATING_POINTS: Record<EventTier, number> = { minor: 1, moderate: 2, major: 3 };
export const CAP_MILLIONS: Record<EventTier, number> = { minor: 1, moderate: 2, major: 3 };
export const METER_POINTS: Record<EventTier, number> = { minor: 3, moderate: 6, major: 10 };
export const APPEAL_SCORE: Record<EventTier, number> = { minor: 0.01, moderate: 0.025, major: 0.04 };
/** Games a setback costs: Minor 1, Moderate 2-3, Major 4+ (the agreed tiers). */
export const SETBACK_WEEKS: Record<EventTier, [number, number]> = { minor: [1, 1], moderate: [2, 3], major: [4, 6] };
/** Games an early return saves, at most; a Major clears him outright. */
export const RETURN_WEEKS: Record<EventTier, [number, number]> = { minor: [1, 1], moderate: [2, 3], major: [99, 99] };

/** A repeat on the same player in a season counts for half, then a quarter... */
export const REPEAT_FACTOR = 0.5;
/** How much of the owner and fan reputation is left after a rollover. */
export const REPUTATION_KEEP = 0.75;
/** Reputation is a signed offset from neutral (0): each meter lives in [-40, +40]. */
export const REPUTATION_LIMIT = 40;
/** Job-security points a point of each meter is worth. */
export const OWNER_WEIGHT = 0.5;
export const FAN_WEIGHT = 0.25;

/** Real rating changes are never fractional once read: half-away rounding, so +0.5 and -0.5 are symmetric. */
const roundAway = (n: number): number => Math.sign(n) * Math.round(Math.abs(n));

/**
 * What to tell a player whose chosen frequency is not what the league will do: on the Mock simulator every
 * level plays as Off. Null when the setting is honoured (or Off already). The configured level is left alone.
 */
export function eventsUnavailableNotice(state: LeagueState): string | null {
  const chosen = state.config.eventFrequency ?? "off";
  if (engineOf(state) !== "mock" || chosen === "off") return null;
  return `Random events are set to ${EVENT_FREQUENCY_LABEL[chosen]}, but this league plays on the simplified simulator, which cannot apply them, so none will happen.`;
}

export function eventFrequencyOf(state: LeagueState): EventFrequency {
  // The Mock simulator applies none of an event's effects (no rating shifts, no week-exact sit-outs), so a
  // league that plays on it rolls none rather than silently showing events its games ignore.
  if (engineOf(state) === "mock") return "off";
  return state.config.eventFrequency ?? "off";
}

export const checkpointKey = (season: number, checkpoint: EventCheckpoint): string => `${season}|${checkpoint}`;

/** The same small generator the rest of the league uses, kept local so this module imports nothing heavy. */
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}


function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The stream for one draw. Never shared with a game's, never shared between teams. */
export function streamFor(state: LeagueState, season: number, checkpoint: EventCheckpoint, team: string, what: string): () => number {
  const label = `${state.seed ?? 0}|randomEvents|${season}|${checkpoint}|${team}|${what}`;
  // which event lands where is hidden until it is revealed: the seed alone must not decide it (`hiddenDraws.ts`)
  return mulberry(hiddenSeed(`event|${label}`) ?? hashString(label));
}

export function emptyRandomEvents(): RandomEventsState {
  return { rolls: {}, ratingMods: [], absences: [], capEntries: [], appeal: [], reputation: {} };
}

function ensure(state: LeagueState): RandomEventsState {
  if (!state.randomEvents) state.randomEvents = emptyRandomEvents();
  // a state saved before absences existed
  state.randomEvents.absences ??= [];
  return state.randomEvents;
}

/** What the league has rolled for a checkpoint, or null if it has not been rolled. */
export function rollsFor(state: LeagueState, season: number, checkpoint: EventCheckpoint): Record<string, TeamEventRoll> | null {
  return state.randomEvents?.rolls[checkpointKey(season, checkpoint)] ?? null;
}

/** Whether a checkpoint has been resolved (a checkpoint with no events at all still counts). */
export function checkpointRolled(state: LeagueState, season: number, checkpoint: EventCheckpoint): boolean {
  return rollsFor(state, season, checkpoint) !== null;
}

/** Every event a team has had this season, in order. */
export function eventsOfTeam(state: LeagueState, season: number, team: string): RandomEvent[] {
  const out: RandomEvent[] = [];
  for (const cp of EVENT_CHECKPOINTS) {
    const r = rollsFor(state, season, cp)?.[team];
    if (r) out.push(...r.events);
  }
  return out;
}

// ---- who runs a team -------------------------------------------------------

function gmIdOf(state: LeagueState, team: string): string | null {
  const human = state.gms.find((g) => g.isHuman && g.teamCode === team);
  if (human) return human.id;
  return state.aiGms?.find((g) => g.teamCode === team)?.id ?? null;
}

// ---- weeks -----------------------------------------------------------------

/** First week an effect struck at this checkpoint plays in (playoff rounds continue the numbering). */
export function firstWeekAfter(state: LeagueState, checkpoint: EventCheckpoint): number {
  const shape = seasonShape(state);
  if (checkpoint === "preseason") return 1;
  if (checkpoint === "deadline") return shape.deadlineWeek + 1;
  return shape.regularSeasonWeeks + 1;
}

// ---- eligibility -----------------------------------------------------------

function squadOf(state: LeagueState, team: string): Player[] {
  return Object.values(state.players).filter((p) => p.nfl_team === team && !p.retired && !p.free_agent);
}

function weeksOut(p: Player): number {
  return p.injury_status?.weeks_out_est?.[1] ?? 0;
}

/** Games he still misses from `fromWeek` on, through event absences alone. */
function absenceLeft(re: RandomEventsState | undefined, season: number, playerId: string, fromWeek: number): number {
  let left = 0;
  for (const a of re?.absences ?? []) {
    if (a.playerId === playerId && a.season === season && a.toWeek >= fromWeek) left = Math.max(left, a.toWeek - Math.max(a.fromWeek, fromWeek) + 1);
  }
  return left;
}

/** Whether a Hooded Figure bargain has him off the field when this effect begins. */
function figureHasHim(state: LeagueState, id: string, fromWeek: number): boolean {
  return !!state.hoodedFigure?.unavailable.some((u) => u.playerId === id && (u.untilWeek === null || u.untilWeek >= fromWeek));
}

/**
 * Bargains are filed under the season they were struck in, which is the offseason *before* the year
 * they act on (the encounter comes before the year turns), so this year's are under `season - 1`.
 */
export function figureEncountersFor(state: LeagueState): Record<string, NonNullable<LeagueState["hoodedFigure"]>["encountersBySeason"][number][string]> {
  return state.hoodedFigure?.encountersBySeason[state.season - 1] ?? {};
}

/** A team the Figure targeted this year gets no bad ordinary event on top. */
export function figureHitThisSeason(state: LeagueState, team: string): boolean {
  return Object.values(figureEncountersFor(state)).some((e) => e.resolved && e.branch === "negative" && e.outcome?.targetTeam === team);
}

function pickWeighted<T>(rng: () => number, items: T[], weight: (t: T) => number): T | null {
  let total = 0;
  for (const it of items) total += weight(it);
  if (items.length === 0 || total <= 0) return null;
  let r = rng() * total;
  for (const it of items) {
    r -= weight(it);
    if (r <= 0) return it;
  }
  return items[items.length - 1] ?? null;
}

const starterWeight = (p: Player): number => Math.max(1, (p.overall ?? 50) - 40);

// ---- the draw --------------------------------------------------------------

interface Wedge {
  category: EventCategory;
  sign: 1 | -1;
  weight: number;
}

export function wedgesFor(checkpoint: EventCheckpoint, slot: number): Wedge[] {
  const out: Wedge[] = [];
  for (const category of Object.keys(BASE_WEIGHTS) as EventCategory[]) {
    // a rating change needs something to build on: never the first event
    if (category === "ratings" && slot === 1) continue;
    const shift = CHECKPOINT_SHIFT[checkpoint][category] ?? 0;
    const [good, bad] = BASE_WEIGHTS[category];
    out.push({ category, sign: 1, weight: Math.max(0.5, good + shift) });
    out.push({ category, sign: -1, weight: Math.max(0.5, bad + shift) });
  }
  return out;
}

function drawTier(rng: () => number, odds: readonly (readonly [EventTier, number])[] = TIER_ODDS): EventTier {
  const r = rng();
  let acc = 0;
  for (const [tier, p] of odds) {
    acc += p;
    if (r < acc) return tier;
  }
  return "minor";
}

/**
 * What a fortune shop purchase (`fortune.ts`) does to one event: it moves the chance of its being good, and may change how big it
 * is when it falls on the bought side. It never adds an event, and without one the draw is exactly the ordinary draw.
 */
export interface EventTilt {
  /** added to the chance the event is good (negative: to the chance it is bad) */
  delta: number;
  goodSizes?: readonly (readonly [EventTier, number])[];
  badSizes?: readonly (readonly [EventTier, number])[];
}

/** No purchase moves the chance of a good event past these (a chance already past one is left where it is). */
export const TILT_LIMITS = { floor: 0.25, cap: 0.75 } as const;
/** Never tilted: a bad turn here can get a GM fired. Their chance is what it always was. */
const UNTILTED: ReadonlySet<EventCategory> = new Set(["owner", "fans"]);

/** The wedges with `delta` of probability moved between good and bad, out of the categories that may be tilted. */
export function tiltWedges(open: readonly Wedge[], delta: number): Wedge[] {
  const total = open.reduce((a, w) => a + w.weight, 0);
  const good = open.reduce((a, w) => a + (w.sign === 1 ? w.weight : 0), 0) / total;
  const target = delta > 0 ? Math.min(good + delta, Math.max(good, TILT_LIMITS.cap)) : Math.max(good + delta, Math.min(good, TILT_LIMITS.floor));
  const toward = target > good ? 1 : -1;
  const sum = (sign: number) => open.reduce((a, w) => a + (!UNTILTED.has(w.category) && w.sign === sign ? w.weight : 0), 0);
  const from = sum(-toward);
  const to = sum(toward);
  const moved = Math.min(Math.abs(target - good) * total, from);
  if (moved <= 0 || to <= 0) return [...open];
  return open
    .map((w) => (UNTILTED.has(w.category) ? w : { ...w, weight: w.weight * (w.sign === toward ? (to + moved) / to : (from - moved) / from) }))
    .filter((w) => w.weight > 0);
}

const between = (rng: () => number, [lo, hi]: [number, number]): number => lo + Math.floor(rng() * (hi - lo + 1));

/**
 * Draw one event for a team. A wedge that cannot happen to this team right now
 * (nobody hurt to bring back, a team the Figure hit already) is dropped and the
 * rest renormalised, all inside the same seeded stream, so it is still the
 * same answer for everyone.
 */
export function drawEvent(
  state: LeagueState,
  season: number,
  checkpoint: EventCheckpoint,
  team: string,
  slot: number,
  squad: Player[],
  /** what was bought on this event in the fortune shop */
  tilt?: EventTilt,
): RandomEvent | null {
  const rng = streamFor(state, season, checkpoint, team, `slot${slot}`);
  const from = firstWeekAfter(state, checkpoint);
  const re = state.randomEvents;
  const leftOut = (p: Player): number => Math.max(weeksOut(p), absenceLeft(re, season, p.id, from));
  const free = squad.filter((p) => !figureHasHim(state, p.id, from) && p.holdout !== p.nfl_team);
  // can take a setback: not already sitting or hurt at all
  // and never the last healthy man at his position: a stripped position fields its least-hurt man anyway, so a
  // sole punter "sat out" would still play, and the event would say something the game does not do
  const healthyAt = new Map<string, number>();
  // counted from the men who would actually dress: not hurt, not sat by the Figure, not holding out
  for (const p of free) if (leftOut(p) === 0) healthyAt.set(p.position, (healthyAt.get(p.position) ?? 0) + 1);
  const fit = free.filter((p) => leftOut(p) === 0 && (healthyAt.get(p.position) ?? 0) >= 2);
  // can take a rating change: not already out for good
  const usable = free.filter((p) => leftOut(p) < 3);
  // can come back early: out for at least a game, and not hurt by an event at this very checkpoint
  // (a setback that is cured in the next breath is no story)
  const justHurt = new Set((re?.absences ?? []).filter((a) => a.eventId.startsWith(`${season}|${checkpoint}|`)).map((a) => a.playerId));
  const sore = free.filter((p) => leftOut(p) >= 1 && !justHurt.has(p.id));
  const figured = figureHitThisSeason(state, team);
  const open = wedgesFor(checkpoint, slot).filter((w) => {
    if (figured && w.sign === -1) return false;
    if (w.category === "availability") return w.sign === -1 ? fit.length > 0 : sore.length > 0;
    if (w.category === "ratings") return usable.length > 0;
    return true;
  });
  const wedge = pickWeighted(rng, tilt ? tiltWedges(open, tilt.delta) : open, (w) => w.weight);
  if (!wedge) return null;
  const tier = drawTier(rng, (wedge.sign === 1 ? tilt?.goodSizes : tilt?.badSizes) ?? TIER_ODDS);
  const variant = Math.floor(rng() * VARIANTS_PER_SIDE);
  const base = { id: `${season}|${checkpoint}|${team}|${slot}`, season, checkpoint, teamCode: team, slot, category: wedge.category, sign: wedge.sign, tier, variant };

  switch (wedge.category) {
    case "availability": {
      if (wedge.sign === -1) {
        const p = pickWeighted(rng, fit, starterWeight)!;
        const weeks = between(rng, SETBACK_WEEKS[tier]);
        return { ...base, playerId: p.id, weeks, amount: -weeks };
      }
      const p = pickWeighted(rng, sore, starterWeight)!;
      const weeks = Math.min(between(rng, RETURN_WEEKS[tier]), leftOut(p));
      return { ...base, playerId: p.id, weeks, amount: weeks };
    }
    case "ratings": {
      const p = pickWeighted(rng, usable, starterWeight)!;
      return { ...base, playerId: p.id, amount: wedge.sign * RATING_POINTS[tier] };
    }
    case "cap":
      return { ...base, amount: wedge.sign * CAP_MILLIONS[tier] };
    case "appeal":
      return { ...base, amount: wedge.sign * APPEAL_SCORE[tier] };
    case "owner":
    case "fans":
      return { ...base, amount: wedge.sign * METER_POINTS[tier] };
  }
}

/** For one team at one checkpoint: the tilt on each of its events, told how many it gets. */
export type TeamTilts = (slot: number, count: number) => EventTilt | undefined;

/** The count die, then each event; written down and applied once. */
function rollTeam(state: LeagueState, season: number, checkpoint: EventCheckpoint, team: string, freq: EventFrequency, tilts?: TeamTilts): TeamEventRoll {
  const die = streamFor(state, season, checkpoint, team, "count");
  const countRoll = 1 + Math.floor(die() * 6);
  const count = BASE_COUNT[freq] + Math.floor((countRoll - 1) / 2);
  const squad = squadOf(state, team);
  const events: RandomEvent[] = [];
  for (let slot = 1; slot <= count; slot++) {
    const e = drawEvent(state, season, checkpoint, team, slot, squad, tilts?.(slot, count));
    if (!e) continue;
    events.push(e);
    applyEvent(state, e);
  }
  return { teamCode: team, countRoll, count, events };
}

/**
 * Roll a checkpoint for every team, once. The second call (a reload, a retry,
 * another GM's request, a server restart that replays the stage entry) returns
 * what the first wrote and changes nothing. A checkpoint that has nothing to
 * roll (frequency off, a team with no events) is still recorded, so turning the
 * setting on later cannot roll a checkpoint that has already gone by. Returns
 * the rolls, or an empty record when events are off.
 */
export function rollCheckpointEvents(state: LeagueState, checkpoint: EventCheckpoint, tiltsOf?: (team: string) => TeamTilts | undefined): Record<string, TeamEventRoll> {
  const re = ensure(state);
  const key = checkpointKey(state.season, checkpoint);
  const done = re.rolls[key];
  if (done) return done;
  const freq = eventFrequencyOf(state);
  const rolls: Record<string, TeamEventRoll> = {};
  if (freq !== "off") {
    // teams in a fixed order, so the order of play cannot matter even in principle
    for (const team of Object.keys(state.teams).sort()) rolls[team] = rollTeam(state, state.season, checkpoint, team, freq, tiltsOf?.(team));
  }
  re.rolls[key] = rolls;
  return rolls;
}

/**
 * The stage entries that are checkpoints: into the regular season from the preseason (or its League
 * Developments screen), into the trade deadline, and into the playoffs. Both the single-player store and the
 * league server call this from the one place each already runs a stage's opening logic.
 */
export function checkpointOnEntry(from: string, to: string): EventCheckpoint | null {
  if (to === "regularSeason" && (from === "preseason" || from === "leagueDevelopments")) return "preseason";
  if (to === "tradeDeadline" && from !== "tradeDeadline") return "deadline";
  if (to === "playoffs" && from !== "playoffs") return "season";
  return null;
}

/** Roll whatever checkpoint this stage entry is, if any. Safe to call any number of times. */
export function runCheckpointOnEntry(state: LeagueState, from: string, to: string): EventCheckpoint | null {
  const cp = checkpointOnEntry(from, to);
  if (cp) rollCheckpointEvents(state, cp);
  return cp;
}

// ---- effects ---------------------------------------------------------------

function bumpReputation(state: LeagueState, team: string, key: "owner" | "fans", amount: number): void {
  const re = ensure(state);
  const gmId = gmIdOf(state, team);
  let rep = re.reputation[team];
  if (!rep || rep.gmId !== gmId) rep = re.reputation[team] = { gmId, owner: 0, fans: 0 };
  rep[key] = Math.max(-REPUTATION_LIMIT, Math.min(REPUTATION_LIMIT, Math.round((rep[key] + amount) * 10) / 10));
}

/** Total games he has left from `from`, counting both his injury and any event absence. */
function totalOut(state: LeagueState, p: Player, from: number): number {
  return Math.max(weeksOut(p), absenceLeft(state.randomEvents, state.season, p.id, from));
}

export function applyEvent(state: LeagueState, e: RandomEvent): void {
  const re = ensure(state);
  const from = firstWeekAfter(state, e.checkpoint);
  switch (e.category) {
    case "availability": {
      const p = e.playerId ? state.players[e.playerId] : undefined;
      if (!p || !e.weeks) return;
      const cur = totalOut(state, p, from);
      if (e.sign === -1) {
        // never shortens, never changes an injury he already has
        if (e.weeks <= cur) return;
        p.injury_status = {
          status: statusFor(e.weeks),
          weeks_out_est: [e.weeks, e.weeks],
          description: p.injury_status?.description ?? "undisclosed",
        };
        re.absences.push({ eventId: e.id, playerId: p.id, season: e.season, fromWeek: from, toWeek: from + e.weeks - 1 });
        return;
      }
      // an early return only ever shaves games off
      const left = Math.max(0, cur - e.weeks);
      if (left >= cur) return;
      const inj = p.injury_status;
      if (left === 0) p.injury_status = null;
      else if (inj) p.injury_status = { ...inj, status: statusFor(left), weeks_out_est: [Math.min(inj.weeks_out_est?.[0] ?? left, left), left] };
      re.absences = re.absences.flatMap((a) => {
        if (a.playerId !== p.id || a.season !== e.season || a.toWeek < from) return [a];
        const toWeek = from + left - 1;
        return toWeek < Math.max(a.fromWeek, from) ? [] : [{ ...a, toWeek: Math.min(a.toWeek, toWeek) }];
      });
      return;
    }
    case "ratings": {
      if (!e.playerId) return;
      // earlier events on him this season (the one being applied is not in the list yet)
      let prior = 0;
      for (const m of re.ratingMods) if (m.playerId === e.playerId && m.season === e.season) prior++;
      re.ratingMods.push({ eventId: e.id, playerId: e.playerId, season: e.season, fromWeek: from, delta: e.amount * Math.pow(REPEAT_FACTOR, prior) });
      return;
    }
    case "cap": {
      // good news helps the league year in hand (the next one once this year's games are over);
      // bad news is next year's
      const status: "pending" | "active" = e.sign === 1 && e.checkpoint !== "season" ? "active" : "pending";
      re.capEntries.push({ eventId: e.id, teamCode: e.teamCode, amount: e.amount, status });
      return;
    }
    case "appeal": {
      const market: EventAppeal["market"] = e.checkpoint === "season" ? "offseason" : "midseason";
      re.appeal.push({ eventId: e.id, teamCode: e.teamCode, season: e.season, market, value: e.amount });
      return;
    }
    case "owner":
      bumpReputation(state, e.teamCode, "owner", e.amount);
      return;
    case "fans":
      bumpReputation(state, e.teamCode, "fans", e.amount);
      return;
  }
}

// ---- reading the effects ---------------------------------------------------

export type RatingPhase = "PRE" | "REG" | "POST";

/** Players sat down for a game by an event. Preseason games never carry one: the first checkpoint comes after them. */
export function eventAbsentIds(state: LeagueState, phase: RatingPhase, week: number): ReadonlySet<string> {
  const out = new Set<string>();
  if (phase === "PRE") return out;
  for (const a of state.randomEvents?.absences ?? []) {
    if (a.season === state.season && a.fromWeek <= week && week <= a.toWeek) out.add(a.playerId);
  }
  return out;
}

/** The net rating shift each player carries into a game, by id (rounded, nonzero only). */
export function eventRatingDeltas(state: LeagueState, phase: RatingPhase, week: number): Map<string, number> {
  const net = new Map<string, number>();
  const mods = state.randomEvents?.ratingMods;
  if (!mods || mods.length === 0 || phase === "PRE") return net;
  for (const m of mods) {
    if (m.season !== state.season || week < m.fromWeek) continue;
    net.set(m.playerId, (net.get(m.playerId) ?? 0) + m.delta);
  }
  for (const [id, d] of net) {
    const r = roundAway(d);
    if (r === 0) net.delete(id);
    else net.set(id, r);
  }
  return net;
}

/**
 * The roster as the simulator should see it for a game: the healthy squad with
 * any event absence sat out, and each player's rating shifted by the events in
 * force. A shifted player is a copy (the real rating, his contract and his
 * value are untouched) and every attribute the engine reads moves with
 * `overall`. Also returns the shifts, for the game to record.
 */
export function squadForGame(
  state: LeagueState,
  roster: Player[],
  phase: RatingPhase,
  week: number,
): { squad: Player[]; deltas: Record<string, number> } {
  const absent = eventAbsentIds(state, phase, week);
  const playing = availableRoster(roster, absent.size ? absent : undefined);
  const net = eventRatingDeltas(state, phase, week);
  if (net.size === 0) return { squad: playing, deltas: {} };
  const deltas: Record<string, number> = {};
  for (const p of playing) {
    const d = net.get(p.id);
    if (d) deltas[p.id] = d;
  }
  return { squad: applyRatingDeltas(playing, deltas), deltas };
}

/** Apply recorded shifts to a roster: copies for the shifted players, the rest untouched. Used by games and by their replays. */
export function applyRatingDeltas(players: Player[], deltas: Record<string, number> | undefined): Player[] {
  if (!deltas) return players;
  return players.map((p) => {
    const d = deltas[p.id];
    if (!d) return p;
    const clamp = (v: number) => Math.max(1, Math.min(99, v + d));
    const attributes: Record<string, number> = {};
    for (const [k, v] of Object.entries(p.attributes)) attributes[k] = typeof v === "number" ? clamp(v) : v;
    return { ...p, overall: clamp(p.overall), attributes };
  });
}

/** The shifts to record on a finished game: only its two teams' players. */
export function eventRatingsOfGame(state: LeagueState, phase: RatingPhase, week: number, teams: readonly string[]): Record<string, number> | undefined {
  const net = eventRatingDeltas(state, phase, week);
  if (net.size === 0) return undefined;
  const out: Record<string, number> = {};
  for (const [id, d] of net) {
    const t = state.players[id]?.nfl_team;
    if (t && teams.includes(t)) out[id] = d;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Cap room an event has handed a team for the league year in hand, in $M. */
export function eventCapReliefFor(state: LeagueState, team: string): number {
  let relief = 0;
  for (const c of state.randomEvents?.capEntries ?? []) {
    if (c.teamCode === team && c.status === "active" && c.amount > 0) relief += c.amount;
  }
  return Math.round(relief * 10) / 10;
}

/** What is still to land on a team's cap when the year turns: costs positive, relief negative. For next-year commitments. */
export function eventCapPendingFor(state: LeagueState, team: string): number {
  let owed = 0;
  for (const c of state.randomEvents?.capEntries ?? []) if (c.teamCode === team && c.status === "pending") owed -= c.amount;
  return Math.round(owed * 10) / 10;
}

/** The flat bonus or penalty on a team's free-agent offers in the open market. */
export function eventAppealFor(state: LeagueState, team: string, market: "offseason" | "midseason"): number {
  let v = 0;
  for (const a of state.randomEvents?.appeal ?? []) {
    if (a.teamCode === team && a.market === market && a.season === state.season) v += a.value;
  }
  return Math.round(v * 1000) / 1000;
}

export function reputationOf(state: LeagueState, team: string): Reputation {
  const rep = state.randomEvents?.reputation[team];
  const gmId = gmIdOf(state, team);
  return rep && rep.gmId === gmId ? rep : { gmId, owner: 0, fans: 0 };
}

/** What a GM's standing with the owner and the fans adds to their job-security score. */
export function reputationPoints(state: LeagueState, team: string): number {
  const rep = reputationOf(state, team);
  return Math.round((rep.owner * OWNER_WEIGHT + rep.fans * FAN_WEIGHT) * 10) / 10;
}

// ---- the turn of the year --------------------------------------------------

/**
 * The league year turns at the start of the offseason (`finalizeSeason`, right after contracts
 * age and dead money clears): relief that helped the year just played ends, relief held back
 * for the year ahead begins, and costs held back are charged now, as dead money, once. Calling
 * it again in the same season does nothing.
 */
export function turnEventCapYear(state: LeagueState): void {
  const re = state.randomEvents;
  if (!re || re.capTurnSeason === state.season) return;
  re.capTurnSeason = state.season;
  const next: typeof re.capEntries = [];
  for (const c of re.capEntries) {
    if (c.status === "active") continue; // the year it helped is over
    if (c.amount > 0) {
      next.push({ ...c, status: "active" });
      continue;
    }
    const team = state.teams[c.teamCode];
    if (team) team.cap.dead = Math.round(((team.cap.dead ?? 0) - c.amount) * 10) / 10;
  }
  re.capEntries = next;
}

/**
 * Run once as the new season begins: last year's modifiers, absences and appeal go, and
 * reputation fades a quarter. The games already played keep what they were played with.
 */
export function rolloverRandomEvents(state: LeagueState): void {
  const re = state.randomEvents;
  if (!re) return;
  re.ratingMods = re.ratingMods.filter((m) => m.season >= state.season);
  re.absences = (re.absences ?? []).filter((a) => a.season >= state.season);
  re.appeal = re.appeal.filter((a) => a.season >= state.season);
  for (const rep of Object.values(re.reputation)) {
    rep.owner = Math.round(rep.owner * REPUTATION_KEEP * 10) / 10;
    rep.fans = Math.round(rep.fans * REPUTATION_KEEP * 10) / 10;
  }
  // keep the last few seasons' rolls for the history, not the whole career
  for (const key of Object.keys(re.rolls)) if (Number(key.split("|")[0]) < state.season - 2) delete re.rolls[key];
  for (const key of Object.keys(re.fortune ?? {})) if (Number(key.split("|")[0]) < state.season - 2) delete re.fortune![key];
}

/**
 * Which checkpoints a viewer may read. A checkpoint's events are rolled when the block they affect is
 * simulated, which is before anyone has watched the block before it; a GM sees them once their own
 * reveal marker has passed that earlier block. Earlier seasons are history and always visible.
 */
export function checkpointRevealedFor(state: LeagueState, _gmId: string, season: number, checkpoint: EventCheckpoint, reveal: (phase: "PRE" | "REG") => number): boolean {
  if (season < state.season) return true;
  const shape = seasonShape(state);
  // the preseason's games, and every GM's marker for them, are wiped on the way into the regular season (`preseasonWipe.ts`), so
  // a GM who has watched a regular-season week is past that block too; without this they would stay hidden all season
  if (checkpoint === "preseason") return reveal("PRE") >= shape.preseasonWeeks || reveal("REG") >= 1;
  if (checkpoint === "deadline") return reveal("REG") >= shape.deadlineWeek;
  return reveal("REG") >= shape.regularSeasonWeeks;
}

/**
 * The league document as one viewer may read it, in place. Removes: checkpoints this GM has not reached,
 * the owner and fan events of CPU teams (private to nobody-in-particular: no human runs them), every
 * team's reputation but the viewer's own, and the effect records that belong to a hidden checkpoint.
 * Events on a human GM's team stay public. Never rolls or applies anything.
 */
export function redactRandomEventsFor(state: LeagueState, gmId: string, teamCode: string | null, reveal: (phase: "PRE" | "REG") => number): void {
  const re = state.randomEvents;
  if (!re) return;
  const human = new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode as string));
  const hiddenPrefixes: string[] = [];
  const hiddenBumps = { owner: 0, fans: 0 };
  for (const [key, roll] of Object.entries(re.rolls)) {
    const [seasonText, checkpoint] = key.split("|");
    const season = Number(seasonText);
    if (!checkpointRevealedFor(state, gmId, season, checkpoint as EventCheckpoint, reveal)) {
      hiddenPrefixes.push(`${key}|`);
      for (const r of Object.values(roll)) for (const e of r.events) if (e.teamCode === teamCode && (e.category === "owner" || e.category === "fans")) hiddenBumps[e.category] += e.amount;
      delete re.rolls[key];
      continue;
    }
    for (const r of Object.values(roll)) {
      r.events = r.events.filter((e) => (e.category !== "owner" && e.category !== "fans") || human.has(e.teamCode) || e.teamCode === teamCode);
      r.count = r.events.length;
    }
  }
  const hidden = (id: string): boolean => hiddenPrefixes.some((p) => id.startsWith(p));
  // the sit-outs of a checkpoint not yet reached: an event injury is the one the report shows as "undisclosed"
  // (an engine injury always names itself), so the report must not carry it ahead of the pop-up
  const hiddenAbsent = new Set(re.absences.filter((a) => hidden(a.eventId)).map((a) => a.playerId));
  for (const id of hiddenAbsent) {
    const p = state.players[id];
    if (p?.injury_status?.description === "undisclosed") p.injury_status = null;
  }
  // the shifts a game was played with belong to its checkpoint: a game does not tell what it has not been
  // told to the viewer yet. Past seasons are history, so only this season's games are ever affected.
  const hiddenShift = (g: GameResult): boolean => {
    if (g.phase === "PRE") return false;
    const seen = (cp: EventCheckpoint) => !hiddenPrefixes.includes(`${state.season}|${cp}|`);
    const shape = seasonShape(state);
    if (g.phase !== "REG" || g.week > shape.regularSeasonWeeks) return !seen("season") || !seen("deadline") || !seen("preseason");
    return !seen("preseason") || (g.week > shape.deadlineWeek && !seen("deadline"));
  };
  for (const g of state.games) if (g.eventRatings && hiddenShift(g)) delete g.eventRatings;
  // who bought what is told with the roll it was bought on, and unused purchases are nobody else's business
  for (const [key, teams] of Object.entries(re.fortune ?? {})) {
    if (hiddenPrefixes.includes(`${key}|`)) delete re.fortune![key];
    else for (const t of Object.values(teams)) t.superseded = [];
  }
  re.ratingMods = re.ratingMods.filter((m) => !hidden(m.eventId));
  re.absences = re.absences.filter((a) => !hidden(a.eventId));
  re.capEntries = re.capEntries.filter((c) => !hidden(c.eventId));
  re.appeal = re.appeal.filter((a) => !hidden(a.eventId));
  const mine = teamCode ? re.reputation[teamCode] : undefined;
  re.reputation = {};
  if (teamCode && mine) {
    const clamp = (x: number) => Math.max(-REPUTATION_LIMIT, Math.min(REPUTATION_LIMIT, Math.round(x * 10) / 10));
    re.reputation[teamCode] = { ...mine, owner: clamp(mine.owner - hiddenBumps.owner), fans: clamp(mine.fans - hiddenBumps.fans) };
  }
}
