import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop } from 'esbuild';
import { prepareNativeCredentialHelper } from '../../tests/support/native-credential-helper.mjs';
import { buildControlStoreWorker, buildFileWorker } from './scripts/build-control-store-worker.mjs';
import { rewriteTestBuildSourceMaps } from './src/test-support/test-build-source-maps.mjs';

/** Compile the single generic off-Main storage worker once per Vitest invocation. */
export default async function setup() {
  const appRoot = fileURLToPath(new URL('.', import.meta.url));
  execFileSync(
    'pnpm',
    ['exec', 'turbo', 'run', 'build', '--filter=@openkit/worker-shim', '--output-logs=errors-only'],
    { cwd: join(appRoot, '../..'), stdio: ['ignore', 2, 2] }
  );
  const { copyVerifiedFile, ensureCanonicalDirectory, writePrivateTextFileExclusive } =
    await import('@openkit/storage');
  const root = join(tmpdir(), 'nanocore-worker');
  mkdirSync(root, { recursive: true });
  await writePrivateTextFileExclusive(join(root, 'package.json'), '{"type":"module"}\n');
  prepareNativeCredentialHelper({
    root,
    cli: join(appRoot, '../../packages/worker-shim/dist/credential-helper-cli.js'),
  });
  for (const name of ['node_modules', 'drizzle', 'data-templates']) {
    symlinkSync(join(appRoot, name), join(root, name), 'dir');
  }
  const options = {
    absWorkingDir: appRoot,
    bundle: true,
    external: ['better-sqlite3', '@napi-rs/canvas', 'jsonc-parser'],
    banner: {
      js: "import { createRequire as nativeRequire } from 'node:module'; const require = nativeRequire(import.meta.url);",
    },
    platform: 'node',
    target: 'node24',
    format: 'esm',
    logLevel: 'warning',
  };
  const sourceEntries = globSync('src/**/*.ts', { cwd: appRoot }).filter(
    (path) => !path.endsWith('.test.ts')
  );
  const sourceRoot = join(appRoot, 'src');
  const assetCopies = [];
  for (const entry of globSync('src/**/*', { cwd: appRoot, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith('.ts')) continue;
    const source = join(entry.parentPath, entry.name);
    const output = join(root, 'dist', relative(sourceRoot, source));
    ensureCanonicalDirectory(dirname(output));
    assetCopies.push(copyVerifiedFile({ sourcePath: source, destinationPath: output }));
  }
  await Promise.all(assetCopies);
  try {
    await Promise.all([
      build({
        absWorkingDir: appRoot,
        entryPoints: sourceEntries,
        outbase: 'src',
        outdir: join(root, 'dist'),
        bundle: false,
        platform: 'node',
        target: 'node24',
        format: 'esm',
        logLevel: 'warning',
        // The shipped build stays without these maps. Coverage reads only this temporary test build.
        sourcemap: true,
        sourcesContent: true,
      }),
      buildControlStoreWorker(join(root, 'dist', 'storage', 'storage-worker-entry.bundle.mjs')),
      buildFileWorker(join(root, 'dist', 'storage', 'file-worker-entry.bundle.mjs')),
      build({
        ...options,
        entryPoints: ['src/storage-worker-entry.ts'],
        outfile: join(root, 'dist', 'storage', 'storage-worker-entry.mjs'),
      }),
      build({
        ...options,
        entryPoints: ['src/storage/file-worker-entry.ts'],
        outfile: join(root, 'dist', 'storage', 'file-worker-entry.mjs'),
      }),
    ]);
  } finally {
    await stop();
  }
  rewriteTestBuildSourceMaps(join(root, 'dist'));
}
