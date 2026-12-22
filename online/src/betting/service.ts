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
import { revealedWeek, visibleBracket, visibleGames } from "@/state/reveal.ts";

import { ActionError, pool, readLeague } from "../db.js";
import { BETTING_CONFIG, MAX_PAYOUT, MAX_STAKE, MIN_STAKE, QUOTE_TTL_MS, MAX_PARLAY_LEGS, MIN_PARLAY_LEGS, HOLD, bettingEnabled, enabledMarkets, exposureLimits, gateOfLeg, type MarketKind } from "./config.js";
import { ACTIVATION_REFUSAL, checkActivation } from "./prerequisites.js";
import { closeWindow } from "./close.js";
import { assertTurn, draftView, ensureDraft, exclusivityOn, lockDraft, recordTurn, sweepDraft, type DraftRow } from "./draft.js";
import { claimsOf, marketKey, offeringKey } from "./draftRules.js";
import { ECONOMY_CONFIG } from "../economy/config.js";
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
import { futuresLockKey, windowOf, type Window } from "./windows.js";
export { closeMarketsForJobs } from "./close.js";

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
      .map((p) => ({ position: p.position, overall: p.overall, nfl_team: p.nfl_team })),
    schedule: s.schedule.filter((g) => g.phase === "REG").map((g) => ({ week: g.week, homeTeam: g.homeTeam, awayTeam: g.awayTeam })),
    teams: teamMapOf(s),
    talentScale: talentScaleOf(s.config),
  };
}

const futuresOffered = (s: LeagueState): boolean => formatOf(s.config) === "nfl" && Object.keys(s.teams).length === 32;

const fmtOdds = (x: number): string => (x / 100).toFixed(2);
const fmtLine = (n: number): string => (n > 0 ? `+${n}` : String(n));

/* ------------------------------ legs ------------------------------ */

function legFromRequest(req: LegRequest, input: PricingInput, win: Window | null, s: LeagueState): Leg {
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
async function activationFor(leagueId: string) {
  return checkActivation(leagueId);
}
function assertMarketsOpen(reqs: readonly LegRequest[]): void {
  const on = enabledMarkets();
  const need = new Set<MarketKind>(reqs.map((r) => gateOfLeg(r.kind)));
  if (reqs.length > 1) need.add("parlay");
  for (const k of need) if (!on.has(k)) throw new Refusal(`${k === "future" ? "Season futures aren't" : k === "parlay" ? "Parlays aren't" : `The ${k} market isn't`} available yet.`, "market_off");
}

async function exclusionsOf(c: pg.PoolClient | typeof pool, leagueId: string, season: number, userId: string): Promise<Map<string, string>> {
  const r = await c.query<{ team_code: string; relation: string }>(`SELECT team_code, relation FROM betting_team_exclusions WHERE league_id = $1 AND season = $2 AND user_id = $3`, [leagueId, season, userId]);
  const m = new Map<string, string>();
  for (const row of r.rows) m.set(row.team_code, m.has(row.team_code) ? "bought events for and against" : `bought an event ${row.relation}`);
  return m;
}

/* ------------------------------ quotes ------------------------------ */

const SECRET = process.env.BETTING_QUOTE_SECRET ?? process.env.SESSION_SECRET ?? "dev-only-insecure-secret";

interface TokenBody {
  l: string;
  u: string;
  exp: number;
  stake: number;
  legs: LegRequest[];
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
function priceSlip(leagueId: string, s: LeagueState, reqs: LegRequest[], stake: number) {
  assertMarketsOpen(reqs);
  const input = pricingInputOf(leagueId, s);
  const win = windowOf(s);
  const legs = reqs.map((r) => legFromRequest(r, input, win, s));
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

/** Open (unsettled) points per limit bucket for the current season: singles and parlays together, and futures on their own. */
async function exposureOf(c: pg.PoolClient | typeof pool, leagueId: string, userId: string, season: number): Promise<{ singles: number; futures: number }> {
  const r = await c.query<{ future: boolean; sum: string }>(`SELECT (type = 'future') AS future, COALESCE(SUM(stake),0) AS sum FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND season = $3 GROUP BY 1`, [leagueId, userId, season]);
  const out = { singles: 0, futures: 0 };
  for (const row of r.rows) if (row.future) out.futures = Number(row.sum); else out.singles = Number(row.sum);
  return out;
}

export const settlementRules = [
  "Points only. Nothing here has cash value and nothing can be bought, sold, redeemed or transferred.",
  "A bet settles when YOU have revealed the result, under the same reveal rules as the rest of the game, never earlier.",
  "Moneyline: a tie is returned (a push). Spread and total: a result exactly on the number is returned.",
  "A parlay needs every leg to win. A returned leg drops out at 1.00; if every leg is returned, so is the stake.",
  "A canceled game returns the stake on that leg. A corrected result is re-settled and the difference is posted to your ledger.",
  "Division futures settle when you have revealed the last regular-season week; a title future when you have revealed the champion, or sooner if you have revealed that the team is out.",
  `Total return is capped at ${MAX_PAYOUT} points per bet; the quote says when the cap applies.`,
];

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
  if (!a.ok) throw new ActionError(ACTIVATION_REFUSAL, 503);
}

export async function quoteBet(leagueId: string, userId: string, body: { legs?: unknown; stake?: unknown }) {
  const loaded = await readLeague(leagueId);
  if (!loaded) throw new ActionError("No such league.", 404);
  const s = loaded.state;
  try {
    await requireActivation(leagueId);
    const seat = await seatOf(pool, leagueId, userId, s);
    const reqs = cleanRequests(body.legs);
    const stake = checkStake(body.stake);
    const excluded = await exclusionsOf(pool, leagueId, s.season, userId);
    const slip = priceSlip(leagueId, s, reqs, stake);
    checkSlip(slip, seat, excluded);
    const { terms, type, window } = slip;
    checkStakeFor(type, stake, null);
    const taken = !exclusivityOn() ? { rowCount: 0 } : await pool.query(`SELECT 1 FROM betting_claims WHERE league_id = $1 AND window_key = $2 AND offering_key = ANY($3)`, [leagueId, window!.lockKey, claimsOf(terms.legs)]);
    if (taken.rowCount) throw new Refusal("Someone else already took that selection.", "taken");
    if (await isLocked(pool, leagueId, [window!.lockKey, futuresLockKey(s.season)].filter((k) => k !== futuresLockKey(s.season) || type === "future"))) throw new Refusal("That market has closed.", "market_closed");
    const exp = Date.now() + QUOTE_TTL_MS;
    const payload = b64(JSON.stringify({ l: leagueId, u: userId, exp, stake, legs: reqs, h: termsHash(terms.legs) } satisfies TokenBody));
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


async function pickTimeoutOf(leagueId: string): Promise<number> {
  const r = await pool.query<{ h: number }>(`SELECT pick_timeout_hours AS h FROM leagues WHERE id = $1`, [leagueId]);
  return r.rows[0]?.h ?? 24;
}

/**
 * Claims every offering a slip names, in the caller's transaction. The primary key of betting_claims is the exclusivity: an
 * offering that is already held makes this refuse (and the caller's rollback undoes everything). Nobody may hold both sides of
 * one market.
 */
async function claimOfferings(c: pg.PoolClient, leagueId: string, windowKey: string, userId: string, betId: string, legs: readonly Leg[]): Promise<void> {
  if (!exclusivityOn()) return;
  for (const m of new Set(legs.map(marketKey).filter((x): x is string => !!x))) {
    const held = await c.query(`SELECT 1 FROM betting_claims WHERE league_id = $1 AND window_key = $2 AND user_id = $3 AND market_key = $4`, [leagueId, windowKey, userId, m]);
    if (held.rowCount) throw new Refusal("You already hold a side of that market. You can't take both sides.", "both_sides");
  }
  for (const leg of legs) {
    const key = offeringKey(leg);
    const ins = await c.query(
      `INSERT INTO betting_claims (league_id, window_key, offering_key, market_key, user_id, bet_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [leagueId, windowKey, key, marketKey(leg), userId, betId],
    );
    if (!ins.rowCount) throw new Refusal("Someone else already took that selection.", "taken");
  }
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
    await ensureDraft(leagueId, s, window.lockKey);
    const pickTimeout = await pickTimeoutOf(leagueId);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await shareWindows(c, leagueId, [window.lockKey]);
      const draft = await lockDraft(c, leagueId, window.lockKey, pickTimeout);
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
    const slip = priceSlip(leagueId, s, tok.legs, tok.stake);
    const { terms, type, window } = slip;
    if (!window) throw new Refusal("Betting is closed right now.", "market_closed");
    if (termsHash(terms.legs) !== tok.h) throw new Refusal("The price moved since you were quoted. Ask for a new quote.", "stale_quote");
    const windowKeys = [type === "future" ? futuresLockKey(s.season) : window.lockKey];
    await ensureDraft(leagueId, s, window.lockKey);
    const pickTimeout = await pickTimeoutOf(leagueId);

    // ---- the transaction: window (FOR SHARE NOWAIT) -> wallet (FOR UPDATE) -> committed exclusions -> insert ----
    // It never takes the league's own row lock, so a placement cannot delay an advancement or invalidate a prepared block.
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await shareWindows(c, leagueId, windowKeys);
      await c.query(`SET LOCAL lock_timeout = '20s'`);
      const seat = await seatOf(c, leagueId, userId, s);
      const bal = await wallet.lockAccount(c, W(leagueId, userId));
      // the same key again is the same bet: answered from the record, debited once
      const prior = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND placement_key = $3`, [leagueId, userId, key]);
      if (prior.rows[0]) {
        const replayBalance = await balanceOf(c, leagueId, userId);
        await c.query("COMMIT");
        return { bet: betView(prior.rows[0], s.season), balance: replayBalance, replay: true };
      }
      const excluded = await exclusionsOf(c, leagueId, s.season, userId);
      checkSlip(slip, seat, excluded);
      // THE DRAFT: it must be this user's turn, at the version they were shown, and every offering the slip names must still be
      // unclaimed. All of it is judged under the draft row's lock, in this transaction, so a refusal leaves the board, the turn
      // and every balance exactly as they were.
      const draft = await lockDraft(c, leagueId, window.lockKey, pickTimeout);
      assertTurn(draft, userId, body.turn);
      checkStakeFor(type, terms.stake, bal.available);
      if (bal.available < terms.stake) throw new Refusal("You don't have enough available points for that.", "insufficient");
      const lim = exposureLimits();
      const open = await exposureOf(c, leagueId, userId, s.season);
      if (type === "future") {
        if (open.futures + terms.stake > lim.futures) throw new Refusal(`That would put more than ${lim.futures} points at risk on season futures at once.`, "exposure");
      } else if (open.singles + terms.stake > lim.singles) {
        throw new Refusal(`That would put more than ${lim.singles} points at risk at once.`, "exposure");
      }
      const id = `bet_${randomUUID()}`;
      await c.query(
        `INSERT INTO bets (id, league_id, user_id, season, bettor_team, bettor_gm, type, stake, odds_x100, total_return, capped, legs, affects, placement_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, leagueId, userId, s.season, seat.teamCode, seat.gmId, type, terms.stake, terms.oddsX100, terms.totalReturn, terms.capped, JSON.stringify(terms.legs), [...new Set(terms.legs.flatMap((l) => l.affects))], key],
      );
      await wallet.reserve(c, W(leagueId, userId), { amount: terms.stake, key: `bet:${id}`, ref: ["bet", id] });
      await claimOfferings(c, leagueId, window.lockKey, userId, id, terms.legs);
      const next = await recordTurn(c, draft, "pick");
      const row = await c.query<BetRow>(`SELECT * FROM bets WHERE id = $1`, [id]);
      const balance = await balanceOf(c, leagueId, userId);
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
  if (r.status === "open") return `Open. If it wins it returns ${r.total_return} points (${Number(r.total_return) - stake} profit); it settles when you reveal the result.`;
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
  const gates = enabledMarkets();
  const win = windowOf(s);
  const locked = win ? await isLocked(pool, leagueId, [win.lockKey]) : true;
  const open = !!win && !locked && activation.ok;
  const excluded = await exclusionsOf(pool, leagueId, s.season, userId);
  const input = pricingInputOf(leagueId, s);
  const ctx = { ownTeam: seat.teamCode, excluded, teams: input.teams };
  const why = (req: LegRequest): string | null => {
    try {
      assertLegAllowed(legFromRequest(req, input, win, s), ctx);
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
  if (open) {
    await ensureDraft(leagueId, s, win!.lockKey);
    await sweepDraft(leagueId, win!.lockKey, await pickTimeoutOf(leagueId));
    for (const r of (await pool.query<{ offering_key: string }>(`SELECT offering_key FROM betting_claims WHERE league_id = $1 AND window_key = $2`, [leagueId, win!.lockKey])).rows) claimed.add(r.offering_key);
    draftRow = (await pool.query<DraftRow>(`SELECT * FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win!.lockKey])).rows[0] ?? null;
    if (draftRow) for (const r of (await pool.query<{ id: string; name: string }>(`SELECT id, name FROM users WHERE id = ANY($1)`, [draftRow.cursor.order])).rows) names.set(r.id, r.name);
  }
  const games = !open
    ? []
    : input.schedule
        .filter((g) => g.week >= win!.firstWeek && g.week <= win!.lastWeek)
        .map((g) => {
          const game = gameKey(g.week, g.homeTeam, g.awayTeam);
          const mk = (kind: "moneyline" | "spread" | "total", side: "home" | "away" | "over" | "under") => {
            const leg = legFromRequest({ kind, game, side }, input, win, s);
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
  if (open && gates.has("future") && win!.futures && futuresOffered(s) && !(await isLocked(pool, leagueId, [futuresLockKey(s.season)]))) {
    const fut = (kind: "division" | "champion") =>
      Object.keys(input.teams).sort().map((team) => {
        const leg = legFromRequest({ kind, team }, input, win, s);
        if (claimed.has(offeringKey(leg))) return null;
        return { req: { kind, team }, team, text: leg.text, odds: leg.oddsX100 / 100, division: `${input.teams[team]!.conference} ${input.teams[team]!.division}`, blocked: why({ kind, team }) };
      }).filter((m): m is NonNullable<typeof m> => m !== null);
    futures = { division: fut("division"), champion: fut("champion") };
  }
  // Looking must never open an account while betting is unavailable: a starting grant is the wallet's first movement.
  const hasAccount = (await pool.query(`SELECT 1 FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, userId])).rowCount;
  if (!activation.ok && !hasAccount) {
    const lim0 = exposureLimits();
    return {
      season: s.season,
      ownTeam: seat.teamCode,
      balance: { available: 0, reserved: 0, settledNet: 0, maxExposure: lim0.singles, exposureLeft: lim0.singles, futuresExposure: 0, maxFuturesExposure: lim0.futures, futuresExposureLeft: lim0.futures },
      limits: { minStake: MIN_STAKE, maxStake: MAX_STAKE, maxPayout: MAX_PAYOUT, parlayLegs: [MIN_PARLAY_LEGS, MAX_PARLAY_LEGS], startingBalance: ECONOMY_CONFIG.startingBalance, maxParlayStake: BETTING_CONFIG.maxParlayStake, maxShareOfAvailable: BETTING_CONFIG.maxShareOfAvailable, maxFuturesShareOfAvailable: BETTING_CONFIG.maxFuturesShareOfAvailable, hold: HOLD, provisional: true },
      markets: { enabled: [...gates] },
      activation: { ok: false, missing: activation.missing.map((m) => m.label) },
      window: null,
      draft: null,
      closedReason: ACTIVATION_REFUSAL,
      games: [] as typeof games,
      futures: null as unknown,
      excludedTeams: [] as { team: string; reason: string }[],
      sealedCount: 0,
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
    await settleUser(account, leagueId, fresh, userId);
    const balance = await balanceOf(account, leagueId, userId);
    const exposure = await exposureOf(account, leagueId, userId, s.season);
    const bets = await account.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 ORDER BY placed_at DESC LIMIT 200`, [leagueId, userId]);
    await account.query("COMMIT");
    const lim = exposureLimits();
    return {
      season: s.season,
      ownTeam: seat.teamCode,
      balance: {
        available: balance.available,
        reserved: balance.reserved,
        settledNet: balance.settledNet,
        maxExposure: lim.singles,
        exposureLeft: Math.max(0, lim.singles - exposure.singles),
        futuresExposure: exposure.futures,
        maxFuturesExposure: lim.futures,
        futuresExposureLeft: Math.max(0, lim.futures - exposure.futures),
      },
      limits: { minStake: MIN_STAKE, maxStake: MAX_STAKE, maxPayout: MAX_PAYOUT, parlayLegs: [MIN_PARLAY_LEGS, MAX_PARLAY_LEGS], startingBalance: ECONOMY_CONFIG.startingBalance, maxParlayStake: BETTING_CONFIG.maxParlayStake, maxShareOfAvailable: BETTING_CONFIG.maxShareOfAvailable, maxFuturesShareOfAvailable: BETTING_CONFIG.maxFuturesShareOfAvailable, hold: HOLD, provisional: true },
      markets: { enabled: [...gates] },
      activation: { ok: activation.ok, missing: activation.missing.map((m) => m.label) },
      window: open ? describeWindow(win, s) : null,
      draft: draftView(draftRow, userId, names),
      closedReason: !activation.ok
        ? ACTIVATION_REFUSAL
        : open
          ? null
          : win
            ? "This block of games has been simulated at its checkpoint, so its markets are closed."
            : "No markets are open at this stage. They open for the next block of games after the previous checkpoint.",
      games,
      futures,
      excludedTeams: [...excluded.entries()].map(([team, reason]) => ({ team, reason: `You ${reason} ${team} this season.` })),
      sealedCount: bets.rows.filter((b) => b.status === "sealed").length,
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
 * Settles one participant's open bets of the CURRENT season from what they have revealed, and nothing else. The caller holds
 * the participant's wallet row. A bet from a season the league has since left is never touched here: it was sealed before the
 * rollover (`sealEndedSeason`), or it is held as unresolved, but it is never refunded merely because a year went by.
 */
async function settleUser(c: pg.PoolClient, leagueId: string, s: LeagueState, userId: string, as: Revealed | null = null): Promise<number> {
  const open = await c.query<BetRow & { user_id: string }>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND season = $3 ORDER BY placed_at`, [leagueId, userId, s.season]);
  if (!open.rowCount) return 0;
  const voidRows = await c.query<{ game_key: string }>(`SELECT game_key FROM betting_game_voids WHERE league_id = $1 AND season = $2`, [leagueId, s.season]);
  const voids = new Set(voidRows.rows.map((r) => r.game_key));
  const rv = as ?? revealedFor(s, (await revealersFor(c, leagueId, s, [userId])).get(userId)!);
  let settled = 0;
  for (const b of open.rows) {
    const results = b.legs.map((l) => legResult(l, s, rv, voids));
    if (!results.includes("lost") && results.some((r) => r === null)) continue;
    const out = settleFromLegs(Number(b.stake), b.legs, results.map((r) => r ?? "void"));
    // a leg that is still unknown on a lost parlay is not reported as void: only the known ones are recorded
    if (await applySettlement(c, leagueId, userId, b.id, Number(b.stake), out.status, out.totalReturn, results.map((r) => r ?? null))) settled++;
  }
  return settled;
}

/** Settles every participant with open bets (or one), each under their own wallet row, in ascending user order. */
export async function settleOpenBets(c: pg.PoolClient, leagueId: string, s: LeagueState, userId?: string): Promise<number> {
  const users = userId
    ? [userId]
    : (await c.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM bets WHERE league_id = $1 AND status = 'open' AND season = $2 ORDER BY user_id`, [leagueId, s.season])).rows.map((r) => r.user_id);
  let n = 0;
  for (const u of users) {
    await wallet.lockAccount(c, W(leagueId, u));
    n += await settleUser(c, leagueId, s, u);
  }
  return n;
}

/**
 * THE AUTHORITATIVE RESULT of one leg, from the league's own saved games and bracket, never from anyone's reveal state.
 * Used only to seal a bet once its season is over. A game that was never played (or has no record) settles void: a canceled
 * game returns its stake, which is the rule for any canceled game; it is not a refund of convenience.
 */
function authoritativeLegResult(leg: Leg, s: LeagueState, voids: Set<string>): LegResult {
  if (leg.game) {
    if (voids.has(gameKey(leg.game.week, leg.game.home, leg.game.away))) return "void";
    const g = s.games.find((x) => x.phase === "REG" && x.week === leg.game!.week && x.homeTeam === leg.game!.home && x.awayTeam === leg.game!.away);
    return g?.played ? settleGameLeg(leg, { homeScore: g.homeScore, awayScore: g.awayScore }) : "void";
  }
  if (leg.kind === "division") {
    const st = authoritativeStandings({ teams: s.teams, config: s.config, games: s.games });
    if (!st) return "void"; // no complete regular season to read a division winner from
    return [...st.AFC.divisionWinners, ...st.NFC.divisionWinners].includes(leg.team!) ? "won" : "lost";
  }
  // champion
  const b = s.bracket;
  if (b?.champion) return b.champion === leg.team ? "won" : "lost";
  return "void"; // the postseason never produced a champion: nothing to settle against
}

/**
 * FINALIZATION BEFORE ROLLOVER. Called by `withLeague` under the league row lock, before any action that runs while the
 * season is over but not yet rolled (the stage the rollover leaves from), while the season's games and bracket still exist.
 *
 * For every participant with open bets of the ending season, in ascending user order, each under their own wallet row:
 *   1. a bet the owner's own reveals already cover is settled exactly as it would have been (they have seen what it depends on);
 *   2. every other bet is SEALED: its authoritative outcome is stored on the bet and posted nowhere. Their points stay set aside
 *      and nothing in any response, ledger row or balance distinguishes a sealed winner from a sealed loser. It is posted only
 *      when the owner asks (`revealSealed`), which is their own reveal of their own bets;
 *   3. a participant with no seat any more has no one to keep it from, so their outcome posts directly.
 *
 * It reads results; it never feeds a quote, an acceptance, an AI decision or a market. Idempotent.
 */
export async function sealEndedSeason(c: pg.PoolClient, leagueId: string, s: LeagueState): Promise<{ settled: number; sealed: number }> {
  const users = (await c.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM bets WHERE league_id = $1 AND status = 'open' AND season = $2 ORDER BY user_id`, [leagueId, s.season])).rows.map((r) => r.user_id);
  if (!users.length) return { settled: 0, sealed: 0 };
  const voidRows = await c.query<{ game_key: string }>(`SELECT game_key FROM betting_game_voids WHERE league_id = $1 AND season = $2`, [leagueId, s.season]);
  const voids = new Set(voidRows.rows.map((r) => r.game_key));
  const humans = s.gms.filter((g) => g.isHuman).map((g) => g.id);
  const seats = await c.query<{ user_id: string; gm_id: string }>(`SELECT user_id, gm_id FROM franchises WHERE league_id = $1 AND user_id = ANY($2)`, [leagueId, users]);
  const seated = new Set(seats.rows.filter((r) => humans.includes(r.gm_id)).map((r) => r.user_id));
  let settled = 0;
  let sealed = 0;
  for (const u of users) {
    await wallet.lockAccount(c, W(leagueId, u));
    settled += await settleUser(c, leagueId, s, u);
    const rest = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND season = $3 ORDER BY placed_at FOR UPDATE`, [leagueId, u, s.season]);
    for (const b of rest.rows) {
      const results = b.legs.map((l) => authoritativeLegResult(l, s, voids));
      const out = settleFromLegs(Number(b.stake), b.legs, results);
      if (!seated.has(u)) {
        if (await applySettlement(c, leagueId, u, b.id, Number(b.stake), out.status, out.totalReturn, results)) settled++;
        continue;
      }
      const upd = await c.query(
        `UPDATE bets SET status = 'sealed', sealed_status = $3, sealed_return = $4, sealed_legs = $5, sealed_at = now() WHERE id = $1 AND league_id = $2 AND status = 'open'`,
        [b.id, leagueId, out.status, out.totalReturn, JSON.stringify(results)],
      );
      if (upd.rowCount) sealed++;
    }
  }
  return { settled, sealed };
}

/**
 * The owner reveals their own sealed bets (all of them, or one season's): each is posted exactly as if it had settled when
 * its games were watched. Idempotent; nobody else can do this for them, and nothing else posts a sealed bet.
 */
export async function revealSealed(leagueId: string, userId: string, body: { season?: unknown } = {}) {
  const season = body.season === undefined ? null : body.season;
  if (season !== null && (typeof season !== "number" || !Number.isInteger(season))) throw new ActionError("Name a season as a whole number, or none.", 400);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL lock_timeout = '20s'`);
    const has = await c.query(`SELECT 1 FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, userId]);
    if (!has.rowCount) throw new ActionError("Betting is for the GMs in this league.", 403);
    await wallet.lockAccount(c, W(leagueId, userId));
    const rows = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'sealed' ${season === null ? "" : "AND season = $3"} ORDER BY placed_at FOR UPDATE`, season === null ? [leagueId, userId] : [leagueId, userId, season]);
    let revealed = 0;
    for (const b of rows.rows) {
      const status = b.sealed_status as "won" | "lost" | "push" | "void";
      const upd = await c.query(`UPDATE bets SET status = $3, returned = $4, leg_results = $5, settled_at = now() WHERE id = $1 AND league_id = $2 AND status = 'sealed'`, [b.id, leagueId, status, b.sealed_return, JSON.stringify(b.sealed_legs)]);
      if (!upd.rowCount) continue;
      if (status === "won" || status === "lost") await wallet.settle(c, W(leagueId, userId), `bet:${b.id}`, Number(b.sealed_return));
      else await wallet.release(c, W(leagueId, userId), `bet:${b.id}`);
      revealed++;
    }
    const balance = await balanceOf(c, leagueId, userId);
    const bets = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 ORDER BY placed_at DESC LIMIT 200`, [leagueId, userId]);
    const now = (await c.query<{ season: number }>(`SELECT season FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]?.season ?? 0;
    await c.query("COMMIT");
    return { revealed, balance, bets: bets.rows.map((b) => betView(b, now)) };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw asActionError(err);
  } finally {
    c.release();
  }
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

/** Open bets that would be bets against a team this participant now holds (a seat change). Reported, never silently canceled. */
export async function openBetsAgainst(c: pg.PoolClient, leagueId: string, userId: string, newTeam: string): Promise<string[]> {
  const r = await c.query<{ id: string; legs: Leg[] }>(`SELECT id, legs FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND $3 = ANY(affects)`, [leagueId, userId, newTeam]);
  return r.rows.map((x) => x.id);
}
