import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright config for L4 Web e2e smoke tests.
 *
 * Specs under `e2e/` start an isolated NanoCore + Vite stack on dynamic ports
 * (see `e2e/_lib/servers.ts`); this config does not pin fixed ports.
 */
export default defineConfig({
  build: {
    // The e2e fixtures load the built NanoCore module graph (~1,100 plain JS files)
    // by relative path. Babel-transforming that product graph cost 10-12 s per worker.
    external: ['**/apps/*/dist/**', '**/packages/*/dist/**'],
  },
  testDir: './e2e',
  testIgnore: /e2e[\\/]staging[\\/]/,
  workers: 1,
  timeout: 60_000,
  use: {
    ...devices['Desktop Chrome'],
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
