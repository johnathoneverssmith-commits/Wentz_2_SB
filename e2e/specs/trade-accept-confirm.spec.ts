import type { Page } from "@playwright/test";

import { editSave, readSavedState } from "../support/idb.ts";
import { expect, SAVE_KEY, test } from "../support/test.ts";

/**
 * The accept-trade dialog, in a real browser, against a deterministic incoming offer. The fixture is the
 * trade-deadline save with one doctored line: an offer from another team, for one of ours, waiting on our answer
 * (`editSave`, the same helper the durability specs use). Nothing else is touched.
 *
 * The other site that used to ask (Trade History, /trade) can never reach the dialog: that screen is read-only
 * (`tradingClosed = true`), so its Accept button is always disabled. This spec pins that too.
 */
const saved = (page: Page) => readSavedState(page, SAVE_KEY);
const OFFER_ID = "e2e-incoming";

async function plantOffer(page: Page): Promise<{ mine: string; theirs: string; me: string; other: string }> {
  await page.goto("/");
  let out!: { mine: string; theirs: string; me: string; other: string };
  await editSave(page, ({ state }) => {
    const me: string = state.gms.find((g: any) => g.id === state.viewerGmId).teamCode;
    const roster = (team: string) =>
      Object.values<any>(state.players)
        .filter((p) => p.nfl_team === team && !p.retired && !p.free_agent && p.contract)
        .sort((a, b) => b.overall - a.overall || a.id.localeCompare(b.id));
    const other: string = state.tradeDeadline.order.find((c: string) => c !== me);
    const mine = roster(me)[3]!;
    const theirs = roster(other)[3]!;
    state.tradeDeadline.active = {
      id: OFFER_ID,
      fromTeam: other,
      toTeam: me,
      fromAssets: [{ kind: "player", playerId: theirs.id }],
      toAssets: [{ kind: "player", playerId: mine.id }],
      awaiting: "recipient",
      modified: false,
      round: state.tradeDeadline.round,
    };
    state.tradeDeadline.done = false;
    out = { mine: mine.name, theirs: theirs.name, me, other };
    (out as any).mineId = mine.id;
    (out as any).theirsId = theirs.id;
  });
  await page.reload();
  await page.goto("/#/trade-deadline");
  return out;
}

test.describe("deadline room: accepting an incoming offer", () => {
  test.use({ fixtureName: "trade-deadline" });

  test("lists both packages and the cap consequence; Escape and Keep negotiating change nothing; focus stays inside and returns", async ({ page }) => {
    const o = await plantOffer(page);
    const before = await saved(page);
    const accept = page.getByRole("button", { name: "Accept", exact: true });
    await accept.click();
    const dialog = page.getByRole("alertdialog", { name: "Accept this trade?" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("region", { name: "You send" })).toContainText(o.mine);
    await expect(dialog.getByRole("region", { name: "You get" })).toContainText(o.theirs);
    await expect(dialog).toContainText(/This year.s cap hits: you send \$[\d.]+M, you take on \$[\d.]+M/);
    await expect(dialog).toContainText(/value chart/);
    await expect(dialog).toContainText("can’t be undone");

    // the safe button has focus first; Tab and Shift+Tab never leave the dialog
    const keep = dialog.getByRole("button", { name: "Keep negotiating" });
    const go = dialog.getByRole("button", { name: "Accept trade" });
    await expect(keep).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(go).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(keep).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(go).toBeFocused();

    // Escape closes it, changes nothing, and focus goes back to the button that opened it
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(accept).toBeFocused();
    expect((await saved(page)).tradeDeadline).toEqual(before.tradeDeadline);

    // so does Keep negotiating, and clicking the scrim
    await accept.click();
    await dialog.getByRole("button", { name: "Keep negotiating" }).click();
    await expect(dialog).toHaveCount(0);
    await accept.click();
    await page.mouse.click(5, 5);
    await expect(dialog).toHaveCount(0);
    expect((await saved(page)).tradeDeadline).toEqual(before.tradeDeadline);
  });

  test("Accept trade submits exactly once, even when pressed twice quickly", async ({ page }) => {
    const o = (await plantOffer(page)) as Awaited<ReturnType<typeof plantOffer>> & { mineId: string; theirsId: string };
    await page.getByRole("button", { name: "Accept", exact: true }).click();
    const go = page.getByRole("alertdialog", { name: "Accept this trade?" }).getByRole("button", { name: "Accept trade" });
    await go.dblclick().catch(() => {});
    await expect.poll(async () => (await saved(page)).players[o.mineId].nfl_team).toBe(o.other);
    const after = await saved(page);
    expect(after.players[o.theirsId].nfl_team).toBe(o.me);
    const made = after.tradeDeadline.resolved.filter((r: any) => r.outcome === "accepted" && r.toAssets.some((a: any) => a.playerId === o.mineId));
    expect(made).toHaveLength(1);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.reload();
    const reloaded = await saved(page);
    expect(reloaded.tradeDeadline.resolved.filter((r: any) => r.outcome === "accepted" && r.toAssets.some((a: any) => a.playerId === o.mineId))).toHaveLength(1);
  });

  for (const width of [360, 390]) {
    test(`at ${width}px the dialog fits, its primary action is readable, and the page does not scroll sideways`, async ({ page }) => {
      await page.setViewportSize({ width, height: 740 });
      await plantOffer(page);
      await page.getByRole("button", { name: "Accept", exact: true }).click();
      const dialog = page.getByRole("alertdialog", { name: "Accept this trade?" });
      await expect(dialog).toBeVisible();
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
      expect(box.y).toBeGreaterThanOrEqual(0);
      const go = dialog.getByRole("button", { name: "Accept trade" });
      await go.scrollIntoViewIfNeeded();
      const g = (await go.boundingBox())!;
      expect(g.height).toBeGreaterThanOrEqual(40);
      expect(g.x + g.width).toBeLessThanOrEqual(width + 1);
      expect(g.y + g.height).toBeLessThanOrEqual(740);
      const fg = await go.evaluate((n) => getComputedStyle(n).fontSize);
      expect(parseFloat(fg)).toBeGreaterThanOrEqual(13);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      // the floating tabs and the top bar are out of the way of the dialog
      const top = await page.evaluate(() => {
        const el = document.elementFromPoint(innerWidth / 2, 4);
        return !!el?.closest(".modal-scrim");
      });
      expect(top).toBe(true);
    });
  }
});

test.describe("Trade History: the old second site", () => {
  test.use({ fixtureName: "trade-deadline" });
  test("an offered trade can be read but Accept is disabled, so no dialog can open", async ({ page }) => {
    await page.goto("/");
    await editSave(page, ({ state }) => {
      const me: string = state.gms.find((g: any) => g.id === state.viewerGmId).teamCode;
      const other: string = state.tradeDeadline.order.find((c: string) => c !== me);
      const mine = Object.values<any>(state.players).find((p) => p.nfl_team === me && p.contract)!;
      const theirs = Object.values<any>(state.players).find((p) => p.nfl_team === other && p.contract)!;
      state.trades.push({
        id: "e2e-history-offer",
        fromTeam: other,
        toTeam: me,
        fromAssets: [{ kind: "player", playerId: theirs.id }],
        toAssets: [{ kind: "player", playerId: mine.id }],
        aiValueDelta: 0,
        aiAcceptLikelihood: 0.5,
        status: "offered",
      });
    });
    await page.reload();
    await page.goto("/#/trade");
    const accept = page.getByRole("button", { name: "Accept", exact: true });
    await expect(accept).toBeVisible();
    await expect(accept).toBeDisabled();
    await accept.click({ force: true }).catch(() => {});
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  });
});
