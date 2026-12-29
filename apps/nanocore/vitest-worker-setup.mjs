import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareNativeCredentialHelper } from '../../tests/support/native-credential-helper.mjs';
import { rewriteTestBuildSourceMaps } from './src/test-support/test-build-source-maps.mjs';

/** Prepare the shipped Core and workers in this invocation's private fixture layout. */
export default async function setup() {
  const appRoot = fileURLToPath(new URL('.', import.meta.url));
  execFileSync(
    'pnpm',
    ['exec', 'turbo', 'run', 'build', '--filter=@openkit/worker-shim', '--output-logs=errors-only'],
    { cwd: join(appRoot, '../..'), stdio: ['ignore', 2, 2] }
  );
  const { writePrivateTextFileExclusive } = await import('@openkit/storage');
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
  execFileSync('pnpm', ['--filter', '@openkit/nanocore', 'build'], {
    cwd: join(appRoot, '../..'),
    stdio: ['ignore', 2, 2],
  });
  const shipped = join(appRoot, 'dist');
  const dist = join(root, 'dist');
  // core-process supplies a separate release identity for each fixture.
  cpSync(shipped, dist, {
    recursive: true,
    filter: (path) =>
      path !== join(shipped, 'source-build-identity.json') && !/\.d\.ts(?:\.map)?$/u.test(path),
  });
  rewriteTestBuildSourceMaps(dist, shipped);
}
