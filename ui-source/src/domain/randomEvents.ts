/**
 * Random events: the shapes `state/randomEvents.ts` rolls, stores and applies.
 * Design: `docs/random_events_design.md`.
 *
 * Everything a roll decides is written down here once, at the checkpoint, so a
 * reload, a retry or a replay reads it back and never rolls again.
 */

/** How many events a league's teams get. `off` rolls nothing. */
export type EventFrequency = "off" | "low" | "medium" | "high";

/** End of preseason, the trade deadline, the end of the regular season. */
export type EventCheckpoint = "preseason" | "deadline" | "season";

export type EventCategory = "availability" | "owner" | "fans" | "cap" | "appeal" | "ratings";

export type EventTier = "minor" | "moderate" | "major";

export interface RandomEvent {
  /** `season|checkpoint|team|slot`, unique and stable. */
  id: string;
  season: number;
  checkpoint: EventCheckpoint;
  teamCode: string;
  /** 1-based position in the team's sequence at this checkpoint. */
  slot: number;
  category: EventCategory;
  /** +1 good, -1 bad. */
  sign: 1 | -1;
  tier: EventTier;
  /** Which of the ten written variants narrates it (0-9). */
  variant: number;
  /** Who it happened to, for the player-targeted categories. */
  playerId?: string;
  /**
   * The size of the effect, in the category's own unit, signed by `sign`:
   * rating points, $M of cap, meter points, appeal score, or (availability)
   * the weeks a setback costs / an early return saves.
   */
  amount: number;
  /** Availability only: the weeks out set (bad) or the weeks shaved off (good). */
  weeks?: number;
}

export interface TeamEventRoll {
  teamCode: string;
  /** The count die, 1-6. */
  countRoll: number;
  /** Events this team got, from the die and the league's frequency. */
  count: number;
  /** In order. Can be shorter than `count` only if nothing was eligible. */
  events: RandomEvent[];
}

/** A rating shift that holds for the rest of the season it happened in. */
export interface EventRatingMod {
  eventId: string;
  playerId: string;
  season: number;
  /** The first week it plays in: a regular-season week, or the playoff week. */
  fromWeek: number;
  /** Rating points; halved for each earlier event on the same player this season. */
  delta: number;
}

/**
 * A week-exact absence: the player misses the games in `fromWeek..toWeek`
 * (inclusive; playoff rounds continue the numbering after the last regular
 * week). The injury report shows it through the ordinary injury status, but
 * only a player listed "out" (three weeks or more) sits out on his own, so a
 * one- or two-week setback is enforced here, and replays read it from the game.
 */
export interface EventAbsence {
  eventId: string;
  playerId: string;
  season: number;
  fromWeek: number;
  toWeek: number;
}

/**
 * A cap-room change. The league year turns at the start of the offseason, before the season number
 * does, so an entry does not name a season: it is `pending` until the year turns, then `active` for
 * the year it helps, then gone. A cost is charged once, as dead money, when the year turns.
 */
export interface EventCapEntry {
  eventId: string;
  teamCode: string;
  /** $M, negative costs room. */
  amount: number;
  status: "pending" | "active";
}

/** A flat bonus or penalty on a team's free-agent offers, for one market. */
export interface EventAppeal {
  eventId: string;
  teamCode: string;
  season: number;
  market: "offseason" | "midseason";
  /** Added to the offer score (about +-0.04 at most). */
  value: number;
}

/** Owner and fan standing with one GM's tenure. The only effect that outlives a season. */
export interface Reputation {
  /** Whose it is; a different GM in the seat starts again from nothing. */
  gmId: string | null;
  owner: number;
  fans: number;
}

/** A shop purchase that took part in a team's fortune roll (`state/fortune.ts`). Named to the league only once the roll is revealed. */
export interface FortuneApplied {
  id: string;
  kind: "boost" | "jinx" | "protect" | "raise";
  buyer: string;
  price: number;
}

export interface FortuneTeamRecord {
  applied: FortuneApplied[];
  /** purchase ids bought but not used, to be refunded */
  superseded: string[];
  /** a bought jinx produced an event: this team cannot be jinxed at the next roll */
  jinxLanded: boolean;
}

export interface RandomEventsState {
  /** `${season}|${checkpoint}` -> team -> roll. Recorded even when it holds nothing (frequency off, or no events). */
  rolls: Record<string, Record<string, TeamEventRoll>>;
  /** `${season}|${checkpoint}` -> team -> what was bought on its fortune roll. Absent in a league without the fortune shop. */
  fortune?: Record<string, Record<string, FortuneTeamRecord>>;
  ratingMods: EventRatingMod[];
  absences: EventAbsence[];
  capEntries: EventCapEntry[];
  /** The season whose league year last turned, so a retry cannot turn it twice. */
  capTurnSeason?: number;
  appeal: EventAppeal[];
  reputation: Record<string, Reputation>;
}
