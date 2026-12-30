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
      await expect(page.locator(".gdy-plan-status"), "focus stays by the button, not at the top of the page").toBeFocused();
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

test.describe("game plan: links to its parts", () => {
  test.use({ fixtureName: "season-week-9" });
  for (const size of SIZES) {
    test(`every part has one, and Defense brings the blitz dial up, at ${size.width}px`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto("/#/game-plan");
      const links = page.getByRole("navigation", { name: "Parts of the game plan" }).getByRole("button");
      await expect(links.first()).toBeVisible();
      await expect(links).toHaveText(await page.locator(".gdy-group h3").allTextContents());
      await links.filter({ hasText: "Defense" }).click();
      await expect(page.getByRole("heading", { name: "Defense", exact: true })).toBeFocused();
      await expect(page.getByRole("heading", { name: "Defense", exact: true })).toBeInViewport({ ratio: 1 });
      const dial = page.getByRole("slider", { name: "Blitz rate" });
      await expect(dial).toBeInViewport({ ratio: 1 });
      await expect.poll(() => dial.evaluate((el) => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); }), "nothing covers the dial").toBe(true);
      await expect(page.getByRole("button", { name: "Save plan", exact: true }), "going there changes nothing").toBeDisabled();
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
    // the longest line stakes.ts can write (three lines on a phone) must not push the button under the bar along the bottom
    await stakes.locator(".stakes-row p").evaluate((p) => { p.textContent = "San Francisco (12-3-1) is off to the kind of start that makes the rest of the conference nervous, and it leads the division."; });
    const button = page.getByRole("button", { name: "Ready for Game Day" });
    const covered = await button.evaluate((el) => { const b = el.getBoundingClientRect(); return [b.top + 2, b.bottom - 2].filter((y) => !el.contains(document.elementFromPoint(b.x + b.width / 2, y))); });
    expect(covered, "the whole of Ready can be tapped without scrolling").toEqual([]);
    await expect(stakes).not.toContainText("(you)"); // alone in the league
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
      // seen where the choice was made, and nothing (the shell's bottom bar, the board) is on top of it
      for (const i of [0, 1]) {
        await expect(cards.nth(i)).toBeInViewport({ ratio: 1 });
        await expect.poll(() => cards.nth(i).evaluate((el) => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); })).toBe(true);
      }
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
      await expect(page.getByRole("heading", { name: "Player comparison" })).toBeFocused();
      expect((await readSavedState<any>(page)).draft).toEqual(before.draft);
      // the dossier is still explained beside it
      await expect(page.getByRole("heading", { name: "Scouting dossier" })).toBeVisible();
      expect(await noSideways(page)).toBe(true);
    });
  }

  for (const width of [390, 320]) {
    test(`the board's rows are compact at ${width}px, nothing overlaps, and the buttons keep their size`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/");
      await page.getByRole("dialog").filter({ hasText: "on the clock" }).click();
      // a long name wraps rather than being cut
      const first = (await page.locator(".draft-avail tbody tr").first().getAttribute("data-player-id"))!;
      await editSave(page, (doc) => { doc.state.players[first].name = "Christopher Featherstonehaugh-Montgomery III"; });
      await page.reload();
      await page.getByRole("dialog").filter({ hasText: "on the clock" }).click();
      const measure = () => page.locator(".draft-avail tbody tr").evaluateAll((trs) => trs.map((tr) => {
        const r = (e: Element) => e.getBoundingClientRect();
        const range = (e: Element) => { const g = document.createRange(); g.selectNodeContents(e); return g.getBoundingClientRect(); };
        const buttons = Array.from(tr.querySelectorAll("td:last-child button")).map(r);
        const left = Math.min(...buttons.map((b) => b.left));
        const text = Array.from(tr.querySelectorAll("td:not(:last-child)")).map(range);
        return { h: r(tr).height, small: Math.min(...buttons.map((b) => Math.min(b.height, b.width))), overlap: Math.max(...text.map((t) => t.right)) - left, name: tr.querySelector("td.name")!.textContent };
      }));
      const m = await measure();
      expect(m[0]!.name).toContain("Featherstonehaugh-Montgomery III");
      expect(Math.max(...m.map((x) => x.overlap)), "text and buttons keep apart").toBeLessThanOrEqual(0);
      expect(Math.min(...m.map((x) => x.small))).toBeGreaterThanOrEqual(44);
      const heights = m.map((x) => x.h).sort((a, b) => a - b);
      expect(heights[Math.floor(heights.length / 2)]!, "a usual row is under half the 222px card it was").toBeLessThan(width === 320 ? 111 : 100);
      // the game's fonts may not load, and what stands in for them can be much wider: still nothing overlaps
      await page.addStyleTag({ content: '.draft-avail, .draft-avail * { font-family: "DejaVu Sans", Verdana, sans-serif !important; letter-spacing: 1.5px !important; }' });
      expect(Math.max(...(await measure()).map((x) => x.overlap)), "text and buttons keep apart in a wide font").toBeLessThanOrEqual(0);
      expect(await noSideways(page)).toBe(true);
    });
  }
});

test.describe("Game Day: nothing is given away before your final", () => {
  test.use({ fixtureName: "season-week-1" });

  /** Plays week 1, then gives the viewer's game a real recorded replay with an injury, as a game played on the engine has. */
  async function gameDayWithReplay(page: Page): Promise<void> {
    await page.goto("/#/hub");
    await page.getByRole("button", { name: "Ready for Game Day" }).click();
    await expect(page).toHaveURL(/#\/game-day$/);
    // no replay to watch: everything is shown at once, as before
    await expect(page.getByText("Around the league")).toBeVisible();
    await expect(page.getByTestId("gdy-waiting")).toHaveCount(0);
    const state = await readSavedState<any>(page);
    const me = state.gms.find((g: any) => g.id === state.viewerGmId).teamCode as string;
    const game = state.games.find((g: any) => state.pendingGameDay.gameIds.includes(g.id) && (g.homeTeam === me || g.awayTeam === me));
    const { broadcastGame } = await import("../../src/engine/broadcast.ts");
    const { Roster } = await import("../../src/engine/roster.ts");
    const pool = (await import("../../ui-source/src/data/pool-2026.json", { with: { type: "json" } })).default as unknown as Array<{ nfl_team: string }>;
    const eng = (c: string) => (c === "LAR" ? "LA" : c);
    const squad = (c: string) => new Roster(eng(c), pool.filter((p) => p.nfl_team === c) as never);
    const bc = JSON.parse(JSON.stringify(broadcastGame(20260101, eng(game.homeTeam), eng(game.awayTeam), { homeRoster: squad(game.homeTeam), awayRoster: squad(game.awayTeam) })));
    await editSave(page, (doc) => {
      const g = doc.state.games.find((x: any) => x.id === game.id);
      g.broadcast = bc;
      [g.homeScore, g.awayScore] = bc.finalScore;
      g.injuries = [{ playerId: "p-test", player: "Injured Testman", team: me, position: "WR", bodyPart: "Knee", projectedWeeks: [3, 5], quarter: 2 }];
    });
    await page.reload();
    await expect(page.locator(".gc")).toBeVisible();
  }
  const expectHeld = async (page: Page) => {
    await expect(page.getByTestId("gdy-waiting")).toBeVisible();
    await expect(page.getByText("Around the league")).toHaveCount(0);
    await expect(page.locator(".gdy-row")).toHaveCount(0);
    await expect(page.getByText("Your injury report", { exact: true })).toHaveCount(0);
  };
  const expectShown = async (page: Page) => {
    await expect(page.getByTestId("gdy-waiting")).toHaveCount(0);
    await expect(page.getByText("Around the league")).toBeVisible();
    await expect(page.locator(".gdy-row").first()).toBeVisible();
    await expect(page.getByText("Your injury report", { exact: true })).toBeVisible();
    await expect(page.locator(".neg-row .pname", { hasText: "Injured Testman" })).toBeVisible();
  };

  test("your injuries and the other scores wait for it, then stay", async ({ page }) => {
    test.setTimeout(90_000);
    await gameDayWithReplay(page);
    await expectHeld(page);
    await page.getByRole("button", { name: "Skip to final" }).click();
    await expectShown(page);
    // going away and coming back starts the replay again, but hides nothing already seen
    await page.getByRole("button", { name: "Team hub", exact: true }).click();
    await expect(page.getByRole("button", { name: "View Game Day results" })).toBeVisible();
    await expect(page.locator(".hub-stakes")).toHaveCount(0);
    await page.getByRole("button", { name: "View Game Day results" }).click();
    await expectShown(page);
  });

  test("the hub holds the week back too, until you watch or ask for it", async ({ page }) => {
    test.setTimeout(90_000);
    await gameDayWithReplay(page);
    const s = await readSavedState<any>(page);
    const me = s.gms.find((g: any) => g.id === s.viewerGmId).teamCode;
    const t = s.teams[me];
    const record = t.ties ? `${t.wins}-${t.losses}-${t.ties}` : `${t.wins}-${t.losses}`;
    await page.getByRole("button", { name: "Team hub", exact: true }).click();
    const held = page.getByTestId("hub-waiting");
    await expect(held).toBeVisible();
    // no record, score, standings, timeline, injuries or fans: nothing that knows how it ended
    await expect(page.locator(".app-main")).not.toContainText(record);
    await expect(page.locator(".app-main")).not.toContainText(/\b\d+\s*[-–]\s*\d+\b/);
    await expect(page.locator(".app-main").getByRole("tab")).toHaveCount(0);
    await expect(page.getByTestId("fan-reactions")).toHaveCount(0);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(held.getByRole("button", { name: "Show the results now" })).toBeInViewport({ ratio: 1 });
      expect(await noSideways(page)).toBe(true);
    }
    // back to the game, still held there
    await held.getByRole("button", { name: "Go to Game Day" }).click();
    await expectHeld(page);
    await page.getByRole("button", { name: "Team hub", exact: true }).click();
    await held.getByRole("button", { name: "Show the results now" }).press("Enter");
    await expect(held).toHaveCount(0);
    await expect(page.getByRole("button", { name: "View Game Day results" }), "a keyboard user lands on the next action").toBeFocused();
    await expect(page.locator(".app-main")).toContainText(record);
    // asked for once: a reload doesn't hide them again, on either screen
    await page.reload();
    await expect(page.getByRole("button", { name: "View Game Day results" })).toBeVisible();
    await page.getByRole("button", { name: "View Game Day results" }).click();
    await expectShown(page);
  });

  test("watching is never required: Continue works from the opening kickoff", async ({ page }) => {
    test.setTimeout(90_000);
    await gameDayWithReplay(page);
    await expectHeld(page);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page).toHaveURL(/#\/hub$/);
    expect((await readSavedState<any>(page)).week).toBe(2);
  });
});
