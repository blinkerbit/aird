// End-to-end tests for the rebuilt web app. They run against a staging Aird
// (never production): set AIRD_E2E_BASE_URL, or start this checkout's staging
// kit (scripts/staging/up.sh). Only one run at a time on this shared server; the
// global setup takes a lock.
import { defineConfig, devices } from '@playwright/test';
import { stagingBaseURL } from './staging/kit';

const FAKE_MEDIA = { launchOptions: { args: ['--use-fake-device-for-media-stream'] } };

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
    // AIRD_E2E_BASE_URL, else this checkout's staging kit (~/aird-next is slot 0, 28600).
    baseURL: stagingBaseURL(),
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Full Chromium, not the headless shell: the shell stops a page's service
  // worker about 100 ms after each start, failing the fetches it holds. A fake
  // camera and microphone: the server has none, and a call waits for the mic.
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], channel: 'chromium', ...FAKE_MEDIA } },
    {
      // Budget phone: Pixel 7 viewport with a 4x slower CPU set per test via CDP.
      name: 'phone',
      use: { ...devices['Pixel 7'], channel: 'chromium', ...FAKE_MEDIA },
    },
  ],
});
