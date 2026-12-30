/**
 * The book's probability model.
 *
 * What it may read: the public rosters (position, overall and attributes of every non-retired, signed player),
 * the public schedule, the divisions, the league's talent-impact setting and the engine's reference pool. That is all.
 *
 * What it must never read: `state.games` (the scores of a block that has already been simulated sit in there,
 * hidden only by redaction on the way out), injuries, depth charts, game plans, seeds, staff, reveal markers, or
 * anything about whether a block has been prepared. The functions here take a `PricingInput` that does not
 * have those fields at all, so they cannot be reached from a price by accident.
 *
 * Expected points come from the engine's own roster shifts through a linear map fitted to replays (`analysis/economy/betting-fit`).
 * Futures are priced with a small Monte Carlo of the season. It uses its own generator, seeded from the league
 * and the ratings (so the same inputs always print the same price: no free rerolls), and it never touches the
 * simulation's random stream.
 */
import { Roster } from "../../../src/engine/roster.js";
import type { Player } from "../../../src/schema/player.js";
import { HOLD, MAX_ODDS_X100, MIN_ODDS_X100, PRICING } from "./config.js";
import { TERMS, pointsTerms } from "./matchup.js";

export interface PricingPlayer {
  position: string;
  overall: number;
  nfl_team: string;
  id?: string;
  attributes?: Record<string, number>;
}
export interface PricingGame {
  week: number;
  homeTeam: string;
  awayTeam: string;
}
export interface PricingInput {
  leagueId: string;
  season: number;
  players: readonly PricingPlayer[];
  /** regular-season schedule */
  schedule: readonly PricingGame[];
  /** team code -> { conference, division } */
  teams: Readonly<Record<string, { conference: string; division: string }>>;
  /** 1 realistic, 1.5 amplified, 2 extreme: the engine's talent scale */
  talentScale: number;
}

/**
 * A team as the book sees it: its default depth chart from the public ratings. The matchups it is priced in are worked out from
 * the engine's own roster shifts (`matchup.ts`), so there is no separate notion of strength to drift from what is simulated.
 */
export interface TeamStrength {
  roster: Roster;
  talentScale: number;
}

const strengthCache = new WeakMap<readonly PricingPlayer[], Map<string, Record<string, TeamStrength>>>();

/** Every team's depth chart, built once per set of players. */
export function teamStrengths(input: Pick<PricingInput, "players" | "talentScale">, codes: readonly string[]): Record<string, TeamStrength> {
  const key = `${input.talentScale}|${codes.join(",")}`;
  let byKey = strengthCache.get(input.players);
  if (!byKey) strengthCache.set(input.players, (byKey = new Map()));
  const hit = byKey.get(key);
  if (hit) return hit;
  const byTeam = new Map<string, Player[]>();
  for (const p of input.players) {
    const player = { ...p, attributes: p.attributes ?? {} } as unknown as Player;
    const list = byTeam.get(p.nfl_team);
    if (list) list.push(player);
    else byTeam.set(p.nfl_team, [player]);
  }
  const out: Record<string, TeamStrength> = {};
  for (const c of codes) out[c] = { roster: new Roster(c, byTeam.get(c) ?? []), talentScale: input.talentScale };
  byKey.set(key, out);
  return out;
}

/** Φ, the standard normal CDF (Abramowitz-Stegun 7.1.26). */
export function phi(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

export interface Outcome {
  /** probability the bet wins, loses, and is returned (a tie on the number) */
  win: number;
  lose: number;
  push: number;
}

/** P(a rounded-integer normal outcome is above / exactly at / below k), for a continuous N(mean, sd). */
function discrete(mean: number, sd: number, line: number, side: "above" | "below"): Outcome {
  // scores are whole numbers; "above line" means integer value > line
  const isInt = Number.isInteger(line);
  const upper = (k: number) => 1 - phi((k + 0.5 - mean) / sd); // P(X >= k+1) = P(X > k)
  const atMost = (k: number) => phi((k + 0.5 - mean) / sd); // P(X <= k)
  const hi = isInt ? upper(line) : upper(Math.floor(line));
  const lo = isInt ? atMost(line - 1) : atMost(Math.floor(line));
  const push = isInt ? Math.max(0, 1 - hi - lo) : 0;
  return side === "above" ? { win: hi, lose: lo, push } : { win: lo, lose: hi, push };
}

export interface GameQuoteBasis {
  /** expected home margin and combined score */
  margin: number;
  total: number;
}

const basisCache = new WeakMap<Record<string, TeamStrength>, Map<string, GameQuoteBasis>>();

/** Expected points of one offense, from the fitted map (`PRICING.model`). */
function expectedPoints(offense: TeamStrength, defense: TeamStrength, home: boolean): number {
  const terms = pointsTerms(offense.roster, defense.roster, offense.talentScale, home);
  let sum = 0;
  for (const t of TERMS) sum += PRICING.model[t] * terms[t];
  return Math.max(PRICING.minTeamPoints, sum);
}

export function gameBasis(s: Record<string, TeamStrength>, home: string, away: string): GameQuoteBasis {
  let cache = basisCache.get(s);
  if (!cache) basisCache.set(s, (cache = new Map()));
  const key = `${home}|${away}`;
  let basis = cache.get(key);
  if (!basis) {
    const h = expectedPoints(s[home]!, s[away]!, true);
    const a = expectedPoints(s[away]!, s[home]!, false);
    cache.set(key, (basis = { margin: h - a, total: h + a }));
  }
  return basis;
}

/** The bookmaker's posted number: nearest half point. */
export const roundHalf = (x: number): number => Math.round(x * 2) / 2;

export function moneyline(basis: GameQuoteBasis, side: "home" | "away"): Outcome {
  // the final margin is a whole number; a tie (0) is returned
  const home = discrete(basis.margin, PRICING.marginSd, 0, "above");
  return side === "home" ? home : { win: home.lose, lose: home.win, push: home.push };
}

/** `line` is the home team's number: home covers when (margin + line) > 0. */
export function spread(basis: GameQuoteBasis, line: number, side: "home" | "away"): Outcome {
  const home = discrete(basis.margin, PRICING.marginSd, -line, "above");
  return side === "home" ? home : { win: home.lose, lose: home.win, push: home.push };
}

export function total(basis: GameQuoteBasis, line: number, side: "over" | "under"): Outcome {
  return discrete(basis.total, PRICING.totalSd, line, side === "over" ? "above" : "below");
}

/** Decimal odds x100 for an outcome, with the book's hold, pushes refunded. */
export function oddsX100(o: Outcome, kind: keyof typeof HOLD): number {
  const settled = o.win + o.lose;
  const q = settled > 0 ? o.win / settled : 0.5;
  const dec = (1 - HOLD[kind]) / Math.max(q, 1e-6);
  return Math.min(MAX_ODDS_X100, Math.max(MIN_ODDS_X100, Math.round(dec * 100)));
}

/* ------------------------------ futures ------------------------------ */

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
/** mulberry32: this module's own generator. It shares nothing with the simulation's. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FuturesBook {
  division: Record<string, number>;
  champion: Record<string, number>;
  iterations: number;
}

const futuresCache = new Map<string, FuturesBook>();

/**
 * Division and league-title probabilities by simulating the season `futuresIterations` times from the
 * ratings alone. Bounded (fixed iterations, one pass over the schedule each), deterministic for its inputs,
 * cached by a digest of them.
 */
export function futuresBook(input: PricingInput): FuturesBook {
  const codes = Object.keys(input.teams).sort();
  const st = teamStrengths(input, codes);
  const games = input.schedule.filter((g) => st[g.homeTeam] && st[g.awayTeam]);
  // the expected margin of every scheduled game, and of every pairing on a neutral field (the playoffs)
  const gameMargin = games.map((g) => gameBasis(st, g.homeTeam, g.awayTeam).margin);
  const neutral = (a: string, b: string): number => (gameBasis(st, a, b).margin - gameBasis(st, b, a).margin) / 2;
  const digest = hash(
    `${input.leagueId}|${input.season}|${input.talentScale}|${codes.join(",")}|` +
      gameMargin.map((m) => m.toFixed(3)).join(",") +
      `|${codes.map((c) => neutral(c, codes[0]!).toFixed(3)).join(",")}`,
  );
  const key = String(digest);
  const hit = futuresCache.get(key);
  if (hit) return hit;

  const rand = rng(digest ^ 0x9e3779b9);
  const normal = () => {
    let u = 0;
    while (u === 0) u = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  const divKey = (c: string) => `${input.teams[c]!.conference}|${input.teams[c]!.division}`;
  const divisions = new Map<string, string[]>();
  for (const c of codes) {
    const k = divKey(c);
    (divisions.get(k) ?? divisions.set(k, []).get(k)!).push(c);
  }
  const confs = [...new Set(codes.map((c) => input.teams[c]!.conference))];
  const divWins: Record<string, number> = Object.fromEntries(codes.map((c) => [c, 0]));
  const titles: Record<string, number> = { ...divWins };
  const N = PRICING.futuresIterations;

  for (let it = 0; it < N; it++) {
    const wins: Record<string, number> = Object.fromEntries(codes.map((c) => [c, 0]));
    for (const [i, g] of games.entries()) {
      const m = gameMargin[i]! + normal() * PRICING.marginSd;
      if (m > 0) wins[g.homeTeam]! += 1;
      else if (m < 0) wins[g.awayTeam]! += 1;
      else {
        wins[g.homeTeam]! += 0.5;
        wins[g.awayTeam]! += 0.5;
      }
    }
    const tb = Object.fromEntries(codes.map((c) => [c, rand()]));
    const better = (a: string, b: string) => wins[b]! - wins[a]! || tb[b]! - tb[a]!;
    const field: string[][] = [];
    for (const conf of confs) {
      const members = codes.filter((c) => input.teams[c]!.conference === conf);
      const winners: string[] = [];
      for (const [k, ds] of divisions) {
        if (!k.startsWith(`${conf}|`)) continue;
        const w = [...ds].sort(better)[0]!;
        divWins[w]! += 1;
        winners.push(w);
      }
      const rest = members.filter((c) => !winners.includes(c)).sort(better);
      const seeds = [...winners.sort(better), ...rest].slice(0, Math.min(members.length, winners.length + 3));
      field.push(seeds);
    }
    const play = (a: string, b: string) => {
      const p = phi(neutral(a, b) / PRICING.marginSd);
      return rand() < p ? a : b;
    };
    const champs: string[] = [];
    for (const seeds of field) {
      let alive = seeds;
      while (alive.length > 1) {
        // re-seed each round: best plays worst; with an odd field the top seed has the bye
        const bye = alive.length % 2 === 1 ? [alive[0]!] : [];
        const rest = bye.length ? alive.slice(1) : alive;
        const next: string[] = [...bye];
        for (let i = 0; i < rest.length / 2; i++) next.push(play(rest[i]!, rest[rest.length - 1 - i]!));
        alive = next;
      }
      champs.push(alive[0]!);
    }
    let champion = champs[0]!;
    for (const c of champs.slice(1)) champion = play(champion, c);
    titles[champion]! += 1;
  }
  const norm = (o: Record<string, number>) =>
    Object.fromEntries(Object.entries(o).map(([c, n]) => [c, Math.max(PRICING.futuresFloor, n / N)]));
  const book = { division: norm(divWins), champion: norm(titles), iterations: N };
  futuresCache.set(key, book);
  if (futuresCache.size > 16) futuresCache.delete(futuresCache.keys().next().value!);
  return book;
}

export function futureOddsX100(p: number): number {
  return oddsX100({ win: p, lose: 1 - p, push: 0 }, "future");
}
