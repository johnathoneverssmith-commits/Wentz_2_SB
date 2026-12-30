import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../support/test.ts";
import { editSave, readSavedState } from "../support/idb.ts";

/** Steps 2 and 3 of the design: the matchup header, the next-step bar, needs on the draft's filters, key plays, "What it changed", and the dark game screen. */
const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }];
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** The whole of a button can be pressed where it stands: nothing is painted over its top or bottom edge. */
const pressable = (l: Locator) => l.evaluate((el) => { const b = el.getBoundingClientRect(); return [b.top + 2, b.bottom - 2].every((y) => el.contains(document.elementFromPoint(b.x + b.width / 2, y))); });
/** The fonts a machine without the game's own falls back to can be much wider. */
const wideFont = (page: Page) => page.addStyleTag({ content: '.app-main, .app-main * { font-family: "DejaVu Sans", Verdana, sans-serif !important; letter-spacing: 1.5px !important; }' });
const contrast = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => {
  const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
  let bg = [255, 255, 255];
  for (let n: Element | null = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length === 3 || c[3] === 1) { bg = c; break; } }
  const lum = (c: number[]) => { const [r, g, b] = c.slice(0, 3).map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
  const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(bg)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
});

test.describe("weekly hub", () => {
  test.use({ fixtureName: "season-week-17" });
  for (const size of SIZES) {
    test(`opens on both teams and the race, with the week's action always in reach, at ${size.width}px`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto("/#/hub");
      const head = page.locator(".mu");
      await expect(head.getByRole("heading", { level: 1 })).toContainText("Ravens");
      await expect(head).toContainText("Browns");
      await expect(head).toContainText("Week 17, at home");
      await expect(head).toContainText("1.5 games behind Pittsburgh in the AFC North, 2 to play.");
      await expect(head).toContainText(/\d+% to win, on the standard plan/);
      await expect(page.locator(".gd-mast")).toHaveCount(0);
      // the record is in the header, so the tiles don't say it again
      await expect(page.locator(".ticker").first()).toContainText("Last five");
      await expect(page.locator(".ticker").first()).toContainText(/[WLT]( [WLT]){4}/);
      await expect(page.locator(".ticker").first()).not.toContainText("Record");
      // each stadium photo that is shown is credited
      await expect.poll(async () => (await head.locator('[data-photo="shown"]').count()) === (await head.locator(".mu-credit a").count())).toBe(true);
      const ready = page.getByRole("button", { name: "Ready for Game Day" });
      for (const at of [0, 0.5, 1]) {
        await page.evaluate((f) => window.scrollTo(0, document.documentElement.scrollHeight * f), at);
        await expect(ready).toBeInViewport({ ratio: 1 });
        expect(await pressable(ready), `at ${at} of the page`).toBe(true);
      }
      expect((await ready.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      // at the end of the page the last thing in it is above the bar
      const [bar, last] = [(await page.locator(".gd-next").boundingBox())!, (await page.locator(".gd-page > :last-child").boundingBox())!];
      expect(last.y + last.height).toBeLessThanOrEqual(bar.y + 1);
      expect(bar.height, "the bar leaves the page most of the screen").toBeLessThan(size.height * 0.25);
      expect(await noSideways(page)).toBe(true);
      await wideFont(page);
      expect(await noSideways(page)).toBe(true);
      expect(await pressable(ready)).toBe(true);
    });
  }

  test("in a very short window the bar goes into the page instead of over it", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 360 });
    await page.goto("/#/hub");
    await expect(page.getByRole("button", { name: "Ready for Game Day" })).toBeVisible();
    expect(await page.locator(".gd-next").evaluate((e) => getComputedStyle(e).position)).toBe("static");
  });
});

test.describe("the bar while a page opens", () => {
  test.use({ fixtureName: "season-week-17" });
  test("is in place from the first frame, not carried in with the page", async ({ page }) => {
    await page.goto("/#/roster");
    await expect(page.locator(".gd-page")).toBeVisible();
    await page.evaluate(() => {
      const seen = ((window as any).__bar = [] as number[]);
      const look = () => { const bar = document.querySelector(".gd-next"); if (bar) seen.push(Math.round(bar.getBoundingClientRect().bottom)); requestAnimationFrame(look); };
      look();
    });
    await page.getByRole("link", { name: "Weekly Team Hub" }).first().click();
    await expect.poll(() => page.evaluate(() => (window as any).__bar.length)).toBeGreaterThan(20);
    const seen = await page.evaluate(() => (window as any).__bar as number[]);
    expect([...new Set(seen)]).toEqual([page.viewportSize()!.height]);
  });
});

test.describe("weekly hub in the preseason", () => {
  test.use({ fixtureName: "preseason" });
  test("shows the opponent and claims nothing about the standings", async ({ page }) => {
    await page.goto("/#/hub");
    await expect(page.locator(".mu")).toContainText("Preseason: nothing here counts in the standings.");
    await expect(page.locator(".mu")).not.toContainText("behind");
  });
});

test.describe("draft: needs on the filters", () => {
  test.use({ fixtureName: "fantasy-draft" });
  for (const size of SIZES) {
    test(`a chip shows have and minimum, and filters the board, at ${size.width}px`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto("/");
      await page.getByRole("dialog").filter({ hasText: "on the clock" }).click();
      const chips = page.getByRole("group", { name: /^Filter by need/ });
      const ol = chips.getByRole("button", { name: "OL: 0 of 8, short" });
      await ol.focus();
      await ol.press("Enter");
      await expect(ol).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByLabel("Filter by position")).toHaveValue("GROUP:OLINE");
      await expect.poll(async () => (await page.locator(".draft-avail tbody tr").allInnerTexts()).every((t) => /\b(OT|OG|C)\b/.test(t))).toBe(true);
      expect((await ol.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      // pressing it again gives the whole board back, and the two filters agree
      await ol.press("Enter");
      await expect(chips.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
      await page.getByLabel("Filter by position").selectOption("QB");
      await expect(chips.getByRole("button", { name: /^QB:/ })).toHaveAttribute("aria-pressed", "true");
      expect(await noSideways(page)).toBe(true);
      await wideFont(page);
      expect(await noSideways(page)).toBe(true);
    });
  }
});

test.describe("the game", () => {
  test.use({ fixtureName: "season-week-1" });
  /** Week 1 played, with a real recorded replay on the viewer's game and an injury on a play that is not a key one. */
  async function watch(page: Page) {
    await page.goto("/#/hub");
    await page.getByRole("button", { name: "Ready for Game Day" }).click();
    await expect(page).toHaveURL(/#\/game-day$/);
    const state = await readSavedState<any>(page);
    const me = state.gms.find((g: any) => g.id === state.viewerGmId).teamCode as string;
    const game = state.games.find((g: any) => state.pendingGameDay.gameIds.includes(g.id) && (g.homeTeam === me || g.awayTeam === me));
    const { broadcastGame } = await import("../../src/engine/broadcast.ts");
    const { Roster } = await import("../../src/engine/roster.ts");
    const pool = (await import("../../ui-source/src/data/pool-2026.json", { with: { type: "json" } })).default as unknown as Array<{ nfl_team: string }>;
    const eng = (c: string) => (c === "LAR" ? "LA" : c);
    const squad = (c: string) => new Roster(eng(c), pool.filter((p) => p.nfl_team === c) as never);
    const bc = JSON.parse(JSON.stringify(broadcastGame(20260101, eng(game.homeTeam), eng(game.awayTeam), { homeRoster: squad(game.homeTeam), awayRoster: squad(game.awayTeam) })));
    for (const d of bc.drives) for (const p of d.plays) p.injuries = [];
    bc.drives[0].plays[0].injuries = [{ playerId: "p-test", player: "Injured Testman", team: me, position: "WR", bodyPart: "Knee", projectedWeeks: [3, 5], quarter: 1, clock: "14:40", severity: "major", narrative: "Hurt on the first play." }];
    await editSave(page, (doc) => {
      const g = doc.state.games.find((x: any) => x.id === game.id);
      g.broadcast = bc;
      [g.homeScore, g.awayScore] = bc.finalScore;
      g.injuries = bc.drives[0].plays[0].injuries;
    });
    await page.reload();
    await expect(page.locator(".gc")).toBeVisible();
    const plays = bc.drives.flatMap((d: any) => d.plays);
    return { me, scores: new Set(plays.map((p: any) => p.scoreAfter.join("-"))).size, steps: plays.length + bc.drives.length };
  }

  test("opens on key plays, shows every score and your injuries, and ends at the final", async ({ page }) => {
    test.setTimeout(120_000);
    const { scores, steps } = await watch(page);
    const mode = page.getByRole("group", { name: "What to watch" });
    await expect(mode.getByRole("button", { name: "Key plays" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".gdy-changed")).toHaveCount(0);
    const next = page.getByRole("button", { name: "next key play" });
    const board = new Set<string>();
    let presses = 0;
    let hurt = 0;
    while (await next.isEnabled()) {
      await next.click();
      presses++;
      const card = page.locator(".gc-veil");
      if (await card.isVisible()) {
        if ((await card.textContent())!.includes("Injured Testman")) hurt++;
        await card.getByRole("button").click();
      }
      board.add(await page.locator(".gc-count").innerText());
      expect(presses).toBeLessThan(steps);
    }
    expect(hurt, "the skipped play's injury to your own player is shown once").toBe(1);
    expect(presses, "far fewer stops than plays").toBeLessThan(steps / 2);
    expect(board.size).toBeGreaterThanOrEqual(scores - 1); // every change of score (the opening 0-0 is not one)
    // reaching the end this way unlocks the week, and says what it changed
    await expect(page.getByTestId("gdy-waiting")).toHaveCount(0);
    const changed = page.getByRole("region", { name: "What it changed" });
    await expect(changed).toContainText(/Your record goes from 0-0 to /);
    await expect(changed).toContainText("One new injury: Injured Testman (WR), 3–5 wks.");
    await expect(changed).not.toContainText(/need|clinch|if /i);
  });

  test("every play is one press away and is remembered", async ({ page }) => {
    test.setTimeout(90_000);
    await watch(page);
    await page.getByRole("button", { name: "Every play" }).click();
    await page.getByRole("button", { name: "next step" }).click();
    await expect(page.locator(".gc-count")).toHaveText(/^2 \//);
    await page.reload();
    await expect(page.getByRole("button", { name: "Every play" })).toHaveAttribute("aria-pressed", "true");
  });

  for (const size of SIZES) {
    test(`is dark, readable, and Continue is always in reach at ${size.width}px`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.setViewportSize(size);
      await watch(page);
      const go = page.getByRole("button", { name: "Continue", exact: true });
      expect(await pressable(go)).toBe(true);
      // while the game is on, Play is the loud button and Continue is not; the replay's own controls are on the first screen
      const fill = (l: Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);
      const loud = await fill(page.locator(".gc-play"));
      expect(await fill(go)).not.toBe(loud);
      if (size.height >= 800) for (const n of ["Every play", "Skip to final"]) expect(await pressable(page.getByRole("button", { name: n })), n).toBe(true);
      await page.getByRole("button", { name: "Skip to final" }).click();
      await page.mouse.move(0, 0);
      await expect.poll(() => fill(go), "the next step is the loud one once the game is over").toBe(loud);
      // no team's name is broken in the middle of a word
      const broken = () => page.locator(".gdy-row .gdy-side > span:last-child").evaluateAll((names) => names.flatMap((el) => {
        const text = el.firstChild as Text;
        return [...text.data.matchAll(/\S+/g)].filter((m) => { const r = document.createRange(); r.setStart(text, m.index!); r.setEnd(text, m.index! + m[0].length); return r.getClientRects().length > 1; }).map((m) => m[0]);
      }));
      expect(await broken()).toEqual([]);
      // nor in the wide font a phone falls back to when the web font does not load
      const wide = await page.addStyleTag({ content: '.gdy-row * { font-family: "DejaVu Sans", Verdana, sans-serif !important; }' });
      expect(await broken(), "in the fallback font").toEqual([]);
      await wide.evaluate((el) => (el as unknown as HTMLElement).remove());
      await expect(page.locator(".gdy-changed")).toBeVisible();
      await expect(page.locator(".gd-next")).toContainText("What it changed is below the game.");
      expect(await page.locator(".app-main").evaluate((e) => getComputedStyle(e).backgroundColor)).toBe("rgb(7, 16, 27)");
      for (const s of [".gdy-changed li", ".gdy-info", ".gdy-injury", ".gdy-side.gdy-won > span:last-child", ".gc-dmeta", ".gc-dsum", ".gc-phead span", ".gc-injbody", ".gc-dtag.to", ".gc-dtag.special", ".gd-next p", ".gd-next button", ".footer button"]) {
        if (await page.locator(s).count()) expect(await contrast(page, s), s).toBeGreaterThanOrEqual(4.5);
      }
      expect(await pressable(go)).toBe(true);
      expect(await noSideways(page)).toBe(true);
      await wideFont(page);
      expect(await noSideways(page)).toBe(true);
      expect(await pressable(go)).toBe(true);
    });
  }
});

test.describe("the season's end", () => {
  test.use({ fixtureName: "end-of-season" });
  test("one press of Continue opens the season report, and does not skip it", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/#\/end-of-season$/);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page).toHaveURL(/#\/season-complete$/);
    expect((await readSavedState<any>(page)).stage).toMatch(/^endOfSeason(Win|Consolation)$/);
    const next = page.locator(".gd-next button");
    expect(await pressable(next)).toBe(true);
    await next.click();
    await expect(page).toHaveURL(/#\/hot-seat$/);
  });
});

test.describe("the bracket", () => {
  test.use({ fixtureName: "playoffs-wild-card" });
  for (const size of SIZES) {
    test(`a team in the playoffs opens on its own game, and the round is always in reach, at ${size.width}px`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto("/#/bracket");
      await expect(page.locator(".gd-mast")).toBeVisible(); // this league's GM missed the playoffs
      await expect(page.locator(".mu")).toHaveCount(0);
      await editSave(page, (doc) => {
        const s = doc.state;
        s.gms.find((g: any) => g.id === s.viewerGmId).teamCode = s.bracket.seeds.AFC[1];
      });
      await page.reload();
      const head = page.locator(".mu");
      await expect(head).toContainText("2nd seed");
      await expect(head).toContainText("7th seed");
      await expect(head).toContainText("Wild Card, at home");
      await expect(page.locator(".ticker"), "the header has said it all").toHaveCount(0);
      const go = page.getByRole("button", { name: /^Simulate the/ });
      for (const at of [0, 1]) {
        await page.evaluate((f) => window.scrollTo(0, document.documentElement.scrollHeight * f), at);
        expect(await pressable(go)).toBe(true);
      }
      expect(await noSideways(page)).toBe(true);
      await wideFont(page);
      expect(await noSideways(page)).toBe(true);
    });
  }
});
