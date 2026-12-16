import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { prepareNativeCredentialHelper } from '../../tests/support/native-credential-helper.mjs';
import {
  buildControlStoreWorker,
  buildCoreWriteReadWorker,
} from './scripts/build-control-store-worker.mjs';

/** Compile the real source entry and native Workers once per invocation, before any test starts its clock. */
export default async function setup() {
  const appRoot = fileURLToPath(new URL('.', import.meta.url));
  // Real native credential clients execute the repo-built CLI, not the Core bundle.
  // Use its normal producer (and dependency graph) before any fixture starts its clock.
  execFileSync(
    'pnpm',
    ['exec', 'turbo', 'run', 'build', '--filter=@openkit/worker-shim', '--output-logs=errors-only'],
    // Vitest's machine-readable inventory owns stdout; build diagnostics use stderr.
    { cwd: join(appRoot, '../..'), stdio: ['ignore', 2, 2] }
  );
  const { copyVerifiedFile, ensureCanonicalDirectory, writePrivateTextFileExclusive } =
    await import('@openkit/storage');
  const root = join(tmpdir(), 'nanocore-worker');
  mkdirSync(root);
  await writePrivateTextFileExclusive(join(root, 'package.json'), '{"type":"module"}\n');
  prepareNativeCredentialHelper({
    root,
    cli: join(appRoot, '../../packages/worker-shim/dist/credential-helper-cli.js'),
  });
  // Preserve compiled-runtime dependency and asset resolution without copying retained test data.
  for (const name of ['node_modules', 'drizzle', 'data-templates']) {
    symlinkSync(join(appRoot, name), join(root, name), 'dir');
  }
  const options = {
    absWorkingDir: appRoot,
    bundle: true,
    // Native addons and JSONC's UMD module lookups keep their actual package locations.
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
    }),
    buildControlStoreWorker(join(root, 'dist', 'storage', 'control-store-worker.bundle.mjs')),
    buildCoreWriteReadWorker(
      join(root, 'dist', 'storage', 'core-write-c2a-read-worker.bundle.mjs')
    ),
    build({
      ...options,
      entryPoints: ['src/storage/workspace-backup-worker.ts'],
      outfile: join(root, 'dist/storage/workspace-backup-worker.mjs'),
    }),
    build({
      ...options,
      entryPoints: ['src/storage/control-store-worker.ts'],
      outfile: join(root, 'dist', 'storage', 'control-store-worker.mjs'),
    }),
    // Terminal owner tests call the real body on a native thread; compile its unchanged graph
    // here instead of paying a fresh source-loader namespace inside each test invocation.
    build({
      ...options,
      stdin: {
        contents: [
          "import './src/storage/control-store-worker.ts';",
          "export { prepareControlEntries, prepareControlTerminal, applyControlProducts, applyControlTerminal } from './src/storage/control-store-products.ts';",
          "export { openCoreDb, openWorkspaceDb } from './src/storage/db.ts';",
          "export { createWorkLifecycleOwner } from './src/storage/work-lifecycle-native.ts';",
        ].join('\n'),
        resolveDir: appRoot,
        sourcefile: 'terminal-owner-test.ts',
        loader: 'ts',
      },
      outfile: join(root, 'dist', 'storage', 'terminal-owner-test.mjs'),
    }),
  ]);
  // The first global setup owns this private TMPDIR and reclaims the bundle after all workers exit.
}
