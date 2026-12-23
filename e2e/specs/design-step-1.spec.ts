import type { Page } from "@playwright/test";

import { expect, test } from "../support/test.ts";
import { editSave, readSavedState } from "../support/idb.ts";

/** The five approved presentation changes: Save on the game plan, comparing in the franchise draft, the stakes on the hub, no spoilers on Game Day, and the draft board on a phone. */
const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }];
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.describe("game plan: Save stays in reach", () => {
  test.use({ fixtureName: "season-week-9" });
  for (const size of SIZES) {
    test(`from the first dial to the last at ${size.width}px, covering neither the last dial nor the page's bottom bar`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto("/#/game-plan");
      const save = page.getByRole("button", { name: "Save plan", exact: true });
      const dials = page.locator(".gdy-plan input[type=range]");
      await expect(dials.first()).toBeVisible();
      const count = await dials.count();
      expect(count).toBeGreaterThan(10);
      const passRate = Number(await dials.first().inputValue());
      for (const i of [0, Math.floor(count / 2), count - 1]) {
        await dials.nth(i).focus();
        await dials.nth(i).press("ArrowRight");
        await expect(save).toBeInViewport({ ratio: 1 });
        const [bar, dial] = [(await page.locator(".gdy-savebar").boundingBox())!, (await dials.nth(i).boundingBox())!];
        expect(dial.y + dial.height, `dial ${i} is above the Save bar`).toBeLessThanOrEqual(bar.y + 1);
        // nothing else is on top of the button (on a phone the shell's own bar sits along the bottom)
        expect(await save.evaluate((el) => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); })).toBe(true);
      }
      expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      // saved from the middle of the page, and said so there
      await dials.nth(3).focus();
      await save.click();
      await expect(page.locator(".gdy-savebar")).toContainText("Saved.");
      const s = await readSavedState<any>(page);
      expect(s.gamePlans[s.gms.find((g: any) => g.id === s.viewerGmId).teamCode].passRate).toBe(passRate + 1);
      // and it doesn't still say so once the dials are put back
      await page.getByRole("button", { name: "Reset to standard" }).click();
      await expect(page.locator(".gdy-savebar")).not.toContainText("Saved.");
      await expect(save).toBeEnabled();
      expect(await noSideways(page)).toBe(true);
    });
  }
});
