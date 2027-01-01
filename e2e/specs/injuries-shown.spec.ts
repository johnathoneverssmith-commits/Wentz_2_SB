import { editSave } from "../support/idb.ts";
import { expect, SAVE_KEY, test } from "../support/test.ts";

/** An injured starter is listed on the free-agency screen's Injuries tab, and unit grades show him as injured. */
test.describe("injuries: free agency and unit grades", () => {
  test.use({ fixtureName: "trade-deadline" });

  test("the injured quarterback is shown with how long he is out", async ({ page }) => {
    await page.goto("/");
    let name = "";
    await editSave(page, ({ state }) => {
      const me: string = state.gms.find((g: any) => g.id === state.viewerGmId).teamCode;
      const qb = Object.values<any>(state.players)
        .filter((p) => p.nfl_team === me && p.position === "QB" && !p.retired && !p.free_agent)
        .sort((a, b) => b.overall - a.overall)[0]!;
      qb.injury_status = { status: "out", weeks_out_est: [5, 7], description: "knee" };
      name = qb.name;
    });
    await page.reload();

    await page.goto("/#/free-agency");
    await page.getByRole("tab", { name: /^Injuries \(\d+\)$/ }).click();
    const row = page.locator("[data-injured]").filter({ hasText: name });
    await expect(row).toContainText("Out · 5–7 weeks · injured reserve");

    await page.getByRole("button", { name: "Unit Grades" }).click();
    await expect(page.locator(".unit-card-injured").filter({ hasText: name })).toContainText("Out, 5–7 weeks");
  });
});
