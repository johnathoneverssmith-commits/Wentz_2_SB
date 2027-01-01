/**
 * Real-server, real-browser check of commissioner re-admission: separate browser contexts (separate cookie jars)
 * against a running league server and a DISPOSABLE database. No mocked transport. It registers accounts, so it is
 * a local tool and is NOT part of CI.
 *
 *   BASE_URL=http://127.0.0.1:8790 CHROMIUM=/opt/pw-browsers/chromium SHOTS=/tmp/readmit-shots \
 *     node online/dev/readmit-browser-journey.mjs
 *
 * BASE_URL must be a LOOPBACK address (refused otherwise). Start the server on a disposable database with the built
 * UI served from its own origin first (see docs/MULTIPLAYER_RELIABILITY.md, "browser journey").
 * Steps marked [UI] go through the screens; [HTTP] steps are direct requests (negative authorization checks).
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8790";
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) {
  console.error(`refused: BASE_URL must be loopback, got ${BASE}`);
  process.exit(2);
}
const SHOTS = process.env.SHOTS ?? "/tmp/readmit-shots";
mkdirSync(SHOTS, { recursive: true });
const stamp = Date.now() % 1_000_000;
const browser = await chromium.launch({ ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}), args: ["--no-sandbox"] });
let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};

async function gm(name) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", (d) => void d.accept());
  await page.goto(`${BASE}/#/online`);
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Name").fill(`${name}${stamp}`);
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText(`Signed in as ${name}${stamp}`).waitFor();
  return { name: `${name}${stamp}`, context, page, errors };
}
const shot = (g, file) => g.page.screenshot({ path: `${SHOTS}/${file}.png` });
const body = (g) => g.page.locator("body").innerText();

const [c, m, n, p] = [await gm("comm"), await gm("mem"), await gm("nonc"), await gm("pat")];
const LEAGUE = `Readmit ${stamp}`;

// [UI] commissioner creates a 4-human league and takes a team
await c.page.getByText("Start a League").first().click();
await c.page.getByLabel("League name").fill(LEAGUE);
await c.page.getByLabel("League format").selectOption("humansOnly");
await c.page.getByLabel("Human GMs2345678").selectOption("4");
await c.page.getByRole("button", { name: "Create league" }).click();
await c.page.getByText(/Invite code:/).waitFor();
const code = (await c.page.getByText(/Invite code:/).innerText()).match(/Invite code:\s*([A-Z0-9]+)/)[1];
await c.page.getByRole("button", { name: new RegExp(`^(Claim a team in|Open) ${LEAGUE}`) }).first().click();
await c.page.getByRole("button", { name: "Claim Green Bay", exact: true }).click();

async function joinUI(g, team, inviteCode = code) {
  await g.page.goto(`${BASE}/#/online`);
  await g.page.getByText("Join a League").first().click();
  await g.page.getByPlaceholder("ABC12345").fill(inviteCode);
  await g.page.getByRole("button", { name: "Look it up" }).click();
  await g.page.getByRole("button", { name: `Claim ${team}`, exact: true }).click();
  await g.page.waitForTimeout(1500);
}
await joinUI(m, "Kansas City");
await joinUI(n, "Dallas");
await c.page.goto(`${BASE}/#/online`);
await c.page.waitForTimeout(800);
const lid = (await (await c.page.request.get(`${BASE}/leagues`)).json()).leagues.find((l) => l.name === LEAGUE).id;
const gmsOf = async (g) => (await g.page.request.get(`${BASE}/leagues/${lid}/gms`));
check((await m.page.request.get(`${BASE}/leagues/${lid}`)).status() === 200, "[HTTP] M is in the league before removal");
const claimHttp = (g, teamCode, inviteCode) => g.page.request.post(`${BASE}/leagues/${lid}/claim`, { data: { teamCode, inviteCode } });
const readmitHttp = (g, userId) => g.page.request.post(`${BASE}/leagues/${lid}/admin/readmit`, { data: { userId } });
const mId = (await (await m.page.request.get(`${BASE}/auth/me`)).json()).user?.id ?? (await (await m.page.request.get(`${BASE}/auth/me`)).json()).id;

// [UI] commissioner opens the manage panel and opens M's seat (removal)
async function openManage(g) {
  await g.page.goto(`${BASE}/#/online`);
  await g.page.reload(); // a fresh page: the panel is a toggle
  await g.page.getByRole("button", { name: `Manage GMs in ${LEAGUE}` }).click();
  await g.page.getByText(/Hours per turn \(/).waitFor();
}
await openManage(c);
check((await c.page.getByTestId("readmit-removed").count()) === 0, "[UI] before removal: no removed-members block in the panel");
await shot(c, "1-commissioner-panel-before");
await c.page.getByRole("button", { name: new RegExp(`^Open the seat of ${m.name}`) }).click();
await c.page.getByText("KC's seat is open.").waitFor();
await c.page.waitForTimeout(800);
await shot(c, "2-commissioner-panel-after-removal");
const listed = await c.page.getByTestId("readmit-removed").count();
check(listed === 1 && (await c.page.getByTestId("readmit-removed").innerText()).includes(m.name),
  "[UI] right after removal, the panel lists M under removed without reopening it");

// [HTTP]+[UI] M: pulling the league fails; re-claim with the valid invite is refused with the clear message
check((await m.page.request.get(`${BASE}/leagues/${lid}`)).status() >= 400, "[HTTP] M can no longer pull the league");
await m.page.goto(`${BASE}/#/online`);
await m.page.reload();
check(!(await body(m)).includes(LEAGUE), "[UI] M's lobby no longer lists the league");
await joinUI(m, "Kansas City");
const mText = await body(m);
await shot(m, "3-removed-member-refused");
check(/removed you from this league/i.test(mText) && /re-admit/i.test(mText), "[UI] M's re-claim with the valid invite is refused with the clear message");
check((await claimHttp(m, "KC", code)).status() === 403, "[HTTP] the same claim answers 403");

// non-commissioner N: no control; direct POST 403
await openManageDenied(n);
async function openManageDenied(g) {
  await g.page.goto(`${BASE}/#/online`);
  check((await g.page.getByRole("button", { name: `Manage GMs in ${LEAGUE}` }).count()) === 0, "[UI] N (non-commissioner) has no Manage GMs control");
  check((await g.page.getByText("allow back").count()) === 0, "[UI] N sees no 'allow back' control");
}
check((await readmitHttp(n, mId)).status() === 403, "[HTTP] N's direct POST readmit is 403");
check((await readmitHttp(m, mId)).status() === 403, "[HTTP] the removed member cannot readmit themself (403)");
const nGms = await (await gmsOf(n)).json();
check(!(nGms.removed ?? []).length, "[HTTP] N's /gms does not list removed members");

// [UI] commissioner presses allow back
await openManage(c);
await c.page.getByRole("button", { name: `Allow ${m.name} back into the league` }).click();
await c.page.getByText(/may rejoin with the invite code/).waitFor();
await c.page.waitForTimeout(800);
await shot(c, "4-commissioner-panel-after-allow-back");
const afterTxt = await c.page.getByTestId("readmit-removed").innerText();
check(/allowed back/.test(afterTxt) && (await c.page.getByRole("button", { name: `Allow ${m.name} back into the league` }).isDisabled()), "[UI] after allow back: success note shown, M marked 'allowed back', button disabled");

// restrictions remain: wrong invite; seat taken
check((await claimHttp(m, "KC", "ZZZZZZZZ")).status() === 403, "[HTTP] re-admitted M with a WRONG invite is refused (403)");
await joinUI(p, "Kansas City"); // P takes M's old seat
const pClaim = await (await p.page.request.get(`${BASE}/leagues`)).json();
check(pClaim.leagues.some((l) => l.id === lid), "[UI] P (never in the league) claimed the vacated seat");
const taken = await claimHttp(m, "KC", code);
check(taken.status() === 409, `[HTTP] re-admitted M claiming a seat someone else holds -> 409 (got ${taken.status()})`);
const mStillBarred = await (await m.page.request.get(`${BASE}/leagues/${lid}`)).status();
check(mStillBarred >= 400, "[HTTP] a refused claim leaves M outside the league");
// a second claim of a different team uses the remaining open seat
await joinUI(m, "Philadelphia");
check((await m.page.request.get(`${BASE}/leagues/${lid}`)).status() === 200, "[UI] M re-claims (valid invite, open seat) and is back in the league");
await m.page.goto(`${BASE}/#/online`);
await m.page.waitForTimeout(800);
check((await body(m)).includes("Philadelphia"), "[UI] M sees the new team");
check((await readmitHttp(c, mId)).status() === 404, "[HTTP] the exit row was cleared by the claim: a second readmit is 404");
await openManage(c);
await shot(c, "5-commissioner-panel-after-reclaim");
check((await c.page.getByTestId("readmit-removed").count()) === 0 || !(await c.page.getByTestId("readmit-removed").innerText()).includes(m.name), "[UI] M is gone from the removed list after re-claiming");

// voluntary departure: N leaves, rejoins with only the invite; readmit does not apply
await n.page.goto(`${BASE}/#/online`);
await n.page.getByRole("button", { name: `Leave ${LEAGUE}` }).click();
await n.page.waitForTimeout(1200);
const nId = (await (await n.page.request.get(`${BASE}/auth/me`)).json()).user?.id ?? (await (await n.page.request.get(`${BASE}/auth/me`)).json()).id;
check((await n.page.request.get(`${BASE}/leagues/${lid}`)).status() >= 400, "[UI] N left voluntarily");
check((await readmitHttp(c, nId)).status() === 404, "[HTTP] readmit does not apply to someone who left voluntarily (404)");
check(!(await (await gmsOf(c)).json()).removed.some((r) => r.userId === nId), "[HTTP] a voluntary leaver is not listed as removed");
await joinUI(n, "Dallas");
check((await n.page.request.get(`${BASE}/leagues/${lid}`)).status() === 200, "[UI] N rejoins with just the invite code");

for (const g of [c, m, n, p]) check(g.errors.length === 0, `${g.name}: no uncaught page errors${g.errors.length ? " " + g.errors[0] : ""}`);
console.log(`screenshots: ${SHOTS}`);
await browser.close();
console.log(failures === 0 ? "READMIT JOURNEY OK" : `READMIT JOURNEY FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
