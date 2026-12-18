import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createServer } from "node:http";

import { get, handle, post } from "../src/http.js";

post("/t/echo", async () => ({ ok: true }));
get("/leagues/:id/stream", async (ctx) => ({ id: ctx.params.id }));
const server = createServer((req, res) => void handle(req, res));

let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));

describe("transport hardening", () => {
  it("a malformed percent-escape in the path is a 400, not an unhandled rejection", async () => {
    const res = await fetch(`${base}/leagues/%E0%A4%A/stream`);
    expect(res.status).toBe(400);
  });

  it("a cross-site form post (text/plain JSON) is refused before it reaches a handler", async () => {
    const res = await fetch(`${base}/t/echo`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ name: "x", password: "y" }),
    });
    expect(res.status).toBe(415);
    const withOrigin = await fetch(`${base}/t/echo`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: "{}",
    });
    expect(withOrigin.status).toBe(403);
  });

  it("a foreign Origin on a POST is refused when CLIENT_ORIGIN is configured", async () => {
    process.env.CLIENT_ORIGIN = "https://app.example";
    try {
      const res = await fetch(`${base}/t/echo`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      });
      expect(res.status).toBe(403);
      const ok = await fetch(`${base}/t/echo`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example" },
        body: "{}",
      });
      expect(ok.status).toBe(200);
    } finally {
      delete process.env.CLIENT_ORIGIN;
    }
  });
});
