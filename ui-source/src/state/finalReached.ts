import { useCallback, useState } from "react";

import type { LeagueState } from "@/domain";

import { viewerTeamCode } from "./selectors";

/**
 * Whether the viewer has reached the final of the game waiting on Game Day.
 *
 * Until they have, Game Day and the hub hold back what would give it away. It is about this person at this screen, not
 * the league, so it is kept with the tab and never in the save. Only one week is ever waiting, so one value is enough.
 */
const KEY = "nfl-sim-ui.finalReached";
let reached: string | null = null;

function read(): string | null {
  try {
    return sessionStorage.getItem(KEY) ?? reached;
  } catch {
    return reached; // storage turned off: remembered until the page is reloaded
  }
}

type Held = Pick<LeagueState, "seed" | "season" | "pendingGameDay" | "games" | "gms" | "viewerGmId">;

/** The viewer's own game in the waiting week, when it can be watched here; null on a bye, an older save, or online. */
export function waitingReplayKey(s: Held): string | null {
  const pending = s.pendingGameDay;
  const code = viewerTeamCode(s as LeagueState);
  if (!pending || !code) return null;
  const game = s.games.find((g) => pending.gameIds.includes(g.id) && (g.homeTeam === code || g.awayTeam === code) && g.broadcast);
  return game ? `${s.seed}:${s.season}:${game.id}` : null;
}

/** `waiting` while the week's results are held back; `reachFinal` when the replay ends, is skipped, or the results are asked for. */
export function useFinalReached(s: Held): { waiting: boolean; reachFinal: () => void } {
  const key = waitingReplayKey(s);
  const [, refresh] = useState(0);
  const reachFinal = useCallback(() => {
    if (!key || read() === key) return;
    reached = key;
    try {
      sessionStorage.setItem(KEY, key);
    } catch {
      /* kept in memory above */
    }
    refresh((n) => n + 1);
  }, [key]);
  return { waiting: key !== null && read() !== key, reachFinal };
}
