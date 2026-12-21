/**
 * A real-server, real-browser journey for points betting: two disposable participants (two accounts, two cookie jars)
 * against a running league server on a DISPOSABLE database. Nothing is mocked. Refuses anything but loopback.
 *
 *   cd ui-source && VITE_LEAGUE_API="" npx vite build --configLoader runner --outDir /tmp/ui-dist --emptyOutDir && cd ..
 *   DATABASE_URL=postgres://… PORT=8790 SERVE_UI=/tmp/ui-dist/index.html CLIENT_ORIGIN=http://127.0.0.1:8790 \
 *     npx tsx --tsconfig online/tsconfig.json online/src/index.ts &
 *   DATABASE_URL=postgres://… BASE_URL=http://127.0.0.1:8790 CHROMIUM=/opt/pw-browsers/chromium \
 *     npx tsx --tsconfig online/tsconfig.json online/dev/betting-browser-journey.ts
 *
 * Server env for the full journey: BETTING_ENABLED=1 BETTING_MARKETS=moneyline,total,future (spread and parlay stay SHUT,
 * which the journey checks), on a tree that has #152 and #155 (betting refuses to activate without them). With EXPECT=inactive
 * the journey instead proves that a server without them refuses: no betting in the nav, no markets, no placement.
 *
 * The same DATABASE_URL must be given to this script: it puts the disposable league into the preseason directly (the
 * route there is a long draft that has nothing to do with betting) and later runs the advancement checkpoint.
 */
import { chromium } from "playwright";

import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import type { LeagueState } from "@/domain";

import { markRevealed, markRoundRevealed } from "@/state/reveal.ts";

import { deferBlockJobs, runOrDefer } from "../src/blockJobs.js";
import { simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";
import { pool, withLeague } from "../src/db.js";
import { advanceStage } from "../src/phases.js";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8790";
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE) || !/@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("refused: BASE_URL and DATABASE_URL must both be loopback");
  process.exit(2);
}
const stamp = Date.now() % 1_000_000;
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
let failures = 0;
const check = (ok: boolean, what: string, detail?: () => string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok && detail) console.log(`      saw: ${detail().replace(/\s+/g, " ").slice(0, 700)}`);
  if (!ok) failures++;
};

async function gm(name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${BASE}/#/online`);
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Name").fill(`${name}${stamp}`);
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText(`Signed in as ${name}${stamp}`).waitFor();
  return { name: `${name}${stamp}`, context, page, errors };
}

const a = await gm("alice");
const b = await gm("bob");
check(true, "two disposable participants registered in independent browser contexts");

// a league for two GMs, made over the real API with Alice's cookie; each claims a team over the real API
const made = await a.page.request.post(`${BASE}/leagues`, { data: { name: `Bets ${stamp}`, humanSlots: 2 } });
const madeBody = (await made.json()) as { leagueId: string; inviteCode?: string };
const leagueId = madeBody.leagueId;
const invite = madeBody.inviteCode ?? ""; // a server with the #152 admission rule asks for it; one without ignores it
check(!!leagueId, `league created (${leagueId})`);
const claimA = await a.page.request.post(`${BASE}/leagues/${leagueId}/claim`, { data: { teamCode: "GB", inviteCode: invite } });
const aGm = ((await claimA.json().catch(() => ({}))) as { gmId?: string }).gmId ?? "";
const claimB = await b.page.request.post(`${BASE}/leagues/${leagueId}/claim`, { data: { teamCode: "KC", inviteCode: invite } });
check(claimA.ok() && claimB.ok(), "Alice holds Green Bay, Bob holds Kansas City");

// put the league in the preseason (the checkpoint before the first block)
await withLeague(leagueId, async ({ state }) => {
  fillRosterGaps(state);
  if (!state.schedule?.length) state.schedule = new MockSimulationService().generateSchedule(state.season, Object.keys(state.teams));
  state.stage = "preseason";
  state.reveal = emptyReveal();
  state.games = state.games.filter((g) => g.phase !== "REG");
  return { result: null, state, events: [] };
});

for (const g of [a, b]) {
  await g.page.evaluate((id) => window.localStorage.setItem("fs.online.leagueId", id), leagueId);
  await g.page.goto(`${BASE}/#/betting`);
  await g.page.reload();
  await g.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
}
check(true, "both participants open the betting area");

const text = async (g: typeof a) => g.page.locator(".betting").first().innerText();
if (process.env.EXPECT === "inactive") {
  const features = (await (await a.page.request.get(`${BASE}/features`)).json()) as { betting: boolean };
  check(features.betting === false, "/features reports betting OFF on a server without its prerequisites");
  const t = await text(a);
  check(/isn't available on this server yet/.test(t), "the betting area says plainly that it is not available here", () => t);
  const api = (await (await a.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { games: unknown[]; futures: unknown; activation: { ok: boolean }; balance: { available: number } };
  check(api.games.length === 0 && api.futures === null && api.activation.ok === false && api.balance.available === 0, "no markets, no futures, and no points account was opened by looking");
  const q = await a.page.request.post(`${BASE}/leagues/${leagueId}/betting/quote`, { data: { legs: [{ kind: "moneyline", game: "1:GB:KC", side: "home" }], stake: 20 } });
  check(q.status() === 503, "a quote is refused with 503", () => String(q.status()));
  await browser.close();
  await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => undefined);
  for (const g of [a, b]) await pool.query(`DELETE FROM users WHERE name_folded = $1`, [g.name.toLowerCase()]).catch(() => undefined);
  await pool.end();
  console.log(failures ? `${failures} FAILED` : "inactive journey passed");
  process.exit(failures ? 1 : 0);
}
const aText = await text(a);
check(/Available\s*600 pts/i.test(aText) && /Most you can have at risk/i.test(aText), "equal starting balances and the exposure limit are on the screen");
check(/checkpoint, not a clock/.test(aText), "the checkpoint lock rule is visible");

// Alice: her own team's moneyline is available only on her own side; the other side says why
await a.page.getByText(/Week 1/).first().waitFor();
const reasons = await a.page.locator(".bet-why").allInnerTexts();
check(reasons.some((r) => /bet against GB|GB's games/.test(r)), "own-team restrictions are explained on the markets");

// Alice picks the first open market, quotes, places
const pick = a.page.locator(".bet-market button:not([disabled])").first();
await pick.click();
await a.page.getByLabel("Stake (points)").fill("40");
await a.page.getByRole("button", { name: "Get quote" }).click();
await a.page.getByText("Total return if it wins").waitFor();
const quoteText = await a.page.locator(".bet-quote").innerText();
check(/Odds \(decimal\)/.test(quoteText) && /Net profit if it wins/.test(quoteText) && /Closes/.test(quoteText), "the quote shows odds, return, profit and lock rule");
await a.page.getByRole("button", { name: "Place bet" }).click();
await a.page.getByText("Bet accepted. Its odds are fixed.").waitFor();
await a.page.getByRole("tab", { name: /My bets/ }).click();
await a.page.locator(".bet-card").first().waitFor();
const t1 = await text(a);
check(/40 pts at/.test(t1) && /open/i.test(t1), "Alice's bet is open and listed with its explanation", () => t1);
await a.page.waitForFunction(() => /Reserved on open bets\s*40 pts/i.test(document.querySelector(".betting")?.textContent ?? "") || /Reserved on open bets[^0-9]*40 pts/i.test((document.querySelector(".betting") as HTMLElement)?.innerText ?? ""), null, { timeout: 8000 }).catch(() => undefined);
const t2 = await text(a);
check(/Reserved on open bets\s*40 pts/i.test(t2) && /Available\s*560 pts/i.test(t2), "reserved and available points moved by exactly the stake", () => t2);

// Bob sees none of it, with his own untouched balance
await b.page.reload();
await b.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await b.page.waitForTimeout(1500);
const tb = await text(b);
check(/Available\s*600 pts/i.test(tb) && !/40 pts at/.test(tb), "Bob's balance and bets are separate", () => tb);

// only the opened gates are on the board: moneyline, total and futures; spread and parlay are shut
const apiBoard = (await (await a.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { markets: { enabled: string[] }; games: { markets: { req: { kind: string } }[] }[] };
check([...apiBoard.markets.enabled].sort().join() === "future,moneyline,total", "the server reports exactly the three opened gates", () => JSON.stringify(apiBoard.markets));
check(apiBoard.games.every((g) => g.markets.every((m) => m.req.kind === "moneyline" || m.req.kind === "total")), "no spread market is on the board");
const shut = await a.page.request.post(`${BASE}/leagues/${leagueId}/betting/quote`, { data: { legs: [{ kind: "spread", game: "1:GB:KC", side: "home" }], stake: 20 } });
check(shut.status() === 422 && /spread market isn't available/.test(await shut.text()), "a spread quote is refused by name, whatever the screen shows");

// Bob buys a season future through the screen: his own team to win the title, the only title bet his seat allows
await b.page.getByRole("tab", { name: "Futures" }).click();
await b.page.locator(".bet-market button:not([disabled]):visible").first().click();
await b.page.getByLabel("Stake (points)").fill("40");
await b.page.getByRole("button", { name: "Get quote" }).click();
await b.page.getByText("Total return if it wins").waitFor();
await b.page.getByRole("button", { name: "Place bet" }).click();
await b.page.getByText("Bet accepted. Its odds are fixed.").waitFor();
check(true, "Bob placed a league-title future on his own team through the screen");

// the advancement checkpoint closes the market, in the same transaction
deferBlockJobs(true);
await withLeague(leagueId, async ({ state }) => {
  state.stage = "regularSeason";
  runOrDefer(state, { kind: "block", phase: "REG", from: 1, to: 4 });
  return { result: null, state: state as LeagueState, events: [] };
});
deferBlockJobs(false);
await a.page.reload();
await a.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await a.page.waitForTimeout(1500);
const after = await text(a);
check(!/Week 1:/.test(after) && /Futures|My bets/.test(after), "after the checkpoint the first block's games are gone from the board");
check(/Reserved on open bets\s*40 pts/i.test(after), "the accepted bet is still there, its stake still reserved");

// ---- the season ends. Alice watched all of it; Bob watched none. The rollover seals Bob's future instead of refunding it ----
const bobBefore = (await (await b.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { balance: { reserved: number; available: number } };
await withLeague(leagueId, async ({ state }) => {
  simulateBlock(state, "REG", 5, 18);
  state.stage = "playoffs";
  state.bracket = new MockSimulationService().seedBracket(state);
  simulatePlayoffBlock(state);
  markRevealed(state, aGm, "REG", 18);
  for (const r of ["WC", "DIV", "CONF", "SB"]) markRoundRevealed(state, aGm, r);
  state.stage = "offseasonDepthChart";
  return { result: null, state: state as LeagueState, events: [] };
});
const champion = (await pool.query<{ c: string | null }>(`SELECT state->'bracket'->>'champion' AS c FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.c;
await withLeague(leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] })); // the real rollover: finalization runs first
const season2 = (await pool.query<{ season: number }>(`SELECT season FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.season;
check(season2 > 0 && !!champion, `the league rolled into season ${season2} (last season's champion: ${champion})`);
await b.page.reload();
await b.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await b.page.getByRole("tab", { name: /My bets/ }).click();
await b.page.getByText("Reveal my sealed bets").waitFor({ timeout: 15_000 });
const sealedText = await text(b);
check(/Sealed/.test(sealedText) && !/\bWon\b|\bLost\b/.test(sealedText.replace(/Net on settled bets/g, "")), "Bob's bet is shown as sealed, with no result", () => sealedText);
const bobSealed = (await (await b.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { balance: { reserved: number; available: number }; bets: { status: string; returned: number | null }[] };
check(bobSealed.balance.reserved === bobBefore.balance.reserved && bobSealed.balance.available === bobBefore.balance.available, "his points did not move: no refund, no payout", () => JSON.stringify(bobSealed.balance));
check(bobSealed.bets.every((x) => x.status === "sealed" && x.returned === null), "the API shows the bet sealed with no returned amount");
await b.page.getByRole("button", { name: "Reveal my sealed bets" }).click();
await b.page.getByText(/1 sealed bet revealed and settled/).waitFor({ timeout: 15_000 });
const bobAfter = (await (await b.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { balance: { reserved: number; available: number }; bets: { status: string }[] };
const won = champion === "KC";
check(bobAfter.balance.reserved === 0 && bobAfter.bets[0]!.status === (won ? "won" : "lost"), `on his own reveal the bet posts as ${won ? "won" : "lost"} and the reservation clears`, () => JSON.stringify(bobAfter));
await a.page.reload();
await a.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
const aliceAfter = (await (await a.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { bets: { status: string }[] };
check(aliceAfter.bets.every((x) => x.status === "won" || x.status === "lost" || x.status === "push"), "Alice, who watched the whole season, settled normally at the rollover");
for (const g of [a, b]) check(g.errors.length === 0, `${g.name}: no page errors${g.errors.length ? " " + g.errors.join("; ") : ""}`);

await browser.close();
if (!process.env.KEEP) await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => undefined);
for (const g of [a, b]) await pool.query(`DELETE FROM users WHERE name_folded = $1`, [g.name.toLowerCase()]).catch(() => undefined);
await pool.end();
console.log(failures ? `${failures} FAILED` : "journey passed");
process.exit(failures ? 1 : 0);
