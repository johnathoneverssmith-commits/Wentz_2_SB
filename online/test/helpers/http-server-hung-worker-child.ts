/**
 * Child process for sim-timeout-http.test.ts: the league server's real request handler (as http-server-child.ts) with
 * block simulation DEFERRED to the worker pool, exactly as in production, and a worker pool whose FIRST worker accepts
 * a job and never answers. Every later worker is the real simulation worker. The deadline comes from the real
 * environment variable (SIM_JOB_TIMEOUT_MS), not a test hook.
 */
import type { AddressInfo } from "node:net";
import { Worker } from "node:worker_threads";

import { deferBlockJobs } from "../../src/blockJobs.js";
import { server } from "../../src/index.js";
import { setWorkerFactoryForTest } from "../../src/simPool.js";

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
