/**
 * Random events through the real lifecycle: the real engine in a real Web Worker, the real stage controls, the real
 * checkpoint roll on stage entry. Nothing here writes an event: the save is only switched to the real engine with events on
 * High (a test-only move, as in browser-engine-app.spec.ts), then the league is played with the buttons a player presses.
 * What is held: a checkpoint is rolled exactly once, on its own entry; its events show on the screen the player lands on;
 * revealing, advancing and reloading never reroll or reapply them.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { buildSimWorker } from "../../scripts/build-sim-worker.ts";
import { editSave, readSavedState } from "../support/idb.ts";
import { newSite, serveEngine } from "../support/sim-engine-site.ts";
import { expect, test } from "../support/test.ts";

let tmp = "";
let dir = "";
test.beforeAll(async () => {
  test.setTimeout(120_000);
  tmp = mkdtempSync(join(tmpdir(), "random-events-lifecycle-"));
  dir = join(tmp, "engine");
  await buildSimWorker(dir);
});
test.afterAll(() => tmp && rmSync(tmp, { recursive: true, force: true }));

const ready = (page: Page) => page.getByRole("button", { name: "Ready for Game Day" });
const cont = (page: Page) => page.getByRole("button", { name: "Continue", exact: true });
const panel = (page: Page) => page.getByRole("dialog", { name: "Random events" });
const shot = (page: Page, name: string) => page.screenshot({ path: join(process.env.E2E_SHOTS ?? tmp, `${name}.png`), fullPage: false });

async function openOnEngine(page: Page, origin: string): Promise<void> {
  await serveEngine(page, origin, newSite(dir));
  await page.goto("/");
  await expect(page).toHaveURL(/#\/(hub|preseason|[a-z-]+)$/);
  await editSave(page, (doc) => {
    doc.state.simEngine = "engine";
    doc.state.config = { ...doc.state.config, eventFrequency: "high" };
  });
  await page.goto("/?engine=browser#/hub");
}

/** Presses Ready for Game Day / Continue until the saved league is in the stage, or fails. */
async function playUntil(page: Page, done: (s: any) => boolean, limit = 40): Promise<any> {
  for (let i = 0; i < limit; i++) {
    const s = await readSavedState<any>(page);
    if (done(s)) return s;
    if (await ready(page).isVisible().catch(() => false)) await ready(page).click();
    else if (await cont(page).isVisible().catch(() => false)) await cont(page).click();
    else await page.waitForTimeout(500);
    await page.waitForTimeout(300);
  }
  throw new Error("the league did not reach the stage");
}

const eventsJson = (s: any, key: string) => JSON.stringify(s.randomEvents?.rolls?.[key]);

async function revealAll(page: Page): Promise<number> {
  // your own team's cards first (they gate the next page), then the rest of the league from its folded list
  const own = panel(page).locator(".rev-list").first().locator(".rev-card");
  const n = await own.count();
  for (let i = 0; i < n; i++) await own.nth(i).click();
  await panel(page).locator(".rev-rest summary").click();
  await panel(page).getByRole("button", { name: "Reveal all" }).click();
  await expect(panel(page).locator(".rev-rest .rev-card[aria-expanded=false]")).toHaveCount(0);
  return n + (await panel(page).locator(".rev-rest .rev-card").count());
}

test.describe("random events through the real lifecycle", () => {
  test.use({ fixtureName: "season-week-9" });

  test("the trade deadline rolls its checkpoint once, shows it, and playing on and reloading never touch it", async ({ page, origin }) => {
    test.setTimeout(240_000);
    await openOnEngine(page, origin);
    const before = await readSavedState<any>(page);
    expect(Object.keys(before.randomEvents?.rolls ?? {}).filter((k) => k.endsWith("|deadline"))).toHaveLength(0);

    const at = await playUntil(page, (s) => s.stage === "tradeDeadline");
    const key = `${at.season}|deadline`;
    expect(Object.keys(at.randomEvents.rolls[key])).toHaveLength(32); // every team rolled, once
    const rolled = eventsJson(at, key);
    const events = Object.values(at.randomEvents.rolls[key]).flatMap((r: any) => r.events);
    expect(events.length).toBeGreaterThan(32); // High: two or more a team

    await page.goto("/?engine=browser#/trade-deadline");
    await expect(panel(page)).toBeVisible();
    const n = await revealAll(page);
    expect(n).toBeGreaterThan(0);
    await expect(panel(page).locator(".rev-effect").first()).toBeVisible();
    await shot(page, "deadline-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, "deadline-phone");
    await page.setViewportSize({ width: 1280, height: 900 });

    // reload: same rolls, byte for byte
    await page.reload();
    await expect(panel(page).or(page.getByRole("button", { name: /Show trade deadline events/ }))).toBeVisible();
    expect(eventsJson(await readSavedState<any>(page), key)).toBe(rolled);

    // moving about the app, and pressing Close and Show, changes nothing either
    await page.goto("/?engine=browser#/hub");
    await page.goto("/?engine=browser#/trade-deadline");
    const reopened = page.getByRole("button", { name: /Show trade deadline events/ });
    if (await reopened.isVisible().catch(() => false)) await reopened.click();
    await expect(panel(page)).toBeVisible();
    const after = await readSavedState<any>(page);
    expect(eventsJson(after, key)).toBe(rolled);
    expect(JSON.stringify(after.randomEvents.ratingMods)).toBe(JSON.stringify(at.randomEvents.ratingMods));
    expect(JSON.stringify(after.randomEvents.capEntries)).toBe(JSON.stringify(at.randomEvents.capEntries));
    expect(Object.keys(after.randomEvents.rolls).filter((k) => k.endsWith("|deadline"))).toHaveLength(1);
  });
});

test.describe("the end of the regular season", () => {
  test.use({ fixtureName: "season-week-17" });

  test("rolls on entering the playoffs and shows on the bracket", async ({ page, origin }) => {
    test.setTimeout(240_000);
    await openOnEngine(page, origin);
    const at = await playUntil(page, (s) => s.stage === "playoffs");
    const key = `${at.season}|season`;
    expect(Object.keys(at.randomEvents.rolls[key])).toHaveLength(32);
    const rolled = eventsJson(at, key);
    await page.goto("/?engine=browser#/bracket");
    await expect(panel(page)).toBeVisible();
    await revealAll(page);
    await shot(page, "season-desktop");
    await page.reload();
    expect(eventsJson(await readSavedState<any>(page), key)).toBe(rolled);
  });
});

test.describe("the end of the preseason", () => {
  test.use({ fixtureName: "preseason" });

  test("rolls when the regular season opens, and the hub shows it before the first game", async ({ page, origin }) => {
    test.setTimeout(300_000);
    await openOnEngine(page, origin);
    const start = await readSavedState<any>(page);
    expect(Object.keys(start.randomEvents?.rolls ?? {})).toHaveLength(0);
    const at = await playUntil(page, (s) => s.stage === "regularSeason", 60);
    const key = `${at.season}|preseason`;
    expect(Object.keys(at.randomEvents.rolls)).toEqual([key]); // only this checkpoint, once
    expect(Object.keys(at.randomEvents.rolls[key])).toHaveLength(32);
    const rolled = eventsJson(at, key);
    expect(at.games.some((g: any) => g.phase === "REG" && g.played)).toBe(false); // nothing of the season has been played yet
    await page.goto("/?engine=browser#/hub");
    await expect(panel(page)).toBeVisible();
    await revealAll(page);
    await shot(page, "preseason-desktop");
    await page.reload();
    expect(eventsJson(await readSavedState<any>(page), key)).toBe(rolled);
    // play the first week: the roll is untouched, and the season's first games carry what the events decided
    await page.goto("/?engine=browser#/hub");
    await ready(page).click();
    await expect(page).toHaveURL(/#\/game-day$/);
    const played = await readSavedState<any>(page);
    expect(eventsJson(played, key)).toBe(rolled);
    expect(Object.keys(played.randomEvents.rolls)).toEqual([key]);
  });
});
