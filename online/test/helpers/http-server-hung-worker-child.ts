/**
 * Child process for sim-timeout-http.test.ts: the league server's real request handler (as http-server-child.ts) with
 * block simulation DEFERRED to the worker pool, exactly as in production, and a worker pool whose FIRST worker accepts
 * a job and never answers. Every later worker is the real simulation worker. The deadline comes from the real
 * environment variable (SIM_JOB_TIMEOUT_MS), not a test hook.
 *
 * The one test-only control is this process's own stdin: the parent writes `RECOVERY_DEADLINE <ms>` after it has seen the
 * hung press time out, and the child raises the deadline for the NEXT jobs only (it answers `RECOVERY_DEADLINE_SET`). The
 * hung worker keeps the short, real-environment deadline; a healthy five-week simulation on slow hardware gets margin
 * without any production-accessible override (there is no route, header or environment path to this).
 */
import type { AddressInfo } from "node:net";
import { Worker } from "node:worker_threads";

import { deferBlockJobs } from "../../src/blockJobs.js";
import { server } from "../../src/index.js";
import { setSimLimitsForTest, setWorkerFactoryForTest } from "../../src/simPool.js";

deferBlockJobs(true); // index.ts does this only outside NODE_ENV=test
let started = 0;
setWorkerFactoryForTest(() =>
  started++ === 0
    ? new Worker("require('node:worker_threads').parentPort.on('message', () => { for (;;) {} });", { eval: true })
    : new Worker(new URL("../../src/simWorker.ts", import.meta.url)),
);

server.listen(0, "127.0.0.1", () => {
  console.log(`LISTENING ${(server.address() as AddressInfo).port}`);
});

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  pending += chunk;
  for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    const m = /^RECOVERY_DEADLINE (\d+)$/.exec(line);
    if (m) {
      setSimLimitsForTest({ jobTimeoutMs: Number(m[1]) });
      console.log("RECOVERY_DEADLINE_SET");
    }
  }
});
