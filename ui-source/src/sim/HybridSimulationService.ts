/**
 * The service the store actually uses. Real-backs what the engine genuinely
 * supports today via `HttpSimulationService` — falling back to
 * `MockSimulationService` if the adapter (`npm run server` in
 * `nfl-franchise-sim`) isn't reachable, so the UI (including the standalone
 * single-file build) keeps working either way, just without real fidelity
 * when the adapter is down:
 * - `generateInitialPool` (in "realRosters" mode), `generateSchedule`,
 *   `simulateWeek` — async, one HTTP round-trip each.
 * - `computeSchemeFit` — stays synchronous (it's called inline in a render
 *   loop): the league-mean scheme-fit baseline is fetched once, cached, and
 *   used for real tag-overlap math once available; until then (or if the
 *   adapter never answers) it falls back to Mock's heuristic. Coach scheme
 *   ids (`west_coast`, `four_three`, …) match the engine's vocabulary
 *   exactly — see `domain/coach.ts` — so this works whether the coach is
 *   Mock- or engine-generated.
 *
 * - `generateCoachMarket` — async too: the real 32 current staffs (real
 *   2026 HC/OC/DC names) plus a free-agent pool sampled from that same
 *   ratings distribution (`staff-market.ts`), with names generated
 *   client-side (via Mock's `names.ts`) for the generated half only.
 *
 * - `seedBracket` / `simulatePlayoffRound` — real standings + a real,
 *   round-by-round-simulated playoff bracket (`nfl-franchise-sim`'s
 *   `standings.ts`/`playoffs.ts`), stateless on the adapter side: each round
 *   is replayed from the same seed up through the rounds already played (the
 *   per-round RNG seed is a fixed offset, so replaying reproduces the exact
 *   same earlier results), so there's no server-side bracket to keep in sync.
 *
 * Everything else delegates straight to `MockSimulationService`, unchanged:
 * `generateDraftClass` / `evaluateTrade` / `retirementOutcomes` /
 * `finalizeSeasonOutcomes` — no calibrated engine model yet (see `NOTES.md`).
 */
import { TEAMS } from "@/data/teams";
import type {
  BracketMatchup,
  BracketState,
  Coach,
  CoachRole,
  DefenseScheme,
  DraftProspect,
  GameResult,
  LeagueState,
  OffenseScheme,
  Player,
  PlayoffRound,
  ScheduledGame,
  TradeAsset,
} from "@/domain";
import { ROUND_ORDER } from "@/domain";
import { isHumansOnly, seasonShape } from "@/state/leagueFormat.ts";
import { talentScaleOf } from "@/state/talentImpact.ts";
import { coachToUi, engineStaffsFor } from "@/state/coachScale.ts";
import { gamePlansFor } from "@/state/gamePlan.ts";
import type { GamePlan } from "../../../src/engine/gameplan.js";
import { type PlanPreviewAnswer, previewOpponent } from "@/state/planPreview.ts";
import { revealedWeek } from "@/state/reveal.ts";
import { advanceSingleBracket, seedSingleBracket } from "@/state/singleBracket.ts";

import {
  HttpSimulationService,
  type RawCoachCandidate,
  type PresentedGame,
  type RawConferenceSeeding,
  type SchemeFitBaseline,
} from "./HttpSimulationService.ts";
import { squadForGame, type RatingPhase } from "@/state/randomEvents.ts";
import { filterHoodedFigureAvailable } from "@/state/hoodedFigure.ts";

import { type DraftClassTilt, type DnaClassInput, generateDevelopmentCoaches, MockSimulationService } from "./MockSimulationService.ts";
import { distinctNames, fullPersonName } from "./names.ts";
import { Rng } from "./rng.ts";
import { winProbability, type Venue } from "./win-probability.ts";
import type { RetirementOutcome, SimulationService, TradeEvaluation } from "./SimulationService.ts";
import { EngineUnavailableError, engineOf, type EngineMode, type EngineRequest } from "./engineMode.ts";
import { browserEngineEnabled, currentEngineVersion, engineTransport } from "./engineWorker/transport.ts";

// mirrors nfl-franchise-sim/src/engine/staff.ts's OFF_SCHEME_TAGS/DEF_SCHEME_TAGS
const OFF_SCHEME_TAGS: Record<string, readonly string[]> = {
  west_coast: ["west_coast", "play_action", "move_te", "zone_run", "outside_zone"],
  vertical: ["vertical", "spread", "play_action", "downhill"],
  spread: ["spread", "rpo", "zone_run", "outside_zone", "west_coast"],
  power_run: ["power_run", "gap_scheme", "inline", "downhill", "pass_pro"],
  zone_run: ["zone_run", "outside_zone", "west_coast", "move_te"],
  pro_style: ["play_action", "inline", "move_te", "power_run", "west_coast"],
};
const DEF_SCHEME_TAGS: Record<string, readonly string[]> = {
  four_three: ["base_4_3", "one_gap", "penetrate", "attack", "wide_9"],
  three_four: ["base_3_4", "two_gap", "contain", "nose"],
  multiple: ["nickel", "cover_3", "split_safety", "robber", "move_te"],
  cover_3: ["cover_3", "single_high", "zone", "robber"],
  cover_2: ["cover_2", "split_safety", "zone"],
  man_press: ["man_press", "cover_man", "cover_1", "nickel"],
};
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// stable per season, reused across every round of that postseason so the
// stateless-replay adapter reproduces the same earlier rounds every call.
/**
 * Every league team's available players for a game in `week` — the rosters
 * the engine plays with.
 *
 * An injury has to cost the team the player, or it's just a label on a hub
 * tab, so `availableRoster` sits out whoever is out. A hooded-figure bargain
 * can sit a whole roster (minus K/P) out too — filtered before injuries' own
 * coverage fallback so a genuinely wiped position stays wiped rather than
 * sending the "least hurt" man out anyway.
 *
 * Shared by the regular season and the playoffs; the playoffs used to send
 * no rosters at all, so the engine played them with real-life NFL teams.
 */
function leagueRosters(state: LeagueState, week: number, phase: RatingPhase): Record<string, Player[]> {
  const rosters: Record<string, Player[]> = {};
  for (const t of TEAMS.filter((x) => state.teams[x.code])) {
    // injuries, then whoever a random event has sat for this game, and the ratings events have shifted
    rosters[t.code] = squadForGame(
      state,
      filterHoodedFigureAvailable(
        state,
        Object.values(state.players).filter((p) => p.nfl_team === t.code && !p.retired),
        week,
      ),
      phase,
      week,
    ).squad;
  }
  return rosters;
}

/** Playoff games are played after the regular season's last week. */
const playoffWeek = (state: LeagueState): number => seasonShape(state).regularSeasonWeeks + 1;

const playoffSeed = (state: LeagueState): number => state.season * 1_000_003 + 777;

function hashCode(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 100_000;
}

/**
 * Pre-game favourite, from team ratings.
 *
 * The engine doesn't expose a win probability — only the result of playing
 * the game — so this is the curve fitted to 47,616 of its games, which is as
 * close to asking it as you can get without playing this one a thousand
 * times. Same curve the Mock and the team hub quote.
 */
function favProb(state: LeagueState, a: string, b: string, venue: Venue = "home"): number {
  const oa = state.teams[a]?.ratings.overall ?? 75;
  const ob = state.teams[b]?.ratings.overall ?? 75;
  return winProbability(oa, ob, venue, talentScaleOf(state.config));
}

/** Wild Card round pairing (1-seed bye; 2v7, 3v6, 4v5) — pure, no RNG. */
function wcMatchupsFor(conf: "AFC" | "NFC", seeds: string[], state: LeagueState): BracketMatchup[] {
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

const engConfToUi = (c: string): "AFC" | "NFC" | "SB" => (c === "NFL" ? "SB" : (c as "AFC" | "NFC"));

/**
 * How long to stop calling the adapter after it refuses a connection.
 *
 * Without this, every single call retried: a season is ~20 `simulateWeek`
 * round-trips, so playing with no adapter running (the standalone build's
 * normal state) filled the console with hundreds of identical
 * ERR_CONNECTION_REFUSED lines and made anything else in there unreadable.
 * Short enough that starting `npm run server` mid-session is picked up
 * without a reload.
 */
const ADAPTER_RETRY_MS = 30_000;

export class HybridSimulationService implements SimulationService {
  private readonly http: HttpSimulationService;
  private readonly mock = new MockSimulationService();
  private baseline: SchemeFitBaseline | null = null;
  private baselineRequested = false;
  /** epoch ms before which the adapter is assumed still unreachable */
  private adapterDownUntil = 0;

  /**
   * `http` is where engine requests go. In a browser that is the engine in a Web Worker (with the local adapter as a
   * developer's fallback on localhost only); with no page to run it in, or `?engine=adapter`, the local adapter.
   */
  constructor(opts: { http?: HttpSimulationService } = {}) {
    this.http = opts.http ?? new HttpSimulationService(browserEngineEnabled() ? engineTransport() : undefined);
    this.versioned = !opts.http && browserEngineEnabled();
  }
  private readonly versioned: boolean;

  /**
   * The version of the engine answering, to record in a save; `undefined` when nothing can be named (the local adapter).
   * Starts the engine if it is not running; if it cannot start, throws what the player needs to read. `allowUnnamed` false (the save already names a build) refuses the local adapter as a stand-in.
   */
  async engineVersion(allowUnnamed = true): Promise<string | undefined> {
    if (!this.versioned) return undefined; // the developer chose the adapter outright
    return currentEngineVersion(undefined, allowUnnamed);
  }

  /** Where each kind of answer last came from, so the store can record which simulator a new dynasty was built on. */
  private readonly sources = new Map<string, EngineMode>();
  sourceOf(label: string): EngineMode | undefined {
    return this.sources.get(label);
  }
  /** The simulator behind the most recent answer. */
  lastSource: EngineMode | undefined;
  private note(label: string, m: EngineMode): void {
    this.sources.set(label, m);
    this.lastSource = m;
  }

  /**
   * Runs `real` against the adapter or `fallback` against the Mock, as the dynasty's simulator (`mode`) dictates:
   *
   * - `"engine"`: the adapter or nothing. A failure is an {@link EngineUnavailableError} — never the Mock — and the
   *   cooldown below does not apply, so Retry really asks again.
   * - `"mock"`: the Mock, without touching the adapter. A Mock dynasty never turns into an engine one.
   * - `"ask"` (an old save that never recorded a simulator and has no games to infer it from): the adapter or an
   *   error flagged `undecided`; the player then retries or explicitly picks the Mock. Never a silent fallback.
   * - `undefined` (a dynasty being *created*): try the adapter, otherwise the Mock — and remember a refusal for
   *   `ADAPTER_RETRY_MS` instead of retrying on the next call. The caller records the outcome (`sourceOf`) so the
   *   choice is fixed from then on.
   */
  private async viaAdapter<T>(
    real: () => Promise<T>,
    fallback: () => T | Promise<T>,
    mode?: EngineRequest,
    label = "step",
    what = label,
  ): Promise<T> {
    if (mode === "mock") {
      this.note(label, "mock");
      return fallback();
    }
    if (mode === "engine" || mode === "ask") {
      try {
        const out = await real();
        this.adapterDownUntil = 0;
        this.note(label, "engine");
        return out;
      } catch (e) {
        throw new EngineUnavailableError(what, e, mode === "ask");
      }
    }
    if (Date.now() < this.adapterDownUntil) {
      this.note(label, "mock");
      return fallback();
    }
    try {
      const out = await real();
      this.adapterDownUntil = 0;
      this.note(label, "engine");
      return out;
    } catch {
      this.adapterDownUntil = Date.now() + ADAPTER_RETRY_MS;
      this.note(label, "mock");
      return fallback();
    }
  }

  /** Is the engine adapter answering right now? (The Retry button asks this; it does not use the cooldown.) */
  async engineReachable(): Promise<boolean> {
    try {
      await this.http.schemeFitBaseline();
      this.adapterDownUntil = 0;
      return true;
    } catch {
      return false;
    }
  }

  async generateInitialPool(seed: number, mode: "fantasyPool" | "realRosters"): Promise<Player[]> {
    if (mode === "fantasyPool") return this.mock.generateInitialPool(seed, mode);
    return this.viaAdapter(
      () => this.http.generateInitialPool(),
      () => this.mock.generateInitialPool(seed, mode),
      undefined,
      "pool",
    );
  }

  async generateCoachMarket(seed: number): Promise<Coach[]> {
    return this.viaAdapter(async () => {
      const { real, generated } = await this.http.generateCoachMarket(seed);
      const rng = new Rng(seed ^ 0x2222);
      let cid = 0;
      const toCoach = (c: RawCoachCandidate): Coach => {
        const id = `c_${++cid}`;
        const name = c.name ?? fullPersonName(rng);
        const base = { id, name, role: c.role as CoachRole, team: null, contract: null };
        if (c.role === "HC") {
          // the same engine -> display bands the offline market uses
          // (`coachScale.ts`); passing the raw engine values through made every
          // head coach here look mediocre next to a 0-99 position coach
          return {
            ...base,
            gameManagement: coachToUi("gameManagement", c.gameManagement ?? 55),
            discipline: coachToUi("discipline", c.discipline ?? 55),
            aggressiveness: coachToUi("aggression", c.aggression ?? 0.17),
          };
        }
        if (c.role === "OC") {
          return {
            ...base,
            scheme: c.scheme as OffenseScheme,
            playCallIq: coachToUi("playCalling", c.rating ?? 56),
            tendencyPassRate: coachToUi("passBias", c.passBias ?? 0.075),
          };
        }
        return {
          ...base,
          scheme: c.scheme as DefenseScheme,
          playCallIq: coachToUi("playCalling", c.rating ?? 56),
          tendencyBlitzRate: coachToUi("blitzBias", c.blitzBias ?? 0.2),
        };
      };
      // the adapter knows head coaches and coordinators only; the nine
      // development roles the coaching draft also fills come from here
      return distinctNames(
        [...[...real, ...generated].map(toCoach), ...generateDevelopmentCoaches(seed)],
        rng,
        (_, i) => i < real.length,
      );
    }, () => this.mock.generateCoachMarket(seed), undefined, "coach market");
  }

  async generateSchedule(seed: number, teamCodes: string[], engine?: EngineRequest): Promise<ScheduledGame[]> {
    // preseason has no real-engine model — keep Mock's synthetic 3 weeks,
    // splice in the real regular season underneath it.
    const preseason = this.mock.generateSchedule(seed, teamCodes).filter((g) => g.phase === "PRE");
    return this.viaAdapter(
      async () => [...preseason, ...(await this.http.generateSchedule())],
      () => this.mock.generateSchedule(seed, teamCodes),
      engine,
      "schedule",
      "the new season's schedule",
    );
  }

  generateDraftClass(seed: number, year: number, tilt?: DraftClassTilt, dna?: DnaClassInput): DraftProspect[] {
    return this.mock.generateDraftClass(seed, year, tilt, dna);
  }

  async simulateWeek(state: LeagueState, week: number, phase: "PRE" | "REG"): Promise<GameResult[]> {
    const slate = state.schedule.filter((g) => g.week === week && g.phase === phase);
    if (slate.length === 0) return [];
    return this.viaAdapter(async () => {
      const rosters = leagueRosters(state, week, phase);
      const viewerTeam = state.gms.find((g) => g.id === state.viewerGmId)?.teamCode;
      const viewerGame = slate.find((g) => g.homeTeam === viewerTeam || g.awayTeam === viewerTeam);
      return await this.http.simulateWeek(
        (state.season * 1_000_003) ^ (week * 9176) ^ (phase === "PRE" ? 1 : 2),
        state.season,
        week,
        phase,
        slate,
        rosters,
        viewerGame ? { homeTeam: viewerGame.homeTeam, awayTeam: viewerGame.awayTeam } : null,
        // a GM's depth chart is the only lineup instruction the game takes;
        // the engine sorts by rating unless it's given one
        state.depthChart ?? {},
        talentScaleOf(state.config),
        // the coaches each franchise actually employs
        engineStaffsFor(state),
        state.offenseAdjust ?? 0,
        gamePlansFor(state),
      );
    }, () => this.mock.simulateWeek(state, week, phase), engineOf(state) ?? "ask", "simulate", "this week's games");
  }

  /** The preseason lab, single-player: needs the engine adapter (there is no mock answer to give). */
  async previewPlan(state: LeagueState, plan: GamePlan): Promise<PlanPreviewAnswer | null> {
    const team = state.gms.find((g) => g.id === state.viewerGmId)?.teamCode;
    if (!team) return null;
    const next = previewOpponent(state, team, revealedWeek(state, state.viewerGmId, "PRE"));
    if (!next) return null;
    const [homeTeam, awayTeam] = next.home ? [team, next.opponent] : [next.opponent, team];
    const rosters = leagueRosters(state, next.week, next.phase === "PRE" ? "PRE" : "REG");
    const out = await this.http.previewPlan({
      seed: state.season * 1_000_003 + next.week,
      phase: next.phase,
      week: next.week,
      homeTeam,
      awayTeam,
      side: next.home ? "home" : "away",
      plan,
      rosters: { [homeTeam]: rosters[homeTeam] ?? [], [awayTeam]: rosters[awayTeam] ?? [] },
      depthCharts: state.depthChart ?? {},
      talentScale: talentScaleOf(state.config),
      offenseAdjust: state.offenseAdjust ?? 0,
      staffs: engineStaffsFor(state),
      plans: gamePlansFor(state),
    });
    return { ...out, opponent: next.opponent, game: next.label };
  }

  async seedBracket(state: LeagueState): Promise<BracketState> {
    // a humans-only league seeds its one bracket from its own table
    if (isHumansOnly(state)) {
      return seedSingleBracket(state, (h, a, site) => favProb(state, h, a, site));
    }
    return this.viaAdapter<BracketState>(async () => {
      const regGames = state.games
        .filter((g) => g.phase === "REG" && g.played)
        .map((g) => ({ home: g.homeTeam, away: g.awayTeam, homeScore: g.homeScore, awayScore: g.awayScore }));
      const seeding = await this.http.seedPlayoffs(regGames);
      const matchups = [
        ...wcMatchupsFor("AFC", seeding.AFC.seeds, state),
        ...wcMatchupsFor("NFC", seeding.NFC.seeds, state),
      ];
      return {
        currentRound: "WC",
        seeds: { AFC: seeding.AFC.seeds, NFC: seeding.NFC.seeds },
        matchups,
        champion: null,
      };
    }, () => this.mock.seedBracket(state), engineOf(state) ?? "ask", "seed", "the playoff seeding");
  }

  async simulatePlayoffRound(state: LeagueState, round: PlayoffRound): Promise<BracketState> {
    const bracket = state.bracket;
    if (!bracket) {
      // only a Mock dynasty may be handed to the Mock; an engine (or undecided) one has no bracket to play from
      if (engineOf(state) === "mock") return this.mock.simulatePlayoffRound(state, round);
      throw new Error("The playoff bracket hasn't been set up for this season, so the round can't be played. Reload and continue from the end of the regular season.");
    }
    const rosters = leagueRosters(state, playoffWeek(state) + Math.max(0, ROUND_ORDER.indexOf(round)), "POST");
    const depth = state.depthChart ?? {};
    const viewerTeam = state.gms.find((g) => g.id === state.viewerGmId)?.teamCode ?? null;
    // A playoff game is stored like any other: same id format, the engine's
    // own box score, the viewer's with its play-by-play. (Online builds the
    // same thing in `online/src/blocks.ts`.)
    const asGame = (home: string, away: string, hs: number, as: number, box: PresentedGame | null | undefined): GameResult => ({
      id: `${state.season}-${round}-${home}-${away}`,
      week: 0,
      phase: round,
      homeTeam: home,
      awayTeam: away,
      played: true,
      homeScore: hs,
      awayScore: as,
      ...(box ?? {}),
    });
    const playedGames: GameResult[] = [];

    if (bracket.format === "single") {
      return this.viaAdapter<BracketState>(async () => {
        const b: BracketState = { ...bracket, matchups: bracket.matchups.map((m) => ({ ...m })) };
        for (const m of b.matchups) {
          if (m.round !== round || m.winner || !m.highSeed || !m.lowSeed) continue;
          const g = await this.http.playoffGame(
            playoffSeed(state) + hashCode(`${round}|${m.highSeed.code}|${m.lowSeed.code}`),
            m.highSeed.code,
            m.lowSeed.code,
            round === "SB",
            rosters,
            depth,
            talentScaleOf(state.config),
            engineStaffsFor(state),
            state.offenseAdjust ?? 0,
            viewerTeam,
            gamePlansFor(state),
          );
          m.homeScore = g.homeScore;
          m.awayScore = g.awayScore;
          m.winner = g.winner;
          playedGames.push(asGame(m.highSeed.code, m.lowSeed.code, g.homeScore, g.awayScore, g.box));
        }
        return { ...advanceSingleBracket(b, round, (h, a, site) => favProb(state, h, a, site)), playedGames };
      }, () => this.mock.simulatePlayoffRound(state, round), engineOf(state) ?? "ask", "playoffs", "the playoff round");
    }

    return this.viaAdapter<BracketState>(async () => {
      const asRaw = (seeds: string[]): RawConferenceSeeding => ({ seeds, divisionWinners: [], wildCards: [] });
      const roundsPlayed = ROUND_ORDER.indexOf(round);
      // Results already on the bracket are authoritative: hand them to the
      // adapter so it applies them instead of replaying the earlier rounds
      // from today's (post-injury) rosters. See docs/decisions.md → GAP-011.
      const ENGINE_ROUND = { WC: "wildcard", DIV: "divisional", CONF: "conference", SB: "superbowl" } as const;
      const recorded = bracket.matchups
        .filter((m) => ROUND_ORDER.indexOf(m.round) < roundsPlayed && m.winner && m.highSeed && m.lowSeed && m.homeScore != null && m.awayScore != null)
        .map((m) => ({
          round: ENGINE_ROUND[m.round],
          home: m.highSeed!.code,
          away: m.lowSeed!.code,
          homeScore: m.homeScore!,
          awayScore: m.awayScore!,
          winner: m.winner!,
        }));
      const result = await this.http.playoffRound(
        playoffSeed(state),
        { AFC: asRaw(bracket.seeds.AFC), NFC: asRaw(bracket.seeds.NFC) },
        roundsPlayed,
        // the franchises' own teams, not the reference NFL rosters
        rosters,
        depth,
        talentScaleOf(state.config),
        engineStaffsFor(state),
        state.offenseAdjust ?? 0,
        viewerTeam,
        gamePlansFor(state),
        recorded,
      );

      const matchups = bracket.matchups.map((m) => ({ ...m }));
      for (const g of result.games) {
        const m = matchups.find(
          (x) => x.round === round && x.highSeed?.code === g.home && x.lowSeed?.code === g.away,
        );
        // a game that decides no matchup on the bracket is never stored
        if (!m) continue;
        playedGames.push(asGame(g.home, g.away, g.homeScore, g.awayScore, result.boxes[`${g.home}|${g.away}`]));
        {
          m.homeScore = g.homeScore;
          m.awayScore = g.awayScore;
          m.winner = g.winner;
        }
      }

      let currentRound = round;
      let champion = bracket.champion;
      if (result.done) {
        champion = result.champion;
      } else if (result.nextRoundPreview) {
        const nextRound = ROUND_ORDER[roundsPlayed + 1]!;
        currentRound = nextRound;
        for (const p of result.nextRoundPreview) {
          matchups.push({
            round: nextRound,
            conference: engConfToUi(p.conference),
            highSeed: { code: p.home, seed: p.homeSeed },
            lowSeed: { code: p.away, seed: p.awaySeed },
            favoredWinProb: favProb(state, p.home, p.away, nextRound === "SB" ? "neutral" : "home"),
            homeScore: null,
            awayScore: null,
            winner: null,
          });
        }
      }
      return { ...bracket, matchups, currentRound, champion, playedGames };
    }, () => this.mock.simulatePlayoffRound(state, round), engineOf(state) ?? "ask", "playoffs", "the playoff round");
  }

  evaluateTrade(
    state: LeagueState,
    fromTeam: string,
    toTeam: string,
    fromAssets: TradeAsset[],
    toAssets: TradeAsset[],
  ): TradeEvaluation {
    return this.mock.evaluateTrade(state, fromTeam, toTeam, fromAssets, toAssets);
  }

  computeSchemeFit(player: Player, oc: Coach | null, dc: Coach | null): number {
    if (!this.baselineRequested && Date.now() >= this.adapterDownUntil) {
      this.baselineRequested = true;
      this.http
        .schemeFitBaseline()
        .then((b) => {
          this.baseline = b;
        })
        .catch(() => {
          this.adapterDownUntil = Date.now() + ADAPTER_RETRY_MS;
          this.baselineRequested = false; // try again after the cooldown
        });
    }
    if (!this.baseline) return this.mock.computeSchemeFit(player, oc, dc);

    const tags = new Set(player.scheme_tags);
    const dev = (
      scheme: string | undefined,
      table: Record<string, readonly string[]>,
      baselineMap: Record<string, number>,
    ): number => {
      if (!scheme) return 0;
      const list = table[scheme];
      if (!list) return 0;
      const matched = list.some((t) => tags.has(t)) ? 1 : 0;
      return matched - (baselineMap[scheme] ?? 0.4);
    };
    const fit =
      62 +
      dev(oc?.scheme, OFF_SCHEME_TAGS, this.baseline.off) * 40 +
      dev(dc?.scheme, DEF_SCHEME_TAGS, this.baseline.def) * 40 +
      (player.overall - 75) * 0.2;
    return clamp(Math.round(fit), 20, 99);
  }

  retirementOutcomes(seed: number, players: Player[]): RetirementOutcome[] {
    return this.mock.retirementOutcomes(seed, players);
  }

  finalizeSeasonOutcomes(state: LeagueState) {
    return this.mock.finalizeSeasonOutcomes(state);
  }
}
