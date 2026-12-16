import { defineConfig } from "vitest/config";
import path from "node:path";

// Runs against a disposable Postgres given by TEST_DATABASE_URL (never production).
export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: { include: ["tests/db/**/*.test.ts"], environment: "node", testTimeout: 30000 },
});
