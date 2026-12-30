import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { fillRosterGaps } from "@/state/seed.ts";

import { createIsolatedDatabases, type IsolatedDatabases } from "./helpers/isolated-database.js";
import { requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Stopping the real server, started by the command DEPLOY.md gives Render, with a press in progress. (Not through
 * `npm run online:start`: npm's shell dies of the signal and the server under it is never told.) A database of its own,
 * because the real start-up sweeps every league in the database it is given. STEP_BLOCKS is off: this is about a press that
 * simulates inside its transaction; one whose games are played ahead of it is step-http.test.ts.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const root = fileURLToPath(new URL("../..", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

describe("a server that is told to stop", () => {
  let dbs: IsolatedDatabases | null = null;
  let db: pg.Client;
  let proc: ChildProcess | null = null;
  let out = "";
  let base = "";
  let cookie = "";
  let leagueId = "";

  const kill = () => {
    try {
      if (proc?.pid) process.kill(-proc.pid, "SIGKILL"); // tsx and the server under it: one process group
    } catch {
      // already gone
    }
  };
  async function start(env: Record<string, string> = {}): Promise<void> {
    const port = await freePort();
    out = "";
    base = `http://127.0.0.1:${port}`;
    const { CI: _ci, VITEST: _v, NODE_ENV: _n, ...clean } = process.env;
    proc = spawn("node_modules/.bin/tsx", ["--tsconfig", "online/tsconfig.json", "online/src/index.ts"], {
      cwd: root,
      detached: true,
      env: { ...clean, PORT: String(port), DATABASE_URL: dbs!.target.url, SESSION_SECRET: "x".repeat(40), PREPARE_BLOCKS: "off", STEP_BLOCKS: "off", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const s of [proc.stdout!, proc.stderr!]) s.on("data", (d) => (out += d));
    await until(() => out.includes("schema ready"), "the server to start");
  }
  async function until(pred: () => boolean | Promise<boolean>, label: string, ms = 60_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await pred())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${label}\n${out.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie();
    if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
    return { status: res.status, body: (await res.json()) as any };
  };
  const read = async () => (await db.query(`SELECT state, version::text AS version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0] as { state: any; version: string };
  /** The league at the first regular-season checkpoint, and the commissioner's press for it. */
  async function park(): Promise<{ press: unknown; version: string }> {
    const { state } = await read();
    if (!Object.values<any>(state.players).some((p) => p.nfl_team === "GB" && !p.free_agent)) fillRosterGaps(state);
    Object.assign(state, { stage: "regularSeason", week: 1, readiness: {}, games: [], gamePlans: {}, seasonSegments: { ends: [4, 9, 13, 18], index: 0 } });
    delete state.statLedger;
    await db.query(`UPDATE league_state SET state = $2, stage = 'regularSeason', week = 1, phase_ends_at = NULL, version = version + 1 WHERE league_id = $1`, [leagueId, JSON.stringify(state)]);
    const view = await call("GET", `/leagues/${leagueId}`);
    return { press: { ready: true, stage: "regularSeason", checkpoint: view.body.checkpoint }, version: (await read()).version };
  }
  /**
   * The press holds its league and has stopped talking to the database: it is simulating. Never told by its last statement:
   * that was a SELECT until another feature added an UPDATE, and this then saw only the moments before the games.
   */
  const simulating = () =>
    until(async () => (await db.query(`SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND state = 'idle in transaction' AND state_change < now() - interval '100 ms'`, [dbs!.target.name])).rows.length > 0, "the press to simulate");
  const stopped = async () => {
    const t = Date.now();
    const code = await new Promise<number | null>((r) => proc!.once("exit", (c) => r(c)));
    return { code, ms: Date.now() - t };
  };
  const lifecycle = () => out.split("\n").filter((l) => l.startsWith("lifecycle ")).map((l) => JSON.parse(l.slice(10)) as Record<string, any>);

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    dbs = await createIsolatedDatabases(process.env, "wentz_life");
    db = new pg.Client({ connectionString: dbs.target.url });
    await db.connect();
    await start();
    expect((await call("POST", "/auth/register", { name: "Stopper", password: "correct horse battery" })).status).toBe(200);
    const made = await call("POST", "/leagues", { name: "Stopping", humanSlots: 1 });
    leagueId = made.body.leagueId;
    expect((await call("POST", `/leagues/${leagueId}/claim`, { teamCode: "GB" })).status).toBe(200);
    kill();
  }, 120_000);
  afterEach(kill);
  afterAll(async () => {
    kill();
    await db?.end().catch(() => undefined);
    await dbs?.dispose();
  });
  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async (ctx) => (dbs ? fn() : ctx.skip()), 120_000);

  maybe("lets the press it is playing finish and answer, starts nothing new, and exits 0", async () => {
    await start();
    const { press } = await park();
    const answer = call("POST", `/leagues/${leagueId}/actions/ready`, press);
    const queued = simulating().then(() => call("POST", `/leagues/${leagueId}/actions/gameplan`, { plan: { blitz: 33 } }));
    await simulating();
    await new Promise((r) => setTimeout(r, 300)); // the second request is waiting its turn behind the press
    proc!.kill("SIGTERM");
    const exit = stopped();
    const waiting = await queued;
    expect(waiting.status, "the one still waiting is told at once").toBe(503);
    expect(waiting.body.error).toMatch(/restarting.*nothing was saved/);
    const res = await answer;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await exit).code).toBe(0);
    const after = await read();
    expect(after.state.games.length, "the answer was true: the block is saved").toBeGreaterThan(50);
    expect(after.state.gamePlans?.GB?.blitz, "and so was the refusal").not.toBe(33);
    expect(lifecycle().at(-1)).toMatchObject({ event: "stopped", clean: true });
  });

  maybe("a press that outlasts the grace is rolled back and told so; the league is untouched and playable", async () => {
    await start({ SHUTDOWN_GRACE_MS: "0" });
    const { press, version } = await park();
    const answer = call("POST", `/leagues/${leagueId}/actions/ready`, press);
    await simulating();
    proc!.kill("SIGTERM");
    const [res, exit] = await Promise.all([answer, stopped()]);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/nothing was saved/i);
    expect(exit.code).toBe(0);
    expect(exit.ms).toBeLessThan(8_000);
    expect((await read()).version, "nothing was written").toBe(version);

    // the same press, on the next process, plays it once
    await start();
    const again = await call("POST", `/leagues/${leagueId}/actions/ready`, press);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await call("POST", `/leagues/${leagueId}/actions/ready`, press)).status).toBe(409);
  });

  maybe("a press that reaches the simulator only after it was stopped is refused too, not played on a new worker", async () => {
    // the gap is a few milliseconds between taking the league's lock and handing the games over: hold the press in it
    await start({ SHUTDOWN_GRACE_MS: "0" });
    const { press, version } = await park();
    await db.query("BEGIN");
    await db.query("LOCK TABLE league_secrets IN ACCESS EXCLUSIVE MODE"); // read under the lock, before any game
    const answer = call("POST", `/leagues/${leagueId}/actions/ready`, press);
    await until(async () => (await db.query(`SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`, [dbs!.target.name])).rows.length > 0, "the press to be held");
    proc!.kill("SIGTERM");
    await until(() => lifecycle().some((l) => l.event === "simulations-stopped"), "the simulator to be stopped");
    await db.query("COMMIT");
    const [res, exit] = await Promise.all([answer, stopped()]);
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body.error).toMatch(/nothing was saved/i);
    expect(exit.code).toBe(0);
    expect((await read()).version, "nothing was written").toBe(version);
  });

  maybe("killed outright mid-press: nothing is saved, the lock is gone at once, and the same press plays once", async () => {
    await start();
    const { press, version } = await park();
    const answer = call("POST", `/leagues/${leagueId}/actions/ready`, press).catch(() => "connection lost");
    await simulating();
    kill();
    expect(await answer).toBe("connection lost");
    expect((await read()).version).toBe(version);
    await start();
    expect((await call("POST", `/leagues/${leagueId}/actions/ready`, press)).status).toBe(200);
    expect((await read()).state.games.length).toBeGreaterThan(50);
  });

  maybe("idle, with a browser listening for changes: closes the stream and is gone promptly", async () => {
    await start();
    const stream = await fetch(`${base}/leagues/${leagueId}/stream`, { headers: { cookie } });
    expect(stream.status).toBe(200);
    const ended = stream.text().then(() => true, () => true);
    proc!.kill("SIGTERM");
    const { code, ms } = await stopped();
    expect(code).toBe(0);
    expect(ms).toBeLessThan(4_000);
    expect(await ended).toBe(true);
  });
});
