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

test.describe("weekly hub: the stakes", () => {
  test.use({ fixtureName: "season-week-9" });
  test("come before the week's action, once, and the overview keeps its tip", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/hub");
    const stakes = page.getByRole("region", { name: "What each GM has riding on this" });
    await expect(stakes).toHaveCount(1);
    await expect(stakes).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Ready for Game Day" })).toBeInViewport({ ratio: 1 });
    expect((await stakes.boundingBox())!.y).toBeLessThan((await page.locator(".hub-command").boundingBox())!.y);
    await page.getByRole("tab", { name: "Overview", exact: true }).click();
    await expect(page.locator(".stakes-tip:visible")).toHaveCount(1);
    await expect(page.getByText("What’s at stake")).toHaveCount(1);
  });

  test("a league of many GMs shows yours first and keeps the rest one press away", async ({ page }) => {
    await page.goto("/#/hub");
    await expect(page.locator(".hub-stakes")).toBeVisible();
    const mine = await readSavedState<any>(page).then((s) => s.gms.find((g: any) => g.id === s.viewerGmId).teamCode as string);
    await editSave(page, (doc) => {
      const s = doc.state;
      const me = s.gms.find((g: any) => g.id === s.viewerGmId);
      const others = Object.keys(s.teams).filter((c) => c !== me.teamCode).slice(0, 5);
      s.gms = [...others.map((teamCode, i) => ({ ...me, id: `gm_extra_${i}`, name: `Extra ${i}`, teamCode })), me];
    });
    await page.goto("/#/hub");
    await page.reload();
    const rows = page.locator(".hub-stakes .stakes-row");
    await expect(rows).toHaveCount(6);
    await expect(rows.first()).toContainText("(you)");
    await expect(rows.first()).toContainText(mine);
    await expect(rows.nth(5)).toBeHidden();
    await page.getByText("4 more GMs").click();
    await expect(rows.nth(5)).toBeVisible();
  });
});

test.describe("franchise draft: comparing two players", () => {
  test.use({ fixtureName: "fantasy-draft" });
  for (const size of SIZES) {
    test(`shows public figures only, and picks nobody, at ${size.width}px`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto("/");
      await page.getByRole("dialog").filter({ hasText: "on the clock" }).click();
      const rows = page.locator(".draft-avail tbody tr");
      const ids = [(await rows.nth(0).getAttribute("data-player-id"))!, (await rows.nth(2).getAttribute("data-player-id"))!];
      await editSave(page, (doc) => { for (const id of ids) doc.state.players[id].potential = 98765432; });
      await page.reload();
      await page.getByRole("dialog").filter({ hasText: "on the clock" }).click();
      const before = await readSavedState<any>(page);
      for (const id of ids) await page.locator(`.draft-avail tr[data-player-id="${id}"]`).getByRole("button", { name: /^Compare / }).click();
      const cards = page.locator(".decision-comparison article");
      await expect(cards).toHaveCount(2);
      for (const [i, id] of ids.entries()) {
        await expect(cards.nth(i)).toContainText(before.players[id].name);
        await expect(cards.nth(i)).toContainText(String(before.players[id].overall));
      }
      await expect(page.locator("main")).not.toContainText("98765432");
      expect(await noSideways(page), "two players compared still fit the screen").toBe(true);
      // two at most, and clearing gives the choice back
      await expect(rows.nth(1).getByRole("button", { name: /^Compare / })).toBeDisabled();
      await page.getByRole("button", { name: "Clear comparison" }).click();
      await expect(cards).toHaveCount(0);
      expect((await readSavedState<any>(page)).draft).toEqual(before.draft);
      // the dossier is still explained beside it
      await expect(page.getByRole("heading", { name: "Scouting dossier" })).toBeVisible();
      expect(await noSideways(page)).toBe(true);
    });
  }
});
