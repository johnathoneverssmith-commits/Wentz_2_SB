import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useStore } from "@/state/store";
import { TradeProposal } from "./TradeProposal";

afterEach(() => vi.restoreAllMocks());

/** The rule is `transactionWindows.ts`: the Trade Deadline window and nothing else. */
describe("the trade history page", () => {
  it("does not promise trading at any other time than the deadline", () => {
    vi.spyOn(console, "error").mockImplementation(() => {}); // useLayoutEffect on the server
    const initial = useStore.getInitialState();
    // a static render reads the store's initial state, so that is the one with a team here
    const gms = initial.gms;
    initial.gms = gms.map((g) => (g.id === initial.viewerGmId ? { ...g, teamCode: "GB" } : g));
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TradeProposal)));
    initial.gms = gms;
    expect(html).toContain("Trades are made once a season, in the Trade Deadline room");
    expect(html).not.toMatch(/opens again|while this stretch of the season|next break in the season/);
  });
});
