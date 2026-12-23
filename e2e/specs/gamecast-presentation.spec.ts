import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSimWorker } from "../../scripts/build-sim-worker.ts";
import { editSave } from "../support/idb.ts";
import { newSite, serveEngine } from "../support/sim-engine-site.ts";
import { expect, test } from "../support/test.ts";

/** The finished Gamecast on Game Day, from a real engine game (the Mock has no play-by-play to lay out). */
test.use({ fixtureName: "season-week-17" });

let tmp = "";
test.beforeAll(async () => {
  test.setTimeout(120_000);
  tmp = mkdtempSync(join(tmpdir(), "gamecast-presentation-"));
  await buildSimWorker(join(tmp, "engine"));
});
test.afterAll(() => tmp && rmSync(tmp, { recursive: true, force: true }));

for (const width of [1440, 390] as const) {
  test(`at ${width}px a whole game's drive chart is legible and the play counter stays on one line in its panel`, async ({ page, origin }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 900 });
    await serveEngine(page, origin, newSite(join(tmp, "engine")));
    await page.goto("/");
    await expect(page).toHaveURL(/#\/hub$/);
    await editSave(page, (doc) => {
      doc.state.simEngine = "engine";
    });
    await page.goto("/?engine=browser#/hub");
    await page.getByRole("button", { name: "Ready for Game Day" }).click();
    const skip = page.getByRole("button", { name: "Skip to final" });
    await expect(skip).toBeVisible({ timeout: 60_000 });
    await skip.click();
    const drives = page.locator(".gc-drive");
    await expect.poll(() => drives.count()).toBeGreaterThan(12); // enough to overflow the list, which is what broke it
    // a row shorter than its own text paints that text over the next row
    const spill = await drives.evaluateAll((rows) => rows.filter((r) => r.scrollHeight > r.clientHeight + 1).length);
    expect(spill).toBe(0);
    const count = await page.locator(".gc-count").evaluate((n) => {
      const range = document.createRange();
      range.selectNodeContents(n);
      const lines = new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size;
      return { lines, over: n.getBoundingClientRect().right - n.closest(".gc-panel")!.getBoundingClientRect().right };
    });
    expect(count.lines).toBe(1);
    expect(count.over).toBeLessThanOrEqual(0);
  });
}
