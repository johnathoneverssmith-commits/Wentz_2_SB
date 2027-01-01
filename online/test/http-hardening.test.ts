import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { crossSiteRefusal, handle } from "../src/http.js";
import "../src/index.js"; // registers the routes

const req = (method: string, headers: Record<string, string>) =>
  ({ method, headers }) as unknown as Parameters<typeof crossSiteRefusal>[0];

describe("cross-site refusal", () => {
  it("lets GETs, header-less scripts and the configured origin through", () => {
    expect(crossSiteRefusal(req("GET", { origin: "https://evil.example" }))).toBeNull();
    expect(crossSiteRefusal(req("POST", { host: "api.test", "content-type": "application/json" }))).toBeNull();
    expect(crossSiteRefusal(req("POST", { host: "api.test", origin: "https://api.test" }))).toBeNull();
  });
  it("refuses a foreign or null origin on a POST", () => {
    expect(crossSiteRefusal(req("POST", { host: "api.test", origin: "https://evil.example" }))).not.toBeNull();
    expect(crossSiteRefusal(req("POST", { host: "api.test", origin: "null" }))).not.toBeNull();
  });
  it("refuses a form-encoded body even with no origin", () => {
    expect(crossSiteRefusal(req("POST", { host: "api.test", "content-type": "text/plain;charset=UTF-8" }))).not.toBeNull();
  });
});

describe("malformed URLs", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    server = createServer((q, s) => void handle(q, s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("answers 400 and keeps serving", async () => {
    expect((await fetch(`${base}/leagues/%E0%A4%A`)).status).toBe(400);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
  it("tolerates a malformed cookie", async () => {
    expect((await fetch(`${base}/nope`, { headers: { cookie: "sid=%E0%A4%A" } })).status).toBe(404);
  });
});

describe("cross-site refusal, by deployment topology", () => {
  const withClient = (value: string | undefined, fn: () => void) => {
    const before = process.env.CLIENT_ORIGIN;
    if (value === undefined) delete process.env.CLIENT_ORIGIN;
    else process.env.CLIENT_ORIGIN = value;
    try {
      fn();
    } finally {
      if (before === undefined) delete process.env.CLIENT_ORIGIN;
      else process.env.CLIENT_ORIGIN = before;
    }
  };
  it("split deployment: the configured UI origin is allowed (trailing slash tolerated), siblings and lookalikes are not", () => {
    withClient("https://ui.example.com/", () => {
      const post = (origin: string) => crossSiteRefusal(req("POST", { host: "api.example.com", origin, "content-type": "application/json" }));
      expect(post("https://ui.example.com")).toBeNull();
      expect(post("https://evil.example.com")).not.toBeNull();
      expect(post("https://sibling.example.com")).not.toBeNull();
      expect(post("https://ui.example.com.evil.test")).not.toBeNull();
      expect(post("http://ui.example.com")).not.toBeNull();
      expect(post("https://ui.example.com:8443")).not.toBeNull();
    });
  });
  it("same-origin deployment: the server's own host is allowed, any other origin is not", () => {
    withClient(undefined, () => {
      const post = (origin?: string) =>
        crossSiteRefusal(req("POST", { host: "game.example.com", ...(origin ? { origin } : {}), "content-type": "application/json" }));
      expect(post("https://game.example.com")).toBeNull();
      expect(post("https://evil.example.com")).not.toBeNull();
      expect(post()).toBeNull(); // no Origin: a script or test, not a browser cross-site post
      expect(post("null")).not.toBeNull();
    });
  });
  it("urlencoded and multipart bodies are refused as well, with or without an Origin", () => {
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain"]) {
      expect(crossSiteRefusal(req("POST", { host: "api.test", "content-type": type }))).not.toBeNull();
    }
  });
});
