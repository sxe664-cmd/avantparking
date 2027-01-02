import { defineConfig } from "@playwright/test";
import { urls } from "./tests/e2e/local-stack";

export default defineConfig({
  testDir: "./tests/e2e",
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { outputFolder: "artifacts/playwright-report", open: "never" }]],
  use: { baseURL: urls.app, trace: "retain-on-failure" },
  outputDir: "artifacts/test-results",
  webServer: { command: "node --require ./scripts/local-runtime.cjs --conditions=react-server --import tsx scripts/local-stack.ts", env: { __NEXT_TEST_MODE: "true" }, url: urls.app, reuseExistingServer: false, timeout: 120_000 },
});
