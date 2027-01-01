import type { Locator, Page } from "@playwright/test";

import { controlledLeague } from "../support/controlled-league.ts";
import { editSave, readSavedState } from "../support/idb.ts";
import { expect, SAVE_KEY, test } from "../support/test.ts";

/**
 * Presentation defects measured in a live phone (and desktop) viewport: things a full-page screenshot hides, because
 * they are about what is painted over what, and what a finger can reach.
 */
const PHONES = [390, 320] as const;

/** WCAG contrast of an element's text against the first opaque background behind it. */
const contrast = (el: Locator) =>
  el.evaluate((node) => {
    // the canvas resolves any CSS colour (rgb, color-mix's color(srgb ...)) to bytes
    const cx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgba = (c: string) => {
      cx.clearRect(0, 0, 1, 1);
      cx.fillStyle = c;
      cx.fillRect(0, 0, 1, 1);
      return [...cx.getImageData(0, 0, 1, 1).data];
    };
    const layers: number[][] = [];
    for (let n: Element | null = node; n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c[3]! > 0) layers.push(c);
      if (c[3] === 255) break;
    }
    let bg = [255, 255, 255];
    for (const c of layers.reverse()) bg = [0, 1, 2].map((i) => (c[i]! * c[3]! + bg[i]! * (255 - c[3]!)) / 255);
    const lum = (c: number[]) => {
      const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
    };
    const [a, b] = [lum(rgba(getComputedStyle(node).color)), lum(bg)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });

/** Whether a tap in the middle of the element lands on it. */
const tappable = (el: Locator) =>
  el.evaluate((n) => {
    const r = n.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && n.contains(hit);
  });

const dismissClock = (page: Page) => page.getByRole("dialog").filter({ hasText: "on the clock" }).click();

test.describe("phone: the top and bottom bars", () => {
  test.use({ fixtureName: "fantasy-draft" });
  for (const width of PHONES) {
    test(`at ${width}px the two help buttons are one solid bar, the page's end clears it, and the top bar is one row`, async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      await page.goto("/#/draft");
      await dismissClock(page);
      const how = (await page.getByRole("button", { name: "Methodology" }).boundingBox())!;
      const units = (await page.getByRole("button", { name: "Unit Grades" }).boundingBox())!;
      const bar = (await page.locator(".dock-bar").boundingBox())!;
      expect([Math.round(bar.x), Math.round(bar.width), Math.round(bar.y + bar.height)]).toEqual([0, width, 700]);
      expect(await page.locator(".dock-bar").evaluate((n) => getComputedStyle(n).backgroundColor)).toMatch(/^rgb\(/); // opaque
      for (const b of [how, units]) {
        expect(b.height).toBeGreaterThanOrEqual(44);
        expect(b.y).toBeGreaterThanOrEqual(bar.y);
      }
      expect(how.x + how.width).toBeLessThanOrEqual(units.x);
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      const end = await page.locator(".app-main .gd-page").evaluate((n) => n.getBoundingClientRect().bottom);
      expect(end).toBeLessThanOrEqual(bar.y);
      // 111px before: the off-screen backup buttons stacked and doubled it
      expect((await page.getByRole("navigation", { name: "Main" }).boundingBox())!.height).toBeLessThanOrEqual(64);
    });

    test(`at ${width}px Unit Grades can be closed by touch`, async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      await page.goto("/#/draft");
      await dismissClock(page);
      await page.getByRole("button", { name: "Unit Grades" }).click();
      const close = page.getByRole("button", { name: "Close unit grades" });
      await expect(close).toBeVisible();
      expect(await tappable(close), "the sticky top bar must not cover Close").toBe(true);
      await close.click();
      await expect(close).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Unit Grades" })).toBeFocused();
    });
  }

  test("on a desktop the buttons still float at their own edges", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/draft");
    await dismissClock(page);
    expect(await page.locator(".how-tab").evaluate((n) => getComputedStyle(n).writingMode)).toBe("vertical-rl");
    expect(await page.locator(".unitgrades-dock").evaluate((n) => getComputedStyle(n).position)).toBe("fixed");
  });
});

test.describe("scouting dossier", () => {
  test.use({ fixtureName: "fantasy-draft" });
  for (const width of [1440, 390] as const) {
    test(`every kind of text on it is at least 4.5:1 at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#/draft");
      await dismissClock(page);
      await page.locator(".draft-avail tbody tr").first().locator("[role=button]").first().click();
      const d = page.getByRole("dialog");
      await expect(d.getByRole("table")).toBeVisible();
      for (const sel of [".dossier-id p", ".dossier-facts dt", ".dossier-table caption", ".dossier-table thead th", ".dossier-table tbody th", ".dossier-table td.up", ".dossier-note"]) {
        expect(await contrast(d.locator(sel).first()), sel).toBeGreaterThanOrEqual(4.5);
      }
      const box = (await d.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
    });
  }
});

test.describe("confirm dialogs keep their text off the border", () => {
  test.use({ fixtureName: "trade-deadline" });
  const insets = (dialog: Locator, inner: string) =>
    dialog.evaluate((d, sel) => {
      const o = d.getBoundingClientRect();
      return Array.from(d.querySelectorAll(sel)).map((n) => {
        const r = n.getBoundingClientRect();
        return Math.min(r.left - o.left, o.right - r.right, o.bottom - r.bottom);
      });
    }, inner);

  test("trade: padded, and in a short window every player can be scrolled to while the buttons stay put", async ({ page }) => {
    await page.goto("/");
    await editSave(page, ({ state }) => {
      const me: string = state.gms.find((g: any) => g.id === state.viewerGmId).teamCode;
      const other: string = state.tradeDeadline.order.find((c: string) => c !== me);
      const four = (team: string) =>
        Object.values<any>(state.players).filter((p) => p.nfl_team === team && !p.retired && !p.free_agent && p.contract)
          .sort((a, b) => b.overall - a.overall || a.id.localeCompare(b.id)).slice(3, 7).map((p) => ({ kind: "player", playerId: p.id }));
      state.tradeDeadline.active = { id: "e2e-pad", fromTeam: other, toTeam: me, fromAssets: four(other), toAssets: four(me), awaiting: "recipient", modified: false, round: state.tradeDeadline.round };
      state.tradeDeadline.done = false;
    });
    await page.setViewportSize({ width: 844, height: 390 });
    await page.reload();
    await page.goto("/#/trade-deadline");
    await page.getByRole("button", { name: "Accept", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "Accept this trade?" });
    await expect(dialog).toBeVisible();
    for (const px of await insets(dialog, ".tac-actions button")) expect(px).toBeGreaterThanOrEqual(12);
    const card = (await dialog.boundingBox())!;
    const send = (await dialog.getByRole("heading", { name: "You send" }).boundingBox())!;
    expect(send.x - card.x).toBeGreaterThanOrEqual(12);
    expect(send.y, "the first heading starts in view").toBeGreaterThan(card.y);
    // the body, not the clipped card, is what scrolls
    expect(await dialog.evaluate((n) => n.scrollHeight - n.clientHeight)).toBeLessThanOrEqual(1);
    await dialog.locator(".tac-body").evaluate((n) => n.scrollTo(0, n.scrollHeight));
    await expect(dialog.getByText("Once accepted it can’t be undone.")).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole("button", { name: "Accept trade" })).toBeInViewport({ ratio: 1 });
  });

  test("new solo dynasty: padded", async ({ page }) => {
    await page.goto("/#/roster");
    await page.getByRole("button", { name: "New solo dynasty" }).click();
    const dialog = page.getByRole("alertdialog");
    for (const px of await insets(dialog, "#new-dynasty-body p, #new-dynasty-body button")) expect(px).toBeGreaterThanOrEqual(12);
  });
});

test.describe("shell notices", () => {
  test.use({ fixtureName: "season-week-9" });
  test("a notice outside the page is readable on it", async ({ page }) => {
    await page.goto("/#/hub");
    const notice = page.getByTestId("mock-mode");
    await expect(notice).toBeVisible();
    expect(await contrast(notice)).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(notice.locator("strong"))).toBeGreaterThanOrEqual(4.5);
  });
});

test.describe("roster on a phone: the player card and back", () => {
  test.use({ fixtureName: "season-week-9" });
  const openSecond = async (page: Page) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/hub");
    await expect(page.locator(".gd-page")).toBeVisible();
    await page.goto("/#/roster");
    await page.getByRole("group", { name: "Position group", exact: true }).getByRole("button", { name: "WR", exact: true }).click();
    const row = page.locator(".roster-list .prow").nth(1);
    await row.scrollIntoViewIfNeeded();
    const y = await page.evaluate(() => scrollY);
    await row.click();
    const card = page.getByRole("complementary", { name: "Selected player" });
    await expect(card).toBeFocused();
    return { row, card, y };
  };

  test("the card opens clear of the top bar, and the browser's Back returns to the same row", async ({ page }) => {
    const { row, card, y } = await openSecond(page);
    const rail = (await page.getByRole("navigation", { name: "Main" }).boundingBox())!;
    await expect.poll(async () => (await card.boundingBox())!.y).toBeLessThan(200);
    expect((await card.boundingBox())!.y).toBeGreaterThanOrEqual(rail.height);
    await page.goBack();
    await expect(page).toHaveURL(/#\/roster$/);
    await expect(row).toBeFocused();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(y);
    // one more Back leaves the screen, as before
    await page.goBack();
    await expect(page).toHaveURL(/#\/hub$/);
  });

  test("so does the card's own button; the player card dialog still takes one Back of its own", async ({ page }) => {
    const { row, card, y } = await openSecond(page);
    await card.getByRole("button", { name: "Player card", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await card.getByRole("button", { name: "Back to the list" }).click();
    await expect(row).toBeFocused();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(y);
  });
});

test.describe("roster lock wording", () => {
  test.use({ fixtureName: "season-week-9" });
  test("online, the roster and coaching screens name the checkpoint that really unlocks them", async ({ page, origin }) => {
    await page.goto("/");
    const state = await readSavedState(page, SAVE_KEY);
    const gm = state.gms.find((g: any) => g.id === state.viewerGmId);
    // weeks 1-4: the next checkpoint (week 4) unlocks nothing
    state.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
    await controlledLeague(page, origin, state, { teamCode: gm.teamCode, gmId: gm.id });
    await page.goto("/#/roster");
    await page.reload();
    await expect(page.getByText("Lineup moves and releases are locked until the trade deadline, after Week 9.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Move down", exact: true })).toBeDisabled();
    await page.goto("/#/coaching");
    await page.getByRole("tab", { name: /^Available \(/ }).click();
    await expect(page.getByText("Hiring is closed until the trade deadline, after Week 9.")).toBeVisible();
  });
});
