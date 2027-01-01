import { describe, expect, it } from "vitest";

import { GIVE_UP_MS, keepAwake, PING_EVERY_MS } from "../src/keepAwake.js";

/** The server asking for itself while a betting book is unfinished: only then, at most every ten minutes, and not for ever. */
function setup(answers = () => true) {
  const clock = { at: 1_000_000 };
  const asked: string[] = [];
  const k = keepAwake({ url: "https://league.example", now: () => clock.at, ping: async (url) => (asked.push(url), answers()) });
  /** let `ms` pass a minute at a time, the runner saying `state` as it goes */
  const run = async (ms: number, state?: "replayed" | "stuck" | "none") => {
    for (let t = 0; t < ms; t += 60_000) {
      if (state) k.note(state);
      await k.tick();
      clock.at += 60_000;
    }
  };
  return { k, asked, run };
}

describe("keeping a free server awake", () => {
  it("asks only while a book has replays left, every ten minutes, on the route that reads nothing", async () => {
    const { k, asked, run } = setup();
    await run(PING_EVERY_MS * 3);
    await run(PING_EVERY_MS, "none");
    expect(asked).toEqual([]);
    await run(PING_EVERY_MS * 3, "replayed");
    expect(asked).toEqual(Array(3).fill("https://league.example/ping"));
    await run(PING_EVERY_MS * 3, "none");
    expect(asked).toHaveLength(3);
    k.stop();
  });

  it("gives up after hours without a replay, and starts again when one is made", async () => {
    const { k, asked, run } = setup();
    await run(GIVE_UP_MS * 2, "stuck");
    expect(asked).toHaveLength(GIVE_UP_MS / PING_EVERY_MS);
    await run(PING_EVERY_MS, "replayed");
    expect(asked).toHaveLength(GIVE_UP_MS / PING_EVERY_MS + 1);
    k.stop();
  });

  it("gives up after hours of requests nobody answers, replays or not", async () => {
    const { k, asked, run } = setup(() => false);
    await run(GIVE_UP_MS * 2, "stuck");
    const tried = asked.length;
    expect(tried).toBe(GIVE_UP_MS / PING_EVERY_MS);
    await run(GIVE_UP_MS, "stuck");
    expect(asked).toHaveLength(tried);
    k.stop();
  });

  it("a book worked at for longer than the limit is kept awake to its end", async () => {
    const { k, asked, run } = setup();
    await run(GIVE_UP_MS * 2, "replayed");
    expect(asked).toHaveLength((GIVE_UP_MS * 2) / PING_EVERY_MS);
    k.stop();
  });
});
