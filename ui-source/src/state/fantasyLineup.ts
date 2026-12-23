/**
 * Lineup editing for the fantasy-football screen, as pure functions (the screen only renders them).
 * Mirrors the server's eligibility (`online/src/fantasy/rules.ts`); the server re-validates every save.
 */
export const SLOT_ORDER = ["QB", "RB1", "RB2", "WR1", "WR2", "TE", "FLEX"] as const;
export const ACCEPTS: Record<string, string[]> = { QB: ["QB"], RB1: ["RB"], RB2: ["RB"], WR1: ["WR"], WR2: ["WR"], TE: ["TE"], FLEX: ["RB", "WR", "TE"] };

export interface EditableLineup {
  starters: Record<string, string>;
  bench: string[];
}

/** Put `id` in `slot`. Whoever was there takes the moved player's old place when that is legal, else goes to the bench. */
export function placeInSlot(l: EditableLineup, positionOf: ReadonlyMap<string, string>, slot: string, id: string): EditableLineup {
  const starters = { ...l.starters };
  const bench = [...l.bench];
  const displaced = starters[slot];
  const fromSlot = Object.keys(starters).find((k) => starters[k] === id);
  const fromBench = bench.indexOf(id);
  if (!ACCEPTS[slot]?.includes(positionOf.get(id) ?? "")) return l;
  starters[slot] = id;
  if (fromSlot && fromSlot !== slot) {
    if (displaced && ACCEPTS[fromSlot]!.includes(positionOf.get(displaced) ?? "")) starters[fromSlot] = displaced;
    else {
      delete starters[fromSlot];
      if (displaced) bench.push(displaced);
    }
  } else if (fromBench >= 0) {
    bench.splice(fromBench, 1);
    if (displaced) bench.splice(fromBench, 0, displaced);
  }
  return { starters, bench };
}

export function moveOnBench(l: EditableLineup, index: number, delta: -1 | 1): EditableLineup {
  const j = index + delta;
  if (j < 0 || j >= l.bench.length) return l;
  const bench = [...l.bench];
  [bench[index], bench[j]] = [bench[j]!, bench[index]!];
  return { ...l, bench };
}

export function isCompleteLineup(l: EditableLineup, rosterSize: number): boolean {
  return SLOT_ORDER.every((s) => !!l.starters[s]) && new Set([...Object.values(l.starters), ...l.bench]).size === rosterSize;
}
