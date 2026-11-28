// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const e2eScript = join(repoRoot, 'scripts/docker/e2e-app.sh');
const marker = 'sk-FAKE_log-oracle-marker';

function executable(path, content) {
  writeFileSync(path, content, { mode: 0o755 });
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-app-e2e-log-oracle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  executable(
    join(bin, 'docker'),
    `#!/usr/bin/env bash
case "\${1:-}" in
  logs)
    case "\${OPENKIT_TEST_DOCKER_LOG_MODE:-clean}" in
      clean)
        printf 'ordinary synthetic output\\n'
        ;;
      small-match)
        printf '%s\\n' "\${OPENKIT_APP_E2E_SECRET}"
        ;;
      large-match)
        printf '%s\\n' "\${OPENKIT_APP_E2E_SECRET}"
        head -c 1048576 /dev/zero | tr '\\0' x
        ;;
      read-failure)
        exit 42
        ;;
      *)
        printf 'unknown log mode\\n' >&2
        exit 64
        ;;
    esac
    ;;
esac
`
  );
  executable(join(bin, 'curl'), '#!/usr/bin/env bash\nexit 0\n');
  executable(join(bin, 'pnpm'), '#!/usr/bin/env bash\nexit 0\n');
  return { root, bin };
}

function runCase(fixtureRoot, mode) {
  const caseRoot = join(fixtureRoot, mode);
  mkdirSync(caseRoot);
  return spawnSync('bash', [e2eScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      OPENKIT_APP_E2E_SECRET: marker,
      OPENKIT_APP_IMAGE: 'openkit/app:log-oracle-fixture',
      OPENKIT_APP_UI_E2E_CONTAINER: `openkit-app-e2e-${mode}`,
      OPENKIT_APP_UI_E2E_DATA_ROOT: join(caseRoot, 'data'),
      OPENKIT_TEST_DOCKER_LOG_MODE: mode,
      PATH: `${join(fixtureRoot, 'bin')}:${process.env.PATH ?? ''}`,
    },
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
    timeout: 20_000,
  });
}

test('app e2e container-log oracle closes over output volume and retrieval failure', (t) => {
  const { root } = fixture(t);
  const outcomes = {};
  for (const mode of ['clean', 'small-match', 'large-match', 'read-failure']) {
    const result = runCase(root, mode);
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.signal, null);
    outcomes[mode] = result.status === 0 ? 'success' : 'failure';
  }

  assert.deepEqual(outcomes, {
    clean: 'success',
    'small-match': 'failure',
    'large-match': 'failure',
    'read-failure': 'failure',
  });
});
