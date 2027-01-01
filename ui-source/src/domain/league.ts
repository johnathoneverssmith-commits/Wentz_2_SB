import type { BracketState } from "./bracket.ts";
import type { Coach } from "./coach.ts";
import type { DraftProspect, DraftState, DraftPickAsset } from "./draft.ts";
import type { ArchivedGame, GameResult, ReplayBook, ScheduledGame } from "./game.ts";
import type { HoodedFigureLeagueState } from "./hoodedFigure.ts";
import type { EventFrequency, RandomEventsState } from "./randomEvents.ts";
import type { Player } from "./player.ts";
import type { PlayerStatLine, Position } from "./player.ts";
import type { TeamState } from "./team.ts";

/**
 * The annual-cycle stages. Every transition between stages is a readiness gate:
 * it fires when all human GMs are ready, or when the configured stage deadline
 * passes — except `endOfSeasonAnnounce`, which any GM clicks past on their own.
 *
 * Offseason order (per user revision): retirement → draft prep → draft → rookie
 * signings → free agency → depth chart → next preseason.
 */
export type Stage =
  | "setup"
  | "fantasyDraft"
  | "fantasyDraftSummary"
  | "coachingDraft"
  | "coachingDraftSummary"
  | "freeAgency"
  | "freeAgencySummary"
  | "trainingCamp"
  | "trainingCampResults"
  | "hoodedFigureEncounter" // per-GM: the catch-up mechanic offer, only shown to eligible losers
  | "coachingHiring" // 5-day coach free-agency period (0 coaches to start)
  | "preseason"
  | "leagueDevelopments" // league-wide post-preseason reveal of the season's hooded-figure consequences
  | "regularSeason"
  | "tradeDeadline" // three rounds of turns, between weeks 9 and 10
  | "tradeDeadlineSummary"
  | "midseasonFreeAgency" // Change 9: the same five-round market, at midseason
  | "midseasonFreeAgencySummary"
  | "midseasonDepthChart"
  | "playoffs"
  | "endOfSeasonAnnounce" // "END OF {year} SEASON" — click past, no gate
  | "endOfSeasonWin" // Super Bowl champion screen (tabs: this season / score tracker)
  | "endOfSeasonConsolation" // furthest-advanced screen (same tabs)
  | "offseasonHotSeat" // per-GM job security after the season; a fired GM picks a new team
  | "offseasonRetirement"
  | "offseasonDraftPrep"
  | "offseasonDraft"
  | "offseasonDraftSummary" // Change 13: how round one went, before signings
  | "offseasonSignings"
  | "offseasonContracts" // turn-based restructures, extensions and releases (`state/contractEvents.ts`)
  | "offseasonResign" // turn-based re-signing of expired players
  | "offseasonFreeAgency" // 5-day, starts on Day 1
  | "offseasonDepthChart"; // re-order depth chart, then next preseason

export type DeadlineChoice = 2 | 6 | 12 | 24 | 48;
/**
 * AI decision-quality level (07_AI_DIFFICULTY_SYSTEM_V1.md) — how competently
 * CPU GMs pursue their goals, never a rules/rating/cap change. See
 * `ui-source/src/state/aiDifficulty.ts` for the profile this drives.
 */
export type Difficulty = "casual" | "standard" | "competitive" | "expert" | "master";

export interface LeagueConfig {
  humanGmCount: number;
  fantasyDraft: boolean;
  draftOrder: "randomized" | "inOrder";
  draftType: "snake" | "linear";
  /**
   * How many picks each human GM makes by hand before the rest of the fantasy
   * draft completes itself, filling every roster to 53. `null` (only in a save
   * from before it was required) means the whole draft is manual.
   *
   * Chosen by the commissioner at league creation and locked once the draft
   * begins, because changing it mid-draft would change how many picks some
   * GMs had already been asked for.
   */
  draftSimulateAfterPicks: number | null;
  /** Rookie-draft scouting (`state/scouting.ts`): reports and a finite budget for every GM. Absent = off, today's draft exactly. */
  scouting?: boolean;
  /**
   * How many rounds of each year's rookie draft the human GMs pick by hand;
   * after them the staff picks for every team. `null` is every round. Absent
   * (a save from before it existed) is the first round only, as it was.
   * Changeable at the start of each offseason (`cleanConfigPatch`).
   */
  draftHumanRounds?: number | null;
  /**
   * The same for free agency's five rounds: the rounds a human GM takes their
   * own turn in, with their staff taking it afterwards. `null` (or absent) is
   * all of them.
   */
  faHumanRounds?: number | null;
  /** contract-window and re-signing rounds a GM takes by hand before their staff does; `null` or absent: all */
  contractHumanRounds?: number | null;
  resignHumanRounds?: number | null;
  gameDayDeadlineHours: DeadlineChoice;
  offseasonStageDeadlineHours: DeadlineChoice;
  /** how well the AI GMs optimise their roster / game decisions. */
  difficulty: Difficulty;
  /**
   * `nfl` (all 32 franchises) or `humansOnly` (just the GMs' teams, padded to
   * an even count of at least four, playing a round robin) — see
   * `state/leagueFormat.ts`. Optional so a save from before it existed reads
   * as `nfl`.
   */
  leagueFormat?: "nfl" | "humansOnly";
  /**
   * How hard players' ratings swing games — `state/talentImpact.ts`.
   * Optional so a save from before it existed plays as it always did
   * (`realistic`, the validated engine).
   */
  talentImpact?: "realistic" | "amplified" | "extreme";
  /**
   * How many random events teams get at each checkpoint
   * (`state/randomEvents.ts`). Absent plays as `off`.
   */
  eventFrequency?: EventFrequency;
  /**
   * Scheme fit (`state/schemeTags.ts`, engine `Staff.schemeFit`). Absent or
   * "legacy": a player with no `scheme_tags` counts as fitting nothing, so a
   * specialised coordinator is charged for it (the pre-fix behaviour, kept so
   * existing franchises play exactly as before). "derived": missing tags are
   * read off the player's attributes and an unreadable unit is neutral. New
   * leagues start on "derived".
   */
  schemeFit?: "legacy" | "derived";
  /**
   * Whether scheme fit counts: in the engine's games, in what CPU teams value and on screen. Absent or false: off (the
   * default); coaching itself is unaffected. When on, `schemeFit` above says how it is read.
   */
  useSchemeFit?: boolean;
  /**
   * Where the opening players come from. Absent or "legacy": the shipped real
   * NFL player pool (authored ratings, real teams) topped up with generated
   * depth where a real roster is short; "legacy" is the stored name for it.
   * "fictional": Seeded League DNA (`sim/leagueDna`), original players unique
   * to the league's seed. New leagues default to "legacy". Leagues saved
   * before the field was set have no value: read those through
   * `playerPoolOf` (`state/universe.ts`), which falls back to whether the
   * league carries a DNA record. A league's choice is fixed at creation;
   * loading a save never changes its players.
   */
  playerPool?: "fictional" | "legacy";
  /**
   * Fictional leagues only: lean the seeded League DNA toward one of the
   * documented eras in `sim/leagueDna/eras.ts` ("2011", ...). An emphasis
   * on position-group strength, not a reproduction of that season's players.
   * Absent: an unconditioned seeded league. Fixed at creation.
   */
  leagueEra?: string;
}

export interface Gm {
  id: string;
  name: string;
  isHuman: boolean;
  /** The one team this GM controls. Empty until picked in setup. */
  teamCode: string;
  /**
   * The first season this person played, when they took over a seat someone
   * else had held (a reopened one). The seat's earlier seasons were the last
   * GM's, and counted toward the newcomer in the score tracker.
   */
  joinedSeason?: number;
  /**
   * Stages this GM has chosen to sit out: their own turns in free agency, or
   * their own turns at the trade deadline, are passed for them. Only theirs —
   * everyone else plays on — and at the deadline offers made *to* them still
   * arrive and wait for an answer.
   */
  skips?: { freeAgency?: boolean; tradeDeadline?: boolean };
  /**
   * The GM's identity: what kind of roster they build (`state/aiStrategy.ts`).
   * A human picks it at team select, before the fantasy draft, and it steers
   * their auto-picks and their staff. It goes with the GM, not the team, and it
   * is not shown to anyone else.
   */
  strategy?: import("@/state/aiStrategy").AiSeasonStrategy;
}

/**
 * A CPU general manager: a person with a name, a philosophy and a skill, who
 * works for one team at a time or sits in the pool waiting for a job
 * (`state/aiGms.ts`). The league keeps more of them than it has CPU teams, so
 * a fired one is replaced by somebody who isn't already working.
 */
export interface AiGm {
  id: string;
  name: string;
  /** what they build, for as long as they are a GM: the reason rosters differ */
  strategy: import("@/state/aiStrategy").AiSeasonStrategy;
  /** how good they are among their difficulty's GMs, a z-score (best near +2, worst near -2) */
  skill: number;
  /** the team they run, or null while in the pool */
  teamCode: string | null;
  /** the first season with the current team */
  hiredSeason: number;
  /** the last season they held a job; null if never */
  lastEmployedSeason: number | null;
  /** one outcome per season with a team (like a human GM's history) */
  seasons: SeasonOutcome[];
}

/** A CPU GM moving: fired, or hired. Kept for the hot seat screen. */
export interface AiGmMove {
  season: number;
  kind: "fired" | "hired";
  gmId: string;
  name: string;
  teamCode: string;
  strategy: import("@/state/aiStrategy").AiSeasonStrategy;
  /** for a hire: who they replaced, and what that GM built */
  replaced?: { name: string; strategy: import("@/state/aiStrategy").AiSeasonStrategy };
}

/** A single negotiated contract offer (players and coaches share the shape). */
export interface ContractOffer {
  teamCode: string;
  /** $M per year. */
  baseSalary: number;
  /** $M, one-time. */
  signingBonus: number;
  years: number;
  /** $M of the total that is guaranteed. */
  guaranteed: number;
  /** How the money is spread over the years. Absent = the flat deal it has always been. */
  structure?: "even" | "backloaded" | "frontloaded";
}

/** What a free agent cares about, surfaced in the negotiation popup. */
export interface FreePriorities {
  /** ranked tags, most important first, e.g. ["salary", "winning", "starting"]. */
  ranked: string[];
  /** the player's opening expectation for a fair deal (the negotiation default). */
  expectation: { baseSalary: number; signingBonus: number; years: number; guaranteed: number };
}

/**
 * Bidding / negotiation state — used for the offseason player FA period AND the
 * initial coaching-hire period (`subject` says which).
 */
export interface FreeAgencyState {
  subject: "players" | "coaches";
  mode: "main" | "standing";
  /** main only: current in-game day, 1–5. */
  day: number;
  /** main only: seconds left on the 12:00 → 0:00 clock. */
  secondsRemaining: number;
  /** true while the "Day N" interstitial is blocking the board. */
  interstitialVisible: boolean;
  /** subject id (player id or coach id) → offers. */
  bids: Record<string, ContractOffer[]>;
  /** subject ids signed, in order. */
  signed: Array<{
    id: string;
    toTeam: string;
    baseSalary: number;
    signingBonus: number;
    years: number;
    guaranteed: number;
    at: number;
  }>;
}

export interface TradeAsset {
  kind: "player" | "pick";
  playerId?: string;
  pick?: DraftPickAsset;
}

export interface TradeProposal {
  id: string;
  fromTeam: string;
  toTeam: string;
  fromAssets: TradeAsset[];
  toAssets: TradeAsset[];
  aiValueDelta: number;
  aiAcceptLikelihood: number;
  vote?: {
    required: true;
    votes: Record<string, "for" | "against" | null>;
    outcome: "pending" | "passed" | "blocked";
  };
  /** `offered` is one the AI made *to* a human GM, waiting on their answer. */
  status: "draft" | "offered" | "pending" | "accepted" | "rejected" | "blocked" | "withdrawn";
  /** Why a trade was refused on cap or roster grounds, rather than on value. */
  blockedReason?: string;
}

export interface SeasonOutcome {
  season: number;
  gmId: string;
  teamCode: string;
  madePlayoffs: boolean;
  seed: number;
  furthestRound: "none" | "WC" | "DIV" | "CONF" | "SB";
  wonSuperBowl: boolean;
  regularSeasonRecord: { wins: number; losses: number; ties: number };
  eliminationMargin: number | null;
  pointDifferential: number;
  rivalsEliminated: string[];
  /**
   * Playoff games won, title included. Only a single bracket's season has it:
   * its rounds are fewer than the NFL's, so `furthestRound` alone would credit
   * a two-team final with three rounds nobody played.
   */
  playoffWins?: number;
}

/** A just-simulated week/round, held so the Game Day screen can show it. */
export interface PendingGameDay {
  phase: "PRE" | "REG" | "WC" | "DIV" | "CONF" | "SB";
  week: number;
  gameIds: string[];
  /** the viewer's game this slate, if any. */
  viewerGameId: string | null;
}

import type { CoachingDraftState } from "@/state/coachingDraft";
import type { FreeAgencyEventState } from "@/state/freeAgencyEvent";
import type { ContractEventState } from "@/state/contractEvents";
import type { TrainingCampState } from "@/state/trainingCamp";
import type { TradeDeadlineState } from "@/state/tradeDeadline";
import type { RevealState } from "@/state/reveal";

/** What a league remembers of its DNA: the version and seed that regenerate it, and the public scouting profile. */
export interface LeagueDnaRecord {
  version: number;
  dnaSeed: number;
  profile: LeagueProfile;
  /** The era this league's DNA was conditioned on at creation, if the GM chose one. */
  eraTarget?: string;
}

/** Broad tendency of a position group: never a number. */
export type TendencyBand = "exceptional" | "strong" | "average" | "limited" | "scarce";

/** The public scouting read on a league or a draft class. */
export interface LeagueProfile {
  /** era comparison id, or null for a fictional-era description */
  eraId: string | null;
  /** e.g. "2011-Era NFL" or a fictional label */
  title: string;
  blurb: string;
  tendencies: Record<string, TendencyBand>;
}

export interface LeagueState {
  schemaVersion: number;
  /**
   * Online only: the commissioner has paused the league. While set, the server refuses every request that
   * would move the league (decisions, check-ins, week sims, forced advances, the clock sweep) and the phase clock
   * is frozen; `remainingMs` is what was left on it, restored on resume. Absent = running; the server's league view sends `null` when running,
   * because clients merge a received league into their copy and a missing key would leave a stale pause behind.
   */
  /**
   * Online only: players a human GM released this season, by team. The staff's roster repair never signs one of these back
   * (`decideStaffFix`), so a release cannot be turned into a re-signing on the minimum.
   */
  recentReleases?: { season: number; byTeam: Record<string, string[]>; at?: Record<string, number> | undefined } | undefined;
  /** Which simulator this dynasty is played on, fixed when it is created; see `sim/engineMode.ts`. Absent on older saves (inferred). */
  simEngine?: "engine" | "mock" | undefined;
  /**
   * The browser engine's version this dynasty has been played on (the manifest's `engineVersion`). Recorded when a
   * dynasty is created on the browser engine, and replaced only when the player confirms an upgrade. Absent on a
   * Mock dynasty, on one built against the local adapter (which cannot name its engine), and on saves from before it
   * existed; the first move such an engine dynasty makes on the browser engine records it.
   */
  simEngineVersion?: string | undefined;
  pause?: { at: string; by: string; remainingMs: number | null } | null | undefined;
  /**
   * The seed the league was created with, kept so that what's generated
   * later (each year's draft class) is this league's own. Without it every
   * league drew the same prospects in the same year. Older saves have none
   * and keep the shared classes.
   */
  seed?: number;
  /**
   * How far the salary cap has risen since the league began (`state/capEconomy.ts`): the factor on what a contract
   * issued today costs. Absent in a league that has not grown, and in a save from before the cap did: 1.
   */
  capScale?: number | undefined;
  /** The season whose rollover last raised the cap, so a rollover run twice (a retried request) cannot raise it twice. */
  capGrowthSeason?: number | undefined;
  /** Each human GM's game plan, by team (`state/gamePlan.ts`); CPU teams derive theirs. */
  gamePlans?: Record<string, import("../../../src/engine/gameplan.js").GamePlan>;
  /** Drawn once per league for the fantasy draft's order (`rules.ts` `draftSalt`). */
  draftSalt?: number;
  /** Every CPU general manager, working or waiting (`state/aiGms.ts`). */
  aiGms?: AiGm[];
  /** This and recent offseasons' firings and hirings among them. */
  aiGmMoves?: AiGmMove[];
  season: number;
  stage: Stage;
  week: number;

  config: LeagueConfig;
  gms: Gm[];
  viewerGmId: string;

  teams: Record<string, TeamState>;
  players: Record<string, Player>;
  coaches: Record<string, Coach>;

  schedule: ScheduledGame[];
  games: GameResult[];
  /**
   * Finished seasons' games that a human GM's team played, kept so a past
   * game can still be opened after `games` is cleared at the rollover. Newest
   * last. Optional: older saves simply have none. See `state/gameHistory.ts`.
   */
  gameArchive?: ArchivedGame[] | undefined;

  draftClass: DraftProspect[];
  draft: DraftState | null;
  /** The twelve-round staff draft. Null until the coaching stage opens. */
  coachingDraft: CoachingDraftState | null;
  /** The five-round turn-based free-agency market. */
  freeAgencyEvent: FreeAgencyEventState | null;
  /** The off-season contract window or re-signing window; absent in older saves. */
  contractEvent?: ContractEventState | null;
  /** Per-team camp plans and their saved results. */
  trainingCamp: TrainingCampState | null;
  /** The three-round turn-based deadline. Null until the stage opens. */
  tradeDeadline: TradeDeadlineState | null;
  /**
   * Online only: the regular season played as several blocks (`state/seasonSegments.ts`). `ends` are each block's
   * last week; `index` is the block now being watched. Absent in single-player and in a league saved before it
   * existed, which keep the two blocks either side of the trade deadline. Set when the regular season opens,
   * cleared at the rollover.
   */
  seasonSegments?: { ends: number[]; index: number } | null;
  /** How far each GM has watched. Precomputed blocks are revealed, not played. */
  reveal: RevealState | null;
  /** rookie prospect id → whether the viewer's team signed or released them. */
  rookieOutcomes: Record<string, "signed" | "released">;
  /** offseason player FA period. */
  freeAgency: FreeAgencyState | null;
  /** persistent in-season FA market (open from the hub). */
  standingFreeAgents: string[];
  /**
   * Per-team depth chart: position -> player ids, best first. Only positions
   * the GM has actually reordered appear; everything else falls back to
   * overall. This is the one place a GM's lineup preference is recorded, so
   * it has to outlive the screen that sets it.
   */
  depthChart: Record<string, Partial<Record<Position, string[]>>>;
  /**
   * Every tradeable draft pick, keyed `year-round-originalTeam`. Covers this
   * draft and the next two, the same horizon the real rule allows.
   */
  draftPicks: Record<string, DraftPickAsset>;
  /** initial coaching-hire period. */
  coachingHire: FreeAgencyState | null;
  bracket: BracketState | null;
  trades: TradeProposal[];

  readiness: Record<string, boolean>;
  stageDeadlineAt: null | number;

  /** set after a week/round sims; the Game Day screen consumes it. */
  pendingGameDay: PendingGameDay | null;
  /** where a "return to …" link should go (e.g. "/retirement"); null = team hub. */
  returnTo: string | null;

  history: SeasonOutcome[];
  /** Each position's starter quality when the league began (`draftSupply.ts`). */
  positionBaseline?: Partial<Record<Position, number>>;
  /**
   * Seeded League DNA (`sim/leagueDna`). Present only on leagues created with
   * the fictional generator; its absence means a legacy league, which keeps
   * the real-player pool, the old rookie classes and the old position
   * balancing exactly as they were.
   */
  dna?: LeagueDnaRecord;
  /** The public scouting read on the current draft class (DNA leagues): bands only, computed where the true ratings are visible. */
  draftClassProfile?: LeagueProfile;
  /**
   * Online only, never sent to a client: each week of the current block's
   * stat lines, so a GM is shown the season as of the week they've watched
   * (`rewindSeasonStats`).
   */
  statLedger?: Record<number, Record<string, PlayerStatLine>>;
  /** Server-only: the inputs this season's games were simulated from, for exact replay (`online/src/replayBook.ts`). Never sent to a client. */
  replayBook?: ReplayBook | undefined;
  /** Server-only: the injury report at the start of the current block (`rewindInjuries`). */
  injuryLedger?: import("@/state/injuries").InjuryLedger;
  /** Accumulated offset of each position from its baseline (`agingBalance`). */
  agingIntegral?: Partial<Record<Position, number>>;
  /** The season whose offsets were last banked into `agingIntegral`. */
  agingIntegralSeason?: number;
  /** Year one of a fantasy league: rosters fill to 53 after free agency closes. */
  rosterFillPending?: boolean;
  /**
   * Single-player: who each human team's staff signed when that fill ran, for
   * the free-agency summary. Online says so on the league wire; solo had no
   * wire, so 33 signings landed on the roster without a word.
   */
  staffFill?: { season: number; byTeam: Record<string, string[]> } | null;
  /**
   * Emergency roster repairs the staff made at progression checkpoints
   * (`state/rosterRepair.ts`), newest last. Read-only to the UI: it tells a GM what
   * happened; there is nothing for them to choose.
   */
  rosterRepairs?: import("@/state/rosterRepair").RepairRecord[];
  /**
   * Each GM's starred prospects for the coming draft, private to that GM.
   * League-level, not on `draft`: the preview happens before the draft
   * exists, and stars put on last year's draft object vanished when the new
   * one began.
   */
  draftTargets?: Record<string, string[]>;
  /** Rookie-draft scouting reports bought this year, by team (`state/scouting.ts`). Absent = nobody has scouted. */
  scouting?: { year: number; reports: Record<string, Record<string, { estimate: number; lo: number; hi: number; confidence?: number }>> } | undefined;
  /** This league's scoring correction for the engine (`scoringCommittee`). */
  offenseAdjust?: number;
  /** The last season whose accrued years were credited (`accrueCareers`). */
  accruedSeason?: number;
  /** Every champion and runner-up (`seasonAwards.recordSeason`). */
  champions?: import("@/state/seasonAwards").ChampionRow[];
  /** The league's single-season records. */
  records?: import("@/state/seasonAwards").RecordRow[];
  /** All-time career top five per stat, kept after the players themselves are pruned. */
  careerRecords?: import("@/state/seasonAwards").CareerRecordRow[];
  /** All-Pro first teams, the last ten seasons. */
  allPro?: import("@/state/seasonAwards").AllProRow[];
  /** Every team's season record and finish (`recordSeason`). */
  teamSeasons?: import("@/state/seasonAwards").TeamSeasonRow[];
  /** Inducted as they retire (`inductHallOfFame`). */
  hallOfFame?: import("@/state/seasonAwards").HallOfFamer[];
  /** Every season's award winners (`seasonAwards.ts`). */
  awards?: import("@/state/seasonAwards").SeasonAward[];
  /** CPU coaching changes, the last three offseasons (`coachingCarousel.ts`). */
  coachingChanges?: import("@/state/coachingCarousel").CoachingChange[];
  /** Random events: rolls, expiring modifiers and reputation (`state/randomEvents.ts`). */
  randomEvents?: RandomEventsState;
  /** This offseason's coaching market (`state/coachingMarket.ts`). Absent in an older save = no market this year. */
  coachingMarket?: import("@/state/coachingMarket").CoachingMarketState | null;
  /** player ids already turned into a coach (`cp_<id>`); outlives the coach record, so pruning cannot let one come back */
  coachSourcePlayerIds?: string[];
  /** Career evidence of elite retirees, kept after their player record is compacted (`state/retireeCoaches.ts`). Separate from the permanent `coachSourcePlayerIds`. Absent in an older save = nothing recorded yet. */
  retireeEvidence?: import("@/state/retireeCoaches").RetireeEvidence[];
  /** Hooded Figure catch-up mechanic state. Null until first needed. */
  hoodedFigure: HoodedFigureLeagueState | null;
  /** Job security for each human GM after the season just played (`state/hotSeat.ts`). */
  hotSeat?: import("@/state/hotSeat").HotSeatState;
}
