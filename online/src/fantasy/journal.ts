/**
 * The fantasy checkpoint journal: what fantasy needs from ONE regular-season block, captured by `simulateBlock`
 * (online/src/blocks.ts) at the moment that block is played, and persisted in FANTASY-OWNED storage (`fantasy_journal`)
 * by the same transaction that commits the block's games. It is never part of the NFL league document.
 *
 * How it travels without being in the document. `simulateBlock` runs in a worker thread, possibly several times in one
 * transaction (several blocks), and the statistics ledger it reads is cleared at the start of each regular-season block, so
 * the capture has to happen there. It leaves the block as a TRANSIENT key on the in-memory state (`fantasyCapture`), which
 * rides the worker's reply (and a prepared block's delta) like any other key. `withLeague` takes it off the state before the
 * document is serialised (`takeFantasyCapture`), so it is never stored, never fingerprinted, never sent to a client, and
 * writes it to `fantasy_journal` in the same transaction, only for a league that has switched fantasy on. Switching fantasy
 * on or off, writing the journal, editing a lineup or correcting a score therefore changes no key of the NFL document, so
 * none of it can unprepare a block (the prepared-block fingerprint covers every key of the document).
 *
 * Why it exists (three reported defects, one mechanism):
 *  - A transaction can play several blocks. `state.statLedger` is cleared at each block's start, so only the last
 *    block's statistics survive to the commit hook. The capture is per block, so none is lost.
 *  - The fantasy commit hook runs in a SAVEPOINT, so its failure must not fail the NFL commit. The journal row is written
 *    by the NFL transaction itself (not in the savepoint), so it lands atomically with the games whatever the hook does; a
 *    later recovery (`processCheckpoints`) rebuilds exactly what the hook would have written, from the journal alone.
 *  - Name-keyed attribution (`playerLinesFrom` aggregates by name): two players of one team who share a name cannot be
 *    told apart in a box score. They are listed in `ambiguous`; fantasy treats them as unavailable at lock and never
 *    awards their statistics to either.
 *
 * Everything here is a fact of the checkpoint: rosters and the injury report AT THE START of the block, and the
 * statistics the block produced. It reads no later lineup, injury or result. It draws no random numbers and does not
 * touch any simulation input, so the games are identical with or without it.
 *
 * The one coupling: if the journal row cannot be written for a league with fantasy on, the advance is refused and rolled
 * back (retry is safe), because losing a block's journal would lose its statistics for good.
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

type Doc = LeagueState & { fantasyCapture?: FantasyJournal };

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

/** Takes the transient capture off the state (so it is never serialised into the document). Null if no block was captured. */
export function takeFantasyCapture(state: LeagueState): FantasyJournal | null {
  const doc = state as Doc;
  const cap = doc.fantasyCapture ?? null;
  delete doc.fantasyCapture;
  return cap && Object.keys(cap.blocks).length ? cap : null;
}

/** The minimal handle `persistFantasyJournal` needs, so this file never imports the database module. */
export interface Queryable { query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }> }

/**
 * Writes the captured blocks for a league that has fantasy on (a `fantasy_leagues` row for this season), in the caller's
 * transaction and NOT in a savepoint. First write wins. A league without fantasy writes nothing.
 */
export async function persistFantasyJournal(c: Queryable, leagueId: string, cap: FantasyJournal): Promise<number> {
  let n = 0;
  for (const [first, entry] of Object.entries(cap.blocks)) {
    const r = await c.query(
      `INSERT INTO fantasy_journal (league_id, season, block_first, entry)
       SELECT $1, $2, $3, $4::jsonb WHERE EXISTS (SELECT 1 FROM fantasy_leagues WHERE league_id = $1 AND season = $2)
       ON CONFLICT DO NOTHING`,
      [leagueId, cap.season, Number(first), JSON.stringify(entry)],
    );
    n += r.rowCount ?? 0;
  }
  return n;
}

/** Called by `simulateBlock` after a regular-season block has been played. Cheap, and leaves the document alone (see the header). */
export function recordCheckpoint(state: LeagueState, first: number, last: number): void {
  const doc = state as Doc;
  const j = (doc.fantasyCapture?.season === state.season ? doc.fantasyCapture : (doc.fantasyCapture = { season: state.season, blocks: {} }))!;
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
