import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { V8CoverageProvider } from '@vitest/coverage-v8/dist/provider.js';
import { testBuildDirectory } from './coverage-reports.ts';
import { absoluteSourceMap } from './test-build-source-maps.mjs';

/** Each test process writes one such file with the processes that it counted. */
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
    const names = await readdir(this.coverageFilesDirectory);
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
    // `scripts/release-tests.mjs` takes these counts to the numbers of the whole package.
    await writeFile(join(this.options.reportsDirectory, 'processes.json'), JSON.stringify(total));
  }

  async generateCoverage({ allTestsRun }) {
    await this.logProcesses();
    // One shard sees only a part. The merge of all shards adds the sources that nothing loaded.
    return super.generateCoverage({ allTestsRun: allTestsRun && !this.ctx.config.shard });
  }

  /** Adds the sources that no shard loaded. Without them a lost report could make the number better. */
  async mergeReports(coverageMaps) {
    // Vitest restored the modules of the shards without their code, and so without any line to count.
    for (const { vite } of [this.ctx.getRootProject(), ...this.ctx.projects])
      for (const { moduleGraph } of Object.values(vite.environments)) moduleGraph.invalidateAll();
    const merged = this.createCoverageMap();
    for (const coverage of coverageMaps) merged.merge(coverage);
    merged.merge(await this.getCoverageMapForUncoveredFiles(merged.files()));
    await super.mergeReports([merged]);
  }
}
