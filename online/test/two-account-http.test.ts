import { spawn, type ChildProcess } from "node:child_process";

import pg from "pg";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { beginCoachingHiring, checkCoachingMarketHire, coachingMarketOnTheClock, coachingTurnToken, openCoachingMarket, seedCoachingMarket } from "@/state/coachingMarket.ts";
import { cleanPlan } from "@/state/gamePlan.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { reconciliationOnTheClock } from "@/state/reconciliationTurns.ts";
import { PRESEASON_WEEKS } from "@/state/stageMachine.ts";

import { createIsolatedDatabases, type IsolatedDatabases } from "./helpers/isolated-database.js";
import { RETIREE_FIXTURE_SEED, stageRetireeMarket } from "./helpers/retiree-fixture.js";
import { databaseRequired, prepareDatabase } from "./requireDatabase.js";

/**
 * Two people, one league, through the real HTTP server and a real PostgreSQL.
 *
 * What is real: the accounts (`/auth/register`, `/auth/login`, a session cookie per person), joining by invite
 * code, every action (plans, ready, reveal, coaching market, delegation) as an HTTP request, and a server that is a
 * separate process and is killed and started again in the middle of the coaching market. The database is the only
 * thing that survives that restart.
 *
 * What is a fixture, and why: the league is moved straight to the end of an offseason (the game's own
 * `openCoachingMarket` and `recordRetireeEvidence` do the rest: `helpers/retiree-fixture.ts`), because walking there
 * from a draft takes minutes and is covered elsewhere (`full-circuit`, `humans-only-circuit`). A deadline is moved
 * into the past in the database and the sweep is called, instead of waiting for it. The server child runs with
 * NODE_ENV=test, so it never sweeps by itself: the test is the only clock.
 *
 * This is the one place where a hire, a pass, delegation, a timeout and a restart are checked over HTTP together;
 * the finer points (races between processes, the inbox SQL, snapshot immutability) have suites of their own.
 *
 * ISOLATION. `sweep()` plays every overdue league in its database, and in the shared test database other files run in
 * parallel and set overdue deadlines on purpose. So this suite does not use the shared database: it creates two new,
 * uniquely named databases on the same local server (`helpers/isolated-database.ts`): its own, which the HTTP server child,
 * every direct query and the sweep all use, and an "outside" one holding an overdue league that the suite must leave
 * alone. Both are dropped at the end, and only those two, never a database that already existed. It refuses any server
 * that is not on this machine. See the tests named "isolated" below.
 *
 * Fails, never skips quietly, when its database is missing in CI; with no DATABASE_URL elsewhere it is reported as
 * skipped.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;

if (!url) {
  const why = "two-account-http needs a database (DATABASE_URL)";
  if (databaseRequired()) it(why, () => { throw new Error(`${why}. This run requires one (CI or REQUIRE_DATABASE is set).`); });
  else it.skip(`${why} — SKIPPED`, () => undefined);
} else {
  suite();
}

type Res = { status: number; body: any };

class Session {
  cookie = "";
  constructor(readonly label: string, private readonly base: () => string) {}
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

function suite() {
  describe("two accounts over real HTTP", () => {
    const stamp = Date.now();
    const PASSWORD = "correct horse battery";
    let child: ChildProcess | null = null;
    let base = "";
    let leagueId = "";
    let inviteCode = "";
    const gm: Record<string, string> = {};
    const A_PLAN = cleanPlan({ blitz: 55, passRate: -7 });
    const B_PLAN = cleanPlan({ blitz: -80, passRate: 15 });
    const A_PLAN_LATER = cleanPlan({ blitz: 100, passRate: 15, qbRun: 100 });
    const names = { a: `Alice ${stamp}`, b: `Bob ${stamp}`, x: `Xavier ${stamp}` };
    const userIds: string[] = [];
    const a = new Session("A", () => base);
    const b = new Session("B", () => base);
    const x = new Session("X", () => base);
    const byTeam = (team: string) => (team === "KC" ? a : b);
    let expectedEntrants: string[] = [];
    let season = 0;
    const executed: string[] = [];

    async function startServer(): Promise<void> {
      const proc = spawn(process.execPath, ["--import", "tsx", "test/helpers/http-server-child.ts"], {
        cwd: new URL("..", import.meta.url).pathname,
        env: { ...process.env, NODE_ENV: "test", DB_POOL_MAX: "4" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = proc;
      let err = "";
      proc.stderr!.on("data", (d) => (err += d));
      const port = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not start: ${err}`)), 60_000);
        proc.stdout!.on("data", (d) => {
          const m = /LISTENING (\d+)/.exec(String(d));
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        proc.on("exit", (code) => reject(new Error(`server exited early (${code}): ${err}`)));
      });
      base = `http://127.0.0.1:${port}`;
    }
    async function stopServer(): Promise<void> {
      const proc = child;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      const gone = new Promise<void>((r) => proc.once("exit", () => r()));
      proc.kill("SIGTERM");
      await gone;
      child = null;
    }

    type Db = typeof import("../src/db.js");
    let pool!: Db["pool"];
    let readLeague!: Db["readLeague"];
    let withLeague!: Db["withLeague"];
    let sweep!: (typeof import("../src/phases.js"))["sweep"];
    let regenerateBroadcast!: (typeof import("../src/blocks.js"))["regenerateBroadcast"];
    let iso: IsolatedDatabases | null = null;
    let outsideClient: pg.Client | null = null;
    const savedEnv = { DATABASE_URL: process.env.DATABASE_URL, TEST_DATABASE_URL: process.env.TEST_DATABASE_URL };
    const OUTSIDE_LEAGUE = "outside_overdue_league";
    type OutsideRow = { version: string; phase_ends_at: string | null; stage: string; season: number; state_md5: string; overdue: boolean };
    let outsideBefore: OutsideRow | null = null;
    const outsideRow = async (): Promise<OutsideRow> => {
      const r = await outsideClient!.query(
        `SELECT version::text AS version, phase_ends_at::text AS phase_ends_at, stage, season, md5(state::text) AS state_md5,
                (phase_ends_at IS NOT NULL AND phase_ends_at <= now()) AS overdue
           FROM league_state WHERE league_id = $1`,
        [OUTSIDE_LEAGUE],
      );
      return r.rows[0] as OutsideRow;
    };

    beforeAll(async () => {
      if (process.env.DB_POOL_MAX === "1") {
        throw new Error(
          "This suite needs real concurrent connections (two requests at once, and a second server process). Run it against native PostgreSQL without DB_POOL_MAX=1; PGlite's single session cannot show it.",
        );
      }
      // two new databases; nothing below ever falls back to the shared one
      iso = await createIsolatedDatabases();
      // from here on, this worker (and the server child it spawns) can only reach the isolated database. The modules that
      // read DATABASE_URL when they load are imported only now, so the shared database is never bound to a connection pool.
      process.env.DATABASE_URL = iso.target.url;
      delete process.env.TEST_DATABASE_URL;
      ({ pool, readLeague, withLeague } = await import("../src/db.js"));
      ({ sweep } = await import("../src/phases.js"));
      ({ regenerateBroadcast } = await import("../src/blocks.js"));
      const where = await pool.query<{ d: string }>("SELECT current_database() AS d");
      if (where.rows[0]!.d !== iso.target.name) {
        throw new Error(`two-account-http: the pool is on "${where.rows[0]!.d}", not on its isolated database; refusing to run`);
      }
      const attempt = await prepareDatabase(pool);
      if (!attempt.reachable) throw new Error(`two-account-http: the database could not be reached: ${attempt.failure}`);

      // an overdue league in the OTHER database: what a neighbouring file's league looks like to a sweep that must not see it
      outsideClient = new pg.Client({ connectionString: iso.outside.url });
      await outsideClient.connect();
      await outsideClient.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ('outside_user','outside','outside','x','y')`);
      await outsideClient.query(`INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ($1,'Outside','outside_user','OUTSIDE1')`, [OUTSIDE_LEAGUE]);
      const outsideState = createLeague(101, DEFAULT_CONFIG);
      await outsideClient.query(
        `INSERT INTO league_state (league_id, state, season, stage, week, phase_ends_at) VALUES ($1,$2,$3,$4,$5, now() - interval '2 hours')`,
        [OUTSIDE_LEAGUE, outsideState, outsideState.season, outsideState.stage, outsideState.week],
      );
      outsideBefore = await outsideRow();
      if (!outsideBefore.overdue) throw new Error("two-account-http: the outside league should be overdue");
      await startServer();
    }, 120_000);

    let sessionsBeforeDrop: { target: number; outside: number } | null = null;
    let dropped: string[] = [];
    afterAll(async () => {
      // order matters: stop our server process, close every connection of ours, then drop; only what this run created
      await stopServer();
      await pool?.end().catch(() => {});
      await outsideClient?.end().catch(() => {});
      process.env.DATABASE_URL = savedEnv.DATABASE_URL;
      if (savedEnv.TEST_DATABASE_URL === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = savedEnv.TEST_DATABASE_URL;
      if (iso) {
        const out = await iso.dispose();
        sessionsBeforeDrop = out.sessionsBeforeDrop;
        dropped = out.dropped;
      }
      expect(sessionsBeforeDrop, "no connection of this suite was still open when its databases were dropped").toEqual({ target: 0, outside: 0 });
      expect(dropped).toHaveLength(2);
    });

    const pull = async (who: Session): Promise<LeagueState> => {
      const r = await who.call("GET", `/leagues/${leagueId}`);
      expect(r.status, `pull as ${who.label}`).toBe(200);
      return r.body.state as LeagueState;
    };
    const stored = async (): Promise<LeagueState> => (await readLeague(leagueId))!.state;
    const act = (who: Session, path: string, body: unknown = {}) => who.call("POST", `/leagues/${leagueId}/actions/${path}`, body);
    const ready = (who: Session, stage: string) => act(who, "ready", { ready: true, stage });

    // ---------------------------------------------------------------- accounts and joining

    it("registers and logs in two accounts with real passwords and sessions", async () => {
      const ra = await a.call("POST", "/auth/register", { name: names.a, password: PASSWORD });
      const rb = await b.call("POST", "/auth/register", { name: names.b, password: PASSWORD });
      const rx = await x.call("POST", "/auth/register", { name: names.x, password: PASSWORD });
      expect([ra.status, rb.status, rx.status]).toEqual([200, 200, 200]);
      for (const r of [ra, rb, rx]) userIds.push(r.body.user.id);
      expect(new Set(userIds).size).toBe(3);
      expect((await a.call("GET", "/auth/me")).body.user.id).toBe(ra.body.user.id);
      // sign B out, check the session is gone, and sign back in with the password
      expect((await b.call("POST", "/auth/logout")).status).toBe(200);
      b.cookie = "";
      expect((await b.call("GET", "/leagues")).status).toBe(401);
      const wrong = await b.call("POST", "/auth/login", { name: names.b, password: "not the password" });
      expect(wrong.status).toBe(401);
      const login = await b.call("POST", "/auth/login", { name: names.b, password: PASSWORD });
      expect(login.status).toBe(200);
      expect(login.body.user.id).toBe(rb.body.user.id);
      expect((await b.call("GET", "/auth/me")).body.user.id).toBe(rb.body.user.id);
      executed.push("accounts");
    });

    it("creates a default league with real players; the second account joins by invite code and claims a team", async () => {
      const created = await a.call("POST", "/leagues", { name: `Two accounts ${stamp}`, humanSlots: 2, config: { fantasyDraft: false } });
      expect(created.status).toBe(200);
      leagueId = created.body.leagueId;
      inviteCode = created.body.inviteCode;

      // B arrives with only the code
      const look = await b.call("GET", `/invites/${inviteCode}`);
      expect(look.status).toBe(200);
      expect(look.body.league.id).toBe(leagueId);
      expect(look.body.openTeams.length).toBeGreaterThan(0);
      expect(look.body.openTeams).toContain("GB");
      expect((await x.call("GET", `/leagues/${leagueId}`)).status).toBe(403);

      const claimB = await b.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "GB", inviteCode });
      expect(claimB.status).toBe(200);
      const claimA = await a.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "KC" });
      expect(claimA.status).toBe(200);
      gm.KC = claimA.body.gmId;
      gm.GB = claimB.body.gmId;
      // a taken team, and a full league, are refused
      expect((await x.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "GB", inviteCode })).status).toBe(409);
      // knowing the league id is not an invitation
      expect((await x.call("POST", `/leagues/${leagueId}/claim`, { teamCode: "GB" })).status).toBe(403);

      for (const who of [a, b]) {
        const list = await who.call("GET", "/leagues");
        expect(list.body.leagues.map((l: { id?: string; leagueId?: string }) => l.id ?? l.leagueId)).toContain(leagueId);
      }
      // the default is the real-player pool, and both people see the same league
      const sa = await pull(a);
      const sb = await pull(b);
      expect(sa.config.playerPool ?? "legacy").toBe("legacy");
      expect(sa.season).toBe(sb.season);
      expect(sa.gms.filter((g) => g.isHuman).map((g) => g.teamCode).sort()).toEqual(["GB", "KC"]);
      season = sa.season;
      executed.push("join");
    });

    // ---------------------------------------------------------------- retired-player coaches enter the market

    it("opens the offseason market through the stage machine: retired players have entered before anyone is on the clock", async () => {
      // the fixture: elite retirees 3-5 seasons back, evidence recorded by the game, market opened by the game
      // The online league was made with a clock-derived seed, so its players and coaches differ from run to run. The world is
      // replaced by one built from the fixed seed (same config, same two seats), as `postseason-all-eliminated` does, so the
      // market below is the same on every run. The accounts, the franchises and the invite stay the ones made over HTTP.
      await withLeague(leagueId, async ({ state }) => {
        const db = state as LeagueState;
        const s = createLeague(RETIREE_FIXTURE_SEED, { ...db.config });
        fillRosterGaps(s);
        s.gms = db.gms.map((g, i) => ({ ...s.gms[i]!, ...g }));
        for (const code of Object.keys(s.teams)) s.teams[code]!.controlledBy = { kind: "ai" };
        for (const g of s.gms) if (g.teamCode) s.teams[g.teamCode]!.controlledBy = { kind: "human", gmId: g.id };
        stageRetireeMarket(s);
        s.readiness = {};
        for (const g of s.gms) s.readiness[g.id] = !g.isHuman;
        return { result: null, state: s };
      });
      const fixture = await stored();
      expect(fixture.stage).toBe("freeAgencySummary");
      expect(fixture.seed).toBe(RETIREE_FIXTURE_SEED);
      expect(fixture.retireeEvidence!.length).toBeGreaterThan(30);
      // what the unchanged rules bring in for this exact league, computed without the server
      const ref = structuredClone(fixture);
      beginCoachingHiring(ref);
      expectedEntrants = Object.values(ref.coaches).filter((c) => c.origin === "retiredPlayer").map((c) => c.id).sort();
      expect(expectedEntrants.length).toBeGreaterThanOrEqual(2);

      const [first, second] = reconciliationOnTheClock(fixture) === "KC" ? [a, b] : [b, a];
      expect((await ready(second, "freeAgencySummary")).status).toBe(409); // rosters are squared one GM at a time
      expect((await ready(first, "freeAgencySummary")).status).toBe(200);
      expect((await pull(a)).stage).toBe("freeAgencySummary"); // one person alone does not move the league
      expect((await ready(second, "freeAgencySummary")).status).toBe(200);

      const s = await pull(a);
      expect(s.stage).toBe("coachingHiring");
      const entrants = Object.values(s.coaches).filter((c) => c.origin === "retiredPlayer").map((c) => c.id).sort();
      expect(entrants).toEqual(expectedEntrants); // the same players the pure rules pick: nothing inserted, nothing forced
      for (const c of Object.values(s.coaches).filter((c) => c.origin === "retiredPlayer")) {
        const gap = fixture.season - c.sourceRetiredSeason!;
        expect(gap).toBeGreaterThanOrEqual(3);
        expect(gap).toBeLessThanOrEqual(5);
        expect(c.id).toBe(`cp_${c.sourcePlayerId}`);
        expect(c.enteredSeason).toBe(fixture.season);
        expect(s.coachingMarket!.entrants).toContain(c.id);
        expect(s.coachSourcePlayerIds).toContain(c.sourcePlayerId);
      }
      // and they are on the market before the first human turn: no human has acted
      const h = s.coachingMarket!.hiring!;
      expect(h.moves.filter((m) => m.team === "KC" || m.team === "GB")).toHaveLength(0);
      expect(["KC", "GB"]).toContain(coachingMarketOnTheClock(s));
      executed.push("retiree-entry");
    });

    // ---------------------------------------------------------------- the market, turn by turn

    it("plays the market over HTTP: a hire raced twice, a wrong turn, a stale click, delegation across a server restart, a timeout, resuming", async () => {
      const hire = (who: Session, coachId: string, turn: string) => act(who, "coaching-market", { coachId, turn });
      const pass = (who: Session, turn: string) => act(who, "coaching-market", { pass: true, turn });
      const staffMoves = (s: LeagueState, team: string) => s.coachingMarket!.hiring!.moves.filter((m) => m.team === team && m.by === "staff");
      const hireable = (s: LeagueState, team: string, retireeFirst: boolean) => {
        const pool = Object.values(s.coaches).filter((c) => c.team === null && c.status !== "retired" && checkCoachingMarketHire(s, team, c.id).ok);
        pool.sort((p, q) => (retireeFirst ? Number(q.origin === "retiredPlayer") - Number(p.origin === "retiredPlayer") : 0) || p.id.localeCompare(q.id));
        return pool[0]!;
      };

      let hiredFirst = false;
      let passedStale = false;
      let restarted = false;
      let timedOut = false;
      let ownTurnAfterResume = false;
      let resumedTeam = "";
      let delegatedTeam = "";
      let hiresByHumans = 0;

      for (let i = 0; i < 120; i++) {
        const s = await pull(a);
        const h = s.coachingMarket!.hiring!;
        if (h.complete) break;
        const clock = coachingMarketOnTheClock(s)!;
        expect(["KC", "GB"], "the board only ever stops for a person").toContain(clock);
        const other = clock === "KC" ? "GB" : "KC";
        const token = coachingTurnToken(s);
        const who = byTeam(clock);

        if (!hiredFirst) {
          // two identical clicks at once from the person on the clock: one press (coalesce.ts), one hire, both told the same
          const coach = hireable(s, clock, true);
          const before = h.moves.length;
          const out = await Promise.all([hire(who, coach.id, token), hire(who, coach.id, token)]);
          expect(out.map((r) => r.status)).toEqual([200, 200]);
          // and the same click again, after the answer, is refused: its turn is over
          expect((await hire(who, coach.id, token)).status).toBeGreaterThanOrEqual(400);
          const after = await stored();
          expect(after.coaches[coach.id]!.team).toBe(clock);
          expect(after.coachingMarket!.hiring!.moves.slice(before).filter((m) => m.team === clock && m.kind === "hire")).toHaveLength(1);
          hiredFirst = true;
          hiresByHumans++;
          continue;
        }
        if (!passedStale) {
          // the other person is not on the clock; the right person passes; the same click again is stale
          const wrong = await pass(byTeam(other), token);
          expect(wrong.status).toBe(409);
          expect((await pass(who, token)).status).toBe(200);
          const stale = await pass(who, token);
          expect(stale.status).toBe(409);
          passedStale = true;
          continue;
        }
        if (!restarted) {
          // delegate the other person's market turns, kill the server, start another, and check what the database kept
          delegatedTeam = other;
          expect((await act(byTeam(other), "coaching-market/delegate")).status).toBe(200);
          const before = await pull(a);
          expect(before.coachingMarket!.delegated).toEqual([other]);
          const snap = {
            token: coachingTurnToken(before),
            clock: coachingMarketOnTheClock(before),
            delegated: before.coachingMarket!.delegated,
            moves: before.coachingMarket!.hiring!.moves.length,
            owners: Object.fromEntries(Object.values(before.coaches).filter((c) => c.team).map((c) => [c.id, c.team])),
          };
          expect(snap.token).toBe(token);
          await stopServer();
          await startServer();
          const afterRestart = await pull(b); // the other account, on the new process
          expect(coachingTurnToken(afterRestart)).toBe(snap.token);
          expect(coachingMarketOnTheClock(afterRestart)).toBe(snap.clock);
          expect(afterRestart.coachingMarket!.delegated).toEqual(snap.delegated);
          expect(afterRestart.coachingMarket!.hiring!.moves.length).toBe(snap.moves);
          expect(Object.fromEntries(Object.values(afterRestart.coaches).filter((c) => c.team).map((c) => [c.id, c.team]))).toEqual(snap.owners);
          // the session cookies are signed, not stored in the process: both people are still signed in
          expect((await a.call("GET", "/auth/me")).status).toBe(200);
          // the token taken before the restart still means this turn: it acts once, then it is stale
          const coach = hireable(afterRestart, clock, false);
          expect((await hire(byTeam(clock), coach.id, snap.token)).status).toBe(200);
          hiresByHumans++;
          expect((await hire(byTeam(clock), coach.id, snap.token)).status).toBe(409);
          // the delegated person's turn, which came up after the restart, was played by the staff, once
          const played = await pull(a);
          expect(staffMoves(played, delegatedTeam).length).toBeGreaterThanOrEqual(1);
          expect(played.coachingMarket!.delegated).toEqual([delegatedTeam]);
          // take it back: that person's next turn is their own
          expect((await act(byTeam(delegatedTeam), "coaching-market/resume")).status).toBe(200);
          expect((await pull(b)).coachingMarket!.delegated ?? []).toEqual([]);
          resumedTeam = delegatedTeam;
          restarted = true;
          continue;
        }
        if (!timedOut) {
          // a person who does not move: the deadline is put in the past and the sweep plays their turn
          await pool.query(`UPDATE league_state SET phase_ends_at = now() - interval '1 minute' WHERE league_id = $1`, [leagueId]);
          const before = staffMoves(await stored(), clock).length;
          const swept = await sweep();
          expect(swept.map((o) => o.leagueId), "the sweep saw this suite's league and nothing else").toEqual([leagueId]);
          expect(swept[0]!.autopiloted).toContain(clock);
          const after = await stored();
          expect(staffMoves(after, clock).length).toBe(before + 1);
          // the late click for the turn the staff took is stale
          expect((await pass(who, token)).status).toBe(409);
          timedOut = true;
          continue;
        }
        // from here on both people play their own turns; the one who resumed is not on staff autopilot any more
        const movesBefore = h.moves.length;
        const hireNow = hiresByHumans < 4 && h.round < 4;
        const res = hireNow ? await hire(who, hireable(s, clock, false).id, token) : await pass(who, token);
        expect(res.status).toBe(200);
        if (hireNow) hiresByHumans++;
        const latest = (await stored()).coachingMarket!.hiring!.moves.slice(movesBefore).find((m) => m.team === clock)!;
        expect(latest.by).toBeUndefined();
        if (clock === resumedTeam) ownTurnAfterResume = true;
      }

      const end = await stored();
      expect(end.coachingMarket!.hiring!.complete).toBe(true);
      expect({ hiredFirst, passedStale, restarted, timedOut, ownTurnAfterResume }).toEqual({ hiredFirst: true, passedStale: true, restarted: true, timedOut: true, ownTurnAfterResume: true });
      // one owner per coach, every job filled once the board is done and the window closes
      executed.push("market");
    }, 600_000);

    it("isolated: the sweep above could not see an overdue league in another database, which is exactly as it was", async () => {
      const now = await outsideRow();
      expect(now).toEqual(outsideBefore);
      expect(now.overdue).toBe(true);
      // everything this suite touches is in its own database: the league made over HTTP is there, the outside league is not
      expect(await readLeague(leagueId)).not.toBeNull();
      expect(await readLeague(OUTSIDE_LEAGUE)).toBeNull();
      const here = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM leagues`);
      expect(here.rows[0]!.n).toBe(1);
      executed.push("isolation");
    });

    // ---------------------------------------------------------------- plans, the checkpoint, replay and the rollover

    /** Both people press ready at the stage the league is in, until it reaches `target`. */
    async function advanceBoth(target: string): Promise<string[]> {
      const route: string[] = [];
      for (let i = 0; i < 12; i++) {
        const s = await pull(a);
        if (s.stage === target) return route;
        route.push(s.stage);
        for (const [who, team] of [[a, "KC"], [b, "GB"]] as const) {
          const r = await ready(who, s.stage);
          expect(r.status, `${team} ready at ${s.stage}: ${JSON.stringify(r.body)}`).toBe(200);
        }
      }
      throw new Error(`never reached ${target}; route ${route.join(" > ")}`);
    }

    it("saves plans over HTTP, reaches the preseason checkpoint, and the played games keep exactly those plans and staffs", async () => {
      await advanceBoth("offseasonDepthChart");
      expect((await act(a, "gameplan", { plan: A_PLAN })).status).toBe(200);
      expect((await act(b, "gameplan", { plan: B_PLAN })).status).toBe(200);
      // each person reads their own plan back and never the other's; the stranger reads nothing
      expect((await pull(a)).gamePlans).toEqual({ KC: A_PLAN });
      expect((await pull(b)).gamePlans).toEqual({ GB: B_PLAN });
      expect((await x.call("GET", `/leagues/${leagueId}`)).status).toBe(403);

      const route = await advanceBoth("preseason");
      expect(route).toEqual(["offseasonDepthChart"]);
      const raw = await stored();
      // the rollover: a new season, and what the market left behind is still there
      expect(raw.season).toBe(season + 1);
      expect(raw.coachSourcePlayerIds).toEqual(expect.arrayContaining(expectedEntrants.map((id) => id.replace(/^cp_/, ""))));
      expect(raw.coachingMarket!.status).toBe("closed");

      // the preseason was simulated once, at that checkpoint, with the plans and staffs of that moment
      const pre = raw.games.filter((g) => g.phase === "PRE" && g.played);
      expect(pre.length).toBeGreaterThan(10);
      expect(pre.every((g) => g.plans && g.staffs)).toBe(true);
      const holder = (team: string, role: string) => Object.values(raw.coaches).find((c) => c.team === team && c.role === role)!.name;
      for (const g of pre) {
        expect(g.staffs!.home.headCoach.name).toBe(holder(g.homeTeam, "HC"));
        expect(g.staffs!.away.oc.name).toBe(holder(g.awayTeam, "OC"));
        expect(g.staffs!.home.dc.name).toBe(holder(g.homeTeam, "DC"));
      }
      const planOf = (g: (typeof pre)[number], team: string) => (g.homeTeam === team ? g.plans!.home : g.plans!.away);
      const kcGames = pre.filter((g) => g.homeTeam === "KC" || g.awayTeam === "KC");
      const gbGames = pre.filter((g) => g.homeTeam === "GB" || g.awayTeam === "GB");
      expect(kcGames.length).toBeGreaterThan(0);
      expect(gbGames.length).toBeGreaterThan(0);
      for (const g of kcGames) expect(planOf(g, "KC")).toEqual(A_PLAN);
      for (const g of gbGames) expect(planOf(g, "GB")).toEqual(B_PLAN);
      const snapshot = JSON.stringify(Object.fromEntries(pre.map((g) => [g.id, { plans: g.plans, staffs: g.staffs }])));

      // replay goes through the authorised route only: nothing before the person has watched, then the same game every time
      const kcGame = kcGames[0]!;
      const path = `/leagues/${leagueId}/games/${kcGame.id}/broadcast`;
      expect((await a.call("GET", path)).status).toBe(403); // a member who has not watched it
      expect((await x.call("GET", path)).status).toBe(403); // not a member at all
      expect((await act(a, "reveal", { through: PRESEASON_WEEKS })).status).toBe(200);
      expect((await act(b, "reveal", { through: PRESEASON_WEEKS })).status).toBe(200);
      // a pull never carries any stored plan, to either person, once the games are visible to them (before they have
      // watched, the games are not in the pull at all, which would make this check pass for the wrong reason)
      for (const [who, own, theirs] of [[a, { KC: A_PLAN }, B_PLAN], [b, { GB: B_PLAN }, A_PLAN]] as const) {
        const s = await pull(who);
        expect(s.gamePlans).toEqual(own);
        expect(s.games.filter((g) => g.played && g.phase === "PRE").length).toBeGreaterThan(10);
        expect(s.games.filter((g) => g.plans)).toEqual([]);
        expect(JSON.stringify(s)).not.toContain(JSON.stringify(theirs));
      }
      const first = await a.call("GET", path);
      expect(first.status).toBe(200);
      // (games are played under the league's secret, so the replay is given it, as the route does)
      const { readHiddenKey, withHiddenDraws } = await import("../src/hiddenDraws.js");
      const key = (await readHiddenKey(pool, leagueId))!;
      expect(first.body.broadcast).toEqual(JSON.parse(JSON.stringify(withHiddenDraws(key, () => regenerateBroadcast(raw, kcGame.id)))));
      expect((await b.call("GET", path)).body.broadcast).toEqual(first.body.broadcast);
      expect((await x.call("GET", path)).status).toBe(403);

      // both rewrite their plans afterwards, and the server restarts: the games already played do not change
      expect((await act(a, "gameplan", { plan: A_PLAN_LATER })).status).toBe(200);
      expect((await act(b, "gameplan", { plan: A_PLAN })).status).toBe(200);
      await stopServer();
      await startServer();
      const after = await stored();
      expect(after.gamePlans).toEqual({ KC: A_PLAN_LATER, GB: A_PLAN });
      const preAfter = after.games.filter((g) => g.phase === "PRE" && g.played);
      expect(JSON.stringify(Object.fromEntries(preAfter.map((g) => [g.id, { plans: g.plans, staffs: g.staffs }])))).toBe(snapshot);
      expect((await a.call("GET", path)).body.broadcast).toEqual(first.body.broadcast);
      expect((await pull(a)).gamePlans).toEqual({ KC: A_PLAN_LATER });
      executed.push("plans-replay-rollover");
    }, 600_000);

    // ---------------------------------------------------------------- the ledger after pruning

    it("a pruned retiree coach does not come back at the next market: the permanent ledger holds, through a reload", async () => {
      const now = await stored();
      const N = now.season; // the market of the season that has just been played comes next
      const fresh = Object.values(now.coaches).filter(
        (c) => c.origin === "retiredPlayer" && c.enteredSeason === season && N - c.sourceRetiredSeason! <= 5,
      );
      expect(fresh.length, "an entrant of last market who is still inside the 3-5 year window").toBeGreaterThanOrEqual(1);

      // control, in memory: with the ledger cleared and the old coaches gone, the unchanged rules DO bring one of them back,
      // so the ledger is what is being tested. (The fixture seed was chosen for this; see helpers/retiree-fixture.ts.)
      const control = structuredClone(now);
      for (const c of fresh) {
        const k = control.coaches[c.id]!;
        k.status = "retired";
        k.retiredSeason = N - 3;
        k.team = null;
        k.contract = null;
      }
      control.coachSourcePlayerIds = [];
      control.stage = "freeAgencySummary";
      openCoachingMarket(control);
      seedCoachingMarket(control);
      const wouldReturn = fresh.filter((c) => control.coaches[c.id]);
      expect(wouldReturn.length, "the control must show a re-entry, or this test proves nothing").toBeGreaterThanOrEqual(1);

      // the real thing: the coaches retired long ago (the lifecycle's own retirement leaves exactly this: retired, no team, no deal), the next market opens and prunes them, over the server
      await withLeague(leagueId, async ({ state }) => {
        const s = state as LeagueState;
        for (const c of fresh) {
          const k = s.coaches[c.id]!;
          k.status = "retired";
          k.retiredSeason = N - 3;
          k.team = null;
          k.contract = null;
        }
        s.stage = "freeAgencySummary";
        for (const g of s.gms) s.readiness[g.id] = !g.isHuman;
        openCoachingMarket(s);
        return { result: null, state: s };
      });
      const opened = await stored();
      for (const c of fresh) {
        expect(opened.coaches[c.id], `${c.id} was pruned`).toBeUndefined();
        expect(opened.coachSourcePlayerIds).toContain(c.sourcePlayerId);
        expect(opened.retireeEvidence!.some((r) => r.playerId === c.sourcePlayerId), "his evidence is still on file and in the window").toBe(true);
      }

      const goes = async () => {
        const [first, second] = reconciliationOnTheClock(await stored()) === "KC" ? [a, b] : [b, a];
        expect((await ready(first, "freeAgencySummary")).status).toBe(200);
        expect((await ready(second, "freeAgencySummary")).status).toBe(200);
      };
      await goes();
      const check = (s: LeagueState) => {
        expect(s.stage).toBe("coachingHiring");
        for (const c of fresh) expect(s.coaches[c.id], `${c.id} was not minted a second time`).toBeUndefined();
        const ledger = s.coachSourcePlayerIds ?? [];
        expect(new Set(ledger).size).toBe(ledger.length);
        const ids = Object.values(s.coaches).filter((c) => c.sourcePlayerId).map((c) => c.sourcePlayerId);
        expect(new Set(ids).size, "one coach per player").toBe(ids.length);
      };
      check(await pull(a));
      // reload: a new server process, a fresh pull, the same answer
      await stopServer();
      await startServer();
      check(await pull(b));
      check(await stored());
      executed.push("ledger-after-pruning");
    }, 600_000);

    it("isolated, control: the same sweep pointed at the outside database does act on its overdue league, so the check above could have failed", async () => {
      expect(await outsideRow()).toEqual(outsideBefore); // still untouched after the whole suite so far
      const out = await new Promise<string>((resolve) => {
        const c = spawn(process.execPath, ["--import", "tsx", "test/helpers/sweep-child.ts"], {
          cwd: new URL("..", import.meta.url).pathname,
          env: { ...process.env, DATABASE_URL: iso!.outside.url, START_AT: "0", DB_POOL_MAX: "2", NODE_ENV: "test" },
        });
        let o = "";
        c.stdout.on("data", (d) => (o += d));
        c.stderr.on("data", (d) => (o += d));
        c.on("close", () => resolve(o));
      });
      expect(out).toContain(OUTSIDE_LEAGUE);
      const after = await outsideRow();
      expect(after.version !== outsideBefore!.version || after.phase_ends_at !== outsideBefore!.phase_ends_at).toBe(true);
      executed.push("isolation-control");
    }, 120_000);

    it("every step above ran: nothing was skipped quietly", () => {
      expect(executed).toEqual(["accounts", "join", "retiree-entry", "market", "isolation", "plans-replay-rollover", "ledger-after-pruning", "isolation-control"]);
    });
  });
}
