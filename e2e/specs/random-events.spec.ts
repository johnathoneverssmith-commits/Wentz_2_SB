import type { Page } from "@playwright/test";

import { readFixture } from "../support/fixtures-build.ts";
import { readSaveText } from "../support/idb.ts";
import { expect, SAVE_KEY, test } from "../support/test.ts";

/**
 * The random-events screen in a real browser. The fixture leagues play on the Mock simulator, which rolls no events
 * on purpose, so these saves get a hand-written checkpoint (display only: nothing here rolls or applies an event) and
 * the screens are held to what the save says, and to leaving it untouched.
 */
type Spec = { category: string; sign: 1 | -1; tier: string; amount: number; weeks?: number; target?: boolean };
const EVENTS: Spec[] = [
  { category: "ratings", sign: 1, tier: "major", amount: 3, target: true },
  { category: "availability", sign: -1, tier: "major", amount: -4, weeks: 4, target: true },
  { category: "cap", sign: -1, tier: "minor", amount: -1 },
  { category: "owner", sign: 1, tier: "moderate", amount: 6 },
];

function withEvents(fixtureName: string, checkpoint: "preseason" | "deadline" | "season", events: Spec[]): string {
  const doc = JSON.parse(readFixture(process.env.E2E_FIXTURE_DIR!, fixtureName).save) as { state: any };
  const s = doc.state;
  s.simEngine = "engine"; // the fixtures play on the Mock, which rolls none; these saves stand in for an engine league
  const me = s.gms.find((g: any) => g.id === s.viewerGmId).teamCode as string;
  const mine = Object.values(s.players as Record<string, any>).filter((p) => p.nfl_team === me && !p.retired).slice(0, 4).map((p) => p.id as string);
  s.randomEvents = {
    rolls: {
      [`${s.season}|${checkpoint}`]: {
        [me]: {
          teamCode: me,
          countRoll: 3,
          count: events.length,
          events: events.map((e, i) => ({
            id: `${s.season}|${checkpoint}|${me}|${i + 1}`,
            season: s.season,
            checkpoint,
            teamCode: me,
            slot: i + 1,
            category: e.category,
            sign: e.sign,
            tier: e.tier,
            variant: i,
            amount: e.amount,
            ...(e.weeks ? { weeks: e.weeks } : {}),
            ...(e.target ? { playerId: mine[i] } : {}),
          })),
        },
      },
    },
    ratingMods: [],
    absences: [],
    capEntries: [],
    appeal: [],
    reputation: {},
  };
  return JSON.stringify(doc);
}

async function open(page: Page, route: string, save: string) {
  await page.addInitScript(([k, v]) => window.localStorage.setItem(k as string, v as string), [SAVE_KEY, save]);
  await page.goto(route);
}

const eventsOf = async (page: Page) => JSON.stringify(JSON.parse((await readSaveText(page))!).state.randomEvents);
const panel = (page: Page) => page.getByRole("region", { name: "Random events" });

test.describe("random events after the preseason", () => {
  test.use({ fixtureName: null });

  test("reveals each card with its effect and duration, then the owner and fans page, and closes and reopens", async ({ page }) => {
    await open(page, "/#/hub", withEvents("season-week-1", "preseason", EVENTS));
    await expect(panel(page)).toBeVisible();
    const cards = panel(page).getByRole("button", { expanded: false });
    await expect(cards).toHaveCount(EVENTS.length);
    const next = panel(page).getByRole("button", { name: /Next: the owner and the fans/ });
    await expect(next).toBeDisabled();
    for (let i = 0; i < EVENTS.length; i++) await panel(page).locator(".rev-card").nth(i).click();
    await expect(panel(page).getByText("Ratings +3 for the rest of the season")).toBeVisible();
    await expect(panel(page).getByText("Out 4 weeks")).toBeVisible();
    await expect(panel(page).getByText("Dead cap $1M next season")).toBeVisible();
    await expect(panel(page).getByText("Owner confidence +6")).toBeVisible();
    await next.click();
    await expect(panel(page).getByText(/Owner confidence:/)).toBeVisible();
    await panel(page).getByRole("button", { name: "Done" }).click();
    // back on the hub, and it does not open again; the menu still has it
    await expect(page).toHaveURL(/#\/hub$/);
    await expect(panel(page)).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("heading", { name: /Franchise command center/ })).toBeVisible();
    await expect(page).toHaveURL(/#\/hub$/);
    await page.getByRole("link", { name: "Random events" }).click();
    await expect(panel(page)).toBeVisible();
  });

  test("nothing is rerolled or reapplied by revealing, closing or reloading", async ({ page }) => {
    await open(page, "/#/hub", withEvents("season-week-1", "preseason", EVENTS));
    const before = await eventsOf(page);
    for (let i = 0; i < EVENTS.length; i++) await panel(page).locator(".rev-card").nth(i).click();
    await panel(page).getByRole("button", { name: "Continue" }).click();
    await page.reload();
    await expect(page).toHaveURL(/#\/hub$/); // shown once
    expect(await eventsOf(page)).toBe(before);
    // (playing a week is held to the same standard by random-events-lifecycle.spec.ts, on the real engine)
  });

  test("a checkpoint with no events opens no screen", async ({ page }) => {
    await open(page, "/#/hub", withEvents("season-week-1", "preseason", []));
    await expect(page.getByRole("heading", { name: /Franchise command center/ })).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
  });

  test("works from the keyboard and on a phone without sideways scrolling", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "/#/hub", withEvents("season-week-1", "preseason", EVENTS));
    const first = panel(page).locator(".rev-card").first();
    await first.focus();
    await page.keyboard.press("Enter");
    await expect(first).toHaveAttribute("aria-expanded", "true");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    const motion = await page.evaluate(() => getComputedStyle(document.querySelector(".rev-card")!).transitionDuration);
    expect(motion, "reduced motion turns the reveal transition off").toMatch(/^0s/);
  });
});

test.describe("random events at the other two checkpoints", () => {
  test.use({ fixtureName: null });

  test("the trade deadline room shows the deadline events", async ({ page }) => {
    await open(page, "/#/trade-deadline", withEvents("trade-deadline", "deadline", EVENTS));
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).getByRole("heading", { name: "Trade deadline" })).toBeVisible();
  });

  test("the postseason shows the end-of-season events", async ({ page }) => {
    await open(page, "/#/bracket", withEvents("playoffs-wild-card", "season", EVENTS));
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).getByRole("heading", { name: "End of the regular season" })).toBeVisible();
  });
});
