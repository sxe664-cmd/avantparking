import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

const databaseTests = [
  "tests/db/**/*.test.ts",
  "tests/server/{checkout,notifications,setup-supabase,staff,payment-invariants}.test.ts",
];

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
      "server-only": fileURLToPath(new URL("./tests/stubs/server-only.ts", import.meta.url)),
    },
  },
  test: {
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
