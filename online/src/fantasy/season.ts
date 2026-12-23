/**
 * Weekly fantasy results from committed inputs: lineups, lock snapshots and per-week statistics.
 *
 * Pure and idempotent: the same inputs always produce the same numbers, so there is no "score once" state
 * to duplicate across retries, reconnects, restarts or server processes. Nothing is accumulated anywhere; a
 * week's score is recomputed from the immutable stored rows each time it is read.
 *
 * Corrections policy: committed NFL results are final in this game, and statistics rows are written once per
 * (league, week, player) with ON CONFLICT DO NOTHING, so a replayed snapshot cannot change a score. The only way a
 * stored statistic changes is `reconcileBlock` (store.ts): commissioner-only, re-derived from the committed block's
 * checkpoint journal, audited in `fantasy_corrections`, and it bumps the block's revision. Every score and the
 * standings follow automatically because none of them are stored.
 */
import { resolveWeek, type LockSnapshot, type SlotOutcome } from "./lineup.js";
import type { Lineup } from "./rules.js";
import { scoreLine, type FantasyStatLine, type PlayerScore } from "./scoring.js";
import type { Matchup, WeekResult } from "./schedule.js";

export interface BlockInput {
  first: number;
  last: number;
  snapshot: LockSnapshot;
  statsOk: boolean;
}

export interface SlotScore extends SlotOutcome {
  score: PlayerScore | null;
}

export interface TeamWeek {
  slot: number;
  hundredths: number;
  slots: SlotScore[];
}

export interface MatchupResult {
  week: number;
  home: TeamWeek;
  away: TeamWeek;
}

export interface SeasonInputs {
  schedule: readonly Matchup[];
  /** fantasy team slot -> team id */
  teamIdOfSlot: ReadonlyMap<number, string>;
  /** `${teamId}|${blockFirst}` -> lineup */
  lineups: ReadonlyMap<string, Lineup>;
  blocks: readonly BlockInput[];
  /** week -> player id -> stat line */
  stats: ReadonlyMap<number, ReadonlyMap<string, FantasyStatLine>>;
  positionOf: ReadonlyMap<string, string>;
}

export function lineupKey(teamId: string, blockFirst: number): string {
  return `${teamId}|${blockFirst}`;
}

export function scoreTeamWeek(inputs: SeasonInputs, slot: number, week: number): TeamWeek | null {
  const block = inputs.blocks.find((b) => week >= b.first && week <= b.last);
  if (!block || !block.statsOk) return null;
  const teamId = inputs.teamIdOfSlot.get(slot);
  const lineup = teamId ? inputs.lineups.get(lineupKey(teamId, block.first)) : undefined;
  if (!lineup) return null;
  const weekStats = inputs.stats.get(week);
  const outcomes = resolveWeek(lineup, inputs.positionOf, block.snapshot, week);
  let total = 0;
  const slots: SlotScore[] = outcomes.map((o) => {
    if (!o.playerId) return { ...o, score: null };
    const score = scoreLine(weekStats?.get(o.playerId));
    total += score.hundredths;
    return { ...o, score };
  });
  return { slot, hundredths: total, slots };
}

/** Every matchup that can be scored, for weeks up to and including `throughWeek` (the viewer's reveal point). */
export function scoreSeason(inputs: SeasonInputs, throughWeek: number): { results: MatchupResult[]; weekResults: WeekResult[] } {
  const results: MatchupResult[] = [];
  const weekResults: WeekResult[] = [];
  for (const m of inputs.schedule) {
    if (m.week > throughWeek) continue;
    const home = scoreTeamWeek(inputs, m.home, m.week);
    const away = scoreTeamWeek(inputs, m.away, m.week);
    if (!home || !away) continue;
    results.push({ week: m.week, home, away });
    weekResults.push({ week: m.week, home: m.home, away: m.away, homeScore: home.hundredths, awayScore: away.hundredths });
  }
  return { results, weekResults };
}
