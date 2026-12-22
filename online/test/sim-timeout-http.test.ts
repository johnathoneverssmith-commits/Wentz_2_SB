import { spawn, type ChildProcess } from "node:child_process";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The simulation deadline through the real server: a separate server process on native PostgreSQL, real accounts and
 * cookies, real HTTP, the real worker pool whose first worker hangs (see helpers/http-server-hung-worker-child.ts) and
 * the deadline set the way an operator sets it (SIM_JOB_TIMEOUT_MS, its smallest valid value). Checks the contract a
 * browser relies on: the press is refused with a plain 503 that says nothing was saved, the server stays responsive
 * and the league lock is free afterwards, nothing moved, and the SAME checkpoint then advances exactly once on a fresh
 * worker. (The screen's side of that answer is e2e/specs/season-advance-online.spec.ts.)
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const stamp = Date.now();
const DEADLINE_MS = 5_000; // the hung worker: the real, shortest deadline an operator can set (SIM_JOB_TIMEOUT_MS)
// The healthy recovery simulation (five real weeks) takes 4-6 s on slow hardware, so it must not share the hung press's
// 5 s. Once the hung press has timed out, the child raises the deadline for later jobs only (stdin, test-only; see
// helpers/http-server-hung-worker-child.ts). Timeout correctness is proved by the first press at 5 s; the recovery just
// has to finish, and 60 s is more than ten times the slowest healthy run measured, so only a real hang could trip it.
const RECOVERY_DEADLINE_MS = 60_000;

type Res = { status: number; body: any };
class Session {
  cookie = "";
  constructor(private readonly base: () => string) {}
  async call(method: "GET" | "POST", path: string, body?: unknown): Promise<Res> {
    const res = await fetch(`${this.base()}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(this.cookie ? { cookie: this.cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie();
    if (set.length) this.cookie = set.map((c) => c.split(";")[0]).join("; ");
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
}

describe("a hung simulation worker, over real HTTP", () => {
  let child: ChildProcess | null = null;
  let base = "";
  let out = "";
  let db: pg.Client | null = null;
  let reachable = false;
  const a = new Session(() => base);
  const b = new Session(() => base);
  let leagueId = "";

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    const attempt = await prepareDatabase(pool);
    await pool.end();
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    db = new pg.Client({ connectionString: url });
    await db.connect();
    const proc = spawn(process.execPath, ["--import", "tsx", "test/helpers/http-server-hung-worker-child.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, NODE_ENV: "test", DB_POOL_MAX: "4", SIM_JOB_TIMEOUT_MS: String(DEADLINE_MS) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    proc.stderr!.on("data", (d) => (out += d));
    base = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 60_000);
      proc.stdout!.on("data", (d) => {
        out += d;
        const m = /LISTENING (\d+)/.exec(String(d));
        if (m) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${m[1]}`);
        }
      });
      proc.on("exit", (code) => reject(new Error(`server exited early (${code}): ${out}`)));
    });
  }, 90_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      const gone = new Promise<void>((r) => child!.once("exit", () => r()));
      child.kill("SIGTERM");
      await gone;
    }
    if (db) {
      if (leagueId) await db.query("DELETE FROM leagues WHERE id = $1", [leagueId]).catch(() => undefined);
      await db.query("DELETE FROM users WHERE name LIKE $1", [`%sth${stamp}`]).catch(() => undefined);
      await db.end().catch(() => undefined);
    }
  });

  const maybe = (name: string, fn: () => Promise<void>, timeout = 120_000) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, timeout);

  /** Raises the deadline for the jobs after the hung one, and waits for the child to confirm (no race with the next press). */
  async function raiseRecoveryDeadline(): Promise<void> {
    const confirmed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the server did not confirm the recovery deadline: ${out}`)), 10_000);
      const poll = setInterval(() => {
        if (out.includes("RECOVERY_DEADLINE_SET")) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      }, 20);
    });
    child!.stdin!.write(`RECOVERY_DEADLINE ${RECOVERY_DEADLINE_MS}\n`);
    await confirmed;
  }

  const read = async () => (await db!.query("SELECT state, version::text AS version FROM league_state WHERE league_id = $1", [leagueId])).rows[0] as { state: any; version: string };
  async function lockFree(): Promise<boolean> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query("BEGIN");
      try {
        await c.query("SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE NOWAIT", [leagueId]);
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === "55P03") return false;
        throw e;
      } finally {
        await c.query("ROLLBACK");
      }
    } finally {
      await c.end();
    }
  }

  maybe("the hung press is refused with a plain 503 at the deadline; the same checkpoint then advances once", async () => {
    for (const [s, n] of [[a, "alice"], [b, "bob"]] as const) {
      expect((await s.call("POST", "/auth/register", { name: `${n}sth${stamp}`, password: "correct horse battery" })).status).toBe(200);
    }
    const created = await a.call("POST", "/leagues", { name: `Sim timeout ${stamp}`, humanSlots: 2 });
    leagueId = created.body.leagueId ?? created.body.id;
    expect((await a.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "GB" })).status).toBe(200);
    // a seat is taken with the invite code (admission, #152)
    const invite = (await db!.query("SELECT invite_code FROM leagues WHERE id = $1", [leagueId])).rows[0].invite_code as string;
    expect((await b.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "KC", inviteCode: invite })).status).toBe(200);
    // the fixture: the first regular-season checkpoint (as in the database suites); everything after is the real server
    const seeded = (await read()).state;
    seeded.stage = "regularSeason";
    seeded.readiness = {};
    seeded.games = [];
    seeded.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
    await db!.query("UPDATE league_state SET state = $2, stage = 'regularSeason', version = version + 1 WHERE league_id = $1", [leagueId, JSON.stringify(seeded)]);

    const view = await a.call("GET", `/leagues/${leagueId}`);
    const token: string = view.body.checkpoint;
    expect(token).toMatch(/:reg:0$/);
    const before = await read();
    const press = () => a.call("POST", `/leagues/${leagueId}/actions/ready`, { ready: true, stage: "regularSeason", checkpoint: token });

    // 1. the press hangs on the first worker...
    const started = Date.now();
    const hung = press();
    await new Promise((r) => setTimeout(r, 1_500));
    // ...the league lock is held, and the server still answers other requests promptly
    expect(await lockFree()).toBe(false);
    const probeAt = Date.now();
    expect((await b.call("GET", "/leagues")).status).toBe(200);
    expect(Date.now() - probeAt).toBeLessThan(1_500);

    // 2. the deadline: a plain, recoverable refusal
    const refused = await hung;
    const took = Date.now() - started;
    expect(refused.status).toBe(503);
    expect(refused.body.error).toMatch(/Nothing was saved\. Press again to retry/);
    expect(took).toBeGreaterThanOrEqual(DEADLINE_MS - 500);
    expect(took).toBeLessThan(DEADLINE_MS + 7_000);

    // 3. rolled back: lock free, nothing moved, the checkpoint is the same one
    expect(await lockFree()).toBe(true);
    const after = await read();
    expect(after.version).toBe(before.version);
    expect(after.state.games.length).toBe(0);
    expect(after.state.seasonSegments).toEqual({ ends: [4, 9, 13, 18], index: 0 });
    expect((await a.call("GET", `/leagues/${leagueId}`)).body.checkpoint).toBe(token);

    // 4. the same press, same token, on a fresh (real) worker: advances once. The healthy simulation gets its own
    // deadline (the hung press above already proved the short one); the token is still the one from step 1.
    await raiseRecoveryDeadline();
    const ok = await press();
    expect(ok.status).toBe(200);
    const advanced = await read();
    expect(advanced.state.seasonSegments.index).toBe(1);
    const weeks = [...new Set(advanced.state.games.filter((g: any) => g.phase === "REG" && g.played).map((g: any) => g.week))].sort((x: any, y: any) => x - y);
    expect(weeks).toEqual([5, 6, 7, 8, 9]);

    // 5. a resend (the answer was "lost") is refused and plays nothing
    const resend = await press();
    expect(resend.status).toBe(409);
    expect((await read()).version).toBe(advanced.version);

    // the evidence the server wrote: the timeout, the terminated worker, the rollback, then a block on a worker
    expect(out).toMatch(/block-sim \{[^\n]*"outcome":"timeout"[^\n]*"deadlineMs":5000[^\n]*"worker":"terminated"/);
    expect(out).toMatch(/league-tx \{[^\n]*"outcome":"rolled-back"[^\n]*"sim":"timeout after 5000 ms"/);
    expect(out).toMatch(/block-sim \{"jobs":\["REG5-9"\],"mode":"worker"/);
    expect(out).not.toMatch(/correct horse|cookie/i);
  });
});
