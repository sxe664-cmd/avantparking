import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// A test file that starts a database gets the database project's longer timeouts, found by its harness import.
const databaseTests = globSync("{app,components,lib,scripts,tests}/**/*.test.{ts,tsx}")
  .map(file => file.replaceAll("\\", "/"))
  .filter(file => /from ['"][./]*(db\/|sqlite\/)?harness['"]/.test(readFileSync(file, "utf8")));

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
      "server-only": fileURLToPath(new URL("./tests/stubs/server-only.ts", import.meta.url)),
    },
  },
  test: {
    // Each database worker starts a Postgres cluster; bound concurrent startup and module loading.
    maxWorkers: 6,
    projects: [
      {
        test: {
          name: "default",
          include: ["{app,components,lib,scripts,tests}/**/*.test.{ts,tsx}"],
          exclude: [...configDefaults.exclude, ...databaseTests],
        },
      },
      {
        test: {
          name: "database",
          include: databaseTests,
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
