import type { Page } from "@playwright/test";

import { readSavedState } from "../support/idb.ts";
import { expect, SAVE_KEY, test } from "../support/test.ts";

/** Two trades in a row at the deadline: what was traded must not stay ticked, or every later offer is refused. */
const saved = (page: Page) => readSavedState(page, SAVE_KEY);

/** Offers two good players for a poor one to the first team that says it would accept, and sends it. */
async function makeTrade(page: Page): Promise<string[]> {
  const state = await saved(page);
  const me: string = state.gms.find((g: any) => g.id === state.viewerGmId).teamCode;
  const roster = (team: string): any[] =>
    Object.values<any>(state.players)
      .filter((p) => p.nfl_team === team && !p.retired && !p.free_agent && p.position !== "QB")
      .sort((a, b) => b.overall - a.overall || a.id.localeCompare(b.id));
  const sent = roster(me).slice(0, 2).map((p) => p.id as string);
  const partners = state.tradeDeadline.order.filter((c: string) => c !== me) as string[];
  for (const partner of partners) {
    await page.getByLabel("Trade with").selectOption(partner);
    const back = roster(partner).at(-1)!.id as string;
    for (const id of [...sent, back]) {
      const row = page.locator(`[data-asset-id="${id}"]`);
      if ((await row.getAttribute("aria-pressed")) !== "true") await row.click();
    }
    if (await page.getByText("Would accept").isVisible()) {
      await page.getByRole("button", { name: "Send Offer" }).click();
      await expect.poll(async () => (await saved(page)).players[back].nfl_team).toBe(me);
      return sent;
    }
    // unpick ours before trying the next team (theirs is dropped by the partner change)
    for (const id of sent) await page.locator(`[data-asset-id="${id}"]`).click();
  }
  throw new Error("no team would accept");
}

/** Turns down whatever is offered until it is this GM's turn to propose again. */
async function toMyTurn(page: Page): Promise<void> {
  const send = page.getByRole("button", { name: "Send Offer" });
  const deny = page.getByRole("button", { name: "Turn It Down" });
  for (let i = 0; i < 6; i++) {
    await expect(send.or(deny)).toBeVisible();
    if (await send.isVisible()) return;
    await deny.click();
  }
}

test.describe("deadline room: two trades in a row", () => {
  test.use({ fixtureName: "trade-deadline" });

  test("the form is clear after a trade, and a second trade goes through", async ({ page }) => {
    await page.goto("/#/trade-deadline");
    await toMyTurn(page);
    const first = await makeTrade(page);
    await toMyTurn(page);
    await expect(page.locator('.decision-asset[aria-pressed="true"]')).toHaveCount(0);
    await expect(page.getByText("Unavailable asset")).toHaveCount(0);
    const second = await makeTrade(page);
    expect(second.some((id) => first.includes(id))).toBe(false);
    const after = await saved(page);
    const me = after.gms.find((g: any) => g.id === after.viewerGmId).teamCode;
    expect(after.tradeDeadline.resolved.filter((r: any) => r.outcome === "accepted" && r.fromTeam === me)).toHaveLength(2);
  });
});
