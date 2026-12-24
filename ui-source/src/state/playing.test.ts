import { describe, expect, it } from "vitest";

import { playing, playingText, untilPlayed, type PlayingAnswer } from "./playing";

const p = (done: number) => ({ done, total: 5, label: `week ${done + 5}` });
const sleep = async () => {};

describe("waiting for a block the server is playing", () => {
  it("follows it to the end, through a restart, and clears itself", async () => {
    const answers: (PlayingAnswer | Error)[] = [{ playing: p(1) }, new Error("restarting"), new Error("restarting"), { playing: p(3) }, { playing: null }];
    const shown: (number | undefined)[] = [];
    const out = await untilPlayed(p(0), async () => {
      shown.push(playing()?.done);
      const a = answers.shift()!;
      if (a instanceof Error) throw a;
      return a;
    }, { sleep });
    expect(out).toEqual({});
    expect(shown).toEqual([0, 1, 1, 1, 3]);
    expect(playing()).toBeNull();
  });
  it("passes on why the league did not move", async () => {
    expect(await untilPlayed(p(0), async () => ({ playing: null, failed: "Press again." }), { sleep })).toEqual({ failed: "Press again." });
  });
  it("gives up on a server that stays silent", async () => {
    await expect(untilPlayed(p(0), async () => { throw new Error("gone"); }, { sleep, everyMs: 10, giveUpMs: 50 })).rejects.toThrow("gone");
    expect(playing()).toBeNull();
  });
  it("says which week, and how many", () => {
    expect(playingText(p(2))).toBe("Simulating week 7 (3 of 5)…");
    expect(playingText({ done: 0, total: 1, label: "the playoff round" })).toBe("Simulating the playoff round…");
  });
});
