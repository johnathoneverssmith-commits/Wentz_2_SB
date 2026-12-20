/**
 * Child process for two-account-http.test.ts: the league server's real request handler, listening on a free
 * loopback port, in its own process. Killing it and starting another is a server restart: nothing but the
 * database survives. NODE_ENV=test (set by the parent) keeps `index.ts` from listening on its own, running the
 * start-up sweep, or scheduling the minute sweep: the test calls the sweep itself, on a controlled clock.
 */
import type { AddressInfo } from "node:net";

import { server } from "../../src/index.js";

server.listen(0, "127.0.0.1", () => {
  console.log(`LISTENING ${(server.address() as AddressInfo).port}`);
});
