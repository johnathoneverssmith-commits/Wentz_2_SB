import type { Page } from "@playwright/test";

import { readSaveText } from "./idb.ts";
import { SAVE_KEY } from "./test.ts";

/** What the saved league says about free agency and the human GM's choices, read in the page. */
export interface SavedMarket {
  stage: string;
  season: number | null;
  /** The viewer's team code. */
  me: string | null;
  /** The viewer GM's "sit this stage out" choices, as saved. */
  skips: { freeAgency?: boolean; tradeDeadline?: boolean };
  /** The turn-based market, or null when none is open or kept. */
  event: null | {
    round: number;
    complete: boolean;
    /** The team whose turn it is, or null when nobody's is. */
    onTheClock: string | null;
    /** Offers the viewer's team has made, across every round. */
    myOffers: number;
    signed: number;
  };
  /** Players on the viewer's roster who have not retired. */
  rosterCount: number;
}

/** Reads the league the app has saved in this browser, reduced to the free-agency fields. Parsed in the page. */
export async function readMarket(page: Page): Promise<SavedMarket | null> {
  const stored = await readSaveText(page, SAVE_KEY);
  if (stored == null) return null;
  return page.evaluate((raw) => {
    const s = (JSON.parse(raw) as { state: Record<string, any> }).state;
    const gm = (s.gms as Array<{ id: string; teamCode?: string; skips?: { freeAgency?: boolean; tradeDeadline?: boolean } }>).find((g) => g.id === s.viewerGmId);
    const me = gm?.teamCode ?? null;
    const e = s.freeAgencyEvent as null | { round: number; complete: boolean; order: string[]; turnIndex: number; offers: Record<string, Array<{ teamCode: string }>>; signed: unknown[] };
    const players = Object.values(s.players as Record<string, { nfl_team: string | null; retired?: boolean }>);
    return {
      stage: s.stage as string,
      season: (s.season ?? null) as number | null,
      me,
      skips: gm?.skips ?? {},
      event: e
        ? {
            round: e.round,
            complete: e.complete,
            onTheClock: e.complete ? null : (e.order[e.turnIndex] ?? null),
            myOffers: Object.values(e.offers).flat().filter((o) => o.teamCode === me).length,
            signed: e.signed.length,
          }
        : null,
      rosterCount: me ? players.filter((p) => p.nfl_team === me && !p.retired).length : 0,
    };
  }, stored);
}

/**
 * The offseason coaching market (`coachingHiring`) sits between free agency's summary and training camp, one
 * turn per team like free agency. A spec that is about something else just plays its own turns by passing — the
 * CPU teams hire around it, and the market ends after a round with no hire (at most six rounds).
 */
export async function passThroughCoachingMarket(page: Page): Promise<void> {
  const pass = page.getByRole("button", { name: "Pass this turn" });
  const stage = async (): Promise<string | undefined> => (await readMarket(page))?.stage;
  for (let i = 0; i < 80; i++) {
    const now = await stage();
    if (now !== "coachingHiring") return;
    if (!(await pass.count())) {
      // the board lives on the Available tab
      const tab = page.getByText(/Available \(/).first();
      if (await tab.count()) await tab.click().catch(() => {});
    }
    if ((await pass.count()) && (await pass.first().isEnabled())) await pass.first().click();
    await page.waitForTimeout(400);
  }
  throw new Error(`the coaching market did not end: still ${await stage()}`);
}
