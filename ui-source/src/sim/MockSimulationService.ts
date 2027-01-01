/**
 * Seeded, in-browser stand-in for the real engine. Produces plausible — not
 * calibrated — rosters, schedules, box scores, standings and playoff results.
 * Everything is deterministic in the seed so a session replays identically and
 * a later swap to the real engine is comparable.
 */
import { hiddenRng } from "@/state/hiddenDraws";
import { isHumansOnly } from "@/state/leagueFormat";
import { talentScaleOf } from "@/state/talentImpact";
import { coachToUi } from "@/state/coachScale";
import { advanceSingleBracket, seedSingleBracket } from "@/state/singleBracket";
import { seasonOutcomeFor } from "@/state/seasonOutcome";
import {
  ROUND_ORDER,
  type BracketMatchup,
  type BracketState,
  type Coach,
  type CoachRole,
  type DraftProspect,
  type GameResult,
  type InjuryEvent,
  type LeagueState,
  type PlayerGameLine,
  type Player,
  type PlayoffRound,
  type Position,
  type ScheduledGame,
  type ScoringPlay,
  type SeasonOutcome,
  type TeamGameTotals,
  type TradeAsset,
  POSITIONS,
  projectionLabel,
} from "@/domain";
import { TEAMS } from "@/data/teams";
import poolJson from "@/data/pool-2026.json";
import { nflSchedule } from "../../../src/engine/schedule.js";
import { NFL_TEAMS } from "../../../src/engine/nfl-structure.js";
import { allStaffs } from "../../../src/engine/staff-data.js";

/** The engine spells the Rams "LA"; this app spells them "LAR". */
const fromEngineCode = (code: string): string => (code === "LA" ? "LAR" : code);

/**
 * The shipped 2026 pool, ready to hand to `normalizePool`.
 *
 * Deliberately defensive: a malformed or missing pool falls back to the
 * invented league rather than leaving somebody unable to start a game at all.
 * Parsed once — it is a megabyte and a half, and every new league would
 * otherwise pay for it again.
 */
/** Names of the shipped real players, which a fictional league must never reuse. */
export function realPlayerNames(): string[] {
  return realPool().map((p) => p.name);
}

let cachedPool: Player[] | null = null;
function realPool(): Player[] {
  if (cachedPool) return cachedPool.map((p) => ({ ...p }));
  try {
    const raw = (poolJson as { players?: unknown }).players ?? poolJson;
    if (!Array.isArray(raw)) return [];
    const players = (raw as Player[])
      .filter((p) => p && p.id && p.name && p.position)
      .map((p) => ({ ...p, nfl_team: fromEngineCode(p.nfl_team) }));
    cachedPool = players;
    return players.map((p) => ({ ...p }));
  } catch {
    return [];
  }
}


import { distinctNames, fullPersonName, personName, school } from "./names.ts";
import { DEVELOPMENT_ROLES } from "@/domain";
import { Rng } from "./rng.ts";
import type { ClassDna } from "./leagueDna/classDna.ts";
import { pickArchetype } from "./leagueDna/generate.ts";
import { UniqueNames, composeName } from "./leagueDna/identity.ts";
import { stream } from "./leagueDna/streams.ts";
import { NEUTRAL_SHAPE, type CareerShape } from "./careerShape.ts";
import {
  POSITION_PRIOR,
  RETIREMENT_AGE,
  ROSTER_TEMPLATE,
} from "./roster-template.ts";
import { AGE_BY_POSITION, POSITION_BY_ROUND } from "./draft-history.ts";
import { expectedRookieOverall, rookieOverallSpread, SPECIALIST_ROOKIE_OFFSET } from "./draft-outcomes.ts";
import { winChance, winProbability, type Venue } from "./win-probability.ts";
import { futureDiscount, pickSlotFactor } from "@/state/draftPicks.ts";
import { contractSurplusM } from "@/state/contractValue.ts";
import { releaseObligation } from "@/state/releaseCost.ts";
import { judgeTrade } from "@/state/tradeModel.ts";
import { marketScale } from "@/state/capEconomy.ts";
import { authoritativeStandings } from "@/state/standings.ts";
import {
  DEFENSE_SCHEMES,
  OFFENSE_SCHEMES,
} from "@/domain";
import type {
  RetirementOutcome,
  SimulationService,
  TradeEvaluation,
} from "./SimulationService.ts";
import { posLabel } from "@/util/format";

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Equivalent retirement-age *years* an injury type typically costs a career,
 * before severity scaling. Grounded in recent sports-medicine findings
 * (preferred over older sources per the design brief — medical/surgical care
 * has measurably improved outcomes over the last decade):
 *  - Concussion: the largest single-injury effect. Recent-era teams and
 *    players have ended careers early on a documented head-injury history
 *    (Luke Kuechly retiring at 28 in 2019, Andrew Luck the same year) even
 *    when the player was otherwise still productive — this is a durability/
 *    risk-tolerance effect as much as a physical one.
 *  - Knee (stands in for ACL-pattern tears, the dominant "knee" injury):
 *    recent reviews report 82-92% return-to-play, but post-reconstruction
 *    NFL players still show the shortest average post-surgical career
 *    length among major pro sports (~26 months) and a documented
 *    performance decline relative to matched controls — real, but well
 *    short of career-ending for most.
 *  - Shoulder/ankle/hamstring: recoverable soft-tissue/joint injuries with
 *    little documented effect on career length except at high severity.
 * Multiple entries compound with diminishing returns (each additional
 * injury, ranked by its own severity, counts for less) — durability erodes
 * with repeated injuries of any kind, but the effect isn't purely additive.
 */
// Aging + Training Camp / Retirement optimization pass (Pass 5) —
// MASTER_OPTIMIZED_FRANCHISE_PARAMETERS.json -> retirement.injury_type_age_years.
// The shipped pool's injury history uses a wider vocabulary than the old
// table recognized (severe/major severities, and types like acl/achilles/
// patellar_tendon), so every unrecognized entry fell through to the same
// default — this gives the real vocabulary its own values instead.
const INJURY_TYPE_AGE_YEARS: Record<string, number> = {
  concussion: 1.8,
  achilles: 1.4,
  patellar_tendon: 1.4,
  acl_mcl: 1.3,
  acl: 1.2,
  knee: 1.2,
  neck: 0.9,
  back: 0.8,
  shoulder: 0.6,
  ankle: 0.5,
  foot: 0.5,
  pectoral: 0.5,
  biceps: 0.45,
  quad: 0.35,
  hamstring: 0.3,
};
const INJURY_TYPE_AGE_YEARS_DEFAULT = 0.5;
const INJURY_SEVERITY_MULT: Record<string, number> = {
  severe: 1.4,
  significant: 1.2,
  major: 1.0,
  moderate: 0.6,
  minor: 0.25,
};
const INJURY_SEVERITY_MULT_DEFAULT = 0.6;
export function injuryAgeReduction(history: Player["injury_history"]): number {
  if (history.length === 0) return 0;
  const perInjury = history
    .map((h) => (INJURY_TYPE_AGE_YEARS[h.type] ?? INJURY_TYPE_AGE_YEARS_DEFAULT) * (INJURY_SEVERITY_MULT[h.severity] ?? INJURY_SEVERITY_MULT_DEFAULT))
    .sort((a, b) => b - a);
  // repeat_injury_decay: each additional injury (ranked by its own severity)
  // counts for less, at this rate per rank.
  return perInjury.reduce((total, effect, i) => total + effect * Math.pow(0.55, i), 0);
}
/** Deep clone that works on immer drafts (structuredClone chokes on the proxy). */
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * Season-over-season `overall` drift (OQ-4), given a player's *new* age
 * (post-birthday-equivalent, i.e. already incremented for the season about
 * to start) relative to their own `dev_age_threshold`/`decline_age_threshold`
 * (set once at player creation - see `RETIREMENT_AGE`/dev-age generation
 * above). Three phases:
 *  - developing (age < dev threshold): growth, biggest while furthest from
 *    the threshold (the common "year 2/3 leap", tapering as a player
 *    approaches their prime).
 *  - prime (dev <= age < decline): a small random walk around flat.
 *  - decline (age >= decline threshold): loss that accelerates the further
 *    past the threshold a player is.
 * Same v0 caveat as the engine's own `AGING_CURVES`
 * (`src/model/positions.ts`): a plausible shape, not fit to real
 * year-over-year rating deltas (no reliable public dataset of that for a
 * heuristic 0-99 rating scale) - tracked as OQ-4 in docs/decisions.md.
 *
 * The constants below are the Aging + Training Camp optimization pass's
 * calibrated values (MASTER_OPTIMIZED_FRANCHISE_PARAMETERS.json ->
 * aging_training_camp), not hand-picked. They target the shipped pool's
 * empirical by-round career-starter rates without changing this function's
 * architecture. They were tuned when `runTrainingCamp` called this a second time
 * per established-player season on top of `applySeasonAging`'s call, so
 * these are deliberately the *per-call* numbers that make the two-call
 * shipped behavior approximate the one-call distribution the original
 * single-mean/SD pair implied, not a distribution meant to look right on
 * its own if only called once.
 */
export function agingDelta(
  rng: Rng,
  age: number,
  devAge: number,
  declineAge: number,
  room?: number,
  shape?: CareerShape,
): number {
  // A player is now aged exactly once a season (camp for a rostered player,
  // rollover for a free agent), so the one call takes both calibrated steps.
  // Taking one step halved every young player's growth and every veteran's
  // decline — a ten-season league slid from 56 players rated 90+ to 16.
  const s = shape ?? NEUTRAL_SHAPE;
  const dev = devAge + s.devShift;
  const decline = shape ? Math.max(dev + 1, declineAge + s.declineShift) : declineAge;
  let total = agingStep(rng, age, dev, decline, room, s) + agingStep(rng, age, dev, decline, room, s);
  if (shape && age >= dev - 1 && age < decline) {
    // a breakout or a slump, once a year, rarer for a steady player
    const u = rng.random();
    const p = 0.05 * shape.volatility;
    if (u < p) total += room === undefined ? 3 : Math.min(3, Math.max(1, Math.round(room / 2)));
    else if (u > 1 - p) total -= 2;
  }
  return total;
}

function agingStep(rng: Rng, age: number, devAge: number, declineAge: number, room: number | undefined, s: CareerShape): number {
  if (age < devAge) {
    const yearsToGo = Math.max(1, devAge - age);
    // With a known ceiling (`room` = potential - overall), growth follows the
    // room left to it: a high-ceiling prospect can be a star by 24 and a
    // low-ceiling one plateaus. Without one, the league curve — the youngest
    // grow fastest. At a flat rate for everyone, a decade of leagues went
    // from seventeen players rated 90+ at 25 or under to about six.
    const mean =
      room === undefined ? (age <= 24 ? 0.85 : 0.5) : clamp(0.2 + room * 0.17, 0, 2.6);
    const growth = clamp(rng.normal(mean * s.growth, 1.4 * s.volatility), 0, room === undefined ? 7 : Math.max(0, room));
    return Math.round(yearsToGo >= 3 ? growth : growth * 0.7);
  }
  if (age < declineAge) {
    const lim = s === NEUTRAL_SHAPE ? 1 : 2;
    return Math.round(clamp(rng.normal(0, (s === NEUTRAL_SHAPE ? 1.0 : 0.85) * s.volatility), -lim, lim));
  }
  const yearsPast = age - declineAge + 1;
  const loss = clamp(rng.normal((0.2 + yearsPast * 0.5) * s.slope, 1.2 * s.volatility), 1, 7);
  return -Math.round(loss);
}

/**
 * The mean of `agingDelta` for a player of this age and thresholds: the same two calibrated steps, each the clamped, rounded draw
 * `agingStep` makes, integrated over the normal rather than sampled. Contract projection (`state/contractValue.ts`) reads this so a
 * deal is priced on the decline the game will actually apply, and `contractValue.test.ts` pins it to a simulation of `agingDelta`.
 */
export function expectedAgingDelta(age: number, devAge: number, declineAge: number, room?: number): number {
  // the same few hundred combinations come up for every player of a market, round after round
  const key = `${age}|${devAge}|${declineAge}|${room === undefined ? "-" : Math.round(room * 10)}`;
  const known = EXPECTED_AGING.get(key);
  if (known !== undefined) return known;
  let mean: number;
  let sd: number;
  let step: (x: number) => number;
  if (age < devAge) {
    const yearsToGo = Math.max(1, devAge - age);
    mean = room === undefined ? (age <= 24 ? 0.85 : 0.5) : clamp(0.2 + room * 0.17, 0, 2.6);
    sd = 1.4;
    const hi = room === undefined ? 7 : Math.max(0, room);
    step = (x) => Math.round(yearsToGo >= 3 ? clamp(x, 0, hi) : clamp(x, 0, hi) * 0.7);
  } else if (age < declineAge) {
    mean = 0;
    sd = 1;
    step = (x) => Math.round(clamp(x, -1, 1));
  } else {
    mean = 0.2 + (age - declineAge + 1) * 0.5;
    sd = 1.2;
    step = (x) => -Math.round(clamp(x, 1, 7));
  }
  // E[step(X)], X ~ N(mean, sd), on a fine grid of the standard normal out to four sd
  let sum = 0;
  let weight = 0;
  for (let z = -4; z <= 4.0001; z += 0.05) {
    const w = Math.exp(-0.5 * z * z);
    sum += w * step(mean + sd * z);
    weight += w;
  }
  const out = (2 * sum) / weight;
  if (EXPECTED_AGING.size > 20000) EXPECTED_AGING.clear();
  EXPECTED_AGING.set(key, out);
  return out;
}
const EXPECTED_AGING = new Map<string, number>();

/** A player's retirement roll for a season: uniform in [0, 1), a function of the season and his id alone. */
export function retirementDraw(seed: number, playerId: string): number {
  let h = 0x811c9dc5 ^ (seed ^ 0x5555);
  for (let i = 0; i < playerId.length; i++) {
    h ^= playerId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return new Rng(h >>> 0).random();
}

/**
 * The chance a player retires at the end of the season, and whether the review draws for him at all (a player who is neither near his
 * position's outer age, injured twice, past his decline age nor faded never does, whatever the formula says). One place for the
 * rule, so `retirementOutcomes` and the contract evaluator (`state/contractValue.ts`) cannot disagree about it.
 */
export function retirementChance(p: Pick<Player, "position" | "age" | "overall" | "decline_age_threshold" | "injury_history">): {
  chance: number;
  eligible: boolean;
} {
  const baseNorm = RETIREMENT_AGE[p.position];
  const norm = baseNorm - injuryAgeReduction(p.injury_history);
  const over = p.age - norm;
  // Past his decline age a player's odds climb every year, and a veteran
  // whose game has faded retires rather than hanging on at the bottom of
  // a roster. Age against a position's outer limit alone let a league's
  // 33-and-over share climb from 6% of rosters to 17% in a decade.
  const pastDecline = Math.max(0, p.age - p.decline_age_threshold);
  // (not kickers and punters: their ratings run lower, and a 72 punter at
  // 32 — a good one, with ten years left — was retiring as "faded")
  const specialist = p.position === "K" || p.position === "P";
  const faded = specialist ? 0 : p.age >= 30 && p.overall < 68 ? 0.25 : p.age >= 31 && p.overall < 73 ? 0.12 : 0;
  // the league's own cohort aged gracefully into its mid-thirties: the
  // 33-and-over share doubled in a decade (NFL rosters run ~6%)
  // (kickers and punters excepted: they really do kick into their forties)
  const ageTerm = specialist ? 0 : Math.max(0, p.age - 32) * 0.09;
  const chance = clamp(0.025 + Math.max(0, over) * 0.22 + pastDecline * 0.15 + ageTerm + faded, 0, 0.92);
  return { chance, eligible: p.age >= norm - 2 || p.injury_history.length >= 2 || pastDecline > 0 || faded > 0 };
}

/**
 * Generated player ids start past every real one.
 *
 * The shipped pool numbers its people `p_00001` upward, and this counter used
 * to start at zero and produce exactly the same strings. Players are stored in
 * a map keyed by id, so the first generated depth player landed on top of
 * `p_00001` and took his place — the league quietly lost real players and put
 * strangers on their teams, which is how Maxx Crosby turned up in Kansas City.
 * Every later generator (rookies, market free agents) had the same collision
 * waiting for it.
 *
 * Starting above the pool's highest id costs nothing and closes all of them.
 */
let PID = highestRealPid();
const nextPid = () => `p_${String(++PID).padStart(5, "0")}`;

function highestRealPid(): number {
  let max = 0;
  for (const p of realPool()) {
    const n = Number(/^p_(\d+)$/.exec(p.id)?.[1] ?? 0);
    if (n > max) max = n;
  }
  return max;
}

/** Per-position nudges to a draft class (`state/draftSupply.ts`). */
export type DraftClassTilt = Partial<Record<Position, { supply: number; quality: number }>>;

/** A League DNA league's draft class: its own character (`classDna.ts`) and the seed its names come from. */
export interface DnaClassInput {
  dnaSeed: number;
  cls: ClassDna;
}

// (SPECIALIST_ROOKIE_OFFSET, draft-outcomes.ts: +12 overshot, and a decade
// lifted league kicking four points)

/**
 * The draft's position mix, rebalanced to this game's roster.
 *
 * `POSITION_BY_ROUND` is the real NFL's mix, and the real NFL's rosters are
 * not this game's template: per roster slot a historical class supplied
 * EDGE at 19% a year but inside linebacker at 10%, guard at 9%, quarterback
 * and defensive tackle at 11%. Careers here run about the same length at
 * every position, so the short positions ran dry — ten seasons in, teams
 * were inventing 80-odd camp bodies a year, most of them linebackers, and
 * scarce quarterbacks meant only good ones survived and the position's
 * average crept up. Each position is scaled so a class supplies the same
 * share of its roster slots everywhere (kickers and punters, whose careers
 * run long, at half), while the *round* shape stays historical: still no
 * first-round kickers, still quarterbacks at the top. The "OLB" rows are the
 * off-ball and stand-up rushers the league plays as ILB and EDGE, folded in
 * here (60/40) rather than at the draw.
 */
const BALANCED_POSITION_BY_ROUND: Record<number, Record<Position, number>> = (() => {
  const folded: Record<number, Record<Position, number>> = {};
  for (let r = 1; r <= 7; r++) {
    const d = { ...POSITION_BY_ROUND[r]! };
    d.ILB += d.OLB * 0.6;
    d.EDGE += d.OLB * 0.4;
    d.OLB = 0;
    const sum = Object.values(d).reduce((n, w) => n + w, 0);
    for (const p of POSITIONS) d[p] /= sum;
    folded[r] = d;
  }
  const historical = Object.fromEntries(POSITIONS.map((p) => [p, 0])) as Record<Position, number>;
  for (let r = 1; r <= 7; r++) for (const p of POSITIONS) historical[p] += folded[r]![p];
  const want = Object.fromEntries(POSITIONS.map((p) => [p, 0])) as Record<Position, number>;
  for (const { pos, count } of ROSTER_TEMPLATE) want[pos] = count * (pos === "K" || pos === "P" ? 0.5 : 1);
  const wantTotal = Object.values(want).reduce((n, w) => n + w, 0);
  const out: Record<number, Record<Position, number>> = {};
  for (let r = 1; r <= 7; r++) {
    const d = { ...folded[r]! };
    for (const p of POSITIONS) {
      d[p] = historical[p] > 0 ? d[p] * ((want[p] / wantTotal) * 7) / historical[p] : 0;
    }
    out[r] = d;
  }
  return out;
})();

export class MockSimulationService implements SimulationService {
  /**
   * The real league, by name.
   *
   * This used to invent all 1,700-odd players from position priors and a
   * name generator, so a deployed game was full of people who do not exist —
   * plausible rosters, nobody you had ever heard of. The real pool was built
   * from nflverse (openly licensed: real names, teams, ages, experience) and
   * lived only on the machine that generated it, reachable through the
   * optional local adapter, which meant the standalone build, the deployed
   * site and every online league got the invented one.
   *
   * It ships with the app now. The engine's own ratings model derives the
   * numbers, so only identity comes from nflverse, and the synthetic path
   * stays as the fallback for a league that isn't the real thirty-two.
   *
   * Coaches were already real; the players are the half that wasn't.
   */
  generateInitialPool(seed: number, mode: "fantasyPool" | "realRosters"): Player[] {
    // The depth players' ids come from a counter that starts above the real pool's highest id. Restart it for every
    // pool, so one seed numbers its depth the same way whatever else this process has built (a second league in one
    // session used to continue from the first's last id). Nothing else draws from it: rookies and camp bodies have
    // their own id schemes, so a league loaded later cannot collide with these.
    PID = highestRealPid();
    const real = realPool();
    if (real.length === 0) return this.inventPool(seed, mode);

    // A real roster is not a template. nflverse lists who is on the team, and
    // that is routinely short of what this game needs to field a lineup — a
    // scraped roster can have no listed centre, no kicker, no punter at all,
    // and the first check of this showed 348 such holes across the league,
    // with Seattle unable to put eleven men on either side of the ball.
    //
    // The synthetic pool never had the problem because it *was* the template.
    // So the real players stay exactly as they are and the depth behind them
    // is generated, which is the same split the game already makes everywhere
    // else: the people you have heard of are real, the practice squad is not.
    const rng = new Rng(seed ^ 0x5151);
    const byTeam = new Map<string, Map<Position, number>>();
    for (const p of real) {
      if (p.retired) continue;
      const have = byTeam.get(p.nfl_team) ?? new Map<Position, number>();
      have.set(p.position, (have.get(p.position) ?? 0) + 1);
      byTeam.set(p.nfl_team, have);
    }

    const filler: Player[] = [];
    for (const team of TEAMS) {
      const have = byTeam.get(team.code) ?? new Map<Position, number>();
      for (const slot of ROSTER_TEMPLATE) {
        const short = slot.count - (have.get(slot.pos) ?? 0);
        for (let d = 0; d < short; d++) {
          // depth, not starters: these sit behind whoever is really there
          const base = POSITION_PRIOR[slot.pos] - 6 - d * 2 + rng.normal(0, 3);
          filler.push(
            this.buildPlayer(rng, slot.pos, clamp(Math.round(base), 52, 74), team.code, mode),
          );
        }
      }
    }
    return [...real, ...filler];
  }

  private inventPool(seed: number, mode: "fantasyPool" | "realRosters"): Player[] {
    const rng = new Rng(seed ^ 0x1111);
    const players: Player[] = [];
    // team strength offsets so the league isn't flat
    const teamOffset = new Map(TEAMS.map((t, i) => [t.code, new Rng(seed ^ (i * 7919)).float(-6, 6)]));

    for (const team of TEAMS) {
      const off = teamOffset.get(team.code)!;
      for (const slot of ROSTER_TEMPLATE) {
        const depth = [...Array(slot.count).keys()];
        for (const d of depth) {
          const starterBoost = d < slot.starters ? 6 : d === slot.starters ? 0 : -6 - d * 2;
          const base = POSITION_PRIOR[slot.pos] + off + starterBoost + rng.normal(0, 4);
          const overall = clamp(Math.round(base), 52, 99);
          players.push(this.buildPlayer(rng, slot.pos, overall, team.code, mode));
        }
      }
    }
    return players;
  }

  private buildPlayer(
    rng: Rng,
    pos: Position,
    overall: number,
    team: string,
    _mode: "fantasyPool" | "realRosters",
  ): Player {
    const age = clamp(Math.round(22 + rng.normal(4, 3)), 21, 38);
    const yearsPro = clamp(age - 22 + rng.int(-1, 1), 0, 17);
    const devAge = 24 + rng.int(-1, 2);
    const declineAge = Math.max(devAge, RETIREMENT_AGE[pos] - rng.int(2, 6));

    const attrKeys = ATTR_KEYS[pos];
    const attributes: Record<string, number> = {};
    for (const k of attrKeys) {
      attributes[k] = clamp(Math.round(overall + rng.normal(0, 6)), 40, 99);
    }
    attributes.speed = clamp(Math.round(SPEED_BASE[pos] + rng.normal(0, 4)), 45, 99);
    attributes.strength = clamp(Math.round(STRENGTH_BASE[pos] + rng.normal(0, 5)), 45, 99);
    attributes.awareness = clamp(Math.round(overall + rng.normal(0, 5)), 40, 99);

    const capHit = round1(contractValueFor(overall, pos) * rng.float(0.7, 1.3));
    // staggered so roughly a fifth of the league reaches free agency each year
    const years = rng.int(2, 5);
    const injured = rng.bool(0.06);

    return {
      id: nextPid(),
      name: fullPersonName(rng),
      position: pos,
      age,
      nfl_team: team,
      years_pro: yearsPro,
      overall,
      attributes,
      scheme_tags: [rng.pick(OFFENSE_SCHEMES), rng.pick(DEFENSE_SCHEMES)].slice(0, rng.int(1, 2)),
      dev_age_threshold: devAge,
      decline_age_threshold: declineAge,
      injury_history:
        rng.bool(0.3)
          ? [
              {
                season: 2020 + rng.int(0, 5),
                type: rng.pick(["hamstring", "ankle", "knee", "shoulder", "concussion"]),
                severity: rng.pick(["minor", "moderate", "significant"]),
                weeks_out: rng.int(1, 10),
              },
            ]
          : [],
      contract: {
        team_id: team,
        years_remaining: years,
        total_value: round1(capHit * years),
        // the guarantee still unpaid on a deal already part-played, which is what a release owes (`releaseCost.ts`)
        guaranteed: round1(capHit * years * rng.float(0.3, 0.8) * 0.5),
        cap_hit_by_year: [...Array(years)].map((_, i) => round1(capHit * (1 + i * 0.08))),
        signing_bonus: round1(capHit * rng.float(0.2, 0.6)),
      },
      free_agent: false,
      injury_status: injured
        ? {
            status: rng.pick(["questionable", "doubtful", "out"]),
            weeks_out_est: [rng.int(1, 2), rng.int(2, 6)],
            description: rng.pick(["hamstring", "ankle", "knee sprain", "shoulder"]),
          }
        : null,
      retired: false,
      retirement_status: "active",
      season_stats: { gamesPlayed: 0 },
      scheme_fit: clamp(Math.round(60 + rng.normal(0, 15)), 20, 99),
    };
  }

  /**
   * The thirty-two staffs are the real ones; the open market is invented.
   *
   * Every coach in the game used to be `fullPersonName(rng)` — a randomly
   * generated person with randomly generated ratings. The engine has carried
   * the real 2026 head coaches and coordinators for all thirty-two teams the
   * whole time (`src/engine/staff-data.ts`, cross-checked against Wikipedia's
   * current-coordinator lists rather than recalled), and the UI simply never
   * read them. Same shape of mistake as the schedule: the real thing existed
   * behind the optional adapter, and the game people actually played used the
   * random stand-in.
   *
   * The two scheme vocabularies are identical, so those carry across as they
   * are. The numbers do not: the engine deliberately compresses its ratings
   * into a narrow band (~40–66) so the aggregate coaching effect on a game
   * stays subtle, while the UI shows coaches on a familiar 0–99 scale. They
   * are mapped, not reinterpreted — the order is preserved exactly, and the
   * bands are stated below so the arithmetic is auditable rather than magic.
   *
   * The unsigned coaches at the end stay generated. They are hypothetical
   * candidates for jobs that do not exist yet, so inventing them is honest in
   * the way inventing a draft class is; naming real people as available would
   * be the dishonest half.
   */
  generateCoachMarket(seed: number): Coach[] {
    const rng = new Rng(seed ^ 0x2222);
    const out: Coach[] = [];
    let cid = 0;


    const staffs = allStaffs();
    for (const t of TEAMS) {
      // the engine spells the Rams "LA"
      const staff = staffs[t.code === "LAR" ? "LA" : t.code];
      if (!staff) continue;
      const deal = () => ({ yearsRemaining: rng.int(1, 4), annualValue: round1(rng.float(2, 9)) });

      out.push({
        id: `c_${++cid}`,
        name: staff.headCoach.name,
        role: "HC",
        team: t.code,
        contract: deal(),
        // engine game-management/discipline sit ~44–66; aggression is 0–0.45
        gameManagement: coachToUi("gameManagement", staff.headCoach.gameManagement),
        discipline: coachToUi("discipline", staff.headCoach.discipline),
        aggressiveness: coachToUi("aggression", staff.headCoach.aggression),
      });
      out.push({
        id: `c_${++cid}`,
        name: staff.oc.name,
        role: "OC",
        team: t.code,
        contract: deal(),
        scheme: staff.oc.scheme,
        playCallIq: coachToUi("playCalling", staff.oc.rating),
        tendencyPassRate: coachToUi("passBias", staff.oc.passBias),
      });
      out.push({
        id: `c_${++cid}`,
        name: staff.dc.name,
        role: "DC",
        team: t.code,
        contract: deal(),
        scheme: staff.dc.scheme,
        playCallIq: coachToUi("playCalling", staff.dc.rating),
        tendencyBlitzRate: coachToUi("blitzBias", staff.dc.blitzBias),
      });
    }

    // Change 3: the nine development roles, thirty-two candidates each.
    //
    // Exactly thirty-two so the coaching draft consumes the pool precisely —
    // every candidate is drafted and no team is left choosing between
    // leftovers. The distribution is the one the spec names: mean 72, sd 15,
    // clamped to 35-99 by redrawing rather than by clipping, because clipping
    // piles probability mass onto the two endpoints and would make 35s and
    // 99s far commoner than a normal curve says they should be.
    for (const role of DEVELOPMENT_ROLES) {
      for (let i = 0; i < 32; i++) {
        let ovr = Math.round(rng.normal(72, 15));
        let guard = 0;
        while ((ovr < 35 || ovr > 99) && guard++ < 50) ovr = Math.round(rng.normal(72, 15));
        out.push({
          id: `c_${++cid}`,
          name: fullPersonName(rng),
          role,
          team: null,
          contract: null,
          overall: clamp(ovr, 35, 99),
        });
      }
    }

    // the open market: nobody real is unemployed here
    const make = (role: CoachRole): Coach => {
      const c: Coach = {
        id: `c_${++cid}`,
        name: fullPersonName(rng),
        role,
        team: null,
        contract: null,
      };
      if (role === "HC") {
        c.discipline = rng.int(55, 95);
        c.gameManagement = rng.int(55, 95);
        c.aggressiveness = rng.int(40, 95);
      } else {
        c.scheme = role === "OC" ? rng.pick(OFFENSE_SCHEMES) : rng.pick(DEFENSE_SCHEMES);
        c.playCallIq = rng.int(55, 95);
        if (role === "OC") c.tendencyPassRate = rng.int(48, 68);
        else c.tendencyBlitzRate = rng.int(18, 42);
      }
      return c;
    };
    for (let i = 0; i < 8; i++) out.push(make("HC"));
    for (let i = 0; i < 10; i++) out.push(make("OC"));
    for (let i = 0; i < 10; i++) out.push(make("DC"));
    return distinctNames(out, rng, (c) => c.team != null);
  }

  /**
   * The real 17-game formula, not a shuffle.
   *
   * This used to pair the league off at random every week. It produced the
   * right *number* of games — seventeen each, byes in the right range — and
   * nothing else about it was a season: division rivals met twice by
   * coincidence or not at all. Measured over two seasons before the fix, 6 of
   * 48 division pairs met twice in one year and 2 of 48 in the next, with 24
   * and 33 pairs never meeting. A GM could go a whole year without playing
   * the team they share a division with, which quietly empties the standings
   * of meaning.
   *
   * The engine has had the real formula since A1 — division opponents home
   * and away, the division-versus-division rotations anchored to the
   * published pairings, byes confined to weeks 5–14 — and it is pure
   * arithmetic over `nfl-structure`, no data files, so it belongs here rather
   * than only behind the optional adapter.
   *
   * Preseason stays a shuffle, because preseason opponents genuinely are
   * arbitrary.
   */
  generateSchedule(season: number, teamCodes: string[]): ScheduledGame[] {
    const rng = new Rng(season ^ 0x3333);
    const games: ScheduledGame[] = [];

    // preseason: 3 weeks, everyone plays, no byes
    for (let w = 1; w <= 3; w++) {
      const shuffled = rng.shuffle(teamCodes);
      for (let i = 0; i + 1 < shuffled.length; i += 2) {
        games.push({ week: w, phase: "PRE", homeTeam: shuffled[i]!, awayTeam: shuffled[i + 1]! });
      }
    }

    // The formula is defined over the real league. A league that isn't the
    // thirty-two (a test fixture, say) has no such thing as a division
    // rotation, so it keeps the old pairing rather than failing.
    const known = new Set(NFL_TEAMS.map(fromEngineCode));
    const isRealLeague =
      teamCodes.length === 32 && teamCodes.every((c) => known.has(c));

    if (!isRealLeague) {
      const byeWeek = new Map(teamCodes.map((c, i) => [c, 6 + (i % 8)]));
      for (let w = 1; w <= 18; w++) {
        const playing = rng.shuffle(teamCodes.filter((c) => byeWeek.get(c) !== w));
        for (let i = 0; i + 1 < playing.length; i += 2) {
          const home = w % 2 === 0 ? playing[i]! : playing[i + 1]!;
          const away = w % 2 === 0 ? playing[i + 1]! : playing[i]!;
          games.push({ week: w, phase: "REG", homeTeam: home, awayTeam: away });
        }
      }
      return games;
    }

    for (const pair of nflSchedule({ year: season })) {
      games.push({
        week: pair.week,
        phase: "REG",
        homeTeam: fromEngineCode(pair.home),
        awayTeam: fromEngineCode(pair.away),
      });
    }
    return games;
  }

  generateDraftClass(seed: number, year: number, tilt?: DraftClassTilt, dna?: DnaClassInput): DraftProspect[] {
    // `seed ^ (0x4444 + year)` with both set to the season (as every caller
    // passes) collapsed to two values across a decade: 2028 through 2031 got
    // the identical class, so last year's first-rounders — names, schools,
    // grades — walked back onto the board as this year's prospects
    const rng = new Rng(Math.imul(seed, 0x9e3779b1) ^ (0x4444 + year));
    // Seven rounds of 32 is 224 picks; the rest of the board goes undrafted
    // and reaches free agency (`signUndraftedAsFreeAgents`) — a real class is
    // far deeper than the draft, and a league needs that depth to refill.
    const n = 320;
    const notes = [
      "Explosive first step but the tape is streaky against top competition.",
      "Polished technician; questions about the athletic ceiling at the next level.",
      "High-motor player whose production outpaced his testing numbers.",
      "Tools are obvious — the consistency and processing speed are not.",
      "Scheme-specific fit who could be a star in the right system or a backup in the wrong one.",
      "Dominated a weak conference; the projection depends entirely on who you ask.",
      "Injury history clouds an otherwise first-round grade.",
      "Late riser whose senior tape looks nothing like his junior tape.",
    ];
    const out: DraftProspect[] = [];
    // full names, never two alike in one class: initials-only names looked
    // like placeholders beside the real league, and a forty-name surname
    // list gave one league two different "D. Fentress" rookies of the year
    const usedNames = new Set<string>();
    const dnaNames = dna ? new UniqueNames() : null;
    let prospectIndex = 0;
    const uniqueName = (): string => {
      if (dna && dnaNames) {
        const i = prospectIndex;
        return dnaNames.take((attempt) => composeName(stream(dna.dnaSeed, "classname", year, i, attempt)));
      }
      for (let k = 0; k < 20; k++) {
        const nm = fullPersonName(rng);
        if (!usedNames.has(nm)) {
          usedNames.add(nm);
          return nm;
        }
      }
      const nm = `${fullPersonName(rng)} Jr.`;
      usedNames.add(nm);
      return nm;
    };
    for (let i = 0; i < n; i++) {
      // the slot this prospect nominally fills, pre-jitter - real draft-class
      // position mix (2018-2026 PFR data) is round-dependent (see
      // draft-history.ts), e.g. almost no kickers/punters in rounds 1-2.
      const slotRound = clamp(Math.ceil((i + 1) / 32), 1, 7);
      const roundDist = BALANCED_POSITION_BY_ROUND[slotRound]!;
      const pos: Position = rng.weighted(
        POSITIONS,
        POSITIONS.map((p) => roundDist[p] * (tilt?.[p]?.supply ?? 1) * (dna?.cls.positions[p].supply ?? 1)),
      );
      // a prospect's *projected* slot wobbles around its board position
      const projPick = clamp(Math.round(i + 1 + rng.normal(0, 8)), 1, 260);
      const projectedRound = clamp(Math.ceil(projPick / 32), 1, 7);
      // The college grade tracks where the board *thinks* he goes; it's a
      // college-production number, which is why it runs high.
      const collegeOverall = clamp(Math.round(92 - projPick * 0.14 + rng.normal(0, 4)), 55, 96);
      // What he actually is as a rookie comes off the measured curve in
      // `draft-outcomes.ts` — 3,562 real picks, 2006-2019, by weighted career
      // Approximate Value — not the reasoned-at guess this used to be. The
      // spread widens down the board the way the real data does: a top-ten
      // pick is a fairly known quantity and a seventh-rounder is a lottery
      // ticket, which is the entire reason scouting is a job.
      const boardSlot = i + 1;
      // Kickers and punters are rated on their own scale — the league's sit
      // around 80 — and a specialist off the general rookie curve came in
      // near 60, so every retiring kicker was replaced by a worse one and a
      // league's kicking fell fourteen points in a decade.
      const specialist = pos === "K" || pos === "P" ? SPECIALIST_ROOKIE_OFFSET : 0;
      // League DNA classes: the class's own quality and this position's strength, and now and then an
      // exceptional prospect, more often in a class that is deep at the position
      const cd = dna?.cls.positions[pos];
      let exceptional = dna && cd ? (rng.random() < 0.012 * cd.tail * dna.cls.tail ? rng.int(4, 9) : 0) : 0;
      // the hidden half of a prospect (his rating off the curve, and whether he is exceptional) is drawn from the
      // league's secret where it keeps one, never from the seed a client holds (`state/hiddenDraws.ts`); the stream
      // above is still consumed as before, so every visible field is what it was
      const secret = hiddenRng(`prospect|${year}|${i}`);
      if (secret && dna && cd) exceptional = secret.random() < 0.012 * cd.tail * dna.cls.tail ? secret.int(4, 9) : 0;
      const dnaShift = dna && cd ? Math.round(dna.cls.quality + cd.quality) + exceptional : 0;
      const drawn = rng.normal(0, rookieOverallSpread(boardSlot));
      const trueOverall = clamp(
        Math.round(
          expectedRookieOverall(boardSlot) + (secret ? secret.normal(0, rookieOverallSpread(boardSlot)) : drawn),
        ) +
          specialist +
          (tilt?.[pos]?.quality ?? 0) +
          dnaShift,
        40,
        // a rookie tops out below the league's stars; camp and a first year
        // take the best of them the rest of the way (a 95 rookie was possible)
        pos === "K" || pos === "P" ? 90 : exceptional > 0 ? 92 : 88,
      );
      const arch = dna && cd ? pickArchetype(pos, cd.archetypes, stream(dna.dnaSeed, "classarch", year, i)) : undefined;
      const ageDist = AGE_BY_POSITION[pos];
      out.push({
        id: `d${year}_${i + 1}`,
        name: uniqueName(),
        position: pos,
        school: school(rng),
        age: clamp(Math.round(rng.normal(ageDist.mean, ageDist.stdev)), 20, 26),
        heightIn: 68 + rng.int(0, 10),
        weightLb: 185 + rng.int(0, 130),
        fortyTime: pos === "K" || pos === "P" ? null : round1(4.3 + rng.float(0, 1.1)),
        classYear: rng.pick(["Junior", "Senior", "Senior", "Sophomore"]),
        collegeOverall,
        projectedRound,
        projectedRange: projectionLabel(projPick),
        scoutingNote: rng.pick(notes),
        trueOverall,
        ...(arch ? { archetype: arch.id } : {}),
      });
      prospectIndex++;
    }
    return out;
  }

  simulateWeek(state: LeagueState, week: number, phase: "PRE" | "REG"): GameResult[] {
    const rng = new Rng((state.season * 1_000_003) ^ (week * 9176) ^ (phase === "PRE" ? 1 : 2));
    const slate = state.schedule.filter((g) => g.week === week && g.phase === phase);
    return slate.map((g, i) =>
      this.simGame(new Rng(rng.int(1, 2 ** 30) + i), state, g.homeTeam, g.awayTeam, week, phase),
    );
  }

  /**
   * A team's strength as the fallback plays it. Talent impact
   * (`talentImpact.ts`) widens every team's distance from an average one by
   * the same scale the engine applies, so the offline game swings with
   * talent as hard as the real one; at Realistic (1.0) nothing changes.
   */
  private teamOverall(state: LeagueState, code: string): number {
    const ovr = state.teams[code]?.ratings.overall ?? 75;
    return 75 + (ovr - 75) * talentScaleOf(state.config);
  }

  private simGame(
    rng: Rng,
    state: LeagueState,
    home: string,
    away: string,
    week: number,
    phase: GameResult["phase"],
  ): GameResult {
    const hOvr = this.teamOverall(state, home);
    const aOvr = this.teamOverall(state, away);
    const edge = (hOvr - aOvr) * 0.5 + 2.2; // home-field
    const hPts = clamp(Math.round(rng.normal(22 + edge * 0.5, 10)), 0, 59);
    const aPts = clamp(Math.round(rng.normal(22 - edge * 0.5, 10)), 0, 59);
    const [homeScore, awayScore] =
      hPts === aPts ? [hPts + (rng.bool() ? 3 : 0), aPts] : [hPts, aPts];

    const totals = {
      home: this.teamTotals(rng, homeScore),
      away: this.teamTotals(rng, awayScore),
    };
    const playerLines = {
      home: this.teamLines(rng, state, home, homeScore),
      away: this.teamLines(rng, state, away, awayScore),
    };
    return {
      id: `${state.season}-${phase}-${week}-${home}-${away}`,
      week,
      phase,
      homeTeam: home,
      awayTeam: away,
      played: true,
      homeScore,
      awayScore,
      totals,
      scoringPlays: this.scoringPlays(rng, home, away, homeScore, awayScore),
      playerLines,
      injuries: [...this.injuriesFor(rng, state, home), ...this.injuriesFor(rng, state, away)],
    };
  }

  /**
   * A rough stand-in for the engine's per-play injury hazard, so the fallback
   * path has injuries too. Without it the hub's Injuries tab and the whole
   * injury-history input to retirement went dark whenever the adapter wasn't
   * running — which is the standalone build's normal state.
   */
  private injuriesFor(rng: Rng, state: LeagueState, team: string): InjuryEvent[] {
    // ~0.55 per team-game, which is the right order for a 53-man roster
    if (rng.float(0, 1) > 0.42) return [];
    const roster = Object.values(state.players).filter(
      (p) => p.nfl_team === team && !p.retired && !p.injury_status,
    );
    const p = roster[rng.int(0, Math.max(0, roster.length - 1))];
    if (!p) return [];
    const severity = rng.weighted(
      ["minor", "moderate", "significant", "severe", "season"] as const,
      [50, 28, 14, 6, 2],
    );
    const weeks: Record<string, [number, number]> = {
      minor: [1, 1], moderate: [2, 4], significant: [4, 8], severe: [8, 14], season: [17, 17],
    };
    const bodyPart = rng.pick(["hamstring", "ankle", "knee", "shoulder", "concussion", "groin"]);
    return [
      {
        team,
        playerId: p.id,
        player: p.name,
        position: p.position,
        slot: p.position,
        quarter: rng.int(1, 4),
        clock: "0:00",
        bodyPart,
        suspectedType: bodyPart,
        severity,
        projectedWeeks: weeks[severity]!,
        mechanism: "contact",
        onPlay: "",
        // "a ankle injury", and "a concussion injury"
        narrative:
          bodyPart === "concussion"
            ? `${p.name} left the game with a concussion.`
            : `${p.name} left the game with ${/^[aeiou]/.test(bodyPart) ? "an" : "a"} ${bodyPart} injury.`,
      },
    ];
  }

  private teamTotals(rng: Rng, points: number): TeamGameTotals {
    const pass = clamp(Math.round(rng.normal(230, 55)), 90, 430);
    const rush = clamp(Math.round(rng.normal(110, 35)), 20, 240);
    // a tuple rather than a number[], so whatever is left over at the end has
    // somewhere provably safe to land
    const q: [number, number, number, number] = [0, 0, 0, 0];
    let left = points;
    for (let i = 0; i < 4 && left > 0; i++) {
      const s = Math.min(left, rng.pick([0, 0, 3, 7, 7, 10, 14]));
      q[i as 0 | 1 | 2 | 3] = s;
      left -= s;
    }
    if (left > 0) q[3] += left;
    return {
      points,
      totalYards: pass + rush,
      passYards: pass,
      rushYards: rush,
      plays: clamp(Math.round(rng.normal(63, 7)), 45, 85),
      thirdDownMade: rng.int(3, 9),
      thirdDownAtt: rng.int(10, 16),
      topSeconds: clamp(Math.round(rng.normal(1800, 220)), 1200, 2400),
      penalties: rng.int(2, 9),
      penaltyYards: rng.int(15, 85),
      turnovers: rng.int(0, 4),
      byQuarter: q,
    };
  }

  private starters(state: LeagueState, code: string, pos: Position, n: number): Player[] {
    return Object.values(state.players)
      .filter((p) => p.nfl_team === code && p.position === pos && !p.retired)
      .sort((a, b) => b.overall - a.overall)
      .slice(0, n);
  }

  private teamLines(rng: Rng, state: LeagueState, code: string, points: number): PlayerGameLine[] {
    const lines: PlayerGameLine[] = [];
    const tds = Math.floor(points / 7);
    const [qb] = this.starters(state, code, "QB", 1);
    const rbs = this.starters(state, code, "RB", 2);
    const wrs = this.starters(state, code, "WR", 3);
    const tes = this.starters(state, code, "TE", 1);
    const [k] = this.starters(state, code, "K", 1);

    const passYds = clamp(Math.round(rng.normal(240, 60)), 90, 430);
    const att = rng.int(26, 42);
    const passTd = clamp(rng.int(0, tds), 0, 4);
    if (qb) {
      lines.push({
        playerId: qb.id, name: qb.name, position: "QB",
        passCmp: Math.round(att * rng.float(0.55, 0.72)), passAtt: att,
        passYds, passTd, passInt: rng.int(0, 2),
        rushAtt: rng.int(1, 5), rushYds: rng.int(-2, 28), rushTd: 0,
      });
    }
    let rushTdLeft = Math.max(0, tds - passTd);
    for (const rb of rbs) {
      const a = rng.int(6, 20);
      const rtd = rushTdLeft > 0 && rng.bool(0.6) ? 1 : 0;
      rushTdLeft -= rtd;
      lines.push({
        playerId: rb.id, name: rb.name, position: "RB",
        rushAtt: a, rushYds: clamp(Math.round(a * rng.float(2.8, 5.2)), -3, 180), rushTd: rtd,
        rec: rng.int(0, 5), recYds: rng.int(0, 45), recTd: 0,
      });
    }
    let recTdLeft = passTd;
    for (const wr of [...wrs, ...tes]) {
      const r = rng.int(1, 9);
      const rtd = recTdLeft > 0 && rng.bool(0.5) ? 1 : 0;
      recTdLeft -= rtd;
      lines.push({
        playerId: wr.id, name: wr.name, position: wr.position,
        rec: r, recYds: clamp(Math.round(r * rng.float(8, 17)), 0, 190), recTd: rtd,
      });
    }
    if (k) {
      const fga = rng.int(1, 4);
      lines.push({
        playerId: k.id, name: k.name, position: "K",
        fgm: rng.int(0, fga), fga, xpm: Math.max(0, tds - 0), xpa: tds,
      });
    }
    // a few defenders
    for (const pos of ["EDGE", "ILB", "CB", "S"] as Position[]) {
      for (const d of this.starters(state, code, pos, 1)) {
        lines.push({
          playerId: d.id, name: d.name, position: pos,
          tackles: rng.int(2, 11),
          sacks: pos === "EDGE" ? rng.pick([0, 0, 1, 1, 2]) : rng.pick([0, 0, 0, 1]),
          defInt: rng.pick([0, 0, 0, 1]),
          passDef: rng.int(0, 3),
          ffum: rng.pick([0, 0, 0, 0, 0, 1]),
        });
      }
    }
    return lines;
  }

  private scoringPlays(
    rng: Rng, home: string, away: string, hs: number, as: number,
  ): ScoringPlay[] {
    const plays: ScoringPlay[] = [];
    let h = 0;
    let a = 0;
    const steps: Array<{ team: string; pts: number }> = [];
    const build = (total: number, team: string) => {
      let left = total;
      while (left > 0) {
        const p = left >= 7 && rng.bool(0.7) ? 7 : left >= 3 ? 3 : left;
        steps.push({ team, pts: p });
        left -= p;
      }
    };
    build(hs, home);
    build(as, away);
    for (const s of rng.shuffle(steps)) {
      if (s.team === home) h += s.pts;
      else a += s.pts;
      const kind = s.pts === 7 ? "TD" : s.pts === 3 ? "FG" : "score";
      plays.push({
        quarter: clamp(Math.ceil((plays.length + 1) / Math.max(1, Math.ceil(steps.length / 4))), 1, 4),
        team: s.team,
        description:
          kind === "TD"
            ? `${personName(rng)} ${rng.int(1, 45)} yd TD ${rng.bool() ? "pass" : "run"}`
            : kind === "FG"
              ? `${personName(rng)} ${rng.int(22, 54)} yd FG`
              : "Safety",
        homeScore: h,
        awayScore: a,
      });
    }
    return plays;
  }

  seedBracket(state: LeagueState): BracketState {
    if (isHumansOnly(state)) {
      return seedSingleBracket(state, (h, a, site) =>
        100 * winChance(this.teamOverall(state, h), this.teamOverall(state, a), site),
      );
    }
    // The documented rules (division champions 1-4, wild cards 5-7, the full tiebreak sequence): the same answer
    // the engine, the standings and the multiplayer server give for the same season.
    const rules = authoritativeStandings(state);
    const bySeed = (conf: "AFC" | "NFC") =>
      TEAMS.filter((t) => t.conference === conf)
        .map((t) => t.code)
        .sort((x, y) => {
          const a = state.teams[x]!;
          const b = state.teams[y]!;
          return (
            b.wins - a.wins ||
            b.pointsFor - b.pointsAgainst - (a.pointsFor - a.pointsAgainst)
          );
        })
        .slice(0, 7);
    const seeds = rules ? { AFC: rules.AFC.seeds, NFC: rules.NFC.seeds } : { AFC: bySeed("AFC"), NFC: bySeed("NFC") };
    return {
      currentRound: "WC",
      seeds,
      matchups: [...wcMatchups("AFC", seeds.AFC, state), ...wcMatchups("NFC", seeds.NFC, state)],
      champion: null,
    };
  }

  /**
   * After `round` of a humans-only (single) bracket: crown the champion or
   * pair the next round, quoting odds on the same curve the round is played
   * at. Shared with the online server's playoff block.
   */
  advanceSingle(b: BracketState, round: PlayoffRound, state: LeagueState): BracketState {
    return advanceSingleBracket(b, round, (h, a, site) =>
      100 * winChance(this.teamOverall(state, h), this.teamOverall(state, a), site),
    );
  }

  simulatePlayoffRound(state: LeagueState, round: PlayoffRound): BracketState {
    const b = clone(state.bracket!) as BracketState;
    const rng = new Rng((state.season * 31) ^ ROUND_ORDER.indexOf(round));
    const live = b.matchups.filter((m) => m.round === round && m.winner == null);
    for (const m of live) {
      if (!m.highSeed || !m.lowSeed) {
        // #1-seed bye
        m.winner = m.highSeed?.code ?? m.lowSeed?.code ?? null;
        continue;
      }
      const hi = this.teamOverall(state, m.highSeed.code);
      const lo = this.teamOverall(state, m.lowSeed.code);
      // the same measured curve the UI quotes, so the odds shown before a
      // playoff game are the odds the fallback actually plays it at — and the
      // higher seed hosts every round but the last
      const pHigh = winChance(hi, lo, m.round === "SB" ? "neutral" : "home");
      m.favoredWinProb = Math.round(pHigh * 100);
      const highWins = rng.bool(pHigh);
      const winScore = rng.int(20, 34);
      const loseScore = rng.int(10, winScore - 1);
      m.homeScore = highWins ? winScore : loseScore;
      m.awayScore = highWins ? loseScore : winScore;
      m.winner = highWins ? m.highSeed.code : m.lowSeed.code;
    }
    // advance
    if (b.format === "single") return this.advanceSingle(b, round, state);
    const next = ROUND_ORDER[ROUND_ORDER.indexOf(round) + 1] as PlayoffRound | undefined;
    if (round === "SB") {
      b.champion = b.matchups.find((m) => m.round === "SB")?.winner ?? null;
    } else if (next) {
      b.currentRound = next;
      b.matchups.push(...buildNextRound(next, b, state));
    }
    return b;
  }

  evaluateTrade(
    state: LeagueState,
    fromTeam: string,
    toTeam: string,
    fromAssets: TradeAsset[],
    toAssets: TradeAsset[],
  ): TradeEvaluation {
    // one model for every channel that answers a trade: see state/tradeModel.ts
    return judgeTrade(state, fromTeam, toTeam, fromAssets, toAssets);
  }

  computeSchemeFit(player: Player, oc: Coach | null, dc: Coach | null): number {
    const tags = new Set(player.scheme_tags);
    let fit = 62;
    if (oc?.scheme && tags.has(oc.scheme)) fit += 18;
    if (dc?.scheme && tags.has(dc.scheme)) fit += 18;
    return clamp(Math.round(fit + (player.overall - 75) * 0.2), 20, 99);
  }

  retirementOutcomes(seed: number, players: Player[]): RetirementOutcome[] {
    const out: RetirementOutcome[] = [];
    for (const p of players) {
      const baseNorm = RETIREMENT_AGE[p.position];
      const reduction = injuryAgeReduction(p.injury_history);
      const norm = baseNorm - reduction;
      const { chance: pRetire, eligible } = retirementChance(p);
      if (eligible) {
        // one draw per player, seeded by his id and the season: a shared
        // sequential stream made his fate depend on where he sat in the list
        // and on how many players ahead of him were eligible
        const retiring = retirementDraw(seed, p.id) < pRetire;
        out.push({
          playerId: p.id,
          decision: retiring ? "retiring" : "returning",
          reason: retiring
            ? `Age ${p.age} vs ${posLabel(p.position)} norm ${baseNorm}${
                reduction >= 0.5 ? ` (effective ${norm.toFixed(1)} after injury history)` : ""
              }${p.injury_history.length ? `, ${p.injury_history.length} prior injuries` : ""}`
            : `Age ${p.age}, wants another year`,
        });
      }
    }
    return out;
  }


  finalizeSeasonOutcomes(state: LeagueState): SeasonOutcome[] {
    return state.gms
      .filter((g) => g.isHuman && state.teams[g.teamCode])
      .map((g) => seasonOutcomeFor(state, g.id, g.teamCode));
  }
}

/* ---- bracket helpers -------------------------------------------------- */

function wcMatchups(conf: "AFC" | "NFC", seeds: string[], state: LeagueState): BracketMatchup[] {
  // 1-seed bye; 2v7, 3v6, 4v5
  const pair = (hi: number, lo: number): BracketMatchup => ({
    round: "WC",
    conference: conf,
    highSeed: { code: seeds[hi - 1]!, seed: hi },
    lowSeed: { code: seeds[lo - 1]!, seed: lo },
    favoredWinProb: favProb(state, seeds[hi - 1]!, seeds[lo - 1]!),
    homeScore: null,
    awayScore: null,
    winner: null,
  });
  return [
    {
      round: "WC",
      conference: conf,
      highSeed: { code: seeds[0]!, seed: 1 },
      lowSeed: null,
      favoredWinProb: 100,
      homeScore: null,
      awayScore: null,
      winner: seeds[0]!, // bye auto-advances
    },
    pair(2, 7),
    pair(3, 6),
    pair(4, 5),
  ];
}

/**
 * Pre-game favourite. `a` hosts unless told otherwise — in this bracket the
 * higher seed always does, and the Super Bowl is the one game that doesn't
 * have a host at all.
 */
function favProb(state: LeagueState, a: string, b: string, venue: Venue = "home"): number {
  const oa = state.teams[a]?.ratings.overall ?? 75;
  const ob = state.teams[b]?.ratings.overall ?? 75;
  return winProbability(oa, ob, venue, talentScaleOf(state.config));
}

export function buildNextRound(round: PlayoffRound, b: BracketState, state: LeagueState): BracketMatchup[] {
  if (round === "SB") {
    const afc = b.matchups.filter((m) => m.round === "CONF" && m.conference === "AFC")[0]?.winner;
    const nfc = b.matchups.filter((m) => m.round === "CONF" && m.conference === "NFC")[0]?.winner;
    return [
      {
        round: "SB",
        conference: "SB",
        highSeed: afc ? { code: afc, seed: 0 } : null,
        lowSeed: nfc ? { code: nfc, seed: 0 } : null,
        favoredWinProb: afc && nfc ? favProb(state, afc, nfc, "neutral") : 50,
        homeScore: null,
        awayScore: null,
        winner: null,
      },
    ];
  }
  const out: BracketMatchup[] = [];
  for (const conf of ["AFC", "NFC"] as const) {
    const prev = ROUND_ORDER[ROUND_ORDER.indexOf(round) - 1] as PlayoffRound;
    const winners = b.matchups
      .filter((m) => m.round === prev && m.conference === conf && m.winner)
      .map((m) => ({ code: m.winner!, seed: seedOf(b, conf, m.winner!) }))
      .sort((x, y) => x.seed - y.seed);
    for (let i = 0; i < Math.floor(winners.length / 2); i++) {
      const hi = winners[i]!;
      const lo = winners[winners.length - 1 - i]!;
      out.push({
        round,
        conference: conf,
        highSeed: { code: hi.code, seed: hi.seed },
        lowSeed: { code: lo.code, seed: lo.seed },
        favoredWinProb: favProb(state, hi.code, lo.code),
        homeScore: null,
        awayScore: null,
        winner: null,
      });
    }
  }
  return out;
}

function seedOf(b: BracketState, conf: "AFC" | "NFC", code: string): number {
  return b.seeds[conf].indexOf(code) + 1;
}

/* ---- attribute key tables (mirror engine schema) -------------------- */

const ATTR_KEYS: Record<Position, string[]> = {
  QB: ["throw_power", "throw_accuracy_short", "throw_accuracy_mid", "throw_accuracy_deep", "play_action", "scrambling", "clutch"],
  RB: ["carrying", "break_tackle", "ball_carrier_vision", "juke_move", "catching", "yac"],
  WR: ["catching", "route_running_short", "route_running_mid", "route_running_deep", "release", "catch_in_traffic", "yac"],
  TE: ["catching", "route_running_short", "route_running_mid", "run_block", "pass_block", "catch_in_traffic"],
  OT: ["pass_block", "run_block", "pass_block_power", "pass_block_finesse", "anchor"],
  OG: ["pass_block", "run_block", "pass_block_power", "pass_block_finesse", "anchor"],
  C: ["pass_block", "run_block", "snap_accuracy", "line_calls", "anchor"],
  EDGE: ["power_moves", "finesse_moves", "block_shedding", "pursuit", "tackle", "run_defense", "hit_power"],
  DT: ["power_moves", "finesse_moves", "block_shedding", "pursuit", "tackle", "run_defense"],
  ILB: ["tackle", "block_shedding", "pursuit", "play_recognition", "zone_coverage", "man_coverage", "hit_power", "blitz"],
  OLB: ["tackle", "block_shedding", "pursuit", "play_recognition", "zone_coverage", "blitz"],
  CB: ["man_coverage", "zone_coverage", "press", "play_recognition", "pursuit", "tackle"],
  S: ["zone_coverage", "man_coverage", "tackle", "play_recognition", "pursuit", "hit_power"],
  K: ["kick_power", "kick_accuracy", "clutch"],
  P: ["punt_power", "punt_accuracy", "hang_time", "coffin_corner"],
};

const SPEED_BASE: Record<Position, number> = {
  QB: 78, RB: 90, WR: 92, TE: 80, OT: 62, OG: 60, C: 60,
  EDGE: 84, DT: 72, ILB: 84, OLB: 84, CB: 92, S: 89, K: 55, P: 55,
};
const STRENGTH_BASE: Record<Position, number> = {
  QB: 66, RB: 78, WR: 68, TE: 80, OT: 92, OG: 93, C: 90,
  EDGE: 86, DT: 93, ILB: 84, OLB: 82, CB: 68, S: 74, K: 55, P: 55,
};

/**
 * Positional value multiplier (OQ-6-adjacent) — the real NFL market pays
 * wildly different money for the same `overall` at different positions
 * (2026 reference points: Mahomes-tier QB deals ~$45-50M/yr; Parsons/Micah-
 * tier EDGE and Smith-Njigba-tier WR both into the $40s; top tackles
 * (Sewell, Slater) ~$28-28.5M; RB is the position the market has most
 * visibly devalued this decade). Not a precise econometric fit — no public
 * per-position APY-vs-overall dataset to calibrate against the same way
 * player *ratings* have real stats behind them — but a real, sourced
 * hierarchy beats the previous "every position worth the same" formula.
 * Centred on 1.0 so `contractValueFor`'s existing overall-only curve is the
 * baseline for an average-value position.
 */
/**
 * Draft-pick trade value by round — real per-round *average*, scaled down
 * to the player-value formula's rough magnitude (round 1 ≈ an elite
 * ~90-overall starter). Derived from the Jimmy Johnson chart (the league's
 * long-standing common-language chart for pick trades, still the most
 * widely referenced despite predating modern analytics) — averaged over
 * each round's 32 picks (1: 3000/2: 2600/.../32: 590/33: 580/.../
 * 224: ~1.6, drafttek.com's maintained table) since `DraftPickAsset` only
 * carries a round, not an exact slot. The real chart is heavily convex —
 * round 1 is worth ~2.8x round 2, not the ~1.17x a flat per-round formula
 * implied before — which is the actual, well-documented shape of how NFL
 * teams value draft capital, not just this codebase's old guess.
 */
export const pickTradeValue = (round: number, scouting = false): number =>
  round === 1 && scouting ? SCOUTED_FIRST_ROUND : (PICK_VALUE_BY_ROUND[round] ?? PICK_VALUE_BY_ROUND[7]!);

/**
 * A franchise quarterback: his team's starter, good enough to be the reason
 * they win (84+), and not yet at the end. There are a handful in the league.
 */
export function isFranchiseQb(state: LeagueState, p: Player): boolean {
  if (p.position !== "QB" || p.retired || p.free_agent || p.overall < FRANCHISE_QB_OVERALL || p.age > 36) return false;
  // the best QB his team has
  return !Object.values(state.players).some(
    (x) => x.nfl_team === p.nfl_team && x.position === "QB" && !x.retired && x.id !== p.id && x.overall > p.overall,
  );
}
const FRANCHISE_QB_OVERALL = 84;

/**
 * What a franchise quarterback costs beyond his rating.
 *
 * The value curve prices a 94 quarterback at about two firsts, two seconds and
 * a third, and a GM got Joe Burrow for exactly that. In the NFL a quarterback
 * of that class has essentially never been traded for picks, because the supply
 * is a few dozen people and the position decides games more than any other: a
 * team that moves one is starting over. So the price climbs steeply past 80
 * (x1 at 80, x2.4 at 84, x5.5 at 90, x8.5 at 94) and past 84 is a premium
 * most of a draft's capital can't reach. (And the CPU won't sell one at all
 * for anything but another franchise quarterback, in `evaluateTrade`.)
 */
export function franchiseQbPremium(state: LeagueState, p: Player): number {
  if (p.position !== "QB" || p.overall <= 80) return 1;
  const over = p.overall - 80;
  const star = isFranchiseQb(state, p) ? 1 : 0.6;
  return 1 + (over * 0.35 + Math.pow(over, 1.6) * 0.06) * star * 1.25;
}

/**
 * What one asset is worth in a trade — the single currency.
 *
 * `evaluateTrade` judges every deal with this, so anything that *builds* a
 * deal has to price with it too. `state/aiTrades.ts` used to keep a parallel
 * scale of its own (`overall - 42` for players, `(33 - round * 5)` for
 * picks), and the two disagreed badly at both ends: it ignored position
 * entirely, and it priced a seventh-round pick at 3 against this table's 0.5
 * while pricing a first at ~28 against 82.7. A suitor could therefore meet
 * its own target for a 95 quarterback with a guard and two sevenths and
 * genuinely believe it had made a fair offer.
 */
export function tradeAssetValue(state: LeagueState, a: TradeAsset): number {
  if (a.kind === "player") {
    const p = state.players[a.playerId ?? ""];
    if (!p) return playerTradeBase(60);
    return playerPerformanceValue(state, p) + playerContractValue(state, p);
  }
  const round = a.pick?.round ?? 4;
  const raw = pickTradeValue(round, !!state.config.scouting);
  // and a pick two drafts away is worth less than the same pick this year
  // discounted by distance, and scaled by where the pick projects to land
  return a.pick ? raw * futureDiscount(a.pick, state.season) * pickSlotFactor(state, a.pick) : raw;
}

/** Stages in which a season is under way, so a player's contract year is partly played and he has already aged into it. */
const IN_SEASON_STAGES = new Set(["regularSeason", "tradeDeadline", "tradeDeadlineSummary", "midseasonFreeAgency", "midseasonFreeAgencySummary", "midseasonDepthChart", "playoffs"]);

/** What a player is worth for how good he is: rating, position, age and whether he is fit to play. Nothing about his contract. */
export function playerPerformanceValue(state: LeagueState, p: Player): number {
  return (
    playerTradeBase(p.overall) *
    tradePositionWeight(p.position, p.overall) *
    franchiseQbPremium(state, p) *
    tradeAgeFactor(p.age, p.position) *
    tradeAvailabilityFactor(p, IN_SEASON_STAGES.has(state.stage))
  );
}

/**
 * Chart points per $M of contract surplus. A starter paid his market rate has a surplus of a few $M (the cap rises, his pay does
 * not), a rookie star paid a fraction of his worth tens of $M, and a veteran paid for years he will not play at his level a negative
 * one; at this weight those are a few points, a quarter of a player's worth, and a real liability.
 */
export const TRADE_CONTRACT_WEIGHT = 0.55;

/**
 * What the rest of his contract adds to (or takes from) a player's trade value.
 *
 * The projected surplus (`contractSurplusM`: the market price of the rating he will have each year, in that year's dollars, less
 * his pay, weighted by the chance he is still playing) in chart points. The old factor paid a bonus for years of control whatever the
 * player was going to be, so a 33-year-old on four years was worth more than the same man on one. A bad contract can now cost its
 * holder value, but only what it costs to be rid of it: a team can always release him for `releasePenalty`, so no liability is worth more
 * than that, and a good one is capped at two and a half years of his market price so the chart stays a chart.
 */
export function playerContractValue(state: LeagueState, p: Player): number {
  if (!p.contract) return 0;
  const scale = marketScale(state);
  const inSeason = IN_SEASON_STAGES.has(state.stage);
  const surplus = contractSurplusM(p, {
    scale,
    agedFirst: !inSeason,
    firstYearShare: inSeason ? clamp(1 - state.week / 18, 0.1, 1) : 1,
  });
  const floor = -releaseObligation(p);
  const ceiling = 2.5 * contractValueFor(p.overall, p.position, scale);
  return TRADE_CONTRACT_WEIGHT * clamp(surplus, floor, ceiling);
}

/** How much of his usual worth an injured player is, this season: a player out for the year is worth about half. */
export function tradeAvailabilityFactor(p: Player, inSeason: boolean): number {
  const inj = p.injury_status;
  if (!inSeason || !inj) return 1;
  const weeks = inj.weeks_out_est ? (inj.weeks_out_est[0] + inj.weeks_out_est[1]) / 2 : inj.status === "out" ? 6 : 1;
  const lost = inj.status === "out" ? clamp(weeks / 12, 0.1, 1) * 0.5 : inj.status === "doubtful" ? 0.08 : 0.03;
  return 1 - lost;
}

/**
 * What a player's rating is worth on the trade market, before position, age
 * and contract. Steep at the top: a 94 is worth well over twice an 80, and a
 * 72 under a tenth of him, so stars cost a premium and no pile of ordinary
 * players adds up to one.
 */
export function playerTradeBase(overall: number): number {
  return Math.max(0.3, Math.pow(Math.max(0, clamp(overall, 40, 99) - 55) / 35, 3) * 90);
}

/**
 * A quarterback's position weight comes with being a starter worth having: a
 * 71 is priced like any other backup, an 82 or better like a quarterback.
 */
export function tradePositionWeight(position: Position, overall: number): number {
  const full = TRADE_POSITION_VALUE[position] ?? 1;
  return position === "QB" ? 1 + (full - 1) * clamp((overall - 70) / 12, 0, 1) : full;
}

/**
 * Trade value by position: the NFL market's hierarchy, not the engine's.
 *
 * `POSITION_VALUE` (below) prices free-agent salaries by what the engine
 * measures a rating point to be worth, and on this engine an interior
 * defensive lineman measures low — so trades priced a 92 defensive tackle
 * below a 78 corner (playthrough). Teams do not trade like that: an elite
 * three-technique costs a premium pick haul. This table follows the real
 * market (premium: QB, edge, tackle, corner, receiver; then the interior),
 * with interior linemen a little under the edge rather than a third of a
 * corner.
 */
export const TRADE_POSITION_VALUE: Record<Position, number> = {
  QB: 2.92,
  EDGE: 1.3,
  OT: 1.15,
  WR: 1.15,
  CB: 1.15,
  DT: 1.08,
  S: 0.9,
  OG: 0.92,
  C: 0.88,
  TE: 0.9,
  ILB: 0.85,
  RB: 0.78,
  OLB: 0.6,
  K: 0.3,
  P: 0.2,
};

/**
 * Youth is worth paying for and age is a discount, steeply after thirty.
 * Quarterbacks age three years slower and running backs two years faster.
 */
export function tradeAgeFactor(age: number, position: Position): number {
  const a = age - (position === "QB" ? 3 : 0) + (position === "RB" ? 2 : 0);
  if (a <= 23) return 1.15;
  if (a <= 25) return 1.1;
  if (a <= 28) return 1;
  if (a === 29) return 0.9;
  if (a === 30) return 0.8;
  if (a === 31) return 0.68;
  if (a === 32) return 0.56;
  return 0.45;
}

const PACKAGE_DEPTH_DISCOUNT = 0.45;

/**
 * What a set of assets is worth together.
 *
 * Players do not add up: a roster has one starting quarterback, and five
 * 76-rated backups are not a 93 — they are five roster spots, most of them
 * sitting behind somebody. Summing them let a CPU offer five depth players
 * for Joe Burrow and call it fair, and would have let a GM do the same to
 * a CPU team. So the best player in a package counts in full and each one
 * after it for 45% of the one before (1, 0.45, 0.2, …): extra bodies barely
 * move a deal, and a pile of spares never buys a star. Picks stay
 * additive: two firsts for a star is a real trade.
 */
export function packageValue(
  state: LeagueState,
  assets: TradeAsset[],
  /** how each asset is priced: the chart (`tradeAssetValue`), or a team's own reading of it */
  valueOf: (a: TradeAsset) => number = (a) => tradeAssetValue(state, a),
  /** how much of a liability counts: 1 for a team taking one on, less for one shedding it (relief is worth less than the cost) */
  liabilityWeight = 1,
): number {
  let flat = 0;
  const players: number[] = [];
  for (const a of assets) {
    const v = valueOf(a);
    if (a.kind === "player" && v > 0) players.push(v);
    // picks add, and so does what a bad contract costs: a liability is not a depth piece to be discounted behind a better one
    else flat += a.kind === "player" ? v * liabilityWeight : v;
  }
  players.sort((x, y) => y - x);
  return flat + players.reduce((sum, v, k) => sum + v * Math.pow(PACKAGE_DEPTH_DISCOUNT, k), 0);
}

/**
 * A pick is worth the player it is likely to land, on his cheap rookie deal,
 * with the development ahead of him. Measured over twelve drafts per setting
 * (mean overall / potential by slot): with scouting, picks 1-5 land 81/90 and
 * 21-32 land 74/83; without, 78/88 and 74/83; round two 70/78. Each is priced
 * at halfway to its potential on `playerTradeBase`, plus the contract saving.
 * These are the middle of a round; `pickSlotFactor` moves them by slot.
 */
const PICK_VALUE_BY_ROUND: Record<number, number> = {
  1: 50,
  2: 21,
  3: 11,
  4: 5,
  5: 2.4,
  6: 1.4,
  7: 0.5,
};
/** Scouting finds better players at the top of the draft. */
const SCOUTED_FIRST_ROUND = 55;


// What a point of rating is worth at each position — in trade value and in
// free-agent asking prices (`contractValueFor`, `expectedSalary`).
//
// Two-thirds of the way from the real-market hierarchy this table started
// from to what the engine *measures* a point to be worth in scoring margin
// (`analysis/38_unit_links.ts`: each unit's elite starters swapped into a
// median team, margin per rating point, per starter), then rescaled so a
// roster's total payroll is unchanged. Re-measured when the team-strength
// index began reading each channel from its own units — the pass rush and
// the coverage now decide sacks and picks together, and a back no longer
// moves his quarterback's numbers — which lifted corners, edge rushers and
// interior linemen and took running backs and safeties down. The market used to price the NFL's hierarchy while games paid
// out the engine's: a running back or a safety was worth nearly twice what
// he cost, a tackle or a tight end far less, and the only GM who could
// exploit it was the one who had measured it — the Master AI. Now the price
// follows the game, and the unit grades and fit tags say why.
export const POSITION_VALUE: Record<Position, number> = {
  QB: 2.92,
  CB: 1.42,
  EDGE: 1.35,
  RB: 1.21,
  S: 1.11,
  OT: 1.0,
  ILB: 0.97,
  OG: 0.9,
  C: 0.9,
  WR: 0.87,
  TE: 0.84,
  DT: 0.79,
  OLB: 0.27,
  K: 0.5,
  P: 0.25,
};

/** $M/year, roughly convex in overall, scaled by position value if given —
 *  also used by store.ts's AI bidding (both for players and, without a
 *  position, for coach salaries off their own skill rating). */
/**
 * The most any one deal pays in a year: 24% of the $255M cap. The top of the
 * NFL market sits around a fifth of the cap; uncapped, the curve asked $90M a
 * year for an elite quarterback — over a third of a team's room for one man.
 */
export const MAX_CONTRACT_M = 61;

export function contractValueFor(overall: number, position?: Position, scale = 1): number {
  const posMult = position ? (POSITION_VALUE[position] ?? 1) : 1;
  // `scale` is how far the cap has risen (`state/capEconomy.ts`): the price of a contract issued today, and the ceiling on one
  return Math.min(round1(MAX_CONTRACT_M * scale), round1((0.9 + Math.pow(Math.max(0, overall - 55) / 10, 2.2)) * posMult * scale));
}

/**
 * The nine development roles, thirty-two candidates each — mean 72, sd 15,
 * redrawn (not clipped) into 35-99. The same pool `generateCoachMarket`
 * builds inline, on its own RNG stream so that function's output is
 * unchanged.
 *
 * Exists for `HybridSimulationService`: the engine adapter's coach market is
 * the real HC/OC/DC staffs plus generated coordinators and nothing else. A
 * league created while the adapter was up therefore had no position coaches
 * at all, and every coaching draft stopped dead after round three — no team
 * could fill a QB-coach vacancy from a market of head coaches.
 */
export function generateDevelopmentCoaches(seed: number, idPrefix = "cd"): Coach[] {
  const rng = new Rng(seed ^ 0x3d3d);
  const out: Coach[] = [];
  let n = 0;
  for (const role of DEVELOPMENT_ROLES) {
    for (let i = 0; i < 32; i++) {
      let ovr = Math.round(rng.normal(72, 15));
      let guard = 0;
      while ((ovr < 35 || ovr > 99) && guard++ < 50) ovr = Math.round(rng.normal(72, 15));
      out.push({
        id: `${idPrefix}_${++n}`,
        name: fullPersonName(rng),
        role,
        team: null,
        contract: null,
        overall: clamp(ovr, 35, 99),
      });
    }
  }
  return out;
}
