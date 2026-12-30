/**
 * Buying in the fortune shop, and what a GM may see of it. Spec and limits: `ui-source/src/state/fortune.ts`.
 *
 * A purchase is one transaction: the league's row (shared with other buyers, exclusive against an advance), then the buyer's
 * wallet, then the spend, the row and, for a jinx, the two betting hooks. The client's key makes a repeat the same purchase.
 * Nothing about an outcome exists when something is bought, and nothing about one is said until the roll is revealed to the
 * buyer, including whether a purchase was used or will be refunded.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";

import type { LeagueState } from "@/domain";
import { FORTUNE, FORTUNE_KINDS, pricesFor, raisable, shieldedAt, type FortuneKind, type FortuneWindow } from "@/state/fortune.ts";
import { checkpointRevealedFor, checkpointRolled } from "@/state/randomEvents.ts";
import { revealedWeek } from "@/state/reveal.ts";

import { assertNoDependentOpenBets, recordEventPurchaseExclusion } from "../betting/service.js";
import { ActionError, pool, readLeague } from "../db.js";
import * as wallet from "../economy/ledger.js";
import { get, post, requireUser } from "../http.js";
import { fortuneEnabled, fortuneSwitch } from "./store.js";

/** The window a purchase would be for, or null when the shop is closed. */
export function windowFor(state: LeagueState): FortuneWindow | null {
  if ((state.stage === "preseason" || state.stage === "leagueDevelopments") && !checkpointRolled(state, state.season, "preseason")) return "preseason";
  if (state.stage === "regularSeason" && !checkpointRolled(state, state.season, "deadline")) return "deadline";
  return null;
}

interface Row {
  id: string;
  season: number;
  win: FortuneWindow;
  kind: FortuneKind;
  buyer_team: string;
  target_team: string;
  price: number;
  status: "open" | "applied" | "superseded" | "refunded";
  seq: string;
}

async function seatOf(db: Pick<pg.Pool, "query">, leagueId: string, userId: string): Promise<{ teamCode: string; gmId: string }> {
  const r = await db.query<{ team_code: string; gm_id: string }>(`SELECT team_code, gm_id FROM franchises WHERE league_id = $1 AND user_id = $2 AND team_code NOT LIKE 'unclaimed:%'`, [leagueId, userId]);
  if (!r.rows[0]) throw new ActionError("You need a team in this league to use the shop.", 403);
  return { teamCode: r.rows[0].team_code, gmId: r.rows[0].gm_id };
}

const spendKey = (id: string): string => `fortune:${id}`;

export interface BuyRequest {
  kind?: unknown;
  price?: unknown;
  target?: unknown;
  key?: unknown;
  window?: unknown;
}

export async function buy(leagueId: string, userId: string, body: BuyRequest): Promise<{ purchase: { id: string; window: FortuneWindow; kind: FortuneKind; target: string; price: number }; balance: number; replay: boolean }> {
  const kind = body.kind as FortuneKind;
  const { price, target, key } = body;
  if (!FORTUNE_KINDS.includes(kind) || typeof price !== "number" || !pricesFor(kind).includes(price) || typeof target !== "string" || typeof key !== "string" || !key || key.length > 80) {
    throw new ActionError("That isn't something the shop sells.", 400);
  }
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL lock_timeout = '10s'`);
    const row = (
      await c.query<{ state: LeagueState; archived: boolean }>(
        `SELECT s.state, l.archived_at IS NOT NULL AS archived FROM league_state s JOIN leagues l ON l.id = s.league_id WHERE s.league_id = $1 FOR SHARE OF s`,
        [leagueId],
      )
    ).rows[0];
    if (!row || row.archived) throw new ActionError("No such league.", 404);
    const state = row.state;
    const me = await seatOf(c, leagueId, userId);
    const w = { leagueId, userId };
    // the wallet lock first: two presses of one buyer (the same key, or not) are taken one at a time
    await wallet.lockAccount(c, w);
    const before = (await c.query<Row>(`SELECT * FROM fortune_purchases WHERE league_id = $1 AND user_id = $2 AND client_key = $3`, [leagueId, userId, key])).rows[0];
    if (before) {
      const balance = (await wallet.balanceOf(c, w)).available;
      await c.query("COMMIT");
      return { purchase: { id: before.id, window: before.win, kind: before.kind, target: before.target_team, price: before.price }, balance, replay: true };
    }
    if (!fortuneEnabled() || !(await fortuneSwitch(c, leagueId))) throw new ActionError("The fortune shop is not open in this league.", 409);
    if (state.pause) throw new ActionError("The commissioner has paused this league, so nothing was bought.", 423);
    const win = windowFor(state);
    if (!win || (body.window !== undefined && body.window !== win)) throw new ActionError("That fortune roll is closed, so nothing was bought.", 409);
    const sealed = await c.query(`SELECT 1 FROM block_runs WHERE league_id = $1 AND sealed_until > now()`, [leagueId]);
    if (sealed.rowCount) throw new ActionError("The games are being played right now, so nothing was bought. Try again when they finish.", 423);
    if (!state.teams[target]) throw new ActionError("No such team in this league.", 400);
    if ((kind === "boost" || kind === "protect") && target !== me.teamCode) throw new ActionError("That one is only for your own team.", 400);
    if (kind === "jinx" && target === me.teamCode) throw new ActionError("You can't jinx your own team.", 400);

    // only the buyer's own purchases are ever grounds for a refusal: anything else would tell them what another GM bought
    const mine = (await c.query<Row>(`SELECT * FROM fortune_purchases WHERE league_id = $1 AND user_id = $2 AND season = $3 AND win = $4 AND status = 'open' AND target_team = $5`, [leagueId, userId, state.season, win, target])).rows;
    if (mine.some((p) => p.kind === kind)) throw new ActionError("You have already bought that for this team on this roll.", 409);
    const own = mine.find((p) => p.kind === (target === me.teamCode ? "boost" : "jinx"));
    if (kind === "raise" && own && !raisable(FORTUNE.ladder.find((t) => t.price === own.price)!.sizes)) {
      throw new ActionError("What you bought for that team is already all severe, so raising the stakes would change nothing.", 409);
    }
    if (kind === "jinx" && shieldedAt(state, state.season, win, target) && checkpointRevealedFor(state, me.gmId, previousSeason(state.season, win), win === "deadline" ? "preseason" : "deadline", (phase) => revealedWeek(state, me.gmId, phase))) {
      throw new ActionError("A jinx landed on that team at the last roll, so it is shielded from jinxes this time.", 409);
    }

    const id = randomUUID();
    if (kind === "jinx") {
      await assertNoDependentOpenBets(c, leagueId, userId, [target], state.season);
      await recordEventPurchaseExclusion(c, { leagueId, season: state.season, userId, teams: [{ team: target, relation: "against" }], sourceRef: spendKey(id) });
    }
    try {
      await wallet.spend(c, w, { amount: price, key: spendKey(id), ref: ["fortune", id] });
    } catch (err) {
      if (err instanceof wallet.WalletRefusal) throw new ActionError(err.message, 409);
      throw err;
    }
    await c.query(
      `INSERT INTO fortune_purchases (id, league_id, season, win, user_id, buyer_team, target_team, kind, price, client_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, leagueId, state.season, win, userId, me.teamCode, target, kind, price, key],
    );
    const balance = (await wallet.balanceOf(c, w)).available;
    await c.query("COMMIT");
    return { purchase: { id, window: win, kind, target, price }, balance, replay: false };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    if ((err as { code?: string } | null)?.code === "55P03") throw new ActionError("The league is busy right now. Nothing was bought; try again in a moment.", 503);
    throw err;
  } finally {
    c.release();
  }
}

const previousSeason = (season: number, win: FortuneWindow): number => (win === "deadline" ? season : season - 1);

export async function shopView(leagueId: string, userId: string) {
  const loaded = await readLeague(leagueId);
  if (!loaded) throw new ActionError("No such league.", 404);
  const state = loaded.state;
  const me = await seatOf(pool, leagueId, userId);
  const on = fortuneEnabled() && (await fortuneSwitch(pool, leagueId));
  const revealed = (season: number, win: FortuneWindow) => checkpointRevealedFor(state, me.gmId, season, win, (phase) => revealedWeek(state, me.gmId, phase));
  const rows = (await pool.query<Row>(`SELECT * FROM fortune_purchases WHERE league_id = $1 AND user_id = $2 ORDER BY seq DESC LIMIT 60`, [leagueId, userId])).rows;

  // refunds, once the roll they were for is in the past for this buyer: a purchase the roll did not use (only after the
  // buyer has seen that roll), or one whose roll never happened
  for (const p of rows) {
    const gone = p.status === "open" && (p.season < state.season || checkpointRolled(state, p.season, p.win));
    if ((p.status === "superseded" && revealed(p.season, p.win)) || gone) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const took = await c.query(`UPDATE fortune_purchases SET status = 'refunded' WHERE id = $1 AND status = $2`, [p.id, p.status]);
        if (took.rowCount) await wallet.refundSpend(c, { leagueId, userId }, spendKey(p.id));
        await c.query("COMMIT");
        p.status = "refunded";
      } catch (err) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    }
  }

  const account = (await pool.query<{ available: string }>(`SELECT available FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, userId])).rows[0];
  const window = on ? windowFor(state) : null;
  return {
    on,
    window,
    season: state.season,
    ownTeam: me.teamCode,
    teams: Object.keys(state.teams).sort(),
    // a GM with no wallet yet will be given the starting balance by their first purchase
    balance: account ? Number(account.available) : null,
    purchases: rows.map((p) => {
      const seen = p.status === "refunded" || revealed(p.season, p.win);
      return { id: p.id, season: p.season, window: p.win, kind: p.kind, target: p.target_team, price: p.price, status: !seen ? ("sealed" as const) : p.status === "refunded" ? ("refunded" as const) : ("revealed" as const) };
    }),
  };
}

export function registerFortuneRoutes(): void {
  const on = (): void => {
    if (!fortuneEnabled()) throw new ActionError("The fortune shop is not enabled on this server.", 404);
  };
  get("/leagues/:id/fortune", async (ctx) => (on(), shopView(ctx.params.id!, requireUser(ctx).id)));
  post("/leagues/:id/fortune/buy", async (ctx) => (on(), buy(ctx.params.id!, requireUser(ctx).id, (ctx.body ?? {}) as BuyRequest)));
}
