/**
 * What is waiting on you.
 *
 * This is the screen asynchronous play lives or dies on. A GM opens the app
 * after four days; the question they have is not "what is the state of the
 * league" but "what do I need to do, and by when". Everything here answers
 * that, and nothing here is a summary of what the league is doing without
 * them — that's the event feed's job.
 */
import { contractEventKindOf, contractOnTheClock } from "@/state/contractEvents.ts";
import { reconciliationOnTheClock } from "@/state/reconciliationTurns.ts";
import { coachingMarketOnTheClock } from "@/state/coachingMarket.ts";
import type { LeagueState } from "@/domain";
import { TEAMS_BY_CODE } from "@/data/teams";
import { andList } from "@/util/format";

import { pool } from "./db.js";

export interface InboxItem {
  kind: "draft" | "trade" | "ready" | "roster";
  /** What to do, in the imperative, from the GM's side of the screen. */
  title: string;
  detail?: string;
  /** Client route that does something about it. */
  href: string;
  /** Ordering: an expiring draft clock outranks a roster nag. */
  urgency: "now" | "soon" | "whenever";
}

export interface Inbox {
  leagueId: string;
  leagueName: string;
  teamCode: string;
  season: number;
  stage: string;
  /** Milliseconds until this phase closes without you, or null if untimed. */
  msLeft: number | null;
  items: InboxItem[];
}

const city = (code: string): string => TEAMS_BY_CODE[code]?.label ?? code;

/**
 * The handful of facts the inbox actually needs from a league.
 *
 * Worth naming, because the inbox used to read the whole `LeagueState` to get
 * them — 1.4MB of JSON per league, per visit, to answer five small questions,
 * one of which is a count. A GM in four leagues pulled ~6MB out of Postgres
 * and parsed it just to render a to-do list. Postgres can answer all of this
 * from inside the document instead and hand back a few hundred bytes.
 */
export interface InboxFacts {
  onTheClock: boolean;
  /** 1-based, for display; 0 when not drafting. */
  pickNumber: number;
  draftMode: string | null;
  offeredBy: string[];
  ready: boolean;
  /** Other human GMs who haven't checked in — "everyone is waiting on you" only when it's none. */
  othersPending: number;
  /** Their names, so the line can say who rather than how many. */
  othersPendingNames: string[];
  /** Human seats nobody has claimed yet. */
  openSeats: number;
  capUsed: number;
  capTotal: number;
  /** This year's dead money, already inside `capUsed` (it counts toward legality: `capBooked`). */
  capDead: number;
  rosterCount: number;
  stage: string;
  /** Your turn in a turn-based event, if it is one — the inbox only knew the player draft. */
  turn: "freeAgency" | "contracts" | "resign" | "coachingDraft" | "coachingHiring" | "tradeDeadline" | "reconcile" | null;
  /** The commissioner has paused the league: every move is refused until they resume. */
  paused: boolean;
}

const WATCH_STAGES = new Set(["preseason", "regularSeason", "playoffs"]);
/** What a stage asks of a GM before their check-in, where that's more than a button. */
// what each check-in actually asks for — most stages fell back to the
// same "check in when you're ready", which said nothing about what was due
const STAGE_TODO: Record<string, string> = {
  setup: "Pick your team, then check in to start the league.",
  fantasyDraftSummary: "Look over the draft, then check in.",
  coachingDraftSummary: "Look over your new staff, then check in.",
  freeAgencySummary: "Get your roster legal — 53 or fewer, under the cap — then check in.",
  midseasonFreeAgencySummary: "Get your roster legal — 53 or fewer, under the cap — then check in.",
  tradeDeadlineSummary: "Look over the deadline's trades, then check in.",
  trainingCampResults: "See how camp went, then check in.",
  preseason: "Watch the preseason, then check in.",
  regularSeason: "Watch this stretch of games, then check in.",
  playoffs: "Watch the playoff rounds, then check in.",
  endOfSeasonWin: "Look back on the season, then check in for the offseason.",
  endOfSeasonConsolation: "Look back on the season, then check in for the offseason.",
  offseasonHotSeat: "Read your job review — if you were fired, pick your next team — then check in.",
  hoodedFigureEncounter: "Decide what to do about the visitor, then check in.",
  leagueDevelopments: "See what changed around the league, then check in.",
  offseasonRetirement: "Review the retirements and the draft class, then check in.",
  offseasonDraftSummary: "Sign or release your draft class, then check in.",
  trainingCamp: "Set your camp focuses, then check in.",
  offseasonDepthChart: "Set your depth chart, then check in.",
  midseasonDepthChart: "Set your depth chart, then check in.",
};
const TURN_STAGES = new Set(["offseasonContracts", "offseasonResign", "freeAgency", "midseasonFreeAgency", "coachingDraft", "coachingHiring", "tradeDeadline", "fantasyDraft", "offseasonDraft", "freeAgencySummary", "midseasonFreeAgencySummary"]);

/** The same facts, taken from a state already in hand. Keeps the rules honest. */
export function factsFromState(
  state: LeagueState,
  teamCode: string,
  gmId: string,
): InboxFacts {
  const draft = state.draft;
  const onTheClock = !!draft && draft.pickOrder[draft.currentPickIndex] === teamCode;
  const cap = state.teams[teamCode]?.cap;
  const fa = state.freeAgencyEvent;
  const cd = state.coachingDraft;
  const td = state.tradeDeadline;
  const turn =
    (state.stage === "freeAgency" || state.stage === "midseasonFreeAgency") &&
    fa &&
    !fa.complete &&
    fa.order[fa.turnIndex] === teamCode
      ? ("freeAgency" as const)
      : contractEventKindOf(state.stage) && contractOnTheClock(state) === teamCode
      ? state.stage === "offseasonContracts"
        ? ("contracts" as const)
        : ("resign" as const)
      : reconciliationOnTheClock(state) === teamCode
        ? ("reconcile" as const)
      : state.stage === "coachingDraft" && cd && cd.pickOrder[cd.currentPickIndex] === teamCode
        ? ("coachingDraft" as const)
        : state.stage === "coachingHiring" && coachingMarketOnTheClock(state) === teamCode
          ? ("coachingHiring" as const)
          : state.stage === "tradeDeadline" &&
            td &&
            !td.done &&
            (td.active
              ? (td.active.awaiting === "recipient" ? td.active.toTeam : td.active.fromTeam) === teamCode
              : td.order[td.index] === teamCode)
          ? ("tradeDeadline" as const)
          : null;
  return {
    onTheClock,
    pickNumber: draft ? draft.currentPickIndex + 1 : 0,
    draftMode: draft?.mode ?? null,
    offeredBy: state.trades
      .filter((t) => t.status === "offered" && t.toTeam === teamCode)
      .map((t) => t.fromTeam),
    ready: !!state.readiness[gmId],
    othersPending: state.gms.filter((g) => g.isHuman && g.teamCode && g.id !== gmId && !state.readiness[g.id]).length,
    othersPendingNames: state.gms
      .filter((g) => g.isHuman && g.teamCode && g.id !== gmId && !state.readiness[g.id])
      .map((g) => g.name),
    openSeats: Math.max(0, (state.config.humanGmCount ?? 0) - state.gms.filter((g) => g.isHuman && g.teamCode).length),
    capUsed: cap?.used ?? 0,
    capTotal: cap?.total ?? 0,
    capDead: cap?.dead ?? 0,
    rosterCount: Object.values(state.players).filter(
      (p) => p.nfl_team === teamCode && !p.retired && !p.free_agent,
    ).length,
    stage: state.stage,
    turn,
    paused: !!state.pause,
  };
}

/**
 * The same facts, without pulling the document out of the database.
 *
 * Every expression here runs inside Postgres against the JSONB, so what comes
 * back over the wire is one small row rather than the league.
 */
export async function inboxFacts(
  leagueId: string,
  teamCode: string,
  gmId: string,
): Promise<InboxFacts | null> {
  const rows = await pool.query<{
    on_the_clock: boolean;
    pick_number: number;
    draft_mode: string | null;
    offered_by: string[] | null;
    ready: boolean;
    others_pending: string;
    others_pending_names: string[] | null;
    open_seats: string;
    cap_used: string | null;
    cap_total: string | null;
    cap_dead: string | null;
    roster_count: string;
    stage: string;
    turn: string | null;
    paused: boolean;
  }>(
    `SELECT
       COALESCE(s.state->'draft'->'pickOrder'->>((s.state->'draft'->>'currentPickIndex')::int), '')
         = $2                                                           AS on_the_clock,
       COALESCE((s.state->'draft'->>'currentPickIndex')::int + 1, 0)    AS pick_number,
       s.state->'draft'->>'mode'                                        AS draft_mode,
       ARRAY(
         SELECT t->>'fromTeam' FROM jsonb_array_elements(s.state->'trades') AS t
          WHERE t->>'status' = 'offered' AND t->>'toTeam' = $2
       )                                                                AS offered_by,
       COALESCE((s.state->'readiness'->>$3)::boolean, false)            AS ready,
       (SELECT count(*) FROM jsonb_array_elements(s.state->'gms') AS g
         WHERE COALESCE((g->>'isHuman')::boolean, false)
           AND COALESCE(g->>'teamCode', '') <> ''
           AND g->>'id' <> $3
           AND NOT COALESCE((s.state->'readiness'->>(g->>'id'))::boolean, false)) AS others_pending,
       ARRAY(SELECT g->>'name' FROM jsonb_array_elements(s.state->'gms') AS g
         WHERE COALESCE((g->>'isHuman')::boolean, false)
           AND COALESCE(g->>'teamCode', '') <> ''
           AND g->>'id' <> $3
           AND NOT COALESCE((s.state->'readiness'->>(g->>'id'))::boolean, false)) AS others_pending_names,
       GREATEST(0, COALESCE((s.state->'config'->>'humanGmCount')::int, 0)
         - (SELECT count(*) FROM jsonb_array_elements(s.state->'gms') AS g
             WHERE COALESCE((g->>'isHuman')::boolean, false)
               AND COALESCE(g->>'teamCode', '') <> ''))                  AS open_seats,
       s.state->'teams'->$2->'cap'->>'used'                             AS cap_used,
       s.state->'teams'->$2->'cap'->>'total'                            AS cap_total,
       s.state->'teams'->$2->'cap'->>'dead'                             AS cap_dead,
       s.state->>'stage'                                                AS stage,
       (s.state->'pause' IS NOT NULL AND s.state->'pause' <> 'null'::jsonb) AS paused,
       CASE
         WHEN s.state->>'stage' IN ('freeAgency', 'midseasonFreeAgency')
              AND s.state->'freeAgencyEvent' IS NOT NULL
              AND s.state->'freeAgencyEvent' <> 'null'::jsonb
              AND NOT COALESCE((s.state->'freeAgencyEvent'->>'complete')::boolean, false)
              AND s.state->'freeAgencyEvent'->'order'->>((s.state->'freeAgencyEvent'->>'turnIndex')::int) = $2
           THEN 'freeAgency'
         WHEN s.state->>'stage' IN ('offseasonContracts', 'offseasonResign')
              AND s.state->'contractEvent' IS NOT NULL
              AND s.state->'contractEvent' <> 'null'::jsonb
              AND NOT COALESCE((s.state->'contractEvent'->>'complete')::boolean, false)
              AND s.state->'contractEvent'->'order'->>((s.state->'contractEvent'->>'turnIndex')::int) = $2
           THEN CASE WHEN s.state->>'stage' = 'offseasonContracts' THEN 'contracts' ELSE 'resign' END
         WHEN s.state->>'stage' = 'coachingDraft'
              AND s.state->'coachingDraft' IS NOT NULL
              AND s.state->'coachingDraft' <> 'null'::jsonb
              AND s.state->'coachingDraft'->'pickOrder'->>((s.state->'coachingDraft'->>'currentPickIndex')::int) = $2
           THEN 'coachingDraft'
         WHEN s.state->>'stage' = 'coachingHiring'
              AND s.state->'coachingMarket'->>'status' = 'open'
              AND s.state->'coachingMarket'->'hiring' IS NOT NULL
              AND NOT COALESCE((s.state->'coachingMarket'->'hiring'->>'complete')::boolean, false)
              AND CASE WHEN (s.state->'coachingMarket'->'hiring'->>'round')::int % 2 = 1
                       THEN s.state->'coachingMarket'->'hiring'->'order'->>((s.state->'coachingMarket'->'hiring'->>'turnIndex')::int)
                       ELSE s.state->'coachingMarket'->'hiring'->'order'->>(jsonb_array_length(s.state->'coachingMarket'->'hiring'->'order') - 1 - (s.state->'coachingMarket'->'hiring'->>'turnIndex')::int)
                  END = $2
           THEN 'coachingHiring'
         WHEN s.state->>'stage' = 'tradeDeadline'
              AND s.state->'tradeDeadline' IS NOT NULL
              AND s.state->'tradeDeadline' <> 'null'::jsonb
              AND NOT COALESCE((s.state->'tradeDeadline'->>'done')::boolean, false)
              AND CASE
                    WHEN s.state->'tradeDeadline'->'active' IS NULL OR s.state->'tradeDeadline'->'active' = 'null'::jsonb
                      THEN s.state->'tradeDeadline'->'order'->>((s.state->'tradeDeadline'->>'index')::int) = $2
                    WHEN s.state->'tradeDeadline'->'active'->>'awaiting' = 'recipient'
                      THEN s.state->'tradeDeadline'->'active'->>'toTeam' = $2
                    ELSE s.state->'tradeDeadline'->'active'->>'fromTeam' = $2
                  END
           THEN 'tradeDeadline'
         ELSE NULL
       END                                                              AS turn,
       (SELECT count(*) FROM jsonb_each(s.state->'players') AS p(k, v)
         WHERE v->>'nfl_team' = $2
           AND NOT COALESCE((v->>'retired')::boolean, false)
           AND NOT COALESCE((v->>'free_agent')::boolean, false))        AS roster_count
     FROM league_state s WHERE s.league_id = $1`,
    [leagueId, teamCode, gmId],
  );
  const r = rows.rows[0];
  if (!r) return null;
  return {
    onTheClock: r.on_the_clock,
    pickNumber: r.pick_number,
    draftMode: r.draft_mode,
    offeredBy: r.offered_by ?? [],
    ready: r.ready,
    othersPending: Number(r.others_pending),
    othersPendingNames: r.others_pending_names ?? [],
    openSeats: Number(r.open_seats),
    capUsed: Number(r.cap_used ?? 0),
    capTotal: Number(r.cap_total ?? 0),
    capDead: Number(r.cap_dead ?? 0),
    rosterCount: Number(r.roster_count),
    stage: r.stage,
    turn: (r.turn as InboxFacts["turn"]) ?? null,
    paused: !!r.paused,
  };
}

export function itemsFor(facts: InboxFacts): InboxItem[] {
  const items: InboxItem[] = [];

  // a paused league refuses every move (db.ts): a turn or a check-in listed here would only bounce
  if (facts.paused) {
    return [
      {
        kind: "ready",
        title: "The league is paused.",
        detail: "The commissioner paused it. Nothing moves and the clocks are stopped until he resumes.",
        href: "/",
        urgency: "whenever",
      },
    ];
  }

  // on the clock — the only thing that genuinely stops the league
  if (facts.onTheClock) {
    items.push({
      kind: "draft",
      title: "You're on the clock.",
      detail: `Pick ${facts.pickNumber} of the ${facts.draftMode === "rookie" ? "rookie" : "fantasy"} draft.`,
      href: "/draft",
      urgency: "now",
    });
  }

  // the other turn-based events: miss your turn and your staff takes it
  if (facts.turn) {
    const where = { freeAgency: "free agency", contracts: "the contract window", resign: "re-signing", coachingDraft: "the coaching draft", coachingHiring: "the coaching market", tradeDeadline: "the trade deadline", reconcile: "squaring rosters after free agency" }[facts.turn];
    items.push({
      kind: "draft",
      title: `It's your turn in ${where}.`,
      detail: "If the clock runs out, your staff takes it for you.",
      href: "/",
      urgency: "now",
    });
  }

  for (const fromTeam of facts.offeredBy) {
    items.push({
      kind: "trade",
      title: `${city(fromTeam)} have offered you a trade.`,
      href: "/trade",
      urgency: "soon",
    });
  }

  // before kickoff with seats still empty, nobody's check-in is what it waits for
  if (facts.stage === "setup" && facts.openSeats > 0) {
    items.push({
      kind: "ready",
      title: `Waiting for ${facts.openSeats} more GM${facts.openSeats === 1 ? "" : "s"} to join.`,
      detail: "The league starts once every seat is taken — share the invite code.",
      href: "/",
      urgency: "whenever",
    });
  } else if (!facts.ready && !TURN_STAGES.has(facts.stage)) {
    // a turn-based event isn't moved on by readiness — its turns end it
    items.push({
      kind: "ready",
      // a check-in has no clock: the league waits (the commissioner can force it)
      // a block of games is watched before anyone checks in; "check in when
      // you're ready" read as if there were nothing to do first
      title: WATCH_STAGES.has(facts.stage)
        ? "Watch the games, then check in."
        : STAGE_TODO[facts.stage] ?? "Check in when you're ready to move on.",
      // the last one in used to get the same sentence twice ("the league is
      // waiting on you" / "everyone else is waiting on you"), and no task
      detail:
        facts.othersPending === 0
          ? "Everyone else has checked in — the league is waiting on you."
          : // who, when there are only a few — a GM can chase a name
            facts.othersPendingNames.length > 0 && facts.othersPendingNames.length <= 3
            ? `${andList(facts.othersPendingNames)} ${facts.othersPendingNames.length === 1 ? "hasn't" : "haven't"} checked in yet either.`
            : `${facts.othersPending} other GM${facts.othersPending === 1 ? " hasn't" : "s haven't"} checked in yet either.`,
      href: "/",
      urgency: "soon",
    });
  }

  // checked in and waiting: the row said nothing at all, which a GM looking
  // in to see where things stood couldn't tell from "nothing to do here"
  else if (facts.ready && facts.othersPending > 0 && !TURN_STAGES.has(facts.stage)) {
    const names = facts.othersPendingNames;
    items.push({
      kind: "ready",
      title: "You're checked in.",
      detail:
        names.length > 0 && names.length <= 3
          ? `Waiting on ${andList(names)}.`
          : `Waiting on ${facts.othersPending} other GMs.`,
      href: "/",
      urgency: "whenever",
    });
  }

  // an illegal roster gets fixed for you at the gate, which is worse than
  // fixing it yourself — so say so while there's still time
  // the same sum the check-in gate uses (`capBooked`): contracts plus this year's dead money
  // the two free-agency summaries are where the roster has to be legal before
  // you can check in — "before the preseason" / "once the season starts" was
  // wrong there, and the item sat at the bottom as a whenever
  const reconciling = facts.stage === "freeAgencySummary" || facts.stage === "midseasonFreeAgencySummary";
  if (facts.capTotal > 0 && facts.capUsed > facts.capTotal + 1e-6) {
    items.push({
      kind: "roster",
      title: `You're $${(facts.capUsed - facts.capTotal).toFixed(1)}M over the cap.`,
      detail: reconciling
        ? "Get under it — or let your staff do it — before you can check in."
        : "Release, restructure or trade before the preseason, or your staff will.",
      href: reconciling ? "/" : "/roster",
      urgency: reconciling ? "soon" : "whenever",
    });
  }
  if (facts.rosterCount > 53) {
    items.push({
      kind: "roster",
      title: `You're carrying ${facts.rosterCount} players.`,
      detail: reconciling
        ? "Cut to 53 — or let your staff do it — before you can check in."
        : "The limit is 53 once the season starts.",
      href: reconciling ? "/" : "/roster",
      urgency: reconciling ? "soon" : "whenever",
    });
  }

  const rank = { now: 0, soon: 1, whenever: 2 };
  return items.sort((a, b) => rank[a.urgency] - rank[b.urgency]);
}

/** Every league this user is in, and what each one needs from them. */
export async function inboxFor(userId: string): Promise<Inbox[]> {
  const rows = await pool.query<{ league_id: string; team_code: string; gm_id: string }>(
    `SELECT league_id, team_code, gm_id FROM franchises
      WHERE user_id = $1 AND team_code NOT LIKE 'unclaimed:%'`,
    [userId],
  );
  const out: Inbox[] = [];
  for (const row of rows.rows) {
    // name/season/stage/deadline are all denormalised columns — the reason
    // they exist is so this screen never has to open the document
    const head = await pool.query<{
      name: string;
      season: number;
      stage: string;
      phase_ends_at: Date | null;
    }>(
      `SELECT l.name, s.season, s.stage, s.phase_ends_at
         FROM leagues l JOIN league_state s ON s.league_id = l.id
        WHERE l.id = $1 AND l.archived_at IS NULL`,
      [row.league_id],
    );
    const h = head.rows[0];
    if (!h) continue;
    const facts = await inboxFacts(row.league_id, row.team_code, row.gm_id);
    if (!facts) continue;
    out.push({
      leagueId: row.league_id,
      leagueName: h.name,
      teamCode: row.team_code,
      season: h.season,
      stage: h.stage,
      msLeft: h.phase_ends_at ? Math.max(0, h.phase_ends_at.getTime() - Date.now()) : null,
      items: itemsFor(facts),
    });
  }
  // the league that needs something now comes first
  return out.sort((a, b) => {
    const urgent = (x: Inbox) => (x.items[0]?.urgency === "now" ? 0 : x.items.length ? 1 : 2);
    return urgent(a) - urgent(b) || (a.msLeft ?? Infinity) - (b.msLeft ?? Infinity);
  });
}

/**
 * What happened while you were away.
 *
 * Deliberately the league's own words rather than a diff: every action wrote
 * a one-line summary when it was applied, so this is just reading them back.
 */
export async function feed(leagueId: string, sinceId = 0, limit = 50): Promise<
  { id: string; at: Date; kind: string; summary: string; teamCode: string | null }[]
> {
  const rows = await pool.query(
    `SELECT id, at, kind, summary, team_code FROM events
      WHERE league_id = $1 AND id > $2
      ORDER BY id DESC LIMIT $3`,
    [leagueId, sinceId, Math.min(200, limit)],
  );
  return rows.rows.map((r) => ({
    id: String(r.id),
    at: r.at,
    kind: r.kind,
    summary: r.summary,
    teamCode: r.team_code,
  }));
}
