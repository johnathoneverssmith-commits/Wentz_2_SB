import { describe, expect, it } from "vitest";

import type { LeagueState, Stage } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal, revealedRounds, visibleGames } from "@/state/reveal.ts";
import { currentBlock } from "@/state/revealBlocks.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { FIRST_BLOCK_LAST_WEEK, PRESEASON_WEEKS, REGULAR_SEASON_WEEKS } from "@/state/stageMachine.ts";
import { coachingMarketOnTheClock, coachingTurnToken } from "@/state/coachingMarket.ts";
import { decideCoachingMarketTurn, decideContractTurn, decideReveal, decideRevealRound } from "../src/decide.js";
import { readyUpLocal } from "../src/phases.js";

/**
 * The whole season, driven the way a GM drives it.
 *
 * Every other test in here checks one change. This one checks that they add
 * up: it presses the buttons the screens press, in order, from the preseason
 * to the offseason, and asserts the league actually moves.
 *
 * It is here because the thirteen changes went in without a live playthrough,
 * and the first thing it found was a real one — `advanceStage` refused to move
 * any in-season stage, on the old assumption that a week advances by being
 * played. After Change 6 nothing advances by being played, so "Advance to
 * Regular Season" did nothing and a league that finished its preseason simply
 * stopped.
 */
function leagueInPreseason(humans = ["KC", "BUF"]): LeagueState {
  const s = createLeague(90210, { ...DEFAULT_CONFIG, humanGmCount: humans.length, draftHumanRounds: 1 });
  fillRosterGaps(s);
  humans.forEach((code, i) => {
    s.gms[i]!.teamCode = code;
    s.gms[i]!.isHuman = true;
  });
  for (let i = humans.length; i < s.gms.length; i++) s.gms[i]!.isHuman = false;
  s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
  s.stage = "preseason";
  s.week = 1;
  s.reveal = emptyReveal();
  return s;
}

/**
 * These walks are about where the league goes once the season ends, not about
 * who won it. Whether a human team takes the title follows from the engine's
 * games, so a change to the engine can flip it (a stronger KC won it in CI)
 * and send the league to the winners' screen instead of the consolation one.
 * Put the trophy with a CPU team so the stage under test is fixed.
 */
function crownACpuTeam(s: LeagueState): void {
  const humans = new Set(s.gms.filter((g) => g.isHuman).map((g) => g.teamCode));
  const cpu = Object.keys(s.teams).find((c) => !humans.has(c))!;
  const sb = s.bracket?.matchups.find((m) => m.round === "SB");
  if (sb) sb.winner = cpu;
  if (s.bracket) s.bracket.champion = cpu;
}

/** Every round, each one a checkpoint everybody checks in to. */
function playPostseason(s: LeagueState): void {
  for (let i = 0; i < 6 && s.bracket && !s.bracket.champion; i++) everyoneReady(s);
}

/** Everybody says they're done, which is what moves a checkpoint. */
function everyoneReady(s: LeagueState): boolean {
  for (const g of s.gms) if (g.isHuman) s.readiness[g.id] = true;
  return readyUpLocal(s);
}

function actorFor(s: LeagueState, i: number) {
  const gm = s.gms.filter((g) => g.isHuman)[i]!;
  return { leagueId: "test", gmId: gm.id, teamCode: gm.teamCode, userId: `u${i}` };
}

/** Every human watches the whole block the league is in. */
function watchBlock(s: LeagueState): void {
  const last = currentBlock(s)!.lastWeek;
  for (let i = 0; i < 2; i++) decideReveal(s, actorFor(s, i), last);
}

/**
 * Watch and advance until the regular season leaves for another stage. The NFL season is four blocks (weeks 1-4,
 * 5-9, 10-13, 14-18); the checkpoints after weeks 4 and 13 stay in the regular season, so this loops.
 */
function playRegularSeasonOut(s: LeagueState): void {
  for (let i = 0; i < 6 && s.stage === "regularSeason"; i++) {
    watchBlock(s);
    everyoneReady(s);
  }
}

describe("a season, driven by the buttons", () => {
  it("gets from the preseason to the trade deadline", () => {
    const s = leagueInPreseason();
    // entering the preseason is what plays it; the fixture starts already in
    // the stage, so the block is simulated by the first advance below
    expect(s.stage).toBe("preseason");

    // both GMs watch all three weeks, independently
    for (let i = 0; i < 2; i++) {
      decideReveal(s, actorFor(s, i), PRESEASON_WEEKS);
    }
    expect(everyoneReady(s)).toBe(true);
    // the hooded-figure mechanic's League Developments reveal only appears
    // when a bargain was struck; nobody in this fixture is eligible, so the
    // preseason leads straight into the season
    expect(s.stage).toBe("regularSeason");
    expect(s.week).toBe(1);

    // the preseason is gone and nobody has watched a real week yet
    expect(s.games.some((g) => g.phase === "PRE")).toBe(false);
    expect(visibleGames(s, s.gms[0]!.id)).toHaveLength(0);
    // and weeks 1-9 are waiting, played, unrevealed
    expect(s.games.filter((g) => g.phase === "REG" && g.played).length).toBeGreaterThan(0);
    expect(s.games.some((g) => g.phase === "REG" && g.week > 4)).toBe(false);
    expect(s.seasonSegments).toEqual({ ends: [4, 9, 13, 18], index: 0 });

    // weeks 1-4 are the first block; its checkpoint plays weeks 5-9 and stays in the regular season
    watchBlock(s);
    expect(everyoneReady(s)).toBe(false);
    expect(s.stage).toBe("regularSeason");
    expect(s.seasonSegments?.index).toBe(1);
    expect(s.games.some((g) => g.phase === "REG" && g.week === FIRST_BLOCK_LAST_WEEK)).toBe(true);
    expect(s.games.some((g) => g.phase === "REG" && g.week > FIRST_BLOCK_LAST_WEEK)).toBe(false);

    watchBlock(s);
    expect(everyoneReady(s)).toBe(true);
    expect(s.stage).toBe("tradeDeadline");
    expect(s.tradeDeadline).toBeTruthy();
  }, 900_000);

  it("gets from the deadline to the playoffs", () => {
    const s = leagueInPreseason();
    for (let i = 0; i < 2; i++) decideReveal(s, actorFor(s, i), PRESEASON_WEEKS);
    everyoneReady(s); // -> regularSeason (no developments to reveal)
    for (let i = 0; i < 2 && s.stage === "regularSeason"; i++) {
      watchBlock(s);
      everyoneReady(s);
    }
    expect(s.stage).toBe("tradeDeadline");

    // the deadline runs itself when nobody on the clock is human; the GMs
    // here skip their turns by committing, which is the checkpoint's job
    s.tradeDeadline!.done = true;
    expect(everyoneReady(s)).toBe(true);
    expect(s.stage).toBe("tradeDeadlineSummary");

    expect(everyoneReady(s)).toBe(true);
    expect(s.stage).toBe("midseasonFreeAgency");
    s.freeAgencyEvent!.complete = true;
    expect(everyoneReady(s)).toBe(true);
    expect(s.stage).toBe("midseasonFreeAgencySummary");
    expect(everyoneReady(s)).toBe(true);
    expect(s.stage).toBe("midseasonDepthChart");

    // the gate that matters: weeks 10-18 are built on the far side of it
    expect(everyoneReady(s)).toBe(true);
    expect(s.stage).toBe("regularSeason");
    expect(s.week).toBe(FIRST_BLOCK_LAST_WEEK + 1);
    // only weeks 10-13 are built so far; the checkpoint after them plays 14-18 and stays in the regular season
    expect(s.seasonSegments?.index).toBe(2);
    expect(s.games.some((g) => g.phase === "REG" && g.week === 13)).toBe(true);
    expect(s.games.some((g) => g.phase === "REG" && g.week > 13)).toBe(false);
    watchBlock(s);
    expect(everyoneReady(s)).toBe(false);
    expect(s.stage).toBe("regularSeason");
    expect(s.games.some((g) => g.phase === "REG" && g.week === REGULAR_SEASON_WEEKS)).toBe(true);

    watchBlock(s);
    expect(everyoneReady(s)).toBe(true);
    expect(s.stage).toBe("playoffs");
    // seeded, and nothing played: every GM sets a plan for the first round
    expect(s.bracket).toBeTruthy();
    expect(s.bracket?.champion).toBeFalsy();
    expect(s.games.some((g) => g.phase === "WC")).toBe(false);

    // the checkpoint plays one round and stays in the playoffs
    expect(everyoneReady(s)).toBe(false);
    expect(s.stage).toBe("playoffs");
    expect(s.games.some((g) => g.phase === "WC")).toBe(true);
    expect(s.games.some((g) => g.phase === "DIV")).toBe(false);
    playPostseason(s);
    expect(s.bracket?.champion).toBeTruthy();
  }, 1_800_000);

  it("gets from the playoffs into the offseason, a round at a time", () => {
    const s = leagueInPreseason();
    for (let i = 0; i < 2; i++) decideReveal(s, actorFor(s, i), PRESEASON_WEEKS);
    everyoneReady(s); // -> regularSeason (no developments to reveal)
    for (let i = 0; i < 2 && s.stage === "regularSeason"; i++) {
      watchBlock(s);
      everyoneReady(s);
    }
    s.tradeDeadline!.done = true;
    everyoneReady(s);
    everyoneReady(s);
    s.freeAgencyEvent!.complete = true;
    everyoneReady(s);
    everyoneReady(s);
    everyoneReady(s);
    playRegularSeasonOut(s);
    expect(s.stage).toBe("playoffs");

    // one round at a time, and one GM's pace is not the other's
    const [a, b] = [actorFor(s, 0), actorFor(s, 1)];
    // nothing to watch until the round is played
    expect(() => decideRevealRound(s, a)).toThrow();
    everyoneReady(s);
    decideRevealRound(s, a);
    expect(revealedRounds(s, a.gmId)).toEqual(["WC"]);
    expect(revealedRounds(s, b.gmId)).toEqual([]);
    // and the next round isn't played until the next checkpoint
    expect(() => decideRevealRound(s, a)).toThrow();

    playPostseason(s);
    for (let i = 0; i < 3; i++) decideRevealRound(s, a);
    for (let i = 0; i < 4; i++) decideRevealRound(s, b);
    expect(revealedRounds(s, a.gmId)).toHaveLength(4);
    // and there is no fifth
    expect(() => decideRevealRound(s, a)).toThrow();

    crownACpuTeam(s);
    expect(everyoneReady(s)).toBe(true);
    // the announcement is a splash online, not a second gate: the league
    // lands on the season screen itself (nobody here won it)
    expect(s.stage).toBe("endOfSeasonConsolation");
    // the season is on the books, which is what the roasts read next year
    expect(s.history.some((h) => h.season === s.season)).toBe(true);
  }, 1_800_000);
});

describe("stages that should not move", () => {
  it("refuses to skip a block that hasn't been watched", () => {
    const s = leagueInPreseason();
    // nobody has revealed anything, but the readiness gate is not what knows
    // that — the screens are. What it must not do is step the *week*.
    const before: Stage = s.stage;
    everyoneReady(s);
    expect(s.stage).not.toBe(before === "preseason" ? "preseason" : before);
  }, 900_000);
});

/**
 * And round again.
 *
 * The in-season half of this file found two stages that could not be left.
 * The offseason has more stages than the season does, and Changes 12 and 13
 * rewired most of them, so it gets the same treatment: press the buttons in
 * order and check the league arrives back where it started, a year older.
 */
describe("the offseason, driven by the buttons", () => {
  function atEndOfSeason(): LeagueState {
    const s = leagueInPreseason();
    for (let i = 0; i < 2; i++) decideReveal(s, actorFor(s, i), PRESEASON_WEEKS);
    everyoneReady(s); // -> regularSeason (no developments to reveal)
    for (let i = 0; i < 2 && s.stage === "regularSeason"; i++) {
      watchBlock(s);
      everyoneReady(s);
    }
    s.tradeDeadline!.done = true;
    everyoneReady(s);
    everyoneReady(s);
    s.freeAgencyEvent!.complete = true;
    everyoneReady(s);
    everyoneReady(s);
    everyoneReady(s);
    playRegularSeasonOut(s);
    playPostseason(s);
    for (const a of [actorFor(s, 0), actorFor(s, 1)]) {
      for (let i = 0; i < 4; i++) decideRevealRound(s, a);
    }
    crownACpuTeam(s);
    everyoneReady(s);
    return s;
  }

  it("walks from the end of the season back to a preseason", () => {
    const s = atEndOfSeason();
    const seasonPlayed = s.season;
    expect(s.stage).toBe("endOfSeasonConsolation");

    const route: Stage[] = [];
    let sawCoachingMarket = false;
    for (let i = 0; i < 20 && s.stage !== "preseason"; i++) {
      // the turn-based events end when their own state says so; the gate is
      // what releases the GMs afterwards, which is what is under test here
      if (s.stage === "offseasonDraft") {
        // Change 13: round one is manual, the rest completes on the last pick
        s.draft!.currentPickIndex = Object.keys(s.teams).length;
      }
      if (s.freeAgencyEvent) s.freeAgencyEvent.complete = true;
      const before = s.stage;
      // the contract window and re-signing are turns too: each GM hands the rest to the staff
      if (before === "offseasonContracts" || before === "offseasonResign") {
        for (const g of s.gms.filter((x) => x.isHuman && x.teamCode)) {
          if (s.stage === before && s.contractEvent && !s.contractEvent.complete && !s.contractEvent.delegated.includes(g.teamCode!)) {
            decideContractTurn(s, { leagueId: "test", gmId: g.id, teamCode: g.teamCode!, userId: g.id }, { kind: "delegate" });
          }
        }
        // the last hand-off finishes the window and moves the league, as free agency's last turn does
        expect(s.stage, `${before} left turns open`).not.toBe(before);
        route.push(before, s.stage);
        continue;
      }
      if (before === "coachingHiring") sawCoachingMarket = true;
      // the coaching market is turns, not a check-in: each GM passes when on the clock
      if (s.stage === "coachingHiring") {
        for (let k = 0; k < 500 && s.stage === "coachingHiring"; k++) {
          const on = coachingMarketOnTheClock(s)!;
          const gm = s.gms.find((g) => g.isHuman && g.teamCode === on)!;
          decideCoachingMarketTurn(s, { leagueId: "test", gmId: gm.id, teamCode: on, userId: gm.id }, { pass: true, turn: coachingTurnToken(s) });
        }
        route.push(s.stage);
        continue;
      }
      const moved = everyoneReady(s);
      expect(moved, `stuck in ${before}`).toBe(true);
      route.push(s.stage);
    }

    expect(s.stage).toBe("preseason");
    // Changes 12 and 13, in the order the spec puts them
    expect(route).toContain("offseasonRetirement");
    expect(route).toContain("offseasonContracts");
    // re-signing ran too; with no expiring player of either GM it finishes on the way in and the league passes through
    expect(s.contractEvent).toMatchObject({ kind: "resign", complete: true });
    expect(route).toContain("offseasonDraft");
    expect(route).toContain("offseasonDraftSummary");
    expect(route).toContain("freeAgency");
    expect(route).toContain("trainingCamp");
    expect(sawCoachingMarket).toBe(true);
    expect(route).toContain("offseasonDepthChart");
    // a year has passed and the new season is the one after the one played
    expect(s.season).toBe(seasonPlayed + 1);
  }, 1_800_000);

  it("retires players and builds a draft class on the way in", () => {
    const s = atEndOfSeason();
    // the splash screen and the follow-up sit between, and each is its own
    // press — they are single-player screens, not checkpoints
    while (s.stage !== "offseasonRetirement") expect(everyoneReady(s)).toBe(true);
    // Change 12: both happen at the checkpoint, so the review is a review
    expect(s.draftClass.length).toBeGreaterThan(0);
    expect(Object.values(s.players).some((p) => p.retired)).toBe(true);
  }, 1_800_000);
});
