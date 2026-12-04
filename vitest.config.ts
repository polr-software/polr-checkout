import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: {
    alias: {
      "@polr-software/checkout": fileURLToPath(
        new URL("./packages/polr-checkout/src/index.ts", import.meta.url),
      ),
    },
  },
  test: { include: ["packages/**/*.test.ts"], testTimeout: 30000 },
});
