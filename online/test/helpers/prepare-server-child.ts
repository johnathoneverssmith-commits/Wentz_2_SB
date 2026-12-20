/**
 * Child process for prepare-http.test.ts: the league server's real request handler, in its own process, with block
 * simulation deferred to the worker pool and background precomputation switched on exactly as `index.ts` does it
 * (NODE_ENV=test stops index.ts doing either itself). PREPARE_* in the environment configure it; PREPARE_BLOCKS=off
 * leaves it off. Killing it and starting another is a restart: the cache is gone, the database is not.
 */
import type { AddressInfo } from "node:net";

import { deferBlockJobs } from "../../src/blockJobs.js";
import { readHiddenKey } from "../../src/hiddenDraws.js";
import { pool, readLeague } from "../../src/db.js";
import { server } from "../../src/index.js";
import { scanForCandidates, startPreparation } from "../../src/prepare.js";

deferBlockJobs(true);
startPreparation({
  readLeague: (id) => readLeague(id),
  readKey: async (id) => (await readHiddenKey(pool, id))?.toString("hex") ?? null,
  listCandidates: async (stages, limit) =>
    (
      await pool.query<{ league_id: string }>(
        `SELECT s.league_id FROM league_state s JOIN leagues l ON l.id = s.league_id
          WHERE l.archived_at IS NULL AND s.stage = ANY($1) ORDER BY s.updated_at DESC LIMIT $2`,
        [stages, limit],
      )
    ).rows.map((r) => r.league_id),
});
server.listen(0, "127.0.0.1", () => {
  console.log(`LISTENING ${(server.address() as AddressInfo).port}`);
  void scanForCandidates();
});
