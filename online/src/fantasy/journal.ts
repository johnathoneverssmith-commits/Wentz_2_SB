/**
 * The fantasy checkpoint journal: what fantasy needs from ONE regular-season block, captured by `simulateBlock`
 * (online/src/blocks.ts) at the moment that block is played, and written into the league document in the same
 * transaction as the block's games.
 *
 * Why it exists (three reported defects, one mechanism):
 *  - A transaction can play several blocks. `state.statLedger` is cleared at each block's start, so only the last
 *    block's statistics survive to the commit hook. The journal is appended per block, so none is lost.
 *  - The fantasy commit hook runs in a SAVEPOINT, so its failure must not fail the NFL commit. The journal is part of
 *    the NFL document itself, so it lands atomically with the games whatever the hook does; a later recovery
 *    (`processCheckpoints`) rebuilds exactly what the hook would have written, from the journal alone.
 *  - Name-keyed attribution (`playerLinesFrom` aggregates by name): two players of one team who share a name cannot be
 *    told apart in a box score. They are listed in `ambiguous`; fantasy treats them as unavailable at lock and never
 *    awards their statistics to either.
 *
 * Everything here is a fact of the checkpoint: rosters and the injury report AT THE START of the block, and the
 * statistics the block produced. It reads no later lineup, injury or result. It draws no random numbers and does not
 * touch any simulation input, so the games are identical with or without it. It is written only when fantasy is
 * switched on (`state.fantasyFootball`), so a league that never uses it carries nothing.
 *
 * It holds unrevealed results, exactly as `statLedger` does, so the league view strips it (online/src/index.ts).
 */
import type { LeagueState } from "@/domain";

import { FANTASY_POSITIONS } from "./rules.js";
import { pickSupported, type FantasyStatLine } from "./scoring.js";

export interface BlockJournal {
  v: 1;
  season: number;
  first: number;
  last: number;
  /** the injury report was recorded for this block's start (otherwise nobody is treated as out) */
  injuriesKnown: boolean;
  /** fantasy-position player -> NFL team at the start of the block */
  teamOf: Record<string, string>;
  /** players listed out at the start of the block -> projected weeks */
  out: Record<string, number>;
  /** players whose name is shared by a teammate: their statistics cannot be attributed */
  ambiguous: string[];
  /** week -> player id -> the supported statistics (zeros omitted) */
  stats: Record<string, Record<string, FantasyStatLine>>;
  /** weeks of the block that have at least one statistic line */
  weeks: number[];
}

export interface FantasyJournal {
  season: number;
  blocks: Record<string, BlockJournal>;
}

type Doc = LeagueState & { fantasyFootball?: { season: number }; fantasyJournal?: FantasyJournal };

const onRoster = (p: { retired?: boolean; free_agent?: boolean; nfl_team?: string | null }): p is { nfl_team: string } =>
  !p.retired && !p.free_agent && !!p.nfl_team && !p.nfl_team.startsWith("PS:");

/** Players whose full name is shared by another player of the same NFL team (any position). */
export function ambiguousPlayerIds(state: Pick<LeagueState, "players">): Set<string> {
  const seen = new Map<string, string[]>();
  for (const p of Object.values(state.players)) {
    if (!onRoster(p)) continue;
    const key = `${p.nfl_team}|${p.name}`;
    (seen.get(key) ?? seen.set(key, []).get(key)!).push(p.id);
  }
  const out = new Set<string>();
  for (const ids of seen.values()) if (ids.length > 1) for (const id of ids) out.add(id);
  return out;
}

/** Removes the journal from a document bound for a client. It holds results nobody may have watched yet. */
export function stripFantasyJournal(state: LeagueState): void {
  delete (state as Doc).fantasyJournal;
}

export const journalOf = (state: LeagueState): FantasyJournal | null => (state as Doc).fantasyJournal ?? null;
export const fantasyOn = (state: LeagueState): boolean => !!(state as Doc).fantasyFootball;

/** Called by `simulateBlock` after a regular-season block has been played. A no-op unless fantasy is on. */
export function recordCheckpoint(state: LeagueState, first: number, last: number): void {
  const doc = state as Doc;
  if (!doc.fantasyFootball) return;
  const j = (doc.fantasyJournal?.season === state.season ? doc.fantasyJournal : (doc.fantasyJournal = { season: state.season, blocks: {} }))!;
  const ambiguous = ambiguousPlayerIds(state);
  const teamOf: Record<string, string> = {};
  for (const p of Object.values(state.players)) {
    if (onRoster(p) && (FANTASY_POSITIONS as readonly string[]).includes(p.position)) teamOf[p.id] = p.nfl_team;
  }
  const ledger = state.injuryLedger;
  const injuriesKnown = !!ledger && ledger.phase === "REG" && ledger.fromWeek === first;
  const out: Record<string, number> = {};
  if (injuriesKnown) {
    for (const id of Object.keys(teamOf)) {
      const st = ledger!.start[id]?.status;
      if (st && st.status === "out") out[id] = Math.max(1, st.weeks_out_est?.[1] ?? 1);
    }
  }
  const stats: BlockJournal["stats"] = {};
  const weeks: number[] = [];
  for (const [wk, lines] of Object.entries(state.statLedger ?? {})) {
    const w = Number(wk);
    if (w < first || w > last) continue;
    weeks.push(w);
    const row: Record<string, FantasyStatLine> = {};
    for (const [pid, line] of Object.entries(lines)) {
      if (!teamOf[pid] || ambiguous.has(pid)) continue; // an ambiguous player's line is withheld, never guessed
      const s = pickSupported(line as unknown as Record<string, unknown>);
      if (Object.keys(s).length) row[pid] = s;
    }
    stats[wk] = row;
  }
  j.blocks[String(first)] = {
    v: 1,
    season: state.season,
    first,
    last,
    injuriesKnown,
    teamOf,
    out,
    ambiguous: [...ambiguous].filter((id) => teamOf[id]).sort(),
    stats,
    weeks: weeks.sort((a, b) => a - b),
  };
}
