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
import { BETTING_CONFIG, MAX_OPEN_EXPOSURE, MAX_PAYOUT, MAX_STAKE, MIN_STAKE, QUOTE_TTL_MS, MAX_PARLAY_LEGS, MIN_PARLAY_LEGS, HOLD } from "./config.js";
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

function asActionError(err: unknown): unknown {
  if (err instanceof Refusal) return new ActionError(err.message, err.code === "stale_quote" ? 409 : 422);
  if (err instanceof WalletRefusal) return new ActionError(err.message, 422);
  if ((err as { code?: string } | null)?.code === "55P03") return new ActionError("The league is busy finishing something else, so nothing was saved. Try again in a moment.", 503);
  return err;
}

async function isLocked(c: pg.PoolClient | typeof pool, leagueId: string, keys: string[]): Promise<boolean> {
  const r = await c.query(`SELECT 1 FROM betting_market_locks WHERE league_id = $1 AND lock_key = ANY($2)`, [leagueId, keys]);
  return (r.rowCount ?? 0) > 0;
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
  if (available != null && stake > Math.max(0, Math.floor(available * BETTING_CONFIG.maxShareOfAvailable))) {
    throw new Refusal(`A bet can be at most ${Math.round(BETTING_CONFIG.maxShareOfAvailable * 100)}% of your available points (${Math.floor(available * BETTING_CONFIG.maxShareOfAvailable)} right now).`, "stake_limit");
  }
}

/** Prices and validates a whole slip against the league as it is now. */
function buildTerms(leagueId: string, s: LeagueState, seat: Seat, excluded: Map<string, string>, reqs: LegRequest[], stake: number) {
  const input = pricingInputOf(leagueId, s);
  const win = windowOf(s);
  const legs = reqs.map((r) => legFromRequest(r, input, win, s));
  const ctx = { ownTeam: seat.teamCode, excluded, teams: input.teams };
  for (const l of legs) assertLegAllowed(l, ctx);
  const isFuture = legs.some((l) => !GAME_KINDS.includes(l.kind));
  if (isFuture && legs.length > 1) throw new Refusal("A future is placed on its own.", "parlay_futures");
  if (legs.length > 1) assertParlayAllowed(legs);
  return { terms: priced(stake, legs), type: isFuture ? ("future" as const) : legs.length > 1 ? ("parlay" as const) : ("single" as const), window: win };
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

export async function quoteBet(leagueId: string, userId: string, body: { legs?: unknown; stake?: unknown }) {
  const loaded = await readLeague(leagueId);
  if (!loaded) throw new ActionError("No such league.", 404);
  const s = loaded.state;
  try {
    const seat = await seatOf(pool, leagueId, userId, s);
    const reqs = cleanRequests(body.legs);
    const stake = checkStake(body.stake);
    const excluded = await exclusionsOf(pool, leagueId, s.season, userId);
    const { terms, type, window } = buildTerms(leagueId, s, seat, excluded, reqs, stake);
    checkStakeFor(type, stake, null);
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

export async function placeBet(leagueId: string, userId: string, body: { token?: unknown; key?: unknown }) {
  if (typeof body.key !== "string" || body.key.length < 8 || body.key.length > 80) throw new ActionError("Send an idempotency key (8-80 characters) with every bet.", 400);
  const key = body.key;
  return underLeagueLock(leagueId, async (c, s) => {
    if (s.pause) throw new ActionError("The commissioner has paused this league.", 423);
    const seat = await seatOf(c, leagueId, userId, s);
    await ensureAccount(c, leagueId, userId);
    // the same key again is the same bet: answered from the record, debited once
    const prior = await c.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 AND placement_key = $3`, [leagueId, userId, key]);
    if (prior.rows[0]) return { bet: betView(prior.rows[0]), balance: await balanceOf(c, leagueId, userId), replay: true };

    const tok = readToken(body.token, leagueId, userId);
    const excluded = await exclusionsOf(c, leagueId, s.season, userId);
    const { terms, type, window } = buildTerms(leagueId, s, seat, excluded, tok.legs, tok.stake);
    if (!window) throw new Refusal("Betting is closed right now.", "market_closed");
    if (await isLocked(c, leagueId, [window.lockKey, ...(type === "future" ? [futuresLockKey(s.season)] : [])])) throw new Refusal("That market has closed at the league's checkpoint.", "market_closed");
    if (termsHash(terms.legs) !== tok.h) throw new Refusal("The price moved since you were quoted. Ask for a new quote.", "stale_quote");

    const bal = await balanceOf(c, leagueId, userId);
    checkStakeFor(type, terms.stake, bal.available);
    if (bal.available < terms.stake) throw new Refusal("You don't have enough available points for that.", "insufficient");
    if (bal.reserved + terms.stake > MAX_OPEN_EXPOSURE) throw new Refusal(`That would put more than ${MAX_OPEN_EXPOSURE} points at risk at once.`, "exposure");

    const id = `bet_${randomUUID()}`;
    await c.query(
      `INSERT INTO bets (id, league_id, user_id, season, bettor_team, bettor_gm, type, stake, odds_x100, total_return, capped, legs, affects, placement_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [id, leagueId, userId, s.season, seat.teamCode, seat.gmId, type, terms.stake, terms.oddsX100, terms.totalReturn, terms.capped, JSON.stringify(terms.legs), [...new Set(terms.legs.flatMap((l) => l.affects))], key],
    );
    await wallet.reserve(c, W(leagueId, userId), { amount: terms.stake, key: `bet:${id}`, ref: ["bet", id] });
    const row = await c.query<BetRow>(`SELECT * FROM bets WHERE id = $1`, [id]);
    return { bet: betView(row.rows[0]!), balance: await balanceOf(c, leagueId, userId), replay: false };
  });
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
}

function betView(r: BetRow) {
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
    legs: r.legs.map((l, i) => ({ text: l.text, odds: l.oddsX100 / 100, line: l.line ?? null, result: r.leg_results?.[i] ?? null, affects: l.affects })),
    returned: r.returned == null ? null : Number(r.returned),
    net: r.returned == null ? null : Number(r.returned) - stake,
    explanation: explain(r),
    placedAt: r.placed_at.toISOString(),
    settledAt: r.settled_at?.toISOString() ?? null,
  };
}

function explain(r: BetRow): string {
  const stake = Number(r.stake);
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
  const win = windowOf(s);
  const locked = win ? await isLocked(pool, leagueId, [win.lockKey]) : true;
  const open = !!win && !locked;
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
  const games = !open
    ? []
    : input.schedule
        .filter((g) => g.week >= win!.firstWeek && g.week <= win!.lastWeek)
        .map((g) => {
          const game = gameKey(g.week, g.homeTeam, g.awayTeam);
          const mk = (kind: "moneyline" | "spread" | "total", side: "home" | "away" | "over" | "under") => {
            const leg = legFromRequest({ kind, game, side }, input, win, s);
            return { req: { kind, game, side }, text: leg.text, odds: leg.oddsX100 / 100, line: leg.line ?? null, blocked: why({ kind, game, side }) };
          };
          return {
            game,
            week: g.week,
            home: g.homeTeam,
            away: g.awayTeam,
            markets: [mk("moneyline", "home"), mk("moneyline", "away"), mk("spread", "home"), mk("spread", "away"), mk("total", "over"), mk("total", "under")],
          };
        });
  let futures: unknown = null;
  if (open && win!.futures && futuresOffered(s) && !(await isLocked(pool, leagueId, [futuresLockKey(s.season)]))) {
    const fut = (kind: "division" | "champion") =>
      Object.keys(input.teams).sort().map((team) => {
        const leg = legFromRequest({ kind, team }, input, win, s);
        return { req: { kind, team }, team, text: leg.text, odds: leg.oddsX100 / 100, division: `${input.teams[team]!.conference} ${input.teams[team]!.division}`, blocked: why({ kind, team }) };
      });
    futures = { division: fut("division"), champion: fut("champion") };
  }
  const account = await pool.connect();
  try {
    await account.query("BEGIN");
    await account.query(`SET LOCAL lock_timeout = '20s'`);
    // settlement is published here, as the participant reveals results: under the league lock, from their own reveal markers
    await account.query(`SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE`, [leagueId]);
    const freshRow = (await account.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0];
    if (!freshRow) throw new ActionError("No such league.", 404);
    const fresh = freshRow.state;
    await ensureAccount(account, leagueId, userId);
    await settleOpenBets(account, leagueId, fresh, userId);
    const balance = await balanceOf(account, leagueId, userId);
    const bets = await account.query<BetRow>(`SELECT * FROM bets WHERE league_id = $1 AND user_id = $2 ORDER BY placed_at DESC LIMIT 200`, [leagueId, userId]);
    await account.query("COMMIT");
    return {
      season: s.season,
      ownTeam: seat.teamCode,
      balance: { available: balance.available, reserved: balance.reserved, settledNet: balance.settledNet, maxExposure: MAX_OPEN_EXPOSURE, exposureLeft: Math.max(0, MAX_OPEN_EXPOSURE - balance.reserved) },
      limits: { minStake: MIN_STAKE, maxStake: MAX_STAKE, maxPayout: MAX_PAYOUT, parlayLegs: [MIN_PARLAY_LEGS, MAX_PARLAY_LEGS], startingBalance: ECONOMY_CONFIG.startingBalance, maxParlayStake: BETTING_CONFIG.maxParlayStake, maxShareOfAvailable: BETTING_CONFIG.maxShareOfAvailable, hold: HOLD, provisional: true },
      window: open ? describeWindow(win, s) : null,
      closedReason: open ? null : win ? "This block of games has been simulated at its checkpoint, so its markets are closed." : "No markets are open at this stage. They open for the next block of games after the previous checkpoint.",
      games,
      futures,
      excludedTeams: [...excluded.entries()].map(([team, reason]) => ({ team, reason: `You ${reason} ${team} this season.` })),
      bets: bets.rows.map(betView),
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

export async function settleOpenBets(c: pg.PoolClient, leagueId: string, s: LeagueState, userId?: string): Promise<number> {
  // A bet from a season the league has since rolled past can no longer be read against that season's games. It is returned in
  // full, never lost: a result nobody could reveal is not a result. (The season's own reveals normally settle everything first.)
  const stale = await c.query<{ id: string; user_id: string; stake: string; legs: Leg[] }>(
    `SELECT id, user_id, stake, legs FROM bets WHERE league_id = $1 AND status = 'open' AND season < $2 ${userId ? "AND user_id = $3" : ""}`,
    userId ? [leagueId, s.season, userId] : [leagueId, s.season],
  );
  let refunded = 0;
  for (const b of stale.rows) {
    if (await applySettlement(c, leagueId, b.user_id, b.id, Number(b.stake), "void", Number(b.stake), b.legs.map(() => "void" as const))) refunded++;
  }
  const open = await c.query<BetRow & { user_id: string; bettor_gm: string | null }>(
    `SELECT * FROM bets WHERE league_id = $1 AND status = 'open' AND season = $2 ${userId ? "AND user_id = $3" : ""} ORDER BY placed_at`,
    userId ? [leagueId, s.season, userId] : [leagueId, s.season],
  );
  if (!open.rowCount) return refunded;
  const voidRows = await c.query<{ game_key: string }>(`SELECT game_key FROM betting_game_voids WHERE league_id = $1 AND season = $2`, [leagueId, s.season]);
  const voids = new Set(voidRows.rows.map((r) => r.game_key));
  const humans = s.gms.filter((g) => g.isHuman).map((g) => g.id);
  const seats = await c.query<{ user_id: string; gm_id: string }>(`SELECT user_id, gm_id FROM franchises WHERE league_id = $1 AND user_id IS NOT NULL`, [leagueId]);
  const gmOf = new Map(seats.rows.map((r) => [r.user_id, r.gm_id]));
  let settled = refunded;
  for (const b of open.rows) {
    const gm = gmOf.get(b.user_id);
    const rv = revealedFor(s, gm && humans.includes(gm) ? [gm] : humans);
    const results = b.legs.map((l) => legResult(l, s, rv, voids));
    const anyLost = results.includes("lost");
    if (!anyLost && results.some((r) => r === null)) continue;
    const out = settleFromLegs(Number(b.stake), b.legs, results.map((r) => r ?? "void"));
    // a leg that is still unknown on a lost parlay is not reported as void: only the known ones are recorded
    const recorded = results.map((r) => r ?? null);
    if (await applySettlement(c, leagueId, b.user_id, b.id, Number(b.stake), out.status, out.totalReturn, recorded)) settled++;
  }
  return settled;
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
export async function assertNoDependentOpenBets(c: pg.PoolClient, leagueId: string, userId: string, teams: readonly string[]): Promise<void> {
  const r = await c.query(`SELECT 1 FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open' AND affects && $3::text[] LIMIT 1`, [leagueId, userId, [...teams]]);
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
