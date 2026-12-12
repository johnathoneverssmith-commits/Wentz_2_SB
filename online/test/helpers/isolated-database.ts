import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

import pg from "pg";

// The driver's own resolution of a connection string (query overrides, PGHOST/PGPORT fallbacks): what pg will actually
// dial is what we validate, not what `new URL(raw).hostname` says.
const ConnectionParameters = createRequire(import.meta.url)("pg/lib/connection-parameters") as new (c: string) => {
  host?: string;
  port?: number;
};

/**
 * Disposable databases for a suite that must not share league tables with any other test file.
 *
 * Why: `sweep()` (the deadline sweep) acts on EVERY league in its database whose deadline has passed. In the shared
 * test database, files run in parallel and several set an expired deadline on purpose, so a suite that sweeps could
 * play another file's league, and another file's sweep could play this suite's.
 *
 * What it does: connects to the server named by DATABASE_URL (or TEST_DATABASE_URL), runs `CREATE DATABASE` for two
 * brand-new, uniquely named databases (the suite's own, and an "outside" one that stands for every league the suite
 * must not touch), and applies `schema.sql` to each. `CREATE DATABASE` fails if the name exists, so it can never
 * adopt a database that was already there; `dispose` drops only the names this call created.
 *
 * Safety: refuses to run unless the server pg will actually connect to is loopback (localhost / 127.0.0.1 / ::1),
 * judged on the driver's effective configuration (see assertLocalDatabaseUrl). This is a guard against mistakes, not
 * proof of what the server holds: a tunnel to a remote server on localhost passes. Use a throwaway/CI server. No fallback to the shared database: if isolation cannot be set up, it
 * throws. The shared database is touched only to issue CREATE/DROP DATABASE and to read `pg_stat_activity`.
 *
 * The schema is applied here, once per fresh database that nothing else can reach, so it cannot deadlock with another
 * file (the reason `no-schema-in-suites.test.ts` keeps schema DDL out of the suites themselves; this helper is not a suite).
 */
export interface IsolatedDatabases {
  /** the suite's own database */
  target: { name: string; url: string };
  /** a second database, never given to the suite's code; holds a league that is already overdue */
  outside: { name: string; url: string };
  /** open sessions on each database right now (own session excluded) */
  sessions(): Promise<{ target: number; outside: number }>;
  /** drops what this call created; returns what was dropped and any sessions that were still open */
  dispose(): Promise<{ dropped: string[]; sessionsBeforeDrop: { target: number; outside: number } }>;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function sameServerUrl(base: string, database: string): string {
  const u = new URL(base);
  u.pathname = `/${database}`;
  const out = u.toString();
  assertLocalDatabaseUrl(out); // the string handed to pg is validated, not only the one it was derived from
  return out;
}

/** query keys that move the destination; refused whatever their case, encoding or number (duplicates, `%68ost`) */
const DESTINATION_KEYS = new Set(["host", "hostaddr"]);

/**
 * Validates the connection exactly as pg will resolve it. Rejects: no URL, NODE_ENV=production, a non-postgres URL,
 * any `host`/`hostaddr` query parameter (decoded, case-insensitive, any count), and any effective host that is not
 * loopback by name (which covers a socket path, an empty host that falls back to PGHOST, and a hostname that is not
 * loopback). Throws before anything is connected.
 */
export function assertLocalDatabaseUrl(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { host: string; port: number | undefined } {
  if (!raw) throw new Error("isolated database: no DATABASE_URL, so there is no server to create a database on");
  if (env.NODE_ENV === "production") throw new Error("isolated database: refusing to run with NODE_ENV=production");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("isolated database: DATABASE_URL is not a URL");
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("isolated database: DATABASE_URL is not a postgres URL");
  for (const key of u.searchParams.keys()) {
    if (DESTINATION_KEYS.has(key.toLowerCase())) {
      throw new Error(`isolated database: refusing a "${key}" query parameter: it overrides the host the URL names`);
    }
  }
  let host: string | undefined;
  let port: number | undefined;
  try {
    ({ host, port } = new ConnectionParameters(raw));
  } catch {
    throw new Error("isolated database: DATABASE_URL could not be parsed by the pg driver");
  }
  if (!host || !LOCAL_HOSTS.has(host)) {
    throw new Error(
      `isolated database: refusing to create databases on ${host || "(no host)"}: only a loopback server is ever a target (no production, no managed database, no socket path)`,
    );
  }
  return { host, port };
}

export async function createIsolatedDatabases(
  env: NodeJS.ProcessEnv = process.env,
  prefix = "wentz_it",
): Promise<IsolatedDatabases> {
  const base = env.DATABASE_URL ?? env.TEST_DATABASE_URL;
  assertLocalDatabaseUrl(base, env);
  const baseUrl = base!;
  const tag = `${process.pid}_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const names = { target: `${prefix}_${tag}_t`, outside: `${prefix}_${tag}_o` };
  for (const n of Object.values(names)) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(n)) throw new Error(`isolated database: unusable name ${n}`);
  }
  const created: string[] = [];
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  const sessionsOn = async (name: string): Promise<number> => {
    const r = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    );
    return Number(r.rows[0]!.n);
  };
  const dropCreated = async (): Promise<string[]> => {
    const dropped: string[] = [];
    for (const n of created.splice(0)) {
      await admin.query(`DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`);
      dropped.push(n);
    }
    return dropped;
  };
  try {
    const sql = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");
    for (const n of [names.target, names.outside]) {
      await admin.query(`CREATE DATABASE "${n}"`); // fails if it exists: never adopts a database that was already there
      created.push(n);
      const c = new pg.Client({ connectionString: sameServerUrl(baseUrl, n) });
      await c.connect();
      try {
        await c.query(sql);
      } finally {
        await c.end();
      }
    }
  } catch (err) {
    await dropCreated().catch(() => undefined);
    await admin.end().catch(() => undefined);
    throw err;
  }
  const sessions = async () => ({ target: await sessionsOn(names.target), outside: await sessionsOn(names.outside) });
  return {
    target: { name: names.target, url: sameServerUrl(baseUrl, names.target) },
    outside: { name: names.outside, url: sameServerUrl(baseUrl, names.outside) },
    sessions,
    async dispose() {
      const sessionsBeforeDrop = await sessions();
      try {
        return { dropped: await dropCreated(), sessionsBeforeDrop };
      } finally {
        await admin.end().catch(() => undefined);
      }
    },
  };
}
