import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import v8Runtime from '@vitest/coverage-v8';
import { V8CoverageProvider } from '@vitest/coverage-v8/dist/provider.js';
import { absoluteSourceMap } from './test-build-source-maps.mjs';

/**
 * Coverage provider that maps a started Core, and the workers that exit with it, onto TypeScript.
 *
 * Vitest drops files outside this project before it reads a source map. The test build lives in a
 * temporary directory, so the compiled scripts are remapped here and the temporary JavaScript is left out.
 */
export class CoreCoverageProvider extends V8CoverageProvider {
  /**
   * Keeps a remapped source only when it is a real file the existing coverage exclude still accepts.
   *
   * @param {string} filename Absolute path of one remapped source.
   * @returns {boolean} Whether the gate should count the file.
   */
  keepMappedSource(filename) {
    return existsSync(filename) && this.isIncluded(filename);
  }

  /**
   * @param {string} url Coverage script URL.
   * @returns {string | null} Absolute JavaScript path when a sibling source map exists.
   */
  compiledScriptPath(url) {
    if (!url?.startsWith('file:')) return null;
    let filename;
    try {
      filename = fileURLToPath(url);
    } catch {
      return null;
    }
    return existsSync(`${filename}.map`) ? filename : null;
  }

  /**
   * @param {{ url: string, functions: unknown[], startOffset?: number }} script One extended V8 script.
   * @returns {Promise<import('@vitest/istanbul-lib-coverage').CoverageMap | Record<string, never>>}
   */
  async remapCompiledScript(script) {
    const filename = this.compiledScriptPath(script.url);
    if (!filename) return {};
    const mapPath = `${filename}.map`;
    const [code, rawMap] = await Promise.all([
      readFile(filename, 'utf8'),
      readFile(mapPath, 'utf8'),
    ]);
    const map = absoluteSourceMap(JSON.parse(rawMap), mapPath);
    return this.remapCoverage(script.url, script.startOffset || 0, { code, map }, script.functions);
  }

  /**
   * @param {{ result: { url: string, functions: unknown[], startOffset?: number, isExtendedContext?: boolean }[] }} coverage
   * @param {unknown} [project]
   * @param {string} [environment]
   */
  async convertCoverage(coverage, project, environment) {
    const extended = [];
    const ordinary = [];
    for (const script of coverage.result) {
      if (script.isExtendedContext && this.compiledScriptPath(script.url)) extended.push(script);
      else ordinary.push(script);
    }
    const coverageMap = await super.convertCoverage({ result: ordinary }, project, environment);
    for (const chunk of this.toSlices(extended, this.options.processingConcurrency)) {
      await Promise.all(
        chunk.map(async (script) => {
          try {
            coverageMap.merge(await this.remapCompiledScript(script));
          } catch (error) {
            this.ctx.logger.error(
              `Failed to remap ${script.url}. Excluding it from coverage.\n`,
              error
            );
          }
        })
      );
    }
    coverageMap.filter((filename) => this.keepMappedSource(filename));
    return coverageMap;
  }
}

const runtime = {
  ...v8Runtime,
  async getProvider() {
    return new CoreCoverageProvider();
  },
};

export default runtime;
