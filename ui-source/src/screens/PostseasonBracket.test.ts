import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ isCommissioner: true }));
vi.mock("@/state/online", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isOnline: () => true,
  onlineSession: () => session,
}));

import { MockSimulationService } from "@/sim/MockSimulationService";
import { useStore } from "@/state/store";

import { PostseasonBracket } from "./PostseasonBracket";

/**
 * Online, one press by the commissioner plays each round. Whose team is still in the bracket decides who has a plan to set,
 * never whether the button is there: it used to be shown to GMs still alive only, so once the commissioner's team was out
 * nobody could play the next round.
 */
// a server render reads the store's initial state, so that object is what a test sets, and puts back
const initial = useStore.getInitialState();
const original = { ...initial };
afterEach(() => void Object.assign(initial, original));

function screen(opts: { commissioner: boolean; alive: boolean }): string {
  session.isCommissioner = opts.commissioner;
  const s = structuredClone(JSON.parse(JSON.stringify(useStore.getState()))) as ReturnType<typeof useStore.getState>;
  s.stage = "playoffs";
  const bracket = new MockSimulationService().seedBracket(s);
  bracket.roundsPlayed = 0;
  const teams = Object.keys(s.teams);
  const seeded = new Set([...bracket.seeds.AFC, ...bracket.seeds.NFC]);
  const code = teams.find((t) => seeded.has(t) === opts.alive)!;
  s.bracket = bracket;
  s.viewerGmId = "me";
  s.gms = [{ id: "me", name: "Me", teamCode: code, isHuman: true }] as never;
  s.readiness = { me: !opts.alive }; // the server marks a GM whose team is out as ready
  Object.assign(initial, s);
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(PostseasonBracket)));
}

describe("the control that plays an online playoff round", () => {
  it.each([true, false])("is the commissioner's, their own team alive or not (alive: %s)", (alive) => {
    const html = screen({ commissioner: true, alive });
    expect(html).toMatch(/<button[^>]*>Play the Wild Card<\/button>/);
    expect(html.includes("Your season is over")).toBe(!alive);
  });
  it.each([true, false])("is nobody else's (alive: %s)", (alive) => {
    const html = screen({ commissioner: false, alive });
    expect(html).not.toMatch(/Play the Wild Card/);
    expect(html).toContain('data-testid="commissioner-advances"');
  });
});
