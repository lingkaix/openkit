import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/**
 * Reads a UTF-8 repository file used as test-execution configuration evidence.
 *
 * @param {string} relativePath - Repository-relative file path.
 * @returns {string} File contents.
 */
const read = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');
const testEnvScript = read('scripts/test-env.sh');
const testImageDockerfile = read('containers/test-env/Dockerfile');
const testImageSmoke = join(repoRoot, 'containers/test-env/smoke.sh');
const smokeImageScript = join(repoRoot, 'scripts/docker/smoke-image.sh');
const rootManifest = JSON.parse(read('package.json'));
const webManifest = JSON.parse(read('apps/web/package.json'));
const ciWorkflow = parse(read('.github/workflows/ci.yml'));
const turboTasks = JSON.parse(read('turbo.json')).tasks;
const additionalImageBuildInputs = [
  'containers/test-env/browser-tools/package.json',
  'containers/test-env/browser-tools/package-lock.json',
  'scripts/install-security-tools.mjs',
  'scripts/security-tools.json',
  'scripts/install-document-reader.mjs',
  'scripts/document-reader-tools.json',
  'scripts/download-native-client-tools.mjs',
  'scripts/native-client-tools.json',
  'scripts/retrieval-dictionary.py',
  'packages/retrieval-kernel/vendor/mecab-ipadic-2.7.0-20250920.tar.gz',
  'packages/retrieval-kernel/vendor/IPADIC-COPYING',
];

/**
 * Supplies the exact auxiliary inputs required by the real image digest producer.
 *
 * @param {string} fixtureRoot Isolated checkout-shaped fixture root.
 */
function copyImageBuildInputs(fixtureRoot) {
  for (const relativePath of additionalImageBuildInputs) {
    const destination = join(fixtureRoot, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(repoRoot, relativePath), destination);
  }
}

test('real-subscription entrypoint runs only the host runner after separate preflight', () => {
  assert.equal(
    rootManifest.scripts['test:e2e:real-subscription'],
    'bash scripts/test-env.sh host node apps/nanocore/e2e/provider-subscription-real-lifecycle-runner.mjs'
  );
});

/** Leaf ordinary gates that wrap their command with `any` placement. */
const ordinaryAnyPlacedScripts = [
  'build',
  'build:openkit',
  'bundle:openkit',
  'test',
  'typecheck',
  'fmt',
  'format:check',
  'lint',
  'check:repo',
  'lint:staged',
  'commitmsg:check',
  'test:unit',
  'test:coverage',
  'test:e2e:nano',
  'test:e2e:web',
  'test:smoke',
  'test:e2e:real-subscription:preflight',
];

/** Host-only gates that wrap their command with `host` placement. */
const ordinaryHostPlacedScripts = [
  'app:run',
  'init',
  'test:e2e:real-codex',
  'test:e2e:real-provider',
  'test:e2e:real-subscription',
  'test:e2e:real-task-mode',
];

test('ordinary root scripts use any placement rather than image', () => {
  assert.deepEqual(
    Object.fromEntries(
      ordinaryAnyPlacedScripts.map((scriptName) => [
        scriptName,
        typeof rootManifest.scripts[scriptName] === 'string' &&
          /^bash scripts\/test-env\.sh any\b/u.test(rootManifest.scripts[scriptName]),
      ])
    ),
    Object.fromEntries(ordinaryAnyPlacedScripts.map((scriptName) => [scriptName, true]))
  );
  assert.deepEqual(
    Object.fromEntries(
      ordinaryHostPlacedScripts.map((scriptName) => [
        scriptName,
        typeof rootManifest.scripts[scriptName] === 'string' &&
          /^bash scripts\/test-env\.sh host\b/u.test(rootManifest.scripts[scriptName]),
      ])
    ),
    Object.fromEntries(ordinaryHostPlacedScripts.map((scriptName) => [scriptName, true]))
  );
  const installerEntries = Object.entries(rootManifest.scripts).filter(([, command]) =>
    command.endsWith('bash tests/support/nanohost-release-installer-live.sh')
  );
  assert.equal(installerEntries.length, 1, 'root must expose one NanoHost installer host command');
  assert.match(installerEntries[0][1], /^bash scripts\/test-env\.sh host\b/u);
  const placedRootScripts = Object.entries(rootManifest.scripts)
    .filter(
      ([, command]) => typeof command === 'string' && /\bscripts\/test-env\.sh\b/u.test(command)
    )
    .map(([name]) => name);
  const placedRootScriptSet = new Set(placedRootScripts);
  const aggregateScripts = ['verify', 'verify:full', 'verify:l0-l2', 'verify:release'];
  assert.deepEqual(
    Object.fromEntries(
      aggregateScripts.map((scriptName) => [
        scriptName,
        /test-env\.sh/u.test(rootManifest.scripts[scriptName] ?? ''),
      ])
    ),
    Object.fromEntries(aggregateScripts.map((scriptName) => [scriptName, false]))
  );
  assert.deepEqual(
    Object.fromEntries(
      placedRootScripts.map((scriptName) => {
        const tokens = (rootManifest.scripts[scriptName] ?? '')
          .split(/[\s;&|]+/u)
          .map((token) => token.replace(/^['"]+|['"]+$/gu, ''))
          .filter(Boolean);
        const callsPlaced = [];
        for (let index = 0; index < tokens.length; index += 1) {
          if (tokens[index] !== 'pnpm') continue;
          const name = tokens[index + 1] === 'run' ? tokens[index + 2] : tokens[index + 1];
          if (typeof name !== 'string' || name.startsWith('-')) continue;
          if (placedRootScriptSet.has(name) && !callsPlaced.includes(name)) callsPlaced.push(name);
        }
        return [scriptName, callsPlaced];
      })
    ),
    Object.fromEntries(placedRootScripts.map((scriptName) => [scriptName, []]))
  );
  const openkitCliWriter =
    /\besbuild\s+skills\/openkit-cli\.mjs\b[^&|;]*\s--outfile=skills\/openkit-ops\/scripts\/openkit\b/u;
  const writerScripts = Object.entries(rootManifest.scripts)
    .filter(([, command]) => openkitCliWriter.test(command))
    .map(([scriptName]) => scriptName);
  assert.deepEqual(
    writerScripts,
    ['bundle:openkit'],
    'Only bundle:openkit may write the tracked administrator CLI'
  );
  const bundleCommand = rootManifest.scripts['bundle:openkit'] ?? '';
  const bundleWriterIndex = bundleCommand.search(openkitCliWriter);
  assert.ok(
    bundleWriterIndex > 0 &&
      bundleCommand.slice(0, bundleWriterIndex).includes('@openkit/core-client...') &&
      bundleCommand.slice(0, bundleWriterIndex).includes('@openkit/nanocore...'),
    'bundle:openkit must build @openkit/core-client and @openkit/nanocore inputs before bundling'
  );
  const unitCommand = rootManifest.scripts['test:unit'] ?? '';
  const unitComparisonIndex = unitCommand.indexOf('node scripts/check-generated-files.mjs');
  const workspaceTestsIndex = unitCommand.indexOf('turbo run test');
  const rootTestsIndex = unitCommand.indexOf('node scripts/release-tests.mjs --root-node');
  assert.ok(
    unitComparisonIndex > 0 &&
      unitCommand.slice(0, unitComparisonIndex).includes('@openkit/core-client...') &&
      unitCommand.slice(0, unitComparisonIndex).includes('@openkit/nanocore...'),
    'test:unit must compile both administrator CLI Node inputs before its read-only comparison'
  );
  assert.ok(
    workspaceTestsIndex > unitComparisonIndex && rootTestsIndex > unitComparisonIndex,
    'the read-only administrator CLI comparison must precede the distinct workspace and root tests'
  );
});

test('workspace vitest test scripts select tap-flat reporter', () => {
  const observed = {};
  for (const workspaceDir of ['apps', 'packages']) {
    for (const entry of readdirSync(join(repoRoot, workspaceDir), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relativePath = `${workspaceDir}/${entry.name}/package.json`;
      const command = JSON.parse(read(relativePath)).scripts?.test;
      if (typeof command === 'string' && /\bvitest\s+run\b/u.test(command)) {
        observed[relativePath] = /(^|\s)--reporter=tap-flat(\s|$)/u.test(command);
      }
    }
  }
  assert.ok(
    Object.keys(observed).length > 0,
    'no workspace package test script invokes vitest run'
  );
  assert.deepEqual(
    observed,
    Object.fromEntries(Object.keys(observed).map((relativePath) => [relativePath, true]))
  );
});

test('any placement runs the command directly by default', () => {
  const result = spawnSync(
    'bash',
    [join(repoRoot, 'scripts/test-env.sh'), 'any', 'printf', 'DIRECT_ANY'],
    { encoding: 'utf8', cwd: repoRoot }
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'DIRECT_ANY');
  assert.doesNotMatch(result.stderr, /Unknown placement/u);
  assert.doesNotMatch(result.stderr, /Docker is required/u);
});

test('any placement labels host and image environments distinctly', () => {
  const hostEnvironment = { ...process.env };
  delete hostEnvironment.OPENKIT_TEST_EXECUTOR;
  delete hostEnvironment.OPENKIT_TEST_USE_IMAGE;
  const hostRun = spawnSync(
    'bash',
    [
      join(repoRoot, 'scripts/test-env.sh'),
      'any',
      'bash',
      '-c',
      'printf %s "$OPENKIT_TEST_ENVIRONMENT"',
    ],
    { encoding: 'utf8', cwd: repoRoot, env: hostEnvironment }
  );
  const imageFixture = prepareInImageFixture();

  try {
    const imageRun = spawnSync(
      'bash',
      [imageFixture.fixtureScript, 'any', 'bash', '-c', 'printf %s "$OPENKIT_TEST_ENVIRONMENT"'],
      {
        cwd: imageFixture.fixtureRoot,
        encoding: 'utf8',
        env: { ...process.env, OPENKIT_TEST_EXECUTOR: '1' },
      }
    );

    assert.equal(hostRun.status, 0, hostRun.stderr);
    assert.equal(imageRun.status, 0, imageRun.stderr);
    assert.equal(hostRun.stdout, 'host');
    assert.equal(imageRun.stdout, 'image');
  } finally {
    rmSync(imageFixture.fixtureRoot, { force: true, recursive: true });
  }
});

test('any placement does not re-run a failed command inside the image', () => {
  const result = spawnSync(
    'bash',
    [join(repoRoot, 'scripts/test-env.sh'), 'any', 'bash', '-c', 'exit 7'],
    { encoding: 'utf8', cwd: repoRoot }
  );

  assert.equal(result.status, 7, result.stderr);
  assert.doesNotMatch(result.stderr, /Unknown placement/u);
  assert.doesNotMatch(result.stderr, /Docker is required/u);
});

test('host placement refuses to run inside the test image', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-test-env-host-refuse-'));
  const fixtureScript = join(fixtureRoot, 'scripts/test-env.sh');
  const fixtureIdentity = join(fixtureRoot, 'openkit-test-env');

  try {
    mkdirSync(join(fixtureRoot, 'scripts'), { recursive: true });
    writeFileSync(
      fixtureScript,
      testEnvScript.replaceAll('/etc/openkit-test-env', fixtureIdentity),
      { mode: 0o755 }
    );
    writeFileSync(fixtureIdentity, 'identity\n');
    const result = spawnSync('bash', [fixtureScript, 'host', 'printf', 'HOST_INSIDE_IMAGE'], {
      cwd: fixtureRoot,
      encoding: 'utf8',
      env: { ...process.env, OPENKIT_TEST_EXECUTOR: '1' },
    });

    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout, /HOST_INSIDE_IMAGE/u);
    assert.match(result.stderr, /must run on the host/iu);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test('executor metadata alone cannot label a host command as in-image execution', () => {
  const fixture = prepareInImageFixture();
  try {
    rmSync(join(fixture.fixtureRoot, 'openkit-test-env'));
    const result = spawnSync(
      'bash',
      [fixture.fixtureScript, 'any', 'bash', '-c', 'printf %s "$OPENKIT_TEST_ENVIRONMENT"'],
      {
        cwd: fixture.fixtureRoot,
        encoding: 'utf8',
        env: { ...process.env, OPENKIT_TEST_EXECUTOR: '1', OPENKIT_TEST_USE_IMAGE: '0' },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'host');
  } finally {
    rmSync(fixture.fixtureRoot, { force: true, recursive: true });
  }
});

test('inside-image placement rejects a stale build-input digest before running the check', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-test-env-stale-fast-path-'));
  const fixtureScript = join(fixtureRoot, 'scripts/test-env.sh');
  const fixtureIdentity = join(fixtureRoot, 'openkit-test-env');

  try {
    for (const directory of ['apps/web', 'containers/test-env', 'scripts/docker']) {
      mkdirSync(join(fixtureRoot, directory), { recursive: true });
    }
    writeFileSync(
      fixtureScript,
      testEnvScript
        .replaceAll('/etc/openkit-test-env', fixtureIdentity)
        .replaceAll('/workspace', fixtureRoot),
      { mode: 0o755 }
    );
    writeFileSync(
      join(fixtureRoot, 'scripts/docker/test-image-tag.mjs'),
      read('scripts/docker/test-image-tag.mjs')
    );
    for (const relativePath of [
      'apps/web/package.json',
      'containers/images.json',
      'containers/test-env/Dockerfile',
      'containers/test-env/smoke.sh',
    ]) {
      writeFileSync(join(fixtureRoot, relativePath), read(relativePath));
    }
    copyImageBuildInputs(fixtureRoot);
    writeFileSync(fixtureIdentity, 'sha256:stale\n');
    writeFileSync(`${fixtureIdentity}-build-input-digest`, 'sha256:stale\n');

    const result = spawnSync(
      'bash',
      [fixtureScript, 'any', 'bash', '-c', 'printf STALE_IMAGE_ACCEPTED'],
      {
        cwd: fixtureRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          OPENKIT_TEST_EXECUTOR: '1',
          OPENKIT_TEST_IMAGE_BUILD_INPUT_DIGEST: 'sha256:stale',
        },
      }
    );

    assert.notEqual(
      result.status,
      0,
      `inside-image any placement accepted a stale build-input digest: ${result.stdout}`
    );
    assert.doesNotMatch(result.stderr, /Unknown placement/u);
    assert.match(result.stderr, /build-input digest/iu);
    assert.doesNotMatch(result.stdout, /STALE_IMAGE_ACCEPTED/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test('test image uses the exact worker baseline Node digest and does not derive worker-common', () => {
  const workerFrom = read('containers/workers/Dockerfile').match(
    /^FROM (node:\d+\.\d+\.\d+-trixie-slim@sha256:[a-f0-9]{64}) AS worker-common$/mu
  )?.[1];
  const testEnvFrom = testImageDockerfile.match(/^FROM (\S+)$/mu)?.[1];

  assert.ok(
    workerFrom,
    'containers/workers/Dockerfile does not declare a digest-pinned Node worker-common base'
  );
  assert.equal(
    testEnvFrom,
    workerFrom,
    'containers/test-env/Dockerfile Node FROM drifted from the worker baseline digest'
  );
  assert.doesNotMatch(
    testImageDockerfile,
    /^FROM worker-common\b/mu,
    'containers/test-env/Dockerfile derives from worker-common; it is an internal sibling of that public base'
  );
});

test('test image does not globally select the internal self-check executor', () => {
  assert.doesNotMatch(
    testImageDockerfile,
    /^\s*ENV\s+OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR\b/mu,
    'containers/test-env/Dockerfile changes NanoCore default worker behavior for ordinary tests'
  );
});

test('test image installs the exact workspace Playwright version', () => {
  const workspaceDeclaration = webManifest.devDependencies['@playwright/test'];
  assert.match(
    workspaceDeclaration,
    /^\d+\.\d+\.\d+$/u,
    'the workspace does not pin Playwright exactly'
  );
  const workspaceVersion = workspaceDeclaration;

  // The image installs the browser tooling from a committed, locked manifest instead of an
  // unverified inline npx download, and the lock must resolve the workspace version.
  const browserTools = JSON.parse(read('containers/test-env/browser-tools/package.json'));
  assert.equal(browserTools.dependencies.playwright, workspaceVersion);
  const browserLock = JSON.parse(read('containers/test-env/browser-tools/package-lock.json'));
  assert.equal(browserLock.packages['node_modules/playwright'].version, workspaceVersion);
  assert.match(
    testImageDockerfile,
    /^RUN npm ci --prefix \/opt\/openkit-browser-tools --ignore-scripts/mu,
    'containers/test-env/Dockerfile does not install the locked browser tooling'
  );
  assert.doesNotMatch(
    testImageDockerfile,
    /npx\b[^\n]*playwright@/u,
    'containers/test-env/Dockerfile still installs browser tooling from an unverified inline source'
  );

  // Browser bytes come from the digest-pinned official supplier at that same version.
  const supplier = testImageDockerfile.match(
    /^FROM mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-noble@sha256:([a-f0-9]{64}) AS browser-supply$/mu
  );
  assert.ok(
    supplier,
    'containers/test-env/Dockerfile does not copy browser bytes from a digest-pinned supplier stage'
  );
  assert.equal(supplier[1], workspaceVersion);
  assert.match(
    testImageDockerfile,
    /^COPY --from=browser-supply \/ms-playwright\/ \/ms-playwright\/$/mu
  );
});

test('test image smoke requires Playwright headless-shell and rejects Xvfb', () => {
  const browserRoot = mkdtempSync(join(tmpdir(), 'openkit-test-env-browser-smoke-'));
  const fakeBin = join(browserRoot, 'bin');
  const forbiddenBin = join(browserRoot, 'forbidden-bin');

  try {
    mkdirSync(fakeBin);
    mkdirSync(forbiddenBin);
    // Tool version probes are external effects of this browser-inventory check.
    // Isolate them so the host's installed runtimes and Xvfb cannot decide it.
    for (const command of [
      'node',
      'pnpm',
      'zizmor',
      'actionlint',
      'osv-scanner',
      'jq',
      'python3',
      'rustc',
      'cargo',
      'rustfmt',
      'weavon',
    ]) {
      writeFileSync(
        join(fakeBin, command),
        '#!/bin/sh\ncase "$*" in --version|-version|"clippy --version"|"auditable --version") echo fixture-version;; *) exit 97;; esac\n',
        { mode: 0o755 }
      );
    }
    const nativeVersionStubs = {
      git: '#!/bin/sh\ncase "$*" in --version) echo "git version 2.47.3";; "init -q --object-format=sha256 --ref-format=reftable "*) exit 0;; "-C "*" rev-parse --show-object-format") echo sha256;; "-C "*" rev-parse --show-ref-format") echo reftable;; *) exit 97;; esac\n',
      aws: '#!/bin/sh\n[ "$*" = "--version" ] || exit 97\necho "aws-cli/2.40.0 fixture"\n',
      docker:
        '#!/bin/sh\n[ "$*" = "--version" ] || exit 97\necho "Docker version 29.7.2, build fixture"\n',
      kubectl:
        '#!/bin/sh\ncase "$*" in "version --client --output=json"|"version --client=true --output=json") echo \'{"clientVersion":{"gitVersion":"v1.37.2"}}\';; *) exit 97;; esac\n',
      ssh: '#!/bin/sh\n[ "$*" = "-V" ] || exit 97\necho "OpenSSH_10.0p2 Debian-7+deb13u4" >&2\n',
      'ssh-add': '#!/bin/sh\nexit 97\n',
      'ssh-agent': '#!/bin/sh\nexit 97\n',
      openssl: '#!/bin/sh\n[ "$*" = "version" ] || exit 97\necho "OpenSSL fixture"\n',
    };
    for (const [command, content] of Object.entries(nativeVersionStubs))
      writeFileSync(join(fakeBin, command), content, { mode: 0o755 });
    for (const command of ['bash', 'find', 'basename', 'mktemp', 'rm']) {
      const executable = existsSync(`/usr/bin/${command}`)
        ? `/usr/bin/${command}`
        : `/bin/${command}`;
      writeFileSync(join(fakeBin, command), `#!/bin/sh\nexec ${executable} "$@"\n`, {
        mode: 0o755,
      });
    }
    writeFileSync(join(forbiddenBin, 'Xvfb'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const browserEnv = {
      ...process.env,
      PATH: fakeBin,
      PLAYWRIGHT_BROWSERS_PATH: browserRoot,
    };
    mkdirSync(join(browserRoot, 'chromium-123'));
    const arbitraryChromium = spawnSync('bash', [testImageSmoke], {
      encoding: 'utf8',
      env: browserEnv,
    });
    rmSync(join(browserRoot, 'chromium-123'), { recursive: true });
    mkdirSync(join(browserRoot, 'chromium_headless_shell-123'));
    const headlessShell = spawnSync('bash', [testImageSmoke], {
      encoding: 'utf8',
      env: browserEnv,
    });
    for (const command of ['aws', 'docker', 'kubectl', 'ssh', 'ssh-add', 'ssh-agent']) {
      rmSync(join(fakeBin, command));
      const missingClient = spawnSync('bash', [testImageSmoke], {
        encoding: 'utf8',
        env: browserEnv,
      });
      assert.notEqual(missingClient.status, 0, `smoke silently accepted missing ${command}`);
      writeFileSync(join(fakeBin, command), nativeVersionStubs[command], { mode: 0o755 });
    }
    const forbiddenXvfb = spawnSync('bash', [testImageSmoke], {
      encoding: 'utf8',
      env: { ...browserEnv, PATH: `${forbiddenBin}:${fakeBin}` },
    });

    assert.deepEqual(
      {
        arbitraryChromiumStatus: arbitraryChromium.status,
        forbiddenXvfbStatus: forbiddenXvfb.status,
        headlessShellStatus: headlessShell.status,
      },
      {
        arbitraryChromiumStatus: 1,
        forbiddenXvfbStatus: 1,
        headlessShellStatus: 0,
      }
    );
    assert.match(arbitraryChromium.stdout, /chromium-headless-shell: $/u);
    assert.match(arbitraryChromium.stderr, /missing under /u);
    assert.match(
      headlessShell.stdout,
      /chromium_headless_shell-123\nOpenKit test-env image smoke OK/u
    );
    assert.match(forbiddenXvfb.stderr, /Xvfb must not be installed/u);
  } finally {
    rmSync(browserRoot, { force: true, recursive: true });
  }
});

test('smoke-image verifies the test-env build-input label before execution', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-test-image-smoke-'));
  const fakeBin = join(fixtureRoot, 'bin');
  const dockerLog = join(fixtureRoot, 'docker.log');
  const expectedDigest = spawnSync(
    process.execPath,
    [join(repoRoot, 'scripts/docker/test-image-tag.mjs'), '--digest'],
    { encoding: 'utf8' }
  );

  try {
    assert.equal(expectedDigest.status, 0, expectedDigest.stderr);
    mkdirSync(fakeBin);
    writeFileSync(
      join(fakeBin, 'docker'),
      `#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [[ "$*" == *inspect* ]]; then
  printf '%s\n' "$FAKE_TEST_IMAGE_LABEL"
  exit 0
fi
if [[ "$1" == "run" ]]; then
  exit 0
fi
exit 97
`,
      { mode: 0o755 }
    );
    const baseEnv = {
      ...process.env,
      FAKE_DOCKER_LOG: dockerLog,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    };
    const mismatched = spawnSync('bash', [smokeImageScript, 'test-env', 'openkit/test-env:test'], {
      encoding: 'utf8',
      env: { ...baseEnv, FAKE_TEST_IMAGE_LABEL: 'sha256:mismatched' },
    });
    const mismatchedLog = readFileSync(dockerLog, 'utf8');
    writeFileSync(dockerLog, '');
    const matched = spawnSync('bash', [smokeImageScript, 'test-env', 'openkit/test-env:test'], {
      encoding: 'utf8',
      env: { ...baseEnv, FAKE_TEST_IMAGE_LABEL: expectedDigest.stdout.trim() },
    });
    const matchedLog = readFileSync(dockerLog, 'utf8');

    assert.deepEqual(
      { matchedStatus: matched.status, mismatchedStatus: mismatched.status },
      { matchedStatus: 0, mismatchedStatus: 1 }
    );
    assert.doesNotMatch(mismatchedLog, /^run\b/mu);
    assert.match(matchedLog, /inspect/u);
    assert.match(matchedLog, /^run\b/mu);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test('native client supply is verified as one download phase before local archive execution', () => {
  const dockerfile = testImageDockerfile.replace(/\\\r?\n/gu, ' ');
  for (const input of [
    'scripts/download-native-client-tools.mjs',
    'scripts/native-client-tools.json',
  ]) {
    assert.ok(
      dockerfile.split('\n').some((line) => line.startsWith('COPY ') && line.includes(input)),
      `${input} is not copied into the image`
    );
  }
  const phase = dockerfile
    .split('\n')
    .find((line) => line.startsWith('RUN ') && line.includes('download-native-client-tools.mjs'));
  assert.ok(
    phase,
    'one successful bounded download phase must gate later archive/package consumption'
  );
  const downloadAt = phase.indexOf('download-native-client-tools.mjs');
  for (const marker of ['docker-cli.deb', 'openssh-client.deb', 'unzip', 'aws/install'])
    assert.ok(
      phase.indexOf(marker) > downloadAt,
      `${marker} precedes or escapes the verified download phase`
    );
  const gateAt = phase.indexOf('&&', downloadAt);
  assert.ok(gateAt > downloadAt, 'download completion must gate all supplier consumption');
  assert.doesNotMatch(phase.slice(downloadAt, gateAt), /[;|]/u);
  assert.doesNotMatch(phase.slice(downloadAt), /\|\s*(?:bash|sh)\b/u);
  assert.doesNotMatch(
    phase,
    /python3\s+-m\s+zipfile/u,
    'AWS bundle executable modes must survive extraction'
  );
  assert.match(phase, /--no-install-recommends/u);
  assert.match(
    phase,
    /dpkg-query/u,
    'compare actual installed Debian package versions, including epochs'
  );
  const smoke = read('containers/test-env/smoke.sh');
  for (const command of ['aws --version', 'docker --version', 'ssh -V'])
    assert.ok(smoke.includes(command));
  assert.match(smoke, /kubectl\s+version\s+--client(?:=true)?\s+--output=json/u);
  for (const command of ['ssh-add', 'ssh-agent']) assert.ok(smoke.includes(command));
  assert.doesNotMatch(smoke, /ssh-add\s+-V/u);
});

test('test image content tag changes with every manifest-selected build input', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-test-image-tag-'));
  const tagScript = join(fixtureRoot, 'scripts/docker/test-image-tag.mjs');
  const fixtureWebManifest = join(fixtureRoot, 'apps/web/package.json');
  const fixtureImageManifest = join(fixtureRoot, 'containers/images.json');
  const fixtureManifest = {
    images: [
      {
        context: '.',
        dockerfile: 'containers/test-env/Dockerfile',
        id: 'test-env',
        localTag: 'openkit/test-env:dev',
        platforms: ['linux/amd64'],
        repository: 'openkit-test-env',
        smoke: 'containers/test-env/smoke.sh',
      },
    ],
    registry: 'ghcr.io',
  };

  try {
    for (const directory of ['apps/web', 'containers/test-env', 'scripts/docker']) {
      mkdirSync(join(fixtureRoot, directory), { recursive: true });
    }
    writeFileSync(tagScript, read('scripts/docker/test-image-tag.mjs'));
    writeFileSync(fixtureImageManifest, JSON.stringify(fixtureManifest));
    writeFileSync(join(fixtureRoot, 'containers/test-env/Dockerfile'), testImageDockerfile);
    writeFileSync(
      join(fixtureRoot, 'containers/test-env/smoke.sh'),
      read('containers/test-env/smoke.sh')
    );
    writeFileSync(fixtureWebManifest, `${JSON.stringify(webManifest)}\n`);
    copyImageBuildInputs(fixtureRoot);

    const before = spawnSync(process.execPath, [tagScript], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    });
    assert.equal(before.status, 0, before.stderr);
    const fullBefore = spawnSync(process.execPath, [tagScript, '--digest'], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    });
    assert.equal(fullBefore.status, 0, fullBefore.stderr);
    for (const input of [
      'scripts/install-document-reader.mjs',
      'scripts/document-reader-tools.json',
      'scripts/download-native-client-tools.mjs',
      'scripts/native-client-tools.json',
    ]) {
      const fixtureInput = join(fixtureRoot, input);
      const originalBytes = readFileSync(fixtureInput);
      try {
        writeFileSync(fixtureInput, Buffer.concat([originalBytes, Buffer.from('\n')]));
        const changed = spawnSync(process.execPath, [tagScript, '--digest'], {
          cwd: fixtureRoot,
          encoding: 'utf8',
        });
        assert.equal(changed.status, 0, changed.stderr);
        assert.notEqual(
          changed.stdout.trim(),
          fullBefore.stdout.trim(),
          `${input} is absent from image identity`
        );
      } finally {
        writeFileSync(fixtureInput, originalBytes);
      }
    }
    writeFileSync(
      fixtureWebManifest,
      `${JSON.stringify({
        ...webManifest,
        devDependencies: {
          ...webManifest.devDependencies,
          '@playwright/test': '99.0.0',
        },
      })}\n`
    );
    const after = spawnSync(process.execPath, [tagScript], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    });
    assert.equal(after.status, 0, after.stderr);
    writeFileSync(fixtureWebManifest, `${JSON.stringify(webManifest)}\n`);
    writeFileSync(
      fixtureImageManifest,
      JSON.stringify({
        ...fixtureManifest,
        images: [{ ...fixtureManifest.images[0], context: 'containers/test-env' }],
      })
    );
    const afterContextChange = spawnSync(process.execPath, [tagScript], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    });
    assert.equal(afterContextChange.status, 0, afterContextChange.stderr);
    writeFileSync(
      fixtureImageManifest,
      JSON.stringify({
        ...fixtureManifest,
        images: [{ ...fixtureManifest.images[0], platforms: ['linux/arm64'] }],
      })
    );
    const afterPlatformsChange = spawnSync(process.execPath, [tagScript], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    });
    assert.equal(afterPlatformsChange.status, 0, afterPlatformsChange.stderr);

    assert.deepEqual(
      {
        contextChangesTag: before.stdout.trim() !== afterContextChange.stdout.trim(),
        platformsChangesTag: before.stdout.trim() !== afterPlatformsChange.stdout.trim(),
        webManifestChangesTag: before.stdout.trim() !== after.stdout.trim(),
      },
      {
        contextChangesTag: true,
        platformsChangesTag: true,
        webManifestChangesTag: true,
      },
      'test image tag does not cover every manifest-selected build input'
    );
    writeFileSync(fixtureImageManifest, JSON.stringify(fixtureManifest));
    for (const relativePath of additionalImageBuildInputs) {
      const fixtureInput = join(fixtureRoot, relativePath);
      const original = readFileSync(fixtureInput);
      writeFileSync(fixtureInput, Buffer.concat([original, Buffer.from('changed fixture input')]));
      const changed = spawnSync(process.execPath, [tagScript], {
        cwd: fixtureRoot,
        encoding: 'utf8',
      });
      assert.equal(changed.status, 0, changed.stderr);
      assert.notEqual(
        changed.stdout.trim(),
        before.stdout.trim(),
        `${relativePath} must affect the tag`
      );
      writeFileSync(fixtureInput, original);
    }
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

/**
 * Builds a checkout-shaped fixture of test-env.sh that is already inside the image.
 *
 * When `digestFileContents` is omitted, the baked digest matches the fixture tree so an in-image `any` command can run.
 *
 * @param {string} [digestFileContents] Optional mismatched digest file body.
 * @returns {{ fixtureRoot: string, fixtureScript: string }} Fixture paths.
 */
function prepareInImageFixture(digestFileContents) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-test-env-in-image-'));
  const fixtureScript = join(fixtureRoot, 'scripts/test-env.sh');
  const fixtureIdentity = join(fixtureRoot, 'openkit-test-env');

  for (const directory of ['apps/web', 'containers/test-env', 'scripts/docker']) {
    mkdirSync(join(fixtureRoot, directory), { recursive: true });
  }
  writeFileSync(
    fixtureScript,
    testEnvScript
      .replaceAll('/etc/openkit-test-env', fixtureIdentity)
      .replaceAll('/workspace', fixtureRoot),
    { mode: 0o755 }
  );
  writeFileSync(
    join(fixtureRoot, 'scripts/docker/test-image-tag.mjs'),
    read('scripts/docker/test-image-tag.mjs')
  );
  for (const relativePath of [
    'apps/web/package.json',
    'containers/images.json',
    'containers/test-env/Dockerfile',
    'containers/test-env/smoke.sh',
  ]) {
    writeFileSync(join(fixtureRoot, relativePath), read(relativePath));
  }
  copyImageBuildInputs(fixtureRoot);
  writeFileSync(fixtureIdentity, 'identity\n');
  const digest =
    digestFileContents ??
    spawnSync(
      process.execPath,
      [join(fixtureRoot, 'scripts/docker/test-image-tag.mjs'), '--digest'],
      { cwd: fixtureRoot, encoding: 'utf8' }
    ).stdout;
  writeFileSync(
    `${fixtureIdentity}-build-input-digest`,
    digest.endsWith('\n') ? digest : `${digest}\n`
  );
  return { fixtureRoot, fixtureScript };
}

/**
 * Resolves the git `safe.directory` values one merged workflow environment declares.
 *
 * @param {Record<string, unknown>} env - Merged workflow-level and job-level environment map.
 * @returns {string[]} Declared `safe.directory` values in declaration order.
 */
const declaredGitSafeDirectories = (env) => {
  const declared = [];
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  for (let index = 0; index < count; index += 1) {
    if (env[`GIT_CONFIG_KEY_${index}`] !== 'safe.directory') continue;
    const value = env[`GIT_CONFIG_VALUE_${index}`];
    if (typeof value === 'string' && value.length > 0) declared.push(value);
  }
  return declared;
};

/**
 * Reads the workspace dependency graph from every app and package manifest.
 *
 * @returns {Map<string, string[]>} Package name to its declared workspace dependency names.
 */
const readWorkspaceGraph = () => {
  const graph = new Map();
  for (const workspaceDir of ['apps', 'packages']) {
    for (const entry of readdirSync(join(repoRoot, workspaceDir), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(repoRoot, workspaceDir, entry.name, 'package.json');
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const declared = { ...manifest.dependencies, ...manifest.devDependencies };
      graph.set(
        manifest.name,
        Object.entries(declared)
          .filter(([, range]) => typeof range === 'string' && range.startsWith('workspace:'))
          .map(([name]) => name)
      );
    }
  }
  return graph;
};

/**
 * Resolves the transitive workspace dependencies of one package, excluding the package itself.
 *
 * @param {Map<string, string[]>} graph - Workspace dependency graph.
 * @param {string} packageName - Package whose dependencies are resolved.
 * @returns {Set<string>} Transitive workspace dependency names.
 */
const workspaceDependencyClosure = (graph, packageName) => {
  const resolved = new Set();
  const pending = [...(graph.get(packageName) ?? [])];
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === undefined || resolved.has(next)) continue;
    resolved.add(next);
    pending.push(...(graph.get(next) ?? []));
  }
  return resolved;
};

/**
 * Asks Turbo which packages one build selection would build.
 *
 * @param {string[]} filters - Turbo `--filter` values taken from a root gate command.
 * @returns {Set<string>} Package names Turbo selects for the build task.
 */
const turboBuildSelection = (filters) => {
  const result = spawnSync(
    join(repoRoot, 'node_modules/.bin/turbo'),
    ['run', 'build', ...filters.map((filter) => `--filter=${filter}`), '--dry=json'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );

  assert.equal(result.status, 0, result.stderr);
  return new Set(
    JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))).tasks.map((task) => task.package)
  );
};

// The image runs as root while the bind-mounted checkout keeps the runner user's ownership, so
// every gate placed in the image reaches a repository git refuses to read until the checkout is
// declared safe. `actions/checkout` declares it only under a temporary HOME its own steps use.
// The container checkout is `/__w/<repository>/<repository>`; no repository file names the GitHub
// repository independently, so one shared same-segment path is the strongest available static
// check. It rejects a wildcard, which would disable the ownership check for every repository, and
// a prefix or mismatched pair, which would leave the checkout uncovered.
test('every image-placed CI gate can run git against the checked-out repository', () => {
  const containerJobs = Object.entries(ciWorkflow.jobs).filter(([, job]) => job.container);

  assert.ok(containerJobs.length > 0, 'no CI job is placed inside the test execution image');

  const declared = Object.fromEntries(
    containerJobs.map(([jobId, job]) => [
      jobId,
      declaredGitSafeDirectories({ ...ciWorkflow.env, ...job.env }),
    ])
  );
  const distinct = new Set(Object.values(declared).flat());

  assert.deepEqual(
    Object.fromEntries(Object.entries(declared).map(([jobId, values]) => [jobId, values.length])),
    Object.fromEntries(Object.keys(declared).map((jobId) => [jobId, 1]))
  );
  assert.equal(
    distinct.size,
    1,
    `image-placed jobs disagree on the safe checkout path: ${[...distinct]}`
  );
  assert.match([...distinct][0], /^\/__w\/([^/]+)\/\1$/u);
});

// A workspace package publishes its types and entry through `dist`, which `.gitignore` excludes, so
// a gate that compiles or imports a dependent package must build the dependency graph rather than
// the single package. The selection is read back from Turbo rather than from the command text,
// because a filter that looks plausible can still select the wrong packages: `@openkit/protocol^...`
// selects five packages although `@openkit/protocol` declares no workspace dependency at all.
test('gates that compile or import a workspace package build its dependencies first', () => {
  assert.deepEqual(
    Object.fromEntries(
      ['typecheck', 'test'].map((taskName) => [
        taskName,
        (turboTasks[taskName]?.dependsOn ?? []).includes('^build'),
      ])
    ),
    { test: true, typecheck: true }
  );

  const graph = readWorkspaceGraph();
  const exercisedPackages = {
    'test:e2e:nano': ['@openkit/nanocore', '@openkit/worker-shim'],
    'test:e2e:web': ['@openkit/nanocore', '@openkit/web'],
    'test:smoke': ['@openkit/nanocore', '@openkit/web'],
  };
  const unbuilt = Object.fromEntries(
    Object.entries(exercisedPackages).map(([scriptName, packageNames]) => {
      const command = rootManifest.scripts[scriptName] ?? '';
      const filters = [...command.matchAll(/--filter=(\S+)/gu)].map((match) => match[1]);
      const selected = filters.length === 0 ? new Set() : turboBuildSelection(filters);
      const required = packageNames.flatMap((packageName) => [
        ...workspaceDependencyClosure(graph, packageName),
      ]);
      return [scriptName, [...new Set(required)].filter((name) => !selected.has(name)).sort()];
    })
  );

  assert.deepEqual(
    unbuilt,
    Object.fromEntries(Object.keys(exercisedPackages).map((scriptName) => [scriptName, []]))
  );
});

// Rust embeds this Core-owned value, so both cached compilation paths must hash it.
test('NanoHost build and lint cache inputs include the shared transport revision', () => {
  const result = spawnSync(
    join(repoRoot, 'node_modules/.bin/turbo'),
    ['run', 'build', 'lint', '--filter=@openkit/nanohost', '--only', '--dry=json'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  assert.equal(result.status, 0, result.stderr);
  const tasks = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))).tasks;
  for (const name of ['build', 'lint']) {
    const task = tasks.find((candidate) => candidate.taskId === `@openkit/nanohost#${name}`);
    assert.ok(task, `NanoHost ${name} task is missing`);
    assert.ok(
      Object.keys(task.inputs).some(
        (input) =>
          resolve(repoRoot, 'apps/nanohost', input) ===
          join(repoRoot, 'apps/nanocore/src/hosts/nanohost-transport-revision.json')
      ),
      `NanoHost ${name} cache omits its embedded transport revision`
    );
  }
});

// Both NanoHost production code (docs/core/nanohost-object-contract.json via include_str!) and
// NanoCore/NanoHost boundary tests depend on the shared object-exchange contract, so editing it
// must invalidate Host build, Host lint, Host test, and NanoCore test caches.
test('NanoHost build, lint, test, and NanoCore test caches invalidate when the shared object contract changes', () => {
  const contractPath = join(repoRoot, 'docs/core/nanohost-object-contract.json');
  const trackedTasks = [
    ['@openkit/nanohost#build', 'apps/nanohost'],
    ['@openkit/nanohost#lint', 'apps/nanohost'],
    ['@openkit/nanohost#test', 'apps/nanohost'],
    ['@openkit/nanocore#test', 'apps/nanocore'],
  ];

  const live = spawnSync(
    join(repoRoot, 'node_modules/.bin/turbo'),
    [
      'run',
      'build',
      'lint',
      'test',
      '--filter=@openkit/nanohost',
      '--filter=@openkit/nanocore',
      '--only',
      '--dry=json',
    ],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  assert.equal(live.status, 0, live.stderr);
  const liveTasks = JSON.parse(live.stdout.slice(live.stdout.indexOf('{'))).tasks;
  for (const [taskId, packageDir] of trackedTasks) {
    const task = liveTasks.find((candidate) => candidate.taskId === taskId);
    assert.ok(task, `${taskId} task is missing`);
    assert.ok(
      Object.keys(task.inputs).some(
        (input) => resolve(repoRoot, packageDir, input) === contractPath
      ),
      `${taskId} cache omits docs/core/nanohost-object-contract.json`
    );
  }
  const nanocoreTestTask = liveTasks.find(
    (candidate) => candidate.taskId === '@openkit/nanocore#test'
  );
  assert.ok(
    Object.keys(nanocoreTestTask.inputs).some(
      (input) =>
        resolve(repoRoot, 'apps/nanocore', input) ===
        join(repoRoot, 'apps/nanocore/src/storage/hosts-boot-enroll.test.ts')
    ),
    '@openkit/nanocore#test must retain its default package inputs alongside the shared contract'
  );

  const fixture = mkdtempSync(join(tmpdir(), 'openkit-object-contract-cache-'));
  try {
    mkdirSync(join(fixture, 'apps/nanohost/src'), { recursive: true });
    mkdirSync(join(fixture, 'apps/nanocore/src/hosts'), { recursive: true });
    mkdirSync(join(fixture, 'docs/core'), { recursive: true });

    writeFileSync(
      join(fixture, 'package.json'),
      JSON.stringify({
        name: 'openkit-cache-fixture',
        private: true,
        packageManager: rootManifest.packageManager,
      })
    );
    writeFileSync(join(fixture, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    writeFileSync(
      join(fixture, 'pnpm-lock.yaml'),
      'lockfileVersion: "9.0"\nimporters:\n  .: {}\n  apps/nanohost: {}\n  apps/nanocore: {}\n'
    );
    writeFileSync(join(fixture, '.mise.toml'), read('.mise.toml'));
    writeFileSync(join(fixture, 'biome.json'), read('biome.json'));
    writeFileSync(join(fixture, 'tsconfig.base.json'), read('tsconfig.base.json'));
    writeFileSync(join(fixture, 'turbo.json'), read('turbo.json'));
    writeFileSync(join(fixture, 'apps/nanohost/mise.toml'), read('apps/nanohost/mise.toml'));
    writeFileSync(
      join(fixture, 'apps/nanohost/package.json'),
      JSON.stringify({
        name: '@openkit/nanohost',
        private: true,
        scripts: { build: 'true', lint: 'true', test: 'true' },
      })
    );
    writeFileSync(join(fixture, 'apps/nanohost/Cargo.toml'), '[package]\nname = "nanohost"\n');
    writeFileSync(join(fixture, 'apps/nanohost/Cargo.lock'), 'version = 4\n');
    writeFileSync(join(fixture, 'apps/nanohost/src/main.rs'), 'fn main() {}\n');
    writeFileSync(
      join(fixture, 'apps/nanocore/package.json'),
      JSON.stringify({
        name: '@openkit/nanocore',
        private: true,
        scripts: { build: 'true', lint: 'true', test: 'true' },
      })
    );
    writeFileSync(join(fixture, 'apps/nanocore/tsconfig.json'), '{}');
    writeFileSync(
      join(fixture, 'apps/nanocore/src/hosts/nanohost-transport-revision.json'),
      read('apps/nanocore/src/hosts/nanohost-transport-revision.json')
    );

    const originalContract = read('docs/core/nanohost-object-contract.json');
    writeFileSync(join(fixture, 'docs/core/nanohost-object-contract.json'), originalContract);

    const gitInit = spawnSync('git', ['init', '-q'], { cwd: fixture, encoding: 'utf8' });
    assert.equal(gitInit.status, 0, gitInit.stderr);

    const readHashes = () => {
      const dry = spawnSync(
        join(repoRoot, 'node_modules/.bin/turbo'),
        [
          'run',
          'build',
          'lint',
          'test',
          '--filter=@openkit/nanohost',
          '--filter=@openkit/nanocore',
          '--only',
          '--dry=json',
        ],
        { cwd: fixture, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
      );
      assert.equal(dry.status, 0, dry.stderr);
      const tasks = JSON.parse(dry.stdout.slice(dry.stdout.indexOf('{'))).tasks;
      return Object.fromEntries(
        trackedTasks.map(([taskId]) => {
          const found = tasks.find((candidate) => candidate.taskId === taskId);
          assert.ok(found, `fixture missing ${taskId}`);
          return [taskId, found.hash];
        })
      );
    };

    const beforeHashes = readHashes();
    const updatedContract = originalContract.replace(
      '"image.acquire": 900000',
      '"image.acquire": 900001'
    );
    assert.notEqual(updatedContract, originalContract);
    writeFileSync(join(fixture, 'docs/core/nanohost-object-contract.json'), updatedContract);
    const afterHashes = readHashes();

    for (const [taskId] of trackedTasks) {
      assert.notEqual(
        afterHashes[taskId],
        beforeHashes[taskId],
        `${taskId} task hash did not change when docs/core/nanohost-object-contract.json changed`
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
