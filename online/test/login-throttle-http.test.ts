import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pool } from "../src/db.js";
import { server } from "../src/index.js";
import { resetThrottle } from "../src/throttle.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Login throttling, attacker path and legitimate-user path, over the real routes.
 *
 * The attacker submits failures under a victim's name from many addresses. They get only the name's small free budget
 * plus one guess per slot, and they cannot lock the victim out: a browser that signed in before (device cookie) is
 * never slowed by them, a new device with the right password gets through at the next slot, and a person fumbling
 * their own password is limited by their own address only.
 */
describe("login throttling over HTTP", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const victim = `thr_victim_${stamp}`;
  const bystander = `thr_by_${stamp}`;
  const PASSWORD = "correct horse battery";
  let reachable = false;
  let baseUrl = "";
  let victimDevice = "";

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    process.env.TRUST_PROXY = "1";
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (reachable) {
      delete process.env.TRUST_PROXY;
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      for (const n of [victim, bystander]) await pool.query(`DELETE FROM users WHERE name_folded = $1`, [n.toLowerCase()]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  const maybe = (title: string, fn: () => Promise<void>) =>
    it(url ? title : `${title} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 180_000);

  const login = (name: string, password: string, addr: string, cookie = "") =>
    fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": addr, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ name, password }),
    });
  const deviceOf = (res: Response) =>
    res.headers.getSetCookie().map((c) => c.split(";")[0]!).filter((c) => c.startsWith("dv_")).join("; ");

  maybe("an attacker rotating addresses gets a bounded guess rate and cannot lock the victim out", async () => {
    resetThrottle();
    for (const n of [victim, bystander]) {
      const r = await fetch(`${baseUrl}/auth/register`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "10.9.9.9" }, body: JSON.stringify({ name: n, password: PASSWORD }) });
      expect(r.status).toBe(200);
    }
    // the victim signs in once from their own laptop and keeps the device cookie
    const first = await login(victim, PASSWORD, "203.0.113.5");
    expect(first.status).toBe(200);
    victimDevice = deviceOf(first);
    expect(victimDevice).toMatch(/^dv_/);

    // attacker: 150 wrong guesses, each from a different address
    let admitted = 0;
    let throttled = 0;
    for (let i = 0; i < 150; i++) {
      const res = await login(victim, `wrong guess ${i}`, `198.51.100.${i % 250}`);
      await res.text();
      if (res.status === 401) admitted += 1;
      else if (res.status === 429) throttled += 1;
      else throw new Error(`unexpected ${res.status}`);
    }
    // a name's free budget (30) plus at most a slot or two in this short run — not 150 free guesses
    expect(admitted).toBeLessThanOrEqual(33);
    expect(throttled).toBeGreaterThanOrEqual(117);

    // the victim, known device, from a fresh address: signs in at once, however much the attacker has done
    const home = await login(victim, PASSWORD, "203.0.113.77", victimDevice);
    expect(home.status).toBe(200);
    // a wrong password from the known device is an ordinary 401, not a lockout
    expect((await login(victim, "typo", "203.0.113.77", victimDevice)).status).toBe(401);

    // a new device (no cookie) is slowed while the attack runs, but gets through at the next slot with the right password
    const fresh = await login(victim, PASSWORD, "192.0.2.50");
    expect([200, 429]).toContain(fresh.status);
    if (fresh.status === 429) {
      expect(Number(fresh.headers.get("retry-after"))).toBeLessThanOrEqual(30);
    }
  });

  maybe("one person fumbling their own password does not lock anyone else out", async () => {
    resetThrottle();
    for (let i = 0; i < 12; i++) await (await login(bystander, `typo ${i}`, "192.0.2.10")).text();
    // their own address is slowed after ten failures ...
    expect((await login(bystander, "typo", "192.0.2.10")).status).toBe(429);
    // ... but the same account from another address, and another account from theirs, are fine
    expect((await login(bystander, PASSWORD, "192.0.2.11")).status).toBe(200);
    expect((await login(victim, PASSWORD, "192.0.2.10")).status).toBe(200);
  });

  maybe("successful sign-ins do not eat the guess budget the attacker is draining", async () => {
    resetThrottle();
    for (let i = 0; i < 40; i++) expect((await login(victim, PASSWORD, `192.0.2.${100 + i}`)).status).toBe(200);
  });
});
