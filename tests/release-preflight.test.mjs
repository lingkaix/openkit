import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  DRIZZLE_ROOT,
  isValidJournalScope,
  journalScopesFromPaths,
} from '../scripts/lib/drizzle-journal.mjs';
import {
  admittedTransitionFacts,
  compatibleTransitionFacts,
  observePublishedPredecessor,
  parseOpenShellRelease,
  readReleaseAssessment,
  validateReleasePreflight,
} from '../scripts/release-preflight.mjs';
import {
  applyStablePromotion,
  planStablePromotion,
  promotionAssets,
} from '../scripts/release-promotion.mjs';
import { createReleaseManifest, validateReleaseManifest } from '../scripts/release-record.mjs';

const preflightScript = join(process.cwd(), 'scripts', 'release-preflight.mjs');

test('release preflight accepts product tags independently of private package versions', () => {
  const repoRoot = makeReleaseFixture({ packageVersion: '9.9.9' });

  const result = validateReleasePreflight({
    repoRoot,
    requireReleaseImageDigests: true,
    tag: 'v0.0.1',
  });

  assert.equal(result.version, '0.0.1');
  assert.deepEqual(result.releaseImages, ['app', 'worker-base', 'worker-runtimes']);
});

test('release preflight rejects a missing public release worker base', () => {
  const repoRoot = makeReleaseFixture({ includeReleaseWorkerBase: false });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /exactly one public release worker base/
  );
});

test('release preflight requires one explicitly anonymous public worker base', () => {
  const missingFlagRoot = makeReleaseFixture({ baseAnonymousPull: false });
  const invalidFlagRoot = makeReleaseFixture({ baseAnonymousPull: 'yes' });
  const leafFlagRoot = makeReleaseFixture({ leafAnonymousPull: true });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot: missingFlagRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /must declare anonymousPull: true/
  );
  assert.throws(
    () => validateReleasePreflight({ repoRoot: invalidFlagRoot, tag: 'v0.0.1' }),
    /anonymousPull must be a boolean/
  );
  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot: leafFlagRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /only the public release worker base/
  );
});

test('release preflight rejects a structural empty-declared-set worker base that declares workerContract', () => {
  const repoRoot = makeReleaseFixture({
    baseHasWorkerContract: true,
    includeReleaseWorkerBase: true,
  });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /workerContract/
  );
});

test('release preflight rejects more than one structural empty-declared-set worker base', () => {
  const repoRoot = makeReleaseFixture({
    includeReleaseWorkerBase: true,
    includeSecondReleaseWorkerBase: true,
  });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /empty declared|more than one|duplicate .*base/i
  );
});

test('release preflight rejects uppercase release tags and prerelease identifiers', () => {
  const repoRoot = makeReleaseFixture();

  for (const tag of ['V0.0.1', 'v0.0.1-RC.1', 'v0.0.1-Beta']) {
    assert.throws(
      () => validateReleasePreflight({ repoRoot, requireReleaseImageDigests: true, tag }),
      /Release tag must match/
    );
  }
});

test('release preflight rejects non-semantic release tags', () => {
  const repoRoot = makeReleaseFixture();

  for (const tag of ['v01.0.0', 'v0.0.1-', 'v0.0.1-rc..1', 'v0.0.1-01']) {
    assert.throws(() => validateReleasePreflight({ repoRoot, tag }), /Release tag must match/);
  }
});

test('release preflight can block stable tags while the first stable release is not admitted', () => {
  const repoRoot = makeReleaseFixture();

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requirePrerelease: true,
        tag: 'v0.0.1',
      }),
    /must identify a prerelease/
  );
  assert.doesNotThrow(() =>
    validateReleasePreflight({ repoRoot, requirePrerelease: true, tag: 'v0.0.1-rc.1' })
  );
});

test('release preflight CLI defaults to prerelease-only and digest-pinned release inputs', () => {
  const repoRoot = makeReleaseFixture({ resetAssessment: true });
  const prerelease = runPreflightCli(repoRoot, 'v0.0.1-rc.1');
  const stable = runPreflightCli(repoRoot, 'v0.0.1');
  const unpinned = runPreflightCli(
    makeReleaseFixture({ workerBaseImage: 'node:24-bookworm-slim', resetAssessment: true }),
    'v0.0.1-rc.1'
  );

  assert.equal(prerelease.status, 0, prerelease.stderr);
  assert.notEqual(stable.status, 0);
  assert.match(stable.stderr, /must identify a prerelease/);
  assert.notEqual(unpinned.status, 0);
  assert.match(unpinned.stderr, /must use a digest-pinned baseImage/);
});

test('release preflight rejects an unpinned release worker image', () => {
  const repoRoot = makeReleaseFixture({ workerBaseImage: 'node:24-bookworm-slim' });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /Release image worker-runtimes must use a digest-pinned baseImage/
  );
});

test('release preflight rejects an unpinned app base image', () => {
  const repoRoot = makeReleaseFixture({ appBaseImage: 'node:24-bookworm-slim' });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /Release image app must use a digest-pinned baseImage/
  );
});

test('release preflight rejects a missing administrator executable', () => {
  const repoRoot = makeReleaseFixture({ omitCli: true });
  assert.throws(
    () => validateReleasePreflight({ repoRoot, tag: 'v0.0.1' }),
    /Portable release input does not exist: skills\/openkit-ops\/scripts\/openkit/
  );
});

test('release preflight rejects a non-executable administrator CLI', () => {
  const repoRoot = makeReleaseFixture();
  chmodSync(join(repoRoot, 'skills', 'openkit-ops', 'scripts', 'openkit'), 0o644);
  assert.throws(() => validateReleasePreflight({ repoRoot, tag: 'v0.0.1' }), /must be executable/);
});

test('release preflight rejects a missing operations Skill input', () => {
  const repoRoot = makeReleaseFixture({ omitOpsSkillManifest: true });

  assert.throws(
    () => validateReleasePreflight({ repoRoot, tag: 'v0.0.1' }),
    /Portable release input does not exist: skills\/openkit-ops\/SKILL\.md/
  );
});

test('release preflight rejects a missing NanoHost distribution input', () => {
  const repoRoot = makeReleaseFixture({ omitNanoHostInstaller: true });

  assert.throws(
    () => validateReleasePreflight({ repoRoot, tag: 'v0.0.1-rc.1' }),
    /NanoHost release input does not exist: apps\/nanohost\/deploy\/install\.sh/
  );
});

test('release preflight rejects an incomplete or target-inconsistent OpenShell release', () => {
  const incompleteRoot = makeReleaseFixture({ omitNanoHostSupervisorArm64: true });
  const wrongTargetRoot = makeReleaseFixture({ nanoHostGatewayTarget: 'linux/amd64' });

  assert.throws(
    () => validateReleasePreflight({ repoRoot: incompleteRoot, tag: 'v0.0.1-rc.1' }),
    /linux\/arm64|supervisor|OpenShell release/i
  );
  assert.throws(
    () => validateReleasePreflight({ repoRoot: wrongTargetRoot, tag: 'v0.0.1-rc.1' }),
    /linux\/arm64|OpenShell release/i
  );
});

test('release preflight accepts a coherent OpenShell release update without a hard-coded version', () => {
  const commit = '1'.repeat(40);
  const repoRoot = makeReleaseFixture({
    nanoHostOpenShellVersion: '0.0.100',
    nanoHostSourceCommit: commit,
    nanoHostCargoRev: commit,
    nanoHostLockRev: commit,
  });

  assert.doesNotThrow(() => validateReleasePreflight({ repoRoot, tag: 'v0.1.0-rc.1' }));
});

test('release preflight rejects OpenShell release drift from Cargo and its lockfile', () => {
  for (const [label, options] of [
    ['Cargo source revision', { nanoHostCargoRev: '1'.repeat(40) }],
    ['Cargo lock revision', { nanoHostLockRev: '1'.repeat(40) }],
    ['Gateway archive', { nanoHostGatewayArchiveName: 'openshell-gateway-other.tar.gz' }],
  ]) {
    const repoRoot = makeReleaseFixture(options);
    assert.throws(
      () => validateReleasePreflight({ repoRoot, tag: 'v0.1.0-rc.1' }),
      /Cargo|revision|openshell-gateway-aarch64-unknown-linux-gnu|OpenShell release/i,
      `preflight accepted substituted ${label}`
    );
  }
});

for (const [field, mutate] of [
  [
    'archive name',
    (release) => {
      release.gateway.targets['linux/arm64'].archive.name = 'other-gateway.tar.gz';
      release.gateway.targets['linux/arm64'].executable.derivedFrom =
        release.gateway.targets['linux/arm64'].archive.name;
    },
  ],
  [
    'executable name',
    (release) => {
      release.gateway.targets['linux/arm64'].executable.name = 'other-gateway';
    },
  ],
  [
    'archive derivation',
    (release) => {
      release.gateway.targets['linux/arm64'].executable.derivedFrom = 'other-gateway.tar.gz';
    },
  ],
  [
    'license source',
    (release) => {
      release.redistribution.license.sourcePath = 'OTHER-LICENSE';
    },
  ],
  [
    'notices source',
    (release) => {
      release.redistribution.notices.sourcePath = 'OTHER-NOTICES';
    },
  ],
]) {
  test(`OpenShell release parser rejects substituted ${field}`, () => {
    const release = makeOpenShellRelease();
    assert.deepEqual(parseOpenShellRelease(JSON.stringify(release)), release);
    mutate(release);

    assert.throws(() => parseOpenShellRelease(JSON.stringify(release)), {
      name: 'Error',
      message: 'OpenShell release metadata is invalid.',
    });
  });
}

test('release preflight requires one coherent capability host profile', () => {
  const missing = makeReleaseFixture({ omitHostManifest: true });
  const wrongDockerPath = makeReleaseFixture({ hostDockerPath: '/usr/local/bin/docker' });

  assert.throws(
    () => validateReleasePreflight({ repoRoot: missing, tag: 'v0.1.0-rc.1' }),
    /apps\/nanohost\/deploy\/host-manifest\.json/
  );
  assert.throws(
    () => validateReleasePreflight({ repoRoot: wrongDockerPath, tag: 'v0.1.0-rc.1' }),
    /host profile|\/usr\/bin\/docker/i
  );
});

test('release preflight rejects deployment workers without runtimes', () => {
  const repoRoot = makeReleaseFixture({ omitWorkerRuntimes: true });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /Worker image worker-runtimes is missing runtimes/
  );
});

test('release preflight rejects deployment workers without a workerContract', () => {
  const repoRoot = makeReleaseFixture({ omitWorkerContract: true });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /Worker image worker-runtimes is missing workerContract/
  );
});

test('release preflight rejects malformed worker runtime sets', () => {
  const repoRoot = makeReleaseFixture({ workerRuntimes: [] });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /runtimes must be a non-empty array/
  );
});

test('release preflight rejects non-string worker contract metadata', () => {
  const repoRoot = makeReleaseFixture({ workerContract: [] });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /workerContract must be a non-empty string/
  );
});

test('release preflight rejects worker images without an explicit build target', () => {
  const repoRoot = makeReleaseFixture({ omitWorkerTarget: true });

  assert.throws(
    () =>
      validateReleasePreflight({
        repoRoot,
        requireReleaseImageDigests: true,
        tag: 'v0.0.1',
      }),
    /Worker image worker-runtimes is missing target/
  );
});

test('release preflight requires descent from the previous stable release tag', (t) => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'openkit-release-lineage-'));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
  const commit = (message) => {
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-qm',
      message
    );
  };
  const validate = (sha) =>
    validateReleasePreflight({
      repoRoot,
      tag: 'v0.2.0',
      sha,
      requireMain: true,
      mainRef: 'main',
      directStable: 'publish',
      repository: 'lingkaix/openkit',
      authorization: `v0.2.0@${sha}:7:1`,
      tagIdentityOnly: true,
    });

  git('init', '-q', '-b', 'main');
  writeFileSync(join(repoRoot, 'base.txt'), 'base\n');
  commit('base');
  const firstReleaseSha = git('rev-parse', 'HEAD').toString().trim();
  assert.doesNotThrow(() => validate(firstReleaseSha));

  git('checkout', '-q', '-b', 'side');
  writeFileSync(join(repoRoot, 'side.txt'), 'side\n');
  commit('side-line release candidate');
  const sideSha = git('rev-parse', 'HEAD').toString().trim();
  git('checkout', '-q', 'main');
  writeFileSync(join(repoRoot, 'previous-release.txt'), 'previous\n');
  commit('previous release');
  git('tag', 'v0.1.1');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'merge',
    '-q',
    '--no-ff',
    '-m',
    'merge side line',
    'side'
  );
  writeFileSync(join(repoRoot, 'mainline.txt'), 'mainline\n');
  commit('mainline release candidate');
  const mainlineSha = git('rev-parse', 'HEAD').toString().trim();

  assert.throws(
    () => validate(sideSha),
    /release_not_descendant_of_previous_tag: release commit .* for v0\.2\.0 does not descend from previous release tag v0\.1\.1/
  );
  assert.doesNotThrow(() => validate(mainlineSha));
});

test('forward-migration preflight checks the declared ledger against the published predecessor', async (t) => {
  const repoRoot = makeReleaseFixture();
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
  const commit = (message) => {
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-qm',
      message
    );
  };
  git('init', '-q');
  const olderTag = 'v0.0.1-rc.0';
  const previousTag = 'v0.0.1-rc.1';
  const tag = 'v0.0.1-rc.2';
  const repository = 'lingkaix/openkit';
  const drizzle = join(repoRoot, 'apps/nanocore/drizzle');
  const previousEntry = { idx: 0, when: 1000, tag: '0000_setup' };
  const nextEntry = { idx: 1, when: 2000, tag: '0001_add' };
  const writeJournal = (scope, entries) =>
    writeJson(join(drizzle, scope, 'meta/_journal.json'), { dialect: 'sqlite', entries });
  for (const scope of ['app', 'core', 'user', 'workspace']) {
    mkdirSync(join(drizzle, scope, 'meta'), { recursive: true });
    writeJournal(scope, [previousEntry]);
    writeFileSync(join(drizzle, scope, '0000_setup.sql'), 'SELECT 1;');
  }
  commit('older release with the same journals');
  git('tag', olderTag);
  writeFileSync(join(repoRoot, 'release-note.txt'), 'Previous release has the same journals.');
  commit('previous release');
  git('tag', previousTag);
  const sourceCommit = git('rev-parse', 'HEAD').toString().trim();
  const appImageId = `sha256:${'a'.repeat(64)}`;
  const digest = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const appPlatform = JSON.stringify({ config: { digest: appImageId } });
  const platformDigest = digest(appPlatform);
  const manifest = JSON.stringify({
    schemaVersion: 1,
    repository,
    tag: previousTag,
    sourceCommit,
    assertions: {
      migrationFree: true,
      configurationCompatible: true,
      retainedDataCompatible: true,
      recovery: 'previous-image-compatible',
    },
    images: [
      {
        id: 'app',
        image: 'ghcr.io/lingkaix/openkit-app',
        platforms: [{ platform: 'linux/amd64', digest: platformDigest }],
      },
    ],
  });
  const released = [
    { tag_name: olderTag, published_at: '2026-01-01T00:00:00Z', draft: false },
    {
      tag_name: previousTag,
      published_at: '2026-01-02T00:00:00Z',
      draft: false,
      assets: [{ id: 42, name: `openkit-release-${previousTag}.json`, digest: digest(manifest) }],
    },
    { tag_name: tag, published_at: '2026-01-03T00:00:00Z', draft: false },
    { tag_name: 'v0.0.2', published_at: '2026-01-04T00:00:00Z', draft: false },
  ];
  const api = `https://api.github.com/repos/${repository}`;
  const fetchRelease = (releases) => async (url) => {
    const responses = {
      [`${api}/releases?per_page=100&page=1`]: JSON.stringify(releases),
      [`${api}/releases/assets/42`]: manifest,
      [`${api}/git/ref/tags/${previousTag}`]: JSON.stringify({
        object: { type: 'commit', sha: sourceCommit },
      }),
      'https://ghcr.io/token?service=ghcr.io&scope=repository%3Alingkaix%2Fopenkit-app%3Apull':
        JSON.stringify({ token: 'synthetic-registry-read-token' }),
      [`https://ghcr.io/v2/lingkaix/openkit-app/manifests/${platformDigest}`]: appPlatform,
    };
    assert.ok(Object.hasOwn(responses, url), 'unexpected release evidence request');
    return new Response(responses[url]);
  };
  const beforePublication = await observePublishedPredecessor(
    repository,
    tag,
    fetchRelease(released.slice(0, 2))
  );
  const afterPublication = await observePublishedPredecessor(
    repository,
    tag,
    fetchRelease(released)
  );
  assert.deepEqual(beforePublication, { tag: previousTag, sourceCommit, appImageId });
  assert.deepEqual(afterPublication, beforePublication);
  const deps = {
    predecessor: (observedRepo, observedTag) => {
      assert.equal(observedRepo, repository);
      assert.equal(observedTag, tag);
      return beforePublication;
    },
  };

  const options = { repoRoot, tag, repository, requireReleaseManifestAssessment: true };
  const notes = readFileSync(join(process.cwd(), 'release-notes/v0.1.0-rc.11.md'));
  writeFileSync(join(repoRoot, 'release-notes', `${tag}.md`), notes);
  const file = join(repoRoot, 'release-notes', `${tag}.manifest.json`);
  const facts = {
    ...JSON.parse(
      readFileSync(join(repoRoot, 'release-notes', `${previousTag}.manifest.json`), 'utf8')
    ),
    migrationFree: false,
    recovery: 'restore-pre-update-backup',
    forwardMigration: {
      previousTag,
      ledgers: [{ ledger: 'drizzle.workspace', from: 1, to: 2 }],
      preUpdateBackupRequired: true,
      recoveryLimits: {
        workspaceOperationalBackup: 'creating-build-only',
        coldDataRootBackup: 'cross-release-forward-migration',
        rollback: 'restore-pre-update-backup-on-previous-build',
      },
    },
  };
  writeJournal('workspace', [previousEntry, nextEntry]);
  writeFileSync(join(drizzle, 'workspace', '0001_add.sql'), 'SELECT 2;');
  writeJson(file, facts);
  commit('candidate with appended Workspace migration');
  const sha = git('rev-parse', 'HEAD').toString().trim();
  assert.equal(validateReleasePreflight({ ...options, sha }, deps).version, '0.0.1-rc.2');
  assert.equal(
    validateReleasePreflight(
      {
        ...options,
        tag: 'v0.0.1',
        sha,
        promotionSourceTag: tag,
        authorization: `v0.0.1@${sha}`,
      },
      deps
    ).promotionSourceTag,
    tag
  );

  const older = structuredClone(facts);
  older.forwardMigration.previousTag = olderTag;
  writeJson(file, older);
  assert.throws(
    () => validateReleasePreflight(options, deps),
    /differs from the published predecessor/
  );
  writeJson(file, { ...facts, previousAppImageId: `sha256:${'b'.repeat(64)}` });
  assert.throws(
    () => validateReleasePreflight(options, deps),
    /differs from the published predecessor/
  );

  const { forwardMigration: _migration, ...other } = facts;
  writeJson(file, { ...other, migrationFree: true, recovery: 'previous-image-compatible' });
  assert.throws(
    () => validateReleasePreflight(options, deps),
    /migration-free assessment has a nonempty migration diff/
  );

  const wrongLedger = structuredClone(facts);
  wrongLedger.forwardMigration.ledgers[0].to = 3;
  writeJson(file, wrongLedger);
  assert.throws(() => validateReleasePreflight(options, deps), /declared from\/to counts differ/);

  writeJson(file, facts);
  writeJournal('core', [previousEntry, nextEntry]);
  writeFileSync(join(drizzle, 'core', '0001_add.sql'), 'SELECT 2;');
  commit('candidate with an undeclared Core migration');
  assert.throws(() => validateReleasePreflight(options, deps), /declared from\/to counts differ/);

  writeJournal('workspace', [previousEntry, { idx: 1, when: 500, tag: '0001_add' }]);
  commit('candidate with an out-of-order Workspace journal');
  assert.throws(() => validateReleasePreflight(options, deps), /must strictly increase/u);
  writeJournal('workspace', [previousEntry, nextEntry]);

  rmSync(join(drizzle, 'core', 'meta', '_journal.json'));
  commit('candidate that deletes only the Core journal and keeps its SQL');
  assert.throws(
    () => validateReleasePreflight(options, deps),
    /journal folder in only one of the two tags: .*drizzle\/core/u
  );
  writeJournal('core', [previousEntry, nextEntry]);

  writeJournal('core', [previousEntry]);
  rmSync(join(drizzle, 'core', '0001_add.sql'));
  rmSync(join(drizzle, 'workspace', '0001_add.sql'));
  commit('candidate missing the declared SQL');
  assert.throws(() => validateReleasePreflight(options, deps), /SQL changes differ/);
});

test('the predecessor reader shares the closed manifest transition and attachment rules', async () => {
  const repository = 'lingkaix/openkit';
  const sourceCommit = 'd'.repeat(40);
  const appImageId = `sha256:${'a'.repeat(64)}`;
  const digest = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const appPlatform = JSON.stringify({ config: { digest: appImageId } });
  const platformDigest = digest(appPlatform);
  const compatible = {
    migrationFree: true,
    configurationCompatible: true,
    retainedDataCompatible: true,
    recovery: 'previous-image-compatible',
  };
  const freshRoot = {
    migrationFree: false,
    configurationCompatible: false,
    retainedDataCompatible: false,
  };
  const observe = (tag, assertions, attachedTag = tag) => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      repository,
      tag: attachedTag,
      sourceCommit,
      assertions,
      images: [
        {
          id: 'app',
          image: 'ghcr.io/lingkaix/openkit-app',
          platforms: [{ platform: 'linux/amd64', digest: platformDigest }],
        },
      ],
    });
    const api = `https://api.github.com/repos/${repository}`;
    const responses = new Map([
      [
        `${api}/releases?per_page=100&page=1`,
        JSON.stringify([
          {
            tag_name: tag,
            published_at: '2026-11-20T12:00:00Z',
            draft: false,
            assets: [
              { id: 42, name: `openkit-release-${attachedTag}.json`, digest: digest(manifest) },
            ],
          },
        ]),
      ],
      [`${api}/releases/assets/42`, manifest],
      [
        `${api}/git/ref/tags/${tag}`,
        JSON.stringify({ object: { type: 'commit', sha: sourceCommit } }),
      ],
      [
        'https://ghcr.io/token?service=ghcr.io&scope=repository%3Alingkaix%2Fopenkit-app%3Apull',
        JSON.stringify({ token: 'synthetic-read-token' }),
      ],
      [`https://ghcr.io/v2/lingkaix/openkit-app/manifests/${platformDigest}`, appPlatform],
    ]);
    return observePublishedPredecessor(repository, 'v0.2.2', async (url) => {
      assert.ok(responses.has(url), 'unexpected predecessor request');
      return new Response(responses.get(url));
    });
  };

  for (const [tag, assertions, attachedTag] of [
    ['v0.2.0', freshRoot],
    ['v0.2.1', compatible],
    ['v0.1.1', compatible, 'v0.1.1-rc.1'],
  ])
    assert.deepEqual(await observe(tag, assertions, attachedTag), {
      tag,
      sourceCommit,
      appImageId,
    });
  for (const [tag, assertions] of [
    ['v0.2.1', freshRoot],
    ['v0.2.0', compatible],
    ['v0.2.0', { ...freshRoot, recovery: 'fresh-root-paired-restore' }],
    ['v0.2.0', { ...freshRoot, previousAppImageId: `sha256:${'b'.repeat(64)}` }],
    ['v0.2.1', { ...compatible, recovery: 'unknown' }],
  ])
    await assert.rejects(observe(tag, assertions), /predecessor recovery transition refused/u);
  await assert.rejects(
    observe('v0.2.1', compatible, 'v0.2.1-rc.1'),
    /predecessor manifest attachment required/u
  );
});

/**
 * Creates a small release-shaped repository fixture.
 *
 * @param {object} [options] Fixture options.
 * @param {boolean} [options.baseHasWorkerContract] Whether the structural empty-declared-set base also declares workerContract.
 * @param {unknown} [options.baseAnonymousPull] Anonymous-pull fixture value for the structural base.
 * @param {boolean} [options.includeReleaseWorkerBase] Whether to add one structural worker base with an empty declared runtime set.
 * @param {boolean} [options.includeSecondReleaseWorkerBase] Whether to add a second structural empty-declared-set worker base.
 * @param {boolean} [options.leafAnonymousPull] Whether the deployment leaf incorrectly declares anonymous pull.
 * @param {string} [options.appBaseImage] App base image manifest value.
 * @param {string} [options.packageVersion] Version written into the workspace package.
 * @param {boolean} [options.omitSkillManifest] Whether to omit the public Skill manifest.
 * @param {boolean} [options.omitOpsSkillManifest] Whether to omit the operations Skill manifest.
 * @param {boolean} [options.omitWorkerContract] Whether to omit the deployment workerContract.
 * @param {boolean} [options.omitWorkerRuntimes] Whether to omit the deployment worker runtime.
 * @param {boolean} [options.omitWorkerTarget] Whether to omit the worker Docker target.
 * @param {boolean} [options.omitNanoHostInstaller] Whether to omit the NanoHost installer.
 * @param {string} [options.nanoHostSourceCommit] OpenShell source commit.
 * @param {string} [options.nanoHostOpenShellVersion] OpenShell release version.
 * @param {string} [options.nanoHostGatewayTarget] Gateway release target.
 * @param {string} [options.nanoHostCargoRev] Cargo dependency revision.
 * @param {string} [options.nanoHostLockRev] Cargo lockfile revision.
 * @param {boolean} [options.omitNanoHostSupervisorArm64] Whether to omit the arm64 Supervisor digest.
 * @param {string} [options.nanoHostGatewayArchiveName] Gateway release archive name.
 * @param {boolean} [options.omitHostManifest] Whether to omit the promoted execution-host manifest.
 * @param {string} [options.hostDockerPath] Docker path projected by the promoted manifest.
 * @param {string} [options.workerBaseImage] Worker base image manifest value.
 * @param {unknown} [options.workerContract] Worker contract fixture value.
 * @param {unknown} [options.workerRuntimes] Worker runtime fixture value.
 * @returns {string} Temporary repository root.
 */
function makeReleaseFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-release-preflight-'));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'release-notes'));
  writeJson(join(root, 'release-notes', 'v0.0.1-rc.1.manifest.json'), {
    previousAppImageId: `sha256:${'a'.repeat(64)}`,
    migrationFree: true,
    configurationCompatible: true,
    retainedDataCompatible: true,
    recovery: 'previous-image-compatible',
    provenance: 'synthetic-reviewed-assessment',
    ...(options.resetAssessment && {
      migrationFree: false,
      configurationCompatible: false,
      retainedDataCompatible: false,
      recovery: 'pre-stable-reset',
    }),
  });
  const version = '0.0.1';
  const packageVersion = options.packageVersion ?? version;
  const digest = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const appBaseImage = options.appBaseImage ?? `node:24-bookworm-slim@sha256:${digest}`;
  const workerBaseImage = options.workerBaseImage ?? `node:24-bookworm-slim@sha256:${digest}`;
  const includeReleaseWorkerBase = options.includeReleaseWorkerBase !== false;
  const includeSecondReleaseWorkerBase = options.includeSecondReleaseWorkerBase === true;

  writeJson(join(root, 'package.json'), {
    name: 'fixture-root',
    private: true,
    version,
  });
  writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - 'packages/*'\n");
  writeFileSync(join(root, 'LICENSE'), 'fixture license\n');
  mkdirSync(join(root, 'skills', 'openkit-ops', 'scripts'), { recursive: true });
  if (!options.omitOpsSkillManifest) {
    writeFileSync(join(root, 'skills', 'openkit-ops', 'SKILL.md'), '# Fixture operations Skill\n');
  }
  if (!options.omitCli) {
    const cliPath = join(root, 'skills', 'openkit-ops', 'scripts', 'openkit');
    writeFileSync(cliPath, '#!/usr/bin/env node\n');
    chmodSync(cliPath, 0o755);
  }

  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'workflows', 'fixture.yml'),
    "name: Fixture\non: push\npermissions: {}\njobs:\n  check:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: 'true'\n"
  );
  mkdirSync(join(root, 'apps', 'nanohost', 'deploy'), { recursive: true });
  mkdirSync(join(root, 'apps', 'nanohost', 'openshell'), { recursive: true });
  writeFileSync(
    join(root, 'apps', 'nanohost', 'deploy', 'openkit-nanohost.service'),
    '[Service]\nExecStart=/usr/lib/openkit/nanohost\n'
  );
  if (!options.omitNanoHostInstaller) {
    const installer = join(root, 'apps', 'nanohost', 'deploy', 'install.sh');
    writeFileSync(installer, '#!/bin/sh\nexit 0\n');
    chmodSync(installer, 0o755);
  }
  if (!options.omitHostManifest) {
    const profile = JSON.parse(
      readFileSync(join(process.cwd(), 'apps/nanohost/deploy/host-manifest.json'), 'utf8')
    );
    if (options.hostDockerPath)
      profile.requirements.find((entry) => entry.id === 'docker-version').predicate.path =
        options.hostDockerPath;
    writeJson(join(root, 'apps/nanohost/deploy/host-manifest.json'), profile);
  }
  const release = makeOpenShellRelease(options);
  writeJson(join(root, 'apps', 'nanohost', 'openshell', 'release.json'), release);
  const cargoRev = options.nanoHostCargoRev ?? release.source.commit;
  const lockRev = options.nanoHostLockRev ?? cargoRev;
  writeFileSync(
    join(root, 'apps', 'nanohost', 'Cargo.toml'),
    `[dependencies]\nopenshell-sdk = { git = "https://github.com/ai-openshell/openshell.git", rev = "${cargoRev}" }\n`
  );
  writeFileSync(
    join(root, 'apps', 'nanohost', 'Cargo.lock'),
    `[[package]]\nname = "openshell-sdk"\nversion = "0.0.0"\nsource = "git+https://github.com/ai-openshell/openshell.git?rev=${lockRev}#${lockRev}"\n`
  );

  mkdirSync(join(root, 'apps', 'web'), { recursive: true });
  writeJson(join(root, 'apps', 'web', 'package.json'), {
    name: '@openkit/web',
    version: packageVersion,
  });
  mkdirSync(join(root, 'packages', 'protocol'), { recursive: true });
  writeJson(join(root, 'packages', 'protocol', 'package.json'), {
    name: '@openkit/protocol',
    version,
  });

  for (const image of ['app', 'worker-runtimes']) {
    mkdirSync(join(root, 'containers', image), { recursive: true });
    writeFileSync(join(root, 'containers', image, 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(root, 'containers', image, 'smoke.sh'), '#!/usr/bin/env bash\n');
  }
  if (includeReleaseWorkerBase || includeSecondReleaseWorkerBase) {
    mkdirSync(join(root, 'containers', 'workers'), { recursive: true });
    writeFileSync(join(root, 'containers', 'workers', 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(
      join(root, 'containers', 'workers', 'openkit-worker-common-base-smoke.sh'),
      '#!/usr/bin/env bash\n'
    );
  }

  writeJson(join(root, 'containers', 'images.json'), {
    schemaVersion: 1,
    registry: 'ghcr.io',
    images: [
      {
        id: 'app',
        repository: 'openkit-app',
        dockerfile: 'containers/app/Dockerfile',
        context: '.',
        kind: 'app',
        release: true,
        baseImage: appBaseImage,
        platforms: ['linux/amd64'],
        smoke: 'containers/app/smoke.sh',
        smokeCommand: 'openkit-app-smoke',
        localTag: 'openkit/app:dev',
      },
      ...(includeReleaseWorkerBase
        ? [
            makeReleaseWorkerBaseEntry({
              anonymousPull: options.baseAnonymousPull ?? true,
              hasWorkerContract: options.baseHasWorkerContract === true,
              id: 'worker-base',
              repository: 'openkit-worker-base',
              target: 'worker-base',
            }),
          ]
        : []),
      ...(includeSecondReleaseWorkerBase
        ? [
            makeReleaseWorkerBaseEntry({
              anonymousPull: true,
              id: 'worker-extension-base',
              repository: 'openkit-worker-extension-base',
              target: 'worker-extension-base',
            }),
          ]
        : []),
      {
        id: 'worker-runtimes',
        repository: 'openkit-worker-runtimes',
        dockerfile: 'containers/worker-runtimes/Dockerfile',
        context: '.',
        kind: 'worker',
        ...(options.omitWorkerRuntimes
          ? {}
          : { runtimes: options.workerRuntimes ?? ['codex', 'pi', 'opencode', 'deepseek'] }),
        release: true,
        ...(options.leafAnonymousPull ? { anonymousPull: true } : {}),
        ...(options.omitWorkerContract
          ? {}
          : { workerContract: options.workerContract ?? 'openkit-worker-v2' }),
        baseImage: workerBaseImage,
        ...(options.omitWorkerTarget ? {} : { target: 'worker-runtimes' }),
        platforms: ['linux/amd64'],
        smoke: 'containers/worker-runtimes/smoke.sh',
        smokeCommand: 'openkit-worker-runtimes-smoke',
        localTag: 'openkit/worker-runtimes:dev',
      },
    ],
  });

  return root;
}

function makeOpenShellRelease(options = {}) {
  const checksum = '0'.repeat(64);
  const commit = options.nanoHostSourceCommit ?? '8c7dd148a9e6360c9d5b2830e339a0dc4b3f3032';
  const version = options.nanoHostOpenShellVersion ?? '0.0.99';
  return {
    schemaVersion: 2,
    version,
    source: { commit },
    gateway: {
      targets: Object.fromEntries(
        ['amd64', 'arm64'].map((architecture) => {
          const target = `linux/${architecture}`;
          const name = `openshell-gateway-${architecture === 'amd64' ? 'x86_64' : 'aarch64'}-unknown-linux-gnu.tar.gz`;
          return [
            target,
            {
              archive: {
                name:
                  architecture === 'arm64' ? (options.nanoHostGatewayArchiveName ?? name) : name,
                target:
                  architecture === 'arm64' ? (options.nanoHostGatewayTarget ?? target) : target,
                sha256: checksum,
              },
              executable: { name: 'openshell-gateway', derivedFrom: name, sha256: checksum },
            },
          ];
        })
      ),
    },
    supervisor: {
      repository: 'quay.io/ai-openshell/supervisor',
      platformDigests: {
        'linux/amd64': `sha256:${'1'.repeat(64)}`,
        ...(options.omitNanoHostSupervisorArm64
          ? {}
          : { 'linux/arm64': `sha256:${'2'.repeat(64)}` }),
      },
    },
    sandboxRuntime: {
      repository: 'quay.io/ai-openshell/sandbox',
      platformDigests: {
        'linux/amd64': `sha256:${'3'.repeat(64)}`,
        'linux/arm64': `sha256:${'4'.repeat(64)}`,
      },
    },
    redistribution: {
      license: {
        sourcePath: 'LICENSE',
        bundlePath: 'licenses/openshell-LICENSE',
        sha256: checksum,
      },
      notices: {
        sourcePath: 'THIRD-PARTY-NOTICES',
        bundlePath: 'licenses/openshell-THIRD-PARTY-NOTICES',
        sha256: checksum,
      },
    },
  };
}

/**
 * Builds one structural empty-declared-set release worker catalog entry that is not identified by a reserved id.
 *
 * @param {object} options Entry fields.
 * @param {boolean} options.anonymousPull Whether the base must be anonymously pullable.
 * @param {boolean} [options.hasWorkerContract] Whether to declare workerContract on the base.
 * @param {string} options.id Catalog id.
 * @param {string} options.repository Image repository.
 * @param {string} options.target Docker target.
 * @returns {object} Catalog image entry.
 */
function makeReleaseWorkerBaseEntry(options) {
  return {
    id: options.id,
    repository: options.repository,
    dockerfile: 'containers/workers/Dockerfile',
    target: options.target,
    context: '.',
    kind: 'worker',
    release: true,
    anonymousPull: options.anonymousPull,
    ...(options.hasWorkerContract ? { workerContract: 'openkit-worker-v2' } : {}),
    baseImage:
      'node:24-bookworm-slim@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    platforms: ['linux/amd64'],
    smoke: 'containers/workers/openkit-worker-common-base-smoke.sh',
    smokeCommand: 'openkit-worker-common-base-smoke',
    localTag: `openkit/${options.id}:dev`,
  };
}

/**
 * Writes JSON with stable formatting.
 *
 * @param {string} path Target path.
 * @param {unknown} value JSON value.
 */
function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Runs the real release-preflight CLI against one isolated fixture. */
function runPreflightCli(repoRoot, tag) {
  return spawnSync(process.execPath, [preflightScript, '--repo-root', repoRoot, '--tag', tag], {
    encoding: 'utf8',
  });
}

test('release preflight rejects empty, scalar, blank and duplicate declared runtime sets', () => {
  for (const runtimes of [[], 'codex', [''], ['codex', 'codex'], ['codex', 7]]) {
    const repoRoot = makeReleaseFixture({ workerRuntimes: runtimes });
    assert.throws(
      () => validateReleasePreflight({ repoRoot, tag: 'v0.0.1' }),
      /runtimes must be a non-empty array/
    );
  }
});

test('release preflight rejects retired leaf ids and singular runtime metadata', () => {
  for (const removed of ['worker-codex', 'worker-opencode', 'worker-pi', 'runtime']) {
    const repoRoot = makeReleaseFixture();
    const path = join(repoRoot, 'containers', 'images.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    const deployment = manifest.images.find((image) => image.id === 'worker-runtimes');
    if (removed === 'runtime') deployment.runtime = 'codex';
    else {
      deployment.id = removed;
      deployment.target = removed;
    }
    writeJson(path, manifest);
    assert.throws(() => validateReleasePreflight({ repoRoot, tag: 'v0.0.1' }), /retired/);
  }
});

for (const target of ['linux/amd64', 'linux/arm64']) {
  test(`release preflight requires exact Gateway identities for ${target}`, () => {
    const repoRoot = makeReleaseFixture();
    assert.doesNotThrow(() => validateReleasePreflight({ repoRoot, tag: 'v0.1.0-rc.1' }));
    const path = join(repoRoot, 'apps/nanohost/openshell/release.json');
    const release = JSON.parse(readFileSync(path, 'utf8'));
    for (const mutate of [
      (pin) => {
        delete pin.gateway.targets[target];
      },
      (pin) => {
        pin.gateway.targets[target].archive.sha256 = 'COORDINATOR-PROBE-NEEDED';
      },
      (pin) => {
        pin.gateway.targets[target].executable.sha256 = 'COORDINATOR-PROBE-NEEDED';
      },
      (pin) => {
        pin.gateway.targets[target].archive.target = 'linux/other';
      },
    ]) {
      const invalid = structuredClone(release);
      mutate(invalid);
      writeJson(path, invalid);
      assert.throws(
        () => validateReleasePreflight({ repoRoot, tag: 'v0.1.0-rc.1' }),
        /OpenShell release/
      );
    }
  });
}

const FORWARD_MIGRATION_RECOVERY_LIMITS = {
  workspaceOperationalBackup: 'creating-build-only',
  coldDataRootBackup: 'cross-release-forward-migration',
  rollback: 'restore-pre-update-backup-on-previous-build',
};

/** Builds a valid forward-migration assessment object for contract tests. */
function makeForwardMigrationAssessment({
  previousAppImageId = `sha256:${'a'.repeat(64)}`,
  previousTag = 'v0.0.1-rc.1',
  ledgers,
  provenance = 'synthetic-reviewed-assessment',
}) {
  return {
    previousAppImageId,
    migrationFree: false,
    configurationCompatible: true,
    retainedDataCompatible: true,
    recovery: 'restore-pre-update-backup',
    provenance,
    forwardMigration: {
      previousTag,
      ledgers,
      preUpdateBackupRequired: true,
      recoveryLimits: { ...FORWARD_MIGRATION_RECOVERY_LIMITS },
    },
  };
}

/** Creates an isolated tagged Git fixture repo seeded with the given Drizzle journal scopes. */
function makeTaggedDrizzleRepo(
  t,
  { scopes, previousTag = 'v0.0.1-rc.1', copyRealDrizzle = false }
) {
  const repoRoot = makeReleaseFixture();
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
  const commit = (message) => {
    git('add', '-A');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-qm',
      message
    );
    return git('rev-parse', 'HEAD').toString().trim();
  };
  git('init', '-q');
  const drizzle = join(repoRoot, DRIZZLE_ROOT);
  const entry0 = { idx: 0, when: 1000, tag: '0000_setup' };
  const writeJournal = (scope, entries) => {
    mkdirSync(join(drizzle, scope, 'meta'), { recursive: true });
    writeJson(join(drizzle, scope, 'meta/_journal.json'), { dialect: 'sqlite', entries });
  };
  const appendStep = (scope, suffix = 'add') => {
    const journalPath = join(drizzle, scope, 'meta/_journal.json');
    const parsed = JSON.parse(readFileSync(journalPath, 'utf8'));
    const nextIdx = parsed.entries.length;
    const lastWhen = parsed.entries.at(-1)?.when ?? 0;
    const tagName = `${String(nextIdx).padStart(4, '0')}_${suffix}`;
    parsed.entries.push({ idx: nextIdx, when: lastWhen + 1000, tag: tagName });
    writeJson(journalPath, parsed);
    writeFileSync(join(drizzle, scope, `${tagName}.sql`), `SELECT ${nextIdx + 1};\n`);
    return { from: nextIdx, to: nextIdx + 1, tagName };
  };

  if (copyRealDrizzle) {
    cpSync(join(process.cwd(), DRIZZLE_ROOT), drizzle, { recursive: true });
  } else {
    for (const scope of scopes) {
      writeJournal(scope, [entry0]);
      writeFileSync(join(drizzle, scope, '0000_setup.sql'), 'SELECT 1;\n');
    }
  }
  const previousCommit = commit('predecessor release');
  git('tag', previousTag);

  const appImageId = `sha256:${'a'.repeat(64)}`;
  const repository = 'lingkaix/openkit';
  const notesTemplate = readFileSync(join(process.cwd(), 'release-notes/v0.1.0-rc.11.md'));
  const resetToPredecessor = () => {
    git('reset', '--hard', previousTag);
    git('clean', '-fdx');
  };
  const stageCandidate = (tag, assessment) => {
    writeFileSync(join(repoRoot, 'release-notes', `${tag}.md`), notesTemplate);
    writeJson(join(repoRoot, 'release-notes', `${tag}.manifest.json`), assessment);
    return commit(`candidate ${tag}`);
  };
  const deps = {
    predecessor: (observedRepo, observedTag) => {
      assert.equal(observedRepo, repository);
      assert.ok(observedTag.length > 0);
      return { tag: previousTag, sourceCommit: previousCommit, appImageId };
    },
  };

  return {
    repoRoot,
    drizzle,
    repository,
    previousTag,
    previousCommit,
    appImageId,
    entry0,
    git,
    commit,
    writeJournal,
    appendStep,
    resetToPredecessor,
    stageCandidate,
    deps,
  };
}

test('forward-migration preflight admits nested, mixed, future and code-unit-ordered journal advances', (t) => {
  const scopes = [
    'app',
    'core',
    'user',
    'workspace',
    'extensions/nanohost',
    'services/server-knowledge',
    'services/billing',
    'services/a-b',
    'services/a_b',
  ];
  const fx = makeTaggedDrizzleRepo(t, { scopes });
  const tag = 'v0.0.1-rc.2';

  // 1. Nested extensions/nanohost advance alone + stable promotion admission.
  fx.appendStep('extensions/nanohost', 'nanohost_step');
  const nanohostSha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 }],
    })
  );
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha: nanohostSha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).version,
    '0.0.1-rc.2'
  );
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag: 'v0.0.1',
        sha: nanohostSha,
        repository: fx.repository,
        promotionSourceTag: tag,
        authorization: `v0.0.1@${nanohostSha}`,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).promotionSourceTag,
    tag
  );

  // 2. Nested services/server-knowledge advance alone.
  fx.resetToPredecessor();
  fx.appendStep('services/server-knowledge', 'knowledge_step');
  const knowledgeSha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.services/server-knowledge', from: 1, to: 2 }],
    })
  );
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha: knowledgeSha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).version,
    '0.0.1-rc.2'
  );

  // 3. Mixed nested + top-level advances declared out of sorted order.
  fx.resetToPredecessor();
  fx.appendStep('extensions/nanohost', 'mixed_host');
  fx.appendStep('services/server-knowledge', 'mixed_knowledge');
  fx.appendStep('workspace', 'mixed_workspace');
  const mixedSha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [
        { ledger: 'drizzle.workspace', from: 1, to: 2 },
        { ledger: 'drizzle.services/server-knowledge', from: 1, to: 2 },
        { ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 },
      ],
    })
  );
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha: mixedSha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).version,
    '0.0.1-rc.2'
  );

  // 4. Valid future folder present at both revisions.
  fx.resetToPredecessor();
  fx.appendStep('services/billing', 'billing_step');
  const futureSha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.services/billing', from: 1, to: 2 }],
    })
  );
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha: futureSha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).version,
    '0.0.1-rc.2'
  );

  // 5. Consistent code-unit ordering across hyphen and underscore scopes (where localeCompare differs).
  fx.resetToPredecessor();
  fx.appendStep('services/a-b', 'hyphen_step');
  fx.appendStep('services/a_b', 'underscore_step');
  const orderedSha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [
        { ledger: 'drizzle.services/a_b', from: 1, to: 2 },
        { ledger: 'drizzle.services/a-b', from: 1, to: 2 },
      ],
    })
  );
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha: orderedSha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).version,
    '0.0.1-rc.2'
  );

  // 6. Migration-free path stays valid on the multi-scope tree when no journal changes.
  fx.resetToPredecessor();
  const migrationFreeSha = fx.stageCandidate(tag, {
    previousAppImageId: fx.appImageId,
    migrationFree: true,
    configurationCompatible: true,
    retainedDataCompatible: true,
    recovery: 'previous-image-compatible',
    provenance: 'synthetic-reviewed-assessment',
  });
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha: migrationFreeSha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).version,
    '0.0.1-rc.2'
  );

  // 7. Fresh-install path stays valid for v0.2.0 candidates without predecessor binding.
  fx.resetToPredecessor();
  const freshTag = 'v0.2.0-rc.9';
  const freshSha = fx.stageCandidate(freshTag, {
    migrationFree: false,
    configurationCompatible: false,
    retainedDataCompatible: false,
    provenance: 'synthetic-reviewed-assessment',
  });
  assert.equal(
    validateReleasePreflight({
      repoRoot: fx.repoRoot,
      tag: freshTag,
      sha: freshSha,
      repository: fx.repository,
      requireReleaseManifestAssessment: true,
    }).version,
    '0.2.0-rc.9'
  );
});

test('forward-migration preflight admits real current-candidate six-journal advances in tagged fixtures', (t) => {
  const fx = makeTaggedDrizzleRepo(t, { previousTag: 'v0.2.1-rc.1', copyRealDrizzle: true });
  const discovered = journalScopesFromPaths(
    fx
      .git('ls-tree', '-r', '--name-only', fx.previousTag, '--', DRIZZLE_ROOT)
      .toString()
      .trim()
      .split('\n')
  );
  assert.deepEqual(discovered, [
    'app',
    'core',
    'extensions/nanohost',
    'services/server-knowledge',
    'user',
    'workspace',
  ]);

  const tag = 'v0.2.1-rc.2';
  const hostStep = fx.appendStep('extensions/nanohost', 'host_candidate_step');
  const knowledgeStep = fx.appendStep('services/server-knowledge', 'knowledge_candidate_step');
  const workspaceStep = fx.appendStep('workspace', 'workspace_candidate_step');
  const sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [
        { ledger: 'drizzle.workspace', from: workspaceStep.from, to: workspaceStep.to },
        {
          ledger: 'drizzle.services/server-knowledge',
          from: knowledgeStep.from,
          to: knowledgeStep.to,
        },
        { ledger: 'drizzle.extensions/nanohost', from: hostStep.from, to: hostStep.to },
      ],
    })
  );
  assert.equal(
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    ).version,
    '0.2.1-rc.2'
  );
});

test('forward-migration preflight refuses one-sided, unknown, malformed, unchanged, wrong-count, out-of-order and SQL-mismatched journals', (t) => {
  const scopes = [
    'app',
    'core',
    'user',
    'workspace',
    'extensions/nanohost',
    'services/server-knowledge',
  ];
  const fx = makeTaggedDrizzleRepo(t, { scopes });
  const tag = 'v0.0.1-rc.2';
  const run = (sha) =>
    validateReleasePreflight(
      {
        repoRoot: fx.repoRoot,
        tag,
        sha,
        repository: fx.repository,
        requireReleaseManifestAssessment: true,
      },
      fx.deps
    );

  // 1. One-sided addition (undeclared): refused with actual folder name.
  fx.writeJournal('extensions/candidate-only', [fx.entry0]);
  writeFileSync(join(fx.drizzle, 'extensions/candidate-only/0000_setup.sql'), 'SELECT 1;\n');
  let sha = fx.stageCandidate(tag, {
    previousAppImageId: fx.appImageId,
    migrationFree: true,
    configurationCompatible: true,
    retainedDataCompatible: true,
    recovery: 'previous-image-compatible',
    provenance: 'synthetic-reviewed-assessment',
  });
  assert.throws(
    () => run(sha),
    /journal folder in only one of the two tags: apps\/nanocore\/drizzle\/extensions\/candidate-only/u
  );

  // 2. Declared candidate-only scope (from: 1, to: 2): still refused with actual folder name.
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/candidate-only', from: 1, to: 2 }],
    })
  );
  assert.throws(
    () => run(sha),
    /journal folder in only one of the two tags: apps\/nanocore\/drizzle\/extensions\/candidate-only/u
  );

  // 3. Declared candidate-only scope with from: 0: refused without inferring from=0.
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/candidate-only', from: 0, to: 1 }],
    })
  );
  assert.throws(() => run(sha), /missing or unassessed/u);

  // 4. One-sided removal of nested scope: refused with actual folder name.
  fx.resetToPredecessor();
  rmSync(join(fx.drizzle, 'services/server-knowledge/meta/_journal.json'));
  sha = fx.stageCandidate(tag, {
    previousAppImageId: fx.appImageId,
    migrationFree: true,
    configurationCompatible: true,
    retainedDataCompatible: true,
    recovery: 'previous-image-compatible',
    provenance: 'synthetic-reviewed-assessment',
  });
  assert.throws(
    () => run(sha),
    /journal folder in only one of the two tags: apps\/nanocore\/drizzle\/services\/server-knowledge/u
  );

  // 5. Typo and unknown scope names refused at Git membership boundary.
  fx.resetToPredecessor();
  fx.appendStep('extensions/nanohost', 'real_step');
  for (const badLedger of ['drizzle.extensions/nanohos', 'drizzle.unknown']) {
    sha = fx.stageCandidate(
      tag,
      makeForwardMigrationAssessment({
        previousTag: fx.previousTag,
        ledgers: [{ ledger: badLedger, from: 1, to: 2 }],
      })
    );
    assert.throws(
      () => run(sha),
      new RegExp(
        `declared ledger ${badLedger.replaceAll('.', '\\.')} does not match a journal folder at both tags`
      )
    );
  }

  // 6. Duplicate, zero, non-increasing counts, missing backup, and altered recoveryLimits refused.
  for (const mutate of [
    (a) => {
      a.forwardMigration.ledgers = [
        { ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 },
        { ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 },
      ];
    },
    (a) => {
      a.forwardMigration.ledgers = [{ ledger: 'drizzle.extensions/nanohost', from: 0, to: 1 }];
    },
    (a) => {
      a.forwardMigration.ledgers = [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 1 }];
    },
    (a) => {
      a.forwardMigration.ledgers = [{ ledger: 'drizzle.extensions/nanohost', from: 2, to: 1 }];
    },
    (a) => {
      a.forwardMigration.preUpdateBackupRequired = false;
    },
    (a) => {
      a.forwardMigration.recoveryLimits.rollback = 'downgrade-in-place';
    },
  ]) {
    const assessment = makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 }],
    });
    mutate(assessment);
    sha = fx.stageCandidate(tag, assessment);
    assert.throws(() => run(sha), /missing or unassessed/u);
  }

  // 7. Unchanged extra ledger, missing advancing ledger, and wrong counts refused.
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [
        { ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 },
        { ledger: 'drizzle.services/server-knowledge', from: 1, to: 2 },
      ],
    })
  );
  assert.throws(() => run(sha), /declared from\/to counts differ/u);

  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 3 }],
    })
  );
  assert.throws(() => run(sha), /declared from\/to counts differ/u);

  fx.appendStep('services/server-knowledge', 'undeclared_step');
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 }],
    })
  );
  assert.throws(() => run(sha), /declared from\/to counts differ/u);

  // 8. Out-of-order nested journal in candidate refused.
  fx.resetToPredecessor();
  fx.writeJournal('services/server-knowledge', [
    fx.entry0,
    { idx: 1, when: 500, tag: '0001_bad_order' },
  ]);
  writeFileSync(join(fx.drizzle, 'services/server-knowledge/0001_bad_order.sql'), 'SELECT 2;\n');
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.services/server-knowledge', from: 1, to: 2 }],
    })
  );
  assert.throws(() => run(sha), /must strictly increase/u);

  // 9. Altered original prefix in nested journal refused.
  fx.resetToPredecessor();
  fx.writeJournal('extensions/nanohost', [
    { idx: 0, when: 1001, tag: '0000_setup' },
    { idx: 1, when: 2000, tag: '0001_add' },
  ]);
  writeFileSync(join(fx.drizzle, 'extensions/nanohost/0001_add.sql'), 'SELECT 2;\n');
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 }],
    })
  );
  assert.throws(() => run(sha), /does not preserve its existing prefix/u);

  // 10. Changed historic SQL in nested scope refused.
  fx.resetToPredecessor();
  fx.appendStep('extensions/nanohost', 'valid_step');
  writeFileSync(join(fx.drizzle, 'extensions/nanohost/0000_setup.sql'), 'SELECT 999;\n');
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 }],
    })
  );
  assert.throws(() => run(sha), /SQL changes differ/u);

  // 11. Unmatched extra SQL file (nested and root) refused.
  fx.resetToPredecessor();
  fx.appendStep('extensions/nanohost', 'valid_step');
  writeFileSync(join(fx.drizzle, 'extensions/nanohost/0002_unmatched.sql'), 'SELECT 3;\n');
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 }],
    })
  );
  assert.throws(() => run(sha), /SQL changes differ/u);

  fx.resetToPredecessor();
  fx.appendStep('extensions/nanohost', 'valid_step');
  writeFileSync(join(fx.drizzle, 'stray.sql'), 'SELECT 4;\n');
  sha = fx.stageCandidate(
    tag,
    makeForwardMigrationAssessment({
      previousTag: fx.previousTag,
      ledgers: [{ ledger: 'drizzle.extensions/nanohost', from: 1, to: 2 }],
    })
  );
  assert.throws(() => run(sha), /SQL changes differ/u);

  // 12. Out-of-order nested journal at the predecessor tag is also refused.
  const badPred = makeTaggedDrizzleRepo(t, { scopes });
  badPred.writeJournal('extensions/nanohost', [
    { idx: 0, when: 2000, tag: '0000_setup' },
    { idx: 1, when: 1000, tag: '0001_earlier' },
  ]);
  writeFileSync(join(badPred.drizzle, 'extensions/nanohost/0001_earlier.sql'), 'SELECT 2;\n');
  const badPredCommit = badPred.commit('corrupt predecessor');
  badPred.git('tag', '-f', badPred.previousTag);
  const badCandSha = badPred.stageCandidate(tag, {
    previousAppImageId: badPred.appImageId,
    migrationFree: true,
    configurationCompatible: true,
    retainedDataCompatible: true,
    recovery: 'previous-image-compatible',
    provenance: 'synthetic-reviewed-assessment',
  });
  assert.throws(
    () =>
      validateReleasePreflight(
        {
          repoRoot: badPred.repoRoot,
          tag,
          sha: badCandSha,
          repository: badPred.repository,
          requireReleaseManifestAssessment: true,
        },
        {
          predecessor: () => ({
            tag: badPred.previousTag,
            sourceCommit: badPredCommit,
            appImageId: badPred.appImageId,
          }),
        }
      ),
    /must strictly increase/u
  );
});

test('shared release callers preserve strict forward-migration syntax without reading an unrelated checkout', async (t) => {
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'openkit-q1-isolated-callers-'));
  t.after(() => rmSync(isolatedRoot, { recursive: true, force: true }));
  mkdirSync(join(isolatedRoot, 'release-notes'), { recursive: true });

  const validLedgers = [
    { ledger: 'drizzle.extensions/nanohost', from: 6, to: 7 },
    { ledger: 'drizzle.services/server-knowledge', from: 3, to: 4 },
    { ledger: 'drizzle.services/billing', from: 1, to: 2 },
    { ledger: 'drizzle.workspace', from: 9, to: 10 },
  ];
  const tag = 'v0.0.16-p15.1';
  const stableTag = 'v0.0.16';
  const previousTag = 'v0.0.16-p14.1';
  const sha = 'a'.repeat(40);
  const digest = `sha256:${'b'.repeat(64)}`;
  const validAssessment = makeForwardMigrationAssessment({
    previousTag,
    ledgers: validLedgers,
  });

  // Pure syntax validation works with no apps/nanocore/drizzle checkout present.
  assert.equal(compatibleTransitionFacts(validAssessment), true);
  assert.equal(admittedTransitionFacts(validAssessment, tag), true);
  assert.equal(admittedTransitionFacts(validAssessment, previousTag), false);
  writeJson(join(isolatedRoot, 'release-notes', `${tag}.manifest.json`), validAssessment);
  assert.deepEqual(readReleaseAssessment(isolatedRoot, tag), validAssessment);

  // release-record manifest creation and revalidation accept nested & future scopes.
  const images = ['app', 'worker-common', 'worker-runtimes'].map((id) => ({
    id,
    image: `ghcr.io/notrucked/openkit-${id}`,
    digest,
    prerelease: true,
    tags: [tag, tag.slice(1), `sha-${sha.slice(0, 12)}`],
    platforms: ['linux/amd64', 'linux/arm64'].map((platform) => ({ platform, digest })),
  }));
  const checksums = `${promotionAssets(tag)
    .filter((name) => name !== 'SHA256SUMS' && name !== `openkit-release-${tag}.json`)
    .map((name) => `${'d'.repeat(64)}  ${name}`)
    .join('\n')}\n`;
  const manifest = createReleaseManifest({
    repository: 'notrucked/openkit',
    tag,
    sha,
    images,
    checksums,
    assertions: { ...validAssessment, sourceCommit: sha, appDigest: digest },
  });
  assert.deepEqual(validateReleaseManifest(manifest), manifest);
  assert.deepEqual(manifest.assertions.forwardMigration.ledgers, validLedgers);

  // release-promotion preserves the same boundary for planning and apply.
  const reviewedNotes =
    '## Changes since the previous candidate\n\nNested migration.\n\n## Known issues\n\nNone.';
  const jobs = [
    'Publish app image',
    'Publish worker-common image',
    'Publish worker-runtimes image',
    'Publish GitHub Release',
    'Verify published release',
    'Smoke App native (linux/amd64)',
    'Smoke App native (linux/arm64)',
  ].map((name, index) => ({
    id: index + 1,
    name,
    conclusion: 'success',
    head_sha: sha,
    run_id: 100,
    run_attempt: 1,
  }));
  const promotionInput = {
    repository: 'notrucked/openkit',
    tag: stableTag,
    sha,
    source: {
      tag,
      resolvedSha: sha,
      reviewedNotes,
      assessment: validAssessment,
      manifest,
      checksums,
      release: {
        tag_name: tag,
        prerelease: true,
        draft: false,
        assets: promotionAssets(tag).map((name) => ({ name })),
        body: `# OpenKit ${tag}\n\n- Source commit: \`${sha}\`\n- Workflow run: https://github.com/notrucked/openkit/actions/runs/100\n\n${reviewedNotes}\n`,
      },
      run: {
        repository: { full_name: 'notrucked/openkit' },
        id: 100,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'success',
        event: 'push',
        head_sha: sha,
        head_branch: tag,
        path: '.github/workflows/ci.yml',
      },
      jobs,
    },
    registry: manifest.images.map((image) => ({
      id: image.id,
      sourceTags: [digest, digest, digest],
      stableTags: ['', ''],
      latest: '',
      platforms: image.platforms,
    })),
  };
  const plan = planStablePromotion(promotionInput);
  assert.deepEqual(plan.sourceFacts.assessment.forwardMigration.ledgers, validLedgers);
  const effects = [];
  await applyStablePromotion(plan, {
    promote: async () => effects.push('promote'),
    resolve: async () => digest,
    publish: async () => effects.push('publish'),
  });
  assert.deepEqual(effects, ['promote', 'promote', 'promote', 'publish']);

  // observePublishedPredecessor admits a published predecessor with nested forward migration.
  const predecessorRepo = 'lingkaix/openkit';
  const appImageId = `sha256:${'c'.repeat(64)}`;
  const appPlatform = JSON.stringify({ config: { digest: appImageId } });
  const hash = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const platformDigest = hash(appPlatform);
  const observePredecessorManifest = (assertions) => {
    const body = JSON.stringify({
      schemaVersion: 1,
      repository: predecessorRepo,
      tag: 'v0.2.1',
      sourceCommit: sha,
      assertions,
      images: [
        {
          id: 'app',
          image: 'ghcr.io/lingkaix/openkit-app',
          platforms: [{ platform: 'linux/amd64', digest: platformDigest }],
        },
      ],
    });
    const api = `https://api.github.com/repos/${predecessorRepo}`;
    const responses = new Map([
      [
        `${api}/releases?per_page=100&page=1`,
        JSON.stringify([
          {
            tag_name: 'v0.2.1',
            published_at: '2026-12-27T00:00:00Z',
            draft: false,
            assets: [{ id: 7, name: 'openkit-release-v0.2.1.json', digest: hash(body) }],
          },
        ]),
      ],
      [`${api}/releases/assets/7`, body],
      [`${api}/git/ref/tags/v0.2.1`, JSON.stringify({ object: { type: 'commit', sha } })],
      [
        'https://ghcr.io/token?service=ghcr.io&scope=repository%3Alingkaix%2Fopenkit-app%3Apull',
        JSON.stringify({ token: 'synthetic-token' }),
      ],
      [`https://ghcr.io/v2/lingkaix/openkit-app/manifests/${platformDigest}`, appPlatform],
    ]);
    return observePublishedPredecessor(predecessorRepo, 'v0.2.2', async (url) => {
      assert.ok(responses.has(url), `unexpected URL ${url}`);
      return new Response(responses.get(url));
    });
  };
  assert.deepEqual(await observePredecessorManifest(validAssessment), {
    tag: 'v0.2.1',
    sourceCommit: sha,
    appImageId,
  });

  // Strict syntax refusal across every shared caller (no silent weakening without Git history).
  const malformedLedgers = [
    '',
    'extensions/nanohost',
    'drizzle.',
    'drizzle./core',
    'drizzle.core/',
    'drizzle.extensions//nanohost',
    'drizzle..',
    'drizzle../core',
    'drizzle.extensions/../core',
    'drizzle.extensions/./nanohost',
    'drizzle.extensions/.hidden',
    'drizzle.extensions\\nanohost',
    'drizzle.Core',
    'drizzle.extensions/NanoHost',
    'drizzle.core ',
    'drizzle.meta',
    'drizzle.core/meta',
    'drizzle.core/meta/_journal.json',
    'drizzle.drizzle.core',
    `drizzle.${DRIZZLE_ROOT}/core`,
    'drizzle.core-',
    'drizzle.-core',
  ];
  for (const ledger of malformedLedgers) {
    if (ledger.startsWith('drizzle.')) {
      assert.equal(isValidJournalScope(ledger.slice('drizzle.'.length)), false, ledger);
    }
    const badAssessment = makeForwardMigrationAssessment({
      previousTag,
      ledgers: [{ ledger, from: 1, to: 2 }],
    });
    assert.equal(compatibleTransitionFacts(badAssessment), false, ledger);
    assert.equal(admittedTransitionFacts(badAssessment, tag), false, ledger);
    writeJson(join(isolatedRoot, 'release-notes', `${tag}.manifest.json`), badAssessment);
    assert.throws(() => readReleaseAssessment(isolatedRoot, tag), /missing or unassessed/u, ledger);
    assert.throws(
      () =>
        createReleaseManifest({
          repository: 'notrucked/openkit',
          tag,
          sha,
          images,
          checksums,
          assertions: { ...badAssessment, sourceCommit: sha, appDigest: digest },
        }),
      /compatibility\/recovery/u,
      ledger
    );
    const badPromotion = structuredClone(promotionInput);
    badPromotion.source.assessment = badAssessment;
    badPromotion.source.manifest.assertions = {
      ...badAssessment,
      sourceCommit: sha,
      appDigest: digest,
    };
    assert.throws(() => planStablePromotion(badPromotion), /stable promotion refused/u, ledger);
    const badPlan = structuredClone(plan);
    badPlan.sourceFacts.assessment.forwardMigration.ledgers = [{ ledger, from: 1, to: 2 }];
    badPlan.sourceFacts.assertions.forwardMigration.ledgers = [{ ledger, from: 1, to: 2 }];
    await assert.rejects(
      applyStablePromotion(badPlan, {
        promote: async () => assert.fail('must not promote'),
        resolve: async () => assert.fail('must not resolve'),
        publish: async () => assert.fail('must not publish'),
      }),
      /stable promotion refused/u,
      ledger
    );
    await assert.rejects(
      observePredecessorManifest(badAssessment),
      /predecessor recovery transition refused/u,
      ledger
    );
  }
});
