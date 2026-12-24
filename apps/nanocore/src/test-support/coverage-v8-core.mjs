import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import v8Runtime from '@vitest/coverage-v8';
import { collectReports, startReports } from './coverage-reports.ts';

// What Vitest loads into each test process of a run that counts coverage. The numbers are made in
// `coverage-v8-core-provider.mjs`. Vitest evaluates this file again between start and take, so it holds no state: `v8Runtime` and
// `coverage-reports.ts` do.
export default {
  async startCoverage(options) {
    startReports();
    await v8Runtime.startCoverage(options);
  },
  async takeCoverage(options) {
    const filename = await v8Runtime.takeCoverage(options);
    const { scripts, ...processes } = await collectReports();
    if (scripts.length > 0) {
      const own = JSON.parse(await readFile(filename, 'utf8'));
      await writeFile(filename, JSON.stringify({ result: [...own.result, ...scripts] }));
    }
    if (processes.counted + processes.killed + processes.lost.length > 0)
      await writeFile(
        join(dirname(filename), `processes-${randomUUID()}.json`),
        JSON.stringify({ testFile: globalThis.__vitest_worker__?.filepath ?? '', ...processes })
      );
    return filename;
  },
  stopCoverage: (options) => v8Runtime.stopCoverage(options),
  async getProvider() {
    // Only the main process of Vitest needs the provider. It brings Vite, and in a test process that
    // doubles the system time of cases that restart their storage often.
    const { CoreCoverageProvider } = await import('./coverage-v8-core-provider.mjs');
    return new CoreCoverageProvider();
  },
};
