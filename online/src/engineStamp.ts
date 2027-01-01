import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { REQUIRED_ARTIFACTS, readArtifactJson } from "../../src/engine/artifact-source.js";
import { referencePoolInfo } from "../../src/engine/roster.js";

/**
 * The engine a game was simulated by, as a stable content stamp.
 *
 * A replay re-runs the engine from the game's stored inputs, so it is only the same game on the same engine. The stamp
 * is the sha-256 (first 16 hex) of everything that engine reads or is: the committed model artifacts
 * (`REQUIRED_ARTIFACTS`), the reference pool the ratings are centred on (`referencePoolInfo().version`) and the engine's
 * own source files (`src/engine/*.ts`, byte for byte). It is computed once per process, on first use, and recorded on
 * each game (`replayInputs.engine`). `regenerateBroadcast`'s caller refuses a replay whose stamp differs from the running
 * engine's (409), so a deploy that changes the engine can never show a past game as a different game.
 *
 * Not covered: the UI-side adapter modules the server imports (weather inputs aside, which live in `src/engine`). Any
 * change to what they feed the engine is a change to `REPLAY_FORMAT`, which is part of the stamp.
 */
export const REPLAY_FORMAT = 1;

let cached: string | undefined;
let override: string | undefined;

function compute(): string {
  const h = createHash("sha256");
  h.update(`format:${REPLAY_FORMAT}\n`);
  for (const path of [...REQUIRED_ARTIFACTS].sort()) h.update(`${path}\n${JSON.stringify(readArtifactJson(path))}\n`);
  h.update(`pool:${referencePoolInfo().version}\n`);
  const dir = new URL("../../src/engine/", import.meta.url);
  let files: string[] = [];
  try {
    files = readdirSync(fileURLToPath(dir)).filter((f) => f.endsWith(".ts")).sort();
  } catch {
    h.update("source:unavailable\n");
  }
  for (const f of files) h.update(`${f}\n${readFileSync(fileURLToPath(new URL(f, dir)))}\n`);
  return h.digest("hex").slice(0, 16);
}

/** The running engine's stamp. */
export function engineStamp(): string {
  if (override !== undefined) return override;
  return (cached ??= compute());
}

/** Tests only: pretend the running engine is another one (`undefined` restores the real stamp). */
export function forceEngineStampForTest(stamp: string | undefined): void {
  override = stamp;
}
