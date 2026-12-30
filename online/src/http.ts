/**
 * The smallest router that does the job, on `node:http`.
 *
 * The existing dev adapter (`server/index.ts`) is dependency-free by
 * deliberate choice, and this follows it: no framework, no middleware stack,
 * no body parser. What this one adds over that one is the three things a
 * multiplayer server can't do without — cookies, a caller identity, and
 * errors that come back as JSON a client can show a person.
 */
import { dirname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

import { deviceCookieFor, isKnownDevice, readSession, signSession, userById, type User } from "./auth.js";
import { ActionError } from "./db.js";
import { coalesces, once } from "./coalesce.js";

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  body: unknown;
  /** Null when nobody is signed in; `requireUser` is how handlers insist. */
  user: User | null;
  /** The verified session cookie behind `user`, when there was one. */
  session?: { issuedAt: number; jti?: string } | undefined;
}

export type Handler = (ctx: Ctx) => Promise<unknown>;

interface Route {
  method: string;
  /** `/leagues/:id/actions/trade` — `:name` segments become `params`. */
  pattern: string[];
  handler: Handler;
}

const routes: Route[] = [];

export function route(method: string, path: string, handler: Handler): void {
  routes.push({ method, pattern: path.split("/").filter(Boolean), handler });
}

export const get = (p: string, h: Handler) => route("GET", p, h);
export const post = (p: string, h: Handler) => route("POST", p, h);

/** Null when a segment is not valid percent-encoding. */
function matchSafe(method: string, path: string): ReturnType<typeof match> | null | "bad" {
  try {
    return match(method, path);
  } catch {
    return "bad";
  }
}

/**
 * The browser-sent cross-site check for state-changing requests.
 *
 * The session cookie is `SameSite=None` in production, so a third-party page
 * can make a browser send it. A request that names an `Origin` must name
 * ours (the configured client, or this server's own host); a body the way an
 * HTML form sends it (text/plain, urlencoded, multipart) is refused outright,
 * because the body is JSON and no real client sends it that way. Requests
 * with no `Origin` (scripts, tests, same-origin GET) are not browser
 * cross-site posts and pass.
 */
export function crossSiteRefusal(req: IncomingMessage): string | null {
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "null") {
    const allowed = new Set<string>();
    if (process.env.CLIENT_ORIGIN) allowed.add(process.env.CLIENT_ORIGIN.replace(/\/$/, ""));
    const host = req.headers.host;
    if (host) {
      allowed.add(`http://${host}`);
      allowed.add(`https://${host}`);
    }
    if (!allowed.has(origin)) return "Cross-site request refused.";
  } else if (origin === "null") {
    return "Cross-site request refused.";
  }
  const type = String(req.headers["content-type"] ?? "").toLowerCase();
  if (/^(text\/plain|multipart\/form-data|application\/x-www-form-urlencoded)/.test(type)) {
    return "Cross-site request refused.";
  }
  return null;
}

function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  const segs = path.split("/").filter(Boolean);
  for (const r of routes) {
    if (r.method !== method || r.pattern.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      const p = r.pattern[i]!;
      if (p.startsWith(":")) params[p.slice(1)] = decodeURIComponent(segs[i]!);
      else if (p !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const raw = part.slice(i + 1).trim();
      // a malformed escape in a cookie is a cookie nobody sent, not a crash
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(raw);
      } catch {
        out[part.slice(0, i).trim()] = raw;
      }
    }
  }
  return out;
}

/**
 * `SameSite=Lax` in dev, `SameSite=None; Secure` in production — and this
 * isn't a style choice, it's the difference between the cookie working and
 * silently not being sent.
 *
 * Locally the UI (`localhost:5173`) and the API (`localhost:8788`) are
 * different ports but the same *site* ("localhost"), so `Lax` covers them.
 * Deployed, they're two different subdomains of a host-provider domain
 * (`onrender.com`), which is on the public suffix list — so each subdomain
 * is its own site, and a cross-site `fetch(..., {credentials:'include'})`
 * is exactly the request `Lax` exists to hold back. `None` is what a cookie
 * needs to survive a real cross-origin API call, and browsers require
 * `Secure` alongside it — which Render's HTTPS gives for free.
 */
const cookieAttrs = (): string =>
  process.env.NODE_ENV === "production" ? "SameSite=None; Secure" : "SameSite=Lax";

/** Add a Set-Cookie without discarding one already queued on this response. */
function addCookie(res: ServerResponse, line: string): void {
  const prior = res.getHeader("Set-Cookie");
  const list = prior === undefined ? [] : Array.isArray(prior) ? prior.map(String) : [String(prior)];
  res.setHeader("Set-Cookie", [...list.filter((c) => c.split("=")[0] !== line.split("=")[0]), line]);
}

export function setSessionCookie(res: ServerResponse, token: string): void {
  // HttpOnly so a script can't read it either way.
  addCookie(res, `sid=${token}; Path=/; HttpOnly; ${cookieAttrs()}; Max-Age=${30 * 86_400}`);
}

export function clearSessionCookie(res: ServerResponse): void {
  addCookie(res, `sid=; Path=/; HttpOnly; ${cookieAttrs()}; Max-Age=0`);
}

/** Mark this browser as one that has signed in as `name` (see auth.ts, deviceCookieFor). */
export function setDeviceCookie(res: ServerResponse, name: string): void {
  const d = deviceCookieFor(name);
  addCookie(res, `${d.cookie}=${d.value}; Path=/; HttpOnly; ${cookieAttrs()}; Max-Age=${180 * 86_400}`);
}

export function isKnownDeviceFor(req: IncomingMessage, name: string): boolean {
  return isKnownDevice(cookies(req)[deviceCookieFor(name).cookie], name);
}

export function requireUser(ctx: Ctx): User {
  if (!ctx.user) throw new ActionError("Sign in first.", 401);
  return ctx.user;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // a franchise action is a few hundred bytes; anything near a megabyte is
    // either a bug or someone poking at us
    if (size > 1_000_000) throw new ActionError("Request too large.", 413);
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ActionError("Body wasn't valid JSON.", 400);
  }
}

/**
 * The built UI, from this server's own origin — when `SERVE_UI` names the
 * built `index.html` (the build is a single file, and the app routes by hash,
 * so one page is all it needs).
 *
 * Served from a second host, the UI makes cross-site requests and the session
 * cookie is a third-party cookie. Safari blocks those outright, so a GM on an
 * iPhone or a Mac could not stay signed in at all. From the same origin the
 * cookie is first-party everywhere. Build the UI with `VITE_LEAGUE_API=""`
 * so it calls this origin.
 */
let uiPage: { path: string; html: Buffer; zipped: Buffer } | null = null;

/**
 * Which built UI to serve, if any. `SERVE_UI` names it; on Render the web
 * service builds one at install time (`scripts/render-build-ui.mjs`) and it
 * is served without anyone having to set the variable.
 */
const uiPath: string | undefined =
  process.env.SERVE_UI ||
  (process.env.RENDER && existsSync("ui-source/dist/index.html") ? "ui-source/dist/index.html" : undefined);
async function sendUi(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (!uiPage || uiPage.path !== path) {
    const html = await readFile(path);
    uiPage = { path, html, zipped: await gzipAsync(html, { level: 9 }) };
  }
  const gz = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache",
    ...(gz ? { "content-encoding": "gzip" } : {}),
  });
  res.end(req.method === "HEAD" ? undefined : gz ? uiPage.zipped : uiPage.html);
}

/**
 * The browser simulation engine, beside the page (issue #74 Phase 4b): the worker script, the model artifacts
 * and the player pool, as files named by their content hash, plus the manifest that says which are current.
 * Only those exact names are served, from the built UI's `sim-engine/` directory, so a request can't reach
 * anything else. A hashed file never changes under its name, so it is cached for good; the manifest is
 * revalidated every time, which is how a new engine reaches a browser that has an old one.
 */
const SIM_ENGINE_FILE = /^\/sim-engine\/(manifest\.json|sim-worker\.[0-9a-f]{12}\.js|engine-artifacts\.[0-9a-f]{12}\.json|pool\.[0-9a-f]{12}\.json)$/;
const simEngineCache = new Map<string, { raw: Buffer; zipped: Buffer }>();
async function sendSimEngine(req: IncomingMessage, res: ServerResponse, uiFile: string, name: string): Promise<void> {
  const path = join(dirname(uiFile), "sim-engine", name);
  let hit = simEngineCache.get(path);
  if (!hit) {
    let raw: Buffer;
    try {
      raw = await readFile(path);
    } catch {
      res.writeHead(404, { "cache-control": "no-cache" }).end();
      return;
    }
    hit = { raw, zipped: await gzipAsync(raw, { level: 9 }) };
    // the manifest is the one file that changes under its name (on a redeploy, which restarts this process)
    if (simEngineCache.size > 16) simEngineCache.clear();
    simEngineCache.set(path, hit);
  }
  const gz = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  res.writeHead(200, {
    "content-type": name.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/json; charset=utf-8",
    "cache-control": name === "manifest.json" ? "no-cache" : "public, max-age=31536000, immutable",
    vary: "accept-encoding",
    ...(gz ? { "content-encoding": "gzip" } : {}),
  });
  res.end(req.method === "HEAD" ? undefined : gz ? hit.zipped : hit.raw);
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await handleInner(req, res);
  } catch (err) {
    // last line of defence: nothing a request does may take the process down
    // eslint-disable-next-line no-console
    console.error(`${req.method} ${req.url}`, err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Something went wrong on our side." }));
    } else res.end();
  }
}

async function handleInner(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = process.env.CLIENT_ORIGIN;
  if (origin) {
    // credentials mean we can't use `*`; the client origin is configured
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (uiPath && (req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
    await sendUi(req, res, uiPath);
    return;
  }
  const engineFile = SIM_ENGINE_FILE.exec(url.pathname);
  if (uiPath && engineFile && (req.method === "GET" || req.method === "HEAD")) {
    await sendSimEngine(req, res, uiPath, engineFile[1]!);
    return;
  }
  // the push notifications' service worker and the app manifest, beside the
  // page (`ui-source/public/`; a worker has to come from the page's origin)
  const asset = { "/sw.js": "text/javascript; charset=utf-8", "/manifest.webmanifest": "application/manifest+json" }[url.pathname];
  if (uiPath && req.method === "GET" && asset) {
    try {
      const body = await readFile(join(dirname(uiPath), url.pathname.slice(1)));
      res.writeHead(200, { "content-type": asset, "cache-control": "no-cache" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
    return;
  }
  const refusal = crossSiteRefusal(req);
  if (refusal) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: refusal }));
    return;
  }
  const found = matchSafe(req.method ?? "GET", url.pathname);
  if (found === "bad") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Malformed URL." }));
    return;
  }
  if (!found) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `No route for ${req.method} ${url.pathname}` }));
    return;
  }

  try {
    const session = readSession(cookies(req).sid);
    const ctx: Ctx = {
      req,
      res,
      url,
      params: found.params,
      body: await readBody(req),
      user: session ? await userById(session.userId, session.issuedAt, session.jti) : null,
      session: session ? { issuedAt: session.issuedAt, ...(session.jti ? { jti: session.jti } : {}) } : undefined,
    };
    // A session lasted thirty days from sign-in however much it was used, so
    // a GM who played every day was signed out mid-league once a month. Any
    // request on a session more than a day old renews it: thirty days from
    // the last visit, not the first.
    if (session && ctx.user && Date.now() - session.issuedAt > 86_400_000) {
      setSessionCookie(res, signSession(ctx.user.id, session.jti));
    }
    const handler = async () => found.route.handler(ctx);
    const out = await (ctx.user && coalesces(req.method, url.pathname) ? once(ctx.user.id, url.pathname, ctx.body, handler) : handler());
    if (res.headersSent) return;
    await sendJson(req, res, JSON.stringify(out ?? { ok: true }));
  } catch (err) {
    const status = err instanceof ActionError ? err.status : 500;
    if (status === 500) {
      // eslint-disable-next-line no-console
      console.error(`${req.method} ${url.pathname}`, err);
    }
    if (res.headersSent) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error:
          status === 500
            ? // a bare "something went wrong" left the GM guessing whether
              // their move counted; the league's own page is the answer
              "Something went wrong on our side. Reload to see where things stand, then try again."
            : (err as Error).message,
      }),
    );
  }
}

/**
 * A JSON body, gzipped when the client takes it and it's worth it.
 *
 * A league read is ~2.6 MB of JSON (every player, every game) and every
 * action fetches one: uncompressed, on a free-tier host and a phone
 * connection, that was most of why a click took seconds. League JSON
 * compresses about ten to one.
 */
async function sendJson(req: IncomingMessage, res: ServerResponse, body: string): Promise<void> {
  const accepts = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  if (accepts && body.length > 2048) {
    // level 1: most of the size win for a fraction of the CPU, which the
    // free tier (0.1 CPU) has much less of than it has bandwidth
    // off the event loop: several GMs pulling a league after the same change
    // compressed megabytes back to back, and every other request waited
    const zipped = await gzipAsync(body, { level: 1 });
    res.writeHead(200, {
      "content-type": "application/json",
      "content-encoding": "gzip",
      vary: "accept-encoding",
    });
    res.end(zipped);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(body);
}
