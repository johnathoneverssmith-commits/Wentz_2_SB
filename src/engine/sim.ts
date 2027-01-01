/**
 * Game loop — event chronology per spec §4. TS port of `analysis/engine/sim.py`.
 *
 * Keep behaviourally in step with the Python engine (validated at §22: 15/20
 * league metrics within 10% of the empirical 2023–25 baseline). Rating modifiers
 * are 0 unless a `rosters` pair is supplied. Simplifications flagged in the
 * Python module apply here too (qb_hit / pass_location from marginals,
 * kickoff/XP hard-coded, sack-yд fixed, team aggregates only, penalties for
 * scrimmage + punt).
 */

import {
  predictProba,
  sampleAirYards,
  sampleClass,
  sampleDpiYards,
  sampleExactYards,
  samplePenaltyBucket,
  samplePuntDistance,
  samplePuntReturn,
  sampleRunoff,
  sampleRzYac,
} from "./loaders.js";
import {
  QB_EFFECT,
  qbEffectActive,
  attributeZ,
  completionLogitShift,
  fgLogitShift,
  interceptionLogitShift,
  puntDistanceShift,
  puntPlacementLogitShift,
  puntReturnYardsShift,
  rushYardsShift,
  sackLogitShift,
  yacYardsShift,
} from "./ratings.js";
import {
  INJURY_PER_PLAY,
  type InjuryEvent,
  type InjuryPlayContext,
  makeInjury,
} from "./injury.js";
import { Rng } from "./rng.js";
import { homePenaltyScale, homeShift, type HomeEdge } from "./home-field.js";
import { strengthIndex, strengthShift } from "./team-strength.js";
import {
  blitzContext,
  blitzEffect,
  blockingZ,
  type CreditKind,
  kickerLegZ,
  qbMobilityZ,
  receivingZ,
  returnerZ,
  styleGrades,
  creditWeight,
  synergyShift,
} from "./synergy.js";
import { withRookiePlaytime } from "./roster.js";
import {
  cleanPlan,
  type DecisionRecord,
  FIELD_GOAL_LIMIT,
  type GamePlan,
  fourthDelta,
  fourthSane,
  isDefaultPlan,
  kickoffEffect,
  lateAndTrailing,
  leanDelta,
  passLogit,
  personnelDelta,
  personnelQuality,
  qbRunEffect,
  returnEffect,
  twoPointOdds,
  twoPointProb,
} from "./gameplan.js";
import { NO_WEATHER_EFFECT, type Weather, type WeatherEffect, weatherEffect } from "./weather.js";
import { REST_DT1, REST_DT2, REST_EDGE1, REST_EDGE2, type Lineup, type Roster, roster } from "./roster.js";
import type { Staff } from "./staff.js";
import type { Player } from "../schema/player.js";
import { defSchemeFitShift, defSchemeFitShiftDerived, offSchemeFitShift, offSchemeFitShiftDerived } from "./staff-fit.js";
import {
  dcDefenseShift,
  hcGoForItDelta,
  hcPenaltyScale,
  ocOffenseShift,
  ocTempoScale,
} from "./staff-shift.js";

const PASS_LOC = ["left", "middle", "right"] as const;
const PASS_LOC_P = [0.31, 0.38, 0.31];
const QB_HIT_RATE = 0.135;
const QB_HIT_BY_DEPTH: Record<string, number> = {
  BEHIND_LOS: 0.065,
  SHORT: 0.084,
  INTERMEDIATE: 0.113,
  DEEP: 0.132,
};
const M09_COMPLETE_CALIB: Record<string, number> = {
  BEHIND_LOS: 0.3,
  SHORT: 0.03,
  INTERMEDIATE: -0.07,
  DEEP: -0.1,
};
const FUMBLE_LOST_RATE = 0.48;
// M24 snap gaps run ~1 s/play long; trim so drives eat the right wall clock and
// the right number fit per team-game (fewer sec/drive => more drives => more
// scoring). See analysis/engine/sim.py CLOCK_SCALE.
const CLOCK_SCALE = 0.958;
const XP_RATE = 0.958;
const KICKOFF_TOUCHBACK = 0.66;
const PICK_SIX_RATE = 0.088; // share of INTs returned for a TD (2023–25: 111/1254)
const SCOOP_SIX_RATE = 0.064; // share of lost fumbles returned for a TD (2023–25: 55/863)
const KICK_RETURN_TD_RATE = 0.007;
const PUNT_RETURN_TD_RATE = 0.02;
const SACK_YARDS = [-12, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0];
const _syp = [2, 4, 6, 9, 12, 16, 16, 12, 9, 5, 2, 1];
const SACK_YARDS_P = _syp.map((x) => x / _syp.reduce((p, q) => p + q, 0));
/**
 * Global penalty-hazard calibration (V1.7).
 *
 * The penalty module's hazards are fit per situation, and every one of them
 * came out light: the league drew 4.88 flags per team-game against a real
 * 6.16, and three of the four §22 misses were this one number. So this is a
 * single global scale on the fitted hazards rather than a refit — the shape
 * of *when* fouls happen is the part the model earned, and it is not what was
 * wrong.
 *
 * 1.22 measured over 1,500 games, pool-free path:
 *
 *   penalties/team-game   4.88 -> 5.99  (real 6.16, -20.8% -> -2.8%)
 *   penalty yds/team-game 42.2 -> 51.7  (real 50.0, -15.7% -> +3.3%)
 *   DPI/team-game         0.38 -> 0.49  (real 0.52, -26.7% -> -6.0%)
 *
 * Three metrics move from failing to passing. The response is not linear —
 * 1.22 buys 1.23x the flags — because more flags thrown also means more of
 * them are worth accepting, and a declined flag is not a penalty.
 *
 * Points per team-game moves 21.79 -> 21.85, inside the noise at this sample,
 * so this does not disturb the §26 joint calibration. `points_sd` is
 * untouched at 8.87 and remains the one open miss; it is a different problem
 * (the league is too consistent) and wants its own work.
 */
const PENALTY_HAZARD_SCALE = 1.22;

const ENV = { roof: "outdoors", env_temp: 60.0, env_wind: 5.0, temp_missing: 0 } as const;

type Stats = Record<string, number>;
type Ctx = Record<string, number | string>;
type Shift = Record<string, number>;

/** One per drive. `result` is a canonical key (see analysis/lib_py/drives.py). */
export interface DriveRecord {
  team: number;
  startYl: number;
  result: string;
  plays: number;
  crossedMid: boolean;
  points: number;
  firstDowns: number;
}

/** One per scrimmage play — opt-in trace for a play-by-play / field view. */
export interface PlayRec {
  team: number; // 0 home, 1 away — possessing team
  quarter: number;
  clock: string; // mm:ss remaining in the quarter, pre-snap
  down: number;
  ydstogo: number;
  /** distance to the offense's target end zone, pre-snap (100 = own goal line). */
  ballOn: number;
  call: "pass" | "run" | "sack" | "scramble" | "punt" | "field_goal";
  /** air-yard bucket for passes, else "". */
  depth: string;
  gained: number;
  // scrimmage: complete | incomplete | sack | scramble | run | interception | fumble
  // field_goal: made | missed. punt: touchback | downed | returned | return_td
  outcome: string;
  firstDown: boolean;
  touchdown: boolean;
  turnover: boolean;
  /**
   * Cosmetic player attribution for a play-by-play view (needs `rosters`).
   * Picked deterministically from the on-field lineup and the play's own
   * already-rolled numbers (depth/down/distance) — not a modeled usage share,
   * and it costs no extra RNG draws, so it never perturbs the sim.
   */
  passer?: string | undefined;
  /** the intended receiver (pass) or ball-carrier (run/scramble). */
  targetOrRusher?: string | undefined;
  /** the defender credited on a sack / interception / forced fumble. */
  defender?: string | undefined;
  /** who made the tackle on a run or a completed pass (cosmetic, like the rest). */
  tackler?: string | undefined;
  /** kicker (field_goal) or punter (punt) — cosmetic attribution. */
  kicker?: string | undefined;
  /** punt returner, when the punt is fielded and run back — cosmetic attribution. */
  returner?: string | undefined;
  /** field_goal attempt distance, or punt gross distance, in yards. */
  distance?: number | undefined;
  /**
   * [home, away] as the play is snapped.
   *
   * Recorded rather than derived because points don't all arrive on the play
   * that produced them: a pick-six is traced as an interception and *then*
   * scores, and a kickoff return can score between two traced plays. A
   * consumer that wants the score after a play reads the next play's
   * `scoreBefore` (and the game's final score for the last one), which is
   * exact in every one of those cases.
   *
   * Only populated when the trace is on, and costs no RNG draws.
   */
  scoreBefore: [number, number];
}

/**
 * What kind of score a `ScoreEvent` is.
 *
 * `interception_return_td` / `fumble_return_td` are the defence's own
 * touchdowns, which the play trace shows only as the turnover that preceded
 * them; the points land on the *other* side from the traced play's offence.
 */
export type ScoreKind =
  | "touchdown"
  | "field_goal"
  | "extra_point"
  | "two_point"
  | "safety"
  | "interception_return_td"
  | "fumble_return_td"
  | "punt_return_td"
  | "kick_return_td";

/**
 * One scoring event, written by the engine at the moment the points are
 * booked (opt-in with the play trace; logging only, no RNG, no effect on play).
 *
 * This is the authoritative scoring record. Before it existed a consumer had
 * to reconstruct who scored, and when, from the turnover plays and the drive
 * log, and the reconstruction guessed the quarter and the player for
 * defensive scores (see `src/sim-service/boxscore-map.ts`).
 */
export interface ScoreEvent {
  type: "score";
  /** which side got the points: 0 home, 1 away (not necessarily the offence on the traced play). */
  side: 0 | 1;
  points: number;
  kind: ScoreKind;
  /** quarter and pre-snap clock of the traced play that caused the score, or the current time for an untraced kick return. */
  quarter: number;
  clock: string;
  /**
   * Index into `playTrace` of the play that caused the score, or null when
   * none did (a kickoff returned for a touchdown, and the extra point after it).
   */
  playIndex: number | null;
  /**
   * The player who scored, only where the engine knows: the interceptor on an
   * interception return (the engine models no laterals) and the punt returner.
   * Absent on a fumble return (the engine names who forced it, not who
   * recovered it), on a kick return, and wherever ratings are off.
   */
  scorer?: string | undefined;
  /** [home, away] once these points are on the board. */
  scoreAfter: [number, number];
}

/** Down, distance and spot of the ball (yards to the offence's end zone) around a penalty. */
export interface BallState {
  down: number;
  ydstogo: number;
  yardline100: number;
}

/**
 * An accepted penalty. The play it nullified was never traced, which is why
 * the trace shows field-position and down jumps that nothing else explains.
 */
export interface PenaltyEvent {
  type: "penalty";
  /** the side that committed the foul. */
  team: 0 | 1;
  onOffense: boolean;
  /** a dead-ball foul (false start and the like) as opposed to one on a live play. */
  deadBall: boolean;
  bucket: string;
  yards: number;
  quarter: number;
  clock: string;
  /** index of the next traced play, i.e. the snap this penalty came before. */
  beforePlayIndex: number;
  before: BallState;
  after: BallState;
  /** the foul gave the offence a new set of downs. */
  automaticFirstDown: boolean;
}

/** A snap the trace does not carry: a spike or a kneel-down. */
export interface ClockPlayEvent {
  type: "spike" | "kneel";
  team: 0 | 1;
  quarter: number;
  clock: string;
  beforePlayIndex: number;
  down: number;
}

/**
 * The start of an overtime period. The traced plays do not say they are in
 * overtime: `qtr` is never advanced for it (the model reads `qtr`, so it
 * can't be), so the first snaps are labelled "Q4 0:00" and the rest count a
 * fifteen-minute quarter down. This is the marker consumers use instead.
 * Every event logged during overtime carries `quarter` 5 for the first
 * period (6 for the next, in the playoffs) and the overtime clock.
 */
export interface OvertimeStartEvent {
  type: "overtime_start";
  /** 1 for the first overtime period. */
  period: number;
  /** index of the first traced play of the period. */
  beforePlayIndex: number;
  /** length of the period in seconds. */
  seconds: number;
}

export type GameEvent = ScoreEvent | PenaltyEvent | ClockPlayEvent | OvertimeStartEvent;

function clip(x: number, lo: number, hi: number): number {
  return Math.min(Math.max(x, lo), hi);
}

/**
 * A soft limit on how far a channel's roster-driven shift can go.
 *
 * Ratings, team strength and synergy each add to a channel's logit, and the
 * sum has no ceiling: a 54-rated quarterback behind a 58-rated line against
 * an 83-rated defence added up to +2.8 on the sack logit, a sack on half of
 * all dropbacks, a team that threw twelve passes a game and scored two
 * points. Nothing in football (or in the data this was fitted to) is that
 * lopsided. Within `knee` the shift is untouched, so every matchup the model
 * was validated on plays exactly as before; beyond it the shift bends toward
 * `cap` and never passes it. Applied to the roster terms only: home field,
 * coaching and the league calibration sit outside it.
 */
export function softCap(x: number, knee: number, cap: number): number {
  const a = Math.abs(x);
  if (a <= knee) return x;
  const room = cap - knee;
  return Math.sign(x) * (knee + room * Math.tanh((a - knee) / room));
}
/**
 * Per channel: [knee, cap] on the roster shift *before* the talent scale
 * multiplies it (logits; yards for the run). Limiting the raw sum and then
 * scaling keeps the talent setting meaningful at the extremes: an all-star
 * team still wins by more at Extreme than at Realistic, it just cannot be
 * more than a bounded distance from a real one at any setting.
 */
const SHIFT_LIMIT = {
  complete: [0.35, 0.55],
  sack: [0.45, 0.75],
  interception: [0.35, 0.55],
  rushYards: [0.55, 1.0],
} as const;
const limited = (channel: keyof typeof SHIFT_LIMIT, x: number): number => softCap(x, SHIFT_LIMIT[channel][0], SHIFT_LIMIT[channel][1]);

class Team {
  s: Stats = {};
}

export class Game {
  rng: Rng;
  score: [number, number] = [0, 0];
  teams: [Team, Team] = [new Team(), new Team()];
  qtr = 1;
  gsr = 3600;
  hsr = 1800;
  qsr = 900;
  pos = 0;
  toRemaining: [number, number] = [3, 3];
  yardline100 = 75.0;
  down = 1;
  ydstogo = 10.0;
  receivedOpening = 1;
  rosters: [Roster, Roster] | null;
  staff: [Staff, Staff] | null;
  /** No home team: the Super Bowl, and any sim with no real venue behind it. */
  neutralSite = false;
  rzFlag = false;
  /** game-day conditions (`weather.ts`); null plays in neutral air */
  weather: Weather | null = null;
  /** each team's game plan (`gameplan.ts`), home then away; null (or the default plan) is the engine as validated */
  plans: [GamePlan, GamePlan] | null = null;
  /** every decision a plan had a hand in, when the tests ask for it (no RNG, no effect on the game) */
  audit: DecisionRecord[] | null = null;
  wx: WeatherEffect = NO_WEATHER_EFFECT;
  /** scrimmage snaps so far, and which front starters sit out this one */
  private snaps = 0;
  private restMask = 0;
  clockStopped = true; // running-clock state for 2-minute-drill management

  // opt-in flavour outputs (null = disabled, [] = collect). Both consume no RNG
  // when disabled, so the validation / parity paths are untouched.
  playTrace: PlayRec[] | null = null;
  /**
   * Opt-in, with the trace: scores, accepted penalties and spikes/kneels in
   * the order they happened. Pure logging; see `GameEvent`.
   */
  eventLog: GameEvent[] | null = null;
  /** 0 outside overtime, else the overtime period. Read only by the event log. */
  private otPeriod = 0;
  /** the event-log clock at the current snap, taken where the trace takes its own. Read only by the event log. */
  private snapClock = "";
  injuryLog: InjuryEvent[] | null = null;
  /** ids of starters pulled from THIS game by an injury. */
  readonly injuredOut = new Set<string>();

  // ---- per-drive instrumentation (V1.6 points-gap work) --------------
  // One record per drive: { team, startYl, result, plays, crossedMid, points }.
  drivesLog: DriveRecord[] = [];
  private driveOpen = false;
  private dStartYl = 75.0;
  private dPlays = 0;
  private dCross = false;
  private dTeam = 0;
  private dPts0 = 0;
  private dFd0 = 0;

  /** which overtime rule a tied game plays (`GameStaff.overtime`) */
  overtime: "legacy" | "nfl" = "legacy";
  /** a playoff game: overtime runs until somebody wins */
  mustDecide = false;
  /** a league's own scoring correction (`GameStaff.offenseAdjust`) */
  offenseAdjust = 0;
  private _calib: OffenseCalibration | null = null;
  /** the league offsets for this game's talent setting (`offenseCalibrationFor`) */
  private get calib(): OffenseCalibration {
    return (this._calib ??= withQbRefit(offenseCalibrationFor(this.talent), this.talent));
  }

  constructor(
    rng: Rng,
    rosters: [Roster, Roster] | null = null,
    staff: [Staff, Staff] | null = null,
    neutralSite = false,
    talent = 1,
  ) {
    this.rng = rng;
    this.rosters = rosters;
    this.staff = staff;
    this.neutralSite = neutralSite;
    this.talent = talent;
  }

  /**
   * Multiplies every shift that comes from the players — the rating families,
   * the team-strength index and synergy — and nothing else: home field and
   * the coaching layer keep their fitted size. One is the validated engine.
   * Above one, better players and better-built rosters win more often and by
   * more, which is what a franchise game's "talent impact" setting trades
   * realism for: every roster decision, human or CPU, matters more.
   */
  private readonly talent: number;

  // ---- helpers ---------------------------------------------------------
  private other(): number {
    return 1 - this.pos;
  }
  private get ratingsOn(): boolean {
    return this.rosters !== null;
  }
  private get staffOn(): boolean {
    return this.staff !== null;
  }
  /**
   * Which side of the home-field advantage the offense is on.
   *
   * Team index 0 is the home team. Gated on the rating layer for the same
   * reason the coaching layer is: a pool-free `simulateGame(seed)` has two
   * anonymous sides and no venue, so it stays byte-identical to what it was.
   */
  private get homeEdge(): HomeEdge {
    if (!this.ratingsOn || this.neutralSite) return 0;
    return this.pos === 0 ? 1 : -1;
  }

  /**
   * The team-strength edge for the offense, in index points.
   *
   * Gated on the rating layer like everything else that reads a roster: a
   * pool-free `simulateGame(seed)` has no teams to be better or worse than
   * each other, and must stay byte-identical to what it was.
   */
  private strengthEdge(channel: "complete" | "sack" | "rushYards" | "interception"): number {
    if (!this.ratingsOn) return 0;
    return strengthShift(
      strengthIndex(this.rosters![this.pos as 0 | 1]),
      strengthIndex(this.rosters![this.other() as 0 | 1]),
      channel,
    );
  }

  private offPlan(): GamePlan | null {
    return this.ratingsOn ? (this.plans?.[this.pos as 0 | 1] ?? null) : null;
  }
  private defPlan(): GamePlan | null {
    return this.ratingsOn ? (this.plans?.[this.other() as 0 | 1] ?? null) : null;
  }
  /** the last two minutes of the game, where the clock rather than the plan decides what a team does */
  private finalTwoMinutes(): boolean {
    return this.qtr >= 4 && this.qsr <= 120;
  }
  /**
   * What both teams' plans do to this snap, on top of everything else: the
   * blitz the defence is sending, the personnel the offence is in. Zero for a
   * default plan, so the validated engine is untouched.
   */
  private planShift(o: Lineup, d: Lineup): { complete: number; sack: number } {
    const po = this.offPlan();
    const pd = this.defPlan();
    let complete = 0;
    let sack = 0;
    if (po) {
      const pers = personnelDelta(po);
      const q = personnelQuality(po, this.tightEndGrades(o));
      complete += pers.complete + q.complete + leanDelta(po, styleGrades(o)).complete;
      sack += pers.sack + q.sack;
    }
    if (pd && pd.blitz !== 0) {
      const b = pd.blitz / 100;
      // Pressure gets home more, and a beaten blitz gives up the big play: the
      // coordinator's blitz trade (`staff-shift.ts`), moved by who sends it
      // (the line most, then the linebackers and the secondary: `blitzEffect`)
      // and who it is sent at. A great quarterback behind a great line
      // punishes it.
      const bz = blitzContext(o, d);
      const eff = blitzEffect(bz);
      sack += b * (0.3 + eff.sack);
      complete += b * (0.1 + eff.complete);
    }
    return { complete, sack };
  }

  /** what the offence's quarterback-run dial does with this quarterback's legs (all zero for a default plan) */
  private qbRunShift(o: Lineup): ReturnType<typeof qbRunEffect> {
    const po = this.offPlan();
    if (!po || po.qbRun === 0 || this.finalTwoMinutes()) return { scramble: 0, sack: 0, scrambleYards: 0, keeperShare: 0, keeperYards: 0 };
    return qbRunEffect(po, qbMobilityZ(o.QB1));
  }

  /** the tight ends' blocking, and how the second one catches against the receiver he replaces */
  private tightEndGrades(o: Lineup): { blocking: number; receivingGap: number } {
    const te2 = this.off().depthAt("TE", 1, this.injuredOut);
    const blocking = (blockingZ(o.TE1) + (te2 ? blockingZ(te2) : blockingZ(o.TE1))) / 2;
    return { blocking, receivingGap: receivingZ(te2 ?? o.TE1) - receivingZ(o.WR3) };
  }

  private off(): Roster {
    return this.rosters![this.pos as 0 | 1];
  }
  private def(): Roster {
    return this.rosters![this.other() as 0 | 1];
  }
  /** possessing team's on-field offense, minus anyone hurt this game. */
  private offLineup(): Lineup {
    return this.off().offense(this.injuredOut);
  }
  private defLineup(nickel = false): Lineup {
    return this.def().defense(nickel, this.injuredOut, this.restMask);
  }

  /**
   * Which front starters take this snap off.
   *
   * Starters played every snap, so a team's third tackle and third edge
   * rusher never touched the field and a line was exactly as good as its top
   * four. Real fronts rotate - starting tackles play about 60-70% of snaps,
   * edge rushers 75-85% - and rotate more the longer a drive keeps them on
   * the field, which is how depth on the line, and a tired defense, show up
   * on the scoreboard. Like credit attribution, a hash of where the game is
   * rather than the game's random numbers, so it never shifts the dice.
   */
  private rotation(): number {
    let h = Math.imul(this.snaps + 1, 2654435761) ^ Math.imul(this.gsr + 7, 40503) ^ Math.imul(this.pos + 1, 0x9e3779b9);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0x297a2d39) >>> 0;
    // a defense on the field for a long drive tires: +2 points of rotation a
    // snap past the sixth, to a ceiling
    const tired = Math.max(0, this.dPlays - 6) * 2;
    const dt = Math.min(45, 30 + tired);
    const edge = Math.min(35, 20 + tired);
    let mask = 0;
    if (h % 100 < dt) mask |= (h >>> 7) % 5 < 2 ? REST_DT1 : REST_DT2;
    if ((h >>> 12) % 100 < edge) mask |= (h >>> 20) % 5 < 2 ? REST_EDGE1 : REST_EDGE2;
    return mask;
  }
  private clockText(): string {
    const s = Math.max(0, this.qsr);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  /**
   * Deterministic "who touched it" pick for the trace — a weighted slot pool
   * per situation, indexed by numbers the play has already rolled (down,
   * distance, depth) so it varies play to play without spending RNG.
   */
  private attribution(
    call: PlayRec["call"],
    depth: string,
    outcome: string,
    down: number,
    ydstogo: number,
  ): {
    passer?: string | undefined;
    targetOrRusher?: string | undefined;
    defender?: string | undefined;
    tackler?: string | undefined;
  } {
    if (!this.ratingsOn) return {};
    const o = this.offLineup();
    const d = this.defLineup();
    // Still no RNG: a hash of where the game is (play count, clock, down,
    // distance, depth). The old index was down/distance alone, so the same
    // few situations always credited the same man — one edge rusher could
    // collect a season of sacks from third-and-long.
    let h = (this.playTrace?.length ?? 0) * 2654435761 + this.gsr * 40503 + down * 7919 + Math.round(ydstogo) * 131 + depth.length;
    const next = (): number => {
      h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
      h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
      return ((h ^ (h >>> 15)) >>> 0) / 0x100000000;
    };
    /**
     * a weighted pick over [player, weight] pairs, skipping empty slots; with
     * a credit kind, each slot's share is tilted toward whoever is better at
     * that job (`creditWeight`)
     */
    const weighted = (pool: [Player | null | undefined, number][], kind?: CreditKind): string | undefined => {
      const live = pool
        .filter((x): x is [Player, number] => !!x[0])
        .map(([p, w]): [Player, number] => [p, kind ? w * creditWeight(p, kind) : w]);
      const total = live.reduce((n, [, w]) => n + w, 0);
      let r = next() * total;
      for (const [p, w] of live) if ((r -= w) <= 0) return p.name;
      return live.at(-1)?.[0].name;
    };
    const offRoster = this.off();
    const out = this.injuredOut;
    const tackleOnRun = (): string | undefined =>
      weighted([[d.ILB1, 17], [d.ILB2, 14], [d.S1, 11], [d.S2, 9], [d.EDGE1, 9], [d.EDGE2, 8], [d.DT1, 8], [d.DT2, 7], [d.CB1, 5], [d.CB2, 5]], "tackle");
    const tackleOnCatch = (): string | undefined =>
      depth === "DEEP"
        ? weighted([[d.S1, 30], [d.S2, 25], [d.CB1, 25], [d.CB2, 20]], "tackle")
        : weighted([[d.CB1, 13], [d.CB2, 12], [d.ILB1, 16], [d.ILB2, 13], [d.S1, 15], [d.S2, 13], [d.CB3, 7], [d.EDGE1, 4], [d.EDGE2, 4]], "tackle");

    // the hitter who knocks it loose — weighted by who hits hardest, not a
    // fixed slot (the old pick ignored skill entirely)
    const forcer = (): string | undefined =>
      weighted(
        call === "run"
          ? [[d.ILB1, 30], [d.ILB2, 15], [d.EDGE1, 20], [d.EDGE2, 10], [d.DT1, 10], [d.S1, 10], [d.CB1, 5]]
          : [[d.CB1, 22], [d.CB2, 16], [d.S1, 22], [d.S2, 14], [d.ILB1, 16], [d.EDGE1, 10]],
        "strip",
      );

    if (call === "run") {
      // designed runs: the lead back most, his backup a real share, and the
      // odd end-around or designed QB run — every carry to RB1 made a
      // 3,000-yard rusher and a thousand-yard back on every team; a lead back
      // at two thirds still put ~25 backs over a thousand (the NFL has ~15)
      // (the second back's share is the plan's: 35% by default, which is the
      // 56 / 30 split these weights were written with)
      const committee = (this.offPlan()?.rbCommittee ?? 35) / 100;
      const targetOrRusher = weighted([
        [o.RB1 ?? o.TE1, 86 * (1 - committee)],
        [offRoster.depthAt("RB", 1, out), 86 * committee],
        [o.QB1, 10 + 40 * Math.max(0, (this.offPlan()?.qbRun ?? 0) / 100)],
        [o.WR3, 4],
      ]);
      return outcome === "fumble"
        ? { targetOrRusher, defender: forcer() }
        : { targetOrRusher, tackler: tackleOnRun() };
    }
    if (call === "scramble") {
      const name = o.QB1?.name;
      return outcome === "fumble"
        ? { passer: name, targetOrRusher: name, defender: forcer() }
        : { passer: name, targetOrRusher: name };
    }
    if (call === "sack") {
      return {
        passer: o.QB1?.name,
        // spread like a real rush: the best edge leads, but a season's sacks
        // run through the whole front (the leader was reaching 35-47)
        defender: weighted([[d.EDGE1, 24], [d.EDGE2, 21], [d.DT1, 15], [d.DT2, 11], [d.ILB1, 9], [d.ILB2, 6], [d.S1, 5], [d.CB1, 4], [d.CB2, 3], [d.S2, 2]], "sack"),
      };
    }

    // pass (complete / incomplete / interception / fumble after the catch)
    const passer = o.QB1?.name;
    // Target shares by depth, weighted the way offenses actually spread the
    // ball. The old uniform pools left WR1 out of the short game entirely and
    // split deep balls two ways, so one receiver could catch 2,500 yards.
    const rb2 = offRoster.depthAt("RB", 1, out);
    const receiverPool: Record<string, [Player | null | undefined, number][]> = {
      BEHIND_LOS: [[o.RB1, 40], [o.TE1, 20], [o.WR3, 15], [rb2, 15], [o.WR2, 10]],
      SHORT: [[o.WR1, 24], [o.WR2, 22], [o.WR3, 18], [o.TE1, 22], [o.RB1, 14]],
      INTERMEDIATE: [[o.WR1, 34], [o.WR2, 28], [o.TE1, 22], [o.WR3, 16]],
      DEEP: [[o.WR1, 36], [o.WR2, 32], [o.WR3, 18], [o.TE1, 14]],
    };
    const target = weighted(receiverPool[depth] ?? [[o.WR1, 1], [o.WR2, 1], [o.WR3, 1], [o.TE1, 1]]);
    // who is covering this throw: deep balls are the safeties' and the
    // corners', short ones the corners', linebackers' and nickel's
    const coverPool: [Player | null | undefined, number][] =
      depth === "DEEP"
        ? [[d.S1, 30], [d.S2, 24], [d.CB1, 26], [d.CB2, 20]]
        : depth === "BEHIND_LOS"
          ? [[d.ILB1, 30], [d.ILB2, 22], [d.S1, 14], [d.EDGE1, 12], [d.CB1, 11], [d.CB2, 11]]
          : [[d.CB1, 26], [d.CB2, 22], [d.CB3, 12], [d.S1, 14], [d.S2, 10], [d.ILB1, 10], [d.ILB2, 6]];
    if (outcome === "interception") {
      return { passer, targetOrRusher: target, defender: weighted(coverPool, "interception") };
    }
    if (outcome === "fumble") return { passer, targetOrRusher: target, defender: forcer() };
    if (outcome === "complete") return { passer, targetOrRusher: target, tackler: tackleOnCatch() };
    // An incompletion the coverage broke up. No defender was ever credited on
    // one, so "passes defended" read zero for every defensive back in the
    // league. About a third of incompletions are a breakup in the NFL (~3.6 a game); the
    // rest are drops, throwaways and misses.
    if (outcome === "incomplete" && next() < 0.32) {
      // the coverage pool plus the linemen who bat balls at the line — the
      // corners alone were averaging 19 passes defended (the NFL's ~13)
      const breakPool: [Player | null | undefined, number][] =
        depth === "DEEP" ? coverPool : [...coverPool, [d.EDGE1, 5], [d.EDGE2, 4], [d.DT1, 4], [d.DT2, 2]];
      return { passer, targetOrRusher: target, defender: weighted(breakPool, "breakup") };
    }
    return { passer, targetOrRusher: target };
  }

  /** Deterministic punt-returner pick from the receiving team's skill players. */
  private pickReturner(): string | undefined {
    if (!this.ratingsOn) return undefined;
    const o = this.def().offense(this.injuredOut); // this.pos is still the kicking team here
    const pool = [o.WR3, o.RB1, o.WR2].filter((x): x is NonNullable<typeof x> => !!x);
    return pool.length ? pool[Math.round(this.yardline100) % pool.length]!.name : undefined;
  }

  private tracePlay(p: {
    call: PlayRec["call"];
    depth: string;
    gained: number;
    outcome: string;
    down: number;
    ydstogo: number;
    ballOn: number;
    quarter: number;
    clock: string;
    firstDown: boolean;
    touchdown: boolean;
    turnover: boolean;
  }): void {
    if (this.playTrace)
      this.playTrace.push({
        team: this.pos as 0 | 1,
        scoreBefore: [this.score[0], this.score[1]],
        ...p,
        gained: Math.round(p.gained),
        ballOn: Math.round(p.ballOn),
        ydstogo: Math.round(p.ydstogo * 10) / 10,
        ...this.attribution(p.call, p.depth, p.outcome, p.down, p.ydstogo),
      });
  }

  /** One per-play injury hazard roll. No-op (and no RNG draw) unless collecting. */
  private rollInjury(
    call: PlayRec["call"],
    depth: string,
    gained: number,
    outcome: string,
    quarter: number,
    clock: string,
  ): void {
    if (!this.injuryLog || !this.ratingsOn) return;
    if (this.rng.random() >= INJURY_PER_PLAY) return;
    const slots = (l: Lineup) =>
      Object.entries(l).map(([slot, player]) => ({ slot, player: player ?? undefined }));
    const ctx: InjuryPlayContext = {
      offenseTeam: this.off().team,
      defenseTeam: this.def().team,
      quarter,
      clock,
      call,
      outcome,
      gained,
      depth,
      offense: slots(this.offLineup()),
      defense: slots(this.defLineup()),
    };
    const ev = makeInjury(this.rng, ctx);
    if (!ev) return;
    if (this.playTrace) ev.playIndex = this.playTrace.length - 1; // tracePlay ran first
    this.injuryLog.push(ev);
    this.injuredOut.add(ev.playerId); // next man up for the rest of the game
  }
  /** Staff of the team currently on offense / defense. */
  private offStaff(): Staff {
    return this.staff![this.pos as 0 | 1];
  }
  private defStaff(): Staff {
    return this.staff![this.other() as 0 | 1];
  }
  /** Penalty-hazard multiplier — average of both head coaches' discipline. */
  private penScale(): number {
    if (!this.staffOn) return 1;
    return (
      (hcPenaltyScale(this.staff![0].headCoach) + hcPenaltyScale(this.staff![1].headCoach)) / 2
    );
  }

  /**
   * Coaching contribution to the offense's resolvers: the possessing team's OC
   * boost + the defending team's DC suppression/blitz. Zero without a staff.
   */
  private staffOffShift(): { complete: number; rush: number; sack: number } {
    if (!this.staffOn || !this.ratingsOn) return { complete: 0, rush: 0, sack: 0 };
    const ocS = this.offStaff().oc;
    const dcS = this.defStaff().dc;
    const oc = ocOffenseShift(ocS);
    const dc = dcDefenseShift(dcS);
    const o = this.offLineup();
    const d = this.defLineup();
    // Phase 0 scheme fit: each side's fit mode is its own staff's flag; a
    // league sets it for every team, so a mixed pair only occurs in tests.
    const offLine = [o.QB1, o.RB1, o.WR1, o.WR2, o.WR3, o.TE1, o.LT, o.LG, o.C, o.RG, o.RT];
    const defLine = [d.EDGE1, d.EDGE2, d.DT1, d.DT2, d.ILB1, d.ILB2, d.CB1, d.CB2, d.S1, d.S2];
    const noFit = { complete: 0, rush: 0 };
    const ofit =
      this.offStaff().schemeFit === "off"
        ? noFit
        : this.offStaff().schemeFit === "derived"
          ? offSchemeFitShiftDerived(ocS.scheme, offLine)
          : offSchemeFitShift(ocS.scheme, offLine.map((p) => p?.scheme_tags));
    const dfit =
      this.defStaff().schemeFit === "off"
        ? noFit
        : this.defStaff().schemeFit === "derived"
          ? defSchemeFitShiftDerived(dcS.scheme, defLine)
          : defSchemeFitShift(dcS.scheme, defLine.map((p) => p?.scheme_tags));
    // The blitz against the personnel on both sides of it: corners who can
    // hold up alone let it get home and give little back; a great line picks
    // it up; a great quarterback punishes it. Centred on the reference
    // lineups, so an ordinary matchup is the flat blitz trade it always was.
    const bz = blitzContext(o, d);
    const b = dcS.blitzBias;
    const eff = blitzEffect(bz);
    const blitzSack = b * eff.sack;
    const blitzComplete = b * eff.complete;
    return {
      complete: oc.complete + dc.complete + ofit.complete + dfit.complete + blitzComplete,
      rush: oc.rush + dc.rush + ofit.rush + dfit.rush,
      sack: dc.sack + blitzSack,
    };
  }

  private offShift(kind: "M09" | "M04" | "M20"): Shift | null {
    // (the league-average offense calibration rides along with the ratings:
    // `OFFENSE_CALIB` below)
    if (!this.ratingsOn) return null;
    const o = this.offLineup();
    const d = this.defLineup(this.down >= 3 && this.ydstogo >= 6);
    const catchers = [o.WR1, o.WR2, o.WR3, o.TE1];
    const dbs = [d.CB1, d.CB2, d.S1, d.S2];
    if (d.CB3 !== undefined) dbs.push(d.CB3);
    const ol = [o.LT, o.LG, o.C, o.RG, o.RT];
    const rush = [d.EDGE1, d.EDGE2, d.DT1, d.DT2];
    const staff = this.staffOffShift();
    // home field rides the same rails as the coaching layer: a logit nudge on
    // the resolvers where the real advantage was measured (`home-field.ts`)
    const edge = this.homeEdge;
    if (kind === "M09") {
      return {
        COMPLETE:
          this.talent *
            limited(
              "complete",
              completionLogitShift(catchers, dbs, o.QB1 ?? null) +
                this.strengthEdge("complete") +
                synergyShift(o, d, "complete"),
            ) +
          staff.complete +
          homeShift(edge, "complete") +
          this.calib.complete +
          (this.yardline100 <= 20 ? this.calib.rzComplete : 0) +
          (this.down >= 3 ? this.calib.thirdDown * (this.down === 4 ? fourthLongTaper(this.ydstogo) : 1) : 0) +
          this.planShift(o, d).complete +
          this.offenseAdjust,
        INTERCEPTION:
          this.talent *
            limited(
              "interception",
              interceptionLogitShift(o.QB1 ?? null) + this.strengthEdge("interception") + synergyShift(o, d, "interception"),
            ) +
          homeShift(edge, "interception") +
          this.calib.interception,
      };
    }
    if (kind === "M04") {
      const qb = this.qbRunShift(o);
      return {
        SACK:
          this.talent * limited("sack", sackLogitShift(ol, rush) + this.strengthEdge("sack") + synergyShift(o, d, "sack")) +
          staff.sack +
          this.planShift(o, d).sack +
          qb.sack +
          homeShift(edge, "sack") +
          this.calib.sack,
        ...(qb.scramble !== 0 ? { SCRAMBLE: qb.scramble } : {}),
      };
    }
    if (kind === "M20") {
      return {
        MADE:
          this.talent * fgLogitShift(this.off().kicker()) +
          homeShift(edge, "fgMade") +
          this.calib.fg +
          this.wx.fg +
          this.wx.fgPerYard * Math.max(0, this.yardline100 + 18 - 30),
      };
    }
    return null;
  }

  /**
   * The run game's share of the plan: heavier personnel block better, and a
   * back who shares the work is fresher but the one behind him is worse (all
   * relative to the league's usual 35%, so a default plan adds nothing).
   */
  private planRushShift(o: Lineup, front7: (Player | null | undefined)[]): number {
    const po = this.offPlan();
    if (!po) return 0;
    let yards = personnelDelta(po).rush + personnelQuality(po, this.tightEndGrades(o)).rush + leanDelta(po, styleGrades(o)).rush;
    const c = po.rbCommittee / 100;
    const c0 = 0.35;
    if (c !== c0) {
      const ol = [o.LT, o.LG, o.C, o.RG, o.RT];
      const rb2 = this.off().depthAt("RB", 1, this.injuredOut);
      const lead = rushYardsShift(ol, front7, o.RB1 ?? null);
      const second = rushYardsShift(ol, front7, rb2 ?? o.RB1 ?? null);
      // expected yards a carry from the change in who carries it, plus the legs
      yards += (c - c0) * (second - lead) * this.talent + 0.3 * (c - c0);
    }
    return yards;
  }

  private rushYdMod(): number {
    if (!this.ratingsOn) return 0;
    const o = this.offLineup();
    const d = this.defLineup();
    const front7 = [d.EDGE1, d.EDGE2, d.DT1, d.DT2, d.ILB1, d.ILB2];
    return (
      this.talent *
        limited(
          "rushYards",
          rushYardsShift([o.LT, o.LG, o.C, o.RG, o.RT], front7, o.RB1 ?? null) +
            this.strengthEdge("rushYards") +
            synergyShift(o, d, "rushYards"),
        ) +
      this.staffOffShift().rush +
      this.planRushShift(o, front7) +
      homeShift(this.homeEdge, "rushYards") +
      this.calib.rushYards +
      (this.yardline100 <= 20 ? this.calib.rzRush : 0) +
      this.offenseAdjust * 1.5
    );
  }

  /**
   * Yards per completion from the passer's arm: throw power and deep accuracy, which no layer reads. Mean zero over the
   * reference quarterbacks; exactly zero (and no arithmetic) unless `QB_EFFECT.arm` is set.
   */
  private qbArmYards(): number {
    if (QB_EFFECT.arm === 0 || !this.ratingsOn) return 0;
    const a = this.offLineup().QB1?.attributes as Record<string, number | undefined> | undefined;
    const z1 = attributeZ("throw_power", a?.throw_power ?? Number.NaN);
    const z2 = attributeZ("throw_accuracy_deep", a?.throw_accuracy_deep ?? Number.NaN);
    return QB_EFFECT.arm * (((z1 ?? 0) + (z2 ?? 0)) / 2);
  }

  private yacYdMod(): number {
    if (!this.ratingsOn) return 0;
    const o = this.offLineup();
    const d = this.defLineup();
    const tacklers = [d.CB1, d.CB2, d.S1, d.S2, d.ILB1, d.ILB2];
    return this.talent * yacYardsShift(o.WR1 ?? null, tacklers);
  }

  private st(k: string, v = 1, team?: number): void {
    const s = this.teams[(team ?? this.pos) as 0 | 1].s;
    s[k] = (s[k] ?? 0) + v;
  }

  // ---- per-drive instrumentation --------------------------------
  private startDrive(): void {
    this.driveOpen = true;
    this.dStartYl = this.yardline100;
    this.dPlays = 0;
    this.dCross = this.yardline100 < 50.0;
    this.dTeam = this.pos;
    this.dPts0 = this.score[this.pos as 0 | 1];
    this.dFd0 = this.teams[this.pos as 0 | 1].s.first_down ?? 0;
    this.clockStopped = true; // clock is stopped on any change of possession
  }

  private finishDrive(result: string): void {
    // A 0-play drive that only "ends the half" never happened (e.g. the OT
    // kickoff after a walk-off score) — drop it.
    if (!this.driveOpen || (this.dPlays === 0 && result === "end_of_half")) {
      this.driveOpen = false;
      return;
    }
    this.driveOpen = false;
    this.drivesLog.push({
      team: this.dTeam,
      startYl: this.dStartYl,
      result,
      plays: this.dPlays,
      crossedMid: this.dCross,
      points: this.score[this.dTeam as 0 | 1] - this.dPts0,
      firstDowns: (this.teams[this.dTeam as 0 | 1].s.first_down ?? 0) - this.dFd0,
    });
  }

  private ctx(shotgun = 0): Ctx {
    return {
      down: this.down,
      ydstogo: this.ydstogo,
      yardline_100: this.yardline100,
      goal_to_go: this.yardline100 <= this.ydstogo ? 1 : 0,
      qtr: this.qtr,
      game_seconds_remaining: this.gsr,
      half_seconds_remaining: this.hsr,
      score_differential: this.score[this.pos as 0 | 1] - this.score[this.other() as 0 | 1],
      posteam_timeouts_remaining: this.toRemaining[this.pos as 0 | 1],
      defteam_timeouts_remaining: this.toRemaining[this.other() as 0 | 1],
      shotgun,
      is_home_offense: 1 - this.pos,
      ...ENV,
    };
  }

  // ---- clock ---------------------------------------------------------

  /**
   * Move to the next quarter once this one is spent.
   *
   * Every path that can take `qsr` to zero has to call this, and for a long
   * time two of them didn't — see `burn`.
   */
  private rollQuarter(): void {
    if (this.qsr === 0 && this.gsr > 0) {
      this.qtr += 1;
      this.qsr = 900;
      if (this.qtr === 3) {
        this.hsr = 1800;
        this.toRemaining = [3, 3];
        this.kickoff(1 - this.receivedOpening, "end_of_half");
      }
    }
  }

  /**
   * Take `seconds` off every clock at once, credit them as possession, and
   * roll the quarter if that spent it.
   *
   * The three counters have to move together, and the reason is not
   * bookkeeping neatness. `qsr` floors at zero and `hsr` doesn't, so a runoff
   * that overshoots the end of a quarter takes more off the half than off the
   * quarter, and the gap can never be recovered. Let that happen a few times
   * and the half runs out while the quarter still has time on it — at which
   * point the end-of-half machinery has nothing to end, no play advances the
   * clock, and the game spins until the 400-play guard stops it. That was
   * roughly one game in 370 finishing at halftime, with a box score to match.
   *
   * The two paths that used to subtract a fixed amount without capping or
   * rolling — a dead-ball penalty's four seconds and a spike's one — go
   * through here now.
   */
  private burn(seconds: number): void {
    const e = this.qsr > 0 ? Math.min(seconds, this.qsr) : seconds;
    this.gsr = Math.max(0, this.gsr - e);
    this.hsr = Math.max(0, this.hsr - e);
    this.qsr = Math.max(0, this.qsr - e);
    this.st("top", e);
    this.rollQuarter();
  }

  private advanceClock(bucket: string, noHuddle = 0, driveEnds = false, deferRoll = false): void {
    const cs = this.gsr <= 300 ? "final_5min" : this.gsr <= 600 ? "final_10min" : "normal";
    let e = sampleRunoff(bucket, noHuddle, cs, this.rng) * CLOCK_SCALE;
    if (this.staffOn) e = e * ocTempoScale(this.offStaff().oc);
    // Ball control: a team that has chosen to run, and has the back and the
    // line to do it well, stays on the field longer on every carry (it gets
    // the first down, and it makes the defense wait). That is the point of the
    // style: time of possession, and with it fewer snaps for the other side.
    // A running plan on a bad line is the opposite, and runs the clock less.
    const lean = this.offPlan();
    if (lean && lean.passRate < 0 && bucket.startsWith("run") && !this.finalTwoMinutes()) {
      const grade = styleGrades(this.offLineup()).run;
      e = e * (1 + 0.0125 * -lean.passRate * Math.max(-0.4, Math.min(1.6, 0.4 + grade)));
    }
    if (driveEnds) e = e * 0.65;
    e = Math.round(e);
    if (this.qsr > 0) e = Math.min(e, this.qsr);
    this.gsr = Math.max(0, this.gsr - e);
    this.hsr = Math.max(0, this.hsr - e);
    this.qsr = Math.max(0, this.qsr - e);
    this.st("top", e);
    // a scoring play books its points first (see the resolve step), and so does
    // every other play: inside a snap the roll waits for `play()` to finish
    // resolving it (see `holdRoll`)
    if (!deferRoll && !this.holdRoll) this.rollQuarter();
  }

  // ---- scoring / possession ---------------------------------------
  private scorePts(pts: number, team?: number, kind?: ScoreKind): void {
    this.score[(team ?? this.pos) as 0 | 1] += pts;
    if (this.eventLog && kind) this.logScore(pts, (team ?? this.pos) as 0 | 1, kind);
    this.st("points", pts, team);
    // extra points, for a kicker's scoring line (the box score's special teams)
    if (pts === 1) this.st("xp_made", 1, team);
  }

  /** Book a score in the event log, stamped with the play that caused it. Logging only. */
  private logScore(points: number, side: 0 | 1, kind: ScoreKind): void {
    const log = this.eventLog!;
    const trace = this.playTrace!;
    const prev = log.at(-1);
    // an extra point or two-point try belongs to the touchdown before it
    const follows = kind === "extra_point" || kind === "two_point";
    const base = follows && prev?.type === "score" ? prev : undefined;
    const playIndex = base ? base.playIndex : kind === "kick_return_td" ? null : trace.length - 1;
    const rec = playIndex === null ? undefined : trace[playIndex];
    let scorer: string | undefined;
    if (rec && kind === "interception_return_td") scorer = rec.defender;
    else if (rec && kind === "punt_return_td") scorer = rec.returner;
    log.push({
      type: "score",
      side,
      points,
      kind,
      quarter: this.loggedQuarter(rec?.quarter ?? base?.quarter ?? this.qtr),
      // an extra point shares its touchdown's time; a score off a snap is stamped with the snap, not the clock after the play
      clock: base ? base.clock : rec ? this.snapClock : this.loggedClock(this.clockText()),
      playIndex,
      scorer,
      scoreAfter: [this.score[0], this.score[1]],
    });
  }

  /** quarter and clock as the event log states them: overtime has its own, the trace's are not usable there. */
  private loggedQuarter(traced: number): number {
    return this.otPeriod > 0 ? 4 + this.otPeriod : traced;
  }

  private loggedClock(traced: string): string {
    if (this.otPeriod === 0) return traced;
    const s = Math.max(0, Math.round(this.gsr));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  private ballState(): BallState {
    return {
      down: this.down,
      ydstogo: Math.round(this.ydstogo * 10) / 10,
      yardline100: Math.round(this.yardline100),
    };
  }

  private touchdown(): void {
    this.scorePts(6, undefined, "touchdown");
    this.st("td");
    this.tryAfterTouchdown();
    this.kickoff(this.other());
  }

  /**
   * The point after: a kick, unless the plan has a say. The chart and the dial
   * decide whether to go for two (`twoPointProb`); the offence's own quality
   * decides whether it works.
   */
  private tryAfterTouchdown(): void {
    const plan = this.offPlan();
    const diff = this.score[this.pos as 0 | 1] - this.score[this.other() as 0 | 1];
    const p = twoPointProb(plan, { diff, qtr: this.qtr, gsr: this.gsr });
    if (plan && plan.twoPoint !== 0) {
      const go = p >= 1 ? true : p <= 0 ? false : this.rng.random() < p;
      this.audit?.push({ kind: "two", go, diff, qtr: this.qtr, gsr: this.gsr });
      if (go) {
        this.st("two_att");
        const odds = this.ratingsOn ? twoPointOdds(styleGrades(this.offLineup())) : 0.48;
        if (this.rng.random() < odds) {
          this.scorePts(2, undefined, "two_point");
          this.st("two_made");
        }
        return;
      }
    }
    if (this.rng.random() < XP_RATE) this.scorePts(1, undefined, "extra_point");
  }

  private turnover(returnYards = 0, spot?: number, result = "downs"): void {
    this.finishDrive(result);
    const yl = spot ?? this.yardline100;
    this.pos = this.other();
    this.yardline100 = clip(100 - yl - returnYards, 1, 99);
    this.down = 1;
    this.ydstogo = Math.min(10.0, this.yardline100);
    this.st("drives");
    this.rzFlag = false;
    this.startDrive();
  }

  /** the best of the receiving team's usual returners: how dangerous he is with the ball in space */
  private bestReturnerZ(team: number): number {
    const o = this.rosters![team as 0 | 1].offense(this.injuredOut);
    return Math.max(...[o.WR3, o.RB1, o.WR2].map((p) => returnerZ(p)));
  }

  private kickoff(receiving: number, result = "touchdown"): void {
    this.finishDrive(result); // close the drive that led to this kickoff
    const kicking = 1 - receiving;
    this.pos = receiving;
    // the two plans' kick dials; none in the last two minutes, where the clock decides
    const live = this.ratingsOn && this.plans && !this.finalTwoMinutes();
    const kp = live ? this.plans![kicking as 0 | 1] : null;
    const rp = live ? this.plans![receiving as 0 | 1] : null;
    const ke = kp && kp.kickoff !== 0 ? kickoffEffect(kp.kickoff, kickerLegZ(this.rosters![kicking as 0 | 1].kicker())) : null;
    const re = rp && rp.returns !== 0 ? returnEffect(rp.returns, this.bestReturnerZ(receiving)) : null;
    const tdRate = KICK_RETURN_TD_RATE * (ke?.tdMult ?? 1) * (re?.tdMult ?? 1);
    const returnTd = (): boolean => {
      this.scorePts(6, receiving, "kick_return_td");
      this.st("st_td", 1, receiving);
      this.st("kr_td", 1, receiving);
      if (this.rng.random() < XP_RATE) this.scorePts(1, receiving, "extra_point");
      this.kickoff(1 - receiving);
      return true;
    };
    if (this.rng.random() < clip(KICKOFF_TOUCHBACK + (ke?.touchback ?? 0), 0.1, 0.97)) {
      if (ke && ke.outOfBounds > 0 && this.rng.random() < ke.outOfBounds) {
        // sailed out of bounds: the receiving team takes it at its own 40
        this.yardline100 = 60.0;
      } else if (re && re.touchbackToReturn > 0 && this.rng.random() < re.touchbackToReturn) {
        // brought out of the end zone: a live return from deep
        if (this.rng.random() < tdRate) return void returnTd();
        const spot = clip(24 + this.rng.normal(0, 7) + 3 * this.bestReturnerZ(receiving) + re.returnYards, 8, 55);
        if (this.rng.random() < re.fumbleLost) return void this.kickoffFumble(receiving, spot);
        this.yardline100 = clip(100 - spot, 45, 99);
      } else {
        this.yardline100 = 70.0;
      }
    } else if (re && re.fairCatch > 0 && this.rng.random() < re.fairCatch) {
      // the knee: no return, no risk, the 25
      this.audit?.push({ kind: "fair_catch", qtr: this.qtr, gsr: this.gsr, diff: this.score[receiving as 0 | 1] - this.score[kicking as 0 | 1] });
      this.yardline100 = 75.0;
    } else {
      if (this.rng.random() < tdRate) return void returnTd();
      const spot = 25 + this.rng.normal(3, 6) + (ke?.spotShift ?? 0) + (re?.returnYards ?? 0);
      // a live return can be put on the ground (only when the team has chosen to bring it back)
      if (re && re.fumbleLost > 0 && this.rng.random() < re.fumbleLost) return void this.kickoffFumble(receiving, spot);
      this.yardline100 = clip(100 - spot, 55, 99);
    }
    this.down = 1;
    this.ydstogo = 10.0;
    this.st("drives", 1, receiving);
    this.rzFlag = false;
    this.startDrive();
  }

  /** The receiving team fumbles the return away: the kicking team takes over where it landed (`spot` yards from the receiver's goal). */
  private kickoffFumble(receiving: number, spot: number): void {
    const kicking = 1 - receiving;
    this.st("fumble", 1, receiving);
    this.st("fumble_lost", 1, receiving);
    this.st("turnover", 1, receiving);
    this.pos = kicking;
    this.yardline100 = clip(spot, 1, 99);
    this.down = 1;
    this.ydstogo = Math.min(10.0, this.yardline100);
    this.st("drives", 1, kicking);
    this.rzFlag = false;
    this.startDrive();
  }

  private newSeries(firstDown: boolean): void {
    if (firstDown) {
      this.down = 1;
      this.ydstogo = Math.min(10.0, this.yardline100);
    }
  }

  // ---- penalties (Model 25) ------------------------------------
  private penCtx(playFamily?: string): Ctx {
    const c: Ctx = { ...this.ctx(0), posteam_type: this.pos === 0 ? "home" : "away" };
    if (playFamily !== undefined) c.play_family = playFamily;
    return c;
  }

  private presnapPenalty(): boolean {
    // the crowd-noise channel: a road offense that can't hear its own snap
    // count false-starts more, and that is where the measured foul gap is
    const p =
      (predictProba("M25a", this.penCtx()).DEADBALL_PEN ?? 0.032) *
      PENALTY_HAZARD_SCALE *
      this.penScale() *
      homePenaltyScale(this.homeEdge);
    if (this.rng.random() >= p) return false;
    const b = samplePenaltyBucket("deadball", "ALL", this.rng);
    const onOff = this.rng.random() < b.off_share;
    const team = onOff ? this.pos : this.other();
    const before = this.eventLog ? this.ballState() : null;
    const clockAtFoul = this.eventLog ? this.clockText() : "";
    let autoFirst = false;
    this.st("penalty", 1, team);
    this.st("penalty_yards", 5.0, team);
    if (onOff) {
      this.yardline100 = Math.min(this.yardline100 + 5.0, 99.0);
      this.ydstogo += 5.0;
    } else {
      this.yardline100 = Math.max(this.yardline100 - 5.0, 1.0);
      if (5.0 >= this.ydstogo) {
        this.st("first_down");
        this.newSeries(true);
        autoFirst = true;
      } else {
        this.ydstogo -= 5.0;
      }
    }
    if (this.eventLog && before)
      this.eventLog.push({
        type: "penalty",
        team: team as 0 | 1,
        onOffense: onOff,
        deadBall: true,
        bucket: b.bucket,
        yards: 5,
        quarter: this.loggedQuarter(this.qtr),
        clock: this.loggedClock(clockAtFoul),
        beforePlayIndex: this.playTrace!.length,
        before,
        after: this.ballState(),
        automaticFirstDown: autoFirst,
      });
    // Capped at what's left in the quarter, like every other runoff.
    //
    // Uncapped, `qsr` floors at zero while `hsr` takes the whole four
    // seconds, and the two drift apart by the difference — permanently,
    // because the floor can't be undone. Enough of those and the half runs
    // out while the quarter still has time on it, at which point the
    // end-of-half logic has nothing to end and the game spins until the
    // 400-play guard stops it. That is how roughly one game in 370 used to
    // finish at halftime.
    // the offense still has the ball through a dead-ball penalty, so the
    // four seconds are its possession like any other runoff
    this.burn(4);
    return true;
  }

  private liveballPenalty(playFamily: string, gained: number, s0: [Stats, Stats]): boolean {
    const b = samplePenaltyBucket("liveball", playFamily, this.rng);
    const onOff = this.rng.random() < b.off_share;
    let yd: number;
    if (b.is_spot_foul) {
      const band =
        this.yardline100 <= 20 ? "opp_rz" : this.yardline100 <= 50 ? "opp_mid" : "own_half";
      yd = Math.min(sampleDpiYards(band, this.rng), this.yardline100 - 1.0);
    } else {
      yd = Math.round(b.mean_yards / 5.0) * 5 || 5.0;
    }
    const autoFirst = this.rng.random() < b.p_auto_first;
    const gainedFirst = this.ydstogo - gained <= 0;

    if (onOff) {
      if (gained <= -yd && !gainedFirst) return false;
    } else if (autoFirst) {
      if (gainedFirst && gained >= yd) return false;
    } else {
      if (gainedFirst || gained >= yd) return false;
    }

    // accept: nullify the play
    this.teams[0].s = { ...s0[0] };
    this.teams[1].s = { ...s0[1] };
    const team = onOff ? this.pos : this.other();
    const before = this.eventLog ? this.ballState() : null;
    const clockAtFoul = this.eventLog ? this.clockText() : "";
    let gaveFirst = false;
    this.st("penalty", 1, team);
    this.st("penalty_yards", yd, team);
    if (b.bucket === "defensive_pass_interference") this.st("dpi", 1, this.other());

    if (onOff) {
      this.yardline100 = Math.min(this.yardline100 + yd, 99.0);
      this.ydstogo += yd;
      if (b.bucket === "intentional_grounding") this.down = Math.min(this.down + 1, 4);
    } else {
      this.yardline100 = Math.max(this.yardline100 - yd, 1.0);
      if (autoFirst || yd >= this.ydstogo) {
        this.st("auto_first_pen");
        this.st("first_down"); // nflverse counts a penalty first down
        this.newSeries(true);
        gaveFirst = true;
      } else {
        this.ydstogo -= yd;
      }
    }
    if (this.eventLog && before)
      this.eventLog.push({
        type: "penalty",
        team: team as 0 | 1,
        onOffense: onOff,
        deadBall: false,
        bucket: b.bucket,
        yards: yd,
        quarter: this.loggedQuarter(this.qtr),
        clock: this.loggedClock(clockAtFoul),
        beforePlayIndex: this.playTrace!.length,
        before,
        after: this.ballState(),
        automaticFirstDown: gaveFirst,
      });
    this.advanceClock("pass_incomplete");
    return true;
  }

  // ---- one play ------------------------------------------------
  private canKneelOut(): boolean {
    if (this.score[this.pos as 0 | 1] - this.score[this.other() as 0 | 1] <= 0) return false;
    if (!(this.qsr <= 150 && (this.qtr === 2 || this.qtr === 4))) return false;
    const burnable = 2 + 42 * (4 - this.down) - 40 * this.toRemaining[this.other() as 0 | 1];
    return this.hsr <= burnable;
  }

  private logClockPlay(type: "spike" | "kneel"): void {
    this.eventLog?.push({
      type,
      team: this.pos as 0 | 1,
      quarter: this.loggedQuarter(this.qtr),
      clock: this.loggedClock(this.clockText()),
      beforePlayIndex: this.playTrace!.length,
      down: this.down,
    });
  }

  private kneelOut(): void {
    this.logClockPlay("kneel");
    this.st("kneel_out");
    this.dPlays += 1;
    const e = this.qsr > 0 ? Math.min(this.hsr, this.qsr) : this.hsr;
    this.gsr = Math.max(0, this.gsr - e);
    this.hsr = Math.max(0, this.hsr - e);
    this.qsr = Math.max(0, this.qsr - e);
    this.st("top", e);
    this.rollQuarter();
  }

  // ---- 2-minute-drill clock management (needed for play-by-play mode) ----
  private hurryUp(): boolean {
    return (
      (this.qtr === 2 || this.qtr === 4) &&
      this.hsr <= 130 &&
      this.score[this.pos as 0 | 1] - this.score[this.other() as 0 | 1] <= 8
    );
  }

  private endHalfFg(): boolean {
    return (
      (this.qtr === 2 || this.qtr === 4) && this.hsr <= 6 && this.down <= 4 && this.yardline100 <= 40
    );
  }

  private spike(): void {
    this.logClockPlay("spike");
    this.st("spike");
    this.dPlays += 1;
    this.burn(1);
    this.clockStopped = true;
    this.down = Math.min(this.down + 1, 4);
  }

  private kickFg(result = "field_goal", endOfHalf = false): void {
    this.st("fg_att");
    const preDown = this.down;
    const preToGo = this.ydstogo;
    const preYl = this.yardline100;
    const preQtr = this.qtr;
    const preClock = this.clockText();
    this.snapClock = this.loggedClock(preClock);
    const ctx: Ctx = { kick_distance: this.yardline100 + 18, yardline_100: this.yardline100, ...ENV };
    const made = (predictProba("M20", ctx, this.offShift("M20")).MADE ?? 0.85) > this.rng.random();
    if (this.playTrace)
      this.playTrace.push({
        team: this.pos as 0 | 1,
        scoreBefore: [this.score[0], this.score[1]],
        quarter: preQtr,
        clock: preClock,
        down: preDown,
        ydstogo: preToGo,
        ballOn: Math.round(preYl),
        call: "field_goal",
        depth: "",
        gained: 0,
        outcome: made ? "made" : "missed",
        firstDown: false,
        touchdown: false,
        turnover: false,
        kicker: this.ratingsOn ? (this.off().kicker()?.name ?? undefined) : undefined,
        distance: Math.round(preYl + 18),
      });
    if (made) {
      this.st("fg_made");
      this.scorePts(3, undefined, "field_goal");
    }
    if (endOfHalf) {
      // whatever is left runs out on the kickoff and the return; nobody
      // snaps it again, but the two teams' possession still has to add up to
      // the sixty minutes the game lasted
      this.st("top", this.qsr);
      this.gsr = Math.max(0, this.gsr - this.qsr);
      this.hsr = 0;
      this.qsr = 0;
      this.finishDrive(made ? result : "missed_fg");
      if (this.qtr === 2 && this.gsr > 0) {
        this.qtr = 3;
        this.qsr = 900;
        this.hsr = 1800;
        this.toRemaining = [3, 3];
        this.kickoff(1 - this.receivedOpening, "field_goal");
      }
      return;
    }
    this.advanceClock("run_inbounds", 0, true);
    if (made) this.kickoff(this.other(), result);
    else this.turnover(0, this.yardline100, "missed_fg");
  }

  /**
   * True while a snap is being resolved. `advanceClock` spends the play's
   * clock *before* the play's result is applied to down, distance, spot and
   * possession, so a quarter that ended on that clock used to roll mid-play:
   * the half kickoff set the second half's possession and the rest of the play
   * then overwrote it with the old spot and down, or handed the ball back
   * (issue #53). Holding the roll until the play has resolved makes the half
   * kickoff the last word. Pre-snap runoffs (`burn`) are not held: the snap
   * that follows them has to be played from the kickoff.
   */
  private holdRoll = false;

  private play(): void {
    this.holdRoll = true;
    try {
      this.playSnap();
    } finally {
      this.holdRoll = false;
    }
    this.rollQuarter();
  }

  private playSnap(): void {
    this.st("plays");
    if (this.canKneelOut()) return this.kneelOut();
    if (this.endHalfFg()) {
      this.dPlays += 1;
      return this.kickFg("field_goal", true);
    }
    if (this.hurryUp() && !this.clockStopped) {
      if (this.toRemaining[this.pos as 0 | 1] > 0 && this.hsr <= 85 && (this.down === 1 || this.down === 4)) {
        this.toRemaining[this.pos as 0 | 1] -= 1;
        this.clockStopped = true;
      } else if (this.down <= 3 && this.hsr >= 4 && this.hsr <= 40) {
        return this.spike();
      }
    }
    this.dPlays += 1;
    if (this.down === 3) this.st("third_att");
    if (this.down === 4) return this.fourthDown();
    return this.scrimmage(false);
  }

  private fourthDown(): void {
    const plan = this.offPlan();
    const diff = this.score[this.pos as 0 | 1] - this.score[this.other() as 0 | 1];
    const fctx = { ydstogo: this.ydstogo, yardline100: this.yardline100, qtr: this.qtr, gsr: this.gsr, diff };
    // the fourth-down dials stay off in the last two minutes, and never talk a team into what no coach would do
    const planGo = plan && !this.finalTwoMinutes() ? fourthSane(fourthDelta(plan, this.yardline100, this.ydstogo), fctx) : 0;
    const m01Shift =
      this.staffOn || planGo !== 0
        ? { GO_FOR_IT: (this.staffOn ? hcGoForItDelta(this.offStaff().headCoach) : 0) + planGo }
        : undefined;
    let act = sampleClass("M01", this.ctx(), this.rng, m01Shift);
    // a plan's team never sends the kicker out beyond his range: it goes (if it has to score) or punts
    if (plan && act === "FIELD_GOAL" && this.yardline100 + 18 > FIELD_GOAL_LIMIT) {
      act = lateAndTrailing(fctx) && this.ydstogo <= 10 ? "GO_FOR_IT" : "PUNT";
    }
    // ... and never goes for it from where nobody would, whatever the dials do to the odds
    if (plan && act === "GO_FOR_IT" && !lateAndTrailing(fctx) && (this.ydstogo >= 15 || this.yardline100 >= 85)) {
      act = this.yardline100 + 18 <= FIELD_GOAL_LIMIT ? "FIELD_GOAL" : "PUNT";
    }
    this.audit?.push({
      kind: "fourth",
      team: this.pos as 0 | 1,
      act: act === "FIELD_GOAL" ? "FG" : act === "PUNT" ? "PUNT" : "GO",
      ydstogo: this.ydstogo,
      yardline100: this.yardline100,
      qtr: this.qtr,
      gsr: this.gsr,
      diff,
    });
    if (act === "FIELD_GOAL") return this.kickFg("field_goal");
    if (act === "PUNT") {
      this.st("punt");
      const preDown = this.down;
      const preToGo = this.ydstogo;
      const preYl = this.yardline100;
      const preQtr = this.qtr;
      const preClock = this.clockText();
      this.snapClock = this.loggedClock(preClock);
      const punter = this.ratingsOn ? this.off().punter() : undefined;
      const dist = samplePuntDistance(this.yardline100, this.rng) + (this.ratingsOn ? puntDistanceShift(punter) : 0) + this.wx.punt;
      const landing = this.yardline100 - dist;
      this.advanceClock("run_inbounds", 0, true);
      const kicker = this.ratingsOn ? (punter?.name ?? undefined) : undefined;
      const tracePunt = (outcome: string, newYl: number, returner?: string | undefined): void => {
        if (!this.playTrace) return;
        this.playTrace.push({
          team: this.pos as 0 | 1,
          scoreBefore: [this.score[0], this.score[1]],
          quarter: preQtr,
          clock: preClock,
          down: preDown,
          ydstogo: preToGo,
          ballOn: Math.round(preYl),
          call: "punt",
          depth: "",
          gained: Math.round(preYl - (100 - newYl)),
          outcome,
          firstDown: false,
          touchdown: false,
          turnover: false,
          kicker,
          returner,
          distance: Math.round(dist),
        });
      };
      if (landing <= 0) {
        this.st("touchback");
        tracePunt("touchback", 80.0);
        this.flipField(80.0); // receiving team, 1st-and-10 at its own 20
      } else {
        const punterShift = this.ratingsOn ? puntPlacementLogitShift(punter, this.yardline100) : undefined;
        const out = sampleClass("M21", { yardline_100: this.yardline100, ...ENV }, this.rng, punterShift);
        const rp = this.ratingsOn && !this.finalTwoMinutes() ? this.defPlan() : null;
        const re = rp && rp.returns !== 0 ? returnEffect(rp.returns, this.bestReturnerZ(this.other())) : null;
        let returned = out === "RETURNED";
        if (returned && re && re.fairCatch > 0 && this.rng.random() < re.fairCatch) {
          returned = false; // a fair catch: no return, and nothing to lose
          this.audit?.push({ kind: "fair_catch", qtr: this.qtr, gsr: this.gsr, diff: this.score[this.other() as 0 | 1] - this.score[this.pos as 0 | 1] });
        }
        if (returned && this.rng.random() < PUNT_RETURN_TD_RATE * (re?.tdMult ?? 1)) {
          const r = this.other();
          // the return carries the ball to the kicking team's own goal line —
          // i.e. distance 0 from the *receiving* team's target end zone.
          tracePunt("return_td", 0, this.pickReturner());
          this.scorePts(6, r, "punt_return_td");
          this.st("st_td", 1, r);
          this.st("pr_td", 1, r);
          if (this.rng.random() < XP_RATE) this.scorePts(1, r, "extra_point");
          // nflverse codes the punting team's drive as "Opp touchdown"
          this.kickoff(this.pos, "opp_touchdown");
          return;
        }
        const ret = returned
          ? this.ratingsOn
            ? Math.max(0, samplePuntReturn(this.rng) + puntReturnYardsShift(punter) + (re?.returnYards ?? 0))
            : samplePuntReturn(this.rng)
          : 0;
        // receiving team's yardline_100 = 100 − landing spot, then a return
        // advances them toward the punting team's goal (−ret).
        const newYl = 100 - landing - ret;
        // a punt brought back can be fumbled away: the punting team takes it where it fell
        const fumbled = returned && !!re && re.fumbleLost > 0 && this.rng.random() < re.fumbleLost;
        tracePunt(fumbled ? "fumbled" : returned ? "returned" : "downed", newYl, returned ? this.pickReturner() : undefined);
        if (fumbled) {
          const r = this.other();
          this.st("fumble", 1, r);
          this.st("fumble_lost", 1, r);
          this.st("turnover", 1, r);
          this.finishDrive("punt");
          this.yardline100 = clip(100 - newYl, 1, 99);
          this.down = 1;
          this.ydstogo = Math.min(10.0, this.yardline100);
          this.st("drives");
          this.rzFlag = false;
          this.startDrive();
          return;
        }
        this.flipField(newYl);
      }
      this.puntPenalty();
      return;
    }
    // GO_FOR_IT
    this.scrimmage(true);
  }

  private puntPenalty(): void {
    const p =
      (predictProba("M25b", this.penCtx("punt")).LIVEBALL_PEN ?? 0.084) * PENALTY_HAZARD_SCALE * this.penScale();
    if (this.rng.random() >= p) return;
    const b = samplePenaltyBucket("liveball", "punt", this.rng);
    const yd = Math.round(b.mean_yards / 5.0) * 5 || 10.0;
    const onOff = this.rng.random() < b.off_share;
    const team = onOff ? this.pos : this.other();
    this.st("penalty", 1, team);
    this.st("penalty_yards", yd, team);
    if (onOff) this.yardline100 = Math.min(this.yardline100 + yd, 99.0);
    else this.yardline100 = Math.max(this.yardline100 - yd, 1.0);
    this.ydstogo = Math.min(10.0, this.yardline100);
  }

  private flipField(newYl: number, result = "punt"): void {
    this.finishDrive(result);
    this.pos = this.other();
    this.yardline100 = clip(newYl, 1, 99);
    this.down = 1;
    this.ydstogo = Math.min(10.0, this.yardline100);
    this.st("drives");
    this.rzFlag = false;
    this.startDrive();
  }

  // ---- scrimmage play --------------------------------------
  private scrimmage(_goForIt: boolean): void {
    for (let i = 0; i < 2; i++) {
      if (!this.presnapPenalty()) break;
      this.dPlays += 1; // a dead-ball foul is its own nflverse no_play row
    }
    this.snaps += 1;
    this.restMask = this.ratingsOn ? this.rotation() : 0;
    const s0: [Stats, Stats] = [{ ...this.teams[0].s }, { ...this.teams[1].s }];
    const planPass = this.offPlan();
    const m02Shift = planPass && !this.finalTwoMinutes() && !isDefaultPlan(planPass) ? { DROPBACK: passLogit(planPass) } : undefined;
    const call = sampleClass("M02", this.ctx(0), this.rng, m02Shift);
    const sg = sampleClass("M03", { ...this.ctx(0), play_call: call }, this.rng) === "SHOTGUN" ? 1 : 0;

    let gained = 0.0;
    let turnover = false;
    let family = "designed_rush";
    let outcomeBucket = "run_inbounds";
    let yacAdded = 0;
    let playDepth = ""; // air-yard bucket, set on a THROW
    // pre-snap snapshot for the trace / injury context
    const preDown = this.down;
    const preToGo = this.ydstogo;
    const preYl = this.yardline100;
    const preQtr = this.qtr;
    const preClock = this.clockText();
    this.snapClock = this.loggedClock(preClock);

    if (call === "DROPBACK") {
      const term = sampleClass("M04", this.ctx(sg), this.rng, this.offShift("M04"));
      this.st("dropbacks");
      if (term === "SACK") {
        this.st("sack");
        gained = this.rng.choice(SACK_YARDS, SACK_YARDS_P);
        family = "sack";
        outcomeBucket = "sack";
      } else if (term === "SCRAMBLE") {
        this.st("scramble");
        const cat = sampleClass("M11", this.ctx(sg), this.rng);
        const bucket = `${this.down}|${this.yardline100 <= 20 ? "rz" : this.yardline100 <= 60 ? "mid" : "own"}`;
        gained = sampleExactYards("m11", cat, bucket, this.rng);
        if (this.ratingsOn) gained += this.qbRunShift(this.offLineup()).scrambleYards;
        family = "scramble";
        outcomeBucket = "scramble";
      } else {
        // THROW
        this.st("pass_att");
        let depth = sampleClass("M05", this.ctx(sg), this.rng);
        let ay = sampleAirYards(depth, this.down, this.yardline100, this.rng);
        ay = Math.trunc(Math.min(ay, this.yardline100 + 3));
        depth = ay < 0 ? "BEHIND_LOS" : ay <= 9 ? "SHORT" : ay <= 19 ? "INTERMEDIATE" : "DEEP";
        playDepth = depth;
        const ploc = this.rng.choice(PASS_LOC, PASS_LOC_P);
        const qbHit = this.rng.random() < (QB_HIT_BY_DEPTH[depth] ?? QB_HIT_RATE) ? 1 : 0;
        // pressure, for the box score: a hit on the quarterback (a sack is
        // counted on its own). Counting only; it decides nothing.
        if (qbHit) this.st("qb_hit");
        // How open the target was, in yards: a modelled figure, not a simulated
        // one (the engine has no separation to measure). Deeper throws get more
        // of it, and it moves with the receivers' route running and hands
        // against the coverage, the same families that decide the catch. Never
        // read by the game; it exists so the receiving corps and the secondary
        // have a number to be compared on.
        if (this.ratingsOn) {
          const o = this.offLineup();
          const d = this.defLineup(this.down >= 3 && this.ydstogo >= 6);
          const fit = completionLogitShift([o.WR1, o.WR2, o.WR3, o.TE1], [d.CB1, d.CB2, d.S1, d.S2], null);
          const SEP_BY_DEPTH: Record<string, number> = { BEHIND_LOS: 2.6, SHORT: 2.6, INTERMEDIATE: 3.1, DEEP: 3.6 };
          this.st("sep_sum", Math.max(0.6, Math.min(6, (SEP_BY_DEPTH[depth] ?? 3) + 3.5 * fit)));
          this.st("sep_n");
        }
        const base = this.offShift("M09") ?? {};
        const m09Shift: Shift = {
          ...base,
          COMPLETE: (base.COMPLETE ?? 0) + (M09_COMPLETE_CALIB[depth] ?? 0) + (this.wx.complete[depth] ?? 0),
        };
        const res = sampleClass(
          "M09",
          { ...this.ctx(sg), air_yards: ay, depth_category: depth, pass_location: ploc, qb_hit: qbHit },
          this.rng,
          m09Shift,
        );
        this.st("air_yards", ay);
        if (res === "INTERCEPTION") {
          this.st("int_thrown");
          this.st("turnover");
          this.tracePlay({
            call: "pass",
            depth,
            gained: 0,
            outcome: "interception",
            down: preDown,
            ydstogo: preToGo,
            ballOn: preYl,
            quarter: preQtr,
            clock: preClock,
            firstDown: false,
            touchdown: false,
            turnover: true,
          });
          this.rollInjury("pass", depth, 0, "interception", preQtr, preClock);
          if (this.rng.random() < PICK_SIX_RATE) {
            this.advanceClock("pass_incomplete");
            const d = this.other();
            this.scorePts(6, d, "interception_return_td");
            this.st("def_td", 1, d);
            if (this.rng.random() < XP_RATE) this.scorePts(1, d, "extra_point");
            this.kickoff(this.pos, "opp_touchdown");
            return;
          }
          this.turnover(
            this.rng.normal(6, 8),
            clip(this.yardline100 - ay, 1, 99),
            "interception",
          );
          this.advanceClock("pass_incomplete");
          return;
        }
        if (res === "OTHER_INCOMPLETE") {
          outcomeBucket = "pass_incomplete";
          gained = 0.0;
        } else {
          this.st("completion");
          const catchYl = this.yardline100 - ay;
          let yac: number;
          if (this.yardline100 <= 20 && catchYl > 0 && catchYl <= 25) {
            // M10 regresses goal-line YAC toward the league mean and misses the
            // reach/dive; use the catch-position PMF.
            yac = sampleRzYac(catchYl, this.rng) + this.yacYdMod();
          } else {
            const yacCat = sampleClass(
              "M10",
              { ...this.ctx(sg), air_yards: ay, depth_category: depth, pass_location: ploc },
              this.rng,
            );
            const yacBucket = `${depth}|${this.yardline100 <= 15 ? "rz" : "field"}`;
            yac = sampleExactYards("m10", yacCat, yacBucket, this.rng) + this.yacYdMod();
          }
          yac = Math.max(yac, -4.0);
          yacAdded = Math.max(yac, 0);
          this.st("yac", yacAdded);
          gained = ay + yac + this.qbArmYards();
          family = "reception";
          outcomeBucket =
            this.rng.random() < 0.18 ? "pass_complete_oob" : "pass_complete_inbounds";
          if (gained >= 20) this.st("explosive_pass");
        }
      }
    } else {
      // DESIGNED_RUN
      this.st("rush_att");
      const loc = sampleClass("M13", this.ctx(sg), this.rng);
      const cat = sampleClass("M14", { ...this.ctx(sg), run_location: loc }, this.rng);
      const fp = this.yardline100 <= 10 ? "gl" : this.yardline100 <= 50 ? "opp" : "own";
      const sd = this.ydstogo <= 2 ? "short" : "norm";
      gained = sampleExactYards("m14", cat, `${loc}|${fp}|${sd}`, this.rng) + this.rushYdMod();
      // a designed quarterback run, when the plan calls them: his legs, not the back's
      const keeper = this.ratingsOn ? this.qbRunShift(this.offLineup()) : null;
      if (keeper && keeper.keeperShare > 0 && this.rng.random() < keeper.keeperShare) {
        gained += keeper.keeperYards;
        this.st("qb_keeper");
      }
      // the long-run tail: a run that gets to the second level goes further
      // (the run game's calibration as a flat shift added yards to every
      // carry alike, and left the engine short on 15-yard runs)
      if (this.ratingsOn && gained > 4) gained += this.calib.rushTail * (gained - 4);
      gained = Math.max(gained, -12.0);
      this.st("rush_yards", gained);
      outcomeBucket = this.rng.random() < 0.1 ? "run_oob" : "run_inbounds";
      if (gained >= 15) this.st("explosive_rush");
    }

    // fumble check (post-yardage)
    if (
      !turnover &&
      (family === "designed_rush" ||
        family === "scramble" ||
        family === "reception" ||
        family === "sack")
    ) {
      const fumQbHit = family === "sack" ? 1 : 0;
      const pf =
        (predictProba("M15", {
          yards_gained: gained,
          qb_hit: fumQbHit,
          yardline_100: this.yardline100,
          down: this.down,
          event_family: family,
        }).FUMBLE ?? 0.011) * this.wx.fumble;
      if (this.rng.random() < pf) {
        this.st("fumble");
        if (this.rng.random() < FUMBLE_LOST_RATE) {
          this.st("fumble_lost");
          this.st("turnover");
          turnover = true;
          {
            const fc: PlayRec["call"] =
              outcomeBucket === "sack" ? "sack" : call === "DROPBACK" ? "pass" : "run";
            this.tracePlay({
              call: fc,
              depth: playDepth,
              gained,
              outcome: "fumble",
              down: preDown,
              ydstogo: preToGo,
              ballOn: preYl,
              quarter: preQtr,
              clock: preClock,
              firstDown: false,
              touchdown: false,
              turnover: true,
            });
            this.rollInjury(fc, playDepth, gained, "fumble", preQtr, preClock);
          }
          this.advanceClock(outcomeBucket, 0, true);
          if (this.rng.random() < SCOOP_SIX_RATE) {
            const d = this.other();
            this.scorePts(6, d, "fumble_return_td");
            this.st("def_td", 1, d);
            if (this.rng.random() < XP_RATE) this.scorePts(1, d, "extra_point");
            this.kickoff(this.pos, "opp_touchdown");
            return;
          }
          this.turnover(0, clip(this.yardline100 - gained, 1, 99), "fumble");
          return;
        }
      }
    }

    if (call === "DROPBACK" && family === "reception") this.st("pass_yards", gained);
    void yacAdded;

    // §4: live-ball fouls fire after the physical outcome
    if (!turnover) {
      const pfam = call === "DROPBACK" ? "dropback" : "designed_run";
      const pp =
        (predictProba("M25b", this.penCtx(pfam)).LIVEBALL_PEN ?? 0.049) * PENALTY_HAZARD_SCALE * this.penScale();
      if (this.rng.random() < pp && this.liveballPenalty(pfam, gained, s0)) return;
    }

    // resolve state
    const newYl = this.yardline100 - gained;
    const isTd = newYl <= 0;
    const isSafety = newYl >= 100;
    const gainedFirst = this.ydstogo - gained <= 0 && !isTd && !isSafety;
    const failed4th = this.down === 4 && !gainedFirst && !isTd && !isSafety;

    const playCall: PlayRec["call"] =
      outcomeBucket === "sack" ? "sack" : family === "scramble" ? "scramble" : call === "DROPBACK" ? "pass" : "run";
    const playOutcome =
      outcomeBucket === "sack"
        ? "sack"
        : family === "scramble"
          ? "scramble"
          : family === "reception"
            ? "complete"
            : call === "DROPBACK"
              ? "incomplete"
              : "run";
    this.tracePlay({
      call: playCall,
      depth: playDepth,
      gained,
      outcome: playOutcome,
      down: preDown,
      ydstogo: preToGo,
      ballOn: preYl,
      quarter: preQtr,
      clock: preClock,
      firstDown: gainedFirst,
      touchdown: isTd,
      turnover: false,
    });
    this.rollInjury(playCall, playDepth, gained, playOutcome, preQtr, preClock);

    // A touchdown or safety on the last snap of the half: roll the quarter
    // only after the points are booked. Rolling it inside the clock kicked
    // off the second half first — possession passed to the receiving team,
    // and the touchdown was then credited to whoever had the ball: the
    // defense, about half the time.
    this.advanceClock(outcomeBucket, 0, isTd || isSafety || failed4th, isTd || isSafety);

    this.yardline100 = newYl;
    if (newYl > 0 && newYl < 50.0) this.dCross = true;
    const prePlayYl = newYl + gained;
    const reachedRz = (prePlayYl > 0 && prePlayYl <= 20) || (!isTd && newYl > 0 && newYl <= 20);
    if (!this.rzFlag && reachedRz) {
      this.rzFlag = true;
      this.st("rz_trip");
    }
    if (isTd) {
      if (this.rzFlag) this.st("rz_td");
      this.st("first_down");
      if (this.down === 3) this.st("third_conv");
      this.touchdown();
      this.rollQuarter();
      return;
    }
    if (isSafety) {
      this.scorePts(2, this.other(), "safety");
      this.st("safety", 1, this.other());
      this.freeKick();
      this.rollQuarter();
      return;
    }
    // running-clock state for the NEXT snap: stopped on an incompletion or if
    // the ball-carrier went out of bounds, running otherwise.
    this.clockStopped =
      outcomeBucket === "pass_incomplete" ||
      outcomeBucket === "run_oob" ||
      outcomeBucket === "pass_complete_oob";
    this.ydstogo -= gained;
    if (this.ydstogo <= 0) {
      this.st("first_down");
      if (this.down === 3) this.st("third_conv");
      if (this.down === 4) this.st("fourth_conv");
      this.newSeries(true);
    } else if (this.down === 4) {
      this.st("fourth_att");
      this.turnover(0, this.yardline100);
    } else {
      this.down += 1;
    }
  }

  private freeKick(result = "safety"): void {
    this.finishDrive(result);
    this.pos = this.other();
    this.yardline100 = 60.0;
    this.down = 1;
    this.ydstogo = 10.0;
    this.st("drives");
    this.rzFlag = false;
    this.startDrive();
  }

  /**
   * NFL overtime, as the league plays it now: a ten-minute period (fifteen in
   * the playoffs), both teams guaranteed a possession, then sudden death. A
   * regular-season game still tied when the period ends is a tie; a playoff
   * game plays further periods until somebody wins.
   *
   * The legacy rule — each side one attempt, then stop — left one to six
   * ties a season (the NFL averages well under one) and made every playoff
   * caller break ties by fiat.
   */
  private nflOvertime(): void {
    const period = this.mustDecide ? 900 : 600;
    const first = 0 as 0 | 1; // home takes the ball; the coin toss is not worth an RNG draw
    const second = 1 as 0 | 1;
    const startPossession = (t: 0 | 1): void => {
      this.pos = t;
      this.yardline100 = 75.0;
      this.down = 1;
      this.ydstogo = 10.0;
      this.startDrive();
    };
    let guard = 0;
    for (let periods = 0; periods < (this.mustDecide ? 6 : 1); periods++) {
      this.gsr = period;
      this.otPeriod = periods + 1;
      this.eventLog?.push({
        type: "overtime_start",
        period: periods + 1,
        beforePlayIndex: this.playTrace!.length,
        seconds: period,
      });
      if (periods === 0) {
        // each side is guaranteed one possession: play the first until the
        // ball changes hands, then the second's
        startPossession(first);
        while (this.pos === first && this.gsr > 0 && guard++ < 200) this.play();
        if (this.pos !== second && this.gsr > 0) startPossession(second);
        while (this.pos === second && this.gsr > 0 && guard++ < 400) this.play();
      } else {
        startPossession(periods % 2 === 1 ? second : first);
      }
      // sudden death from here
      while (this.score[0] === this.score[1] && this.gsr > 0 && guard++ < 600) this.play();
      this.finishDrive("end_of_half");
      if (this.score[0] !== this.score[1]) return;
    }
  }

  // ---- run a full game --------------------------------------
  run(): this {
    this.receivedOpening = this.rng.random() < 0.5 ? 1 : 0;
    this.kickoff(this.receivedOpening);
    let guard = 0;
    while (this.gsr > 0 && guard < 400) {
      guard += 1;
      this.play();
    }
    this.finishDrive("end_of_half"); // clock expired mid-drive (regulation)
    if (this.overtime !== "legacy") {
      if (this.score[0] === this.score[1]) this.nflOvertime();
      return this;
    }
    // simple OT: one possession each if tied
    if (this.score[0] === this.score[1]) {
      for (const t of [0, 1] as const) {
        this.pos = t;
        this.yardline100 = 75.0;
        this.down = 1;
        this.ydstogo = 10.0;
        this.gsr = 600;
        this.startDrive();
        let g2 = 0;
        const start: [number, number] = [this.score[0], this.score[1]];
        while (
          this.score[0] === start[0] &&
          this.score[1] === start[1] &&
          g2 < 30 &&
          this.gsr > 0
        ) {
          g2 += 1;
          this.play();
        }
        this.finishDrive("end_of_half");
      }
    }
    return this;
  }
}

/**
 * How much of the third-down completion nudge a fourth-down snap keeps.
 *
 * `thirdDown` was fitted to third downs overall and rides every snap from the
 * third down on. On fourth and 6+ it left the engine converting 43% (6-9) and
 * 29% (10+) of its tries against the NFL's 31% and 23% (2023-25,
 * `analysis/48_fourth_down_audit.ts`); fourth and 1-5 were within noise. Full
 * strength through three yards, tapering to a fifth of it by eight. Third
 * downs are untouched, so their calibration stands.
 */
export function fourthLongTaper(ydstogo: number): number {
  return ydstogo <= 3 ? 1 : Math.max(0.2, 1 - 0.16 * (ydstogo - 3));
}

/**
 * League-average offense, restored.
 *
 * The rating, team-strength and synergy layers are each centered on the real
 * rosters, but they act through logistic and saturating curves, and spreading
 * teams apart that way costs offense on average: real rosters scored ~19
 * points a team-game with the layers on against the engine's 21.6 without
 * them and the NFL's 22.6. This constant nudge (completion log-odds, yards a
 * carry) applies only when the rating layer is on — the validated rating-free
 * engine is untouched — and was fitted by `analysis/37_scoring_calibration.ts`
 * so real rosters score like the league does. Like home field, it moves the
 * level, not who wins.
 */
export interface OffenseCalibration {
  /** completion log-odds */
  complete: number;
  /** yards a carry */
  rushYards: number;
  /** sack log-odds */
  sack: number;
  /** interception log-odds */
  interception: number;
  /** completion log-odds inside the opponent's 20 */
  rzComplete: number;
  /** yards a carry inside the opponent's 20 */
  rzRush: number;
  /** extra yards per yard a run makes past the fourth */
  rushTail: number;
  /** completion log-odds on third and fourth down */
  thirdDown: number;
  /** field-goal log-odds */
  fg: number;
}

/**
 * Per channel, per talent setting.
 *
 * The first version nudged only completions and the run game, and fitted them
 * to points. But spreading teams apart moves *every* rate channel, so the
 * sack rate drifted 14% high, and points were bought back with completions
 * and yards a carry that ran 7% and 9% high. The scoring gap had specific
 * causes, and each now has its own term, fitted to its own NFL number
 * (`analysis/40_channel_calibration.ts --fit full`, weather on): the red
 * zone converted short (`rzComplete` / `rzRush`), the run game had no long
 * tail (`rushTail`), third downs converted 35% against 39% (`thirdDown`),
 * and kickers missed (`fg`). With every one of them exact a game still
 * scored ~21.3 of the NFL's 22.6 (more drives, each a little less
 * productive), so a last shared nudge on completions and the run game
 * (`--fit points`) takes it the rest of the way: completion runs ~3% high
 * and yards a carry ~5%, where they ran 7% and 9%. Linear between the
 * fitted settings; the spread is larger at higher talent, which is why the
 * offsets depend on it.
 */
const CALIB_BY_TALENT: [number, OffenseCalibration][] = [
  [1, { complete: -0.132, rushYards: -0.188, sack: -0.152, interception: -0.209, rzComplete: 0.245, rzRush: 0.367, rushTail: 0.065, thirdDown: 0.695, fg: 0.162 }],
  [1.5, { complete: -0.063, rushYards: -0.126, sack: -0.21, interception: -0.369, rzComplete: 0.206, rzRush: 0.31, rushTail: 0.066, thirdDown: 0.672, fg: 0.216 }],
  [2, { complete: -0.088, rushYards: -0.174, sack: -0.302, interception: -0.543, rzComplete: 0.171, rzRush: 0.256, rushTail: 0.069, thirdDown: 0.699, fg: 0.144 }],
];
let calibOverride: OffenseCalibration | null = null;

/** The league offsets for a talent setting. */
export function offenseCalibrationFor(talent: number): OffenseCalibration {
  if (calibOverride) return calibOverride;
  const t = CALIB_BY_TALENT;
  if (talent <= t[0]![0]) return t[0]![1];
  for (let i = 1; i < t.length; i++) {
    const [t1, c1] = t[i]!;
    const [t0, c0] = t[i - 1]!;
    if (talent <= t1) {
      const f = (talent - t0) / (t1 - t0);
      const mix = (k: keyof OffenseCalibration) => c0[k] + f * (c1[k] - c0[k]);
      return Object.fromEntries(Object.keys(c0).map((k) => [k, mix(k as keyof OffenseCalibration)])) as unknown as OffenseCalibration;
    }
  }
  return t[t.length - 1]![1];
}

/**
 * League offsets that put the passing means back where they were when the quarterback effect is scaled (`setQbEffect`).
 *
 * Shrinking the quarterback's weight is not symmetric around the league: the weak-quarterback side of a channel was
 * lifting the league's interception rate, and the strong side was capped, so the means move (completion up, interception
 * down) even though no average quarterback changed. These are added to `complete` and `interception` only while
 * `qbEffectActive()`, per talent, and are zero otherwise. Fitted for the proposed setting (complete 0.5, interception
 * 0.45, arm 0.25) by `analysis/44_qb_refit.ts` against the same games with the effect off.
 */
export const QB_REFIT: [number, { complete: number; interception: number }][] = [
  [1, { complete: -0.051, interception: 0.128 }],
  [1.5, { complete: -0.069, interception: 0.224 }],
  [2, { complete: -0.092, interception: 0.368 }],
];
function withQbRefit(c: OffenseCalibration, talent: number): OffenseCalibration {
  if (calibOverride || !qbEffectActive()) return c;
  const t = QB_REFIT;
  let add = t[t.length - 1]![1];
  if (talent <= t[0]![0]) add = t[0]![1];
  else
    for (let i = 1; i < t.length; i++) {
      const [t1, a1] = t[i]!;
      const [t0, a0] = t[i - 1]!;
      if (talent <= t1) {
        const f = (talent - t0) / (t1 - t0);
        add = { complete: a0.complete + f * (a1.complete - a0.complete), interception: a0.interception + f * (a1.interception - a0.interception) };
        break;
      }
    }
  return { ...c, complete: c.complete + add.complete, interception: c.interception + add.interception };
}

/** Override the calibration — for the fitting scripts only. `null` restores the table. */
export function setOffenseCalibration(c: Partial<OffenseCalibration> | null): void {
  calibOverride = c === null ? null : { ...offenseCalibrationFor(1), ...(calibOverride ?? {}), ...c };
}

export interface GameStaff {
  homeStaff?: Staff | undefined;
  awayStaff?: Staff | undefined;
  /** collect the opt-in per-play trace (`Game.playTrace`). */
  trace?: boolean;
  /** roll in-game injuries (`Game.injuryLog`; pulls hurt starters for the game). */
  injuries?: boolean;
  /**
   * Override the file-backed `roster(home)`/`roster(away)` lookup with a
   * specific roster pair — e.g. a franchise's own current (post-trade/draft/
   * re-signing) players, built via `new Roster(team, players)`. Both must be
   * supplied together; omitting them falls back to the default pool exactly
   * as before.
   */
  homeRoster?: Roster | undefined;
  awayRoster?: Roster | undefined;
  /**
   * No home team. The Super Bowl is the case that exists: both sides travel,
   * so neither gets the crowd. Leaves every home-field shift at exactly zero
   * (`home-field.ts`).
   */
  neutralSite?: boolean | undefined;
  /**
   * How hard the players' ratings swing the game (`Game.talent`). Omitted or
   * 1 is the validated engine, byte-identical; the franchise game's "talent
   * impact" setting passes more.
   */
  talentScale?: number | undefined;
  /**
   * Overtime rule for a game tied after regulation. Omitted is the validated
   * engine's legacy rule (one attempt each), byte-identical; the franchise
   * game passes "nfl" — both teams possess, then sudden death.
   */
  overtime?: "legacy" | "nfl" | undefined;
  /** A playoff game: with the NFL rule, overtime continues until decided. */
  mustDecide?: boolean | undefined;
  /**
   * A franchise league's scoring correction, in completion log-odds (and
   * half again in yards a carry), on top of the league-average calibration.
   * Set each offseason from the league's own scoring (`scoringCommittee`);
   * applies only with the rating layer on.
   */
  offenseAdjust?: number | undefined;
  /**
   * Game-day conditions (`gameWeather` in `weather.ts`). Omitted plays in
   * neutral air, byte-identical; the franchise game passes the venue's.
   */
  weather?: Weather | undefined;
  /** the two teams' game plans (`gameplan.ts`); omitted is the default plan, byte-identical */
  homePlan?: GamePlan | undefined;
  awayPlan?: GamePlan | undefined;
  /** collect every plan-influenced decision here (tests); no effect on the game */
  audit?: DecisionRecord[] | undefined;
}

/**
 * `home`/`away` team codes enable the rating layer. Team index 0 is `home`.
 * Pass `staff` (both sides) to enable the coaching layer on top; omitting it
 * leaves every coaching shift at exactly zero. `trace` / `injuries` turn on the
 * opt-in flavour outputs — both are inert (zero RNG draws) when off, so the
 * validation / parity paths are unchanged. Pass `homeRoster`/`awayRoster` to
 * sim a specific roster pair instead of the file-backed pool.
 *
 * `home` gets the home-field advantage (`home-field.ts`) whenever the rating
 * layer is on; pass `neutralSite` to withhold it, which the Super Bowl does.
 */
export function simulateGame(
  seed: number,
  home?: string,
  away?: string,
  opts?: GameStaff,
): Game {
  const hp = cleanPlan(opts?.homePlan);
  const ap = cleanPlan(opts?.awayPlan);
  const picked: [Roster, Roster] | null =
    opts?.homeRoster && opts?.awayRoster
      ? [opts.homeRoster, opts.awayRoster]
      : home && away
        ? [roster(home), roster(away)]
        : null;
  // the rookie policy sets who starts: a copy of the roster, never the shared one
  const rosters: [Roster, Roster] | null =
    picked && (hp.rookies !== 0 || ap.rookies !== 0)
      ? [withRookiePlaytime(picked[0], hp.rookies), withRookiePlaytime(picked[1], ap.rookies)]
      : picked;
  // the coaching layer rides on top of the rating layer — no rosters, no staff
  const staffPair: [Staff, Staff] | null =
    rosters && opts?.homeStaff && opts?.awayStaff
      ? [opts.homeStaff, opts.awayStaff]
      : null;
  const g = new Game(new Rng(seed), rosters, staffPair, opts?.neutralSite ?? false, opts?.talentScale ?? 1);
  if (opts?.overtime) g.overtime = opts.overtime;
  if (opts?.mustDecide) g.mustDecide = true;
  if (opts?.offenseAdjust) g.offenseAdjust = opts.offenseAdjust;
  if (opts?.homePlan || opts?.awayPlan) {
    if (!isDefaultPlan(hp) || !isDefaultPlan(ap)) g.plans = [hp, ap];
  }
  if (opts?.audit) g.audit = opts.audit;
  if (opts?.weather) {
    g.weather = opts.weather;
    g.wx = weatherEffect(opts.weather);
  }
  if (opts?.trace) {
    g.playTrace = [];
    g.eventLog = [];
  }
  if (opts?.injuries && rosters) g.injuryLog = [];
  return g.run();
}
