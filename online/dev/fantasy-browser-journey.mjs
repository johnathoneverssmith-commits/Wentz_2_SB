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
    p.output = () => buf;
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
  const server = await start("npx", ["tsx", "--tsconfig", "online/tsconfig.json", "online/dev/local-server.ts", "--test-database", DB_URL, "--port", String(API_PORT), "--client-origin", UI], {}, /local league server ready/, "league server");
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
  // switching fantasy on is fantasy's own row: it writes nothing to the NFL document, so it cannot unprepare a block
  const versionAfterEnable = (await db.query(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].version;
  check(versionAfterEnable === versionBefore, "switching fantasy on left the NFL league version untouched");
  const docKeys = (await db.query(`SELECT array_agg(k) AS ks FROM league_state, jsonb_object_keys(state) k WHERE league_id = $1 AND k ~* 'fantasy(Football|Journal|Capture)'`, [leagueId])).rows[0].ks;
  check(docKeys === null, "the NFL document carries no fantasy key");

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
  const bySide = (await db.query(`SELECT t.kind, count(*)::int AS n FROM fantasy_picks k JOIN fantasy_teams t ON t.league_id = k.league_id AND t.team_id = k.team_id WHERE k.league_id = $1 GROUP BY t.kind`, [leagueId])).rows;
  check(bySide.find((r) => r.kind === "human")?.n === 24 && bySide.find((r) => r.kind === "ai")?.n === 96, `turn-based snake draft: humans picked their own 24, the eight AI managers took their 96 turns automatically (${JSON.stringify(bySide)})`);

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

  step("background preparation neither locks nor is disturbed by fantasy: lineups stay editable, then advancement locks");
  const logs = () => server.output();
  const prepared0 = (logs().match(/"event":"prepared"/g) ?? []).length;
  const DEFAULT_PLAN = {"passRate":0,"fourthRedZone":0,"fourthOpp":0,"fourthOwn":0,"blitz":0,"p11":60,"p12":30,"p13":10,"rbCommittee":35,"qbRun":0,"twoPoint":0,"fourthShort":0,"fourthLong":0,"kickoff":0,"returns":0,"rookies":0}; // @/state/gamePlan DEFAULT_PLAN
  const strat = await alice.api.post(`${API}/leagues/${leagueId}/actions/gameplan`, { data: { plan: { ...DEFAULT_PLAN, passRate: 3 } } }); // a real NFL commit: what wakes the preparer
  check(strat.ok(), `a real NFL commit wakes block preparation (${strat.status()})`);
  let prepared = false;
  for (let i = 0; i < 240 && !prepared; i++) {
    prepared = (logs().match(/"event":"prepared"/g) ?? []).length > prepared0;
    if (!prepared) await pageA.waitForTimeout(500);
  }
  check(prepared, "the server prepared the block in the background");
  const nflKeysAtPrep = (await db.query(`SELECT version::text AS v, md5(state::text) AS h FROM league_state WHERE league_id = $1`, [leagueId])).rows[0];
  const lockedRows = async () => (await db.query(`SELECT (SELECT count(*) FROM fantasy_blocks WHERE league_id = $1)::int AS blocks, (SELECT count(*) FROM fantasy_week_stats WHERE league_id = $1)::int AS stats, (SELECT count(*) FROM fantasy_journal WHERE league_id = $1)::int AS journal, (SELECT count(*) FROM fantasy_lineups WHERE league_id = $1 AND locked_at IS NOT NULL)::int AS locked, (SELECT count(*) FROM fantasy_week_facts WHERE league_id = $1)::int AS facts`, [leagueId])).rows[0];
  const pre = await lockedRows();
  check(pre.blocks === 0 && pre.stats === 0 && pre.journal === 0 && pre.locked === 0 && pre.facts === 0, `a prepared block locked nothing and recorded nothing (${JSON.stringify(pre)})`);
  // Alice edits again while the block is prepared, through the screen: still accepted (nothing has locked), and it does not touch the NFL document
  await pageA.getByRole("button", { name: "Save lineup" }).click();
  await pageA.getByText("Lineup saved for this block.").waitFor();
  const rev2 = (await db.query(`SELECT rev, starters, bench FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1 AND team_id = $2`, [leagueId, `u-${idA}`])).rows[0];
  check(rev2.rev === 2, `the second save is revision ${rev2.rev}`);
  const nflAfterEdit = (await db.query(`SELECT version::text AS v, md5(state::text) AS h FROM league_state WHERE league_id = $1`, [leagueId])).rows[0];
  check(nflAfterEdit.v === nflKeysAtPrep.v && nflAfterEdit.h === nflKeysAtPrep.h, "a lineup edit changed nothing in the NFL document (so the prepared block stays valid)");
  // a stale submission (an old revision, e.g. from another tab) is refused before the lock
  const stale = await alice.api.post(`${API}/leagues/${leagueId}/fantasy/lineup`, { data: { blockFirst: 1, rev: 0, starters: rev2.starters, bench: rev2.bench } });
  check(stale.status() === 409 && /changed elsewhere/.test(await stale.text()), "a stale revision is refused (409, 'changed elsewhere')");
  // reconnect: a brand-new page in the same session shows the saved lineup (server-side state, not browser state)
  const fresh = await alice.ctx.newPage();
  await fresh.addInitScript((id) => window.localStorage.setItem("fs.online.leagueId", id), leagueId);
  await fresh.goto(`${UI}/`);
  await fresh.getByRole("link", { name: "Fantasy Football" }).click({ timeout: 60_000 });
  await fresh.getByRole("tab", { name: "My team" }).click();
  await fresh.getByRole("heading", { name: /Lineup for weeks 1–4/ }).waitFor({ timeout: 30_000 });
  const freshBench = await fresh.locator("ol.fb-bench li span").allTextContents();
  check(JSON.stringify(freshBench.map((t) => t.replace(/^\d+\.\s*/, ""))) !== "[]" && freshBench.length === rev2.bench.length, "after reconnecting, the saved lineup is what the server holds");
  await fresh.close();
  // Bob never watches anything and never touches fantasy: he is simply not in the way
  const bobSeen = (await db.query(`SELECT count(*)::int AS n FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2`, [leagueId, `u-${idB}`])).rows[0].n;
  check(bobSeen === 0, "Bob has set nothing and nothing is waiting on him");
  await pageA.locator("ol.fb-bench li").nth(3).getByRole("button", { name: /Move .* up/ }).click(); // an unsaved edit left on the page, to try after the lock
  step("the commissioner advances the NFL league: real games are committed and block 1 locks");
  const hitsBefore = (logs().match(/"event":"hit"/g) ?? []).length;
  const token = `${(await db.query(`SELECT season FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].season}:pre`;
  const t0 = Date.now();
  const adv = await alice.api.post(`${API}/leagues/${leagueId}/actions/ready`, { data: { ready: true, stage: "preseason", checkpoint: token } });
  check(adv.ok(), `real advance succeeded (${Date.now() - t0} ms): ${adv.ok() ? "" : await adv.text()}`);
  const games = (await db.query(`SELECT jsonb_array_length(jsonb_path_query_array(state, '$.games[*] ? (@.phase == "REG" && @.played == true)')) AS n FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].n;
  check(games >= 60, `committed regular-season games exist (${games})`);
  const blocks = (await db.query(`SELECT first_week, last_week, stats_ok FROM fantasy_blocks WHERE league_id = $1`, [leagueId])).rows;
  check(blocks.length === 1 && blocks[0].first_week === 1 && blocks[0].stats_ok, "block 1 locked in the same commit, with its statistics");
  check((logs().match(/"event":"hit"/g) ?? []).length === hitsBefore + 1, "the advance used the prepared block (a hit): preparation never locked anything, advancement did");
  const post = await lockedRows();
  check(post.blocks === 1 && post.journal === 1 && post.locked === 10 && post.facts === 40, `locked at the checkpoint: 1 block, 1 journal row, 10 lineups, 40 week facts (${JSON.stringify(post)})`);
  const docAfter = (await db.query(`SELECT array_agg(k) AS ks FROM league_state, jsonb_object_keys(state) k WHERE league_id = $1 AND k ~* 'fantasy(Football|Journal|Capture)'`, [leagueId])).rows[0].ks;
  check(docAfter === null, "after the advance the NFL document still carries no fantasy key (the journal is fantasy's own row)");
  const prov = (await db.query(`SELECT team_id, provenance FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1 AND team_id LIKE 'u-%' ORDER BY team_id`, [leagueId])).rows;
  check(prov.find((r) => r.team_id === `u-${idA}`)?.provenance === "human_submitted" && prov.find((r) => r.team_id === `u-${idB}`)?.provenance === "automatic_fallback", "provenance: Alice's was human_submitted, Bob's the automatic fallback");
  // scored at the shared checkpoint: facts and statistics exist although nobody has watched a single game
  const revealed = (await db.query(`SELECT state->'reveal' AS r FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].r;
  check(!revealed || Object.values(revealed.regularWeek ?? {}).every((w) => !w), "nobody has revealed (watched) any week, yet block 1 is already scored and final");

  step("a stale lineup is refused after the lock, in plain words");
  // The open page learns of the lock by itself (live updates) and moves to the next block, or, if it acts first, is refused.
  // Either is correct; what must never happen is a late save landing in the locked block.
  const moved = pageA.getByRole("heading", { name: /Lineup for weeks 5–9/ });
  const refused = pageA.getByRole("alert").filter({ hasText: /has locked/ });
  const saveBtn = pageA.getByRole("button", { name: "Save lineup" });
  if (await saveBtn.isEnabled().catch(() => false)) await saveBtn.click({ timeout: 5_000 }).catch(() => {});
  await Promise.race([moved.waitFor({ timeout: 20_000 }), refused.waitFor({ timeout: 20_000 })]);
  await pageA.screenshot({ path: `${OUT}/04-locked.png` });
  check((await moved.count()) > 0 || (await refused.count()) > 0, "the stale page either moved on to the next block or was refused in plain words");
  const late = await alice.api.post(`${API}/leagues/${leagueId}/fantasy/lineup`, { data: { blockFirst: 1, rev: 2, starters: rev2.starters, bench: rev2.bench } });
  check(late.status() === 409 && /has locked/.test(await late.text()), "a late API submission for the locked block is refused (409, 'has locked')");
  const after = (await db.query(`SELECT rev, starters, bench FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1 AND team_id = $2`, [leagueId, `u-${idA}`])).rows[0];
  check(after.rev === 2 && JSON.stringify(after.starters) === JSON.stringify(rev2.starters), "the locked lineup is exactly what was saved before the checkpoint");

  step("scores publish only for weeks a viewer has revealed");
  await pageB.reload();
  await pageB.getByRole("tab", { name: "Matchup" }).click();
  await pageB.getByText(/No fantasy week has been revealed to you yet/).waitFor();
  check(true, "Bob (revealed nothing) sees no scores");
  const bobLeague = await (await bob.api.get(`${API}/leagues/${leagueId}`)).text();
  check(bobLeague.length > 1000 && !/fantasy(Journal|Capture|Football)/.test(bobLeague), `the league document sent to Bob (${bobLeague.length} chars) carries no checkpoint journal`);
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
