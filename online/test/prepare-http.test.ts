import { spawn, type ChildProcess } from "node:child_process";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fillRosterGaps } from "@/state/seed.ts";

import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Background precomputation through the real server: separate server processes on native PostgreSQL, real accounts and
 * cookies, real HTTP, the real preparation worker. Covers what only a whole server can: the journey a GM takes, the
 * stream of log lines an operator reads, a second process that never hears about the first one's cache, a restart, and the
 * switch. (The database-level contract is prepare-db.test.ts.)
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const stamp = Date.now();

type Res = { status: number; body: any; ms: number };
class Session {
  cookie = "";
  constructor(private readonly base: () => string) {}
  async call(method: "GET" | "POST", path: string, body?: unknown): Promise<Res> {
    const t = Date.now();
    const res = await fetch(`${this.base()}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(this.cookie ? { cookie: this.cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie();
    if (set.length) this.cookie = set.map((c) => c.split(";")[0]).join("; ");
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, ms: Date.now() - t };
  }
}

class Server {
  proc!: ChildProcess;
  out = "";
  base = "";
  /** The league this suite is about. The database is shared: the start-up scan prepares other suites' leagues too. */
  league = "";
  async start(env: Record<string, string>): Promise<void> {
    this.out = "";
    this.proc = spawn(process.execPath, ["--import", "tsx", "test/helpers/prepare-server-child.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, NODE_ENV: "test", DB_POOL_MAX: "4", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.proc.stderr!.on("data", (d) => (this.out += d));
    this.base = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start: ${this.out}`)), 60_000);
      this.proc.stdout!.on("data", (d) => {
        this.out += d;
        const m = /LISTENING (\d+)/.exec(String(d));
        if (m) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${m[1]}`);
        }
      });
      this.proc.on("exit", (code) => reject(new Error(`server exited early (${code}): ${this.out}`)));
    });
  }
  async stop(): Promise<void> {
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      const gone = new Promise<void>((r) => this.proc.once("exit", () => r()));
      this.proc.kill("SIGTERM");
      const escalate = setTimeout(() => this.proc.kill("SIGKILL"), 5_000);
      await gone;
      clearTimeout(escalate);
    }
  }
  events(name?: string): Record<string, any>[] {
    return this.out
      .split("\n")
      .filter((l) => l.startsWith("block-prep "))
      .map((l) => JSON.parse(l.slice("block-prep ".length)) as Record<string, any>)
      .filter((e) => (!name || e.event === name) && (!e.league || e.league === this.league));
  }
  count(name: string): number {
    return this.events(name).length;
  }
  async waitFor(pred: () => boolean, ms: number, label: string): Promise<void> {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${label}\n${this.out.slice(-1500)}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  }
}

describe("block precomputation, through real server processes", () => {
  let db: pg.Client | null = null;
  let reachable = false;
  const A = new Server();
  const B = new Server();
  let base = A;
  const a = new Session(() => base.base);
  const b = new Session(() => base.base);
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
  }, 90_000);

  afterAll(async () => {
    await A.stop();
    await B.stop();
    if (db) {
      if (leagueId) await db.query("DELETE FROM leagues WHERE id = $1", [leagueId]).catch(() => undefined);
        await db.query("DELETE FROM users WHERE name LIKE $1", [`%prep${stamp}`]).catch(() => undefined);
        await db.end().catch(() => undefined);
      }
  });

  const maybe = (name: string, fn: () => Promise<void>, timeout = 240_000) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => { if (reachable) await fn(); }, timeout);

  const read = async () => (await db!.query("SELECT state, version::text AS version FROM league_state WHERE league_id = $1", [leagueId])).rows[0] as { state: any; version: string };
  /** Parks the league at a checkpoint, with real rosters, straight in the row. */
  async function park(stage: string, segmentIndex?: number): Promise<void> {
    const { state } = await read();
    if (!Object.values<any>(state.players).some((p) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
    state.stage = stage;
    state.week = 1;
    state.readiness = {};
    state.games = [];
    state.gamePlans = {};
    delete state.statLedger;
    if (segmentIndex !== undefined) state.seasonSegments = { ends: [4, 9, 13, 18], index: segmentIndex };
    await db!.query("UPDATE league_state SET state = $2, stage = $3, week = 1, version = version + 1 WHERE league_id = $1", [leagueId, JSON.stringify(state), stage]);
  }
  let tick = 0;
  const plan = (s: Session, extra = {}) => s.call("POST", `/leagues/${leagueId}/actions/gameplan`, { plan: { blitz: 10 + (tick++ % 40), ...extra } });
  const gamesNow = async () => (await read()).state.games as any[];

  maybe("a GM's journey: edits re-prepare, reads do not, the press reuses it once, and nothing leaks", async () => {
    await A.start({ PREPARE_DEBOUNCE_MS: "300" });
    base = A;
    for (const [s, n] of [[a, "alice"], [b, "bob"]] as const) {
      expect((await s.call("POST", "/auth/register", { name: `${n}prep${stamp}`, password: "correct horse battery" })).status).toBe(200);
    }
    const created = await a.call("POST", "/leagues", { name: `Prepare ${stamp}`, humanSlots: 2 });
    leagueId = created.body.leagueId ?? created.body.id;
    A.league = B.league = leagueId;
    expect((await a.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "GB" })).status).toBe(200);
    // (an invite code is how a seat is taken where admission is enforced; where it is not, it is ignored)
    const invite = (await db!.query("SELECT invite_code FROM leagues WHERE id = $1", [leagueId])).rows[0].invite_code as string;
    expect((await b.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "KC", inviteCode: invite })).status).toBe(200);
    await park("regularSeason", 0);
    const token: string = (await a.call("GET", `/leagues/${leagueId}`)).body.checkpoint;
    expect(token).toMatch(/:reg:0$/);

    // 1. a first edit prepares the block in the background
    expect((await plan(a)).status).toBe(200);
    await A.waitFor(() => A.count("prepared") >= 1, 120_000, "the first preparation");

    // 2. reads, an inbox fetch, a stream-less poll: nothing is invalidated, nothing is queued
    const events = A.events().length;
    for (let i = 0; i < 3; i++) {
      expect((await b.call("GET", `/leagues/${leagueId}`)).status).toBe(200);
      expect((await b.call("GET", "/inbox")).status).toBe(200);
      expect((await a.call("GET", "/leagues")).status).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 800));
    expect(A.events().slice(events)).toEqual([]);

    // 3. a second edit unprepares and prepares again, from the new inputs; the foreground stays responsive meanwhile
    const preparedBefore = A.count("prepared");
    expect((await plan(b)).status).toBe(200);
    const lags: number[] = [];
    const until = Date.now() + 90_000;
    while (A.count("prepared") <= preparedBefore && Date.now() < until) {
      lags.push((await a.call("GET", "/leagues")).ms);
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(A.count("prepared")).toBeGreaterThan(preparedBefore);
    expect(A.count("invalidated")).toBeGreaterThanOrEqual(1);
    const worst = Math.max(...lags);
    console.info(`[timing] foreground GET /leagues while a block was being prepared: ${lags.length} requests, worst ${worst} ms`);
    expect(worst).toBeLessThan(2_000);

    // 4. nothing about the prepared block is visible to anyone: the league the GMs fetch has no games from it
    const view = await b.call("GET", `/leagues/${leagueId}`);
    const wire = JSON.stringify(view.body);
    expect((await gamesNow()).length).toBe(0);
    expect(wire).not.toMatch(/prepared|fingerprint|"delta"/);
    expect(view.body.state?.games?.length ?? 0).toBe(0);

    // 5. the press: the prepared block is applied by the real transaction, once
    const before = await read();
    const t0 = Date.now();
    const pressed = await a.call("POST", `/leagues/${leagueId}/actions/ready`, { ready: true, stage: "regularSeason", checkpoint: token });
    const hitMs = Date.now() - t0;
    expect(pressed.status).toBe(200);
    expect(A.count("hit"), JSON.stringify(A.events().slice(-12))).toBe(1);
    expect(A.out).toMatch(/league-tx \{[^\n]*"jobs":\["REG5-9"\][^\n]*"sim":"prepared"/);
    const after = await read();
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    const weeks = [...new Set((after.state.games as any[]).filter((g) => g.phase === "REG").map((g) => g.week))].sort((x, y) => x - y);
    expect(weeks).toEqual([5, 6, 7, 8, 9]);
    // 6. the resend is refused and plays nothing
    const resend = await a.call("POST", `/leagues/${leagueId}/actions/ready`, { ready: true, stage: "regularSeason", checkpoint: token });
    expect(resend.status).toBe(409);
    expect((await read()).version).toBe(after.version);
    // 7. the server's output carries no scores, plans or documents
    expect(A.out).not.toMatch(/homeScore|awayScore|"blitz"|correct horse|cookie|"players":\{/i);
    console.info(`[timing] HTTP press with a prepared block: ${hitMs} ms (nothing prepared before: see the benchmark)`);
  });

  maybe("a second process never reuses a result it did not prepare, and a restart prepares again by itself", async () => {
    // A prepared at the previous test; start over at the same checkpoint kind
    await park("regularSeason", 0);
    const had = A.count("prepared");
    expect((await plan(a)).status).toBe(200);
    await A.waitFor(() => A.count("prepared") > had, 120_000, "a preparation on A");
    // B is a second process on the same database; it commits a roster-affecting change A never hears about
    await B.start({ PREPARE_DEBOUNCE_MS: "60000" });
    const viaB = new Session(() => B.base);
    viaB.cookie = a.cookie; // sessions are in the database
    const state = (await read()).state;
    const p = Object.values<any>(state.players).find((x) => x.nfl_team === "KC" && !x.retired);
    p.overall = Math.max(40, p.overall - 9);
    await db!.query("UPDATE league_state SET state = $2, version = version + 1 WHERE league_id = $1", [leagueId, JSON.stringify(state)]);
    expect((await viaB.call("GET", `/leagues/${leagueId}`)).status).toBe(200);
    const token = (await a.call("GET", `/leagues/${leagueId}`)).body.checkpoint;
    const pressed = await a.call("POST", `/leagues/${leagueId}/actions/ready`, { ready: true, stage: "regularSeason", checkpoint: token });
    expect(pressed.status).toBe(200);
    expect(JSON.stringify(A.events("miss"))).toContain('"reason":"fingerprint-mismatch","differingKeys":["players"]');
    expect(A.count("hit"), JSON.stringify(A.events().slice(-12))).toBe(1); // still only the first test's
    const ids = (await gamesNow()).map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    await B.stop();

    // a restart: the cache is gone, and the league (sitting at a preparable checkpoint) is prepared again with no edit at all
    await park("regularSeason", 2); // the segment that opens weeks 14-18
    await A.stop();
    await A.start({ PREPARE_DEBOUNCE_MS: "200" });
    await A.waitFor(() => A.events("prepared").some((e) => e.league === leagueId), 150_000, "the start-up preparation");
    expect(A.count("startup-scan")).toBe(1);
    const t = (await a.call("GET", `/leagues/${leagueId}`)).body.checkpoint;
    expect((await a.call("POST", `/leagues/${leagueId}/actions/ready`, { ready: true, stage: "regularSeason", checkpoint: t })).status).toBe(200);
    expect(A.count("hit"), JSON.stringify(A.events().slice(-12))).toBe(1);
  });

  maybe("with the switch off the server prepares nothing and presses as it always did", async () => {
    await A.stop();
    await A.start({ PREPARE_BLOCKS: "off" });
    await park("regularSeason", 0);
    expect((await plan(a)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(A.events().map((e) => e.event)).toEqual(["disabled"]);
    const t = (await a.call("GET", `/leagues/${leagueId}`)).body.checkpoint;
    const res = await a.call("POST", `/leagues/${leagueId}/actions/ready`, { ready: true, stage: "regularSeason", checkpoint: t });
    expect(res.status).toBe(200);
    expect((await gamesNow()).length).toBeGreaterThan(0);
    expect(A.events().map((e) => e.event)).toEqual(["disabled"]);
  });
});
