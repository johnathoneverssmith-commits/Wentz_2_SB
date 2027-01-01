import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { deferBlockJobs } from "../../src/blockJobs.js";
import { readHiddenKey } from "../../src/hiddenDraws.js";
import { pool, readLeague } from "../../src/db.js";
import { prepareStats, setPrepWorkerFactoryForTest, shutdownPreparation, startPreparation, type PrepareConfig } from "../../src/prepare.js";

/** A REAL preparation worker thread (the production file, run under tsx the way the server runs it). */
export const realPrepWorker = () =>
  new Worker(new URL("../../src/prepWorker.ts", import.meta.url), {
    execArgv: ["--import", "tsx"],
    // tsx reads the `@/` alias from a tsconfig found from the working directory, and CI runs from the repository root
    env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)) },
  });

export function startRealPreparation(overrides: Partial<PrepareConfig> = {}): void {
  deferBlockJobs(true);
  setPrepWorkerFactoryForTest(realPrepWorker);
  startPreparation({ readLeague: (id) => readLeague(id), readKey: async (id) => (await readHiddenKey(pool, id))?.toString("hex") ?? null, listCandidates: async () => [] }, { enabled: true, debounceMs: 100, ...overrides });
}

export function stopPreparation(): void {
  shutdownPreparation();
  setPrepWorkerFactoryForTest(null);
  deferBlockJobs(false);
}

/** Collects `block-prep` / `league-tx` log lines while `fn` runs, as parsed objects. */
export async function capture<T>(fn: () => Promise<T>): Promise<{ events: Record<string, any>[]; lines: string[]; value?: T; error?: unknown }> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { events: parse(lines), lines, value: await fn() };
  } catch (error) {
    return { events: parse(lines), lines, error };
  } finally {
    console.log = log;
  }
}
const parse = (lines: string[]) => lines.filter((l) => l.startsWith("block-prep ")).map((l) => JSON.parse(l.slice("block-prep ".length)) as Record<string, any>);

/** Log lines accumulate here for the whole test (a preparation runs between awaits, outside any `capture`). */
export const prepLog: Record<string, any>[] = [];
const original = console.log;
export function recordPrepLog(): () => void {
  prepLog.length = 0;
  console.log = (...a: unknown[]) => {
    const line = a.join(" ");
    if (line.startsWith("block-prep ")) prepLog.push(JSON.parse(line.slice("block-prep ".length)));
    else if (line.startsWith("league-tx ")) prepLog.push({ event: "league-tx", ...JSON.parse(line.slice("league-tx ".length)) });
  };
  return () => {
    console.log = original;
  };
}

export async function until(pred: () => boolean, ms = 60_000, label = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}; log: ${JSON.stringify(prepLog.slice(-8))}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
export const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const hasEntry = (leagueId: string) => prepareStats().entries.includes(leagueId);
export { pool };
