import type { Position } from "./player.ts";
import type { GameBroadcast, InjuryEvent } from "./broadcast.ts";

export interface PlayerGameLine {
  playerId: string;
  name: string;
  position: Position;
  passCmp?: number;
  passAtt?: number;
  passYds?: number;
  passTd?: number;
  passInt?: number;
  rushAtt?: number;
  rushYds?: number;
  rushTd?: number;
  rec?: number;
  recYds?: number;
  recTd?: number;
  tackles?: number;
  sacks?: number;
  defInt?: number;
  passDef?: number;
  /** fumbles this defender forced. */
  ffum?: number;
  fgm?: number;
  fga?: number;
  xpm?: number;
  xpa?: number;
}

export interface TeamGameTotals {
  points: number;
  totalYards: number;
  passYards: number;
  rushYards: number;
  plays: number;
  thirdDownMade: number;
  thirdDownAtt: number;
  topSeconds: number;
  penalties: number;
  penaltyYards: number;
  turnovers: number;
  /** points per quarter, index 0 = Q1; extra entries = OT. */
  byQuarter: number[];
  // The rest arrived with the matchup comparison; games from older saves
  // don't have them, and the comparison treats a missing figure as no data.
  passAtt?: number;
  passComp?: number;
  sacksAllowed?: number;
  /** hits on the quarterback, not counting sacks */
  qbHits?: number;
  intThrown?: number;
  fumblesLost?: number;
  krTd?: number;
  prTd?: number;
  /** points from field goals and extra points */
  kickPoints?: number;
  /** sum and count of the yards-from-own-goal each of this team's drives began at */
  startSum?: number;
  startN?: number;
  /** a modelled estimate of receiver separation (see the engine's `sep_sum`) */
  sepSum?: number;
  sepN?: number;
}

export interface ScoringPlay {
  quarter: number;
  team: string;
  description: string;
  /** running score "home-away" after the play, from the home team's view. */
  homeScore: number;
  awayScore: number;
}

export interface GameResult {
  id: string;
  /** the game plans it was played with, kept so a replay is the same game (`online/src/staffs.ts`) */
  plans?: { home: import("../../../src/engine/gameplan.js").GamePlan; away: import("../../../src/engine/gameplan.js").GamePlan };
  /** the HC/OC/DC it was played with, kept for the same reason (`online/src/staffs.ts`); absent on an older result */
  staffs?: { home: import("@/state/coachScale").EngineStaff; away: import("@/state/coachScale").EngineStaff };
  /** game-day conditions, e.g. "34°F, wind 18 mph, snow" or "Indoors" (`describeWeather`) */
  weather?: string;
  /**
   * The game's dice came off the league's secret (`online/src/hiddenDraws.ts`), not the public matchup hash, so a
   * replay must use it too. Absent on every game played before that: they replay from the public seed, as they always did.
   */
  seedKeyed?: true;
  week: number;
  /** "PRE" weeks 1-3, "REG" weeks 1-18, or a playoff round label. */
  phase: "PRE" | "REG" | "WC" | "DIV" | "CONF" | "SB";
  homeTeam: string;
  awayTeam: string;
  played: boolean;
  homeScore: number;
  awayScore: number;
  totals?: { home: TeamGameTotals; away: TeamGameTotals };
  scoringPlays?: ScoringPlay[];
  playerLines?: { home: PlayerGameLine[]; away: PlayerGameLine[] };
  /** full play-by-play + injuries, engine-backed — populated for the viewer's game only. */
  broadcast?: GameBroadcast;
  /** every injury the game produced, for every game in the slate. */
  injuries?: InjuryEvent[];
  /**
   * Who was unavailable when this game was simulated, by team.
   *
   * Play-by-play is not saved — it is re-derived from the game's seed when a
   * GM asks to watch it. Re-deriving only lands on the same game if the two
   * rosters are the same ones the block used, and the only thing that moves
   * between weeks of a block is who is hurt. So the exclusions are saved (a
   * handful of ids) and the rosters are not (a hundred each).
   */
  sidelined?: { home: string[]; away: string[] };
  /**
   * Random-event rating shifts the players had when this game was played, by player id.
   * A replay reads them from here, never from the events as they stand now.
   */
  eventRatings?: Record<string, number>;
  /**
   * Fingerprints of the replay inputs read from the league as it stands (dressed players and ratings, depth chart,
   * talent scale), per side, written when the game was played (`online/src/blocks.ts`). A replay that no longer
   * matches is refused rather than shown as a different game. Absent on older results.
   */
  replayCheck?: { home: string; away: string };
  /**
   * The immutable inputs this game was simulated from, so its replay stays the played game after rosters, depth
   * charts, staffs and settings change (`online/src/replayBook.ts`). The squads are references into
   * `LeagueState.replayBook`; both stay on the server (`privacyView.stripReplayInputs`). Absent on older results,
   * which fall back to `replayCheck`. `engine` is the stamp of the engine that played it (`online/src/engineStamp.ts`); an archived copy keeps the inputs for as long as it stays in the archive.
   */
  replayInputs?: { season: number; talentScale: number; offenseAdjust: number; home: string; away: string; engine?: string };
}

/** One player as a simulation reads him. */
export interface ReplayPlayer {
  id: string;
  name: string;
  position: string;
  age: number;
  years_pro: number;
  overall: number;
  attributes: Record<string, number>;
  scheme_tags: string[];
  potential?: number;
}

/**
 * Content-addressed store of the simulation inputs behind this season's games: every distinct player rating line and
 * every distinct (roster order, depth chart) once, however many games used it. Pruned to the games still held.
 */
export interface ReplayBook {
  players: Record<string, ReplayPlayer>;
  /** a team's roster as `Object.values(players)` gave it, plus its depth order */
  squads: Record<string, { p: string[]; d?: Record<string, string[]> }>;
}

export interface ScheduledGame {
  week: number;
  phase: "PRE" | "REG";
  homeTeam: string;
  awayTeam: string;
}

/** A finished season's game, kept in `LeagueState.gameArchive`. */
export type ArchivedGame = GameResult & {
  season: number;
  /**
   * Online only: the GMs who had revealed this game when it was archived. Absent
   * means everyone (a solo league has no one to hide a result from). A GM not
   * listed never receives the entry — see `visibleArchive`.
   */
  seenBy?: string[];
};
