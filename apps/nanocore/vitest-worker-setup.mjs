import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { prepareNativeCredentialHelper } from '../../tests/support/native-credential-helper.mjs';
import { rewriteTestBuildSourceMaps } from './src/test-support/test-build-source-maps.mjs';

export default async function setup() {
  const appRoot = fileURLToPath(new URL('.', import.meta.url));
  execFileSync(
    'pnpm',
    ['exec', 'turbo', 'run', 'build', '--filter=@openkit/worker-shim', '--output-logs=errors-only'],
    { cwd: join(appRoot, '../..'), stdio: ['ignore', 2, 2] }
  );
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
}
