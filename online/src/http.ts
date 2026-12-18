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

import { readSession, signSession, userById, type User } from "./auth.js";
import { ActionError } from "./db.js";

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  body: unknown;
  /** Null when nobody is signed in; `requireUser` is how handlers insist. */
  user: User | null;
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

function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  const segs = path.split("/").filter(Boolean);
  for (const r of routes) {
    if (r.method !== method || r.pattern.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      const p = r.pattern[i]!;
      if (p.startsWith(":")) {
        try {
          params[p.slice(1)] = decodeURIComponent(segs[i]!);
        } catch {
          // a stray "%" in a path is a bad request, not a crash: this runs
          // outside the handler's try, so a throw here was an unhandled rejection
          throw new ActionError("That address isn't valid.", 400);
        }
      }
      else if (p !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const raw = part.slice(i + 1).trim();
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

export function setSessionCookie(res: ServerResponse, token: string): void {
  // HttpOnly so a script can't read it either way.
  res.setHeader(
    "Set-Cookie",
    `sid=${token}; Path=/; HttpOnly; ${cookieAttrs()}; Max-Age=${30 * 86_400}`,
  );
}

export function clearSessionCookie(res: ServerResponse): void {
  res.setHeader("Set-Cookie", `sid=; Path=/; HttpOnly; ${cookieAttrs()}; Max-Age=0`);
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

/**
 * Cross-site request forgery. In production the session cookie is
 * `SameSite=None` (the API and UI can be different sites), so a browser attaches
 * it to a request made by ANY page. CORS only stops a page *reading* the answer;
 * a form post with `Content-Type: text/plain` and a JSON body is a "simple"
 * request that is sent without a preflight, and `readBody` parsed it all the
 * same, so a third-party page could have a signed-in GM sign, trade or release.
 *
 * Two independent checks, either of which closes that: a body must declare
 * itself JSON (a cross-site page cannot send that without a preflight, which
 * CORS then refuses), and a browser-supplied `Origin` must be this server's own
 * or the configured client's. A request with no `Origin` is not a browser
 * cross-site request (curl, tests, same-origin GETs).
 */
function guardCrossSite(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    const allowed = new Set<string>();
    if (process.env.CLIENT_ORIGIN) allowed.add(process.env.CLIENT_ORIGIN.replace(/\/$/, ""));
    if (req.headers.host) {
      allowed.add(`https://${req.headers.host}`);
      allowed.add(`http://${req.headers.host}`);
    }
    if (!allowed.has(origin)) throw new ActionError("This request came from another site.", 403);
  } else if (origin === "null") {
    throw new ActionError("This request came from another site.", 403);
  }
  const length = Number(req.headers["content-length"] ?? 0);
  const chunked = req.headers["transfer-encoding"] != null;
  if ((length > 0 || chunked) && !/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    throw new ActionError("Send JSON with a JSON content type.", 415);
  }
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
  let found: ReturnType<typeof match>;
  try {
    found = match(req.method ?? "GET", url.pathname);
  } catch (err) {
    res.writeHead((err as ActionError).status ?? 400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: (err as Error).message }));
    return;
  }
  if (!found) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `No route for ${req.method} ${url.pathname}` }));
    return;
  }

  try {
    if (req.method === "POST") guardCrossSite(req);
    const session = readSession(cookies(req).sid);
    const ctx: Ctx = {
      req,
      res,
      url,
      params: found.params,
      body: await readBody(req),
      user: session ? await userById(session.userId, session.issuedAt) : null,
    };
    // A session lasted thirty days from sign-in however much it was used, so
    // a GM who played every day was signed out mid-league once a month. Any
    // request on a session more than a day old renews it: thirty days from
    // the last visit, not the first.
    if (session && ctx.user && Date.now() - session.issuedAt > 86_400_000) {
      setSessionCookie(res, signSession(ctx.user.id));
    }
    const out = await found.route.handler(ctx);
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
