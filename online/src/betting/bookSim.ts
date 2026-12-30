/**
 * The book's own replays of the next week of games: the engine itself, on a PUBLIC copy of the league, with the book's own dice.
 *
 * One replay is the press that will play the block (stage advance, so the checkpoint's random events are drawn afresh) followed
 * by the engine's block simulation of the window's FIRST week only. It is the game's own code, so a replay is a real game;
 * only the first week is played, so no earlier result of the block has to be assumed.
 *
 * What the copy does not carry, because no other GM may see it or the owner has not said odds may reflect it: game plans, depth
 * charts, draft stars, unanswered trade offers, sealed bids, the hooded figure's unrevealed bargains. Every team is played with
 * its public default. The league's secret is never given to it.
 */
import { createHmac } from "node:crypto";

import type { LeagueState } from "@/domain";
import { redactHoodedFigureFor } from "@/state/hoodedFigure.ts";

import { simulateBlock } from "../blocks.js";
import { takeBlockJobs, takeStartedBlocks, withBlocksDeferred } from "../blockJobs.js";
import { withHiddenDraws } from "../hiddenDraws.js";
import { advanceStage } from "../phases.js";

/** A team's plan, depth chart and other private choices replaced by the public default. The argument is not changed. */
export function publicCopy(state: LeagueState): LeagueState {
  const s = structuredClone(state);
  delete s.gamePlans;
  s.depthChart = {};
  delete s.draftTargets;
  if (s.draft) s.draft = { ...s.draft, targetsByGm: {} };
  s.trades = s.trades.filter((t) => t.status !== "offered");
  for (const fa of [s.freeAgency, s.coachingHire]) if (fa) for (const id of Object.keys(fa.bids)) fa.bids[id] = [];
  redactHoodedFigureFor(s, null);
  s.pause = null;
  return s;
}

/** The dice of replay `i`: independent of the league's secret and of every other replay. */
export const bookKey = (secret: Buffer, i: number): Buffer => createHmac("sha256", secret).update(`book|${i}`).digest();

/** The stages a window's lines can be worked out in: the next press from here (after at most a few) plays the block. */
export const BOOK_STAGES: ReadonlySet<string> = new Set(["preseason", "leagueDevelopments", "regularSeason", "midseasonDepthChart"]);

export interface BookGame {
  /** `week:HOME:AWAY` */
  game: string;
  home: number;
  away: number;
}

export interface BookReplayInput {
  text: string;
  week: number;
  /** the replay's dice, hex */
  key: string;
  /** play only these games of the week (a book whose other games already have their samples) */
  only?: readonly string[];
}

/**
 * One replay of the first week of the block that starts at `week`, from the text of a public copy.
 * Throws if the league's next presses do not open that block.
 */
export function replayWeek(publicText: string, week: number, key: Buffer, only?: readonly string[]): BookGame[] {
  const s = JSON.parse(publicText) as LeagueState;
  return withHiddenDraws(key, () =>
    withBlocksDeferred(() => {
      let opened = false;
      for (let i = 0; i < 4 && !opened; i++) {
        for (const g of s.gms) s.readiness[g.id] = true;
        advanceStage(s);
        takeStartedBlocks(s);
        opened = takeBlockJobs(s).some((j) => j.kind === "block" && j.phase === "REG" && j.from === week);
      }
      if (!opened) throw new Error(`the book could not open the block at week ${week}`);
      // a game's dice come from its own identity, so leaving others out changes nothing about the ones played
      if (only) s.schedule = s.schedule.filter((g) => g.phase !== "REG" || g.week !== week || only.includes(`${g.week}:${g.homeTeam}:${g.awayTeam}`));
      simulateBlock(s, "REG", week, week, { from: week, to: week + 1 });
      return s.games
        .filter((g) => g.phase === "REG" && g.week === week)
        .map((g) => ({ game: `${g.week}:${g.homeTeam}:${g.awayTeam}`, home: g.homeScore, away: g.awayScore }));
    }),
  );
}
