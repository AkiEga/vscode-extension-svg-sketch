import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e-vscode",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 1,
  retries: 0,
  use: { actionTimeout: 20_000 },
  reporter: [["list"], ["html", { outputFolder: "vscode-playwright-report", open: "never" }]],
  outputDir: "vscode-test-results",
});
