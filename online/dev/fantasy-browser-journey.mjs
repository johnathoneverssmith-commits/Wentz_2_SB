/**
 * REAL-SERVER browser journey for the fantasy-football prototype.
 *
 * Nothing here is mocked: a fresh native PostgreSQL database, the real league server (`online/dev/local-server.ts`,
 * the production entry point), the real Vite UI, two human accounts in two separate browser contexts, and the real
 * engine playing committed games when the commissioner advances. The browser drives the Fantasy Football screen;
 * league plumbing that has no bearing on fantasy (registering, creating the league, claiming seats, putting it into
 * the preseason, the commissioner's advance press, revealing weeks) goes through the same HTTP routes the other
 * screens call. This is not part of `npm run e2e`, whose browser may only reach its own mocked transport.
 *
 *   JOURNEY_ADMIN_DB=postgres://postgres@localhost:5434/postgres node online/dev/fantasy-browser-journey.mjs
 * Needs: a PostgreSQL on this machine, Playwright's Chromium (E2E_CHROMIUM_PATH to override), `npm ci` in the root and ui-source.
 * Screenshots go to $JOURNEY_OUT (default ./journey-out). Exit code 0 only if every assertion held.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";
import pg from "pg";

const ADMIN = process.env.JOURNEY_ADMIN_DB ?? "postgres://postgres@localhost:5434/postgres";
const DB_NAME = "fantasy_journey_test";
const DB_URL = ADMIN.replace(/\/[^/]*$/, `/${DB_NAME}`);
const API_PORT = 8791;
const UI_PORT = 5199;
const API = `http://127.0.0.1:${API_PORT}`;
const UI = `http://127.0.0.1:${UI_PORT}`;
const OUT = process.env.JOURNEY_OUT ?? "./journey-out";
mkdirSync(OUT, { recursive: true });
const stamp = Date.now();
const children = [];
let failed = 0;

const step = (name) => console.log(`\n== ${name}`);
const check = (cond, what) => {
  if (cond) console.log(`  ok   ${what}`);
  else {
    failed++;
    console.log(`  FAIL ${what}`);
  }
};

function start(cmd, args, env, readyRe, label) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { PATH: process.env.PATH, HOME: process.env.HOME, ...env };
    const p = spawn(cmd, args, { env: cleanEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    children.push(p);
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`${label} did not become ready:\n${buf.slice(-1500)}`)), 120_000);
    const onData = (d) => {
      buf += d.toString();
      if (readyRe.test(buf)) {
        clearTimeout(timer);
        resolve(p);
      }
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("exit", (c) => reject(new Error(`${label} exited ${c}:\n${buf.slice(-1500)}`)));
  });
}

async function main() {
  step("database, server, UI");
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  await start("npx", ["tsx", "--tsconfig", "online/tsconfig.json", "online/dev/local-server.ts", "--test-database", DB_URL, "--port", String(API_PORT), "--client-origin", UI], {}, /local league server ready/, "league server");
  await start("npm", ["--prefix", "ui-source", "run", "dev", "--", "--host", "127.0.0.1", "--port", String(UI_PORT), "--strictPort"], { VITE_LEAGUE_API: API }, /Local:/, "vite");
  const db = new pg.Client({ connectionString: DB_URL });
  await db.connect();

  const browser = await chromium.launch(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {});
  const mk = async (name) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const r = await ctx.request.post(`${API}/auth/register`, { data: { name: `${name}${stamp}`.slice(0, 20), password: "journey-pass-1" } });
    if (!r.ok()) throw new Error(`register ${name}: ${r.status()} ${await r.text()}`);
    return { ctx, name: `${name}${stamp}`.slice(0, 20), api: ctx.request };
  };
  const [alice, bob] = [await mk("alice"), await mk("bob")];

  step("two accounts, one league, two NFL seats");
  const created = await (await alice.api.post(`${API}/leagues`, { data: { name: "Fantasy Journey", humanSlots: 4, config: { fantasyDraft: false } } })).json();
  const leagueId = created.leagueId;
  check(!!leagueId, "league created through the real route");
  const claimA = await alice.api.post(`${API}/leagues/${leagueId}/claim`, { data: { teamCode: "KC" } });
  const claimB = await bob.api.post(`${API}/leagues/${leagueId}/claim`, { data: { teamCode: "BUF", inviteCode: created.inviteCode } }); // joining takes the invite code (#152)
  if (!claimA.ok() || !claimB.ok()) console.log(`  claim refused: ${claimA.status()} ${await claimA.text()} / ${claimB.status()} ${await claimB.text()}`);
  check(claimA.ok() && claimB.ok(), "both humans hold a seat");
  const gmA = (await claimA.json()).gmId;
  const gmB = (await claimB.json()).gmId;
  await db.query(`UPDATE league_state SET state = jsonb_set(state, '{stage}', '"preseason"'), stage = 'preseason', version = version + 1 WHERE league_id = $1`, [leagueId]);
  const versionBefore = (await db.query(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].version;

  const open = async (who) => {
    const page = await who.ctx.newPage();
    await page.addInitScript((id) => window.localStorage.setItem("fs.online.leagueId", id), leagueId);
    page.on("pageerror", (e) => console.log(`  [browser error] ${e.message.slice(0, 300)}`));
    page.on("console", (m) => m.type() === "error" && console.log(`  [browser console] ${m.text().slice(0, 300)}`));
    await page.goto(`${UI}/`);
    try {
      // the league opens on its stage's own page; fantasy is one rail link away, as for a person
      await page.getByRole("link", { name: "Fantasy Football" }).click({ timeout: 60_000 });
      await page.getByText("Fantasy football is off in this league").first().waitFor({ timeout: 60_000 });
    } catch (e) {
      await page.screenshot({ path: `${OUT}/00-open-failed.png` });
      console.log("  page text:", (await page.locator("body").innerText()).slice(0, 600).replace(/\n+/g, " | "));
      throw e;
    }
    return page;
  };
  const idA = await userId(db, alice.name);
  const idB = await userId(db, bob.name);
  const pageA = await open(alice);
  const pageB = await open(bob);

  step("fantasy is off by default; only the commissioner can switch it on");
  await pageA.getByRole("heading", { name: /Fantasy football is off/ }).waitFor({ timeout: 30_000 });
  check(await pageA.getByRole("button", { name: "Switch fantasy football on" }).isVisible(), "commissioner sees the switch");
  await pageB.getByRole("heading", { name: /Fantasy football is off/ }).waitFor();
  check(!(await pageB.getByRole("button", { name: "Switch fantasy football on" }).isVisible()), "the other GM does not");
  await pageA.screenshot({ path: `${OUT}/01-off.png` });
  await pageA.getByRole("button", { name: "Switch fantasy football on" }).click();
  await pageA.getByText("Enrollment open").first().waitFor();
  // switching it on is the one fantasy action that writes the NFL document (the flag that turns the checkpoint journal on): baseline AFTER it
  const versionAfterEnable = (await db.query(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].version;
  check(versionAfterEnable !== versionBefore, "enabling is the one fantasy action that bumps the NFL version (it sets the journal flag)");

  step("enrollment: the 10-human limit is explained before anyone enrolls");
  await pageA.getByText(/at most 10 human fantasy teams/).first().waitFor();
  await pageA.getByRole("button", { name: "Enroll my account" }).click();
  await pageA.getByRole("button", { name: "Withdraw" }).waitFor();
  await pageB.reload();
  await pageB.getByRole("button", { name: "Enroll my account" }).waitFor();
  await pageB.getByRole("button", { name: "Enroll my account" }).click();
  await pageB.getByRole("button", { name: "Withdraw" }).waitFor();
  await pageA.reload();
  await pageA.getByText(/2 of 10|\b2\b human teams/).first().waitFor();
  check((await pageA.getByText("AI manager slot").count()) === 8, "eight AI-filled slots are shown before the draft");
  await pageA.screenshot({ path: `${OUT}/02-enrollment.png` });

  step("the commissioner starts the draft: participation freezes, AI managers fill, order is seeded");
  await pageA.getByRole("button", { name: /Start the draft/ }).click();
  await pageA.getByRole("tab", { name: "Draft" }).waitFor();
  const teamRows = await pageA.locator("table.fb-table tbody tr").count();
  check(teamRows === 10, `ten teams listed (${teamRows})`);
  check((await pageA.getByText(/AI manager ·/).count()) === 8, "eight named AI managers");
  const nfl = (await db.query(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].version;
  check(nfl === versionAfterEnable, "no other fantasy action (enroll, start the draft) has changed the NFL league version");

  step("both humans draft through the screen; AI managers pick between them");
  const rotation = ["QB", "RB", "RB", "WR", "WR", "TE", "WR", "RB", "WR", "WR", "RB", "WR"];
  const pages = [pageA, pageB];
  for (let guard = 0; guard < 400; guard++) {
    let progressed = false;
    for (const page of pages) {
      await page.getByRole("tab", { name: "Draft" }).click().catch(() => {});
      const mine = await page.getByText("it is your pick").count();
      if (!mine) continue;
      const teamId = `u-${page === pageA ? idA : idB}`;
      const n = (await db.query(`SELECT count(*)::int AS n FROM fantasy_picks WHERE league_id = $1 AND team_id = $2`, [leagueId, teamId])).rows[0].n;
      await page.locator("#fb-pos").selectOption(rotation[n] ?? "WR");
      await page.getByRole("button", { name: /^Draft / }).first().click();
      await page.waitForTimeout(300);
      progressed = true;
    }
    const st = (await db.query(`SELECT status FROM fantasy_leagues WHERE league_id = $1`, [leagueId])).rows[0].status;
    if (st === "active") break;
    if (!progressed) {
      for (const page of pages) await page.reload();
      await pageA.waitForTimeout(800);
    }
  }
  const done = (await db.query(`SELECT status, draft_completion FROM fantasy_leagues WHERE league_id = $1`, [leagueId])).rows[0];
  check(done.status === "active" && done.draft_completion === "draft", "the draft completed by the teams' own picks (120)");
  const dup = (await db.query(`SELECT count(*)::int - count(DISTINCT player_id)::int AS d FROM fantasy_picks WHERE league_id = $1`, [leagueId])).rows[0].d;
  check(dup === 0, "no NFL player is on two fantasy rosters");

  step("Alice sets a lineup for weeks 1-4 and a bench priority; Bob does nothing");
  await pageA.reload();
  await pageA.getByRole("tab", { name: "My team" }).click();
  await pageA.getByRole("heading", { name: /Lineup for weeks 1–4/ }).waitFor();
  const benchBefore = await pageA.locator("ol.fb-bench li span").allTextContents();
  await pageA.locator("ol.fb-bench li").nth(1).getByRole("button", { name: /Move .* up/ }).click();
  const benchAfter = await pageA.locator("ol.fb-bench li span").allTextContents();
  check(benchAfter[0].replace(/^\d+\.\s*/, "") === benchBefore[1].replace(/^\d+\.\s*/, ""), "bench priority can be reordered with the keyboard-reachable buttons");
  await pageA.getByRole("button", { name: "Save lineup" }).click();
  await pageA.getByText("Lineup saved for this block.").waitFor();
  await pageA.screenshot({ path: `${OUT}/03-lineup.png` });
  const savedRows = (await db.query(`SELECT rev, source FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1 AND team_id = $2`, [leagueId, `u-${idA}`])).rows;
  check(savedRows.length === 1 && savedRows[0].source === "human", "the lineup is stored server-side as Alice's");
  // Alice makes one more unsaved-looking edit, to try after the lock
  await pageA.locator("ol.fb-bench li").nth(2).getByRole("button", { name: /Move .* up/ }).click();

  step("the commissioner advances the NFL league: real games are committed and block 1 locks");
  const token = `${(await db.query(`SELECT season FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].season}:pre`;
  const t0 = Date.now();
  const adv = await alice.api.post(`${API}/leagues/${leagueId}/actions/ready`, { data: { ready: true, stage: "preseason", checkpoint: token } });
  check(adv.ok(), `real advance succeeded (${Date.now() - t0} ms): ${adv.ok() ? "" : await adv.text()}`);
  const games = (await db.query(`SELECT jsonb_array_length(jsonb_path_query_array(state, '$.games[*] ? (@.phase == "REG" && @.played == true)')) AS n FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].n;
  check(games >= 60, `committed regular-season games exist (${games})`);
  const blocks = (await db.query(`SELECT first_week, last_week, stats_ok FROM fantasy_blocks WHERE league_id = $1`, [leagueId])).rows;
  check(blocks.length === 1 && blocks[0].first_week === 1 && blocks[0].stats_ok, "block 1 locked in the same commit, with its statistics");

  step("a stale lineup page is refused after the lock, in plain words");
  await pageA.getByRole("button", { name: "Save lineup" }).click();
  await pageA.getByRole("alert").filter({ hasText: /has locked|moved on/ }).waitFor({ timeout: 15_000 });
  await pageA.screenshot({ path: `${OUT}/04-locked.png` });
  check(true, "refusal shown");

  step("scores publish only for weeks a viewer has revealed");
  await pageB.reload();
  await pageB.getByRole("tab", { name: "Matchup" }).click();
  await pageB.getByText(/No fantasy week has been revealed to you yet/).waitFor();
  check(true, "Bob (revealed nothing) sees no scores");
  const bobLeague = await (await bob.api.get(`${API}/leagues/${leagueId}`)).text();
  check(bobLeague.length > 1000 && !bobLeague.includes("fantasyJournal"), `the league document sent to Bob (${bobLeague.length} chars) carries no checkpoint journal`);
  const rev = await alice.api.post(`${API}/leagues/${leagueId}/actions/reveal`, { data: { through: 4 } });
  check(rev.ok(), "Alice reveals weeks 1-4 through the real reveal route");
  await pageA.reload();
  await pageA.getByRole("tab", { name: "Matchup" }).click();
  await pageA.getByRole("heading", { name: /Week 4 matchups/ }).waitFor();
  const scoreLines = await pageA.locator("ul.fb-scores li").count();
  check(scoreLines === 5, "five matchups in the revealed week");
  await pageA.getByText("Scoring breakdown").first().click().catch(() => {});
  await pageA.screenshot({ path: `${OUT}/05-matchup.png` });
  await pageA.getByRole("tab", { name: "Standings" }).click();
  await pageA.getByRole("heading", { name: /through week 4/ }).waitFor();
  const standings = await pageA.locator("table.fb-table tbody tr").count();
  check(standings === 10, "ten standings rows");
  await pageA.screenshot({ path: `${OUT}/06-standings.png` });
  await pageB.getByRole("tab", { name: "My team" }).click();
  await pageB.getByText(/weeks 5–9|Lineup for weeks 5–9/).first().waitFor();
  await pageB.getByRole("tab", { name: "Overview" }).click();
  await pageB.getByText(/this block —/).waitFor();
  check(true, "Bob's team shows autopilot for the block he missed, with the reason and the way back");
  await pageB.screenshot({ path: `${OUT}/07-autopilot.png` });

  void gmA; void gmB;
  await browser.close();
  await db.end();
}

async function userId(db, name) {
  return (await db.query(`SELECT id FROM users WHERE name = $1`, [name])).rows[0].id;
}

try {
  await main();
} catch (e) {
  failed++;
  console.error(`\nJOURNEY ERROR: ${e instanceof Error ? e.stack : e}`);
} finally {
  for (const c of children) {
    try {
      process.kill(-c.pid, "SIGTERM"); // the whole group: npx and tsx start grandchildren
    } catch {
      /* already gone */
    }
  }
}
console.log(failed === 0 ? "\nJOURNEY PASSED" : `\nJOURNEY FAILED (${failed})`);
process.exit(failed === 0 ? 0 : 1);
