// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { observeOperatorHost } from './host-observation.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Test-only source substitution enables the pre-train read-only composition. Production has no selector.
const producerRoot = process.env.P29_TEST_PRODUCER_ROOT ?? root;
const target = 'https://staging.example.invalid';
const machine = Buffer.from('0123456789abcdef0123456789abcdef\n');
const unit = Buffer.from('[Unit]\nDescription=fixture\n');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
let buildRoot;
let executable;

before(async () => {
  // Compile the checkout's actual binary test target. Its test-only entry owns
  // the local UID and socket; the production CLI remains root-only.
  buildRoot = await fs.mkdtemp(path.join(tmpdir(), 'p29-native-producer-'));
  const started = performance.now();
  const built = spawnSync(
    'cargo',
    [
      'test',
      '--locked',
      '--offline',
      '--bin',
      'nanohost',
      '--no-run',
      '--jobs',
      '2',
      '--message-format=json-render-diagnostics',
    ],
    {
      cwd: path.join(producerRoot, 'apps/nanohost'),
      encoding: 'utf8',
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: buildRoot,
        CARGO_PROFILE_TEST_DEBUG: '0',
        CARGO_INCREMENTAL: '0',
      },
    }
  );
  console.log(`P29 nanohost test build: ${Math.round(performance.now() - started)} ms`);
  if (built.error) throw built.error;
  assert.equal(built.status, 0, built.stderr);
  executable = built.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find(
      (item) =>
        item.reason === 'compiler-artifact' &&
        item.target.name === 'nanohost' &&
        item.profile.test &&
        item.executable
    )?.executable;
  assert.ok(executable, 'actual NanoHost test binary required');
});
after(async () => {
  if (buildRoot) await fs.rm(buildRoot, { recursive: true, force: true });
});

/** Independent accepted unit fixture; only its canonical digest leaves the real producer. */
function unitProperties() {
  const properties = Object.fromEntries(
    'Type NotifyAccess ExecStart ExecStop ExecStopPost User Group SupplementaryGroups DynamicUser NoNewPrivileges PrivateMounts PrivateTmp ProtectSystem ProtectHome InaccessiblePaths ReadOnlyPaths ReadWritePaths BindPaths BindReadOnlyPaths TemporaryFileSystem RootDirectory RootImage WorkingDirectory EnvironmentFiles LoadCredential LoadCredentialEncrypted PassEnvironment UnsetEnvironment Slice KillMode Restart RestartUSec RestartPreventExitStatus TimeoutStopUSec CapabilityBoundingSet AmbientCapabilities RestrictNamespaces RestrictAddressFamilies SystemCallFilter DevicePolicy DeviceAllow DropInPaths'
      .split(' ')
      .map((name) => [name, ''])
  );
  Object.assign(properties, {
    Type: 'simple',
    NotifyAccess: 'main',
    PrivateMounts: 'yes',
    TemporaryFileSystem: '/run:mode=0755',
    BindReadOnlyPaths: '-/run/systemd:/run/systemd:rbind -/run/dbus:/run/dbus:rbind',
    Slice: 'openkit-nanohost.slice',
    KillMode: 'control-group',
    Restart: 'always',
    RestartUSec: '5s',
    RestartPreventExitStatus: '78',
    TimeoutStopUSec: '30s',
  });
  const start = {
    argv: ['/usr/lib/openkit/nanohost'],
    ignoreErrors: false,
    path: '/usr/lib/openkit/nanohost',
  };
  const stop = {
    argv: [
      '/usr/bin/systemctl',
      'kill',
      '--signal=SIGKILL',
      '--kill-whom=all',
      'openkit-nanohost.slice',
    ],
    ignoreErrors: true,
    path: '/usr/bin/systemctl',
  };
  const canonical = {
    ...properties,
    ExecStart: JSON.stringify([start]),
    ExecStop: JSON.stringify([]),
    ExecStopPost: JSON.stringify([stop]),
  };
  const effectiveStateDigest = hash(
    JSON.stringify(
      Object.fromEntries(
        Object.keys(canonical)
          .sort()
          .map((key) => [key, canonical[key]])
      )
    )
  );
  const format = (command) =>
    `{ path=${command.path} ; argv[]=${command.argv.join(' ')} ; ignore_errors=${command.ignoreErrors ? 'yes' : 'no'} ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0 }`;
  Object.assign(properties, {
    ExecStart: format(start),
    ExecStop: '',
    ExecStopPost: format(stop),
    MainPID: 'FIXTURE_PID',
    ActiveState: 'active',
    SubState: 'running',
    NeedDaemonReload: 'no',
  });
  return {
    effectiveStateDigest,
    text: Object.entries(properties)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  };
}

/** The external-tool double routes only the fixed command to a fixture-owned native coordinator. */
async function fixture(t, mode) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'p29-native-host-'));
  const properties = unitProperties();
  await fs.writeFile(path.join(directory, 'machine-id'), machine);
  await fs.writeFile(path.join(directory, 'unit'), unit);
  await fs.writeFile(path.join(directory, 'systemd.txt'), properties.text);
  const child = spawn(
    executable,
    ['--ignored', '--exact', 'boundary_tests::p29_native_inspection::inspect'],
    {
      cwd: directory,
      env: { ...process.env, P29_FIXTURE_MODE: mode },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  const closed = once(child, 'close');
  let diagnostics = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      diagnostics += chunk.toString();
    });
  }
  t.after(async () => {
    child.stdin.end();
    // This session contains only our coordinator and its fixture Gateway child.
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }, 2000);
    try {
      // A missing entry, panic or bad response must not satisfy assert.rejects.
      assert.deepEqual(await closed, [0, null], diagnostics);
      const reply = JSON.parse(await fs.readFile(path.join(directory, 'reply.json'), 'utf8'));
      if (mode === 'reconnect') assert.equal(reply.reason, 'connection-unavailable');
      if (mode === 'replace') assert.equal(reply.reason, 'process-changed');
    } finally {
      clearTimeout(timer);
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
  let invocations = 0;
  const runOperator = async (selected, request) => {
    assert.equal(selected, target);
    assert.deepEqual(request.command, ['/usr/lib/openkit/nanohost', 'inspect']);
    invocations += 1;
    child.stdin.end(request.stdin);
    const [exitCode, signal] = await closed;
    return {
      exitCode,
      signal,
      timedOut: false,
      stdout: await fs.readFile(path.join(directory, 'reply.json')),
      stderr: Buffer.alloc(0),
    };
  };
  const runtimeTarget = {
    identityId: 'host-fixture',
    deploymentId: 'dep_0190f4c8-0000-7000-8000-000000000003',
    connectionGeneration: 8,
    physicalEpoch: 'hepoch_019af584-2222-7abc-8123-456789abcdef',
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
    observedAt: '2026-10-15T00:00:00Z',
  };
  const archiveAttribution = {
    archiveSha256: 'a'.repeat(64),
    sourceCommit: 'b'.repeat(40),
    tag: 'v0.1.0-rc.8',
    platform: 'linux/amd64',
    payloads: {
      nanohostSha256: hash(await fs.readFile(executable)),
      gatewaySha256: hash(await fs.readFile('/bin/sleep')),
      unitFileSha256: hash(unit),
    },
  };
  return {
    expected: {
      binding: { machineIdentityDigest: hash(machine) },
      archiveAttribution,
      effectiveStateDigest: properties.effectiveStateDigest,
    },
    io: {
      call: async () => structuredClone(runtimeTarget),
      runOperator,
    },
    invocations: () => invocations,
  };
}

test('joins actual P02 measured process images and normalized unit digest with the P29 consumer', async (t) => {
  const f = await fixture(t, 'observed');
  const result = await observeOperatorHost(target, f.expected, f.io);
  assert.deepEqual(result.archiveAttribution, f.expected.archiveAttribution);
  assert.equal(result.inspection.unit.effectiveStateDigest, f.expected.effectiveStateDigest);
  assert.equal(result.machineIdentityDigest, hash(machine));
  assert.equal(result.inspection.replacementDuringMeasurement, false);
  assert.equal(f.invocations(), 1);
});
for (const mode of ['reconnect', 'replace']) {
  test(`actual P02 ${mode} refusal stops the consumer without another invocation`, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(() => observeOperatorHost(target, f.expected, f.io));
    assert.equal(f.invocations(), 1);
  });
}
