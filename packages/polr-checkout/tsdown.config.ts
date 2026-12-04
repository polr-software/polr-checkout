import { defineConfig } from "tsdown";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/database/index.ts",
    "src/database/neon-http.ts",
    "src/database/node-postgres.ts",
    "src/handlers/next.ts",
    "src/migrations/node-postgres.ts",
    "src/shipping/index.ts",
  ],
  dts: true,
  fixedExtension: false,
  target: "es2022",
  unbundle: true,
  copy: [
    { from: "src/migrations/review-0.0.7.sql", to: "dist/migrations" },
    { from: "src/database/migrations/*.sql", to: "dist/database/migrations" },
    { from: "src/database/migrations/meta/_journal.json", to: "dist/database/migrations/meta" },
  ],
});
