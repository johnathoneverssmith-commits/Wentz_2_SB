import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vitest/config";

/** Runs the long measurement harnesses in online/dev (not part of CI). */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../../ui-source/src", import.meta.url)) } },
  test: { include: ["dev/*.audit.ts"], environment: "node", testTimeout: 7_200_000, hookTimeout: 7_200_000 },
});
