/**
 * THE LOCAL THREE-ACCOUNT REHEARSAL: one whole NFL-format season, through the real HTTP routes, with the fantasy competition and the
 * exclusive betting draft, ending after the rollover. Built on e2e-http.ts (same circuit and online-only checks). It starts the
 * production server entry point itself, so it can stop, kill and restart it mid-draft and mid-block; every GM then signs in again.
 * Loopback only. Betting and its markets are switched on HERE, for this process only.
 *
 *   DATABASE_URL=postgres://…@127.0.0.1:…/an_empty_database npx tsx --tsconfig online/tsconfig.json online/dev/rehearsal.ts [--log server.log]
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";

import { harnessFetch, RedirectRefused } from "./harness-fetch.ts";
import type { LeagueState } from "@/domain";
import { bracketRounds } from "@/domain";
import { availableCoaches, coachingOnTheClock, vacantRoles } from "@/state/coachingDraft.ts";
import { extensionAsk } from "@/state/contracts.ts";
import { onTheClock as faOnTheClock } from "@/state/freeAgencyEvent.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { revealedRounds, revealedWeek, stepOf } from "@/state/reveal.ts";
import { currentBlock } from "@/state/revealBlocks.ts";
import { bestAvailable, standingAsk } from "@/state/rules.ts";
import { pendingFor } from "@/state/tradeDeadline.ts";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : fallback;
};
const DB = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) {
  console.error("refused: DATABASE_URL must name a loopback database");
  process.exit(2);
}
const PORT = Number(process.env.PORT ?? 8790);
const API = `http://127.0.0.1:${PORT}`;
const HUMANS = 3;
const FORMAT = "nfl";
const FANTASY = false; // the league-forming player draft is not used: real rosters
const BROWSER = false;
const POOL = resolve("ui-source/src/data/pool-2026.json");
const LOG = arg("log", "rehearsal-server.log");
// KILL_BLOCK=1: no background preparation, so a block press really computes; the server is then killed in the middle of it
const KILL_BLOCK = process.env.KILL_BLOCK === "1";
const SERVER_ENV = { BETTING_ENABLED: "1", BETTING_MARKETS: "all", NFL_POOL_PATH: POOL, ...(KILL_BLOCK ? { PREPARE_BLOCKS: "off" } : {}) };
let regularPresses = 0;
let heldChecked = false;

let server: ChildProcess | null = null;
async function serve(): Promise<void> {
  server = spawn(process.execPath, ["--import", "tsx", "online/src/index.ts"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TSX_TSCONFIG_PATH: "online/tsconfig.json", DATABASE_URL: DB, PORT: String(PORT), SESSION_SECRET: "rehearsal-only", ...SERVER_ENV },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = false; // /version answers before the schema is applied to a new database
  server.stdout!.on("data", (d) => { appendFileSync(LOG, d); ready ||= String(d).includes("schema ready"); });
  server.stderr!.on("data", (d) => appendFileSync(LOG, d));
  for (let i = 0; i < 240; i++) {
    if (ready && (await fetch(`${API}/version`).then((r) => r.ok, () => false))) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the server did not start; see ${LOG}`);
}
async function stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> {
  const s = server!;
  if (s.exitCode !== null || s.signalCode !== null) return;
  const done = new Promise((r) => s.once("exit", r));
  s.kill(signal);
  await done;
}
/** Stops the server, starts it again and signs every GM in afresh. */
async function restart(users: User[], signal: "SIGTERM" | "SIGKILL", why: string): Promise<void> {
  await stop(signal);
  await serve();
  for (const u of users) u.cookie = (await login(u.name)).cookie;
  restarts.push(`${signal} ${why}`);
}
const restarts: string[] = [];
const TEAMS = ["GB", "KC", "PIT", "SF", "BUF", "DAL"];

interface User {
  name: string;
  cookie: string;
  team: string;
  gmId: string;
}

const failures: string[] = [];
const slow: { ms: number; what: string }[] = [];
const checks: string[] = [];
const check = (ok: boolean, what: string) => {
  checks.push(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failures.push(`check failed: ${what}`);
};

async function call<T>(u: User | null, method: "GET" | "POST", path: string, body?: unknown): Promise<T | null> {
  const t0 = performance.now();
  const res = await harnessFetch(`${API}${path}`, {
    method,
    headers: { ...(u ? { cookie: u.cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const ms = performance.now() - t0;
  slow.push({ ms, what: `${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")}` });
  const text = await res.text();
  if (u && res.headers.get("set-cookie")) u.cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  if (!res.ok) {
    // a refusal the screens also get (e.g. "not your turn") is not a failure
    const msg = text.slice(0, 160);
    if (res.status >= 500) failures.push(`${res.status} ${method} ${path}: ${msg}`);
    return null;
  }
  return (text ? JSON.parse(text) : {}) as T;
}

async function register(name: string): Promise<User> {
  const u: User = { name, cookie: "", team: "", gmId: "" };
  const res = await harnessFetch(`${API}/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, password: PASSWORD }),
  });
  u.cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return u;
}

const stateOf = async (u: User, leagueId: string) =>
  (await call<{ state: LeagueState; you: { gmId: string } | null; checkpoint?: string | null }>(u, "GET", `/leagues/${leagueId}`))!;

/** What this GM does at this stage, through the API. Returns true if it acted. */
async function act(u: User, leagueId: string, s: LeagueState): Promise<void> {
  const a = (path: string, body: unknown) => call(u, "POST", `/leagues/${leagueId}/actions/${path}`, body);
  switch (s.stage) {
    case "fantasyDraft":
    case "offseasonDraft": {
      const d = s.draft;
      if (d && d.pickOrder[d.currentPickIndex] === u.team) {
        const pick = bestAvailable(s);
        if (pick) await a("draft/pick", { selectedId: pick });
      }
      return;
    }
    case "coachingDraft": {
      if (coachingOnTheClock(s) !== u.team) return;
      const open = vacantRoles(s, u.team);
      const c = availableCoaches(s).find((x) => open.includes(x.role));
      if (c) await a("coach-draft", { coachId: c.id });
      return;
    }
    case "freeAgency":
    case "midseasonFreeAgency":
      if (faOnTheClock(s) === u.team) await a("fa-turn", { pass: true });
      return;
    case "tradeDeadline": {
      const duty = pendingFor(s, u.team);
      if (duty) await a("deadline", { move: { kind: duty === "propose" ? "skip" : "deny" } });
      return;
    }
    case "trainingCamp":
      if (!s.trainingCamp?.plans[u.team]?.submitted) {
        await a("training-camp", { plan: { offensiveFocus: "QB", defensiveFocus: "DL", submitted: true } });
      }
      return;
    case "preseason":
    case "regularSeason": {
      const shape = seasonShape(s);
      const phase = s.stage === "preseason" ? "PRE" : "REG";
      // the block the client itself would show — the same question the hub asks
      const last = currentBlock(s)?.lastWeek ?? (s.stage === "preseason" ? shape.preseasonWeeks : shape.deadlineWeek);
      if (revealedWeek(s, u.gmId, phase) < last) await a("reveal", { through: last });
      return;
    }
    case "playoffs": {
      const rounds = s.bracket ? bracketRounds(s.bracket).length : 0;
      if (revealedRounds(s, u.gmId).length < rounds) await a("reveal-round", {});
      return;
    }
    case "offseasonDraftSummary":
      // once: re-sending it every poll bumped the league version constantly
      if (stepOf(s, u.gmId) !== "rookieSignings") await a("step", { step: "rookieSignings" });
      for (const r of s.draft?.results ?? []) {
        if (r.teamCode === u.team && r.selectedId && !s.rookieOutcomes[r.selectedId]) {
          await a("rookie", { prospectId: r.selectedId, released: false });
        }
      }
      return;
    default:
      return;
  }
}

// ---- the two side games --------------------------------------------------------------------------------------------
const tally = { picks: {} as Record<string, number>, bets: {} as Record<string, number>, passes: 0, windows: new Set<string>(), lineups: 0, closedByCommissioner: 0, heldPresses: 0 };
const count = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

async function raw(u: User, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await harnessFetch(`${API}${path}`, { method, headers: { cookie: u.cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  if (res.status >= 500) failures.push(`${res.status} ${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")}: ${text.slice(0, 160)}`);
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed };
}

async function fantasy(users: User[], leagueId: string): Promise<void> {
  const base = `/leagues/${leagueId}/fantasy`;
  const commissioner = users[0]!;
  let v = (await raw(commissioner, "GET", base)).body;
  if (!v) return;
  if (!v.enabled) { if (v.canEnable && !v.pending) await raw(commissioner, "POST", `${base}/enable`, { on: true }); return; }
  if (v.status === "enrollment") {
    for (const u of users) if ((await raw(u, "GET", base)).body?.canEnroll) await raw(u, "POST", `${base}/enroll`, {});
    v = (await raw(commissioner, "GET", base)).body;
    if (v.canStartDraft && v.capacity.humans === users.length) await raw(commissioner, "POST", `${base}/start-draft`, {});
    return;
  }
  if (v.status === "drafting") {
    for (let turns = 0; turns < 200; turns++) {
      let moved = false;
      for (const u of users) {
        const mine = (await raw(u, "GET", base)).body;
        if (mine?.status !== "drafting" || !mine.draft?.yourTurn) continue;
        const best = [...mine.draft.available].sort((x: any, y: any) => y.projection - x.projection);
        for (const p of best) {
          const r = await raw(u, "POST", `${base}/draft/pick`, { playerId: p.id, pickNo: mine.draft.pickNo });
          if (r.status === 200) { count(tally.picks, u.name); moved = true; break; }
        }
        const total = Object.values(tally.picks).reduce((n, x) => n + x, 0);
        if (moved && total === 5) await restart(users, "SIGTERM", "during the fantasy draft");
      }
      if (!moved) return;
    }
    return;
  }
  if (v.status === "active") {
    for (const u of users) {
      const mine = (await raw(u, "GET", base)).body;
      const l = mine?.lineup;
      if (l && l.rev === 0) {
        const r = await raw(u, "POST", `${base}/lineup`, { blockFirst: l.blockFirst, rev: 0, starters: l.starters, bench: l.bench });
        if (r.status === 200) tally.lineups++;
      }
    }
  }
}

/** Plays out the window's betting draft, if one is open: each GM takes an offering on their turn; one passes once. */
async function betting(users: User[], leagueId: string): Promise<void> {
  const base = `/leagues/${leagueId}/betting`;
  for (let turns = 0; turns < 40; turns++) {
    let moved = false;
    for (const u of users) {
      const b = (await raw(u, "GET", base)).body;
      if (b?.window && b.draft) tally.windows.add(`${b.draft.order.map((o: any) => o.name).join("/")}`);
      if (!b?.draft || b.draft.status !== "open" || !b.draft.yourTurn) continue;
      const turn = b.draft.turn;
      let took = false;
      if (!(u === users[2] && tally.passes === 0)) {
        for (const o of b.offerings.filter((x: any) => !x.blocked)) {
          const q = await raw(u, "POST", `${base}/quote`, { offering: o.id, stake: 10 });
          if (q.status !== 200) continue;
          const key = `reh-${Date.now()}-${turns}-${u.name}`;
          const placed = await raw(u, "POST", `${base}/place`, { token: q.body.token, key, turn });
          if (placed.status === 200) {
            count(tally.bets, u.name); took = true;
            // a lost reply, retried: the same key must not stake twice
            const again = await raw(u, "POST", `${base}/place`, { token: q.body.token, key, turn });
            check(again.status === 200, `a retried bet is answered, not refused (${again.status})`);
            break;
          }
        }
      }
      if (!took) {
        const r = await raw(u, "POST", `${base}/pass`, { turn });
        if (r.status === 200) { tally.passes++; took = true; }
      }
      moved ||= took;
      if (took && Object.values(tally.bets).reduce((n, x) => n + x, 0) === 4 && !restarts.some((r) => r.includes("betting"))) await restart(users, "SIGKILL", "during the betting draft");
    }
    if (!moved) return;
  }
}

async function untilPlayed(u: User, leagueId: string, users: User[]): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const p = (await raw(u, "GET", `/leagues/${leagueId}/playing`)).body;
    if (p && !p.playing) { if (p.failed) failures.push(`a press did not finish: ${p.failed}`); return; }
    if (p?.playing?.done >= 1 && !restarts.some((r) => r.includes("block"))) await restart(users, "SIGKILL", "while a block was being played");
    await new Promise((r) => setTimeout(r, 1000));
  }
  failures.push("a block never finished playing");
}

// --resume signs in to accounts made elsewhere (an older server, a browser)
const PASSWORD = process.env.E2E_PASSWORD ?? "password123";

async function login(name: string): Promise<User> {
  const res = await harnessFetch(`${API}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, password: PASSWORD }),
  });
  return { name, cookie: res.headers.get("set-cookie")!.split(";")[0]!, team: "", gmId: "" };
}

async function main() {
  const t0 = performance.now();
  writeFileSync(LOG, "");
  await serve();
  const users: User[] = [];
  let leagueId: string;
  let firstSeason = 0;
  {
    for (let i = 0; i < HUMANS; i++) users.push(await register(`qa_${Date.now() % 1e7}_${i}`));
    const created = await call<{ leagueId: string; inviteCode: string }>(users[0]!, "POST", "/leagues", {
      name: "QA league",
      humanSlots: HUMANS,
      config: { leagueFormat: FORMAT, fantasyDraft: FANTASY },
    });
    if (!created) throw new Error("could not create a league");
    leagueId = created.leagueId;
    if (BROWSER) console.log(`browser GM: sign in as ${users[0]!.name} (harness test password); league ${leagueId}`);
    const invite = await call<{ openTeams: string[] }>(users[1]!, "GET", `/invites/${created.inviteCode}`);
    check(!!invite && invite.openTeams.length > 0, "invite lookup lists open teams");
    for (let i = 0; i < HUMANS; i++) {
      const claim = await call<{ teamCode: string; gmId: string }>(users[i]!, "POST", `/leagues/${leagueId}/claim`, {
        teamCode: TEAMS[i],
        inviteCode: created.inviteCode, // a seat takes the code, not just the league's id
      });
      if (!claim) throw new Error(`claim failed for ${TEAMS[i]}`);
      users[i]!.team = claim.teamCode;
      users[i]!.gmId = claim.gmId;
    }
  }

  let seasonsDone = 0;
  let lastStage = "";
  let sameStage = 0;
  let extended = false;
  let yearOneFaChecked = false;
  const preseasonChecked = new Set<number>();
  let signedInSeason = false;
  let rewindChecked = false;
  const path: string[] = [];

  for (let step = 0; step < 4000; step++) {
    const views = await Promise.all(users.map((u) => stateOf(u, leagueId)));
    const s = views[0]!.state;
    // a new league rolls its season number over BEFORE its first games, so the year alone says nothing: stop once the season
    // whose playoffs were played has rolled over
    if (s.stage === "playoffs") firstSeason = s.season;
    if (firstSeason && s.season > firstSeason) { seasonsDone = 1; break; }
    if (s.stage !== lastStage) {
      path.push(`${s.season}:${s.stage}`);
      if (lastStage === "playoffs") seasonsDone++;
      lastStage = s.stage;
      sameStage = 0;
    } else if (++sameStage > 60) {
      failures.push(`stuck at ${s.stage} (season ${s.season})`);
      break;
    }

    // ---- online-only checks, taken where they mean something -------------
    check(views.every((v) => !("statLedger" in v.state)), "server-only statLedger never reaches a client");
    // the draft's one secret: a prospect's true rating, until his pick resolves
    check(
      views.every((v) =>
        (v.state.draftClass ?? []).every((pr) => v.state.rookieOutcomes?.[pr.id] || pr.trueOverall === 0),
      ),
      "no unresolved prospect's true rating reaches a client",
    );
    if (s.stage === "regularSeason" && !rewindChecked) {
      // one GM watches ahead, the other doesn't: the laggard must not see the
      // leader's weeks in the stats
      // in --browser mode the first GM is a person: act only as the bots
      const ahead = BROWSER ? users[1]! : users[0]!;
      const behind = BROWSER ? users[0]! : users[1]!;
      await call(ahead, "POST", `/leagues/${leagueId}/actions/reveal`, { through: 3 });
      const va = (await stateOf(ahead, leagueId)).state;
      const vb = (await stateOf(behind, leagueId)).state;
      const yds = (v: LeagueState) => Object.values(v.players).reduce((n, p) => n + (p.season_stats?.passYds ?? 0), 0);
      const wins = (v: LeagueState) => Object.values(v.teams).reduce((n, t) => n + t.wins, 0);
      if (revealedWeek(vb, behind.gmId, "REG") < 3) {
        check(yds(va) > yds(vb), `a GM behind on reveals sees fewer stats (${yds(va)} vs ${yds(vb)} pass yds)`);
        check(wins(va) > wins(vb), `a GM behind on reveals sees fewer results (${wins(va)} vs ${wins(vb)} wins)`);
        rewindChecked = true;
      }
    }
    if (process.env.E2E_DEBUG && (s.stage === "fantasyDraft" || s.stage === "fantasyDraftSummary" || s.stage === "coachingDraft")) {
      const signedNow = Object.values(s.players).filter((p) => !p.free_agent && !p.retired).length;
      console.log(`[debug] ${s.stage} pick ${s.draft?.currentPickIndex}/${s.draft?.pickOrder.length} results ${s.draft?.results.length} signed ${signedNow} players ${Object.keys(s.players).length}`);
    }
    if (FANTASY && s.stage === "trainingCamp" && !yearOneFaChecked) {
      // a fantasy draft fills every roster, so year one has no market: the
      // coaching summary goes straight to camp, with 53 on every team and the
      // undrafted left free for the season
      const free = Object.values(s.players).filter((p) => p.free_agent && !p.retired);
      check(free.length > 0 && free.every((p) => !p.nfl_team || p.nfl_team === "FA"), `the undrafted stay free agents through year one (${free.length} players)`);
      const sizes = Object.keys(s.teams).map((c) => Object.values(s.players).filter((p) => p.nfl_team === c && !p.retired).length);
      const signed = Object.values(s.players).filter((p) => !p.free_agent && !p.retired).length;
      check(Math.max(...sizes) === 53 && Math.min(...sizes) === 53, `the draft filled every roster to 53 entering training camp (${Math.min(...sizes)}-${Math.max(...sizes)}, ${signed} signed, teams ${Object.keys(s.teams).slice(0, 3).join(",")})`);
      yearOneFaChecked = true;
    }
    if (s.stage === "regularSeason" && s.tradeDeadline) {
      // each GM's own copy (unwatched games redacted) must still know it is
      // in the second half — it once offered "Advance to Trade Deadline" again
      const shape = seasonShape(s);
      check(
        views.every((v) => (currentBlock(v.state)?.firstWeek ?? 0) > shape.deadlineWeek),
        `season ${s.season}: every GM's client knows the second half has begun`,
      );
    }
    if (s.stage === "preseason" && !preseasonChecked.has(s.season)) {
      // nobody has watched a preseason game yet, so nobody can have seen
      // anyone get hurt in one (the whole block is already simulated)
      const unwatched = views.filter((v) => revealedWeek(v.state, v.you?.gmId ?? "", "PRE") === 0);
      if (unwatched.length) {
        const hurt = Object.values(unwatched[0]!.state.players).filter((p) => p.injury_status).length;
        check(hurt === 0, `season ${s.season}: no injuries shown from unwatched preseason games (${hurt})`);
      }
      // whatever the offseason did, every team takes the field with a squad
      const sizes = Object.keys(s.teams).map((c) => Object.values(s.players).filter((p) => p.nfl_team === c && !p.retired && !p.free_agent).length);
      check(Math.min(...sizes) >= 45 && Math.max(...sizes) <= 53, `season ${s.season}: every roster legal at the preseason (${Math.min(...sizes)}-${Math.max(...sizes)})`);
      preseasonChecked.add(s.season);
    }
    if (s.stage === "regularSeason" && !signedInSeason) {
      // an in-season signing at the player's asking price, and a lowball refused
      const me = users[users.length - 1]!;
      const fa = Object.values(s.players)
        .filter((p) => p.free_agent && !p.retired && p.overall >= 60)
        .sort((x, y) => y.overall - x.overall)[0];
      if (fa) {
        const low = await call(me, "POST", `/leagues/${leagueId}/actions/sign`, {
          playerId: fa.id,
          offer: { teamCode: me.team, baseSalary: 1, signingBonus: 0, years: 1, guaranteed: 0 },
        });
        check(low === null, "a lowball in-season signing is refused online");
        signedInSeason = true;
      }
    }
    if (s.stage === "regularSeason" && !extended) {
      const me = users[1]!;
      const p = Object.values(s.players).find((x) => x.nfl_team === me.team && x.contract && x.contract.years_remaining <= 2 && x.overall >= 70);
      if (p) {
        const r = await call(me, "POST", `/leagues/${leagueId}/actions/contract`, {
          playerId: p.id,
          move: { kind: "extend", ...extensionAsk(p) },
        });
        checks.push(`${r ? "PASS" : "INFO"} extension at the player's ask (${p.name})`);
        extended = true;
      }
    }
    if (s.stage === "endOfSeasonAnnounce" || s.stage === "endOfSeasonConsolation") {
      const season = s.season;
      check((s.awards ?? []).some((x) => x.season === season && x.award === "MVP"), `season ${season}: awards written online`);
      check((s.champions ?? []).some((x) => x.season === season), `season ${season}: champion recorded online`);
      check((s.teamSeasons ?? []).some((x) => x.season === season), `season ${season}: team seasons recorded online`);
      const withStats = Object.values(s.players).filter((p) => (p.season_stats?.gamesPlayed ?? 0) > 0).length;
      // ~22 players a team get into a game; a humans-only league has few teams
      const teams = Object.keys(s.teams).length;
      check(withStats > teams * 15, `season ${season}: season stats online (${withStats} players, ${teams} teams)`);
      const reg = s.games.filter((g) => g.phase === "REG" && g.played);
      check(reg.length > 0 && reg.every((g) => !!g.totals), `season ${season}: every played game has a box score online`);
    }

    // ---- the side games, before anyone presses --------------------------
    await fantasy(users, leagueId);
    // the first regular-season press with the betting draft untouched: it must wait; the second is the commissioner's
    // close-and-advance, so that block's draft is left unplayed
    const inSeason = s.stage === "regularSeason";
    const press0 = async () => (await stateOf(users[0]!, leagueId)).checkpoint ?? undefined;
    if (inSeason && !heldChecked) {
      for (const u of users) await act(u, leagueId, views[users.indexOf(u)]!.state);
      const r = await raw(users[0]!, "POST", `/leagues/${leagueId}/actions/ready`, { ready: true, stage: s.stage, checkpoint: await press0() });
      check(r.status === 409 && /betting draft/.test(r.body?.error ?? ""), `an unfinished betting draft holds the commissioner's press (${r.status})`);
      heldChecked = true;
    }
    if (inSeason && regularPresses === 1 && !tally.closedByCommissioner) {
      for (const u of users) await act(u, leagueId, views[users.indexOf(u)]!.state);
      await raw(users[0]!, "GET", `/leagues/${leagueId}/betting`);
      const r = await raw(users[0]!, "POST", `/leagues/${leagueId}/admin/advance`, { stage: s.stage, checkpoint: await press0(), closeBetting: true });
      check(r.status === 200, `the commissioner closes betting and advances (${r.status} ${r.body?.error ?? ""})`);
      if (r.status === 200) tally.closedByCommissioner++;
      if (r.body?.playing) await untilPlayed(users[0]!, leagueId, users);
      continue;
    }
    await betting(users, leagueId);

    // ---- everyone takes their turn, then readies up ----------------------
    const bots = BROWSER ? users.slice(1) : users;
    for (const u of bots) await act(u, leagueId, views[users.indexOf(u)]!.state);
    const seen = await stateOf(users[0]!, leagueId);
    const after = seen.state;
    if (after.stage === s.stage) {
      // a summary only takes the check-in of a legal roster: let the staff
      // square it up first, as a GM presses the button to
      if (after.stage === "freeAgencySummary" || after.stage === "midseasonFreeAgencySummary") {
        for (const u of bots) await call(u, "POST", `/leagues/${leagueId}/actions/staff-fix`, {});
      }
      // a check-in names the stage and (in season) the checkpoint it saw, as the screens do; without them the server
      // refuses it as an out-of-date page. In season only the commissioner's press counts (403 for the others).
      const press = { ready: true, stage: after.stage, ...(seen.checkpoint ? { checkpoint: seen.checkpoint } : {}) };
      for (const u of bots) {
        const blockPress = u === users[0] && (after.stage === "preseason" || after.stage === "regularSeason");
        if (blockPress && after.stage === "regularSeason") regularPresses++;
        if (KILL_BLOCK && blockPress && !restarts.some((x) => x.includes("block"))) {
          // the reply is lost with the server; the press itself was recorded, and the next server must finish it
          const lost = raw(u, "POST", `/leagues/${leagueId}/actions/ready`, press).catch(() => null);
          await new Promise((r) => setTimeout(r, 2500));
          await restart(users, "SIGKILL", "while a block was being played");
          await lost;
          await untilPlayed(u, leagueId, users);
          check((await stateOf(u, leagueId)).checkpoint !== press.checkpoint, "a press cut off by a killed server is finished by the next one");
          break;
        }
        const r = await raw(u, "POST", `/leagues/${leagueId}/actions/ready`, press);
        if (r.status === 409 && /betting draft/.test(r.body?.error ?? "")) tally.heldPresses++;
        if (r.body?.playing) await untilPlayed(u, leagueId, users);
      }
    }
    if (BROWSER) await new Promise((r) => setTimeout(r, 1500));
  }

  // ---- what the season leaves behind ------------------------------------
  const db = new pg.Client({ connectionString: DB });
  await db.connect();
  const q = async (sql: string) => (await db.query(sql, [leagueId])).rows;
  const bets = await q(`SELECT status, count(*)::int AS n FROM bets WHERE league_id = $1 GROUP BY status`);
  const accounts = await q(`SELECT available::int, reserved::int, settled_net::int FROM points_accounts WHERE league_id = $1`);
  const fl = await q(`SELECT season, status, completed_at IS NOT NULL AS completed FROM fantasy_leagues WHERE league_id = $1`);
  const events = await q(`SELECT kind, count(*)::int AS n FROM fantasy_events WHERE league_id = $1 GROUP BY kind`);
  const claims = await q(`SELECT count(*)::int AS n, count(DISTINCT (window_key, offering_key))::int AS d FROM betting_claims WHERE league_id = $1`);
  const outsider = await register(`out_${Date.now() % 1e7}`);
  for (const path of ["fantasy", "betting", ""]) {
    const r = await raw(outsider, "GET", `/leagues/${leagueId}${path ? `/${path}` : ""}`);
    check(r.status === 403 || r.status === 404, `a non-member is refused /${path} (${r.status})`);
  }
  await db.end();
  await stop();
  check(seasonsDone === 1, "the season finished and rolled over");
  check(users.every((u) => (tally.picks[u.name] ?? 0) > 0), "every GM made their own fantasy picks");
  check(users.every((u) => (tally.bets[u.name] ?? 0) > 0), "every GM placed bets");
  check(tally.closedByCommissioner === 1, "close-and-advance was used once");
  if (KILL_BLOCK) check(restarts.some((x) => x.includes("block")), "a server was killed during a block");
  check(!!fl[0]?.completed, "the fantasy season completed");
  check(bets.length > 0 && bets.every((b: any) => b.status !== "open"), `no bet is left open (${JSON.stringify(bets)})`);
  check(accounts.length === HUMANS && accounts.every((a: any) => a.reserved === 0 && a.available >= 0), `no stake is left reserved (${JSON.stringify(accounts)})`);
  check(claims[0]!.n === claims[0]!.d, "no offering was taken twice");
  const head = createHash("sha256").update(readFileSync(POOL)).digest("hex");
  console.log(`settings: format ${FORMAT}, ${HUMANS} humans, ${JSON.stringify(SERVER_ENV)}, pool sha256 ${head}`);
  console.log(`side games: ${JSON.stringify({ ...tally, windows: tally.windows.size })}`);
  console.log(`fantasy: ${JSON.stringify(fl)} events ${JSON.stringify(events)}`);
  console.log(`restarts: ${restarts.join("; ") || "none"}`);

  slow.sort((x, y) => y.ms - x.ms);
  const minutes = ((performance.now() - t0) / 60000).toFixed(1);
  console.log(`\n=== rehearsal: ${HUMANS} humans, ${minutes} min ===`);
  console.log(`stages: ${path.length}; last: ${path.at(-1)}`);
  console.log(`path: ${path.join(" > ")}`);
  console.log(`slowest calls:\n${slow.slice(0, 8).map((x) => `  ${Math.round(x.ms)}ms ${x.what}`).join("\n")}`);
  const uniq = [...new Set(checks)];
  console.log(`checks:\n${uniq.map((c) => `  ${c}`).join("\n")}`);
  console.log(failures.length ? `FAILURES (${failures.length}):\n${[...new Set(failures)].map((f) => `  ${f}`).join("\n")}` : "no failures");
  process.exit(failures.length ? 1 : 0);
}

try {
  await main();
} catch (e) {
  await stop("SIGKILL").catch(() => undefined);
  if (e instanceof RedirectRefused) {
    // nothing was followed: no request went anywhere but the validated address
    console.error(`refusing to continue: ${e.message}. The league server answered with a redirect, and this harness never follows one.`);
    // not process.exit(): with a keep-alive connection still open it aborts the process on Windows (0xC0000409)
    process.exitCode = 2;
  } else {
    throw e;
  }
}
