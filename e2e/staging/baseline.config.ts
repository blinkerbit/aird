// Playwright config for the speed baseline only (baseline.bench.ts). The bench
// launches its own browsers; this config gives it the shared one-run-at-a-time
// lock (../global-setup.ts) and a long timeout. See baseline.bench.ts for how to run it.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'baseline.bench.ts',
  globalSetup: '../global-setup.ts',
  timeout: 60 * 60_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: '../../test-results/baseline',
});
