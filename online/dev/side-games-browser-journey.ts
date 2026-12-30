/**
 * A real-server, real-browser journey for the two side games a NEW league has on by default: three disposable accounts in three
 * browser contexts, one NFL-format league made through the create form. Nothing is mocked. Refuses anything but loopback.
 *
 *   cd ui-source && VITE_LEAGUE_API="" npx vite build --configLoader runner --outDir /tmp/ui-dist --emptyOutDir && cd ..
 *   createdb side_journey     # an EMPTY, disposable native PostgreSQL database
 *   DATABASE_URL=postgres://…/side_journey SERVE_UI=/tmp/ui-dist/index.html OUT=/tmp/shots \
 *     npx tsx --tsconfig online/tsconfig.json online/dev/side-games-browser-journey.ts
 *
 * It starts the production server entry point itself, three times: with betting off (what a server is like until an operator opens
 * it), with every market open, and off again (the kill switch, with accepted bets and a drafted fantasy season in flight).
 *
 * WHAT IS A FIXTURE: the league is moved from setup to training camp, and from there to the preseason, directly in the database,
 * because the NFL player draft and the offseason have nothing to do with either side game. Everything after that is a press, over HTTP
 * or through the screen. It proves the FLOW; it says nothing about whether the odds are right.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { chromium, type Page } from "playwright";

import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";
import type { LeagueState } from "@/domain";

import { countsOf, pickIsLegal } from "../src/fantasy/rules.js";
import { pool, withLeague } from "../src/db.js";
import "../src/phases.js";
import "../src/fantasy/store.js"; // the league-transaction hooks the server registers, so a fixture move here behaves like one there

const PORT = Number(process.env.PORT ?? 8796);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.env.OUT ?? "./journey-out";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? "") || !process.env.SERVE_UI) {
  console.error("refused: DATABASE_URL must be loopback, and SERVE_UI must name a built index.html");
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
const stamp = Date.now() % 1_000_000;
let failures = 0;
const check = (ok: boolean, what: string, detail?: () => unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) { failures++; if (detail) console.log(`      saw: ${JSON.stringify(detail())?.slice(0, 700)}`); }
};
const step = (s: string) => console.log(`\n== ${s}`);

let server: ChildProcess | null = null;
async function serve(env: Record<string, string>): Promise<void> {
  if (server) { const done = new Promise((r) => server!.once("exit", r)); server.kill("SIGTERM"); await done; }
  server = spawn(process.execPath, ["--import", "tsx", "online/src/index.ts"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TSX_TSCONFIG_PATH: "online/tsconfig.json", DATABASE_URL: process.env.DATABASE_URL, PORT: String(PORT), SERVE_UI: process.env.SERVE_UI, CLIENT_ORIGIN: BASE, SESSION_SECRET: "journey-only", BETTING_QUOTE_SECRET: "journey-only", ...(process.env.NFL_POOL_PATH ? { NFL_POOL_PATH: process.env.NFL_POOL_PATH } : {}), ...env } as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout!.on("data", (d) => (log += d));
  server.stderr!.on("data", (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    if (await fetch(`${BASE}/version`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the server did not start: ${log.slice(-1500)}`);
}

const BETTING_ON = { BETTING_ENABLED: "1", BETTING_MARKETS: "all" };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? undefined });
interface Gm { name: string; id: string; page: Page; team: string; errors: string[] }

try {
  // =============================================================================================================================
  step("a server with betting off: the default is offered, and says it is not open yet");
  await serve({});
  const gm = async (label: string, team: string): Promise<Gm> => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 })).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("dialog", (d) => void d.accept());
    const name = `${label}${stamp}`;
    await page.goto(`${BASE}/#/online`);
    await page.getByRole("button", { name: "Create an account" }).click();
    await page.getByLabel("Name").fill(name);
    await page.getByLabel("Password").fill("password123");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByText(`Signed in as ${name}`).waitFor();
    const id = (await pool.query<{ id: string }>(`SELECT id FROM users WHERE name_folded = $1`, [name.toLowerCase()])).rows[0]!.id;
    return { name, id, page, team, errors };
  };
  const alice = await gm("alice", "GB");
  const bob = await gm("bob", "KC");
  const carol = await gm("carol", "PIT");
  const all = [alice, bob, carol];
  let leagueId = "";
  const get = async (g: Gm, path: string): Promise<any> => (await g.page.request.get(`${BASE}/leagues/${leagueId}${path}`)).json();
  const post = async (g: Gm, path: string, data: unknown = {}) => {
    const r = await g.page.request.post(`${BASE}/leagues/${leagueId}${path}`, { data });
    return { status: r.status(), body: (await r.json().catch(() => null)) as any };
  };
  const shot = (g: Gm, name: string) => g.page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
  const go = async (g: Gm, route: string, heading: RegExp) => {
    await g.page.goto(`${BASE}/#${route}`);
    await g.page.reload();
    await g.page.getByRole("heading", { name: heading }).first().waitFor({ timeout: 60_000 });
  };

  const form = alice.page.locator("form.lobby-form").filter({ hasText: "League name" });
  await alice.page.getByRole("tab", { name: "Start a League" }).click();
  await form.getByLabel("League name").fill(`Side games ${stamp}`);
  await form.getByLabel(/^Human GMs/).selectOption("3");
  const fantasySel = form.getByRole("group", { name: "Fantasy football" }).locator("select");
  const bettingGroup = form.getByRole("group", { name: "Points betting" });
  check((await fantasySel.inputValue()) === "on" && (await bettingGroup.locator("select").inputValue()) === "on", "the create form has fantasy football and points betting ON");
  await form.getByText(/isn't open on this server yet/).waitFor({ timeout: 10_000 }).catch(() => undefined);
  check(/isn't open on this server yet/.test(await bettingGroup.innerText()), "and says betting isn't open on this server yet");
  await shot(alice, "1-create-form");
  await form.getByRole("button", { name: "Create league" }).click();
  await alice.page.getByText(/Invite code|invite/i).first().waitFor();
  const lg = (await pool.query<{ id: string; invite_code: string }>(`SELECT id, invite_code FROM leagues WHERE commissioner = $1`, [alice.id])).rows[0]!;
  leagueId = lg.id;
  for (const g of all) check((await post(g, "/claim", { teamCode: g.team, inviteCode: lg.invite_code })).status === 200, `${g.name} holds ${g.team}`);
  for (const g of all) await g.page.evaluate((id) => window.localStorage.setItem("fs.online.leagueId", id), leagueId);

  await go(alice, "/setup", /League Setup|.+/);
  await alice.page.getByTestId("side-game-betting").waitFor({ timeout: 60_000 });
  const setupText = await alice.page.getByTestId("side-games").innerText();
  check(/Enrollment opens once the league has started/.test(setupText) && /On for this league, but not open yet/.test(setupText), "League Setup says where each stands", () => setupText);
  await alice.page.getByRole("button", { name: "Switch points betting off" }).click();
  await alice.page.getByRole("button", { name: "Switch points betting on" }).waitFor();
  check((await get(bob, "/side-games")).betting.on === false, "the commissioner's opt-out is saved for the league");
  await alice.page.getByRole("button", { name: "Switch points betting on" }).click();
  await alice.page.getByRole("button", { name: "Switch points betting off" }).waitFor();
  await shot(alice, "2-setup-commissioner");
  await go(bob, "/setup", /League Setup|.+/);
  await bob.page.getByTestId("side-game-betting").waitFor({ timeout: 60_000 });
  check((await bob.page.getByTestId("side-games").getByRole("button").count()) === 0, "another GM sees the same facts and no switches");
  check((await post(bob, "/side-games", { betting: false })).status === 403, "and the server refuses them");

  const move = (fn: (s: LeagueState) => void) => withLeague(leagueId, async ({ state }) => { fn(state); return { result: null, state, events: [] }; });
  const doc = async () => (await pool.query<{ state: LeagueState; version: string }>(`SELECT state, version::text FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!;
  await move((s) => { fillRosterGaps(s); s.stage = "trainingCamp"; });
  check((await get(bob, "/fantasy")).status === "enrollment", "fantasy enrollment opened by itself once setup was over");
  check(Number((await pool.query(`SELECT count(*) AS n FROM fantasy_teams WHERE league_id = $1`, [leagueId])).rows[0].n) === 0, "with nobody enrolled");
  await move((s) => {
    s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
    s.stage = "preseason"; s.reveal = emptyReveal(); s.games = [];
  });
  await go(bob, "/fantasy", /Fantasy Football/i);
  check((await bob.page.getByRole("link", { name: "Betting" }).count()) === 0, "no Betting page in the menu while this server can't run it");

  // =============================================================================================================================
  step("fantasy: three people join on the screen, and draft turn by turn");
  for (const g of all) {
    await go(g, "/fantasy", /Fantasy Football/i);
    await g.page.getByRole("button", { name: "Enroll my account" }).click();
    await g.page.getByText("You are enrolled.").waitFor();
  }
  await shot(alice, "3-fantasy-enrollment");
  await go(alice, "/fantasy", /Fantasy Football/i);
  await alice.page.getByRole("button", { name: /Start the draft/ }).click();
  await alice.page.getByText(/Participation is now frozen/).waitFor();
  check((await post(alice, "/side-games", { fantasy: false })).status === 409, "once the fantasy draft has started it can't be switched off");
  let screenPick = false;
  for (let i = 0; i < 60; i++) {
    const v = await get(alice, "/fantasy");
    if (v.status !== "drafting") break;
    const g = all.find((x) => `u-${x.id}` === v.draft.onClock?.teamId)!;
    const mine = await get(g, "/fantasy");
    const picks = mine.draft.picks.filter((p: any) => p.teamId === `u-${g.id}`);
    if (!screenPick) {
      screenPick = true;
      const other = all.find((x) => x !== g)!;
      check((await post(other, "/fantasy/draft/pick", { playerId: mine.draft.available[0].id, pickNo: v.draft.pickNo })).status === 409, "a pick out of turn is refused");
      await go(g, "/fantasy", /Fantasy Football/i);
      await g.page.getByRole("tab", { name: "Draft" }).click();
      await shot(g, "4-fantasy-draft");
      await g.page.getByRole("tabpanel").getByRole("button", { name: /^Draft/ }).first().click();
      for (let k = 0; k < 40 && (await get(g, "/fantasy")).draft?.pickNo === v.draft.pickNo; k++) await g.page.waitForTimeout(250);
      check((await get(g, "/fantasy")).draft.pickNo > v.draft.pickNo, `${g.name} drafted a player through the screen, and the AI managers behind them picked`);
      continue;
    }
    const counts = countsOf(picks.map((p: any) => p.position));
    const choice = [...mine.draft.available].sort((a: any, b: any) => b.projection - a.projection).find((p: any) => pickIsLegal(counts, picks.length, p.position).ok);
    const r = await post(g, "/fantasy/draft/pick", { playerId: choice.id, pickNo: v.draft.pickNo });
    if (r.status !== 200) { check(false, "a legal pick was taken", () => r); break; }
  }
  const src = Object.fromEntries((await pool.query(`SELECT source, count(*)::int AS n FROM fantasy_picks WHERE league_id = $1 GROUP BY source`, [leagueId])).rows.map((r: any) => [r.source, r.n]));
  check(src.human === 36 && src.ai === 84, "120 picks: 12 by each person, 84 by the seven AI managers", () => src);
  const f0 = await get(bob, "/fantasy");
  check(f0.status === "active" && f0.capacity.humans === 3 && f0.capacity.total === 10, "the ten-team competition is set: three people, seven AI managers");

  // =============================================================================================================================
  step("the server opens betting: the draft that is due holds the league, whether or not anyone has looked");
  await serve(BETTING_ON);
  const press = async (g: Gm, extra: Record<string, unknown> = {}) => {
    const d = await doc();
    return post(g, "/actions/ready", { ready: true, stage: d.state.stage, checkpoint: checkpointToken(d.state) ?? undefined, ...extra });
  };
  const held = await press(alice);
  check(held.status === 409 && /betting draft/.test(held.body.error), "the commissioner's advance is refused and names who is on the clock", () => held);
  const boards = await Promise.all(all.map((g) => get(g, "/betting")));
  check(boards.every((b) => b.offerings.length === 9), "nine offerings for three GMs, the same nine for each", () => boards.map((b) => b.offerings.length));
  check(new Set(boards.map((b) => JSON.stringify(b.offerings.map((o: any) => o.id)))).size === 1, "in the same order");
  // at most one parlay a tier; the 3-in-4 one needs two likely legs, which closely matched rosters may not offer
  for (const t of [75, 50, 25]) {
    const of = boards[0].offerings.filter((o: any) => o.tier === t);
    const parlays = of.filter((o: any) => o.type === "parlay").length;
    check(of.length === 3 && (t === 75 ? parlays <= 1 : parlays === 1), `${t}% group: three offerings, ${parlays} predetermined parlay`);
  }
  console.log("      board: " + boards[0].offerings.map((o: any) => `${o.tier}:${o.type}:${o.chance}%`).join(" "));
  const start = boards[0].balance.available;
  check(boards.every((b) => b.balance.available === start && b.funds.allowance.installment === 60), `equal starting points (${start}), this window's allowance 60 of 240`);

  step("three selections each, through the screen");
  const turnOf = async () => (await get(alice, "/betting")).draft;
  let selections = 0;
  let extras = false;
  for (let n = 0; n < 12; n++) {
    const d = await turnOf();
    if (d.status !== "open") break;
    const g = all.find((x) => x.id === d.onTheClock.user)!;
    const b = await get(g, "/betting");
    const open = b.offerings.filter((o: any) => !o.blocked);
    await go(g, "/betting", /Betting/);
    await g.page.getByTestId("bet-turn").waitFor();
    if (n === 0) await shot(g, "5-betting-board");
    if (open.length === 0) { await g.page.getByRole("button", { name: /Pass/ }).click(); await g.page.getByText(/You passed/).waitFor(); continue; }
    if (!extras) {
      extras = true;
      const other = all.find((x) => x !== g)!;
      const q = await post(g, "/betting/quote", { offering: open[0].id, stake: 10 });
      check((await post(other, "/betting/place", { token: q.body.token, key: `steal-${stamp}-1`, turn: d.turn })).status >= 400, "another GM can't use this GM's quote or turn");
      check((await post(g, "/betting/place", { token: q.body.token, key: `stale-${stamp}-1`, turn: d.turn + 1 })).status === 409, "a stale or guessed turn is refused");
      // a double submit of ONE bet: two requests at once with the same key
      const both = await Promise.all([1, 2].map(() => post(g, "/betting/place", { token: q.body.token, key: `twice-${stamp}`, turn: d.turn })));
      const after = await get(g, "/betting");
      check(both.some((r) => r.status === 200) && after.balance.reserved === 10 && after.bets.length === 1, "the same bet sent twice at once is one bet, debited once", () => [both.map((r) => r.status), after.balance]);
      const gone = await get(other, "/betting");
      check(gone.offerings.length === 8 && !gone.offerings.some((o: any) => o.id === open[0].id), "it left every GM's board");
      check(!JSON.stringify(gone).includes(`"stake":10`) && gone.balance.reserved === 0, "and nobody else is told who took it for how much");
      selections++;
      continue;
    }
    await g.page.locator('[data-testid="bet-offering"] button:not([disabled])').first().click();
    await g.page.getByLabel("Stake (points)").fill("10");
    await g.page.getByRole("button", { name: "Get quote" }).click();
    await g.page.getByText("Total return if it wins").waitFor();
    if (n === 1) await g.page.reload().then(async () => { // a reload mid-turn loses nothing but the unsent slip
      await g.page.getByTestId("bet-turn").waitFor();
      check((await turnOf()).onTheClock.user === g.id, "a reload in the middle of a turn keeps the turn");
      await g.page.locator('[data-testid="bet-offering"] button:not([disabled])').first().click();
      await g.page.getByLabel("Stake (points)").fill("10");
      await g.page.getByRole("button", { name: "Get quote" }).click();
      await g.page.getByText("Total return if it wins").waitFor();
    });
    await g.page.getByRole("button", { name: "Take this selection" }).click();
    await g.page.getByText("Bet accepted. Its odds are fixed.").waitFor();
    selections++;
  }
  const done = await turnOf();
  check(done.status === "complete", `the draft finished: ${selections} selections, ${done.order.map((o: any) => `${o.name.replace(/\d+$/, "")} ${o.picks}`).join(", ")}`);
  check(selections >= 7, "at least seven of the nine offerings were taken (the own-team rule can leave a GM nothing to take)");
  const bets = (await pool.query<{ user_id: string; bettor_team: string; legs: any[] }>(`SELECT user_id, bettor_team, legs FROM bets WHERE league_id = $1`, [leagueId])).rows;
  check(bets.every((b) => b.legs.every((l) => !l.affects.includes(b.bettor_team) || ((l.kind === "moneyline" && (l.side === "home" ? l.game.home : l.game.away) === b.bettor_team) || l.team === b.bettor_team))), "nobody bet on a game of their own team except on it to win");
  check((await post(alice, "/side-games", { betting: false })).status === 409, "betting can't be switched off now its draft has begun");

  // =============================================================================================================================
  step("the lineup, the lock, and preparation");
  const beforeEdit = (await doc()).version;
  const lv = await get(bob, "/fantasy");
  const l1 = await post(bob, "/fantasy/lineup", { blockFirst: 1, rev: lv.lineup.rev, starters: lv.lineup.starters, bench: lv.lineup.bench });
  const l2 = await post(bob, "/fantasy/lineup", { blockFirst: 1, rev: l1.body.rev, starters: lv.lineup.starters, bench: [...lv.lineup.bench].reverse() });
  check(l1.status === 200 && l2.status === 200, "a lineup can be saved and changed again before the lock", () => [l1, l2]);
  check((await post(bob, "/fantasy/lineup", { blockFirst: 1, rev: lv.lineup.rev, starters: lv.lineup.starters, bench: lv.lineup.bench })).status === 409, "a stale edit is refused");
  check((await doc()).version === beforeEdit, "no bet, turn or lineup moved the league document, so a prepared block stays prepared");
  const st = await doc();
  const token = checkpointToken(st.state)!;
  const twice = await Promise.all([1, 2].map(() => post(alice, "/actions/ready", { ready: true, stage: "preseason", checkpoint: token })));
  const s1 = (await doc()).state;
  check(twice.filter((r) => r.status === 200).length === 1 && s1.stage === "regularSeason" && s1.games.filter((g) => g.phase === "REG" && g.played).every((g) => g.week <= 4), "two advance presses at once play weeks 1-4 once", () => twice.map((r) => [r.status, r.body?.error]));
  check((await post(bob, "/fantasy/lineup", { blockFirst: 1, rev: l2.body.rev, starters: lv.lineup.starters, bench: lv.lineup.bench })).status === 409, "the lineup for weeks 1-4 is locked");

  step("nothing about weeks 1-4 leaks before their checkpoint");
  for (const g of all) {
    const b = await get(g, "/betting");
    const f = await get(g, "/fantasy");
    const pulled = await get(g, "");
    const rows = (pulled.state?.games ?? pulled.league?.state?.games ?? []) as any[];
    check(b.bets.every((x: any) => x.status === "open" && x.returned === null) && b.balance.settledNet === 0, `${g.name}: every bet still reads open`);
    check((f.weeks ?? []).length === 0 && (f.matchups ?? []).length === 0, `${g.name}: no fantasy score`, () => [f.weeks, f.revealedThrough]);
    check(rows.filter((x) => x.phase === "REG" && x.played && (x.homeScore || x.awayScore)).length === 0, `${g.name}: no NFL score in the league they are sent`);
  }

  // =============================================================================================================================
  step("window 2: a GM is away; the commissioner closes betting and advances, on the screen");
  const w2 = await get(alice, "/betting");
  check(w2.window.weeks.join("-") === "5-9" && w2.offerings.length === 9, "weeks 5-9 have their own nine", () => w2.window);
  check((await press(alice)).status === 409, "an ordinary advance waits for it");
  check((await post(bob, "/admin/advance", { stage: "regularSeason", checkpoint: checkpointToken(s1), closeBetting: true })).status === 403, "only the commissioner can close it");
  await go(alice, "/betting", /Betting/);
  await alice.page.getByTestId("bet-close").click();
  for (let k = 0; k < 120 && (await doc()).state.seasonSegments?.index !== 1; k++) await alice.page.waitForTimeout(500);
  check((await doc()).state.seasonSegments?.index === 1, "close-and-advance played weeks 5-9");
  const settled = await Promise.all(all.map((g) => get(g, "/betting")));
  const game1 = settled.flatMap((b) => b.bets).filter((x: any) => x.legs.every((l: any) => /week [1-4]\b/.test(l.text)));
  check(game1.length > 0 && game1.every((x: any) => x.status !== "open"), "every bet on weeks 1-4 is settled, with nobody having watched a game", () => game1.map((x: any) => x.status));
  check(settled[0].window.weeks.join("-") === "10-13", "the open window is weeks 10-13: proceeds of weeks 1-4 missed the one that closed at that press, and can be used now");
  const led = (await pool.query(`SELECT user_id, available, reserved FROM points_accounts WHERE league_id = $1`, [leagueId])).rows as any[];
  check(all.every((g, i) => Number(led.find((r) => r.user_id === g.id).available) === settled[i].balance.available), "each balance shown is the ledger's");
  const fb = await get(carol, "/fantasy");
  check(fb.revealedThrough >= 4 && (fb.weeks ?? []).length === 4, "weeks 1-4 fantasy scores are shown to everyone too", () => [fb.revealedThrough, fb.weeks]);
  await go(bob, "/betting", /Betting/);
  await bob.page.getByRole("tab", { name: /My bets/ }).click();
  await bob.page.locator(".bet-card").first().waitFor();
  await shot(bob, "6-bets-settled");
  await go(carol, "/fantasy", /Fantasy Football/i);
  await carol.page.getByRole("tab", { name: "Standings" }).click();
  await shot(carol, "7-fantasy-standings");

  // =============================================================================================================================
  step("the kill switch, mid-season");
  const openBefore = Number((await pool.query(`SELECT count(*) AS n FROM bets WHERE league_id = $1 AND status = 'open'`, [leagueId])).rows[0].n);
  await serve({ FANTASY_ENABLED: "0" });
  check((await (await alice.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).status()) === 404, "betting is closed to everyone");
  const pressed = await press(alice);
  check(pressed.status === 200 && (await doc()).state.stage === "tradeDeadline", "and the league goes on to the trade deadline without waiting for the open draft", () => pressed);
  check((await get(bob, "/fantasy")).status === "active", "the drafted fantasy season plays on");
  check(Number((await pool.query(`SELECT count(*) AS n FROM bets WHERE league_id = $1 AND status = 'open'`, [leagueId])).rows[0].n) <= openBefore, "no accepted bet was lost");
  await serve(BETTING_ON);
  const back = await get(bob, "/betting");
  check(back.draft?.status === "open" && back.window.weeks.join("-") === "10-13", "switched on again, the same draft is still there");

  const paid = (await pool.query(`SELECT count(*) AS n FROM points_ledger WHERE league_id = $1 AND ref_kind LIKE '%fantasy%'`, [leagueId])).rows[0].n;
  check(Number(paid) === 0, "fantasy football paid no points");
  for (const g of all) check(g.errors.length === 0, `${g.name}: no page errors`, () => g.errors);
} catch (e) {
  failures++;
  console.log(`FAIL  the journey stopped: ${e instanceof Error ? e.stack : String(e)}`);
  for (const [i, c] of browser.contexts().entries()) await c.pages()[0]?.screenshot({ path: `${OUT}/stopped-${i}.png`, fullPage: true }).catch(() => undefined);
} finally {
  await browser.close();
  server?.kill("SIGTERM");
  await pool.end();
}
console.log(failures ? `\n${failures} FAILED` : "\njourney passed");
process.exit(failures ? 1 : 0);
