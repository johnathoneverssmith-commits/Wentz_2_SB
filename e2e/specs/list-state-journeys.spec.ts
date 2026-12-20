import type { Page } from "@playwright/test";

import { editSave } from "../support/idb.ts";
import { expect, test } from "../support/test.ts";

/**
 * Remembered list state across screens, leagues and seasons; profile history; broken storage; the draft board
 * and its confirmation on a phone. Everything runs in a real browser against the controlled fixtures.
 */
const BOARD = /#\/free-agency-board$/;
const dialog = (page: Page) => page.getByRole("dialog");
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const memoryKeys = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("list-memory")));

test.describe("free agency board", () => {
  test.use({ fixtureName: "midseason-fa" });

  test("scroll position and filters are restored after leaving for another screen and coming back", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    await page.goto("/");
    await expect(page).toHaveURL(BOARD);
    await page.getByPlaceholder("Find a player").fill("a");
    const rows = page.locator("[data-player-id]");
    await expect(rows.nth(20)).toBeVisible();
    await rows.nth(20).scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, 120));
    await page.waitForTimeout(150);
    const y = await page.evaluate(() => window.scrollY);
    expect(y).toBeGreaterThan(800);
    await page.goto("/#/roster");
    await expect(page).toHaveURL(/#\/roster/);
    await page.goBack();
    await expect(page).toHaveURL(BOARD);
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("a");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(y - 60);
    expect(await page.evaluate(() => window.scrollY)).toBeLessThan(y + 60);
  });

  test("another league and a new season start clean; the original league still has its view", async ({ page }) => {
    await page.goto("/");
    await page.getByPlaceholder("Find a player").fill("b");
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("b");
    expect((await memoryKeys(page)).length).toBeGreaterThan(0);

    // another league (a different seed), same tab and same session storage
    let seed = 0;
    let season = 0;
    await editSave(page, ({ state }) => {
      seed = state.seed ?? 0;
      season = state.season;
      state.seed = (state.seed ?? 0) + 7777;
    });
    await page.reload();
    await expect(page).toHaveURL(BOARD);
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("");

    // back to the first league: its view was kept
    await editSave(page, ({ state }) => {
      state.seed = seed;
    });
    await page.reload();
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("b");

    // the next season of the same league: clean
    await editSave(page, ({ state }) => {
      state.season = season + 1;
    });
    await page.reload();
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("");
  });

  test("profile history: Back closes, Forward reopens, a direct close leaves no extra entry, leaving while open and coming back is predictable", async ({ page }) => {
    await page.goto("/#/roster");
    await page.goto("/#/free-agency-board");
    await expect(page).toHaveURL(BOARD);
    const lengthAtBoard = await page.evaluate(() => history.length);
    const details = page.getByRole("button", { name: /^Player details / }).first();
    const name = (await details.getAttribute("aria-label"))!.replace("Player details ", "");

    await details.click();
    await expect(dialog(page)).toContainText(name);
    await page.goBack();
    await expect(dialog(page)).toHaveCount(0);
    await page.goForward();
    await expect(dialog(page)).toContainText(name);

    // direct close: no extra entry, and Back then leaves the screen as it did before any profile
    await page.getByRole("button", { name: /^Close/ }).first().click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => history.length)).toBe(lengthAtBoard + 1); // the forward entry is still there to reuse
    await page.goBack();
    await expect(page).toHaveURL(/#\/roster/);
    await page.goForward();
    await expect(page).toHaveURL(BOARD);
    await expect(dialog(page)).toHaveCount(0);

    // leave while a profile is open: the other screen shows no profile; Back returns to it open; Escape closes it
    await details.click();
    await expect(dialog(page)).toContainText(name);
    await page.goto("/#/roster");
    await expect(dialog(page)).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(BOARD);
    await expect(dialog(page)).toContainText(name);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(BOARD);
  });

  test("an old profile entry cannot reopen a player in another league", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /^Player details / }).first().click();
    await expect(dialog(page)).toBeVisible();
    await editSave(page, ({ state }) => {
      state.seed = (state.seed ?? 0) + 4242;
    });
    await page.reload(); // the history entry (with its profile) survives a reload
    await expect(page).toHaveURL(BOARD);
    await expect(dialog(page)).toHaveCount(0);
    await page.goBack();
    await page.goForward();
    await expect(dialog(page)).toHaveCount(0);
  });

  test("a close after a reload clears the profile in place instead of walking back out of the app", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /^Player details / }).first().click();
    await expect(dialog(page)).toBeVisible();
    await page.reload();
    await expect(dialog(page)).toBeVisible();
    await page.getByRole("button", { name: /^Close/ }).first().click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(BOARD);
  });
});

test.describe("storage that does not work", () => {
  test.use({ fixtureName: "midseason-fa" });

  test("with sessionStorage throwing, the board still works and remembers within the page", async ({ page }) => {
    await page.addInitScript(() => {
      const boom = () => {
        throw new DOMException("blocked", "SecurityError");
      };
      Object.defineProperty(window, "sessionStorage", { configurable: true, get: boom });
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("/");
    await expect(page).toHaveURL(BOARD);
    await page.getByPlaceholder("Find a player").fill("a");
    await page.getByRole("button", { name: /^Player details / }).first().click();
    await expect(dialog(page)).toBeVisible();
    await page.goBack();
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("a");
    expect(errors).toEqual([]);
  });

  test("malformed stored values are ignored", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      for (const v of ["{not json", "null", "[1]", '{"search":5,"limit":"x","sort":"zzz","pos":{}}']) sessionStorage.setItem("list-memory:v1:junk" + v.length, v);
      // poison every real key the board might read, too
      for (const k of Object.keys(sessionStorage)) if (k.startsWith("list-memory")) sessionStorage.setItem(k, '{"search":5,"limit":"x","sort":"zzz","pos":{},"sortBy":"nope"}');
    });
    await page.getByPlaceholder("Find a player").fill("a");
    await page.reload();
    await page.evaluate(() => {
      for (const k of Object.keys(sessionStorage)) if (k.startsWith("list-memory")) sessionStorage.setItem(k, '{"search":5,"limit":"x","sort":"zzz","pos":{},"sortBy":"nope"}');
    });
    await page.reload();
    await expect(page).toHaveURL(BOARD);
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("");
    await expect(page.locator("[data-player-id]").first()).toBeVisible();
  });
});

test.describe("draft board on a phone", () => {
  test.use({ fixtureName: "fantasy-draft" });
  for (const width of [360, 390]) {
    test(`at ${width}px the board, its profile and the pick confirmation are usable by keyboard and touch`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width, height: 740 });
      await page.goto("/");
      const announce = page.getByText("Tap or click anywhere to make your selection.");
      await expect(announce).toBeVisible();
      await announce.click();
      await expect(announce).toHaveCount(0);
      await expect(page).toHaveURL(/#\/draft/);
      expect(await sideways(page)).toBeLessThanOrEqual(1);

      // profile: fits, its name is not hidden, Back closes it
      const row = page.locator(".draft-avail tbody tr").nth(1);
      const who = row.locator("span[role=button]").first();
      const name = (await who.innerText()).trim();
      await who.click();
      const profile = page.getByRole("dialog", { name });
      await expect(profile).toBeVisible();
      const pb = (await profile.boundingBox())!;
      expect(pb.x).toBeGreaterThanOrEqual(0);
      expect(pb.x + pb.width).toBeLessThanOrEqual(width + 1);
      expect(pb.y).toBeGreaterThanOrEqual(0);
      expect(await page.evaluate(() => !!document.elementFromPoint(innerWidth / 2, 4)?.closest(".modal-scrim"))).toBe(true);
      await page.goBack();
      await expect(profile).toHaveCount(0);

      // the pick confirmation: focus lands on the safe button, Tab loops, the primary action is readable
      const draft = row.getByRole("button", { name: /^Draft / });
      await draft.focus();
      await page.keyboard.press("Enter");
      const confirm = page.getByRole("dialog", { name: /^Draft .*\?$/ });
      await expect(confirm).toBeVisible();
      await expect(confirm.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
      await page.keyboard.press("Tab");
      const primary = confirm.getByRole("button", { name: "Confirm pick", exact: true });
      await expect(primary).toBeFocused();
      const b = (await primary.boundingBox())!;
      expect(b.height).toBeGreaterThanOrEqual(40);
      expect(b.x + b.width).toBeLessThanOrEqual(width + 1);
      expect(b.y + b.height).toBeLessThanOrEqual(740);
      const cb = (await confirm.boundingBox())!;
      expect(cb.x).toBeGreaterThanOrEqual(0);
      expect(cb.x + cb.width).toBeLessThanOrEqual(width + 1);
      expect(await sideways(page)).toBeLessThanOrEqual(1);
      await page.keyboard.press("Escape");
      await expect(confirm).toHaveCount(0);
      await expect(draft).toBeFocused();
    });
  }
});
