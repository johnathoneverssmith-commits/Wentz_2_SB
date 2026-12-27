/**
 * The test object every spec uses. What it guarantees, per test:
 *   - a brand-new browser context, so a fresh localStorage (nothing carries over between tests);
 *   - service workers blocked, and every request outside this run's UI origin aborted (see guard.ts);
 *   - the league the test names (`test.use({ fixtureName })`) already in localStorage, as the app itself saved it;
 *   - a failure if the page tried to reach anything outside the allowlist of known, harmless attempts.
 */
import { test as base, expect, type BrowserContext } from "@playwright/test";

import { guardContext, unexpected, type Blocked } from "./guard.ts";
import { readFixture, type FixtureDoc } from "./fixtures-build.ts";

export const SAVE_KEY = "nfl-sim-ui.league";
/** the app's own key for choosing its engine ("0" the local adapter, "1" the browser engine) */
export const BROWSER_ENGINE_KEY = "nfl-sim.browser-engine";

const blockedByContext = new WeakMap<BrowserContext, Blocked[]>();

interface Options {
  /** Which prebuilt league to start from (e2e/fixtures/build.ts), or null for an empty browser. */
  fixtureName: string | null;
  /** For the tests that deliberately make forbidden requests to prove they are blocked. */
  allowAnyBlocked: boolean;
}
interface Fixtures {
  origin: string;
  fixture: FixtureDoc | null;
  blocked: Blocked[];
  consoleErrors: string[];
  /** Fails the test if the page tried to reach anything that is not on the list of known attempts. */
  noSurprises: void;
}

/**
 * Make sure the seeded league is really in localStorage before the app first loads.
 *
 * Playwright seeds `storageState` from a page it then closes, and Chromium can lose a value this large (megabytes) when
 * that page goes away: the small key arrives and the league does not (1 to 15 in 100 contexts here, more under load).
 * The app then starts a new league and the test fails with "no saved league", or worse, runs on the wrong one.
 * So look from a blank page on the same origin, write it again if it is missing, and only accept what a second page sees.
 */
async function confirmSeed(context: BrowserContext, origin: string, save: string): Promise<void> {
  const url = `${origin}/__e2e-seed`;
  await context.route(url, (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  try {
    const writer = await context.newPage();
    await writer.goto(url);
    const held = await writer.evaluate((k) => localStorage.getItem(k)?.length ?? -1, SAVE_KEY);
    if (held !== save.length) await writer.evaluate(([k, v]) => localStorage.setItem(k, v), [SAVE_KEY, save] as [string, string]);
    // the writer stays open until another page can see the value: closing it early is what loses it
    await expect(async () => {
      const reader = await context.newPage();
      try {
        await reader.goto(url);
        expect(await reader.evaluate((k) => localStorage.getItem(k)?.length ?? -1, SAVE_KEY), "the seeded league reached the browser's storage").toBe(save.length);
      } finally {
        await reader.close();
      }
    }).toPass({ timeout: 15_000 });
    await writer.close();
  } finally {
    await context.unroute(url);
  }
}

export const test = base.extend<Options & Fixtures>({
  fixtureName: [null, { option: true }],
  allowAnyBlocked: [false, { option: true }],

  origin: async ({}, use) => {
    const origin = process.env.E2E_UI_ORIGIN;
    if (!origin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("E2E_UI_ORIGIN is not set to this run's loopback UI server: the global setup did not run");
    await use(origin);
  },

  fixture: async ({ fixtureName }, use) => {
    const dir = process.env.E2E_FIXTURE_DIR;
    if (fixtureName && !dir) throw new Error("E2E_FIXTURE_DIR is not set: the global setup did not build the fixtures");
    await use(fixtureName ? readFixture(dir!, fixtureName) : null);
  },

  // a new context for every test, instead of Playwright's default one, so the guard and the seeded league are part of it
  context: async ({ browser, origin, fixture }, use) => {
    const context = await browser.newContext({
      baseURL: origin,
      serviceWorkers: "block",
      acceptDownloads: false,
      permissions: [],
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "dark",
      // the app's own "motion off" setting (it follows the OS preference): no animation timing to wait on
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 900 },
      // The app now plays on the browser engine unless told otherwise; these specs were written against the Mock and the
      // fixture leagues, and the UI build they run on has no engine files. They opt out here, and the specs that are about
      // the browser engine (browser-engine-*.spec.ts) opt back in.
      storageState: {
        cookies: [],
        origins: [
          {
            origin,
            localStorage: [{ name: BROWSER_ENGINE_KEY, value: "0" }, ...(fixture ? [{ name: SAVE_KEY, value: fixture.save }] : [])],
          },
        ],
      },
    });
    blockedByContext.set(context, await guardContext(context, origin));
    if (fixture) await confirmSeed(context, origin, fixture.save);
    await use(context);
    await context.close();
  },

  blocked: async ({ context }, use) => {
    await use(blockedByContext.get(context) ?? []);
  },

  // `page.reload()` lets the app finish any save in flight first. Saving is asynchronous (IndexedDB), so a reload in
  // the same instant as a change can race it; that race is the app's documented limit and is tested on purpose in
  // save-durability.spec.ts (with `location.reload()`), not by every spec that happens to reload after a click.
  page: async ({ page }, use) => {
    const reload = page.reload.bind(page);
    page.reload = async (options) => {
      await page.evaluate(async () => (window as unknown as { __nflSimFlushSave?: () => Promise<boolean> }).__nflSimFlushSave?.()).catch(() => undefined);
      return reload(options);
    };
    await use(page);
  },

  consoleErrors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      // a blocked request is expected here and is accounted for by `blocked`
      if (m.type() === "error" && !/ERR_BLOCKED_BY_CLIENT/.test(m.text())) errors.push(`console.error: ${m.text()}`);
    });
    await use(errors);
  },

  noSurprises: [
    async ({ blocked, allowAnyBlocked }, use) => {
      await use();
      if (allowAnyBlocked) return;
      expect(unexpected(blocked), "the page tried to reach something outside the allowlist of known attempts").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** A small, fast read of the saved league: only what a test needs, not the megabyte. */
export interface SavedLeague {
  version: number;
  stage: string;
  seed: number | null;
  draftSalt: number | null;
  gmTeam: string | null;
  draft: { mode: string; currentPickIndex: number; pickOrder: string[]; results: Array<{ teamCode: string; selectedId: string | null; name: string | null; team: string | null }> } | null;
  rosterCount: number;
  bytes: number;
}
