/**
 * Fantasy football (prototype): the rules, as pure functions.
 *
 * Nothing here touches the database, the league document or the football
 * engine. The fantasy game is a read-only observer of NFL results (see
 * `docs/fantasy_football.md`): it never decides who plays, and nothing it
 * does can reach a simulation.
 */

export type FantasyPos = "QB" | "RB" | "WR" | "TE";
export const FANTASY_POSITIONS: readonly FantasyPos[] = ["QB", "RB", "WR", "TE"];

export const FANTASY_TEAMS = 10;
export const MAX_HUMANS = 10;
export const BENCH_SIZE = 5;

/** The seven starting slots, in the order they are shown and scored. */
export const STARTER_SLOTS = ["QB", "RB1", "RB2", "WR1", "WR2", "TE", "FLEX"] as const;
export type StarterSlot = (typeof STARTER_SLOTS)[number];
export const ROSTER_SIZE = STARTER_SLOTS.length + BENCH_SIZE; // 12

/** Which positions may fill a slot. FLEX is RB/WR/TE only: never a QB, never a kicker or defence. */
export function slotAccepts(slot: StarterSlot, pos: string): boolean {
  switch (slot) {
    case "QB":
      return pos === "QB";
    case "RB1":
    case "RB2":
      return pos === "RB";
    case "WR1":
    case "WR2":
      return pos === "WR";
    case "TE":
      return pos === "TE";
    case "FLEX":
      return pos === "RB" || pos === "WR" || pos === "TE";
  }
}

/** Fewest players a roster needs at each position to be able to field every non-FLEX slot. */
export const MIN_AT: Record<FantasyPos, number> = { QB: 1, RB: 2, WR: 2, TE: 1 };
/** Most a roster may hold, so one manager cannot hoard a position out of the pool. */
export const MAX_AT: Record<FantasyPos, number> = { QB: 3, RB: 6, WR: 6, TE: 3 };

export function isFantasyPos(p: string): p is FantasyPos {
  return p === "QB" || p === "RB" || p === "WR" || p === "TE";
}

export type PosCounts = Record<FantasyPos, number>;
export const emptyCounts = (): PosCounts => ({ QB: 0, RB: 0, WR: 0, TE: 0 });

export function countsOf(positions: readonly string[]): PosCounts {
  const c = emptyCounts();
  for (const p of positions) if (isFantasyPos(p)) c[p]++;
  return c;
}

/**
 * How many more picks a roster still *must* spend to be able to field a full lineup:
 * the shortfall at each position plus one more RB/WR/TE for FLEX when the three of
 * them together do not yet cover 2 RB + 2 WR + 1 TE + 1 FLEX.
 */
export function mustStillDraft(counts: PosCounts): number {
  let need = 0;
  for (const p of FANTASY_POSITIONS) need += Math.max(0, MIN_AT[p] - counts[p]);
  const skill = Math.max(counts.RB, MIN_AT.RB) + Math.max(counts.WR, MIN_AT.WR) + Math.max(counts.TE, MIN_AT.TE);
  const flexCovered = skill - (MIN_AT.RB + MIN_AT.WR + MIN_AT.TE) >= 1;
  return need + (flexCovered ? 0 : 1);
}

/**
 * Whether drafting `pos` leaves this roster able to finish "complete and positionally usable".
 * `picksHeld` is how many players it already has; the roster ends at ROSTER_SIZE.
 */
export function pickIsLegal(counts: PosCounts, picksHeld: number, pos: string): { ok: true } | { ok: false; reason: string } {
  if (!isFantasyPos(pos)) return { ok: false, reason: `${pos} is not a fantasy position (QB, RB, WR, TE only).` };
  if (picksHeld >= ROSTER_SIZE) return { ok: false, reason: "That roster is already full." };
  if (counts[pos] >= MAX_AT[pos]) return { ok: false, reason: `A roster holds at most ${MAX_AT[pos]} ${pos}s.` };
  const after = { ...counts, [pos]: counts[pos] + 1 } as PosCounts;
  const left = ROSTER_SIZE - picksHeld - 1;
  if (mustStillDraft(after) > left) {
    return { ok: false, reason: `That pick would leave too few picks to fill a lineup (2 RB, 2 WR, 1 QB, 1 TE and a FLEX).` };
  }
  return { ok: true };
}

/** What a manager still needs, for the draft board. */
export function rosterNeeds(counts: PosCounts, picksHeld: number): { position: FantasyPos | "FLEX"; need: number }[] {
  const out: { position: FantasyPos | "FLEX"; need: number }[] = [];
  for (const p of FANTASY_POSITIONS) if (counts[p] < MIN_AT[p]) out.push({ position: p, need: MIN_AT[p] - counts[p] });
  const skill = Math.max(counts.RB, MIN_AT.RB) + Math.max(counts.WR, MIN_AT.WR) + Math.max(counts.TE, MIN_AT.TE);
  if (skill - (MIN_AT.RB + MIN_AT.WR + MIN_AT.TE) < 1) out.push({ position: "FLEX", need: 1 });
  void picksHeld;
  return out;
}

/** Snake order: round 1 forward, round 2 reversed, ... Returns the team slot (0-based) picking at overall pick `n` (0-based). */
export function snakeSlot(overallPick: number, teams = FANTASY_TEAMS): { round: number; slot: number } {
  const round = Math.floor(overallPick / teams);
  const i = overallPick % teams;
  return { round: round + 1, slot: round % 2 === 0 ? i : teams - 1 - i };
}

export const TOTAL_PICKS = FANTASY_TEAMS * ROSTER_SIZE; // 120, for the full ten-team competition
/** The picks of a draft with `teams` fantasy teams. */
export const totalPicks = (teams: number): number => teams * ROSTER_SIZE;
/** The fewest fantasy teams a competition can have: 4 (a four-team humans-only league). */
export const MIN_FANTASY_TEAMS = 4;

// ---------------------------------------------------------------------------------------------
// seeded randomness (for draft order and for AI preference noise)

/** FNV-1a over a string: the repository's usual cheap, dependency-free seed. */
export function hashSeed(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A seeded shuffle that leaves its input alone. */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const r = rng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// lineups

export interface Lineup {
  /** slot -> player id */
  starters: Partial<Record<StarterSlot, string>>;
  /** bench player ids in substitution priority order: the first eligible one is used first */
  bench: string[];
}

/** A lineup is valid when every slot is filled by an eligible roster player, nobody is listed twice, and the bench is the rest. */
export function validateLineup(
  lineup: Lineup,
  roster: ReadonlyMap<string, FantasyPos | string>,
): { ok: true } | { ok: false; reason: string } {
  const seen = new Set<string>();
  for (const slot of STARTER_SLOTS) {
    const id = lineup.starters[slot];
    if (!id) return { ok: false, reason: `The ${slot} slot is empty.` };
    const pos = roster.get(id);
    if (!pos) return { ok: false, reason: `That player is not on your fantasy roster (${slot}).` };
    if (!slotAccepts(slot, pos)) return { ok: false, reason: `A ${pos} cannot start at ${slot}.` };
    if (seen.has(id)) return { ok: false, reason: "A player can only appear once in a lineup." };
    seen.add(id);
  }
  for (const id of lineup.bench) {
    if (!roster.has(id)) return { ok: false, reason: "A bench player is not on your fantasy roster." };
    if (seen.has(id)) return { ok: false, reason: "A player can only appear once in a lineup." };
    seen.add(id);
  }
  if (seen.size !== roster.size) return { ok: false, reason: `Every rostered player must be a starter or on the bench (${roster.size} expected).` };
  return { ok: true };
}
