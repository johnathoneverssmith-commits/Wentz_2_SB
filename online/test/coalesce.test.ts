import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { coalesces, once } from "../src/coalesce.js";
import { signSession } from "../src/auth.js";
import { pool } from "../src/db.js";
import { server } from "../src/index.js";
import { prepareDatabase } from "./requireDatabase.js";

/** A repeat click is one request: the rule itself, and two identical "create league" presses over real HTTP. */
const held = () => {
  let done!: (v: number) => void;
  const answer = new Promise<number>((r) => (done = r));
  return { answer, done };
};

describe("joining a request that is still being worked on", () => {
  it("runs it once, for the same user, path and body only", async () => {
    let runs = 0;
    const h = held();
    const run = () => (runs++, h.answer);
    const all = [once("u", "/p", { a: 1 }, run), once("u", "/p", { a: 1 }, run), once("v", "/p", { a: 1 }, run), once("u", "/q", { a: 1 }, run), once("u", "/p", { a: 2 }, run), once("u", "/p", { a: 1 }, run)];
    expect(runs).toBe(5);
    h.done(3);
    expect(await Promise.all(all)).toEqual([3, 3, 3, 3, 3, 3]);
    await once("u", "/p", { a: 1 }, async () => runs++);
    expect(runs).toBe(6);
  });

  it("shares a refusal and forgets it", async () => {
    let runs = 0;
    const fail = async () => {
      runs++;
      throw new Error("no");
    };
    const both = await Promise.allSettled([once("u", "/f", null, fail), once("u", "/f", null, fail)]);
    expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(runs).toBe(1);
    await expect(once("u", "/f", null, fail)).rejects.toThrow("no");
    expect(runs).toBe(2);
  });

  it("applies to league writes only, and never to a toggle", () => {
    expect(coalesces("POST", "/leagues")).toBe(true);
    expect(coalesces("POST", "/leagues/x/actions/reveal-round")).toBe(true);
    expect(coalesces("GET", "/leagues/x")).toBe(false);
    expect(coalesces("POST", "/auth/login")).toBe(false);
    expect(coalesces("POST", "/leagues/x/actions/draft-target")).toBe(false);
  });
});

describe("over HTTP", () => {
  let base = "";
  let reachable = false;
  let user = "";
  beforeAll(async () => {
    reachable = (await prepareDatabase(pool)).reachable;
    if (!reachable) return;
    const name = `repeat-${Date.now()}`;
    user = `u-${name}`;
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $2, $2, 'x', 'x')`, [user, name]);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    if (!reachable) return;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await pool.query(`DELETE FROM leagues WHERE commissioner = $1`, [user]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [user]);
  });

  it("two identical presses make one league; a different one makes another", async (t) => {
    if (!reachable) return t.skip();
    const create = (name: string) =>
      fetch(`${base}/leagues`, { method: "POST", headers: { "content-type": "application/json", cookie: `sid=${signSession(user)}` }, body: JSON.stringify({ name, humans: 3 }) });
    const same = await Promise.all([create("Twice"), create("Twice")]);
    const bodies = await Promise.all(same.map((r) => r.text()));
    expect(same.map((r) => r.status), bodies.join(" ")).toEqual([200, 200]);
    expect(bodies[0]).toBe(bodies[1]);
    await create("Another");
    const n = (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM leagues WHERE commissioner = $1`, [user])).rows[0]!.n;
    expect(n).toBe(2);
  });
});
