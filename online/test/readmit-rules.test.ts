import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { signSession } from "../src/auth.js";
import { pool } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Re-admission is permission and nothing more. It must not bypass any rule a normal claim meets:
 * the invite code, a seat that is actually open, the league being live, not already holding a seat.
 * It is single-use (a successful claim spends it), only the commissioner under the league lock may grant it,
 * and voluntary leaving keeps its own, easier, rejoin path.
 */
describe("re-admission: permission only, never a bypass", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const names = ["comm", "a", "b", "d", "e", "f"] as const;
  const u = Object.fromEntries(names.map((n) => [n, `ra_${n}_${stamp}`])) as Record<(typeof names)[number], string>;
  let reachable = false;
  let baseUrl = "";
  const leagues: string[] = [];

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    for (const id of Object.values(u)) {
      await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [id]);
    }
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      for (const id of leagues) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
      for (const id of Object.values(u)) await pool.query(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 120_000);

  const headers = (user: string) => ({ cookie: `sid=${signSession(user)}`, "content-type": "application/json" });
  /** a league with the commissioner on GB, `a` on KC and `b` on BUF, `slots` human seats */
  async function league(slots = 4) {
    const { leagueId } = await createOnlineLeague(u.comm, { name: "Readmit rules", humanSlots: slots });
    leagues.push(leagueId);
    const invite = (await pool.query<{ invite_code: string }>(`SELECT invite_code FROM leagues WHERE id = $1`, [leagueId])).rows[0]!.invite_code;
    await claimTeam(leagueId, u.comm, "GB");
    await claimTeam(leagueId, u.a, "KC");
    await claimTeam(leagueId, u.b, "BUF");
    const post = (user: string, path: string, body: unknown = {}) =>
      fetch(`${baseUrl}/leagues/${leagueId}${path}`, { method: "POST", headers: headers(user), body: JSON.stringify(body) });
    const seatOf = async (user: string) =>
      (await pool.query(`SELECT team_code FROM franchises WHERE league_id = $1 AND user_id = $2`, [leagueId, user])).rows[0]?.team_code as string | undefined;
    const exit = async (user: string) =>
      (await pool.query<{ how: string; readmitted_at: Date | null }>(`SELECT how, readmitted_at FROM league_exits WHERE league_id = $1 AND user_id = $2`, [leagueId, user])).rows[0];
    return { leagueId, invite, post, seatOf, exit };
  }

  maybe("after re-admission the claim rules still apply: wrong invite, taken seat, full league, already seated", async () => {
    const L = await league(3); // three human seats, all filled
    expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect((await L.post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(200);
    // a different person takes the open seat first
    expect((await L.post(u.d, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(200);
    // the re-admitted member: the seat is taken, the league is full, a wrong invite is refused
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(409);
    expect((await L.post(u.b, "/claim", { teamCode: "DEN", inviteCode: L.invite })).status).toBe(409);
    expect((await L.post(u.b, "/claim", { teamCode: "DEN", inviteCode: "WRONG1" })).status).toBe(403);
    expect(await L.seatOf(u.b)).toBeUndefined();
    // failed attempts do not spend the permission: it is still on file, unspent
    expect((await L.exit(u.b))).toMatchObject({ how: "removed" });
    expect((await L.exit(u.b))!.readmitted_at).not.toBeNull();
    // someone already seated cannot claim a second seat, re-admission or not
    expect((await L.post(u.a, "/claim", { teamCode: "DEN", inviteCode: L.invite })).status).toBe(400);
    // an open seat appears: now the re-admitted member may take it, with the invite
    expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect((await L.post(u.b, "/claim", { teamCode: "BUF" })).status).toBe(403); // still no invite, no entry
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(200);
  });

  maybe("re-admission does not open an archived league", async () => {
    const L = await league();
    expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect((await L.post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(200);
    expect((await L.post(u.comm, "/admin/archive")).status).toBe(200);
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(409);
    expect(await L.seatOf(u.b)).toBeUndefined();
  });

  maybe("re-admission is single-use: a successful claim spends it, and leaving again is a plain leave", async () => {
    const L = await league();
    expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect((await L.post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(200);
    expect((await L.post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(200); // idempotent permission
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(200);
    expect(await L.exit(u.b)).toBeUndefined();
    // already back: a second re-admission has nothing to grant
    expect((await L.post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(404);
    // leaving by choice records 'left', and rejoining needs only the invite (no re-admission)
    expect((await L.post(u.b, "/leave")).status).toBe(200);
    expect((await L.exit(u.b))?.how).toBe("left");
    expect((await L.post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(404); // 'left' is not 'removed'
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(200);
    // removed again later is a fresh removal that needs a fresh re-admission
    expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(403);
  });

  maybe("a removed member who later tries to leave-and-rejoin trick: leaving is not possible without a seat", async () => {
    const L = await league();
    expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect((await L.post(u.b, "/leave")).status).not.toBe(200); // no seat to leave
    expect((await L.exit(u.b))?.how).toBe("removed"); // still removed, not downgraded to 'left'
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(403);
  });

  maybe("only the current commissioner may re-admit: members, outsiders and a former commissioner are refused", async () => {
    const L = await league();
    expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect((await L.post(u.a, "/admin/readmit", { userId: u.b })).status).toBe(403);
    expect((await L.post(u.e, "/admin/readmit", { userId: u.b })).status).toBe(403); // not even a member
    // the commissioner role moves to `a` through the real route
    expect((await L.post(u.comm, "/admin/commissioner", { teamCode: "KC" })).status).toBe(200);
    expect((await L.post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(403);
    expect((await L.exit(u.b))!.readmitted_at).toBeNull();
    expect((await L.post(u.b, "/claim", { teamCode: "BUF", inviteCode: L.invite })).status).toBe(403);
    expect((await L.post(u.a, "/admin/readmit", { userId: u.b })).status).toBe(200);
  });

  maybe("racing a transfer against re-admission: the grant lands only if the requester was still commissioner", async () => {
    for (let round = 0; round < 3; round++) {
      const L = await league();
      expect((await L.post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
      const [t, r] = await Promise.all([
        L.post(u.comm, "/admin/commissioner", { teamCode: "KC" }),
        L.post(u.comm, "/admin/readmit", { userId: u.b }),
      ]);
      expect(t.status).toBe(200);
      const granted = (await L.exit(u.b))!.readmitted_at != null;
      // either order is legal, but the response must tell the truth about the stored permission
      expect(r.status).toBe(granted ? 200 : 403);
      if (granted) {
        expect((await pool.query(`SELECT readmitted_by FROM league_exits WHERE league_id = $1 AND user_id = $2`, [L.leagueId, u.b])).rows[0]!.readmitted_by).toBe(u.comm);
      }
    }
  });

  maybe("the commissioner's own claim and an open seat for a never-removed newcomer are unaffected", async () => {
    const { leagueId } = await createOnlineLeague(u.comm, { name: "Own claim", humanSlots: 3 });
    leagues.push(leagueId);
    // commissioner needs no invite and no exit row
    expect((await claimTeam(leagueId, u.comm, "GB")).teamCode).toBe("GB");
    const invite = (await pool.query<{ invite_code: string }>(`SELECT invite_code FROM leagues WHERE id = $1`, [leagueId])).rows[0]!.invite_code;
    const post = (user: string, path: string, body: unknown = {}) =>
      fetch(`${baseUrl}/leagues/${leagueId}${path}`, { method: "POST", headers: headers(user), body: JSON.stringify(body) });
    expect((await post(u.f, "/claim", { teamCode: "KC", inviteCode: invite })).status).toBe(200);
    expect((await pool.query(`SELECT 1 FROM league_exits WHERE league_id = $1`, [leagueId])).rowCount).toBe(0);
    // the commissioner cannot remove themselves, so no exit row can bar them
    expect((await post(u.comm, "/admin/vacate", { teamCode: "GB" })).status).toBe(400);
  });
});
