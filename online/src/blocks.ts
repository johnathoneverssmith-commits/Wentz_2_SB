import { broadcastGame } from "../../src/engine/broadcast.js";
import { talentScaleOf } from "@/state/talentImpact.ts";
import "./hiddenDraws.js"; // installs the provider, in a worker thread too
import { planPairOf, replayStaffPair, staffPairOf, staffRecordOf } from "./staffs.js";
import { engineStamp } from "./engineStamp.js";
import { pruneReplayBook, recordSquad, replayInputsOf, squadOf } from "./replayBook.js";
import { boxScoreOf, trimStoredBoxScores } from "./boxscore.js";
import { recordCheckpoint } from "./fantasy/journal.js";
import { simulateGame } from "../../src/engine/sim.js";
import { describeWeather, weatherFor } from "../../src/engine/weather.js";
import { Roster } from "../../src/engine/roster.js";
import type { Player as EnginePlayer } from "../../src/schema/player.js";

import { ROUND_ORDER } from "@/domain";
import { hiddenSeed } from "@/state/hiddenDraws.ts";
import type { GameResult, LeagueState, Player as UiPlayer } from "@/domain";
import { buildNextRound, MockSimulationService } from "@/sim/MockSimulationService";
import { applyInjuries, healOneWeek, snapshotInjuries } from "@/state/injuries.ts";
import { applyRatingDeltas, squadForGame } from "@/state/randomEvents.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { makeEmergencyPlayer, positionalMinimums } from "@/state/reconciliation.ts";
import { accrueSeasonStats, recomputeStandings } from "@/state/standings.ts";

/** The rating shifts two squads played a game with, as the field a game records (nothing when there were none). */
export function eventRatingsField(a: Record<string, number>, b: Record<string, number>): { eventRatings?: Record<string, number> } {
  const merged = { ...a, ...b };
  return Object.keys(merged).length ? { eventRatings: merged } : {};
}

/** The engine spells the Rams "LA"; this UI spells them "LAR". */
export const toEngine = (code: string): string => (code === "LAR" ? "LA" : code);

/**
 * Deterministic per league, season, week and matchup — the same seed the live
 * week simulator uses, so a block and a live week produce identical games.
 * The dice come off the league's secret where the server holds one (below).
 */
export function gameSeed(
  state: Pick<LeagueState, "season">,
  week: number,
  phase: string,
  home: string,
  away: string,
  /** a game already played: it is replayed with the dice it was played with */
  played?: Pick<GameResult, "seedKeyed">,
): { seed: number; keyed: boolean } {
  const key = `${state.season}|${week}|${phase}|${home}|${away}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const plain = h >>> 0;
  if (played && !played.seedKeyed) return { seed: plain, keyed: false };
  // The matchup alone is public, and so is everything else a game is played from (rosters, depth, staffs, a CPU's plan),
  // so a plain hash made every unrevealed result something a member could compute from their own pull. A game now
  // takes its dice from the league's secret (`hiddenDraws.ts`) whenever the server holds one.
  const secret = hiddenSeed(`game|${key}`);
  if (secret !== undefined) return { seed: secret, keyed: true };
  if (played?.seedKeyed) throw new Error("This game was played under the league's secret, which is not available here, so it cannot be replayed.");
  return { seed: plain, keyed: false };
}

/**
 * The seed a played game was simulated with, from the game itself.
 *
 * A playoff game is simulated under the key `PO-<round>` at week 0 (`simulatePlayoffBlock`), while its result is
 * stored with the bare round label as `phase`: a replay that fed the stored phase back in drew a different seed,
 * and so a different game (a different score, sometimes a different winner).
 */
export function seedOfGame(state: LeagueState, game: Pick<GameResult, "week" | "phase" | "homeTeam" | "awayTeam" | "seedKeyed" | "replayInputs">): number {
  const postseason = game.phase !== "REG" && game.phase !== "PRE";
  // a game keeps the season it was played in: the league may have rolled over since
  const when = { season: game.replayInputs?.season ?? state.season };
  return gameSeed(when, postseason ? 0 : game.week, postseason ? `PO-${game.phase}` : game.phase, game.homeTeam, game.awayTeam, game).seed;
}

/** Order-independent text for a depth chart, so the same lineup always reads the same. */
function depthText(chart: Record<string, readonly string[]> | undefined): string {
  if (!chart) return "";
  return Object.keys(chart).sort().map((pos) => `${pos}:${chart[pos]!.join(",")}`).join("|");
}

/**
 * A short fingerprint of everything a replay reads from the league as it stands: the dressed players and their
 * ratings (event shifts applied), the depth chart, the talent scale and the offense adjustment. Written on each
 * game when it is played; a replay recomputes it, and if the two differ the replay would be a different game.
 */
export function replayInputsFingerprint(state: LeagueState, code: string, dressed: readonly { id: string; overall: number }[]): string {
  const text = [
    String(talentScaleOf(state.config)),
    String(state.offenseAdjust ?? 0),
    depthText(state.depthChart[code] as Record<string, readonly string[]> | undefined),
    dressed.map((p) => `${p.id}:${p.overall}`).sort().join(","),
  ].join("#");
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The players a team dressed for a game as it stands now (the replay's own view). */
function dressedNow(state: LeagueState, game: GameResult, code: string): UiPlayer[] {
  const out = new Set([...(game.sidelined?.home ?? []), ...(game.sidelined?.away ?? [])]);
  return applyRatingDeltas(
    Object.values(state.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent && !out.has(p.id)),
    game.eventRatings,
  );
}

/**
 * Why a game cannot be replayed exactly, or null when it can (or when it predates the fingerprint, which is
 * allowed to replay as it always did). The stored score and box score are unaffected either way.
 */
export function replayUnavailableReason(state: LeagueState, game: GameResult): string | null {
  const archived = !state.games.some((g) => g.id === game.id);
  if (archived && !game.replayInputs) {
    // a past season's game saved before its inputs were kept: nothing to replay it from
    return "This game can't be replayed play by play: it was archived without its simulation inputs. The score and box score stand as played.";
  }
  if (game.replayInputs) {
    // the same engine, or a refusal: a replay on another engine would be another game
    if (game.replayInputs.engine !== engineStamp()) {
      return "This game can't be replayed play by play: it was recorded with a different engine version. The score and box score stand as played.";
    }
    // the inputs travel with the game: nothing that has changed since can alter it
    return squadOf(state, game.replayInputs.home) && squadOf(state, game.replayInputs.away)
      ? null
      : "This game can't be replayed play by play: its stored inputs are no longer held. The score and box score stand as played.";
  }
  const check = game.replayCheck;
  if (!check) return null;
  const same =
    replayInputsFingerprint(state, game.homeTeam, dressedNow(state, game, game.homeTeam)) === check.home &&
    replayInputsFingerprint(state, game.awayTeam, dressedNow(state, game, game.awayTeam)) === check.away;
  return same
    ? null
    : "This game can't be replayed play by play any more: a roster, depth chart or setting has changed since it was played. The score and box score stand as played.";
}

/**
 * Enough bodies at every position to finish the game, and not one more.
 *
 * Weeks 1 through 9 are locked — no signings, no promotions, no waiver
 * claims — so a run of injuries at one position can leave a team with nobody
 * to line up there. The simulation still has to produce a game, so it gets
 * 0 OVR placeholders.
 *
 * They exist for the length of one `simulateGame` call and nowhere else.
 * Not in `state.players`, not on the roster, not against the cap, not in the
 * transaction log, and never carrying a statistic into a season total — a
 * placeholder that got saved would be a 0 OVR quarterback who could then be
 * traded, and that is a worse bug than a team playing a man short.
 */
export function withPlaceholders(
  state: Pick<LeagueState, "season">,
  teamCode: string,
  squad: UiPlayer[],
): UiPlayer[] {
  const mins = positionalMinimums();
  const out = [...squad];
  for (const [pos, need] of Object.entries(mins)) {
    let have = out.filter((p) => p.position === pos).length;
    while (have < need) {
      // deliberately not written into state.players
      out.push(makeEmergencyPlayer(state, teamCode, pos, have));
      have++;
    }
  }
  return out;
}

/**
 * Play a whole block of weeks up front, into saved state.
 *
 * Change 6 onward, a block is simulated once at the checkpoint that opens it
 * and every control afterwards only reveals what is already here. This is the
 * function that does the simulating. It writes scores, injuries, statistics
 * and standings — but no play-by-play, which is regenerated on demand from
 * each game's seed. A broadcast is ~44KB and the league travels whole on
 * every request; a hundred and forty of them would put six megabytes into it
 * for something most GMs open perhaps twice.
 *
 * Returns how many games it played, so the caller can say so and so a retry
 * after a failure can tell "nothing happened" from "half of it happened".
 */
export function simulateBlock(
  state: LeagueState,
  phase: "PRE" | "REG",
  fromWeek: number,
  toWeek: number,
  /** The whole block these weeks belong to, when they are only part of one (`stepCore.ts`): what is done once per block is
   * done with its first week (the ledgers) and its last (the checkpoint journal), so the parts add up to the block. */
  span: { from: number; to: number } = { from: fromWeek, to: toWeek },
): number {
  // a team's rostered players and depth chart do not move inside one call: recorded once, referenced by each game
  const recorded = new Map<string, string>();
  const squadFor = (code: string, week: number) => {
    const all = Object.values(state.players).filter(
      (p) => p.nfl_team === code && !p.retired && !p.free_agent,
    );
    if (!recorded.has(code)) recorded.set(code, recordSquad(state, code, all));
    // injuries, whoever a random event has sat for this week, and the ratings events have shifted
    const { squad, deltas } = squadForGame(state, all, phase, week);
    const dressed = new Set(squad.map((p) => p.id));
    return {
      ref: recorded.get(code)!,
      squad: withPlaceholders(state, code, squad),
      dressed: squad,
      sidelined: all.filter((p) => !dressed.has(p.id)).map((p) => p.id),
      deltas,
    };
  };

  const rosterOf = (code: string, squad: { id: string }[]): Roster =>
    new Roster(
      toEngine(code),
      squad as unknown as EnginePlayer[],
      state.depthChart[code] as Record<string, readonly string[]> | undefined,
    );

  pruneReplayBook(state); // inputs of games no longer held (a rolled-over season, the wiped preseason)
  // a fresh ledger for this block's regular-season weeks (see statLedger)
  const opening = fromWeek === span.from;
  if (phase === "REG" && opening) state.statLedger = {};
  // and the injury report as it stood, so a read can show only watched weeks
  if (opening) snapshotInjuries(state, phase, fromWeek);
  let played = 0;
  for (let week = fromWeek; week <= toWeek; week++) {
    const slate = state.schedule.filter((g) => g.week === week && g.phase === phase);
    const already = new Set(
      state.games.filter((g) => g.week === week && g.phase === phase).map((g) => g.id),
    );

    const results: GameResult[] = [];
    for (const g of slate) {
      const id = `${state.season}-${phase}-${week}-${g.homeTeam}-${g.awayTeam}`;
      if (already.has(id)) continue;
      const { seed, keyed } = gameSeed(state, week, phase, g.homeTeam, g.awayTeam);
      const home = squadFor(g.homeTeam, week);
      const away = squadFor(g.awayTeam, week);
      const sim = simulateGame(seed, toEngine(g.homeTeam), toEngine(g.awayTeam), {
        homeRoster: rosterOf(g.homeTeam, home.squad),
        awayRoster: rosterOf(g.awayTeam, away.squad),
        trace: true,
        injuries: true,
        talentScale: talentScaleOf(state.config),
        offenseAdjust: state.offenseAdjust ?? 0,
        overtime: "nfl",
        weather: weatherFor(toEngine(g.homeTeam), phase, week, seed),
        ...staffPairOf(state, g.homeTeam, g.awayTeam),
        homePlan: planPairOf(state, g.homeTeam, g.awayTeam).homePlan,
        awayPlan: planPairOf(state, g.homeTeam, g.awayTeam).awayPlan,
      });
      results.push({
        plans: planPairOf(state, g.homeTeam, g.awayTeam).record,
        staffs: staffRecordOf(state, g.homeTeam, g.awayTeam),
        id,
        week,
        phase,
        homeTeam: g.homeTeam,
        awayTeam: g.awayTeam,
        replayInputs: replayInputsOf(state, home.ref, away.ref),
        played: true,
        homeScore: sim.score[0],
        awayScore: sim.score[1],
        ...boxScoreOf(sim, g.homeTeam, g.awayTeam, week, { home: home.squad, away: away.squad }),
        injuries: (sim.injuryLog ?? []) as NonNullable<GameResult["injuries"]>,
        sidelined: { home: home.sidelined, away: away.sidelined },
        ...eventRatingsField(home.deltas, away.deltas),
        weather: describeWeather(sim.weather),
        ...(keyed ? { seedKeyed: true as const } : {}),
      });
      played++;
    }

    if (results.length === 0) continue;
    state.games.push(...results);
    applyInjuries(state, results, state.season);
    if (phase === "REG") {
      accrueSeasonStats(state, results);
      recomputeStandings(state);
    }
    trimStoredBoxScores(results, humanTeamsOf(state));
    // injuries heal between weeks the same way they would have if the weeks
    // had been played one at a time — the block must be indistinguishable
    // from having played it live, or the reveal shows a different season
    healOneWeek(state);
  }
  // Fantasy's checkpoint journal (fantasy/journal.ts): one entry per block, so a transaction that plays several keeps
  // every one of them. Reads results and the start-of-block rosters/injury report; changes no simulation input. A no-op
  // unless fantasy is switched on for this league.
  if (phase === "REG" && toWeek === span.to) recordCheckpoint(state, span.from, span.to);
  return played;
}


/**
 * The play-by-play for one already-played game, rebuilt rather than read.
 *
 * The block saved the score and threw the trace away, so this re-runs the
 * game from the same seed against the same two lineups. It is exact, not
 * approximate: the seed is a pure function of the matchup, ratings do not
 * move during a season, and the one thing that does move between weeks —
 * who was hurt — was written down at the time.
 *
 * Nothing here touches `state`. A GM watching week three cannot change week
 * four by watching it.
 */
export function regenerateBroadcast(state: LeagueState, gameId: string) {
  // this season's games first, then the archive (a past season's game keeps its inputs while the archive keeps it)
  const game: GameResult | undefined = state.games.find((g) => g.id === gameId) ?? state.gameArchive?.find((g) => g.id === gameId);
  if (!game || !game.played) return null;
  // an archived game without inputs is never re-run from today's league
  if (!game.replayInputs && !state.games.some((g) => g.id === gameId)) return null;

  const out = new Set([...(game.sidelined?.home ?? []), ...(game.sidelined?.away ?? [])]);
  const inputs = game.replayInputs;
  const rosterFor = (code: string, ref: string | undefined): Roster => {
    // the stored squad when the game has one (the roster as it stood then); otherwise today's, as older games always did
    const stored = inputs && ref ? squadOf(state, ref) : null;
    if (inputs && !stored) throw new Error("This game's stored inputs are no longer held.");
    const all = stored
      ? stored.players
      : Object.values(state.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent);
    const squad = withPlaceholders(
      { season: inputs?.season ?? state.season },
      code,
      // the shifts the game was played with, written on it then: never the events as they stand now
      applyRatingDeltas(all.filter((p) => !out.has(p.id)), game.eventRatings),
    );
    return new Roster(
      toEngine(code),
      squad as unknown as EnginePlayer[],
      (stored ? stored.depth : state.depthChart[code]) as Record<string, readonly string[]> | undefined,
    );
  };

  const seed = seedOfGame(state, game);
  const cast = broadcastGame(seed, toEngine(game.homeTeam), toEngine(game.awayTeam), {
    homeRoster: rosterFor(game.homeTeam, inputs?.home),
    awayRoster: rosterFor(game.awayTeam, inputs?.away),
    // the same scale and rules the game was played at, or the replay is another game
    talentScale: inputs?.talentScale ?? talentScaleOf(state.config),
    offenseAdjust: inputs ? inputs.offenseAdjust : state.offenseAdjust ?? 0,
    overtime: "nfl",
    mustDecide: game.phase !== "REG" && game.phase !== "PRE",
    neutralSite: game.phase === "SB",
    weather: weatherFor(toEngine(game.homeTeam), game.phase, game.week, seed, game.phase === "SB"),
    // the staffs it was played with, not whoever coaches now (older results: today's)
    ...replayStaffPair(state, game),
    // the plans it was played with, not whatever they have been set to since
    homePlan: (game.plans ?? planPairOf(state, game.homeTeam, game.awayTeam).record).home,
    awayPlan: (game.plans ?? planPairOf(state, game.homeTeam, game.awayTeam).record).away,
  });
  // the engine spells the Rams differently; the UI should never see that
  const toUi = (c: string): string => (c === "LA" ? "LAR" : c);
  return {
    ...cast,
    home: game.homeTeam,
    away: game.awayTeam,
    drives: cast.drives.map((d) => ({ ...d, team: toUi(d.team) })),
    injuries: cast.injuries.map((i) => ({ ...i, team: toUi(i.team) })),
  };
}

/**
 * Play the whole postseason, once, at the checkpoint that opens it.
 *
 * Change 11: the playoffs get the same treatment the regular season already
 * has. Four rounds are decided here, in order, each from the winners of the
 * last, and every GM afterwards reveals them one round at a time at their own
 * pace. It has to happen in one pass because a bracket cannot be built
 * halfway — the divisional round does not exist until the wild card is
 * settled, so there is no partial state worth saving.
 *
 * Unlike the regular season these are written as `GameResult`s as well as
 * bracket matchups. The bracket is what the postseason *looks* like; the
 * games are what every other screen in the app already knows how to read —
 * box scores, statistics, and the reveal filter, which keys playoff games off
 * their round rather than their week.
 */
export function simulatePlayoffBlock(state: LeagueState, maxRounds = Number.POSITIVE_INFINITY): number {
  const bracket = state.bracket;
  if (!bracket || bracket.champion) return 0;

  // playoff rounds continue the week numbering after the regular season, which is how a
  // random event's window (an absence, a rating shift) reaches them
  const roundWeek = (round: string): number => seasonShape(state).regularSeasonWeeks + 1 + Math.max(0, ROUND_ORDER.indexOf(round as (typeof ROUND_ORDER)[number]));
  const recorded = new Map<string, string>();
  const squadFor = (code: string, round: string) => {
    const all = Object.values(state.players).filter(
      (p) => p.nfl_team === code && !p.retired && !p.free_agent,
    );
    if (!recorded.has(code)) recorded.set(code, recordSquad(state, code, all));
    const { squad, deltas } = squadForGame(state, all, "POST", roundWeek(round));
    const dressed = new Set(squad.map((p) => p.id));
    return {
      ref: recorded.get(code)!,
      squad: withPlaceholders(state, code, squad),
      dressed: squad,
      sidelined: all.filter((p) => !dressed.has(p.id)).map((p) => p.id),
      deltas,
    };
  };
  const rosterOf = (code: string, squad: { id: string }[]): Roster =>
    new Roster(
      toEngine(code),
      squad as unknown as EnginePlayer[],
      state.depthChart[code] as Record<string, readonly string[]> | undefined,
    );

  pruneReplayBook(state);
  let played = 0;
  let rounds = 0;
  // four rounds, plus a stop in case a bracket ever fails to advance
  for (let guard = 0; guard < ROUND_ORDER.length + 1 && rounds < maxRounds; guard++) {
    const round = bracket.currentRound;
    const live = bracket.matchups.filter((m) => m.round === round && m.winner == null);
    const results: GameResult[] = [];

    for (const m of live) {
      if (!m.highSeed || !m.lowSeed) {
        // the one seed's bye: they advance without a game, and there is no
        // box score to write because no football was played
        m.winner = m.highSeed?.code ?? m.lowSeed?.code ?? null;
        continue;
      }
      const home = m.highSeed.code;
      const away = m.lowSeed.code;
      const id = `${state.season}-${round}-${home}-${away}`;
      if (state.games.some((g) => g.id === id)) continue;

      const { seed, keyed } = gameSeed(state, 0, `PO-${round}`, home, away);
      const h = squadFor(home, round);
      const a = squadFor(away, round);
      const sim = simulateGame(seed, toEngine(home), toEngine(away), {
        homeRoster: rosterOf(home, h.squad),
        awayRoster: rosterOf(away, a.squad),
        neutralSite: round === "SB",
        trace: true,
        injuries: true,
        talentScale: talentScaleOf(state.config),
        offenseAdjust: state.offenseAdjust ?? 0,
        overtime: "nfl",
        mustDecide: true,
        weather: weatherFor(toEngine(home), round, 0, seed, round === "SB"),
        ...staffPairOf(state, home, away),
        homePlan: planPairOf(state, home, away).homePlan,
        awayPlan: planPairOf(state, home, away).awayPlan,
      });
      let [hs, as] = [sim.score[0], sim.score[1]];
      // somebody has to go home; break a tie with the seed rather than
      // leaving the bracket without a winner
      if (hs === as) hs += 1;

      m.homeScore = hs;
      m.awayScore = as;
      m.winner = hs > as ? home : away;
      results.push({
        plans: planPairOf(state, home, away).record,
        staffs: staffRecordOf(state, home, away),
        id,
        week: 0,
        phase: round,
        homeTeam: home,
        awayTeam: away,
        replayInputs: replayInputsOf(state, h.ref, a.ref),
        played: true,
        homeScore: hs,
        awayScore: as,
        ...boxScoreOf(sim, home, away, 0, { home: h.squad, away: a.squad }),
        injuries: (sim.injuryLog ?? []) as NonNullable<GameResult["injuries"]>,
        sidelined: { home: h.sidelined, away: a.sidelined },
        ...eventRatingsField(h.deltas, a.deltas),
        weather: describeWeather(sim.weather),
        ...(keyed ? { seedKeyed: true as const } : {}),
      });
      played++;
    }

    if (results.length > 0) {
      state.games.push(...results);
      applyInjuries(state, results, state.season);
    }
    rounds++;

    // a humans-only league's single bracket pairs its own winners
    if (bracket.format === "single") {
      new MockSimulationService().advanceSingle(bracket, round, state);
      if (bracket.champion) break;
      healOneWeek(state);
      continue;
    }
    const next = ROUND_ORDER[ROUND_ORDER.indexOf(round) + 1] as
      | (typeof ROUND_ORDER)[number]
      | undefined;
    if (round === "SB") {
      bracket.champion = bracket.matchups.find((x) => x.round === "SB")?.winner ?? null;
      break;
    }
    if (!next) break;
    bracket.currentRound = next;
    bracket.matchups.push(...buildNextRound(next, bracket, state));
    // a round has passed for everybody, hurt or not
    healOneWeek(state);
  }
  return played;
}

function humanTeamsOf(state: LeagueState): Set<string> {
  return new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
}
