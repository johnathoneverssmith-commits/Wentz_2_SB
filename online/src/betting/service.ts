/**
 * Points betting: quotes, acceptance, settlement, and the two interfaces the rest of the server calls.
 *
 * One rule runs through all of it: everything that changes a balance or a bet happens in ONE transaction that
 * holds the same `league_state` row lock the league's own advancement takes (`withLeague` in `db.ts`). Placement
 * and the checkpoint that closes a market therefore cannot interleave: the bet commits before the advancement
 * starts, or the advancement has committed and the bet is refused with nothing debited.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import type pg from "pg";

import type { GameResult, LeagueState } from "@/domain";
import { TEAMS_BY_CODE } from "@/data/teams";
import { formatOf, seasonShape } from "@/state/leagueFormat.ts";
import { talentScaleOf } from "@/state/talentImpact.ts";
import { authoritativeStandings } from "@/state/standings.ts";
import { markRevealed, markRoundRevealed, revealedWeek, visibleBracket, visibleGames } from "@/state/reveal.ts";

import { ActionError, pool, readLeague } from "../db.js";
import { bettingOnFor } from "../sideGames.js";
import { BETTING_CONFIG, MAX_PAYOUT, MAX_STAKE, MIN_STAKE, QUOTE_TTL_MS, MAX_PARLAY_LEGS, MIN_PARLAY_LEGS, HOLD, bettingEnabled, enabledMarkets, exposureLimits, gateOfLeg, marketsFor, TOTALS_ONLY, type MarketKind } from "./config.js";
import { ACTIVATION_REFUSAL, checkActivation } from "./prerequisites.js";
import { blockBeingPlayed, closeWindow, missedThisSeason, leagueMarkets } from "./close.js";
import { assertTurn, draftView, ensureDraft, seatedHumans, exclusivityOn, lockDraft, recordTurn, type DraftHooks, type DraftRow, type WindowDraft } from "./draft.js";
import { marketKey, offeringKey } from "./draftRules.js";
import { TIERS, TIER_LABEL, buildOfferings, futureCandidates, singleCandidates, type Offering } from "./offerings.js";
import { ECONOMY_CONFIG, allowanceOn } from "../economy/config.js";
import * as wallet from "../economy/ledger.js";
import { WalletRefusal } from "../economy/ledger.js";
import {
  futureOddsX100,
  futuresBook,
  gameBasis,
  moneyline,
  oddsX100,
  roundHalf,
  spread,
  teamStrengths,
  total,
  type PricingInput,
} from "./pricing.js";
import {
  GAME_KINDS,
  Refusal,
  affectedTeams,
  assertLegAllowed,
  assertParlayAllowed,
  combinedOddsX100,
  gameKey,
  parseGameKey,
  priced,
  settleFromLegs,
  settleGameLeg,
  type Leg,
  type LegRequest,
  type LegResult,
  type TeamMap,
} from "./rules.js";
import { fundsTimeline, futuresLockKey, installment, isBeforePlayoffs, windowOf, windowPlan, type Window } from "./windows.js";
export { closeMarketsForJobs } from "./close.js";
import { bookFor, simulatingBook, waitingOnViewers, type Book } from "./book.js";
import { bookCandidates, bookOddsX100, mainSpreadLine, mainTotalLine, moneylineChance, moneylineListed, spreadChance, spreadLines, totalChance, totalLines } from "./bookPrice.js";

/* ------------------------------ public pricing inputs ------------------------------ */

function teamMapOf(s: LeagueState): TeamMap {
  const out: TeamMap = {};
  for (const c of Object.keys(s.teams)) {
    const m = TEAMS_BY_CODE[c];
    out[c] = { conference: m?.conference ?? "?", division: m?.division ?? "?" };
  }
  return out;
}

/** Only these fields of the league ever reach a price. Scores, injuries, plans, seeds and reveal markers are not among them. */
function pricingInputOf(leagueId: string, s: LeagueState): PricingInput {
  return {
    leagueId,
    season: s.season,
    players: Object.values(s.players)
      .filter((p) => !p.retired && !p.free_agent)
      .map((p) => ({ id: p.id, position: p.position, overall: p.overall, nfl_team: p.nfl_team, attributes: p.attributes })),
    schedule: s.schedule.filter((g) => g.phase === "REG").map((g) => ({ week: g.week, homeTeam: g.homeTeam, awayTeam: g.awayTeam })),
    teams: teamMapOf(s),
    talentScale: talentScaleOf(s.config),
  };
}

const futuresOffered = (s: LeagueState): boolean => formatOf(s.config) === "nfl" && Object.keys(s.teams).length === 32;

const fmtOdds = (x: number): string => (x / 100).toFixed(2);
const fmtLine = (n: number): string => (n > 0 ? `+${n}` : String(n));

/* ------------------------------ legs ------------------------------ */

function legFromRequest(req: LegRequest, input: PricingInput, win: Window | null, s: LeagueState, book: Book | null = null): Leg {
  const teams = input.teams;
  const strengths = teamStrengths(input, Object.keys(teams));
  if (req.kind === "division" || req.kind === "champion") {
    if (!win?.futures || !futuresOffered(s)) throw new Refusal("Season futures aren't open right now.", "market_closed");
    if (typeof req.team !== "string" || !teams[req.team]) throw new Refusal("Unknown team.", "bad_request");
    const book = futuresBook(input);
    const p = (req.kind === "division" ? book.division : book.champion)[req.team]!;
    const t = TEAMS_BY_CODE[req.team];
    return {
      kind: req.kind,
      team: req.team,
      oddsX100: futureOddsX100(p),
      affects: affectedTeams(req.kind, teams, undefined, req.team),
      text: req.kind === "division" ? `${t?.label ?? req.team} to win the ${t?.conference} ${t?.division} division` : `${t?.label ?? req.team} to win the league title`,
    };
  }
  if (!GAME_KINDS.includes(req.kind)) throw new Refusal("Unknown market.", "bad_request");
  const g = parseGameKey(req.game);
  if (!g || !win) throw new Refusal("That game isn't on the board.", "market_closed");
  const onBoard = input.schedule.some((x) => x.week === g.week && x.homeTeam === g.home && x.awayTeam === g.away);
  if (!onBoard || g.week < win.firstWeek || g.week > win.lastWeek) throw new Refusal("That game isn't open for betting right now.", "market_closed");
  if (!strengths[g.home] || !strengths[g.away]) throw new Refusal("That game isn't on the board.", "market_closed");
  if (simulatingBook()) return bookLeg(req, { week: g.week, home: g.home, away: g.away }, book);
  const basis = gameBasis(strengths, g.home, g.away);
  const label = (c: string) => TEAMS_BY_CODE[c]?.label ?? c;
  const game = { week: g.week, home: g.home, away: g.away };
  const affects = [g.home, g.away];
  if (req.kind === "moneyline") {
    if (req.side !== "home" && req.side !== "away") throw new Refusal("Pick home or away.", "bad_request");
    return { kind: "moneyline", game, side: req.side, oddsX100: oddsX100(moneyline(basis, req.side), "game"), affects, text: `${label(req.side === "home" ? g.home : g.away)} to win (week ${g.week}, ${g.away} @ ${g.home})` };
  }
  if (req.kind === "spread") {
    if (req.side !== "home" && req.side !== "away") throw new Refusal("Pick home or away.", "bad_request");
    const line = roundHalf(-basis.margin); // home's number
    const mine = req.side === "home" ? line : -line;
    return { kind: "spread", game, side: req.side, line, oddsX100: oddsX100(spread(basis, line, req.side), "game"), affects, text: `${label(req.side === "home" ? g.home : g.away)} ${fmtLine(mine)} (week ${g.week}, ${g.away} @ ${g.home})` };
  }
  if (req.side !== "over" && req.side !== "under") throw new Refusal("Pick over or under.", "bad_request");
  const line = roundHalf(basis.total);
  return { kind: "total", game, side: req.side, line, oddsX100: oddsX100(total(basis, line, req.side), "game"), affects, text: `${req.side === "over" ? "Over" : "Under"} ${line} (week ${g.week}, ${g.away} @ ${g.home})` };
}

/** A game market priced from the book's replays. A request may name one of the listed lines; otherwise it is the even one. */
function bookLeg(req: LegRequest, game: { week: number; home: string; away: string }, book: Book | null): Leg {
  const flat = book?.done && game.week === book.week ? book.scores[gameKey(game.week, game.home, game.away)] : undefined;
  if (!flat) throw new Refusal("The book has no line on that game.", "market_closed");
  if (book!.changed.has(game.home) || book!.changed.has(game.away)) throw new Refusal("That game's line is suspended: a roster in it has changed.", "market_closed");
  const label = (c: string) => TEAMS_BY_CODE[c]?.label ?? c;
  const where = `(week ${game.week}, ${game.away} @ ${game.home})`;
  const affects = [game.home, game.away];
  if (req.kind === "total") {
    if (req.side !== "over" && req.side !== "under") throw new Refusal("Pick over or under.", "bad_request");
    const line = req.line ?? mainTotalLine(flat);
    if (req.line !== undefined && !totalLines(flat).includes(line)) throw new Refusal("That line isn't listed.", "market_closed");
    return { kind: "total", game, side: req.side, line, oddsX100: bookOddsX100(totalChance(flat, line, req.side)), affects, text: `${req.side === "over" ? "Over" : "Under"} ${line} ${where}` };
  }
  if (req.side !== "home" && req.side !== "away") throw new Refusal("Pick home or away.", "bad_request");
  const team = label(req.side === "home" ? game.home : game.away);
  if (req.kind === "moneyline") {
    if (!moneylineListed(flat)) throw new Refusal("That game is too one-sided for a moneyline.", "market_closed");
    return { kind: "moneyline", game, side: req.side, oddsX100: bookOddsX100(moneylineChance(flat, req.side)), affects, text: `${team} to win ${where}` };
  }
  const line = req.line ?? mainSpreadLine(flat);
  if (req.line !== undefined && !spreadLines(flat).includes(line)) throw new Refusal("That line isn't listed.", "market_closed");
  return { kind: "spread", game, side: req.side, line, oddsX100: bookOddsX100(spreadChance(flat, line, req.side)), affects, text: `${team} ${fmtLine(req.side === "home" ? line : -line)} ${where}` };
}

const W = (leagueId: string, userId: string): wallet.Wallet => ({ leagueId, userId });
const ensureAccount = (c: pg.PoolClient, leagueId: string, userId: string) => wallet.ensureAccount(c, W(leagueId, userId));
const balanceOf = (c: pg.PoolClient, leagueId: string, userId: string) => wallet.balanceOf(c, W(leagueId, userId));

/* ------------------------------ identity and the lock ------------------------------ */

interface Seat {
  userId: string;
  teamCode: string;
  gmId: string;
}

async function seatOf(c: pg.PoolClient | typeof pool, leagueId: string, userId: string, s: LeagueState): Promise<Seat> {
  const r = await c.query<{ team_code: string; gm_id: string }>(`SELECT team_code, gm_id FROM franchises WHERE league_id = $1 AND user_id = $2`, [leagueId, userId]);
  const row = r.rows[0];
  const gm = row ? s.gms.find((g) => g.id === row.gm_id) : undefined;
  if (!row || row.team_code.startsWith("unclaimed:") || !gm?.isHuman) throw new ActionError("Betting is for the GMs in this league.", 403);
  return { userId, teamCode: row.team_code, gmId: row.gm_id };
}

/**
 * Runs `fn` in a transaction that holds the league's row lock: the very lock `withLeague` takes for every game
 * action and every advancement. A request that cannot get it in time is refused, nothing written.
 */
async function underLeagueLock<T>(leagueId: string, fn: (c: pg.PoolClient, s: LeagueState) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL lock_timeout = '20s'`);
    const row = await c.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1 FOR UPDATE`, [leagueId]);
    if (!row.rows[0]) throw new ActionError("No such league.", 404);
    const out = await fn(c, row.rows[0].state);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw asActionError(err);
  } finally {
    c.release();
  }
}

/** Refusals that mean "someone or something got there first / the moment passed": a conflict, not a malformed request. */
const CONFLICT_CODES = new Set(["stale_quote", "stale_turn", "not_your_turn", "taken", "draft_complete"]);

function asActionError(err: unknown): unknown {
  if (err instanceof Refusal) return new ActionError(err.message, CONFLICT_CODES.has(err.code) ? 409 : 422);
  if (err instanceof WalletRefusal) return new ActionError(err.message, 422);
  if ((err as { code?: string } | null)?.code === "55P03") return new ActionError("The league is busy finishing something else, so nothing was saved. Try again in a moment.", 503);
  return err;
}

/** A window is closed when its row says so. A window with no row yet has not been closed by any checkpoint. */
async function isLocked(c: pg.PoolClient | typeof pool, leagueId: string, keys: string[]): Promise<boolean> {
  const r = await c.query(`SELECT 1 FROM betting_market_locks WHERE league_id = $1 AND lock_key = ANY($2) AND status = 'closed'`, [leagueId, keys]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Takes each window's row FOR SHARE NOWAIT, in key order. An advancement that is closing the window holds it FOR UPDATE for
 * its whole transaction, simulation included, so a placement never waits for it: it is refused at once (409 "closing") and
 * nothing is written. A window already closed is refused too. Called FIRST, before the wallet row (the agreed order:
 * window -> wallet -> exclusions), under a short lock_timeout so that creating a missing row cannot queue behind a closer either.
 */
async function shareWindows(c: pg.PoolClient, leagueId: string, keys: string[]): Promise<void> {
  await c.query(`SET LOCAL lock_timeout = '1500ms'`);
  try {
    for (const key of [...new Set(keys)].sort()) {
      let row = await c.query<{ status: string }>(`SELECT status FROM betting_market_locks WHERE league_id = $1 AND lock_key = $2 FOR SHARE NOWAIT`, [leagueId, key]);
      if (!row.rows[0]) {
        await c.query(`INSERT INTO betting_market_locks (league_id, lock_key, status) VALUES ($1,$2,'open') ON CONFLICT DO NOTHING`, [leagueId, key]);
        row = await c.query<{ status: string }>(`SELECT status FROM betting_market_locks WHERE league_id = $1 AND lock_key = $2 FOR SHARE NOWAIT`, [leagueId, key]);
      }
      if (row.rows[0]?.status !== "open") throw new Refusal("That market has closed at the league's checkpoint.", "market_closed");
    }
  } catch (err) {
    // the transaction is unusable after a failed statement: say what happened and let the caller roll back
    if ((err as { code?: string } | null)?.code === "55P03") throw new ActionError("The league is closing these markets at its checkpoint right now. Nothing was placed or debited.", 409);
    throw err;
  }
  await c.query(`SET LOCAL lock_timeout = '20s'`);
}

/** Gate and activation checks shared by the quote, the placement and the board. */
async function activationFor(leagueId: string): Promise<{ ok: boolean; status: number; reason: string; missing: string[] }> {
  if (!(await bettingOnFor(pool, leagueId))) return { ok: false, status: 409, reason: LEAGUE_OFF, missing: ["The commissioner's switch for this league"] };
  if (enabledMarkets().size === 0) return { ok: false, status: 503, reason: NO_MARKETS, missing: ["At least one kind of market opened by the server"] };
  if ((await leagueMarkets(pool, leagueId)).size === 0) return { ok: false, status: 409, reason: TOTALS_ONLY, missing: ["The totals market opened by the server, or a Talent impact of Amplified or Realistic"] };
  if (await missedThisSeason(pool, leagueId)) return { ok: false, status: 409, reason: MISSED_SEASON, missing: ["The next preseason"] };
  const a = await checkActivation(leagueId);
  return { ok: a.ok, status: 503, reason: a.ok ? "" : ACTIVATION_REFUSAL, missing: a.missing.map((m) => m.label) };
}
/** Whether betting is open to this league at all, for the advancement gate and the league's side-game panel. */
export const bettingAvailability = activationFor;

export const MISSED_SEASON = "This season started without points betting, so it begins at the next preseason. Nothing was placed or debited.";
export const BEING_PLAYED = "This block of games is being played right now, so its markets are closed. Nothing was placed or debited.";
export const LEAGUE_OFF = "Points betting is switched off in this league. Nothing was placed or debited.";
export const NO_MARKETS = "Points betting has no markets open on this server yet: a kind of bet opens only once its odds have been checked. No points have been issued, and nothing waits for a betting draft.";
export const SHORT_BOARD = "This block's games can't fill a complete betting board (three selections for every GM), so there is no betting draft for it. No points were credited for it, and the league doesn't wait for it.";
const marketsOf = (s: LeagueState): ReadonlySet<MarketKind> => marketsFor(talentScaleOf(s.config));

function assertMarketsOpen(s: LeagueState, reqs: readonly LegRequest[]): void {
  const on = marketsOf(s);
  const need = new Set<MarketKind>(reqs.map((r) => gateOfLeg(r.kind)));
  if (reqs.length > 1) need.add("parlay");
  const enabled = enabledMarkets();
  for (const k of need) if (!on.has(k) && enabled.has(k)) throw new Refusal(TOTALS_ONLY, "market_off");
  for (const k of need) if (!on.has(k)) throw new Refusal(`${k === "future" ? "Season futures aren't" : k === "parlay" ? "Parlays aren't" : `The ${k} market isn't`} available yet.`, "market_off");
}

/**
 * Teams this participant may not newly bet on in the window as it stands: for the season, one they jinxed; for one block, the one
 * they bought a Boost or Protect for, where the roll it was bought for lands (preseason: the first block; deadline: the block after it).
 */
async function exclusionsOf(c: pg.PoolClient | typeof pool, leagueId: string, s: LeagueState, userId: string): Promise<Map<string, string>> {
  const r = await c.query<{ team_code: string; relation: string }>(`SELECT team_code, relation FROM betting_team_exclusions WHERE league_id = $1 AND season = $2 AND user_id = $3`, [leagueId, s.season, userId]);
  const verbs = new Map<string, string>();
  for (const row of r.rows) verbs.set(row.team_code, verbs.has(row.team_code) ? "bought events for and against" : `bought an event ${row.relation}`);
  const m = new Map<string, string>();
  for (const [t, verb] of verbs) m.set(t, `You can't bet on anything that depends on ${t} this season, because you ${verb} ${t}.`);
  const first = windowOf(s)?.firstWeek;
  const win = first === 1 ? "preseason" : first === seasonShape(s).deadlineWeek + 1 ? "deadline" : null;
  if (!win) return m;
  const own = await c.query<{ target_team: string }>(
    `SELECT DISTINCT target_team FROM fortune_purchases WHERE league_id = $1 AND season = $2 AND user_id = $3 AND win = $4 AND kind IN ('boost','protect') AND status <> 'refunded'`,
    [leagueId, s.season, userId, win],
  );
  for (const { target_team: t } of own.rows) if (!m.has(t)) m.set(t, `You can't bet on anything that depends on ${t} in this block, because you bought a Boost or Protect for ${t}.`);
  return m;
}

/* ------------------------------ the draft board ------------------------------ */

/**
 * Each participant's DISCLOSED betting record: net points on settled bets whose results EVERY human GM is allowed to know (bets of
 * a season the league has left, and bets whose games every human GM has revealed). Anything else would let the draft order tell
 * a GM who won a bet on a game they have not watched. A participant with nothing disclosed counts as zero.
 */
export async function publicRecords(c: pg.PoolClient | typeof pool, leagueId: string, s: LeagueState, users: readonly string[]): Promise<Map<string, number>> {
  const net = new Map<string, number>(users.map((u) => [u, 0]));
  const rows = await c.query<BetRow & { user_id: string }>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = ANY($2) AND status IN ('won','lost')`, [leagueId, [...users]]);
  if (!rows.rowCount) return net;
  for (const b of rows.rows) {
    if (betDisclosed(b, s)) net.set(b.user_id, (net.get(b.user_id) ?? 0) + Number(b.returned ?? 0) - Number(b.stake));
  }
  return net;
}


/**
 * THE SHARED DISCLOSURE CHECKPOINT (owner-approved). The checkpoint that leaves a block settles that block's bets AND discloses the
 * block's results to every GM (`discloseBlockResults`, same transaction as the advance); watching a broadcast is optional. What
 * decides "is this settled bet's result now league knowledge" is the same rule, stated per leg:
 *   - a game leg: its week is before the window open now (the block it belongs to has been left);
 *   - a DIVISION future: the regular season is over (the league is in the playoffs or later);
 *   - a CHAMPIONSHIP future: the playoffs are over (the league has left them). It is NOT disclosed merely because the regular season ended.
 * A bet of a season the league has left is disclosed. Until then a settled bet is shown as open (no balance, receipt or reserved
 * figure reveals it).
 */
export function betDisclosed(b: { season: number; legs: Leg[]; status?: string }, s: LeagueState): boolean {
  if (b.season !== s.season) return true;
  if (b.status === "void") return true; // a cancelled game is public the moment the league cancels it, and a void reveals no result
  const win = windowOf(s);
  return b.legs.every((l) => {
    if (l.game) return !win || l.game.week < win.firstWeek;
    if (l.kind === "division") return !isBeforePlayoffs(s.stage);
    return !isBeforePlayoffs(s.stage) && s.stage !== "playoffs"; // champion
  });
}

/**
 * Discloses the block just left to EVERY human GM: their regular-season reveal marker moves to the end of the saved weeks that
 * belong to blocks already left (never the block this very checkpoint starts), and when the league leaves the playoffs every
 * round is disclosed. The preseason is left (and disclosed) when the league moves to the developments screen, where it can no
 * longer be watched and the next block's book is worked out from the injuries it left. Markers only move forward. Football a GM has not watched is simply shown from here on; nothing else changes.
 */
export function discloseBlockResults(state: LeagueState, started: readonly { kind: string; phase?: string; from?: number }[], stageBefore: string): void {
  const humans = state.gms.filter((g) => g.isHuman);
  const regStarted = started.filter((j) => j.kind === "block" && j.phase === "REG" && typeof j.from === "number");
  const savedWeeks = state.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week);
  const through = regStarted.length ? Math.min(...regStarted.map((j) => j.from as number)) - 1 : Math.max(0, ...savedWeeks);
  for (const g of humans) if (through > 0) markRevealed(state, g.id, "REG", through);
  if (stageBefore === "preseason" && state.stage === "leagueDevelopments") {
    const last = Math.max(0, ...state.games.filter((g) => g.phase === "PRE" && g.played).map((g) => g.week));
    for (const g of humans) if (last > 0) markRevealed(state, g.id, "PRE", last);
  }
  if (stageBefore === "playoffs" && state.stage !== "playoffs") {
    const rounds = new Set(state.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE" && g.played).map((g) => g.phase as string));
    for (const g of humans) for (const r of rounds) markRoundRevealed(state, g.id, r);
  }
}

/** Creates the window's draft (order and the fixed board) if it is not there yet. Public pricing information only. */
export async function ensureWindowDraft(leagueId: string, s: LeagueState, win: Window): Promise<WindowDraft> {
  const gates = marketsOf(s);
  const futuresOn = gates.has("future") && win.futures && futuresOffered(s);
  const gameGates = new Set([...gates].filter((k) => k === "moneyline" || k === "spread" || k === "total"));
  let book: Book | null = null;
  if (simulatingBook() && gameGates.size) {
    const there = await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win.lockKey]);
    if (there.rowCount) return "open";
    book = await bookFor(leagueId, s, win);
    // no draft and no allowance until the lines exist (the league waits: `gate.ts`), unless nobody is seated to bet
    if (!book?.done || book.changed.size) return (await seatedHumans(pool, leagueId, s)).size ? "pending" : "none";
  }
  const hooks: DraftHooks = {
    offerings: (n, teams) => {
      const input = pricingInputOf(leagueId, s);
      // prefer selections EVERY participant may take under the own-team rule (event exclusions are personal and unknown here)
      const takeableByAll = (c: { leg: unknown }): boolean =>
        teams.every((t) => {
          try {
            assertLegAllowed(c.leg as Leg, { ownTeam: t, excluded: new Map(), teams: input.teams });
            return true;
          } catch {
            return false;
          }
        });
      const cands = book ? bookCandidates(book.scores, gameGates) : singleCandidates(input, win, gameGates);
      if (futuresOn) cands.push(...futureCandidates(input));
      const smallFormat = process.env.BETTING_SMALL_FORMAT_PARLAYS === "1"; // a PROPOSED exception: off unless the server turns it on; not approved policy
      const takers = (cs: readonly { leg: unknown }[]): number =>
        teams.filter((t) => cs.every((c) => {
          try {
            assertLegAllowed(c.leg as Leg, { ownTeam: t, excluded: new Map(), teams: input.teams });
            return true;
          } catch {
            return false;
          }
        })).length;
      return buildOfferings(cands, n, `${leagueId}|${win.lockKey}`, {
        parlays: gates.has("parlay"),
        futures: futuresOn,
        takeableByAll,
        ...(book ? { maxGap: BETTING_CONFIG.book.maxTierGap, tolerance: BETTING_CONFIG.book.tierTolerance } : {}),
        ...(smallFormat ? { smallFormatParlays: { takers } } : {}),
      });
    },
    // a season's first window is random; every later one goes worst disclosed record first
    records: async (users) => (win.futures ? null : publicRecords(pool, leagueId, s, users)),
    // the window's installment of the seasonal allowance, credited as the window opens (so it can fund this very window)
    opened: async (c, users) => {
      const plan = windowPlan(s);
      if (!allowanceOn() || plan.index === null) return;
      const amount = installment(ECONOMY_CONFIG.seasonAllowance, plan.index, plan.count);
      if (amount <= 0) return;
      for (const userId of users) {
        await wallet.lockAccount(c, W(leagueId, userId));
        await wallet.grant(c, W(leagueId, userId), { amount, key: `allowance:${leagueId}:${s.season}:i${plan.index}:${userId}`, kind: "block_allowance", ref: ["allowance", `${s.season}:i${plan.index}`] });
      }
    },
  };
  return ensureDraft(leagueId, s, win.lockKey, hooks);
}

/** The offering a quote names, from the window's frozen board. Refuses what is not on it or has been taken. */
async function offeringOnBoard(leagueId: string, win: Window, id: unknown): Promise<Offering> {
  if (typeof id !== "string" || id.length > 20) throw new Refusal("Pick an offering from the board.", "bad_request");
  const d = (await pool.query<DraftRow>(`SELECT * FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win.lockKey])).rows[0];
  if (!d) throw new Refusal("The betting draft for this window hasn't opened.", "no_draft");
  const o = d.offerings.find((x) => x.id === id);
  if (!o) throw new Refusal("That isn't on the board.", "not_on_board");
  return o;
}

/* ------------------------------ quotes ------------------------------ */

const SECRET = process.env.BETTING_QUOTE_SECRET ?? process.env.SESSION_SECRET ?? "dev-only-insecure-secret";

interface TokenBody {
  l: string;
  u: string;
  exp: number;
  stake: number;
  legs: LegRequest[];
  /** the offering on the draft board this quote is for (always present under the exclusive draft) */
  o?: string;
  /** hash of the exact terms shown: lines and odds. Acceptance re-prices and refuses if this no longer matches. */
  h: string;
}
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const sign = (body: string) => createHmac("sha256", SECRET).update(`betting-quote-v1.${body}`).digest("base64url");
const termsHash = (legs: Leg[]) => createHash("sha256").update(JSON.stringify(legs.map((l) => [l.kind, l.game, l.side, l.team, l.line, l.oddsX100]))).digest("hex").slice(0, 24);

function readToken(token: unknown, leagueId: string, userId: string): TokenBody {
  if (typeof token !== "string" || token.length > 4000 || !token.includes(".")) throw new Refusal("That quote isn't valid. Ask for a new one.", "bad_quote");
  const [body, mac] = token.split(".") as [string, string];
  const want = Buffer.from(sign(body));
  const got = Buffer.from(mac ?? "");
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new Refusal("That quote isn't valid. Ask for a new one.", "bad_quote");
  let t: TokenBody;
  try {
    t = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenBody;
  } catch {
    throw new Refusal("That quote isn't valid. Ask for a new one.", "bad_quote");
  }
  if (t.l !== leagueId || t.u !== userId) throw new Refusal("That quote isn't yours.", "bad_quote");
  if (Date.now() > t.exp) throw new Refusal("That quote expired. Ask for a new one.", "stale_quote");
  return t;
}

function cleanRequests(raw: unknown): LegRequest[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_PARLAY_LEGS) throw new Refusal(`Add 1 to ${MAX_PARLAY_LEGS} legs.`, "bad_request");
  return raw.map((r) => {
    const o = (r ?? {}) as Record<string, unknown>;
    const kind = o.kind;
    if (kind !== "moneyline" && kind !== "spread" && kind !== "total" && kind !== "division" && kind !== "champion") throw new Refusal("Unknown market.", "bad_request");
    const out: LegRequest = { kind };
    if (typeof o.game === "string") out.game = o.game.slice(0, 20);
    if (typeof o.side === "string") out.side = o.side as NonNullable<LegRequest["side"]>;
    if (typeof o.team === "string") out.team = o.team.slice(0, 5);
    if (typeof o.line === "number" && Number.isFinite(o.line)) out.line = o.line;
    return out;
  });
}

function checkStake(stake: unknown): number {
  if (typeof stake !== "number" || !Number.isInteger(stake)) throw new Refusal("A stake is a whole number of points.", "bad_request");
  if (stake < MIN_STAKE || stake > MAX_STAKE) throw new Refusal(`Stakes run from ${MIN_STAKE} to ${MAX_STAKE} points.`, "stake_limit");
  return stake;
}

/** Limits that depend on the slip and on the wallet, checked at quote and again at acceptance. */
function checkStakeFor(type: "single" | "parlay" | "future", stake: number, available: number | null): void {
  if (type === "parlay" && stake > BETTING_CONFIG.maxParlayStake) throw new Refusal(`A parlay stake is at most ${BETTING_CONFIG.maxParlayStake} points.`, "stake_limit");
  const share = type === "future" ? BETTING_CONFIG.maxFuturesShareOfAvailable : BETTING_CONFIG.maxShareOfAvailable;
  if (available != null && stake > Math.max(0, Math.floor(available * share))) {
    throw new Refusal(`A bet can be at most ${Math.round(share * 100)}% of your available points (${Math.floor(available * share)} right now).`, "stake_limit");
  }
}

/**
 * Prices a slip against the league as it is now. Uses public information only and no connection, so a placement does it
 * BEFORE it opens its transaction: no lock is ever held while a price is computed.
 */
async function currentBook(leagueId: string, s: LeagueState): Promise<Book | null> {
  const win = windowOf(s);
  return win && simulatingBook() ? bookFor(leagueId, s, win) : null;
}

function priceSlip(leagueId: string, s: LeagueState, reqs: LegRequest[], stake: number, book: Book | null) {
  assertMarketsOpen(s, reqs);
  const input = pricingInputOf(leagueId, s);
  const win = windowOf(s);
  const legs = reqs.map((r) => legFromRequest(r, input, win, s, book));
  const isFuture = legs.some((l) => !GAME_KINDS.includes(l.kind));
  if (isFuture && legs.length > 1) throw new Refusal("A future is placed on its own.", "parlay_futures");
  return { legs, teams: input.teams, terms: priced(stake, legs), type: isFuture ? ("future" as const) : legs.length > 1 ? ("parlay" as const) : ("single" as const), window: win };
}

/** The participant-dependent rules: own team, the event-purchase exclusions, the parlay combination rule. */
function checkSlip(priced: ReturnType<typeof priceSlip>, seat: Seat, excluded: Map<string, string>): void {
  const ctx = { ownTeam: seat.teamCode, excluded, teams: priced.teams };
  for (const l of priced.legs) assertLegAllowed(l, ctx);
  if (priced.legs.length > 1) assertParlayAllowed(priced.legs);
}

/**
 * Two different numbers, never mixed up. `open` is the points CURRENTLY reserved on unsettled bets of every type (singles, parlays
 * AND futures): it falls when a bet settles or voids, and it is what the overall exposure limit bounds. `futuresStaked` is the
 * CUMULATIVE stake placed on season futures this season: it does not fall at settlement (a void's refund is not counted), and it is
 * what the separate seasonal futures budget bounds. A future's stake counts toward BOTH.
 */
async function exposureOf(c: pg.PoolClient | typeof pool, leagueId: string, userId: string, season: number): Promise<{ open: number; futuresStaked: number }> {
  const r = await c.query<{ open: string; futures: string }>(
    `SELECT COALESCE(SUM(stake) FILTER (WHERE status = 'open'), 0) AS open,
            COALESCE(SUM(stake) FILTER (WHERE type = 'future' AND status <> 'void'), 0) AS futures
       FROM bets WHERE league_id = $1 AND user_id = $2 AND season = $3`,
    [leagueId, userId, season],
  );
  return { open: Number(r.rows[0]?.open ?? 0), futuresStaked: Number(r.rows[0]?.futures ?? 0) };
}

export const settlementRules = [
  "Points only. Nothing here has cash value and nothing can be bought, sold, redeemed or transferred.",
  "A bet settles at the league's own checkpoint, from the games already saved, and the block's results are shown to every GM then. Nobody has to watch anything, and the payout is spendable from that checkpoint.",
  "Moneyline: a tie is returned (a push). Spread and total: a result exactly on the number is returned.",
  "A parlay needs every leg to win. A returned leg drops out at 1.00; if every leg is returned, so is the stake.",
  "A canceled game returns the stake on that leg. A corrected result is re-settled and the difference is posted to your ledger.",
  "Division futures settle when the regular season is complete (the advance to the playoffs); a title future when the playoffs are complete. Both stay pending until then.",
  `Total return is capped at ${MAX_PAYOUT} points per bet; the quote says when the cap applies.`,
];

/** What an open bet is waiting for: which checkpoint settles it, and the first window its proceeds can fund. Public schedule facts only. */
export function pendingFunds(s: LeagueState, bets: readonly { legs: Leg[]; stake: number | string; status: string }[]) {
  const table = fundsTimeline(s);
  const byBlock = new Map<string, { settlesWhen: string; usableFromWindow: number | null; stake: number }>();
  for (const b of bets) {
    if (b.status !== "open") continue;
    const weeks = b.legs.filter((l) => l.game).map((l) => l.game!.week);
    let key: string;
    let row: { settlesWhen: string; usableFromWindow: number | null };
    if (weeks.length === b.legs.length) {
      const last = Math.max(...weeks);
      const blk = table.find((t) => last >= t.weeks[0] && last <= t.weeks[1]) ?? table[table.length - 1]!;
      key = `b${blk.block}`;
      row = blk;
    } else if (b.legs.some((l) => l.kind === "champion")) {
      key = "champion";
      row = { settlesWhen: "when the playoffs are complete", usableFromWindow: null };
    } else {
      key = "division";
      row = { settlesWhen: "when the regular season is complete (the advance to the playoffs)", usableFromWindow: null };
    }
    const cur = byBlock.get(key) ?? { settlesWhen: row.settlesWhen, usableFromWindow: row.usableFromWindow, stake: 0 };
    cur.stake += Number(b.stake);
    byBlock.set(key, cur);
  }
  return [...byBlock.values()];
}

export function describeWindow(w: Window | null, s: LeagueState) {
  if (!w) return null;
  return {
    weeks: [w.firstWeek, w.lastWeek] as [number, number],
    closesAt: w.closesAt,
    rule: `Closes when the league advances (“${w.closesAt}”), which simulates weeks ${w.firstWeek}-${w.lastWeek}. It is a checkpoint, not a clock: it closes the moment the league advances, whenever that is.`,
    futures: w.futures && futuresOffered(s),
  };
}

/** Betting does not open on a server that lacks the prerequisites (see prerequisites.ts). 503, nothing written. */
async function requireActivation(leagueId: string): Promise<void> {
  const a = await activationFor(leagueId);
  if (!a.ok) throw new ActionError(a.reason, a.status);
}

export async function quoteBet(leagueId: string, userId: string, body: { legs?: unknown; offering?: unknown; stake?: unknown }) {
  const loaded = await readLeague(leagueId);
  if (!loaded) throw new ActionError("No such league.", 404);
  const s = loaded.state;
  try {
    await requireActivation(leagueId);
    const seat = await seatOf(pool, leagueId, userId, s);
    // the exclusive draft: a quote is for an OFFERING on the window's fixed board, never for legs the client chose
    let offering: Offering | null = null;
    if (exclusivityOn()) {
      const w0 = windowOf(s);
      if (!w0) throw new Refusal("Betting is closed right now.", "market_closed");
      await ensureWindowDraft(leagueId, s, w0);
      offering = await offeringOnBoard(leagueId, w0, body.offering);
    }
    const reqs = offering ? offering.reqs : cleanRequests(body.legs);
    const stake = checkStake(body.stake);
    const excluded = await exclusionsOf(pool, leagueId, s, userId);
    const slip = priceSlip(leagueId, s, reqs, stake, await currentBook(leagueId, s));
    checkSlip(slip, seat, excluded);
    const { terms, type, window } = slip;
    checkStakeFor(type, stake, null);
    if (await blockBeingPlayed(pool, leagueId)) throw new Refusal(BEING_PLAYED, "market_closed");
    const taken = !exclusivityOn() ? { rowCount: 0 } : await pool.query(`SELECT 1 FROM betting_claims WHERE league_id = $1 AND window_key = $2 AND offering_key = $3`, [leagueId, window!.lockKey, offering?.id ?? ""]);
    if (taken.rowCount) throw new Refusal("Someone else already took that selection.", "taken");
    if (await isLocked(pool, leagueId, [window!.lockKey, futuresLockKey(s.season)].filter((k) => k !== futuresLockKey(s.season) || type === "future"))) throw new Refusal("That market has closed.", "market_closed");
    const exp = Date.now() + QUOTE_TTL_MS;
    const payload = b64(JSON.stringify({ l: leagueId, u: userId, exp, stake, legs: reqs, ...(offering ? { o: offering.id } : {}), h: termsHash(terms.legs) } satisfies TokenBody));
    return {
      type,
      stake,
      legs: terms.legs.map((l) => ({ kind: l.kind, text: l.text, line: l.line ?? null, odds: l.oddsX100 / 100, affects: l.affects })),
      odds: terms.oddsX100 / 100,
      totalReturn: terms.totalReturn,
      netProfit: terms.netProfit,
      capped: terms.capped,
      expiresAt: new Date(exp).toISOString(),
      window: describeWindow(window, s),
      settlement: settlementRules,
      token: `${payload}.${sign(payload)}`,
    };
  } catch (err) {
    throw asActionError(err);
  }
}

/* ------------------------------ acceptance ------------------------------ */


/**
 * Claims the ONE offering a selection is, in the caller's transaction. The primary key of betting_claims is the exclusivity: an
 * offering that is already held makes this refuse (and the caller's rollback undoes everything). A parlay is a single offering:
 * its legs claim nothing of their own. Nobody may hold both sides of one single market.
 */
async function claimOffering(c: pg.PoolClient, leagueId: string, windowKey: string, userId: string, betId: string, offering: Offering, legs: readonly Leg[]): Promise<void> {
  if (!exclusivityOn()) return;
  const market = offering.type === "single" ? marketKey(legs[0]!) : null;
  if (market) {
    const held = await c.query(`SELECT 1 FROM betting_claims WHERE league_id = $1 AND window_key = $2 AND user_id = $3 AND market_key = $4`, [leagueId, windowKey, userId, market]);
    if (held.rowCount) throw new Refusal("You already hold a side of that market. You can't take both sides.", "both_sides");
  }
  const ins = await c.query(
    `INSERT INTO betting_claims (league_id, window_key, offering_key, market_key, user_id, bet_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [leagueId, windowKey, offering.id, market, userId, betId],
  );
  if (!ins.rowCount) throw new Refusal("Someone else already took that selection.", "taken");
}

/** Passing: ends this user's participation in the window's draft. Only the user on the clock, at the version they saw. */
export async function passDraftTurn(leagueId: string, userId: string, body: { turn?: unknown }) {
  try {
    await requireActivation(leagueId);
    const loaded = await readLeague(leagueId);
    if (!loaded) throw new ActionError("No such league.", 404);
    const s = loaded.state;
    if (s.pause) throw new ActionError("The commissioner has paused this league.", 423);
    await seatOf(pool, leagueId, userId, s);
    const window = windowOf(s);
    if (!window) throw new Refusal("Betting is closed right now.", "market_closed");
    await ensureWindowDraft(leagueId, s, window);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await shareWindows(c, leagueId, [window.lockKey]);
      if (await blockBeingPlayed(c, leagueId)) throw new Refusal(BEING_PLAYED, "market_closed");
      const draft = await lockDraft(c, leagueId, window.lockKey);
      assertTurn(draft, userId, body.turn);
      const next = await recordTurn(c, draft, "pass");
      await c.query("COMMIT");
      return { draft: { turn: next.version, status: next.status } };
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  } catch (err) {
    throw asActionError(err);
  }
}

export async function placeBet(leagueId: string, userId: string, body: { token?: unknown; key?: unknown; turn?: unknown }) {
  if (typeof body.key !== "string" || body.key.length < 8 || body.key.length > 80) throw new ActionError("Send an idempotency key (8-80 characters) with every bet.", 400);
  const key = body.key;
  try {
    // ---- before any transaction: nothing here holds a lock, and nothing here writes ----
    await requireActivation(leagueId);
    const loaded = await readLeague(leagueId);
    if (!loaded) throw new ActionError("No such league.", 404);
    const s = loaded.state;
    if (s.pause) throw new ActionError("The commissioner has paused this league.", 423);
    await seatOf(pool, leagueId, userId, s); // a stranger is refused before anything is priced (re-checked under the locks below)
    const tok = readToken(body.token, leagueId, userId);
    const slip = priceSlip(leagueId, s, tok.legs, tok.stake, await currentBook(leagueId, s));
    const { terms, type, window } = slip;
    if (!window) throw new Refusal("Betting is closed right now.", "market_closed");
    if (termsHash(terms.legs) !== tok.h) throw new Refusal("The price moved since you were quoted. Ask for a new quote.", "stale_quote");
    const windowKeys = [type === "future" ? futuresLockKey(s.season) : window.lockKey];
    await ensureWindowDraft(leagueId, s, window);

    // ---- the transaction: window (FOR SHARE NOWAIT) -> wallet (FOR UPDATE) -> committed exclusions -> insert ----
    // It never takes the league's own row lock, so a placement cannot delay an advancement or invalidate a prepared block.
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await shareWindows(c, leagueId, windowKeys);
      await c.query(`SET LOCAL lock_timeout = '20s'`);
      // LOCK ORDER: window (share) -> DRAFT row -> wallet. An advancement takes the window, then the draft, then wallets (settlement);
      // a placement that took the wallet first and the draft second could deadlock with it.
      const draft = await lockDraft(c, leagueId, window.lockKey);
      const seat = await seatOf(c, leagueId, userId, s);
      const bal = await wallet.lockAccount(c, W(leagueId, userId));
      // the same key again is the same bet: answered from the record, debited once
      const prior = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND placement_key = $3`, [leagueId, userId, key]);
      if (prior.rows[0]) {
        const replayBalance = await shownBalance(c, leagueId, s, userId);
        await c.query("COMMIT");
        return { bet: betView(prior.rows[0], s.season), balance: replayBalance, replay: true };
      }
      if (await blockBeingPlayed(c, leagueId)) throw new Refusal(BEING_PLAYED, "market_closed");
      const excluded = await exclusionsOf(c, leagueId, s, userId);
      checkSlip(slip, seat, excluded);
      // THE DRAFT: it must be this user's turn, at the version they were shown, and every offering the slip names must still be
      // unclaimed. All of it is judged under the draft row's lock, in this transaction, so a refusal leaves the board, the turn
      // and every balance exactly as they were.
      assertTurn(draft, userId, body.turn);
      // the offering the quote named must be on this draft's fixed board (never a leg the client chose)
      let offering: Offering | null = null;
      if (exclusivityOn()) {
        offering = draft.offerings.find((x) => x.id === tok.o) ?? null;
        if (!offering || JSON.stringify(offering.reqs) !== JSON.stringify(tok.legs)) throw new Refusal("That isn't on the board.", "not_on_board");
      }
      // what this participant may spend is what they are SHOWN: a payout whose result they have not been allowed to see yet is not
      // spendable, and a hidden stake still counts as at risk, so neither a refusal nor an acceptance can reveal a result
      const hid = hiddenEffect(await hiddenSettled(c, leagueId, s, userId));
      const spendable = bal.available - hid.back;
      checkStakeFor(type, terms.stake, spendable);
      if (spendable < terms.stake) throw new Refusal("You don't have enough available points for that.", "insufficient");
      const lim = exposureLimits();
      const open = await exposureOf(c, leagueId, userId, s.season);
      open.open += hid.open.singles + hid.open.futures;
      if (open.open + terms.stake > lim.singles) throw new Refusal(`That would put more than ${lim.singles} points at risk at once.`, "exposure");
      if (type === "future" && open.futuresStaked + terms.stake > lim.futures) throw new Refusal(`That would put more than ${lim.futures} points on season futures this season.`, "exposure");
      const id = `bet_${randomUUID()}`;
      await c.query(
        `INSERT INTO bets (id, league_id, user_id, season, bettor_team, bettor_gm, type, stake, odds_x100, total_return, capped, legs, affects, placement_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, leagueId, userId, s.season, seat.teamCode, seat.gmId, type, terms.stake, terms.oddsX100, terms.totalReturn, terms.capped, JSON.stringify(terms.legs), [...new Set(terms.legs.flatMap((l) => l.affects))], key],
      );
      await wallet.reserve(c, W(leagueId, userId), { amount: terms.stake, key: `bet:${id}`, ref: ["bet", id] });
      if (offering) await claimOffering(c, leagueId, window.lockKey, userId, id, offering, terms.legs);
      const next = await recordTurn(c, draft, "pick");
      const row = await c.query<BetRow>(`SELECT * FROM bets WHERE id = $1`, [id]);
      const balance = await shownBalance(c, leagueId, s, userId);
      await c.query("COMMIT");
      return { bet: betView(row.rows[0]!, s.season), balance, replay: false, draft: { turn: next.version, status: next.status } };
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  } catch (err) {
    throw asActionError(err);
  }
}

/* ------------------------------ the board and the account ------------------------------ */

interface BetRow {
  id: string;
  season: number;
  type: string;
  stake: string;
  odds_x100: number;
  total_return: string;
  capped: boolean;
  legs: Leg[];
  affects: string[];
  status: string;
  returned: string | null;
  leg_results: LegResult[] | null;
  placed_at: Date;
  settled_at: Date | null;
  sealed_status?: string | null;
  sealed_return?: string | null;
  sealed_legs?: LegResult[] | null;
}

function betView(r: BetRow, season: number) {
  const stake = Number(r.stake);
  return {
    id: r.id,
    season: r.season,
    type: r.type,
    status: r.status,
    stake,
    odds: r.odds_x100 / 100,
    totalReturn: Number(r.total_return),
    netProfitIfWon: Number(r.total_return) - stake,
    capped: r.capped,
    // `sealed_*` is never read here: a sealed bet shows exactly what an open one does until its owner reveals it
    legs: r.legs.map((l, i) => ({ text: l.text, odds: l.oddsX100 / 100, line: l.line ?? null, result: r.leg_results?.[i] ?? null, affects: l.affects })),
    returned: r.returned == null ? null : Number(r.returned),
    net: r.returned == null ? null : Number(r.returned) - stake,
    explanation: explain(r, season),
    placedAt: r.placed_at.toISOString(),
    settledAt: r.settled_at?.toISOString() ?? null,
  };
}

function explain(r: BetRow, season: number): string {
  const stake = Number(r.stake);
  if (r.status === "sealed") return `Sealed. The ${r.season} season is over, and this bet depended on games you hadn't watched, so its result is being kept from you until you choose to reveal it. Your ${stake} points stay set aside until then. Nothing about the result has been posted.`;
  if (r.status === "open" && r.season < season) return `Unresolved. This bet is from the ${r.season} season, which ended before it could be finalized. It is held, not refunded, until it is finalized.`;
  if (r.status === "open") return `Open. If it wins it returns ${r.total_return} points (${Number(r.total_return) - stake} profit); it settles at the league's own checkpoint, whether or not you have watched anything.`;
  const back = Number(r.returned ?? 0);
  if (r.status === "won") return `Won. ${r.legs.length > 1 ? "Every leg won (returned legs drop out at 1.00). " : ""}You staked ${stake} at ${(r.odds_x100 / 100).toFixed(2)} and got ${back} back: ${back - stake} profit.`;
  if (r.status === "lost") return `Lost. ${r.legs.length > 1 ? "At least one leg lost, which loses a parlay. " : ""}The ${stake} points staked are gone.`;
  return `${r.status === "void" ? "Void (canceled game)" : "Push"}. Your ${stake} points staked were returned.`;
}

export async function board(leagueId: string, userId: string) {
  const loaded = await readLeague(leagueId);
  if (!loaded) throw new ActionError("No such league.", 404);
  const s = loaded.state;
  const seat = await seatOf(pool, leagueId, userId, s);
  const activation = await activationFor(leagueId);
  const gates = marketsOf(s);
  const marketNote = gates.size < enabledMarkets().size ? TOTALS_ONLY : null;
  const win = windowOf(s);
  const locked = win ? await isLocked(pool, leagueId, [win.lockKey]) : true;
  const playing = !!win && (await blockBeingPlayed(pool, leagueId));
  const open = !!win && !locked && !playing && activation.ok;
  const excluded = await exclusionsOf(pool, leagueId, s, userId);
  const input = pricingInputOf(leagueId, s);
  const ctx = { ownTeam: seat.teamCode, excluded, teams: input.teams };
  const book = await currentBook(leagueId, s);
  const why = (req: LegRequest): string | null => {
    try {
      assertLegAllowed(legFromRequest(req, input, win, s, book), ctx);
      return null;
    } catch (e) {
      if (e instanceof Refusal) return e.message;
      throw e;
    }
  };
  // THE DRAFT: whatever has been claimed is simply not on the board for anyone; the turn and the order are. Reading never writes
  // a selection; it may create the window's (empty) draft row.
  const claimed = new Set<string>();
  let draftRow: DraftRow | null = null;
  const names = new Map<string, string>();
  let short = false;
  let preparing: { done: number; total: number; waiting?: boolean } | null = null;
  if (open) {
    const made = await ensureWindowDraft(leagueId, s, win!);
    short = made === "short";
    if (made === "pending") preparing = { done: book?.replays ?? 0, total: BETTING_CONFIG.book.replays, ...(waitingOnViewers(s) ? { waiting: true } : {}) };
    for (const r of (await pool.query<{ offering_key: string }>(`SELECT offering_key FROM betting_claims WHERE league_id = $1 AND window_key = $2`, [leagueId, win!.lockKey])).rows) claimed.add(r.offering_key);
    draftRow = (await pool.query<DraftRow>(`SELECT * FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win!.lockKey])).rows[0] ?? null;
    if (draftRow) for (const r of (await pool.query<{ id: string; name: string }>(`SELECT id, name FROM users WHERE id = ANY($1)`, [draftRow.cursor.order])).rows) names.set(r.id, r.name);
  }
  const games = !open || exclusivityOn() || (simulatingBook() && !book?.done)
    ? []
    : input.schedule
        .filter((g) => g.week >= win!.firstWeek && g.week <= (simulatingBook() ? win!.firstWeek : win!.lastWeek))
        .map((g) => {
          const game = gameKey(g.week, g.homeTeam, g.awayTeam);
          const mk = (kind: "moneyline" | "spread" | "total", side: "home" | "away" | "over" | "under") => {
            let leg: Leg;
            try {
              leg = legFromRequest({ kind, game, side }, input, win, s, book);
            } catch (e) {
              if (e instanceof Refusal) return null; // suspended
              throw e;
            }
            if (claimed.has(offeringKey(leg))) return null; // taken: gone from the board
            return { req: { kind, game, side }, text: leg.text, odds: leg.oddsX100 / 100, line: leg.line ?? null, blocked: why({ kind, game, side }) };
          };
          return {
            game,
            week: g.week,
            home: g.homeTeam,
            away: g.awayTeam,
            markets: [
              ...(gates.has("moneyline") ? [mk("moneyline", "home"), mk("moneyline", "away")] : []),
              ...(gates.has("spread") ? [mk("spread", "home"), mk("spread", "away")] : []),
              ...(gates.has("total") ? [mk("total", "over"), mk("total", "under")] : []),
            ].filter((m): m is NonNullable<typeof m> => m !== null),
          };
        })
        .filter((g) => g.markets.length > 0); // a game none of whose markets is open is not on the board
  let futures: unknown = null;
  if (open && !exclusivityOn() && gates.has("future") && win!.futures && futuresOffered(s) && !(await isLocked(pool, leagueId, [futuresLockKey(s.season)]))) {
    const fut = (kind: "division" | "champion") =>
      Object.keys(input.teams).sort().map((team) => {
        const leg = legFromRequest({ kind, team }, input, win, s);
        if (claimed.has(offeringKey(leg))) return null;
        return { req: { kind, team }, team, text: leg.text, odds: leg.oddsX100 / 100, division: `${input.teams[team]!.conference} ${input.teams[team]!.division}`, blocked: why({ kind, team }) };
      }).filter((m): m is NonNullable<typeof m> => m !== null);
    futures = { division: fut("division"), champion: fut("champion") };
  }
  // THE FIXED BOARD: what is still unclaimed, with the plain-language tier, estimated chance and price. Every participant sees the
  // same list; only `blocked` (why THIS participant cannot take it) differs. Nobody's selection or stake is shown.
  const offerings = !open || !draftRow || draftRow.status !== "open"
    ? []
    : draftRow.offerings
        .filter((o) => !claimed.has(o.id) && o.reqs.every((r) => gates.has(gateOfLeg(r.kind))) && (o.reqs.length === 1 || gates.has("parlay")))
        .map((o) => {
          let legs: Leg[];
          try {
            legs = o.reqs.map((r) => legFromRequest(r, input, win, s, book));
          } catch (e) {
            if (e instanceof Refusal) return null; // suspended: its roster has changed since the lines were set
            throw e;
          }
          const blocked = o.reqs.map((r) => why(r)).find((m) => m !== null) ?? null;
          return {
            id: o.id,
            tier: o.tier,
            tierLabel: TIER_LABEL[o.tier],
            type: o.type,
            chance: Math.round(o.p * 100),
            odds: combinedOddsX100(legs) / 100,
            legs: legs.map((l) => ({ text: l.text, odds: l.oddsX100 / 100 })),
            blocked,
          };
        })
        .filter((o): o is NonNullable<typeof o> => o !== null);
  // a parlay that could not be made is said out loud, never quietly replaced by a single
  const noParlay = open && draftRow && gates.has("parlay") ? TIERS.filter((t) => !draftRow.offerings.some((o) => o.tier === t && o.type === "parlay")) : [];
  const boardNote = noParlay.length > 0 ? `No parlay could be made for ${noParlay.map((t) => `the ${t}% group`).join(", ")} on this board under the rules on betting against your own team, so ${noParlay.length > 1 ? "those groups have" : "that group has"} single selections only.` : null;
  // Looking must never open an account while betting is unavailable: a starting grant is the wallet's first movement.
  const hasAccount = (await pool.query(`SELECT 1 FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, userId])).rowCount;
  if (!activation.ok && !hasAccount) {
    const lim0 = exposureLimits();
    return {
      season: s.season,
      ownTeam: seat.teamCode,
      balance: { available: 0, reserved: 0, settledNet: 0, recoveryDue: 0, maxExposure: lim0.singles, exposureLeft: lim0.singles, futuresExposure: 0, maxFuturesExposure: lim0.futures, futuresExposureLeft: lim0.futures },
      limits: { minStake: MIN_STAKE, maxStake: MAX_STAKE, maxPayout: MAX_PAYOUT, parlayLegs: [MIN_PARLAY_LEGS, MAX_PARLAY_LEGS], startingBalance: ECONOMY_CONFIG.startingBalance, maxParlayStake: BETTING_CONFIG.maxParlayStake, maxShareOfAvailable: BETTING_CONFIG.maxShareOfAvailable, maxFuturesShareOfAvailable: BETTING_CONFIG.maxFuturesShareOfAvailable, hold: HOLD, provisional: true },
      markets: { enabled: [...gates] },
      marketNote,
      activation: { ok: false, missing: activation.missing },
      window: null,
      draft: null,
      offerings: [] as typeof offerings,
      preparing: null as typeof preparing,
      boardNote: null as string | null,
      closedReason: activation.reason,
      games: [] as typeof games,
      futures: null as unknown,
      excludedTeams: [] as { team: string; reason: string }[],
      bets: [] as ReturnType<typeof betView>[],
      settlement: settlementRules,
    };
  }
  const account = await pool.connect();
  try {
    await account.query("BEGIN");
    await account.query(`SET LOCAL lock_timeout = '20s'`);
    // Settlement is published here, as the participant reveals results, from their own reveal markers. It takes the wallet row
    // first (the same order as placement and an event purchase) and NEVER the league's row lock, so reading the board cannot
    // delay an advancement. The state it reads is the committed one; a reveal only ever moves forward.
    await wallet.lockAccount(account, W(leagueId, userId));
    const fresh = (await account.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]?.state;
    if (!fresh) throw new ActionError("No such league.", 404);
    // Nothing is settled here: that happened at the checkpoint. What this does is show a participant only what they may see.
    const hidden = await hiddenSettled(account, leagueId, fresh, userId);
    const eff = hiddenEffect(hidden);
    const hiddenIds = new Set(hidden.map((b) => b.id));
    const raw = await balanceOf(account, leagueId, userId);
    const balance = { ...raw, available: raw.available - eff.back, reserved: raw.reserved + eff.stake, settledNet: raw.settledNet - eff.net };
    const exposure = await exposureOf(account, leagueId, userId, s.season);
    exposure.open += eff.open.singles + eff.open.futures;
    const betRows = await account.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 ORDER BY placed_at DESC LIMIT 200`, [leagueId, userId]);
    // a hidden result looks exactly like an open bet: same status, no return, no leg results, no settle time
    const bets = { rows: betRows.rows.map((b) => (hiddenIds.has(b.id) ? { ...b, status: "open", returned: null, leg_results: null, settled_at: null } : b)) };
    await account.query("COMMIT");
    const lim = exposureLimits();
    return {
      season: s.season,
      ownTeam: seat.teamCode,
      balance: {
        available: balance.available,
        reserved: balance.reserved,
        settledNet: balance.settledNet,
        recoveryDue: balance.recoveryDue,
        maxExposure: lim.singles,
        exposureLeft: Math.max(0, lim.singles - exposure.open),
        /** cumulative season-futures stake (does not fall at settlement) against its own seasonal budget */
        futuresExposure: exposure.futuresStaked,
        maxFuturesExposure: lim.futures,
        futuresExposureLeft: Math.max(0, lim.futures - exposure.futuresStaked),
      },
      limits: { minStake: MIN_STAKE, maxStake: MAX_STAKE, maxPayout: MAX_PAYOUT, parlayLegs: [MIN_PARLAY_LEGS, MAX_PARLAY_LEGS], startingBalance: ECONOMY_CONFIG.startingBalance, maxParlayStake: BETTING_CONFIG.maxParlayStake, maxShareOfAvailable: BETTING_CONFIG.maxShareOfAvailable, maxFuturesShareOfAvailable: BETTING_CONFIG.maxFuturesShareOfAvailable, hold: HOLD, provisional: true },
      markets: { enabled: [...gates] },
      marketNote,
      funds: {
        timeline: fundsTimeline(s),
        pending: pendingFunds(s, bets.rows),
        allowance: (() => {
          const plan = windowPlan(s);
          return { on: allowanceOn(), total: ECONOMY_CONFIG.seasonAllowance, windows: plan.count, window: plan.index, installment: plan.index === null ? 0 : installment(ECONOMY_CONFIG.seasonAllowance, plan.index, plan.count) };
        })(),
      },
      activation: { ok: activation.ok, missing: activation.missing },
      window: open && !short ? describeWindow(win, s) : null,
      draft: draftView(draftRow, userId, names),
      offerings,
      preparing,
      boardNote,
      closedReason: !activation.ok
        ? activation.reason
        : open
          ? short ? SHORT_BOARD : null
          : playing
            ? BEING_PLAYED
          : win
            ? "This block of games has been simulated at its checkpoint, so its markets are closed."
            : "No markets are open at this stage. They open for the next block of games after the previous checkpoint.",
      games,
      futures,
      excludedTeams: [...excluded.entries()].map(([team, reason]) => ({ team, reason })),
      bets: bets.rows.map((b) => betView(b, s.season)),
      settlement: settlementRules,
    };
  } catch (err) {
    await account.query("ROLLBACK").catch(() => undefined);
    throw asActionError(err);
  } finally {
    account.release();
  }
}

/* ------------------------------ settlement ------------------------------ */

type Revealed = { games: GameResult[]; gmIds: string[] };

/** What a bet's owner has been allowed to see. Someone who no longer holds a human seat is judged by every human GM's reveals. */
function revealedFor(s: LeagueState, gmIds: string[]): Revealed {
  const seen = new Map<string, GameResult>();
  for (const gm of gmIds) for (const g of visibleGames(s, gm)) seen.set(g.id, g);
  return { games: [...seen.values()], gmIds };
}

function legResult(leg: Leg, s: LeagueState, rv: Revealed, voids: Set<string>): LegResult | null {
  if (leg.game) {
    if (voids.has(gameKey(leg.game.week, leg.game.home, leg.game.away))) return "void";
    const g = rv.games.find((x) => x.phase === "REG" && x.week === leg.game!.week && x.homeTeam === leg.game!.home && x.awayTeam === leg.game!.away);
    return g?.played ? settleGameLeg(leg, { homeScore: g.homeScore, awayScore: g.awayScore }) : null;
  }
  const shape = seasonShape(s);
  const seasonDone = rv.gmIds.some((gm) => revealedWeek(s, gm, "REG") >= shape.regularSeasonWeeks);
  const standings = seasonDone ? authoritativeStandings({ teams: s.teams, config: s.config, games: rv.games }) : null;
  if (leg.kind === "division") {
    if (!standings) return null;
    return [...standings.AFC.divisionWinners, ...standings.NFC.divisionWinners].includes(leg.team!) ? "won" : "lost";
  }
  // champion
  for (const gm of rv.gmIds) {
    const b = s.bracket ? visibleBracket(s.bracket, s, gm) : null;
    if (b?.champion) return b.champion === leg.team ? "won" : "lost";
    if (b?.matchups.some((m) => m.winner != null && m.winner !== leg.team && (m.highSeed?.code === leg.team || m.lowSeed?.code === leg.team))) return "lost";
  }
  if (standings) {
    const field = [...standings.AFC.seeds, ...standings.NFC.seeds];
    if (field.length && !field.includes(leg.team!)) return "lost";
  }
  return null;
}

/** Which seat (if any) a user holds, for judging their reveals. Someone who no longer holds a human seat is judged by every human GM's. */
async function revealersFor(c: pg.PoolClient, leagueId: string, s: LeagueState, userIds: string[]): Promise<Map<string, string[]>> {
  const humans = s.gms.filter((g) => g.isHuman).map((g) => g.id);
  const seats = await c.query<{ user_id: string; gm_id: string }>(`SELECT user_id, gm_id FROM franchises WHERE league_id = $1 AND user_id = ANY($2)`, [leagueId, userIds]);
  const gmOf = new Map(seats.rows.map((r) => [r.user_id, r.gm_id]));
  return new Map(userIds.map((u) => [u, gmOf.get(u) && humans.includes(gmOf.get(u)!) ? [gmOf.get(u)!] : humans]));
}

/**
 * WHAT A LEG'S SAVED RESULT IS, from the league's own saved games and bracket, never from anyone's reveal state. `null` means the
 * leg is not decided yet. Used only at a shared checkpoint (the advance that leaves a block), or when finalizing a season.
 *
 *  - a game in a block that has been simulated: its score; a game that was never played (canceled, voided, restored) is void;
 *  - a game in a block that has not been simulated yet: undecided;
 *  - a division future: decided once every regular-season game has been played (or the postseason has begun);
 *  - a title future: decided by the saved bracket's champion.
 * `below`: the first week NOT yet final in this transaction (a block that ran inline in it); `force`: the season is over, so
 * whatever was never decided is void rather than waiting forever.
 */
function finalLegResult(leg: Leg, s: LeagueState, voids: Set<string>, below: number, force: boolean): LegResult | null {
  if (leg.game) {
    if (voids.has(gameKey(leg.game.week, leg.game.home, leg.game.away))) return "void";
    if (leg.game.week >= below) return force ? "void" : null;
    const g = s.games.find((x) => x.phase === "REG" && x.week === leg.game!.week && x.homeTeam === leg.game!.home && x.awayTeam === leg.game!.away);
    if (g?.played) return settleGameLeg(leg, { homeScore: g.homeScore, awayScore: g.awayScore });
    const lastPlayed = s.games.reduce((m, x) => (x.phase === "REG" && x.played ? Math.max(m, x.week) : m), 0);
    return force || leg.game.week < lastPlayed ? "void" : null;
  }
  const regularDone = s.schedule.filter((g) => g.phase === "REG").every((g) => s.games.some((x) => x.phase === "REG" && x.played && x.week === g.week && x.homeTeam === g.homeTeam && x.awayTeam === g.awayTeam));
  if (leg.kind === "division") {
    if (!regularDone && !s.bracket && !force) return null;
    const st = authoritativeStandings({ teams: s.teams, config: s.config, games: s.games });
    if (!st) return force ? "void" : null;
    return [...st.AFC.divisionWinners, ...st.NFC.divisionWinners].includes(leg.team!) ? "won" : "lost";
  }
  if (s.bracket?.champion) return s.bracket.champion === leg.team ? "won" : "lost";
  return force ? "void" : null;
}

/**
 * SETTLEMENT AT THE SHARED CHECKPOINT. Called by `withLeague` inside the advancement's own transaction, under the league row
 * lock and after the market windows close, for the advance that LEAVES a block: every open bet of the season whose legs are now
 * decided in the league's saved truth posts to the ledger, once, whoever has watched what. Nothing here reads a reveal marker, a
 * prepared result or a re-simulation; it reads the games the league already saved. Each participant's wallet row is taken in
 * ascending user order. Idempotent: a bet that is no longer open is never touched, so a retried advance settles once.
 *
 * What a participant is SHOWN of it is a separate matter (`hiddenSettled`): a result they have not been allowed to see stays
 * out of their balances, receipts and limits until their own reveals reach it.
 */
export async function settleAtCheckpoint(c: pg.PoolClient, leagueId: string, s: LeagueState, started: readonly { kind: string; phase?: string; from?: number }[] = [], opts: { force?: boolean } = {}): Promise<number> {
  const force = opts.force === true;
  const below = started.reduce((m, j) => (j.kind === "block" && j.phase === "REG" && j.from != null ? Math.min(m, j.from) : m), Number.POSITIVE_INFINITY);
  const users = (await c.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM bets WHERE league_id = $1 AND status = 'open' AND season = $2 ORDER BY user_id`, [leagueId, s.season])).rows.map((r) => r.user_id);
  if (!users.length) return 0;
  const voidRows = await c.query<{ game_key: string }>(`SELECT game_key FROM betting_game_voids WHERE league_id = $1 AND season = $2`, [leagueId, s.season]);
  const voids = new Set(voidRows.rows.map((r) => r.game_key));
  let settled = 0;
  for (const u of users) {
    await wallet.lockAccount(c, W(leagueId, u));
    const open = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND season = $3 ORDER BY placed_at FOR UPDATE`, [leagueId, u, s.season]);
    for (const b of open.rows) {
      const results = b.legs.map((l) => finalLegResult(l, s, voids, below, force));
      if (!results.includes("lost") && results.some((r) => r === null)) continue;
      const out = settleFromLegs(Number(b.stake), b.legs, results.map((r) => r ?? "void"));
      if (await applySettlement(c, leagueId, u, b.id, Number(b.stake), out.status, out.totalReturn, results)) settled++;
    }
  }
  return settled;
}

/** The facts a season's open bets are judged by once its games and bracket are gone. */
interface SeasonRecord {
  scores: Record<string, { homeScore: number; awayScore: number }>;
  divisionWinners: string[];
  champion: string | null;
  voids: string[];
}

/** Saves the ending season's facts, only if a bet of it is still open (finalization failed). Returns whether it did. */
export async function recordUnfinishedSeason(c: pg.PoolClient, leagueId: string, s: LeagueState): Promise<boolean> {
  const open = await c.query(`SELECT 1 FROM bets WHERE league_id = $1 AND status = 'open' AND season = $2 LIMIT 1`, [leagueId, s.season]);
  if (!open.rowCount) return false;
  const standings = authoritativeStandings({ teams: s.teams, config: s.config, games: s.games });
  const record: SeasonRecord = {
    scores: Object.fromEntries(s.games.filter((g) => g.phase === "REG" && g.played).map((g) => [gameKey(g.week, g.homeTeam, g.awayTeam), { homeScore: g.homeScore, awayScore: g.awayScore }])),
    divisionWinners: standings ? [...standings.AFC.divisionWinners, ...standings.NFC.divisionWinners] : [],
    champion: s.bracket?.champion ?? null,
    voids: (await c.query<{ game_key: string }>(`SELECT game_key FROM betting_game_voids WHERE league_id = $1 AND season = $2`, [leagueId, s.season])).rows.map((r) => r.game_key),
  };
  await c.query(`INSERT INTO betting_season_records (league_id, season, record) VALUES ($1,$2,$3) ON CONFLICT (league_id, season) DO NOTHING`, [leagueId, s.season, JSON.stringify(record)]);
  return true;
}

/** The same outcome finalizing the season would have given: what was never decided is void. */
function recordedLegResult(leg: Leg, r: SeasonRecord): LegResult {
  if (leg.game) {
    const key = gameKey(leg.game.week, leg.game.home, leg.game.away);
    const score = r.voids.includes(key) ? undefined : r.scores[key];
    return score ? settleGameLeg(leg, score) : "void";
  }
  if (leg.kind === "division") return r.divisionWinners.length ? (r.divisionWinners.includes(leg.team!) ? "won" : "lost") : "void";
  return r.champion ? (r.champion === leg.team ? "won" : "lost") : "void";
}

/** Retries, at any later checkpoint, the bets a failed finalization left open. Idempotent; a season with none costs one query. */
export async function settleEndedSeasons(c: pg.PoolClient, leagueId: string, currentSeason: number): Promise<number> {
  const due = await c.query<BetRow & { user_id: string; record: SeasonRecord }>(
    `SELECT b.*, r.record FROM bets b JOIN betting_season_records r ON r.league_id = b.league_id AND r.season = b.season
      WHERE b.league_id = $1 AND b.status = 'open' AND b.season < $2 ORDER BY b.user_id, b.placed_at`,
    [leagueId, currentSeason],
  );
  let settled = 0;
  for (const b of due.rows) {
    // each bet stands alone: one that cannot be posted never holds the others
    await c.query("SAVEPOINT betting_held_bet");
    try {
      await wallet.lockAccount(c, W(leagueId, b.user_id));
      const results = b.legs.map((l) => recordedLegResult(l, b.record));
      const out = settleFromLegs(Number(b.stake), b.legs, results);
      const posted = await applySettlement(c, leagueId, b.user_id, b.id, Number(b.stake), out.status, out.totalReturn, results);
      await c.query("RELEASE SAVEPOINT betting_held_bet");
      if (posted) settled++;
    } catch (err) {
      await c.query("ROLLBACK TO SAVEPOINT betting_held_bet");
      // eslint-disable-next-line no-console
      console.error(`league ${leagueId}: held bet ${b.id} could not be settled (it stays held)`, err instanceof Error ? err.message : err);
    }
  }
  return settled;
}

/** Kept for callers that settle "what is decided now" without a block (tests, tools). */
export const settleOpenBets = (c: pg.PoolClient, leagueId: string, s: LeagueState): Promise<number> => settleAtCheckpoint(c, leagueId, s);

/** The season is over: settle everything that can be, and void what was never decided. Called before the rollover clears the games. */
export const finalizeEndedSeason = (c: pg.PoolClient, leagueId: string, s: LeagueState): Promise<number> => settleAtCheckpoint(c, leagueId, s, [], { force: true });

/**
 * PRIVACY. A bet is posted at the checkpoint, but its owner may not have been shown the games it depends on. Those bets are
 * "hidden": they appear as open, their stake counts as reserved and at risk, and a payout they would have received is not in the
 * available points they see or may spend. The moment the owner's own reveals cover a bet it stops being hidden. Judged only from
 * that owner's reveal markers (never anyone else's), and never from a bet of a season the league has left (those results are public).
 */
async function hiddenSettled(c: pg.PoolClient | typeof pool, leagueId: string, s: LeagueState, userId: string): Promise<BetRow[]> {
  const rows = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND season = $3 AND status IN ('won','lost','push','void')`, [leagueId, userId, s.season]);
  return rows.rows.filter((b) => !betDisclosed(b, s));
}

/** The GM seats whose reveals judge a user: their own; someone with no human seat is judged by every human GM's. */
async function gmsOf(c: pg.PoolClient | typeof pool, leagueId: string, s: LeagueState, userId: string): Promise<string[]> {
  const humans = s.gms.filter((g) => g.isHuman).map((g) => g.id);
  const r = await c.query<{ gm_id: string }>(`SELECT gm_id FROM franchises WHERE league_id = $1 AND user_id = $2`, [leagueId, userId]);
  const gm = r.rows[0]?.gm_id;
  return gm && humans.includes(gm) ? [gm] : humans;
}

/** The balance a participant is shown: the ledger's, less what only a hidden (not yet revealed) result would have changed. */
async function shownBalance(c: pg.PoolClient, leagueId: string, s: LeagueState, userId: string) {
  const raw = await balanceOf(c, leagueId, userId);
  const eff = hiddenEffect(await hiddenSettled(c, leagueId, s, userId));
  return { ...raw, available: raw.available - eff.back, reserved: raw.reserved + eff.stake, settledNet: raw.settledNet - eff.net };
}

/** What hiding those bets takes out of the balance the participant sees. */
function hiddenEffect(hidden: readonly BetRow[]) {
  let back = 0;
  let stake = 0;
  let net = 0;
  const open = { singles: 0, futures: 0 };
  for (const b of hidden) {
    const st = Number(b.stake);
    const ret = Number(b.returned ?? 0);
    back += ret;
    stake += st;
    if (b.status === "won" || b.status === "lost") net += ret - st;
    if (b.type === "future") open.futures += st;
    else open.singles += st;
  }
  return { back, stake, net, open };
}

async function applySettlement(c: pg.PoolClient, leagueId: string, userId: string, betId: string, stake: number, status: "won" | "lost" | "push" | "void", back: number, legResults: (LegResult | null)[]): Promise<boolean> {
  const upd = await c.query(
    `UPDATE bets SET status = $3, returned = $4, leg_results = $5, settled_at = now() WHERE id = $1 AND league_id = $2 AND status = 'open'`,
    [betId, leagueId, status, back, JSON.stringify(legResults)],
  );
  if (!upd.rowCount) return false;
  if (status === "won" || status === "lost") await wallet.settle(c, W(leagueId, userId), `bet:${betId}`, back);
  else await wallet.release(c, W(leagueId, userId), `bet:${betId}`);
  return true;
}

/**
 * A corrected result for a bet that has already settled: re-settles it from the corrected leg results and posts only the
 * difference, once per correction id (a repeat is a no-op). A debit larger than what is available is applied as far as
 * the balance allows and the shortfall is recorded on the ledger row, never a negative balance.
 */
export async function correctSettledBet(c: pg.PoolClient, leagueId: string, betId: string, correctionId: string, corrected: LegResult[]): Promise<boolean> {
  const r = await c.query<BetRow & { user_id: string }>(`SELECT * FROM bets WHERE id = $1 AND league_id = $2 FOR UPDATE`, [betId, leagueId]);
  const b = r.rows[0];
  if (!b || b.status === "open") throw new Refusal("That bet has not settled.", "not_settled");
  if (corrected.length !== b.legs.length) throw new Refusal("One result per leg.", "bad_request");
  const out = settleFromLegs(Number(b.stake), b.legs, corrected);
  const delta = out.totalReturn - Number(b.returned ?? 0);
  const done = await c.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = $3`, [leagueId, b.user_id, `bet:${betId}:correct:${correctionId}`]);
  if (done.rowCount) return false;
  await wallet.correct(c, W(leagueId, b.user_id), { delta, key: `bet:${betId}:correct:${correctionId}`, ref: ["bet", betId], meta: { from: b.status, to: out.status } });
  await c.query(`UPDATE bets SET status = $3, returned = $4, leg_results = $5 WHERE id = $1 AND league_id = $2`, [betId, leagueId, out.status, out.totalReturn, JSON.stringify(corrected)]);
  return true;
}

/** A game that will not be played: every open leg on it settles void. Idempotent. */
export async function voidGame(c: pg.PoolClient, leagueId: string, season: number, game: { week: number; home: string; away: string }, reason: string): Promise<void> {
  await c.query(`INSERT INTO betting_game_voids (league_id, season, game_key, reason) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [leagueId, season, gameKey(game.week, game.home, game.away), reason.slice(0, 200)]);
}

/* ------------------------------ interfaces for the rest of the server ------------------------------ */

/**
 * Event shop interface, part 1. Call in the SAME transaction as a purchase, before it commits. Refuses (409, nothing
 * recorded) when an accepted, unsettled wager of this participant depends on any affected team. The wager is never
 * canceled to make room for the purchase.
 */
export async function assertNoDependentOpenBets(c: pg.PoolClient, leagueId: string, userId: string, teams: readonly string[], season?: number): Promise<void> {
  // The buyer's wallet row is locked FIRST, exactly as a placement locks it, so the two serialise: whichever holds the row
  // finishes before the other reads. A bet placed first is seen here (the purchase is refused); a purchase committed first
  // leaves its exclusion for the bet to see. With no account and betting off there can be no bet to depend on.
  const has = await c.query(`SELECT 1 FROM points_accounts WHERE league_id = $1 AND user_id = $2 FOR UPDATE`, [leagueId, userId]);
  if (!has.rowCount) {
    if (!bettingEnabled()) return;
    await wallet.lockAccount(c, W(leagueId, userId));
  }
  const r = await c.query(`SELECT 1 FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' ${season === undefined ? "" : "AND season = $4"} AND affects && $3::text[] LIMIT 1`, season === undefined ? [leagueId, userId, [...teams]] : [leagueId, userId, [...teams], season]);
  if (r.rowCount) throw new ActionError("You have an open bet that depends on a team this event affects. Wait for it to settle before buying this event.", 409);
}

/**
 * Event shop interface, part 2. Records that `userId` bought an event for or against each team this season, which
 * makes each ineligible for their NEW bets until the season ends. Permanent: canceling anything never removes it.
 */
export async function recordEventPurchaseExclusion(c: pg.PoolClient, input: { leagueId: string; season: number; userId: string; teams: readonly { team: string; relation: "for" | "against" }[]; sourceRef: string }): Promise<void> {
  for (const t of input.teams) {
    await c.query(
      `INSERT INTO betting_team_exclusions (league_id, season, user_id, team_code, relation, source_ref) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [input.leagueId, input.season, input.userId, t.team, t.relation, input.sourceRef],
    );
  }
}

/**
 * Fortune shop, own team: a Boost or Protect is refused while an open bet of the buyer's depends on that team in a block it would
 * land in. `afterDeadline` names those blocks: false for the preseason roll's, true for the deadline roll's. A season future spans both.
 * Same lock as `assertNoDependentOpenBets`, so it serialises with placement the same way.
 */
export async function assertNoOpenBetsOnOwnBlock(c: pg.PoolClient, leagueId: string, userId: string, team: string, season: number, afterDeadline: readonly boolean[], deadlineWeek: number): Promise<void> {
  const has = await c.query(`SELECT 1 FROM points_accounts WHERE league_id = $1 AND user_id = $2 FOR UPDATE`, [leagueId, userId]);
  if (!has.rowCount) {
    if (!bettingEnabled()) return;
    await wallet.lockAccount(c, W(leagueId, userId));
  }
  const r = await c.query<{ legs: Leg[] }>(`SELECT legs FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND season = $3 AND $4 = ANY(affects)`, [leagueId, userId, season, team]);
  if (r.rows.some((x) => x.legs.some((l) => !l.game || afterDeadline.includes(l.game.week > deadlineWeek)))) {
    throw new ActionError("You have an open bet on your own team in the block this would land in. Wait for it to settle before buying.", 409);
  }
}

/** Open bets that would be bets against a team this participant now holds (a seat change). Reported, never silently canceled. */
export async function openBetsAgainst(c: pg.PoolClient, leagueId: string, userId: string, newTeam: string): Promise<string[]> {
  const r = await c.query<{ id: string; legs: Leg[] }>(`SELECT id, legs FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND $3 = ANY(affects)`, [leagueId, userId, newTeam]);
  return r.rows.map((x) => x.id);
}
