import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { fillRosterGaps } from "@/state/seed.ts";

import { createIsolatedDatabases, type IsolatedDatabases } from "./helpers/isolated-database.js";
import { requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A press whose games are played one week at a time, ahead of the transaction that commits them (`stepRunner.ts`), through
 * the real server on a real database of its own: what the GMs waiting see, what they may do meanwhile, and what a restart,
 * a second server or an interrupted preparation costs. (step-core.test.ts proves the football is the same.)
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

describe("a block played week by week", () => {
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
      env: { ...clean, PORT: String(port), DATABASE_URL: dbs!.target.url, SESSION_SECRET: "x".repeat(40), PREPARE_BLOCKS: "off", STEP_ANSWER_MS: "150", ...env },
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
    await db.query(`DELETE FROM block_runs`);
    await db.query(`UPDATE league_state SET state = $2, stage = 'regularSeason', week = 1, phase_ends_at = NULL, version = version + 1 WHERE league_id = $1`, [leagueId, JSON.stringify(state)]);
    const view = await call("GET", `/leagues/${leagueId}`);
    return { press: { ready: true, stage: "regularSeason", checkpoint: view.body.checkpoint }, version: (await read()).version };
  }
  /** parked without a server running */
  async function park0(): Promise<void> {
    await start();
    await park();
    kill();
    await db.query(`DELETE FROM block_runs`);
  }
  const stopped = async () => {
    const t = Date.now();
    const code = await new Promise<number | null>((r) => proc!.once("exit", (c) => r(c)));
    return { code, ms: Date.now() - t };
  };
  const events = () => out.split("\n").filter((l) => l.startsWith("block-step ")).map((l) => JSON.parse(l.slice(11)) as Record<string, any>);
  const row = async () => (await db.query(`SELECT done, total, press IS NOT NULL AS press, sealed_until > now() AS sealed FROM block_runs WHERE league_id = $1`, [leagueId])).rows[0] as { done: number; total: number; press: boolean; sealed: boolean } | undefined;
  const played = (n: number) => until(async () => ((await row())?.done ?? 0) >= n, `${n} weeks to be saved`);
  const press = (body: unknown) => call("POST", `/leagues/${leagueId}/actions/ready`, body);
  const plan = (blitz: number) => call("POST", `/leagues/${leagueId}/actions/gameplan`, { plan: { blitz } });
  const moved = async (version: string) => until(async () => (await read()).version !== version, "the league to move");
  /** the document, without the clock */
  const doc = async () => {
    const { stageDeadlineAt: _d, stageEnteredAt: _e, ...rest } = (await read()).state;
    return JSON.stringify(rest);
  };

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    dbs = await createIsolatedDatabases(process.env, "wentz_step");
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

  maybe("is answered at once with how far along it is, keeps the league as it was meanwhile, and commits everything together", async () => {
    await start();
    const { press: body, version } = await park();
    const stream = await fetch(`${base}/leagues/${leagueId}/stream`, { headers: { cookie } });
    let heard = "";
    void (async () => {
      for await (const chunk of stream.body!) heard += Buffer.from(chunk).toString();
    })().catch(() => undefined);

    const first = await press(body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ moved: false, playing: { total: 5 } });
    await played(1);
    expect((await call("GET", `/leagues/${leagueId}/playing`)).body.playing).toMatchObject({ total: 5, label: expect.stringMatching(/^week [6-9]$/) });
    expect((await read()).version, "nothing of it is in the league yet").toBe(version);
    const refused = await plan(33);
    expect(refused.status, "the plans the games are being played with").toBe(423);
    expect(refused.body.error).toMatch(/being played right now/);
    expect((await call("GET", `/leagues/${leagueId}`)).status, "reading goes on").toBe(200);
    const twice = await press(body); // an impatient second press joins the first
    expect([200, 409], JSON.stringify(twice.body)).toContain(twice.status);

    await moved(version);
    await until(async () => !(await row()), "the kept weeks to be cleared");
    const { state } = await read();
    expect(new Set(state.games.map((g: any) => g.week))).toEqual(new Set([5, 6, 7, 8, 9]));
    expect(state.seasonSegments.index, "one press, one block").toBe(1);
    expect((await press(body)).status, "the same press again is an old one").toBe(409);
    expect((await plan(33)).status, "and the league is open again").toBe(200);
    expect((await call("GET", `/leagues/${leagueId}/playing`)).body).toEqual({ playing: null });
    const told = heard.split("\n\n").filter((f) => f.includes("event: playing")).map((f) => JSON.parse(f.split("data: ")[1]!));
    expect(told.length).toBeGreaterThan(2);
    for (const t of told) if (t.playing) expect(Object.keys(t.playing).sort(), "progress and nothing else").toEqual(["done", "label", "total"]);
  });

  maybe("commits the document an ordinary press commits", async () => {
    await start({ STEP_ANSWER_MS: "60000" });
    const { press: body } = await park();
    const before = await read();
    const res = await press(body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(events().at(-1)).toMatchObject({ event: "played", pieces: 5 });
    const stepped = await doc();
    kill();
    await db.query(`UPDATE league_state SET state = $2, stage = 'regularSeason', week = 1, version = version + 1 WHERE league_id = $1`, [leagueId, JSON.stringify(before.state)]);
    await start({ STEP_BLOCKS: "off" });
    expect((await press(body)).status).toBe(200);
    expect(events()).toEqual([]);
    expect(await doc()).toBe(stepped);
  });

  maybe("told to stop half-way: goes at once, and the next server finishes the press from the weeks already played", async () => {
    await start();
    const { press: body, version } = await park();
    await press(body);
    await played(2);
    proc!.kill("SIGTERM");
    const exit = await stopped();
    expect(exit.code).toBe(0);
    expect(exit.ms).toBeLessThan(8_000);
    expect((await read()).version, "nothing half-played reaches the league").toBe(version);
    expect(await row()).toMatchObject({ press: true, sealed: null });
    await start();
    await moved(version); // nobody pressed anything
    expect((await read()).state.seasonSegments.index).toBe(1);
    expect(events().find((e) => e.event === "played")!.resumed).toBeGreaterThanOrEqual(2);
  });

  maybe("killed outright half-way: the league opens again by itself, and a new press carries on from the weeks kept", async () => {
    await start();
    const { press: body, version } = await park();
    await press(body);
    await played(2);
    kill();
    await db.query(`UPDATE block_runs SET press = NULL, sealed_until = now() + interval '3 seconds' WHERE league_id = $1`, [leagueId]); // the wait, shortened
    await start();
    if ((await row())?.sealed) expect((await press(body)).status).toBe(423);
    await until(async () => !(await row())?.sealed, "the dead server's seal to lapse");
    expect((await press(body)).status).toBe(200);
    await moved(version);
    expect(events().find((e) => e.event === "played")!.resumed).toBeGreaterThanOrEqual(2);
  });

  maybe("a change made before the next press is in the games: weeks kept from the old plans are not used", async () => {
    await start();
    const { press: body, version } = await park();
    await press(body);
    await played(1);
    kill();
    await db.query(`UPDATE block_runs SET press = NULL, sealed_until = NULL, owner = NULL WHERE league_id = $1`, [leagueId]);
    await start();
    expect((await plan(41)).status).toBe(200);
    const changed = (await read()).version;
    expect(changed).not.toBe(version);
    await press(body);
    await moved(changed);
    expect(events().find((e) => e.event === "played")!.resumed).toBe(0);
    expect((await read()).state.gamePlans.GB.blitz).toBe(41);
  });

  maybe("two servers given the same press play it once", async () => {
    await start();
    const { press: body, version } = await park();
    const one = { base, proc };
    await start();
    const two = { base, proc };
    const at = (b: string) => fetch(`${b}/leagues/${leagueId}/actions/ready`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }).then((r) => r.status);
    try {
      const statuses = await Promise.all([at(one.base), at(two.base)]);
      expect(statuses.every((s) => [200, 409, 423].includes(s)), String(statuses)).toBe(true);
      expect(statuses).toContain(200);
      await moved(version);
      await until(async () => !(await row()), "the kept weeks to be cleared");
      const { state } = await read();
      expect(state.seasonSegments.index).toBe(1);
      expect(new Set(state.games.map((g: any) => g.id)).size).toBe(state.games.length);
    } finally {
      for (const p of [one.proc, two.proc]) try { process.kill(-p!.pid!, "SIGKILL"); } catch { /* gone */ }
    }
  });

  maybe("background preparation interrupted by a restart carries on from the weeks it finished", async () => {
    const env = { PREPARE_BLOCKS: "on", PREPARE_DEBOUNCE_MS: "50" };
    await park0();
    await start(env);
    await played(1);
    kill();
    expect((await row())!.sealed, "nobody pressed: the league is open").toBeFalsy();
    await start(env);
    await until(() => out.includes('"event":"prepared"'), "the preparation to finish");
    const prepared = out.split("\n").find((l) => l.includes('"event":"prepared"'))!;
    expect(JSON.parse(prepared.slice("block-prep ".length)).resumedWeeks).toBeGreaterThanOrEqual(1);
  });
});
