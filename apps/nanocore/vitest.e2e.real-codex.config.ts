import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Opt-in host gate for the real Codex smoke.
 *
 * The smoke needs a Codex CLI and a provider credential.
 * It stays outside ordinary image/unit gates and uses `scripts/test-env.sh host`.
 */
export default defineConfig({
  test: {
    // Keep Vitest 4 mock-history semantics (Vitest 5 clears before every test); suites assert history across tests.
    clearMocks: false,
    globalSetup: [
      fileURLToPath(new URL('../../tests/support/vitest-global-setup.mjs', import.meta.url)),
      fileURLToPath(new URL('./vitest-worker-setup.mjs', import.meta.url)),
    ],
    include: ['e2e/codex-smoke.spec.ts'],
    pool: 'forks',
    testTimeout: 140_000,
    hookTimeout: 30_000,
  },
});
