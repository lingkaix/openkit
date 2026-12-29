import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolves one source-map source against the map file.
 *
 * Absolute paths stay absolute, so a later hardlink of the test build still points at the real TypeScript.
 *
 * @param {string} source Source path as the map recorded it.
 * @param {string} mapPath Absolute path of the map file.
 * @param {string} sourceRoot The map's sourceRoot, or an empty string.
 * @returns {string} Absolute filesystem path.
 */
export function absoluteSource(source, mapPath, sourceRoot) {
  if (source.startsWith('file://')) return fileURLToPath(source);
  if (isAbsolute(source)) return source;
  const base = sourceRoot ? resolve(dirname(mapPath), sourceRoot) : dirname(mapPath);
  return resolve(base, source);
}

/**
 * Returns a copy of a source map whose sources are absolute filesystem paths.
 *
 * @param {import('esbuild').SourceMap | { sources?: string[], sourceRoot?: string }} map Parsed source map.
 * @param {string} mapPath Absolute path of the map file.
 * @returns {Record<string, unknown>} Source map safe to resolve after the build is hardlinked.
 */
export function absoluteSourceMap(map, mapPath) {
  const sourceRoot = typeof map.sourceRoot === 'string' ? map.sourceRoot : '';
  const sources = (map.sources ?? []).map((source) => absoluteSource(source, mapPath, sourceRoot));
  return { ...map, sourceRoot: '', sources };
}

/**
 * Rewrites every source map under the temporary test build so coverage can find the TypeScript.
 *
 * @param {string} distDir Absolute path of the test build's dist directory.
 * @param {string} [originalDir] Location for resolving sources before the copy.
 */
export function rewriteTestBuildSourceMaps(distDir, originalDir = distDir) {
  for (const entry of readdirSync(distDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.map')) continue;
    const mapPath = join(entry.parentPath, entry.name);
    const map = JSON.parse(readFileSync(mapPath, 'utf8'));
    if (!Array.isArray(map.sources)) continue;
    const original = join(originalDir, relative(distDir, mapPath));
    writeFileSync(mapPath, JSON.stringify(absoluteSourceMap(map, original)));
  }
}
