import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import CiVitestSequencer, { nanoCoreLatencyFiles } from '../../scripts/ci-vitest-sequencer.mjs';

// Local CPU-slot runners export their held worker count; Vitest itself does not read this variable.
const slotWorkers = Number(process.env.VITEST_MAX_WORKERS);

export default defineConfig({
  test: {
    // Keep Vitest 4 mock-history semantics (Vitest 5 clears before every test); suites assert history across tests.
    clearMocks: false,
    globalSetup: [
      fileURLToPath(new URL('../../tests/support/vitest-global-setup.mjs', import.meta.url)),
      fileURLToPath(new URL('./vitest-worker-setup.mjs', import.meta.url)),
    ],
    exclude: [
      'e2e/**',
      'node_modules/**',
      'dist/**',
      'src/storage/l-ops-load.test.ts',
      // Only the partitioned gate has a separate required job for these measurements.
      ...(process.env.OPENKIT_NANOCORE_COVERAGE_PARTITIONS === '1' ? nanoCoreLatencyFiles : []),
    ],
    include: ['src/**/*.test.ts'],
    // Node loads the coverage provider itself. A merge restores the modules of the shards without their
    // code, and a provider that is one of them would be empty.
    server: { deps: { external: [/\/src\/test-support\/coverage-v8-core[^/]*\.mjs$/] } },
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // The default of one second is shorter than ordinary work of Core on a busy machine. A poll ends as soon
    // as its answer is right, so this limit costs time only in a case that fails.
    expect: { poll: { timeout: 20_000 } },
    // CI collection and execution already share --shard; ordinary local runs keep Vitest defaults.
    ...(process.argv.some((arg) => arg.startsWith('--shard='))
      ? { sequence: { sequencer: CiVitestSequencer } }
      : {}),
    ...(slotWorkers > 0 ? { maxWorkers: slotWorkers } : {}),
    coverage: {
      // The whole product, also what no case loads. A report that is lost can then only lower the number.
      include: ['src/**/*.ts'],
      exclude: ['src/**/test-support/**', 'src/**/*.test-support.ts', 'src/**/*.test-d.ts'],
      provider: 'custom',
      customProviderModule: fileURLToPath(
        new URL('./src/test-support/coverage-v8-core.mjs', import.meta.url)
      ),
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 60,
        statements: 70,
      },
    },
  },
});
