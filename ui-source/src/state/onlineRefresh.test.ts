import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { goLocal, isOnline, joinLeague, onlineSession, onLeagueChange } from "./online.ts";

/**
 * A change that was announced has to reach the screen even when the download it asks for fails: the connection that brought
 * the notice is often the one that has just come back.
 */
class FakeStream extends EventTarget {
  static CLOSED = 2;
  static last: FakeStream;
  readyState = 1;
  constructor() {
    super();
    FakeStream.last = this;
  }
  close() {}
  say(event: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
  }
}

let version = 1;
let status = 200;
let loads = 0;
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.useFakeTimers();
  [version, status, loads] = [1, 200, 0];
  vi.stubGlobal("EventSource", FakeStream);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/feed") || String(url).includes("/events")) return new Response(JSON.stringify({ events: [] }));
      loads++;
      if (status === 0) throw new TypeError("network");
      if (status !== 200) return new Response(JSON.stringify({ error: "no" }), { status });
      return new Response(JSON.stringify({ state: { gms: [] }, version: String(version), you: { gmId: "g", teamCode: "GB" }, waitingOn: [], league: { name: "L" } }));
    }),
  );
  await joinLeague("l1");
  loads = 0;
});
afterEach(() => {
  goLocal();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a change notice whose download fails", () => {
  it("is fetched again, waiting longer each time, until it arrives; then nothing more is fetched", async () => {
    const seen = vi.fn();
    const stop = onLeagueChange(seen);
    version = 2;
    status = 0;
    FakeStream.last.say("change", { version: "2", events: [] });
    await flush();
    expect(loads).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(loads).toBe(2);
    await vi.advanceTimersByTimeAsync(3_900);
    expect(loads, "the second wait is twice the first").toBe(2);
    status = 200;
    await vi.advanceTimersByTimeAsync(200);
    expect(loads).toBe(3);
    expect(onlineSession()!.version).toBe("2");
    expect(seen).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(loads).toBe(3);
    stop();
  });

  it("a newer notice during the wait is acted on at once", async () => {
    status = 503;
    FakeStream.last.say("change", { version: "2", events: [] });
    await flush();
    status = 200;
    version = 3;
    FakeStream.last.say("change", { version: "3", events: [] });
    await flush();
    expect(loads).toBe(2);
    expect(onlineSession()!.version).toBe("3");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(loads).toBe(2);
  });

  it("is not retried once the answer ended the session, or the GM left", async () => {
    status = 403;
    FakeStream.last.say("change", { version: "2", events: [] });
    await flush();
    expect(isOnline()).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(loads).toBe(1);
  });
});
