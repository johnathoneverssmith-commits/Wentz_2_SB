import type { Page } from "@playwright/test";

import { controlledLeague } from "../support/controlled-league.ts";
import { readSavedState } from "../support/idb.ts";
import { expect, SAVE_KEY, test } from "../support/test.ts";

/**
 * The season's check-in, in a real browser, over the controlled UI transport (no server, no database): two human
 * seats, the commissioner's Advance control, and every way the answer to a press can go wrong. What is asserted is
 * what the screen does and what the controlled "server" saw: how many presses reached it, which checkpoint each
 * named, and where the league is afterwards. The server's own side of this (one advance per checkpoint, rollback,
 * connection loss) is `online/test/advance-failure.test.ts` on native PostgreSQL.
 *
 * Not covered: a real network, the real worker, the real stream. The transport's stream is an empty keep-alive, so
 * the screen learns of a move by reading the league, which is the path reconciliation uses.
 */
// The server names the checkpoint; the spec only needs a token that changes with each block (the real format is
// pinned in ui-source reconcile.test.ts and online/test/advance-failure.test.ts). Importing the UI's own function
// would pull its `@/` aliases into this project's typecheck.
const checkpointToken = (s: { seasonSegments: { index: number } }) => `spec:reg:${s.seasonSegments.index}`;

test.describe("the commissioner's season check-in, with a lost, repeated, slow or stale press", () => {
  test.use({ fixtureName: "season-week-1" });

  const advanceButton = (page: Page) => page.getByRole("button", { name: /^Advance to Week 5$/ });
  const nextBlockControl = (page: Page) => page.getByRole("button", { name: /^Simulate week 5/ });

  async function league(page: Page, origin: string, opts: { commissioner: boolean; onPress?: "commit-then-drop" | "slow" | "ahead" | "disconnect" | "plain" | "sim-timeout-once" }) {
    await page.goto("/");
    const base = await readSavedState(page, SAVE_KEY);
    const me = base.gms.find((g: any) => g.id === base.viewerGmId);
    const other = { ...me, id: "adv_other_gm", name: "Other GM", teamCode: Object.keys(base.teams).find((c) => c !== me.teamCode), isHuman: true };
    let server: any = {
      ...base,
      gms: [...base.gms, other],
      stage: "regularSeason",
      week: 1,
      tradeDeadline: null,
      readiness: {},
      seasonSegments: { ends: [4, 9, 13, 18], index: 0 },
      reveal: { preseasonWeek: {}, regularWeek: { [me.id]: 4, [other.id]: 4 }, playoffRounds: {}, step: {} },
    };
    const presses: { checkpoint: string | undefined; ready: boolean }[] = [];
    let advances = 0;
    const transport = await controlledLeague(page, origin, server, { teamCode: me.teamCode, gmId: me.id }, async (path, payload) => {
      if (!path.endsWith("/actions/ready")) return { status: 404, body: { error: "unexpected " + path } };
      presses.push({ checkpoint: payload.checkpoint, ready: payload.ready });
      // the server's rule: a press for a checkpoint the league is past plays nothing
      if (payload.checkpoint !== checkpointToken(server)) {
        return { status: 409, body: { error: "The league has already advanced past that checkpoint — reload to see where it is now." } };
      }
      if (opts.onPress === "sim-timeout-once" && presses.length === 1) {
        // the server's simulation deadline fired: rolled back, nothing saved, and it says so (online/test/sim-timeout-db.test.ts)
        return { status: 503, body: { error: "The games took longer than the server allows (120 s) and were stopped. Nothing was saved. Press again to retry." } };
      }
      const advance = () => {
        advances++;
        server = { ...server, seasonSegments: { ends: [4, 9, 13, 18], index: server.seasonSegments.index + 1 } };
        transport.setState(server);
        transport.setView({ checkpoint: checkpointToken(server) });
      };
      if (opts.onPress === "slow") {
        await new Promise((r) => setTimeout(r, 3_000));
        advance();
        return { status: 200, body: { moved: false, stage: "regularSeason", autopiloted: [] } };
      }
      if (opts.onPress === "commit-then-drop") {
        advance();
        return { abort: true };
      }
      if (opts.onPress === "disconnect") {
        // the connection is gone for a while: nothing can be read, the move lands in the meantime, the reply is lost
        transport.setReadsFailing(true);
        setTimeout(() => {
          advance();
          transport.setReadsFailing(false);
        }, 6_000);
        return { abort: true };
      }
      advance();
      return { status: 200, body: { moved: false, stage: "regularSeason", autopiloted: [] } };
    });
    transport.setView({ isCommissioner: opts.commissioner, checkpoint: checkpointToken(server) });
    await page.reload();
    await expect(page.getByText("Controlled UI league", { exact: true })).toBeVisible();
    return {
      transport,
      presses,
      advances: () => advances,
      server: () => server,
      aheadOfThePage: () => {
        // the league moves on without this tab hearing of it (a second device, or the stream missed it)
        advances++;
        server = { ...server, seasonSegments: { ends: [4, 9, 13, 18], index: 1 } };
        transport.setState(server);
        transport.setView({ checkpoint: checkpointToken(server) });
      },
    };
  }

  test("another human seat has no advance control and sends nothing", async ({ page, origin }) => {
    const l = await league(page, origin, { commissioner: false });
    await expect(page.getByTestId("commissioner-advances")).toBeVisible();
    await expect(advanceButton(page)).toHaveCount(0);
    expect(l.presses).toEqual([]);
  });

  test("a response lost after the server committed: the screen finds the league moved, once, and does not resend", async ({ page, origin }) => {
    const l = await league(page, origin, { commissioner: true, onPress: "commit-then-drop" });
    await advanceButton(page).click();
    await expect(nextBlockControl(page)).toBeVisible({ timeout: 30_000 });
    expect(l.presses).toHaveLength(1);
    expect(l.advances()).toBe(1);
    expect(l.server().seasonSegments.index).toBe(1);
    await expect(page.getByText(/did not go through|Couldn.t reach/)).toHaveCount(0);
  });

  test("duplicate clicks send one press and advance once", async ({ page, origin }) => {
    const l = await league(page, origin, { commissioner: true, onPress: "plain" });
    await advanceButton(page).evaluate((el: HTMLButtonElement) => {
      el.click();
      el.click();
      el.click();
    });
    await expect(nextBlockControl(page)).toBeVisible();
    expect(l.presses).toHaveLength(1);
    expect(l.advances()).toBe(1);
  });

  test("a slow press shows progress, cannot be repeated meanwhile, and lands once", async ({ page, origin }) => {
    const l = await league(page, origin, { commissioner: true, onPress: "slow" });
    await advanceButton(page).click();
    const busy = page.getByRole("button", { name: /Simulating/ });
    await expect(busy).toBeVisible();
    await expect(busy).toBeDisabled();
    await expect(nextBlockControl(page)).toBeVisible({ timeout: 20_000 });
    expect(l.presses).toHaveLength(1);
    expect(l.advances()).toBe(1);
  });

  test("a stale checkpoint is refused, the original token is kept on the retry, and nothing is advanced twice", async ({ page, origin }) => {
    const l = await league(page, origin, { commissioner: true, onPress: "plain" });
    const token = checkpointToken(l.server());
    l.aheadOfThePage();
    await advanceButton(page).click();
    // the screen catches up to the league that already moved: it does not claim to have advanced it
    await expect(nextBlockControl(page)).toBeVisible({ timeout: 20_000 });
    expect(l.advances()).toBe(1);
    expect(l.presses.length).toBeGreaterThanOrEqual(1);
    for (const p of l.presses) expect(p.checkpoint, "every attempt names the checkpoint that was on screen at the press").toBe(token);
    expect(l.server().seasonSegments.index).toBe(1);
  });

  test("a disconnection that outlasts the press: reads fail, the move lands, the screen recovers by itself without a second press", async ({ page, origin }) => {
    test.setTimeout(120_000);
    const l = await league(page, origin, { commissioner: true, onPress: "disconnect" });
    await advanceButton(page).click();
    await expect(nextBlockControl(page)).toBeVisible({ timeout: 60_000 });
    expect(l.presses).toHaveLength(1);
    expect(l.advances()).toBe(1);
    await expect(page.getByRole("button", { name: /Simulating/ })).toHaveCount(0);
  });

  test("a simulation deadline on the server: a plain 'nothing was saved' answer, and the same press then goes through once", async ({ page, origin }) => {
    const l = await league(page, origin, { commissioner: true, onPress: "sim-timeout-once" });
    const token = checkpointToken(l.server());
    await advanceButton(page).click();
    await expect(page.getByText(/Nothing was saved\. Press again to retry/)).toBeVisible();
    // not stuck pending, not reported as a success, and nothing advanced
    await expect(page.getByRole("button", { name: /Simulating/ })).toHaveCount(0);
    expect(l.advances()).toBe(0);
    await expect(advanceButton(page)).toBeEnabled();
    await advanceButton(page).click();
    await expect(nextBlockControl(page)).toBeVisible({ timeout: 30_000 });
    expect(l.presses.map((p) => p.checkpoint)).toEqual([token, token]);
    expect(l.advances()).toBe(1);
  });
});
