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
import { settleGameLeg } from "../src/betting/rules.js";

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
check(/Available\s*660 pts/i.test(aText) && /Most you can have at risk/i.test(aText), "equal starting balances and the exposure limit are on the screen");
check(/checkpoint, not a clock/.test(aText), "the checkpoint lock rule is visible");

// the board is tiered offerings; the builder prefers selections both participants may take under the own-team rule
await a.page.getByTestId("bet-offering").first().waitFor();
const reasons = await a.page.locator(".bet-why").allInnerTexts();
check(reasons.every((r) => /bet against GB|GB's games|taken|turn|team/i.test(r)), "any restriction shown on an offering is explained", () => reasons.join("|"));

// THE DRAFT. The first window's order is random: find out who is first from the server, then drive the screen.
type Off = { id: string; type: string; tier: number; chance: number; legs: { text: string }[]; blocked: string | null };
type Api = { draft: { turn: number; yourTurn: boolean; status: string; closedBy: string | null } | null; balance: { available: number; reserved: number }; offerings: Off[]; markets: { enabled: string[] } };
const apiOf = async (g: typeof a) => (await (await g.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as Api;
const userId = async (g: typeof a) => (await pool.query<{ id: string }>(`SELECT id FROM users WHERE name_folded = $1`, [g.name.toLowerCase()])).rows[0]!.id;
await a.page.reload();
await a.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await a.page.getByTestId("bet-draft").waitFor();
const boardA = await apiOf(a);
const boardB0 = await apiOf(b);
check(boardA.offerings.length === 6 && boardB0.offerings.length === 6, "two participants: exactly 2 x 3 = 6 offerings, the same board for both", () => `${boardA.offerings.length}/${boardB0.offerings.length}`);
for (const tier of [75, 50, 25]) check(boardA.offerings.filter((o) => o.tier === tier).length === 2, `two offerings in the ${tier}% tier`);
check(boardA.markets.enabled.includes("parlay") ? boardA.offerings.some((o) => o.type === "parlay") : boardA.offerings.every((o) => o.type !== "parlay"), "a parlay is on the board only where its own gate is open (and then as ONE offering)", () => JSON.stringify(boardA.offerings.map((o) => o.type)));
const aFirst = boardA.draft!.yourTurn;
const first = aFirst ? a : b;
const second = aFirst ? b : a;
const firstApi = aFirst ? boardA : boardB0;
const secondApi = aFirst ? boardB0 : boardA;
check(firstApi.draft!.yourTurn && !secondApi.draft!.yourTurn, "exactly one participant is on the clock");
await first.page.reload();
await first.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await first.page.getByTestId("bet-turn").waitFor();
check(/your turn/i.test(await first.page.getByTestId("bet-turn").innerText()), `${first.name} sees that it is their turn`);
check(!/\d+ ?(h|hours)\b.*(auto|pass)/i.test(await text(first)), "no timer is shown");

// the one not on the clock cannot select
const secondPick = secondApi.offerings.find((o) => !o.blocked)!;
const secondQuoteEarly = await second.page.request.post(`${BASE}/leagues/${leagueId}/betting/quote`, { data: { offering: secondPick.id, stake: 20 } });
const earlyTok = (await secondQuoteEarly.json().catch(() => ({}))) as { token?: string };
const early = earlyTok.token ? await second.page.request.post(`${BASE}/leagues/${leagueId}/betting/place`, { data: { token: earlyTok.token, key: `early-${stamp}-12345`, turn: secondApi.draft!.turn } }) : secondQuoteEarly;
const secondAfterEarly = await apiOf(second);
check(!early.ok() && secondAfterEarly.balance.reserved === 0, "the participant off the clock is refused and their points do not move", () => String(early.status()));

// the first selects through the screen
await first.page.locator('[data-testid="bet-offering"] button:not([disabled])').first().click();
await first.page.getByLabel("Stake (points)").fill("40");
await first.page.getByRole("button", { name: "Get quote" }).click();
await first.page.getByText("Total return if it wins").waitFor();
const quoteText = await first.page.locator(".bet-quote").innerText();
check(/Odds \(decimal\)/.test(quoteText) && /Net profit if it wins/.test(quoteText) && /Closes/.test(quoteText), "the quote shows odds, return, profit and lock rule");
await first.page.getByRole("button", { name: "Take this selection" }).click();
await first.page.getByText("Bet accepted. Its odds are fixed.").waitFor();
await first.page.getByRole("tab", { name: /My bets/ }).click();
await first.page.locator(".bet-card").first().waitFor();
const t1 = await text(first);
check(/40 pts at/.test(t1) && /open/i.test(t1), "the first selection is open and listed", () => t1);
await first.page.waitForFunction(() => /Reserved on open bets[^0-9]*40 pts/i.test((document.querySelector(".betting") as HTMLElement)?.innerText ?? ""), null, { timeout: 15_000 }).catch(() => undefined);
const t2 = await text(first);
check(/Reserved on open bets\s*40 pts/i.test(t2) && /Available\s*620 pts/i.test(t2), "reserved and available points moved by exactly the stake", () => t2);

// the second sees exactly one offering gone and the turn
const secondApi1 = await apiOf(second);
check(secondApi1.offerings.length === 5, "the one offering taken has left the other participant's board (and only that one)", () => String(secondApi1.offerings.length));
check(secondApi1.draft!.yourTurn === true, "the turn has passed to the other participant");
await second.page.reload();
await second.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await second.page.waitForTimeout(1500);
const tb = await text(second);
check(/Available\s*660 pts/i.test(tb) && !/40 pts at/.test(tb), "the other participant's balance and bets are separate", () => tb);

// the second takes one, then passes: passing ends their turns
await second.page.locator('[data-testid="bet-offering"] button:not([disabled])').first().click();
await second.page.getByLabel("Stake (points)").fill("40");
await second.page.getByRole("button", { name: "Get quote" }).click();
await second.page.getByText("Total return if it wins").waitFor();
await second.page.getByRole("button", { name: "Take this selection" }).click();
await second.page.getByText("Bet accepted. Its odds are fixed.").waitFor();
check(true, "the second participant took a selection through the screen");
const secondApi2 = await apiOf(second);
check(secondApi2.draft!.yourTurn === true, "snake: round 2 starts with the participant who went last in round 1", () => JSON.stringify(secondApi2.draft));
await second.page.reload();
await second.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await second.page.getByRole("button", { name: /Pass/ }).click();
await second.page.waitForFunction(() => /passed/i.test(document.querySelector('[data-testid="bet-draft"]')?.textContent ?? ""), null, { timeout: 15_000 });
check(true, "the second participant passed (all their remaining turns are skipped)");
const firstApi3 = await apiOf(first);
check(firstApi3.draft!.yourTurn === true && firstApi3.draft!.status === "open", "the draft is not over while a participant has turns left, and it is the first participant's turn again");

// the commissioner (and only the commissioner) has the explicit close-and-advance control while the draft is unfinished
const commissioner = (await pool.query<{ u: string }>(`SELECT commissioner AS u FROM leagues WHERE id = $1`, [leagueId]).catch(() => ({ rows: [] as { u: string }[] }))).rows[0]?.u;
const shown = async (g: typeof a) => (await g.page.getByTestId("bet-close").count()) > 0;
await a.page.reload(); await b.page.reload();
await a.page.getByTestId("bet-draft").waitFor(); await b.page.getByTestId("bet-draft").waitFor();
const closers = [await shown(a), await shown(b)];
check(closers.filter(Boolean).length === 1 && (!commissioner || closers[(await userId(a)) === commissioner ? 0 : 1]), "exactly one participant, the commissioner, sees the close-and-advance control", () => JSON.stringify(closers));

// only the opened gates are on the board: moneyline, total and futures; spread and parlay-of-spread are shut
const apiBoard = await apiOf(a);
check([...apiBoard.markets.enabled].sort().join() === "future,moneyline,total", "the server reports exactly the three opened gates", () => JSON.stringify(apiBoard.markets));
const shut = await a.page.request.post(`${BASE}/leagues/${leagueId}/betting/quote`, { data: { legs: [{ kind: "spread", game: "1:GB:KC", side: "home" }], stake: 20 } });
check(!shut.ok(), "a spread quote is refused, whatever the screen shows");

// the advancement checkpoint closes the market, in the same transaction
deferBlockJobs(true);
await withLeague(leagueId, async ({ state }) => {
  state.stage = "regularSeason";
  state.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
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

// the pending funds are explained on the screen: which checkpoint settles them, and which window they can fund
const fundsNote = await a.page.getByTestId("bet-funds").innerText().catch(() => "");
check(/settles/i.test(fundsNote) && /no need to watch|never the window|next window/i.test(fundsNote), "the screen explains when pending points settle and which window can use them", () => fundsNote);

// ---- NO-WATCH SETTLEMENT. The checkpoint that leaves weeks 1-4 settles that block's bets and discloses the block to EVERY GM.
// Nobody has watched anything: the decided bets are shown, and their payouts are spendable.
// (so a stake can only be paid for by proceeds that have arrived, each wallet is held at 11 points just before the checkpoint)
await pool.query(`UPDATE points_accounts SET available = 11 WHERE league_id = $1`, [leagueId]);
// DETERMINISTIC FIXTURE: the second GM's open bet on weeks 1-4 is made a WINNER by fixing the saved score of its game(s) (settlement reads the
// league's saved games, so this is exactly the state a real winning game leaves). It does not depend on how the simulated games fell.
const bobUserId = await userId(b);
const bobBets = (await pool.query<{ legs: { kind: string; side?: string; line?: number; game?: { week: number; home: string; away: string } }[] }>(`SELECT legs FROM bets WHERE league_id = $1 AND user_id = $2 AND status = 'open'`, [leagueId, bobUserId])).rows;
check(bobBets.length >= 1, "the second GM has an open bet to settle", () => String(bobBets.length));
await withLeague(leagueId, async ({ state }) => {
  for (const bet of bobBets) {
    for (const leg of bet.legs) {
      if (!leg.game) continue;
      const g = state.games.find((x) => x.phase === "REG" && x.week === leg.game!.week && x.homeTeam === leg.game!.home && x.awayTeam === leg.game!.away);
      if (!g) continue;
      let found = false;
      for (let h = 0; h <= 70 && !found; h++) for (let aw = 0; aw <= 70 && !found; aw++) {
        if (settleGameLeg(leg as never, { homeScore: h, awayScore: aw }) === "won") { g.homeScore = h; g.awayScore = aw; found = true; }
      }
      check(found, "a winning score exists for the bet's leg");
    }
  }
  return { result: null, state: state as LeagueState, events: [] };
});
deferBlockJobs(true);
await withLeague(leagueId, async ({ state }) => {
  state.stage = "tradeDeadline";
  state.seasonSegments = { ends: [4, 9, 13, 18], index: 1 };
  runOrDefer(state, { kind: "block", phase: "REG", from: 5, to: 9 });
  return { result: null, state: state as LeagueState, events: [] };
});
deferBlockJobs(false);
type Shown = { balance: { reserved: number; available: number }; bets: { status: string; returned: number | null; legs: { text: string }[] }[] };
const weeksOf = (x: { legs: { text: string }[] }) => x.legs.map((l) => Number(/week (\d+)/.exec(l.text)?.[1] ?? 99));
let decidedCount = 0;
for (const g of [a, b]) {
  const shown = (await (await g.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as Shown;
  const inBlock1 = shown.bets.filter((x) => Math.max(...weeksOf(x)) <= 4);
  decidedCount += inBlock1.length;
  check(inBlock1.every((x) => ["won", "lost", "push", "void"].includes(x.status)), `${g.name}: bets on the block just left are decided and shown, without having watched a game`, () => JSON.stringify(shown.bets));
  const stillOpen = shown.bets.filter((x) => Math.max(...weeksOf(x)) > 4 && x.legs.every((l) => /week/.test(l.text)));
  check(stillOpen.every((x) => x.status === "open"), `${g.name}: bets on blocks not yet left stay open (no result leaks)`);
  const ledger = Number((await pool.query(`SELECT available FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, await userId(g)])).rows[0].available);
  check(shown.balance.available === ledger, `${g.name}: the balance shown is the ledger's: proceeds are spendable at the checkpoint`, () => `${shown.balance.available} vs ${ledger}`);
}
console.log(`(${decidedCount} bets were in the block just left)`);
await b.page.reload();
await b.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await b.page.waitForTimeout(1500);
const bobScreen = await text(b);
check(/Net on settled bets/i.test(bobScreen), "Bob's screen shows his settled net without his having watched");
const winAfter = (await (await b.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { window: { weeks: [number, number] } | null; draft: { status: string } | null };
check(winAfter.window?.weeks[0] === 10, "the window now open is weeks 10-13: bets on weeks 1-4 could not fund the window that closed at that checkpoint", () => JSON.stringify(winAfter.window));

// ---- STAKING THE PROCEEDS in the window that is open now (weeks 10-13), through the screen.
// Window 3 has a draft of its own: whoever is on the clock and has nothing to stake passes; the one with proceeds selects.
{
  const apis = { a: await apiOf(a), b: await apiOf(b) };
  const richG = b; // the second GM, whose bet was made a winner above
  const poorG = a;
  const richApi = apis.b;
  {
    const poorApi = apis.a;
    check(richApi.balance.available >= 40, "the winner's proceeds arrived: the wallet (held at 11 before the checkpoint) is now enough to stake", () => String(richApi.balance.available));
    if (poorApi.draft?.yourTurn) {
      await poorG.page.reload();
      await poorG.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
      await poorG.page.getByRole("button", { name: /Pass/ }).click();
      await poorG.page.waitForFunction(() => /passed/i.test(document.querySelector('[data-testid="bet-draft"]')?.textContent ?? ""), null, { timeout: 15_000 });
    }
    const richNow = await apiOf(richG);
    check(richNow.draft?.yourTurn === true, "the participant with proceeds is on the clock in the later window", () => JSON.stringify(richNow.draft));
    await richG.page.reload();
    await richG.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
    await richG.page.getByTestId("bet-turn").waitFor();
    await richG.page.locator('[data-testid="bet-offering"] button:not([disabled])').first().click();
    await richG.page.getByLabel("Stake (points)").fill("10");
    await richG.page.getByRole("button", { name: "Get quote" }).click();
    await richG.page.getByText("Total return if it wins").waitFor();
    await richG.page.getByRole("button", { name: "Take this selection" }).click();
    await richG.page.getByText("Bet accepted. Its odds are fixed.").waitFor();
    const after = await apiOf(richG);
    check(after.balance.reserved >= 10 && after.balance.available === richApi.balance.available - 10, "the settled proceeds were staked in the later window: 10 points moved from available to reserved", () => JSON.stringify([richApi.balance, after.balance]));
  }
}

// ---- the season ends. Alice watched all of it; Bob watched none. The rollover seals Bob's future instead of refunding it ----
const bobBefore = (await (await b.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { balance: { reserved: number; available: number } };
await withLeague(leagueId, async ({ state }) => {
  simulateBlock(state, "REG", 10, 18);
  state.stage = "playoffs";
  state.bracket = new MockSimulationService().seedBracket(state);
  simulatePlayoffBlock(state);
  markRevealed(state, aGm, "REG", 18);
  for (const r of ["WC", "DIV", "CONF", "SB"]) markRoundRevealed(state, aGm, r);
  state.stage = "offseasonDepthChart";
  return { result: null, state: state as LeagueState, events: [] };
});
// the stage change above WAS a shared checkpoint: bets posted to the ledger from the saved season. Bob watched none of it.
const bobId = await userId(b);
const bobDb = (await pool.query<{ available: string; reserved: string }>(`SELECT available, reserved FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, bobId])).rows[0]!;
check(Number(bobDb.reserved) === 0, "the checkpoint posted Bob's bet to the ledger: nothing is left reserved");
const bobShown = (await (await b.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { balance: { reserved: number; available: number }; bets: { status: string; returned: number | null }[] };
check(bobShown.balance.reserved === 0 && bobShown.bets.length >= 1 && bobShown.bets.every((x) => ["won", "lost", "push", "void"].includes(x.status)), "the disclosure checkpoint shows Bob his decided bets without his having watched anything", () => JSON.stringify(bobShown));
const champion = (await pool.query<{ c: string | null }>(`SELECT state->'bracket'->>'champion' AS c FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.c;
await withLeague(leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] })); // the real rollover: finalization runs first
const season2 = (await pool.query<{ season: number }>(`SELECT season FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.season;
check(season2 > 0 && !!champion, `the league rolled into season ${season2} (last season's champion: ${champion})`);
await b.page.reload();
await b.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
await b.page.getByRole("tab", { name: /My bets/ }).click();
await b.page.locator(".bet-card").first().waitFor({ timeout: 15_000 });
const afterText = await text(b);
const decided = /won|lost|push|void/i;
check(decided.test(afterText) && !/Reveal my sealed/.test(afterText), "after the rollover Bob's bets read as decided (the season is over), and there is nothing to reveal", () => afterText);
const bobAfter = (await (await b.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { balance: { reserved: number; available: number }; bets: { status: string }[] };
check(bobAfter.balance.reserved === 0 && bobAfter.bets.length >= 1 && bobAfter.bets.every((x) => ["won", "lost", "push", "void"].includes(x.status)), "his balance now equals the ledger", () => JSON.stringify(bobAfter));
await a.page.reload();
await a.page.getByRole("heading", { name: "Betting" }).first().waitFor({ timeout: 60_000 });
const aliceAfter = (await (await a.page.request.get(`${BASE}/leagues/${leagueId}/betting`)).json()) as { bets: { status: string }[] };
check(aliceAfter.bets.every((x) => ["won", "lost", "push", "void"].includes(x.status)), "Alice, who watched the whole season, settled normally at the rollover");
for (const g of [a, b]) check(g.errors.length === 0, `${g.name}: no page errors${g.errors.length ? " " + g.errors.join("; ") : ""}`);

await browser.close();
if (!process.env.KEEP) await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => undefined);
for (const g of [a, b]) await pool.query(`DELETE FROM users WHERE name_folded = $1`, [g.name.toLowerCase()]).catch(() => undefined);
await pool.end();
console.log(failures ? `${failures} FAILED` : "journey passed");
process.exit(failures ? 1 : 0);
