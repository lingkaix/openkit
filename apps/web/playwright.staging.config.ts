import { defineConfig, devices } from '@playwright/test';

/** Packaged-staging browser tests target an already running App URL supplied by the caller. */
export default defineConfig({
  testDir: './e2e/staging',
  workers: 1,
  timeout: 120_000,
  use: {
    ...devices['Desktop Chrome'],
    trace: 'retain-on-failure',
  },
});
