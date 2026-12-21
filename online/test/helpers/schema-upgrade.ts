import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

import pg from "pg";

import { assertLocalDatabaseUrl, sameServerUrl } from "./isolated-database.js";

/**
 * Throwaway databases for schema-upgrade checks. Each is created with CREATE DATABASE on the server named by
 * DATABASE_URL (loopback only, see isolated-database.ts) and dropped afterwards; the shared test database is touched
 * only to issue CREATE/DROP DATABASE. The real `migrate()` runs in a CHILD PROCESS pointed at the throwaway database
 * (the way `npm run online:migrate` does), so no suite applies schema through the shared pool.
 */
export interface Throwaway {
  name: string;
  url: string;
}

const OLD_SCHEMA = new URL("../fixtures/schema-1c4917e.sql", import.meta.url);
/** schema.sql exactly as master 1c4917e had it (before league_exits and revoked_sessions) */
export const oldSchemaSql = (): string => readFileSync(OLD_SCHEMA, "utf8");

export async function createThrowaway(prefix: string): Promise<{ db: Throwaway; drop: () => Promise<void> }> {
  const base = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  assertLocalDatabaseUrl(base, process.env);
  const name = `${prefix}_${process.pid}_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) throw new Error(`unusable database name ${name}`);
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const drop = async () => {
    const a = new pg.Client({ connectionString: base });
    await a.connect();
    try {
      await a.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await a.end();
    }
  };
  return { db: { name, url: sameServerUrl(base!, name) }, drop };
}

export async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Plays the pre-upgrade schema into a database, as an older deployment would have it. */
export const applyOldSchema = (url: string) => withClient(url, (c) => c.query(oldSchemaSql()).then(() => undefined));

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Runs `online/src/migrate.ts` (the real migrate()) against `url` in its own process. Resolves with the exit code and output. */
export function runMigrate(url: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url)), "--tsconfig", "online/tsconfig.json", "online/src/migrate.ts"],
      { cwd: ROOT, env: { ...process.env, DATABASE_URL: url, DB_POOL_MAX: "2" }, timeout: 90_000 },
      (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }),
    );
  });
}

/** Revokes a session through the real `revokeSession` against `url`, in a child process. */
export function runRevoke(url: string, userId: string, jti: string, issuedAt: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url)), "--tsconfig", "online/tsconfig.json", "online/test/helpers/revoke-child.ts", userId, jti, String(issuedAt)],
      { cwd: ROOT, env: { ...process.env, DATABASE_URL: url, DB_POOL_MAX: "2" }, timeout: 90_000 },
      (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }),
    );
  });
}
