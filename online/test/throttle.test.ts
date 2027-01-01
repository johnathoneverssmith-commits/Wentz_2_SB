import { clientAddressOf } from "../src/throttle.js";
import { beforeEach, describe, expect, it } from "vitest";

import {
  admitNameAttempt,
  clearAttempts,
  refundNameAttempt,
  resetThrottle,
  retryAfterSeconds,
  tooManyAttempts,
} from "../src/throttle.js";

describe("login throttle", () => {
  beforeEach(() => resetThrottle());

  it("allows a normal run of typos", () => {
    for (let i = 0; i < 10; i++) expect(tooManyAttempts("a|bob")).toBe(false);
  });

  it("stops the eleventh attempt in the window", () => {
    for (let i = 0; i < 10; i++) tooManyAttempts("a|bob");
    expect(tooManyAttempts("a|bob")).toBe(true);
  });

  it("keeps separate accounts separate", () => {
    for (let i = 0; i < 11; i++) tooManyAttempts("a|bob");
    // a different name from the same address is its own bucket, and a
    // different address entirely certainly is
    expect(tooManyAttempts("a|alice")).toBe(false);
    expect(tooManyAttempts("b|bob")).toBe(false);
  });

  it("forgives once the window passes", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 11; i++) tooManyAttempts("a|bob", t0);
    expect(tooManyAttempts("a|bob", t0)).toBe(true);
    expect(tooManyAttempts("a|bob", t0 + 16 * 60_000)).toBe(false);
  });

  it("clears on a correct password, so one bad night isn't a lockout", () => {
    for (let i = 0; i < 10; i++) tooManyAttempts("a|bob");
    clearAttempts("a|bob");
    expect(tooManyAttempts("a|bob")).toBe(false);
  });

  it("reports a sane retry-after", () => {
    const t0 = 2_000_000;
    tooManyAttempts("a|bob", t0);
    const secs = retryAfterSeconds("a|bob", t0);
    expect(secs).toBeGreaterThan(0);
    expect(secs).toBeLessThanOrEqual(15 * 60);
  });
});

describe("which address an attempt is counted against", () => {
  it("behind our proxy, rotating the client-supplied entries does not change the address", () => {
    const a = clientAddressOf("1.1.1.1, 9.9.9.9", "10.0.0.1", true);
    const b = clientAddressOf("2.2.2.2, 3.3.3.3, 9.9.9.9", "10.0.0.1", true);
    const c = clientAddressOf(["4.4.4.4", "9.9.9.9"], "10.0.0.1", true);
    expect([a, b, c]).toEqual(["9.9.9.9", "9.9.9.9", "9.9.9.9"]);
  });
  it("reached directly, the whole header is the caller's and is ignored", () => {
    expect(clientAddressOf("1.1.1.1", "203.0.113.5", false)).toBe("203.0.113.5");
    expect(clientAddressOf("2.2.2.2", "203.0.113.5", false)).toBe("203.0.113.5");
  });
  it("falls back to the socket when the proxy sent nothing usable", () => {
    expect(clientAddressOf(undefined, "10.0.0.1", true)).toBe("10.0.0.1");
    expect(clientAddressOf("", undefined, true)).toBe("unknown");
  });
});

describe("per-name guess budget", () => {
  beforeEach(() => resetThrottle());

  it("never blocks the first runs of unknown-device attempts, from any number of addresses", () => {
    for (let i = 0; i < 30; i++) expect(admitNameAttempt("Bob", 1_000)).toBe(0);
  });

  it("then slows to one attempt per slot instead of blocking for the window", () => {
    const t0 = 5_000_000;
    for (let i = 0; i < 30; i++) admitNameAttempt("bob", t0);
    expect(admitNameAttempt("bob", t0)).toBe(0); // the first over-budget attempt takes a slot
    const wait = admitNameAttempt("bob", t0 + 1_000);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(30);
    expect(admitNameAttempt("bob", t0 + 31_000)).toBe(0); // the next slot opens: a right password still gets through
  });

  it("bounds an attacker: a long burst yields only the free budget plus one guess per slot", () => {
    const t0 = 9_000_000;
    let admitted = 0;
    for (let ms = 0; ms < 15 * 60_000; ms += 100) if (admitNameAttempt("bob", t0 + ms) === 0) admitted += 1;
    expect(admitted).toBeLessThanOrEqual(30 + 15 * 2 + 1);
  });

  it("a correct sign-in refunds its unit, and another name is unaffected", () => {
    for (let i = 0; i < 30; i++) admitNameAttempt("bob", 1);
    refundNameAttempt("bob");
    expect(admitNameAttempt("bob", 1)).toBe(0);
    expect(admitNameAttempt("alice", 1)).toBe(0);
  });
});
