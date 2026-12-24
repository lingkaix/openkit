import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import v8Runtime from '@vitest/coverage-v8';
import { V8CoverageProvider } from '@vitest/coverage-v8/dist/provider.js';
import { collectReports, startReports, testBuildDirectory } from './coverage-reports.ts';
import { absoluteSourceMap } from './test-build-source-maps.mjs';

const PROCESSES = 'processes-';

/**
 * Coverage provider that also counts the compiled Core that a case starts, with its workers.
 *
 * Vitest drops files outside this project before it reads a source map. The test build is in a
 * temporary directory, so its scripts are mapped onto their TypeScript here.
 */
export class CoreCoverageProvider extends V8CoverageProvider {
  /** Keeps `custom`. Vitest would write `v8` here, and a test process would then not load this file. */
  resolveOptions() {
    return { ...super.resolveOptions(), provider: 'custom' };
  }

  /** Whether one script is of the test build, and so not a source of its own. */
  isCompiled(url) {
    return url.startsWith('file:') && fileURLToPath(url).startsWith(`${testBuildDirectory()}/`);
  }

  async remapCompiledScript(script) {
    const filename = fileURLToPath(script.url);
    const mapPath = `${filename}.map`;
    const [code, rawMap] = await Promise.all([
      readFile(filename, 'utf8'),
      readFile(mapPath, 'utf8'),
    ]);
    const map = absoluteSourceMap(JSON.parse(rawMap), mapPath);
    return this.remapCoverage(script.url, 0, { code, map }, script.functions);
  }

  async convertCoverage(coverage, project, environment) {
    const compiled = [];
    const ordinary = [];
    for (const script of coverage.result)
      (this.isCompiled(script.url) ? compiled : ordinary).push(script);
    const coverageMap = await super.convertCoverage({ result: ordinary }, project, environment);
    for (const chunk of this.toSlices(compiled, this.options.processingConcurrency))
      for (const mapped of await Promise.all(
        chunk.map((script) => this.remapCompiledScript(script))
      ))
        coverageMap.merge(mapped);
    coverageMap.filter((filename) => existsSync(filename) && this.isIncluded(filename));
    return coverageMap;
  }

  /** Says which processes the number counts and which it leaves out, so that no loss is silent. */
  async logProcesses() {
    const total = { counted: 0, killed: 0, lost: [] };
    const names = await readdir(this.coverageFilesDirectory).catch(() => []);
    for (const name of names.filter((name) => name.startsWith(PROCESSES))) {
      const one = JSON.parse(await readFile(join(this.coverageFilesDirectory, name), 'utf8'));
      total.counted += one.counted;
      total.killed += one.killed;
      total.lost.push(...one.lost.map((reason) => `${one.testFile}: ${reason}`));
    }
    console.error(
      `Coverage counts ${total.counted} processes that ended by themselves. It leaves out ${total.killed} that a case killed on purpose, and ${total.lost.length} reports are lost.`
    );
    for (const reason of total.lost) console.error(`  Lost: ${reason}`);
  }

  async generateCoverage({ allTestsRun }) {
    await this.logProcesses();
    // One shard sees only a part. The merge of all shards adds the sources that nothing loaded.
    return super.generateCoverage({ allTestsRun: allTestsRun && !this.ctx.config.shard });
  }

  /** Adds the sources that no shard loaded. Without them a lost report could make the number better. */
  async mergeReports(coverageMaps) {
    const merged = this.createCoverageMap();
    for (const coverage of coverageMaps) merged.merge(coverage);
    merged.merge(await this.getCoverageMapForUncoveredFiles(merged.files()));
    await super.mergeReports([merged]);
  }
}

// Vitest evaluates this file again between start and take, so it holds no state: `v8Runtime` and
// `coverage-reports.ts` do.
export default {
  async startCoverage(options) {
    // The workers of this test process report as well. What it starts does not see the variable.
    process.env.NODE_V8_COVERAGE = startReports();
    await import('./coverage-hides-its-variable.mjs');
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
        join(dirname(filename), `${PROCESSES}${randomUUID()}.json`),
        JSON.stringify({ testFile: globalThis.__vitest_worker__?.filepath ?? '', ...processes })
      );
    return filename;
  },
  stopCoverage: (options) => v8Runtime.stopCoverage(options),
  async getProvider() {
    return new CoreCoverageProvider();
  },
};
