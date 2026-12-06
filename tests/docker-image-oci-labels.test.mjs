// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const buildScript = readFileSync(join(repoRoot, 'scripts/docker/build-image.sh'), 'utf8');
const appDockerfile = readFileSync(join(repoRoot, 'containers/app/Dockerfile'), 'utf8');
const workerDockerfile = readFileSync(join(repoRoot, 'containers/workers/Dockerfile'), 'utf8');

const OCI_LABELS = [
  'org.opencontainers.image.source',
  'org.opencontainers.image.revision',
  'org.opencontainers.image.version',
];

/** Reads one Dockerfile LABEL value binding for static local-build metadata checks. */
function labelBinding(dockerfile, key) {
  const match = dockerfile.match(new RegExp(`^LABEL ${key}="\\$\\{([^}]+)\\}"`, 'mu'));
  return match?.[1] ?? null;
}

/** Mirrors the shell helper's local identity version without invoking Docker. */
function localImageVersion(sourceCommit, releaseTag = '') {
  const version = releaseTag || '';
  return version || sourceCommit || '';
}

test('local image build helper forwards complete OCI identity arguments', () => {
  assert.match(buildScript, /--build-arg "OPENKIT_IMAGE_VERSION=\$\{image_version\}"/);
  assert.match(
    buildScript,
    /--build-arg "OPENKIT_IMAGE_SOURCE=https:\/\/github\.com\/lingkaix\/openkit"/
  );
  assert.match(buildScript, /image_version="\$\{OPENKIT_RELEASE_TAG:-\}"/);
  assert.match(buildScript, /\[\[ -z "\$\{image_version\}" && -n "\$\{source_commit\}" \]\]/u);
});

test('app and worker runtime images declare non-empty OCI label bindings', () => {
  for (const [name, dockerfile] of [
    ['app', appDockerfile],
    ['worker-common', workerDockerfile],
  ]) {
    for (const key of OCI_LABELS) {
      assert.ok(labelBinding(dockerfile, key), `${name} must declare ${key}`);
    }
    assert.equal(
      labelBinding(dockerfile, 'org.opencontainers.image.source'),
      'OPENKIT_IMAGE_SOURCE'
    );
    assert.equal(
      labelBinding(dockerfile, 'org.opencontainers.image.revision'),
      'OPENKIT_SOURCE_COMMIT'
    );
    assert.equal(
      labelBinding(dockerfile, 'org.opencontainers.image.version'),
      'OPENKIT_IMAGE_VERSION'
    );
  }
});

test('untagged clean local builds resolve version to the source commit', () => {
  const sourceCommit = 'a'.repeat(40);
  assert.equal(localImageVersion(sourceCommit, ''), sourceCommit);
  assert.equal(localImageVersion(sourceCommit, 'v0.2.0-rc.1'), 'v0.2.0-rc.1');
});
