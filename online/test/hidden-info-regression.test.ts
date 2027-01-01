import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal, markRevealed } from "@/state/reveal.ts";
import { beginDraft } from "@/state/rules.ts";
import { fillRosterGaps } from "@/state/seed.ts";

import { signSession } from "../src/auth.js";
import { simulateBlock } from "../src/blocks.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Regression coverage for the hidden-information fixes, over the real routes:
 *  (i)   a person's GM strategy is theirs: not sent to anyone else, not inherited by whoever takes the seat after them,
 *        in the live league, in an older save that still carries one, and in an archived league;
 *  (ii)  a commissioner who holds no team gets no GM's draft stars, from the pull, the `?have=` poll, the stream, the
 *        feed, the plan preview and the broadcast;
 *  (iii) none of that redaction touches what is stored.
 * The league holds real results (two simulated weeks, one watched by one GM), real plans on its games, and an archive.
 */
describe("hidden information: regression over the routes", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const users = { comm: `hr_comm_${stamp}`, a: `hr_a_${stamp}`, b: `hr_b_${stamp}`, c: `hr_c_${stamp}`, out: `hr_out_${stamp}` };
  let reachable = false;
  let leagueId = "";
  let baseUrl = "";
  let gmA = "";
  let gmB = "";
  let week1Game = "";
  let starA = "";
  let starB = "";

  const rawText = async () => JSON.stringify((await readLeague(leagueId))!.state);
  const rawState = async () => (await readLeague(leagueId))!.state;
  const mutate = (fn: (s: LeagueState) => void) =>
    withLeague(leagueId, async ({ state }) => {
      fn(state);
      return { result: null, state, events: [] };
    });

  /** Two simulated weeks, as a checkpoint leaves them; only A has watched week 1. Strategies are chosen before this, at setup. */
  const enterSeason = () =>
    mutate((s) => {
      fillRosterGaps(s);
      const sim = new MockSimulationService();
      if (!s.schedule?.length) s.schedule = sim.generateSchedule(s.season, Object.keys(s.teams));
      s.stage = "regularSeason";
      s.reveal = emptyReveal();
      simulateBlock(s, "REG", 1, 2);
      markRevealed(s, gmA, "REG", 1);
      week1Game = s.games.find((g) => g.phase === "REG" && g.week === 1)!.id;
    });

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    for (const u of Object.values(users)) {
      await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    }
    leagueId = (await createOnlineLeague(users.comm, { name: "Hidden Info Regression", humanSlots: 3 })).leagueId;
    gmA = (await claimTeam(leagueId, users.a, "KC")).gmId;
    gmB = (await claimTeam(leagueId, users.b, "BUF")).gmId;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 180_000);

  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
      for (const u of Object.values(users)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 240_000);
  const headers = (u: string) => ({ cookie: `sid=${signSession(u)}`, "content-type": "application/json" });
  const get = (u: string, path: string) => fetch(`${baseUrl}/leagues/${leagueId}${path}`, { headers: headers(u) });
  const pull = async (u: string) => ((await (await get(u, "")).json()) as { state: LeagueState }).state;
  const post = (u: string, path: string, body: unknown = {}) =>
    fetch(`${baseUrl}/leagues/${leagueId}${path}`, { method: "POST", headers: headers(u), body: JSON.stringify(body) });
  const strategyOf = (s: LeagueState, gm: string) => s.gms.find((g) => g.id === gm)?.strategy;

  maybe("a GM's strategy goes to nobody else, and the stored strategy is untouched by the pulls", async () => {
    expect((await post(users.a, "/actions/strategy", { strategy: "run_heavy" })).status).toBe(200);
    const before = await rawText();
    expect(strategyOf(await rawState(), gmA)).toBe("run_heavy");
    expect(strategyOf(await pull(users.a), gmA)).toBe("run_heavy"); // their own, to them
    for (const u of [users.b, users.comm]) expect(strategyOf(await pull(u), gmA)).toBeUndefined();
    expect(await rawText()).toBe(before); // (iii) redaction is per-request, never saved
  });

  maybe("a vacated seat's strategy is not inherited, or readable, by whoever takes the seat next", async () => {
    expect((await post(users.b, "/actions/strategy", { strategy: "pass_heavy" })).status).toBe(200);
    expect(strategyOf(await rawState(), gmB)).toBe("pass_heavy");
    expect((await post(users.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect(strategyOf(await rawState(), gmB)).toBeUndefined(); // cleared at the source...
    for (const u of [users.a, users.comm]) expect(strategyOf(await pull(u), gmB)).toBeUndefined();
    // ...so a different person who takes the seat starts clean
    const inviteCode = (await pool.query<{ invite_code: string }>(`SELECT invite_code FROM leagues WHERE id = $1`, [leagueId])).rows[0]!.invite_code;
    const claim = await post(users.c, "/claim", { teamCode: "BUF", inviteCode });
    expect(claim.status).toBe(200);
    const seenByC = await pull(users.c);
    expect(strategyOf(seenByC, gmB)).toBeUndefined();
    // and an older save, from before the source was cleared, still does not send it
    await mutate((s) => {
      s.gms.find((g) => g.id === gmB)!.strategy = "pass_heavy";
    });
    const before = await rawText();
    for (const u of [users.a, users.comm]) expect(strategyOf(await pull(u), gmB)).toBeUndefined();
    expect(strategyOf(await pull(users.c), gmB), "the seat's holder is not shown it either: it was never theirs").toBe("pass_heavy");
    expect(await rawText()).toBe(before);
    await mutate((s) => {
      delete s.gms.find((g) => g.id === gmB)!.strategy;
    });
  });

  maybe("game plans stay out of live and archived games, and the archive is still the stored one", async () => {
    await enterSeason();
    // the fixture really holds what is hidden below: results, and the plans each was played with
    expect((await rawState()).games.filter((g) => g.played).length).toBeGreaterThan(20);
    expect((await rawState()).games.some((g) => g.plans != null)).toBe(true);
    await mutate((s) => {
      // the archive as a finished season leaves it: copies of results, plans included, with who had revealed each
      s.gameArchive = s.games
        .filter((g) => g.played)
        .map((g) => ({ ...g, season: s.season, seenBy: [gmA], plans: g.plans ?? { home: {} as never, away: {} as never } }));
    });
    const before = await rawText();
    expect((await rawState()).gameArchive!.length).toBeGreaterThan(0);
    for (const u of [users.a, users.c, users.comm]) {
      const seen = await pull(u);
      for (const g of [...seen.games, ...(seen.gameArchive ?? [])]) expect(g.plans, `plans reached ${u}`).toBeUndefined();
    }
    expect(await rawText()).toBe(before);
  });

  maybe("a commissioner with no team gets no draft stars from the pull, the poll, the feed, the stream or a preview", async () => {
    await mutate((s) => {
      s.stage = "offseasonDraft";
      beginDraft(s, "rookie");
      starA = s.draftClass[0]!.id;
      starB = s.draftClass[1]!.id;
      s.draft!.targetsByGm = { [gmA]: [starA], [gmB]: [starB] };
      s.draftTargets = { [gmA]: [starA], [gmB]: [starB] } as never;
    });
    const before = await rawText();
    // pull: every GM sees only their own, the commissioner none, in both places the stars live
    const comm = await pull(users.comm);
    expect(comm.draft!.targetsByGm).toEqual({});
    expect(comm.draftTargets ?? {}).toEqual({});
    const a = await pull(users.a);
    expect(Object.keys(a.draft!.targetsByGm)).toEqual([gmA]);
    expect(Object.keys(a.draftTargets ?? {})).toEqual([gmA]);

    // the `?have=` poll: current version is "unchanged" and carries nothing; a stale one gets the redacted league
    const version = ((await (await get(users.comm, "")).json()) as { version: string }).version;
    const same = await (await get(users.comm, `?have=${version}`)).json();
    expect(same).toMatchObject({ unchanged: true });
    expect(JSON.stringify(same)).not.toMatch(/targetsByGm|draftTargets/);
    const stale = (await (await get(users.comm, "?have=0")).json()) as { state: LeagueState };
    expect(stale.state.draft!.targetsByGm).toEqual({});

    // the feed
    const feed = await (await get(users.comm, "/feed")).text();
    expect(feed).not.toMatch(new RegExp(`${starA}|${starB}|targetsByGm|draftTargets`));

    // the stream: open it as the commissioner's seat-less member, then cause a commit (a GM changes their strategy)
    // and read the frames that arrive
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/leagues/${leagueId}/stream`, { headers: headers(users.a), signal: ac.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const seen: string[] = [];
    const pump = (async () => {
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          seen.push(dec.decode(value));
        }
      } catch {
        // aborted
      }
    })();
    await post(users.a, "/actions/strategy", { strategy: "balanced" });
    await post(users.a, "/actions/draft-target", { prospectId: starA });
    await new Promise((r) => setTimeout(r, 600));
    ac.abort();
    await pump;
    const frames = seen.join("");
    expect(frames).toContain("event: hello");
    expect(frames).not.toMatch(new RegExp(`${starB}|targetsByGm|draftTargets|"strategy"`));

    // preview and broadcast: a commissioner with no team is refused, and the refusal says nothing about anyone's stars
    for (const [method, path] of [["POST", "/plan-preview"], ["GET", `/games/${week1Game}/broadcast`]] as const) {
      const r = await fetch(`${baseUrl}/leagues/${leagueId}${path}`, { method, headers: headers(users.comm), ...(method === "POST" ? { body: JSON.stringify({ plan: {} }) } : {}) });
      expect(r.status, path).toBeGreaterThanOrEqual(400);
      expect(await r.text()).not.toMatch(new RegExp(`${starA}|${starB}|targetsByGm`));
    }
    // and a GM who has not watched the game is refused its broadcast too
    expect((await get(users.c, `/games/${week1Game}/broadcast`)).status).toBe(403);
    expect(Object.keys((await rawState()).draft!.targetsByGm).sort()).toEqual([gmA, gmB].sort());
    // the stored league changed only by what the GM's own two actions did
    const after = await rawState();
    expect(after.draftTargets).toBeDefined();
    expect(JSON.stringify(after)).not.toBe(before); // (a's actions committed)
    expect(after.draft!.targetsByGm[gmB]).toEqual([starB]); // nothing was taken from B by anyone's pull
  });

  maybe("an archived league still strips what is private, and its stored copy is untouched", async () => {
    await mutate((s) => {
      s.gms.find((g) => g.id === gmA)!.strategy = "run_heavy";
    });
    expect((await post(users.comm, "/admin/archive")).status).toBe(200);
    const before = await rawText();
    const seen = await get(users.a, "");
    expect(seen.status, "an archived league is still readable by its members").toBe(200);
    {
      const s = ((await seen.json()) as { state: LeagueState }).state;
      expect(strategyOf(s, gmA)).toBe("run_heavy"); // their own
      for (const g of [...s.games, ...(s.gameArchive ?? [])]) expect(g.plans).toBeUndefined();
    }
    const other = await get(users.c, "");
    expect(other.status).toBe(200);
    {
      const s = ((await other.json()) as { state: LeagueState }).state;
      expect(strategyOf(s, gmA)).toBeUndefined();
      expect(s.draft?.targetsByGm ?? {}).not.toHaveProperty(gmA);
    }
    expect(await rawText()).toBe(before);
  });
});
