import { describe, expect, it } from "vitest";

import type { RandomEvent } from "@/domain";
import { cardsCheckpoint, openedEvents, rememberRevealed, revealedEvents, revealKey } from "./eventReveals";
import { shopConfirm, SHOP_CLOSED } from "./fortuneText";

const events = [{ id: "a" }, { id: "b" }] as RandomEvent[];
const league = (checkpoints: string[]) =>
  ({ season: 2026, randomEvents: { rolls: Object.fromEntries(checkpoints.map((c) => [`2026|${c}`, {}])) } }) as never;

describe("what the fortune shop may say about a roll", () => {
  it("names nothing whose card is still face down, and only what was clicked open", () => {
    const s = league(["preseason"]);
    expect(openedEvents(s, "2026|preseason", events, new Set())).toEqual({ shown: [], faceDown: true });
    expect(openedEvents(s, "2026|preseason", events, new Set(["b"]))).toEqual({ shown: [events[1]], faceDown: true });
    expect(openedEvents(s, "2026|preseason", events, new Set(["a", "b"]))).toEqual({ shown: events, faceDown: false });
  });

  it("shows a roll whose cards are no longer offered anywhere", () => {
    const s = league(["preseason", "deadline"]);
    expect(cardsCheckpoint(s)).toBe("deadline");
    expect(openedEvents(s, "2026|preseason", events, new Set()).faceDown).toBe(false);
    expect(openedEvents(s, "2025|deadline", events, new Set()).faceDown).toBe(false);
    expect(openedEvents(s, "2026|deadline", events, new Set()).shown).toEqual([]);
  });

  it("keeps each league's and team's clicks apart", () => {
    const mine = revealKey("l1", "GB");
    rememberRevealed(mine, ["a"]);
    rememberRevealed(mine, ["b"]);
    expect([...revealedEvents(mine)].sort()).toEqual(["a", "b"]);
    expect(revealedEvents(revealKey("l1", "KC")).size).toBe(0);
    expect(revealedEvents(revealKey("l2", "GB")).size).toBe(0);
  });
});

describe("fortune shop wording", () => {
  it("says the season-long bar before a jinx, and the block's before a boost", () => {
    expect(shopConfirm("jinx", "Jinx", 100, "Chicago", false)).toContain("bet on Chicago for the rest of the season");
    expect(shopConfirm("boost", "Boost", 100, "Chicago", false)).toContain("for the block it lands in");
    expect(shopConfirm("boost", "Boost", 1100, "Chicago", true)).toContain("for either block it lands in");
  });

  it("says who can open a closed shop", () => {
    expect(SHOP_CLOSED).toContain("commissioner can turn it on");
  });
});
