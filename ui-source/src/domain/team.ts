export type Conference = "AFC" | "NFC";
export type DivisionName = "North" | "South" | "East" | "West";

export interface TeamMeta {
  /** Stable team code, e.g. "CLE". */
  code: string;
  city: string;
  name: string;
  abbr: string;
  /**
   * What to call this team on screen.
   *
   * The city, except for the four teams that share one: two "New York" rows
   * in a league table are two rows a reader cannot tell apart, and the same
   * went for the Chargers and the Rams. Those four carry the nickname —
   * "N.Y. Giants", "L.A. Rams" — which is what a real standings page does.
   */
  label: string;
  /** Primary brand color (hex). Used for badges/chips everywhere. */
  color: string;
  /** Text color that reads on `color` (for badges). */
  onColor: string;
  /**
   * Optional lighter official secondary color, used as the UI accent (--team)
   * when this team is controlled and its primary is too dark to read on the
   * dark theme (Raiders black, Texans navy, …). Falls back to `color`.
   */
  accent?: string;
  /** Text color that reads on `accent`. */
  onAccent?: string;
  conference: Conference;
  division: DivisionName;
}

export type ControlledBy = { kind: "human"; gmId: string } | { kind: "ai" };

export interface TeamState {
  code: string;
  controlledBy: ControlledBy;
  wins: number;
  losses: number;
  ties: number;
  pointsFor: number;
  pointsAgainst: number;
  /** Ranks are 1-based; 0 means "not yet computed". */
  divisionRank: number;
  conferenceRank: number;
  leagueRank: number;
  /**
   * `overall` / `offense` / `defense` / `specialTeams` are the **starting
   * lineup** ratings — the number that drives the sim and is shown as "Team
   * overall". `roster*` are the whole-53 averages.
   */
  ratings: {
    overall: number;
    offense: number;
    defense: number;
    specialTeams: number;
    overallRank: number;
    offenseRank: number;
    defenseRank: number;
    specialTeamsRank: number;
    rosterOverall: number;
    rosterOverallRank: number;
    /**
     * The unrounded projected strength the integer fields above are rounded
     * from (`projectedStrengths`). Ranks are decided on these, so two teams
     * that round to the same OVR still rank apart. Absent on an older save.
     */
    exact?: { overall: number; offense: number; defense: number };
  };
  /** $M, matching Contract/Coach contract fields (contractValueFor's "$M/year"
   *  convention) — not CLAUDE.md's general "whole dollars" rule, which this
   *  corner of the data model predates. `used` is recomputed by
   *  recomputeTeamRatings from the current roster's contracts plus `dead`;
   *  coaching salaries are *not* a charge against it, as in the real NFL cap.
   *  `dead` is this league year's money for nobody on the roster — release
   *  penalties and a Hooded Figure payment — cleared when contracts expire. */
  cap: {
    total: number;
    used: number;
    dead: number;
    /** Guaranteed money still owed after a release that outlives the season: [next league year, the year after, ...].
     *  Rolled into `dead` one slot a year when contracts expire (`expireContracts`), so it lands exactly once. */
    deadLater?: number[];
  };
  /** Postseason only. 1–7, or 0 if not seeded. */
  playoffSeed: number;
  /** Rolling playoff-odds percentage (0–100), recomputed as the season runs. */
  playoffOdds: number;
}

export function record(t: Pick<TeamState, "wins" | "losses" | "ties">): string {
  return t.ties > 0 ? `${t.wins}-${t.losses}-${t.ties}` : `${t.wins}-${t.losses}`;
}

export function winPct(t: Pick<TeamState, "wins" | "losses" | "ties">): number {
  const g = t.wins + t.losses + t.ties;
  return g === 0 ? 0 : (t.wins + 0.5 * t.ties) / g;
}
