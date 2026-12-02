// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeHostProfileFixture } from './support/host/fixture-runner.mjs';

const installerSource = join(process.cwd(), 'apps', 'nanohost', 'deploy', 'install.sh');

// NanoHost Distribution admits only Linux; staging waives runtime probes, not installer platform.
if (process.platform === 'linux') {
  test('NanoHost installer contains staging writes and rejects corruption before its first write', () => {
    assert.ok(existsSync(installerSource), 'NanoHost release installer must exist');
    const fixture = makeBundle();
    const systemctlMarker = join(fixture.root, 'systemctl-called');
    const stage = join(fixture.root, 'stage');
    const installed = runInstaller(fixture.bundle, stage, systemctlMarker);

    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /staged-only/);
    assert.equal(existsSync(systemctlMarker), false, 'staging must not invoke systemctl');
    assert.deepEqual(
      readFileSync(join(stage, 'usr', 'lib', 'openkit', 'nanohost')),
      readFileSync(join(fixture.bundle, 'nanohost'))
    );
    assert.deepEqual(
      readFileSync(join(stage, 'usr', 'lib', 'openkit', 'openshell-gateway')),
      readFileSync(join(fixture.bundle, 'openshell-gateway'))
    );
    assert.deepEqual(
      readFileSync(join(stage, 'etc', 'systemd', 'system', 'openkit-nanohost.service')),
      readFileSync(join(fixture.bundle, 'openkit-nanohost.service'))
    );
    assert.equal(statSync(join(stage, 'usr', 'lib', 'openkit', 'nanohost')).mode & 0o777, 0o755);
    assert.equal(
      statSync(join(stage, 'etc', 'systemd', 'system', 'openkit-nanohost.service')).mode & 0o777,
      0o644
    );

    const corrupt = makeBundle();
    writeFileSync(join(corrupt.bundle, 'nanohost'), 'corrupt', { flag: 'a' });
    const corruptStage = join(corrupt.root, 'stage');
    const rejected = runInstaller(
      corrupt.bundle,
      corruptStage,
      join(corrupt.root, 'systemctl-called')
    );
    assert.notEqual(rejected.status, 0);
    assert.equal(
      existsSync(corruptStage),
      false,
      'corruption must fail before staging-root creation'
    );

    const traversal = makeBundle();
    const traversalStage = `${traversal.root}/candidate/../escaped`;
    const traversalResult = runInstaller(
      traversal.bundle,
      traversalStage,
      join(traversal.root, 'systemctl-called')
    );
    assert.notEqual(traversalResult.status, 0);
    assert.equal(existsSync(join(traversal.root, 'escaped')), false);

    const linked = makeBundle();
    const outside = join(linked.root, 'outside');
    const ancestor = join(linked.root, 'ancestor');
    mkdirSync(outside);
    mkdirSync(ancestor);
    symlinkSync(outside, join(ancestor, 'link'));
    const linkedResult = runInstaller(
      linked.bundle,
      join(ancestor, 'link', 'stage'),
      join(linked.root, 'systemctl-called')
    );
    assert.notEqual(linkedResult.status, 0);
    assert.equal(
      existsSync(join(outside, 'stage')),
      false,
      'symlink ancestor must not escape staging'
    );

    for (const [label, options] of [
      ['ET_REL', { type: 1 }],
      ['truncated ELF64 header', { truncate: 63 }],
      ['missing program headers', { programHeaders: 0 }],
      ['missing PT_LOAD', { segmentType: 0 }],
      ['oversized PT_LOAD memory', { memorySize: 0x1_0000_0000n }],
      [
        'PT_LOAD crossing the signed address ceiling',
        {
          entry: 0x7fff_ffff_ffff_fff8n,
          virtualAddress: 0x7fff_ffff_ffff_fff0n,
        },
      ],
    ]) {
      const invalidElf = makeBundle(options);
      const invalidStage = join(invalidElf.root, 'stage');
      const result = runInstaller(
        invalidElf.bundle,
        invalidStage,
        join(invalidElf.root, 'systemctl-called')
      );
      assert.notEqual(result.status, 0, `installer accepted ${label}`);
      assert.equal(existsSync(invalidStage), false, `${label} failed after staging writes`);
    }

    const interrupted = makeBundle();
    const interruptedStage = join(interrupted.root, 'interrupted-stage');
    const interruptingMkdir = join(interrupted.fakeBin, 'mkdir');
    writeFileSync(interruptingMkdir, '#!/bin/sh\n/usr/bin/mkdir "$@" || exit\n/bin/sleep 1\n');
    chmodSync(interruptingMkdir, 0o755);
    const interruptedResult = runInterruptedInstaller(
      interrupted.bundle,
      interruptedStage,
      join(interrupted.root, 'systemctl-called')
    );
    assert.notEqual(interruptedResult.status, 0, 'caught TERM was reported as success');
    assert.equal(existsSync(interruptedStage), false, 'caught TERM left the claimed staging root');
  });
}

if (process.platform === 'linux') {
  test('NanoHost installer retains the stock fixed-delay restart policy without service effects', () => {
    const fixture = makeBundle();
    try {
      const stage = join(fixture.root, 'stock-restart-stage');
      const marker = join(fixture.root, 'systemctl-called');
      const result = runInstaller(fixture.bundle, stage, marker);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(marker), false);
      const installed = readFileSync(
        join(stage, 'etc/systemd/system/openkit-nanohost.service'),
        'utf8'
      );
      const assignments = [];
      let section;
      for (const raw of installed.split('\n')) {
        const line = raw.trim();
        if (line.startsWith('[')) section = line;
        if (!line || line.startsWith('#') || !line.includes('=')) continue;
        const separator = line.indexOf('=');
        assignments.push({
          section,
          key: line.slice(0, separator).trim(),
          value: line.slice(separator + 1).trim(),
        });
      }
      for (const [key, value] of Object.entries({
        ExecStart: '/usr/lib/openkit/nanohost',
        Restart: 'always',
        RestartSec: '5s',
        RestartPreventExitStatus: '78',
        KillMode: 'control-group',
      })) {
        assert.deepEqual(
          assignments.filter((row) => row.key === key),
          [{ section: '[Service]', key, value }],
          key
        );
      }
      for (const key of ['RestartSteps', 'RestartMaxDelaySec']) {
        const present = assignments.some((row) => row.key === key);
        assert.equal(present, false, key);
      }
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test('NanoHost installer stages the x86-64 payload without host or service effects', () => {
    const fixture = makeBundle({ architecture: 'amd64' });
    const stage = join(fixture.root, 'amd64-stage');
    const marker = join(fixture.root, 'systemctl-called');
    const result = runInstaller(fixture.bundle, stage, marker);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /staged-only/);
    for (const name of ['nanohost', 'openshell-gateway']) {
      const staged = readFileSync(join(stage, 'usr/lib/openkit', name));
      assert.equal(staged.readUInt16LE(18), 62);
      assert.deepEqual(staged, readFileSync(join(fixture.bundle, name)));
    }
    assert.equal(existsSync(marker), false);
  });
}

/** Builds a checksum-attributed installer fixture with the stock unit and harmless ELF payloads. */
function makeBundle(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-installer-'));
  const bundle = join(root, 'bundle');
  mkdirSync(join(bundle, 'licenses'), { recursive: true });
  writeHostProfileFixture(
    root,
    readFileSync(join(process.cwd(), 'apps/nanohost/deploy/host-manifest.json'))
  );
  copyFileSync(installerSource, join(bundle, 'install.sh'));
  chmodSync(join(bundle, 'install.sh'), 0o755);
  writeElf(join(bundle, 'nanohost'), options);
  writeElf(join(bundle, 'openshell-gateway'), { architecture: options.architecture });
  copyFileSync(
    join(process.cwd(), 'apps/nanohost/deploy/openkit-nanohost.service'),
    join(bundle, 'openkit-nanohost.service')
  );
  writeFileSync(join(bundle, 'licenses', 'openkit-LICENSE'), 'OpenKit license fixture\n');
  writeFileSync(join(bundle, 'licenses', 'openshell-LICENSE'), 'OpenShell license fixture\n');
  writeFileSync(
    join(bundle, 'licenses', 'openshell-THIRD-PARTY-NOTICES'),
    'OpenShell notices fixture\n'
  );
  writeFileSync(
    join(bundle, 'MANIFEST.json'),
    `${JSON.stringify(
      {
        schemaVersion: 2,
        profileId: JSON.parse(readFileSync(join(bundle, 'host-manifest.json'))).profileId,
        profileDigest: createHash('sha256')
          .update(readFileSync(join(bundle, 'host-manifest.json')))
          .digest('hex'),
        productCommit: 'a'.repeat(40),
        architecture: options.architecture ?? 'arm64',
        files: [
          'MANIFEST.json',
          'SHA256SUMS',
          'host-manifest.json',
          'install.sh',
          'licenses/openkit-LICENSE',
          'licenses/openshell-LICENSE',
          'licenses/openshell-THIRD-PARTY-NOTICES',
          'nanohost',
          'openkit-nanohost.service',
          'openshell-gateway',
        ],
        libcRequirements: Object.fromEntries(
          ['nanohost', 'openshell-gateway'].map((name) => [
            name,
            { interpreter: null, symbols: [], maximumGlibc: null },
          ])
        ),
        tag: 'v0.1.0-rc.1',
        target: `linux/${options.architecture ?? 'arm64'}`,
        destinations: {
          nanohost: '/usr/lib/openkit/nanohost',
          'openshell-gateway': '/usr/lib/openkit/openshell-gateway',
          'openkit-nanohost.service': '/etc/systemd/system/openkit-nanohost.service',
        },
      },
      null,
      2
    )}\n`
  );
  const members = [
    'MANIFEST.json',
    'host-manifest.json',
    'install.sh',
    'licenses/openkit-LICENSE',
    'licenses/openshell-LICENSE',
    'licenses/openshell-THIRD-PARTY-NOTICES',
    'nanohost',
    'openkit-nanohost.service',
    'openshell-gateway',
  ];
  writeFileSync(
    join(bundle, 'SHA256SUMS'),
    `${members
      .map((name) => {
        const digest = createHash('sha256')
          .update(readFileSync(join(bundle, name)))
          .digest('hex');
        return `${digest}  ${name}`;
      })
      .join('\n')}\n`
  );
  const fakeBin = join(root, 'fake-bin');
  mkdirSync(fakeBin);
  const systemctl = join(fakeBin, 'systemctl');
  writeFileSync(systemctl, '#!/bin/sh\nprintf called > "$SYSTEMCTL_MARKER"\nexit 97\n');
  chmodSync(systemctl, 0o755);
  return { bundle, fakeBin, root };
}

function runInstaller(bundle, destdir, systemctlMarker) {
  return spawnSync('sh', [join(bundle, 'install.sh')], {
    cwd: bundle,
    encoding: 'utf8',
    env: {
      ...process.env,
      DESTDIR: destdir,
      PATH: `${join(bundle, '..', 'fake-bin')}:${process.env.PATH}`,
      SYSTEMCTL_MARKER: systemctlMarker,
    },
  });
}

function runInterruptedInstaller(bundle, destdir, systemctlMarker) {
  return spawnSync(
    'sh',
    [
      '-c',
      '(while [ ! -d "$1" ]; do /bin/sleep 0.01; done; kill -TERM $$) & exec sh "$2"',
      'nanohost-interrupt',
      destdir,
      join(bundle, 'install.sh'),
    ],
    {
      cwd: bundle,
      encoding: 'utf8',
      env: {
        ...process.env,
        DESTDIR: destdir,
        PATH: `${join(bundle, '..', 'fake-bin')}:${process.env.PATH}`,
        SYSTEMCTL_MARKER: systemctlMarker,
      },
    }
  );
}

function writeElf(path, options = {}) {
  const bytes = Buffer.alloc(132);
  const base = options.virtualAddress ?? (options.type === 3 ? 0n : 0x400000n);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  bytes.writeUInt16LE(options.type ?? 2, 16);
  bytes.writeUInt16LE(options.architecture === 'amd64' ? 62 : 183, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(options.entry ?? base + 120n, 24);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(options.programHeaders ?? 1, 56);
  bytes.writeUInt32LE(options.segmentType ?? 1, 64);
  bytes.writeUInt32LE(5, 68);
  bytes.writeBigUInt64LE(base, 80);
  bytes.writeBigUInt64LE(base, 88);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 96);
  bytes.writeBigUInt64LE(options.memorySize ?? BigInt(bytes.length), 104);
  bytes.writeBigUInt64LE(0x1000n, 112);
  bytes.set([0xa8, 0x0b, 0x80, 0xd2, 0x00, 0x00, 0x80, 0xd2, 0x01, 0x00, 0x00, 0xd4], 120);
  writeFileSync(path, bytes.subarray(0, options.truncate ?? bytes.length), { mode: 0o755 });
}
