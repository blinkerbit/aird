// End-to-end tests for the rebuilt web app. They run against a staging Aird
// (never production): set AIRD_E2E_BASE_URL, or start the staging kit, whose
// default address is below. Only one run at a time on this shared server; the
// global setup takes a lock.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: '../test-results',
  use: {
    baseURL: process.env.AIRD_E2E_BASE_URL ?? 'http://127.0.0.1:28600',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Full Chromium, not the headless shell: the shell stops a page's service
  // worker about 100 ms after each start, failing the fetches it holds.
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
    {
      // Budget phone: Pixel 7 viewport with a 4x slower CPU set per test via CDP.
      name: 'phone',
      use: { ...devices['Pixel 7'], channel: 'chromium' },
    },
  ],
});
