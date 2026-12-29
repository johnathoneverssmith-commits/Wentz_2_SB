import type { Highlight } from "../../../../src/engine/highlights.js";
import type { Step } from "./Gamecast";

/**
 * Which plays a "key plays" replay stops at: every score, every turnover, the moments the recap ranks as having moved
 * the game, and the last play, so the replay always reaches its final. Positions are 1-based, as the replay counts them.
 */
export type ReplayMode = "key" | "every";

const KEY = "fs.replayMode";

/** Key plays until this viewer has chosen otherwise. */
export function readReplayMode(): ReplayMode {
  try {
    return localStorage.getItem(KEY) === "every" ? "every" : "key";
  } catch {
    return "key";
  }
}

export function saveReplayMode(mode: ReplayMode): void {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    /* a private window: it holds for this game */
  }
}

export function keyStops(steps: readonly Step[], driveStart: readonly number[], highlights: readonly Pick<Highlight, "drive" | "play">[]): number[] {
  const stops = new Set(highlights.map((h) => (driveStart[h.drive] ?? 0) + h.play + 2));
  let [home, away] = [0, 0];
  steps.forEach((st, i) => {
    if (st.type !== "play") return;
    const { p } = st;
    const after = p.scoreAfter;
    const scored = after ? after[0] !== home || after[1] !== away : p.touchdown || (p.call === "field_goal" && p.outcome === "made");
    if (after) [home, away] = after;
    if (scored || p.turnover || p.outcome === "interception" || p.outcome === "return_td") stops.add(i + 1);
  });
  if (steps.length > 0) stops.add(steps.length);
  return [...stops].filter((n) => n >= 1 && n <= steps.length).sort((a, b) => a - b);
}
