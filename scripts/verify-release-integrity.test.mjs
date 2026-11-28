import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createReleaseManifest } from './release-record.mjs';
import { sbomAssetNames } from './release-sbom.mjs';
import { attestationArguments, verifyAppUpdateProvenance } from './verify-release-integrity.mjs';

const repository = 'lingkaix/openkit';
const tag = 'v0.1.0-rc.6';
const sourceCommit = 'a'.repeat(40);
const appDigest = `sha256:${'b'.repeat(64)}`;
const platformDigest = `sha256:${'c'.repeat(64)}`;
const scriptPath = fileURLToPath(new URL('./verify-release-integrity.mjs', import.meta.url));

function option(args, name) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

/** Write a syntactically valid release manifest and the two standard offline attestation inputs. */
function writeFixture(t, change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-integrity-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'release');
  mkdirSync(directory);
  const manifest = createReleaseManifest({
    repository,
    tag,
    sha: sourceCommit,
    images: ['app', 'worker-common', 'worker-runtimes'].map((id) => ({
      id,
      image: `ghcr.io/lingkaix/openkit/${id}`,
      digest: appDigest,
      prerelease: true,
      tags: [tag, tag.slice(1), `sha-${sourceCommit.slice(0, 12)}`],
      platforms: ['linux/amd64', 'linux/arm64'].map((platform) => ({
        platform,
        digest: platformDigest,
      })),
    })),
    checksums: [
      `openkit-ops-skill-${tag}.tar.gz`,
      ...['amd64', 'arm64'].map((arch) => `openkit-nanohost-${tag}-linux-${arch}.tar.gz`),
      ...sbomAssetNames(tag),
    ]
      .map((name) => `${'d'.repeat(64)}  ${name}`)
      .join('\n'),
    assertions: {
      sourceCommit,
      appDigest,
      previousAppImageId: platformDigest,
      migrationFree: true,
      configurationCompatible: true,
      retainedDataCompatible: true,
      recovery: 'previous-image-compatible',
      provenance: 'synthetic-assessment',
    },
  });
  change(manifest);
  const manifestBytes = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(directory, `openkit-release-${tag}.json`), manifestBytes);
  const bundleBytes = '{"fixture":"sigstore attestation bundle"}\n';
  const trustedRootBytes = '{"fixture":"sigstore trusted root"}\n';
  const bundle = join(root, 'attestation.jsonl');
  const trustedRoot = join(root, 'trusted-root.jsonl');
  writeFileSync(bundle, bundleBytes);
  writeFileSync(trustedRoot, trustedRootBytes);
  return {
    root,
    directory,
    repository,
    tag,
    sha: sourceCommit,
    appDigest,
    bundle,
    trustedRoot,
    manifestBytes,
    bundleBytes,
    trustedRootBytes,
  };
}

test('offline App-update provenance verifies the exact attested release manifest fixture', (t) => {
  const fixture = writeFixture(t);
  const calls = [];
  const result = verifyAppUpdateProvenance({
    ...fixture,
    verify(input) {
      assert.equal(readFileSync(input.subject, 'utf8'), fixture.manifestBytes);
      assert.equal(readFileSync(input.bundle, 'utf8'), fixture.bundleBytes);
      assert.equal(readFileSync(input.trustedRoot, 'utf8'), fixture.trustedRootBytes);
      calls.push(input);
    },
  });
  assert.deepEqual(result, { tag, sourceCommit, appDigest });
  assert.equal(calls.length, 1);
  const [input] = calls;
  assert.equal(input.subject.endsWith(`openkit-release-${tag}.json`), true);
  assert.equal(input.subject.startsWith('oci://'), false);
  assert.equal(input.repository, repository);
  assert.equal(input.tag, tag);
  assert.equal(input.sha, sourceCommit);
  const args = attestationArguments(input);
  assert.equal(args[2], input.subject);
  assert.equal(option(args, '--bundle'), input.bundle);
  assert.equal(option(args, '--custom-trusted-root'), input.trustedRoot);
  assert.equal(option(args, '--repo'), repository);
  assert.equal(option(args, '--source-ref'), `refs/tags/${tag}`);
  assert.equal(option(args, '--source-digest'), sourceCommit);
});

test('offline App-update provenance accepts one promoted source manifest with the stable signer', (t) => {
  const fixture = writeFixture(t);
  const stableTag = 'v0.1.0';
  const calls = [];
  const result = verifyAppUpdateProvenance({
    ...fixture,
    tag: stableTag,
    verify(input) {
      calls.push(input);
    },
  });
  assert.deepEqual(result, { tag: stableTag, sourceCommit, appDigest });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].subject.endsWith(`openkit-release-${tag}.json`), true);
  const args = attestationArguments(calls[0]);
  assert.equal(option(args, '--source-ref'), `refs/tags/${stableTag}`);
  assert.equal(
    option(args, '--signer-workflow'),
    `${repository}/.github/workflows/release-promotion.yml`
  );
});

test('CLI offline App-update provenance uses local artifacts without credential environment', (t) => {
  const fixture = writeFixture(t);
  const bin = join(fixture.root, 'bin');
  const observationPath = join(fixture.root, 'gh-observation.json');
  mkdirSync(bin);
  const gh = join(bin, 'gh');
  writeFileSync(
    gh,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(observationPath)}, JSON.stringify({\n  argv: process.argv.slice(2),\n  credentialEnvironment: ['GH_TOKEN', 'GITHUB_TOKEN', 'DOCKER_CONFIG'].some((key) => process.env[key] !== undefined),\n  home: process.env.HOME,\n  configDirectory: process.env.GH_CONFIG_DIR,\n}));\n`
  );
  chmodSync(gh, 0o755);
  const result = spawnSync(
    process.execPath,
    [
      scriptPath,
      '--app-update-provenance',
      '--directory',
      fixture.directory,
      '--repository',
      repository,
      '--tag',
      tag,
      '--sha',
      sourceCommit,
      '--app-digest',
      appDigest,
      '--bundle',
      fixture.bundle,
      '--trusted-root',
      fixture.trustedRoot,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: fixture.root,
        GH_TOKEN: 'credential-probe',
        GITHUB_TOKEN: 'credential-probe',
        DOCKER_CONFIG: 'credential-probe',
      },
    }
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `App update provenance verified: ${appDigest}\n`);
  const observed = JSON.parse(readFileSync(observationPath, 'utf8'));
  assert.equal(observed.credentialEnvironment, false);
  assert.equal(observed.home !== fixture.root, true);
  assert.equal(observed.configDirectory, observed.home);
  assert.deepEqual(observed.argv.slice(0, 2), ['attestation', 'verify']);
  assert.equal(observed.argv[2].endsWith(`openkit-release-${tag}.json`), true);
  assert.equal(observed.argv[2].startsWith('oci://'), false);
  assert.equal(option(observed.argv, '--bundle'), fixture.bundle);
  assert.equal(option(observed.argv, '--custom-trusted-root'), fixture.trustedRoot);
});

test('offline App-update provenance refuses mismatched release identity before native verification', (t) => {
  for (const change of [
    (manifest) => {
      manifest.sourceCommit = 'f'.repeat(40);
    },
    (manifest) => {
      manifest.tag = 'v0.1.0-rc.7';
    },
    (manifest) => {
      manifest.repository = 'notrucked/openkit';
    },
  ]) {
    const fixture = writeFixture(t, change);
    let called = false;
    assert.throws(
      () =>
        verifyAppUpdateProvenance({
          ...fixture,
          verify() {
            called = true;
          },
        }),
      /Attested release identity mismatch|Release Management: manifest refused/u
    );
    assert.equal(called, false);
  }
});

test('offline App-update provenance refuses a different selected App digest before native verification', (t) => {
  const fixture = writeFixture(t);
  let called = false;
  assert.throws(
    () =>
      verifyAppUpdateProvenance({
        ...fixture,
        appDigest: `sha256:${'9'.repeat(64)}`,
        verify() {
          called = true;
        },
      }),
    /Attested App digest mismatch/u
  );
  assert.equal(called, false);
});

test('offline App-update provenance requires both local attestation artifacts', (t) => {
  const fixture = writeFixture(t);
  for (const omit of ['bundle', 'trustedRoot']) {
    const input = { ...fixture, [omit]: undefined };
    let called = false;
    assert.throws(
      () =>
        verifyAppUpdateProvenance({
          ...input,
          verify() {
            called = true;
          },
        }),
      /Offline attestation artifacts required/u
    );
    assert.equal(called, false);
  }
  assert.throws(
    () =>
      attestationArguments({
        subject: 'release-manifest.json',
        repository,
        tag,
        sha: sourceCommit,
        bundle: fixture.bundle,
      }),
    /Offline attestation artifacts required/u
  );
});
