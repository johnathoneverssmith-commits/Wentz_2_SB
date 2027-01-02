import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

import { readSavedState } from "../support/idb.ts";
import { expect, test, SAVE_KEY } from "../support/test.ts";

/**
 * The offseason coaching market screen (`/coaching` in stage `coachingHiring`): the free agency board's controls
 * (search, role filter, sorting, comparison, expandable rows), the units and staff beside the market, a real hire,
 * the staff's options, and phone widths. Screenshots go to SHOTS_DIR when set.
 */
const SHOTS = process.env.SHOTS_DIR ?? "";

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}

async function read(page: Page) {
  const s = await readSavedState(page, SAVE_KEY);
  const me: string = s.gms.find((g: any) => g.id === s.viewerGmId).teamCode;
  const h = s.coachingMarket.hiring;
  return {
    stage: s.stage as string,
    me,
    mine: h.moves.filter((m: any) => m.team === me) as Array<{ kind: string; coachId?: string; by?: string }>,
    staff: Object.values(s.coaches as Record<string, any>).filter((c) => c.team === me),
  };
}

const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const rows = (page: Page) => page.locator("[data-coach-id]");

test.describe("coaching market", () => {
  test.use({ fixtureName: "coaching-market" });

  test.beforeEach(async ({ page }) => {
    await page.goto("/#/coaching");
    await expect(page.getByRole("heading", { name: /^Coaching Market/ })).toBeVisible();
  });

  test("search, role filter, sort, expand and compare; the staff and units sit beside the market", async ({ page, consoleErrors }) => {
    await shot(page, "market-desktop");
    await expect(page.getByText("It's your turn.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Your staff" })).toContainText("HC");
    await expect(page.getByRole("region", { name: "Your units" })).toContainText("Quarterback");
    const all = await rows(page).count();

    await page.getByRole("combobox", { name: "Role" }).selectOption("position");
    const position = await rows(page).count();
    expect(position).toBeLessThan(all);
    await expect(rows(page).locator(".ppos").filter({ hasText: /^(HC|OC|DC)$/ })).toHaveCount(0);
    await page.getByRole("combobox", { name: "Role" }).selectOption("OC");
    await expect(rows(page).first().locator(".ppos")).toHaveText("OC");

    const name = (await rows(page).first().locator(".pname").evaluate((el) => el.firstChild!.textContent))!;
    await page.getByRole("searchbox", { name: /Search coaches/ }).fill(name);
    await expect(rows(page)).toHaveCount(1);
    await page.getByRole("searchbox", { name: /Search coaches/ }).fill("zzzz");
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole("button", { name: /Clear/ }).click();
    await expect(rows(page)).toHaveCount(all);

    await page.getByRole("combobox", { name: /Sort board/ }).selectOption("name");
    const names = await rows(page).locator(".pname").evaluateAll((els) => els.map((el) => el.firstChild!.textContent!));
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));

    const details = page.getByRole("button", { name: /^Coach details / }).first();
    await details.click();
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await expect(rows(page).first().locator(".coach-detail")).toBeVisible();

    await page.getByRole("button", { name: /^Compare / }).first().click();
    await page.getByRole("button", { name: /^Compare / }).first().click();
    await expect(page.getByRole("button", { name: /^Compare / }).first()).toBeDisabled();
    await expect(page.locator(".decision-comparison article")).toHaveCount(2);
    await shot(page, "market-compare-expanded");
    for (const tab of ["Current Staff", "Roster Needs", /^Injuries/, /^Hires/]) {
      await page.getByRole("tab", { name: tab }).click();
    }
    await expect(page.getByRole("tab", { name: /^Hires/ })).toHaveAttribute("aria-selected", "true");
    expect(consoleErrors).toEqual([]);
  });

  test("a hire is confirmed in the side panel, uses the turn, and backing out spends nothing", async ({ page }) => {
    const before = await read(page);
    const hire = page.getByRole("button", { name: /^(Hire|Replace with) / }).first();
    await hire.click();
    const panel = page.getByRole("region", { name: /^Hire / });
    await expect(panel).toContainText("is let go");
    await shot(page, "market-hire-panel");
    await panel.getByRole("button", { name: "Cancel" }).click();
    await expect(panel).toHaveCount(0);
    expect((await read(page)).mine).toHaveLength(before.mine.length);

    const id = await rows(page).first().getAttribute("data-coach-id");
    await hire.click();
    await panel.getByRole("button", { name: /^(Replace .* \(uses your turn\)|Hire as )/ }).click();
    await expect.poll(async () => (await read(page)).mine.length).toBe(before.mine.length + 1);
    const after = await read(page);
    expect(after.mine.at(-1)).toMatchObject({ kind: "hire", coachId: id });
    expect(after.staff.some((c) => c.id === id)).toBe(true);
    expect(after.staff).toHaveLength(before.staff.length);
  });

  test("the staff shows its options or says no hire, and does nothing until a yes", async ({ page }) => {
    const before = await read(page);
    await page.getByRole("button", { name: "Let my staff take this turn" }).click();
    const card = page.getByRole("group", { name: "Your staff's plan" });
    await expect(card).toBeVisible();
    await shot(page, "market-staff-options");
    await card.getByRole("button", { name: /^(None of these|No thanks)$/ }).click();
    expect((await read(page)).mine).toHaveLength(before.mine.length);

    await page.getByRole("button", { name: "Let my staff take this turn" }).click();
    const options = card.getByRole("listitem");
    const count = await options.count();
    expect(count).toBeLessThanOrEqual(3);
    if (count) await options.first().getByRole("button").click();
    else await card.getByRole("button", { name: "Pass", exact: true }).click();
    await expect.poll(async () => (await read(page)).mine.length).toBe(before.mine.length + 1);
    expect((await read(page)).mine.at(-1)!.kind).toBe(count ? "hire" : "pass");
  });

  for (const width of [390, 320]) {
    test(`fits a ${width}px phone`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, `market-${width}`);
      await page.getByRole("button", { name: /^Coach details / }).first().click();
      expect(await noSidewaysScroll(page)).toBe(true);
      await page.getByRole("button", { name: /^(Hire|Replace with) / }).first().click();
      await expect(page.getByRole("region", { name: /^Hire / })).toBeVisible();
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, `market-hire-${width}`);
      await page.getByRole("region", { name: /^Hire / }).getByRole("button", { name: "Cancel" }).click();
      for (const tab of ["Current Staff", "Roster Needs"]) {
        await page.getByRole("tab", { name: tab }).click();
        expect(await noSidewaysScroll(page), tab).toBe(true);
        await shot(page, `market-${width}-${tab.split(" ")[0]}`);
      }
    });
  }
});
