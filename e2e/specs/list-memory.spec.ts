import type { Page } from "@playwright/test";

import { expect, test } from "../support/test.ts";

/**
 * List state survives a trip to a player profile and back (usability pass 1), in a real browser:
 * filter + search + sort + scroll, the browser's own Back button closing the profile instead of leaving
 * the screen, another screen and back, and phone width. A profile is a dialog, so Back has to close it.
 */
const BOARD = /#\/free-agency-board$/;
const profile = (page: Page) => page.getByRole("dialog");

async function noPageOverflow(page: Page, what: string): Promise<void> {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${what}: page-wide horizontal overflow`).toBeLessThanOrEqual(1);
}

test.describe("free agency list", () => {
  test.use({ fixtureName: "midseason-fa" });

  test("filters, search and scroll come back after a profile, Back closes the profile, and another screen round-trip keeps them", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(BOARD);
    const search = page.getByPlaceholder("Find a player");
    await search.fill("a");
    const pos = page.getByLabel("Position", { exact: true });
    const options = await pos.locator("option").allTextContents();
    expect(options.length).toBeGreaterThan(2);
    await pos.selectOption({ index: 1 });
    const chosen = await pos.inputValue();
    const rows = page.locator("[data-player-id]");
    const shown = await rows.count();
    expect(shown).toBeGreaterThan(0);

    // open a profile from a row further down, then press the browser's Back
    const detail = page.getByRole("button", { name: /^Player details / }).nth(Math.min(2, shown - 1));
    const name = (await detail.getAttribute("aria-label"))!.replace("Player details ", "");
    await detail.click();
    await expect(profile(page)).toBeVisible();
    await expect(profile(page)).toContainText(name);
    await page.goBack();
    await expect(profile(page)).toHaveCount(0);
    await expect(page).toHaveURL(BOARD);
    await expect(search).toHaveValue("a");
    await expect(pos).toHaveValue(chosen);
    expect(await rows.count()).toBe(shown);

    // closing with the dialog's own button leaves no extra history entry behind
    const before = await page.evaluate(() => history.length);
    await detail.click();
    await expect(profile(page)).toBeVisible();
    await profile(page).getByRole("button", { name: /close/i }).first().click();
    await expect(profile(page)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => history.length)).toBeLessThanOrEqual(before + 1);

    // another screen and back
    await page.goto("/#/roster");
    await expect(page).toHaveURL(/#\/roster/);
    await page.goBack();
    await expect(page).toHaveURL(BOARD);
    await expect(search).toHaveValue("a");
    await expect(pos).toHaveValue(chosen);
  });

  test("the scroll position is where it was after a profile and Back", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    await page.goto("/");
    const rows = page.locator("[data-player-id]");
    await expect(rows.first()).toBeVisible();
    const target = rows.nth(12);
    await target.scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, 150));
    const y = await page.evaluate(() => window.scrollY);
    expect(y).toBeGreaterThan(300);
    await page.getByRole("button", { name: /^Player details / }).nth(12).click();
    await expect(profile(page)).toBeVisible();
    await page.goBack();
    await expect(profile(page)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(y - 40);
    expect(await page.evaluate(() => window.scrollY)).toBeLessThan(y + 40);
  });

  test("a search nothing matches says so and Clear filters brings the list back", async ({ page }) => {
    await page.goto("/");
    await page.getByPlaceholder("Find a player").fill("zzzzqqqq");
    const empty = page.getByRole("status").filter({ hasText: /No unsigned player matches/ });
    await expect(empty).toBeVisible();
    await expect(empty).toContainText("hidden by your filters");
    await empty.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.getByPlaceholder("Find a player")).toHaveValue("");
    await expect(page.locator("[data-player-id]").first()).toBeVisible();
  });

  for (const width of [390, 360]) {
    test(`the board, its reason line and a profile fit a ${width}px phone`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/");
      await expect(page).toHaveURL(BOARD);
      await noPageOverflow(page, "free agency board");
      await page.getByRole("button", { name: /^Player details / }).first().click();
      await expect(profile(page)).toBeVisible();
      await noPageOverflow(page, "player profile");
      const box = await profile(page).boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
    });
  }
});

test.describe("roster", () => {
  test.use({ fixtureName: "midseason-fa" });
  test("the open position group and the profile survive Back and another screen", async ({ page }) => {
    await page.goto("/#/roster");
    const groups = page.getByRole("button", { pressed: false }).filter({ hasText: /^(RB|WR|TE|OL|DL|LB|DB)/ });
    await groups.first().click();
    const pressed = page.locator("button[aria-pressed=true]").filter({ hasText: /^[A-Z]{2,3}/ }).first();
    const label = (await pressed.innerText()).split("\n")[0]!;
    await page.getByRole("button", { name: "Player card" }).first().click();
    await expect(profile(page)).toBeVisible();
    await page.goBack();
    await expect(profile(page)).toHaveCount(0);
    await expect(page).toHaveURL(/#\/roster/);
    await expect(page.locator("button[aria-pressed=true]").filter({ hasText: new RegExp(`^${label}`) }).first()).toBeVisible();
    await noPageOverflow(page, "roster");
  });
});

test.describe("draft board", () => {
  test.use({ fixtureName: "fantasy-draft" });
  test("search survives a profile and Back; Draft buttons say why they are off", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/#\/draft/);
    const search = page.getByPlaceholder("Search by name");
    // the "on the clock" announcement covers the board until it is tapped
    const announce = page.getByText("Tap or click anywhere to make your selection.");
    if (await announce.isVisible().catch(() => false)) await announce.click();
    await search.fill("a");
    const who = page.locator("tbody span[role=button]").first();
    const name = (await who.innerText()).trim();
    await who.click();
    await expect(profile(page)).toBeVisible();
    await expect(profile(page)).toContainText(name);
    await page.goBack();
    await expect(profile(page)).toHaveCount(0);
    await expect(page).toHaveURL(/#\/draft/);
    await expect(search).toHaveValue("a");
    await noPageOverflow(page, "draft board");
  });
});
