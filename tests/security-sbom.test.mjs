// NEW-only supplement: native OSV package identities must survive CycloneDX projection.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const { assertSbom, bomFromOsv, imageInventory } = await import(
  pathToFileURL(join(process.cwd(), 'scripts/release-sbom.mjs')).href
);

// Minimal recorded native subject inventory from r14-recorded-osv-input.json.
const nodePurl = 'pkg:npm/%40agentclientprotocol/sdk@1.4.0?source=PUBLIC_REGISTRY';
const osPurl = 'pkg:deb/debian/adduser@3.134?arch=all&distro=bookworm';
function nativeReport() {
  return {
    results: [
      {
        source: {
          path: '/usr/local/lib/openkit/runtime-supply/node_modules/.package-lock.json',
          type: 'artifact',
        },
        packages: [
          {
            package: {
              name: '@agentclientprotocol/sdk',
              version: '1.4.0',
              ecosystem: 'npm',
              purl: nodePurl,
            },
          },
        ],
      },
      {
        source: { path: '/var/lib/dpkg/status', type: 'os' },
        packages: [
          {
            package: {
              name: 'adduser',
              os_package_name: 'adduser',
              version: '3.134',
              ecosystem: 'Debian:12',
              purl: osPurl,
            },
          },
        ],
      },
    ],
  };
}

/** Locate a projected identity without depending on generated references or component ordering. */
function component(bom, purl) {
  const matches = bom.components.filter((entry) => entry.purl === purl);
  assert.equal(matches.length, 1, 'Each exact package identity must have one component');
  return matches[0];
}

test('CycloneDX 1.6 preserves native Node and OS identities without ecosystem reconstruction', () => {
  for (const ecosystem of ['Debian:12', 'UnfamiliarDistribution:17']) {
    const report = nativeReport();
    report.results[1].packages[0].package.ecosystem = ecosystem;
    const bom = bomFromOsv(report);
    assert.equal(bom.bomFormat, 'CycloneDX', 'Projector must produce standard CycloneDX');
    assert.equal(bom.specVersion, '1.6', 'Projector must use the selected CycloneDX version');
    assert.equal(
      bom.components.length,
      2,
      'Native inventory must not become an empty successful export'
    );
    assert.equal(
      component(bom, nodePurl).version,
      '1.4.0',
      'Node version and scoped qualified purl must survive'
    );
    assert.equal(
      component(bom, osPurl).version,
      '3.134',
      'OS version and architecture/distro qualifiers must survive'
    );
  }
});

// OSV 2.8.1 on Debian 13 dpkg entries with package names replaced.
// The scanner reports the source version and the purl identifies the installed binary.
const epoch = {
  name: 'example-tools',
  os_package_name: 'example-bin',
  version: '2.41.5-0+deb13u1',
  ecosystem: 'Debian:13',
  purl: 'pkg:deb/debian/example-bin@1:2.41.5-0%2Bdeb13u1?arch=amd64&distro=trixie&source=example-tools&sourceversion=2.41.5-0%2Bdeb13u1',
};
const binNMU = {
  name: 'example-shell',
  os_package_name: 'example-shell',
  version: '5.2.37-2',
  ecosystem: 'Debian:13',
  purl: 'pkg:deb/debian/example-shell@5.2.37-2%2Bb10?arch=amd64&distro=trixie&source=example-shell&sourceversion=5.2.37-2',
};

function debianReport(identity) {
  const report = nativeReport();
  report.results[1].packages[0].package = { ...identity };
  return report;
}

function verifyBinary(report, identity, binaryVersion) {
  const bom = bomFromOsv(report);
  const subject = {
    kind: 'image',
    id: 'worker-common',
    platform: 'linux/amd64',
    sha: 'a'.repeat(40),
  };
  bom.metadata = {
    properties: [
      { name: 'openkit:artifact-source', value: 'image:worker-common:linux/amd64' },
      { name: 'openkit:platform', value: subject.platform },
      { name: 'openkit:source-commit', value: subject.sha },
    ],
  };
  const projected = component(bom, identity.purl);
  assert.equal(projected.version, binaryVersion);
  assert.equal(projected.name, identity.os_package_name);
  assert.equal(assertSbom(bom, subject), bom);
  projected.version = identity.version;
  assert.throws(() => assertSbom(bom, subject), { message: 'SBOM package identity refused' });
}

// The expected versions come from the installed binary records used to produce the report.
for (const [kind, identity, binaryVersion] of [
  ['epoch', epoch, '1:2.41.5-0+deb13u1'],
  ['binNMU', binNMU, '5.2.37-2+b10'],
]) {
  test(`Debian ${kind} retains the installed binary version and exact purl through image verification`, () => {
    verifyBinary(debianReport(identity), identity, binaryVersion);
  });
}

test('Debian binary and source identities must agree without ambiguous qualifiers', () => {
  for (const [reason, identity] of [
    ['missing source version', { ...binNMU, purl: binNMU.purl.split('&sourceversion=')[0] }],
    ['binary name', { ...epoch, os_package_name: 'another-bin' }],
    ['source name', { ...epoch, name: 'another-source' }],
    [
      'source version',
      { ...epoch, purl: epoch.purl.replace('sourceversion=2', 'sourceversion=3') },
    ],
    ['ambiguous source', { ...epoch, purl: `${epoch.purl}&source=another-source` }],
    ['ambiguous version', { ...binNMU, purl: `${binNMU.purl}&sourceversion=5.2.37-3` }],
  ]) {
    assert.throws(
      () => bomFromOsv(debianReport(identity)),
      { message: 'Native purl version mismatch' },
      reason
    );
  }
});

test('an npm version must still match its purl in a mixed native inventory', () => {
  const report = nativeReport();
  report.results[0].packages[0].package.version = '1.4.1';
  assert.throws(() => bomFromOsv(report), { message: 'Native purl version mismatch' });
});

test('one purl groups source occurrences while qualified siblings remain separate', () => {
  const report = nativeReport();
  const repeated = structuredClone(report.results[1]);
  repeated.source.path = '/fixture/second-dpkg/status';
  report.results.push(repeated);
  const sibling = structuredClone(report.results[1]);
  const siblingPurl = osPurl.replace('arch=all', 'arch=amd64');
  sibling.packages[0].package.purl = siblingPurl;
  sibling.source.path = '/fixture/amd64-dpkg/status';
  report.results.push(sibling);
  const bom = bomFromOsv(report);
  assert.equal(
    bom.components.length,
    3,
    'Qualified sibling must not collapse into another architecture'
  );
  const grouped = component(bom, osPurl);
  const locations = grouped.evidence?.occurrences?.map((entry) => entry.location);
  assert.ok(
    Array.isArray(locations),
    'CycloneDX occurrence evidence must preserve native source locations'
  );
  assert.deepEqual(
    [...locations].sort(),
    ['/var/lib/dpkg/status', repeated.source.path].sort(),
    'Repeated identity must retain both occurrences'
  );
  assert.equal(
    component(bom, siblingPurl).version,
    '3.134',
    'Qualified sibling must retain its exact version'
  );
});

test('incomplete or contradictory native package coordinates refuse rather than disappear', () => {
  for (const change of [
    { purl: undefined },
    { purl: '' },
    { version: undefined },
    { version: '' },
    { version: '9.9.9' },
  ]) {
    // Leave the other package valid: refusal must not be replaced by a partial successful BOM.
    const report = nativeReport();
    Object.assign(report.results[1].packages[0].package, change);
    assert.throws(
      () => bomFromOsv(report),
      Error,
      'Missing or conflicting native identity must refuse'
    );
  }
});

test('missing or empty selected-artifact inventory refuses instead of emitting an empty BOM', () => {
  for (const report of [
    undefined,
    {},
    { results: [] },
    { results: [{ source: { path: '/fixture/empty', type: 'artifact' }, packages: [] }] },
  ]) {
    assert.throws(
      () => bomFromOsv(report),
      Error,
      'Absent selected-artifact inventory must refuse'
    );
  }
});

function inventoryFromDpkg(osRelease, status) {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-image-inventory-'));
  try {
    // A minimal docker-save archive: one layer with a dpkg database and one global npm package.
    const root = join(directory, 'root');
    const files = {
      'etc/os-release': osRelease,
      'var/lib/dpkg/status': status,
      'usr/local/lib/node_modules/left-pad/package.json': '{"name":"left-pad","version":"1.3.0"}\n',
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const image = join(directory, 'image');
    mkdirSync(image);
    const tar = (args) => assert.equal(spawnSync('tar', args).status, 0, 'fixture archive');
    tar(['-C', root, '-cf', join(image, 'layer.tar'), '.']);
    const layer = createHash('sha256')
      .update(readFileSync(join(image, 'layer.tar')))
      .digest('hex');
    writeFileSync(
      join(image, 'config.json'),
      JSON.stringify({
        architecture: 'amd64',
        os: 'linux',
        rootfs: { type: 'layers', diff_ids: [`sha256:${layer}`] },
        config: {},
      })
    );
    writeFileSync(
      join(image, 'manifest.json'),
      JSON.stringify([{ Config: 'config.json', RepoTags: [], Layers: ['layer.tar'] }])
    );
    const archive = join(directory, 'image.tar');
    tar(['-C', image, '-cf', archive, 'manifest.json', 'config.json', 'layer.tar']);

    return imageInventory(['--archive', archive]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('image inventory records installed JavaScript packages beside OS packages', () => {
  const report = inventoryFromDpkg(
    'ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n',
    'Package: adduser\nStatus: install ok installed\nArchitecture: all\nVersion: 3.134\n\n'
  );
  const purls = bomFromOsv(report).components.map((entry) => entry.purl);
  assert.ok(
    purls.some((purl) => purl.startsWith('pkg:npm/left-pad@1.3.0')),
    'npm inventory'
  );
  assert.ok(
    purls.some((purl) => purl.startsWith('pkg:deb/debian/adduser@3.134')),
    'OS inventory'
  );
});

test('image inventory retains a binary version unrelated to its Debian source version', () => {
  const report = inventoryFromDpkg(
    'ID=debian\nVERSION_ID="13"\nVERSION_CODENAME=trixie\n',
    `Package: example-driver
Status: install ok installed
Architecture: amd64
Version: 4:14.2.0-1
Source: example-defaults (1.220)
Description: fixture

`
  );
  const installed = report.results.find((result) => result.source.path === '/var/lib/dpkg/status');
  const identity = installed.packages[0].package;
  assert.equal(identity.version, '1.220');
  assert.equal(identity.os_package_name, 'example-driver');
  assert.equal(
    identity.purl,
    'pkg:deb/debian/example-driver@4:14.2.0-1?arch=amd64&distro=trixie&source=example-defaults&sourceversion=1.220'
  );
  verifyBinary(report, identity, '4:14.2.0-1');
});
