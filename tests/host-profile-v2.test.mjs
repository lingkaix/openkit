// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertNanoHostElf, elfLibcRequirements } from '../scripts/lib/nanohost-elf.mjs';
import { parseNanoHostHostManifest } from '../scripts/release-preflight.mjs';
import { writeHostProfileFixture } from './support/host/fixture-runner.mjs';

// Ends a run that hangs. No verdict depends on how fast a run is: a process that must outlive its limit runs longer than this.
const hangLimitMs = 120_000;
const outlivesHangLimitSeconds = 600;

const profile = {
  schemaVersion: 2,
  profileId: 'openkit-nanohost-linux-v2',
  architectures: ['amd64', 'arm64'],
  requirements: [
    {
      id: 'platform',
      class: 'platform',
      probe: 'platform',
      predicate: { os: 'Linux' },
      timeoutSeconds: 5,
    },
  ],
  recommendation: {
    scope: 'combined-small-deployment',
    availableLogicalCpus: 2,
    availableMemoryBytes: 8589934592,
    availableStorageBytes: 32212254720,
    timeoutSeconds: 5,
  },
};

test('schema 2 admits capability entries and rejects unknown authority semantics', () => {
  assert.deepEqual(parseNanoHostHostManifest(JSON.stringify(profile)), profile);
  for (const change of [
    (p) => {
      p.schemaVersion = 1;
    },
    (p) => {
      p.architectures.push('riscv64');
    },
    (p) => {
      p.requirements[0].class = 'unknown';
    },
    (p) => {
      p.requirements[0].probe = 'echo pass';
    },
    (p) => {
      p.requirements[0].timeoutSeconds = 0;
    },
  ]) {
    const invalid = structuredClone(profile);
    change(invalid);
    assert.throws(() => parseNanoHostHostManifest(JSON.stringify(invalid)));
  }
});

test('bundled checker exercises capability verdicts, integrity, and bounded read-only observations', () => {
  const installer = readFileSync('apps/nanohost/deploy/install.sh', 'utf8');
  const code = installer.split("<<'HOST_CHECK_PY'\n")[1]?.split('\nHOST_CHECK_PY')[0];
  assert.ok(code, 'the base installer lacks the bundled --check-host implementation');
  const result = spawnSync(
    'python3',
    [
      '-B',
      '-c',
      `${code.split('# HOST_CHECK_MAIN')[0]}\n${readFileSync('tests/support/host/profile-check-fixture.py', 'utf8')}`,
    ],
    { encoding: 'utf8', timeout: 3 * hangLimitMs }
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /fixture-checks=pass/);
});

test('systemd unit inspection scopes diagnostics to OpenKit and preserves exit failures', () => {
  const installer = readFileSync('apps/nanohost/deploy/install.sh', 'utf8');
  const code = installer
    .split("<<'HOST_CHECK_PY'\n")[1]
    .split('\nHOST_CHECK_PY')[0]
    .split('# HOST_CHECK_MAIN')[0];
  const probe = `${code}
from types import SimpleNamespace
from unittest.mock import patch

# Verbatim A2 r30 diagnostics; only the external inspector and active-host facts are doubled.
a2 = '''Configuration file /usr/lib/systemd/system/unified-monitoring-agent_restarter.path is marked executable. Please remove executable permission bits. Proceeding anyway.
Configuration file /usr/lib/systemd/system/unified-monitoring-agent_restarter.service is marked executable. Please remove executable permission bits. Proceeding anyway.
Configuration file /usr/lib/systemd/system/unified-monitoring-agent_config_downloader.service is marked executable. Please remove executable permission bits. Proceeding anyway.
Configuration file /usr/lib/systemd/system/unified-monitoring-agent_config_downloader.timer is marked executable. Please remove executable permission bits. Proceeding anyway.'''
unrelated_key = "/etc/systemd/system/dnsmasq.service.d/override.conf:7: Unknown key name 'StartLimitIntervalSec' in section 'Service', ignoring."
absence = 'openkit-nanohost.service: Command /usr/lib/openkit/nanohost is not executable: No such file or directory'
executable = 'is marked executable. Please remove executable permission bits. Proceeding anyway.'
writable = 'is marked world-writable. Please remove world writability permission bits. Proceeding anyway.'
inaccessible = 'is marked world-inaccessible. This has no effect as configuration data is accessible via APIs without restrictions. Proceeding anyway.'
entry = json.loads(Path('apps/nanohost/deploy/host-manifest.json').read_bytes())['requirements']
entry = next(item for item in entry if item['probe'] == 'systemd')
unit = Path('apps/nanohost/deploy/openkit-nanohost.service').read_bytes()
warning = lambda path, message=executable: 'Configuration file ' + path + ' ' + message

with patch.object(Path, 'lstat', return_value=SimpleNamespace(st_mode=stat.S_IFDIR)), patch('__main__.read_regular', side_effect=lambda path: b'systemd' if str(path) == '/proc/1/comm' else unit):
    accepted = [
        (0, '', unrelated_key),
        (0, unrelated_key, ''),
        (0, '', ''),
        (0, '', a2),
        (1, '', unrelated_key + '\\n' + absence),
        (1, '', absence),
        (1, '', a2 + '\\n' + absence),
        (1, '', absence + '\\n' + a2),
        (0, '', warning('metrics.service')),
        (0, '', warning('/etc/systemd/system/metrics.service', 'has an unknown problem. Proceeding anyway.')),
        (0, '', warning('/etc/systemd/system/metrics.service') + ' Additional error.'),
    ] + [(0, '', warning('/etc/systemd/system/metrics.service', message)) for message in (executable, writable, inaccessible)]
    for status, output, errors in accepted:
        with patch('__main__.command_result', return_value=(status, output, errors)) as inspector:
            observed = observe(entry, Path('/bundle'), {})
            assert observed == {'active': True, 'unitParses': True, 'slice': 'openkit-nanohost.slice'}, (status, output, errors, observed)
            inspector.assert_called_once_with(['/usr/bin/systemd-analyze', 'verify', '--man=no', '--generators=no', '/bundle/openkit-nanohost.service'])
    failures = [
        (1, '', unrelated_key),
        (2, '', unrelated_key),
        (0, '', unrelated_key.replace('dnsmasq.service', 'openkit-nanohost.service')),
        (0, '', unrelated_key.replace('dnsmasq.service', 'openkit-nanohost.slice')),
        (0, '', unrelated_key + '\\nopenkit-nanohost.service: Service has no ExecStart= setting.'),
        (0, '', 'other.service: Failed to create openkit-nanohost.service/start: Unit is masked.'),
        (0, '', unrelated_key.replace('dnsmasq.service.d', 'openkit-.service.d')),
        (0, '', unrelated_key.replace('dnsmasq.service.d', 'openkit-.slice.d')),
        (0, '', unrelated_key.replace('dnsmasq.service.d', 'service.d')),
        (0, '', unrelated_key.replace('dnsmasq.service.d', 'slice.d')),
        (0, '', 'other.service: Invalid setting from /etc/systemd/system/service.d/default.conf'),
        (0, '', 'other.service: Invalid setting from /etc/systemd/system/slice.d/default.conf'),
        (0, warning('/etc/systemd/system/openkit.slice'), ''),
        (0, unrelated_key.replace('dnsmasq.service.d', 'openkit-.service.d'), ''),
        (0, unrelated_key.replace('dnsmasq.service.d', 'openkit-.slice.d'), ''),
        (0, 'other.service: Invalid setting from /etc/systemd/system/service.d/default.conf', ''),
        (0, '', warning('/etc/systemd/system/openkit.slice')),
        (0, '', unrelated_key.replace('dnsmasq.service', 'openkit.slice')),
        (0, '', warning('/bundle/openkit-nanohost.service')),
        (0, '', warning('/etc/systemd/system/openkit-nanohost.service', writable)),
        (0, '', warning('/etc/systemd/system/openkit-nanohost.slice')),
        (0, '', warning('/etc/systemd/system/openkit-nanohost.service.d/override.conf')),
        (0, '', warning('/etc/systemd/system/openkit-nanohost.slice.d/override.conf', writable)),
        (0, '', "/bundle/openkit-nanohost.service:10: Unknown key name 'Misspelled' in section 'Service', ignoring."),
        (1, '', "/bundle/openkit-nanohost.service:4: Invalid section header '[Service'"),
        (1, '', 'openkit-nanohost.service: Failed to create openkit-nanohost.service/start: Unit openkit-nanohost.slice not found.'),
        (1, '', 'openkit-nanohost.service: Failed to create openkit-nanohost.service/start: Unit openkit-nanohosts.slice not found.'),
        (1, '', 'openkit-nanohost.service: Failed to create openkit-nanohost.service/start: Unit network-online.target is masked.'),
        (0, 'Unexpected inspector output', ''),
        (1, '', ''),
        (1, '', absence + '\\n' + absence),
        (2, '', absence),
    ]
    for status, output, errors in failures:
        for prefix in ('', a2 + '\\n'):
            with patch('__main__.command_result', return_value=(status, output, prefix + errors)):
                observed = observe(entry, Path('/bundle'), {})
                assert observed['unitParses'] is False, (status, output, prefix + errors, observed)
    for errors in ('Failed to read /bundle/openkit-nanohost.service: Permission denied', "Failed to open configuration file '/bundle/openkit-nanohost.service': Input/output error", "systemd-analyze: unrecognized option '--generators=no'"):
        for prefix in ('', a2 + '\\n'):
            with patch('__main__.command_result', return_value=(1, '', prefix + errors)):
                try:
                    observe(entry, Path('/bundle'), {})
                except ValueError as error:
                    assert str(error) == 'unit inspection unavailable', error
                else:
                    raise AssertionError('unavailable inspection was admitted: ' + errors)
print('unit-inspection-checks=pass')
`;
  const result = spawnSync('python3', ['-I', '-B', '-c', probe], {
    encoding: 'utf8',
    timeout: hangLimitMs,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, 'unit-inspection-checks=pass\n');
});

test('shell boundary frames failed and stalled interpreter startup as one bounded terminal result', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-interpreter-boundary-'));
  try {
    const source = readFileSync('apps/nanohost/deploy/install.sh', 'utf8');
    const boundary = source.slice(
      source.indexOf('host_check() {'),
      source.indexOf('\ncase "$' + '{1-}" in\n  --check-host)')
    );
    const interpreter = join(root, 'interpreter');
    const timer = join(root, 'timeout');
    const nativeTimeout = process.platform === 'linux' && existsSync('/usr/bin/timeout');
    // A contained timer double applies the limit on macOS; Linux uses GNU timeout.
    writeFileSync(
      timer,
      `#!${process.execPath}
const {spawn} = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] !== '-s' || args[1] !== 'KILL') process.exit(96);
const child = spawn(args[3], args.slice(4), {stdio: 'inherit', detached: true});
const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} process.exit(137); }, Number(args[2]) * 1000);
child.on('error', () => { clearTimeout(timer); process.exit(127); });
child.on('exit', code => { clearTimeout(timer); process.exit(code ?? 137); });
`
    );
    chmodSync(timer, 0o755);
    const isolated = boundary
      .replaceAll('/usr/bin/timeout', nativeTimeout ? '/usr/bin/timeout' : timer)
      .replaceAll('/usr/bin/python3', interpreter)
      .replace('python3 -I -B -', `${interpreter} -I -B -`);
    // Only the stalled interpreter meets a short limit: it never ends by itself before the hang limit.
    const stalled = `exec sleep ${outlivesHangLimitSeconds}`;
    const shortLimit = isolated.replace('-s KILL 240 ', '-s KILL 0.1 ');
    assert.notEqual(shortLimit, isolated, 'the installer lacks the limit of the whole check');
    for (const behavior of [
      'printf startup-junk; exit 127',
      'printf startup-junk; exit 0',
      stalled,
      null,
    ]) {
      if (behavior === null) rmSync(interpreter);
      else {
        writeFileSync(interpreter, `#!/bin/sh\n${behavior}\n`);
        chmodSync(interpreter, 0o755);
      }
      for (const mode of ['', '--verify-profile', '--installation-check']) {
        const result = spawnSync(
          '/bin/sh',
          ['-c', `set -eu\n${behavior === stalled ? shortLimit : isolated}\nhost_check ${mode}`],
          {
            encoding: 'utf8',
            timeout: hangLimitMs,
          }
        );
        assert.equal(result.status, 1, `${behavior}: ${result.stdout}${result.stderr}`);
        if (mode) assert.equal(result.stdout, '');
        else {
          const terminal = JSON.parse(result.stdout);
          assert.equal(result.stdout, `${JSON.stringify(terminal)}\n`);
          assert.equal(terminal.hardVerdict, 'cannot-check');
          assert.equal(terminal.profileId, null);
          assert.deepEqual(terminal.requirements, []);
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shell collection finishes when the timer returns but interpreter stdout stays open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-surviving-interpreter-'));
  const source = readFileSync('apps/nanohost/deploy/install.sh', 'utf8');
  const boundary = source.slice(
    source.indexOf('host_check() {'),
    source.indexOf('\ncase "$' + '{1-}" in\n  --check-host)')
  );
  const interpreter = join(root, 'interpreter');
  const timer = join(root, 'timeout');
  const ready = join(root, 'ready.json');
  const returned = join(root, 'timer-returned');
  let shell;
  let survivor;
  try {
    // Escape the timer's group to model a surviving interpreter without inducing unkillable I/O.
    writeFileSync(
      interpreter,
      `#!/usr/bin/python3
import json,os,stat,time
try: os.setsid()
except PermissionError: pass
with open(${JSON.stringify(ready)}, 'w') as ready:
    json.dump({'pid': os.getpid(), 'pipe': stat.S_ISFIFO(os.fstat(1).st_mode)}, ready)
time.sleep(${outlivesHangLimitSeconds})
`
    );
    chmodSync(interpreter, 0o755);
    writeFileSync(
      timer,
      `#!${process.execPath}
const {spawn} = require('node:child_process');
const {existsSync,readFileSync,writeFileSync} = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== '-s' || args[1] !== 'KILL' || args[2] !== '240') process.exit(96);
const child = spawn(args[3], args.slice(4), {stdio: 'inherit', detached: true});
const poll = setInterval(() => {
  if (!existsSync(${JSON.stringify(ready)})) return;
  let observed;
  try { observed = JSON.parse(readFileSync(${JSON.stringify(ready)})); } catch { return; }
  // Kill the collector, but model interpreter SIGKILL not having completed on the old boundary.
  if (child.pid !== observed.pid) process.kill(-child.pid, 'SIGKILL');
  clearInterval(poll);
  writeFileSync(${JSON.stringify(returned)}, 'returned');
  process.exit(137);
}, 5);
setTimeout(() => process.exit(98), ${hangLimitMs});
`
    );
    chmodSync(timer, 0o755);
    const isolated = boundary
      .replaceAll('/usr/bin/timeout', timer)
      .replaceAll('/usr/bin/python3', interpreter);
    shell = spawn('/bin/sh', ['-c', `set -eu\n${isolated}\nhost_check`], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    const firstLine = await new Promise((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error('terminal JSON blocked on surviving interpreter stdout')),
        hangLimitMs
      );
      shell.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('\n')) {
          clearTimeout(deadline);
          resolve(stdout.split('\n')[0]);
        }
      });
      shell.on('error', (error) => {
        clearTimeout(deadline);
        reject(error);
      });
    });
    const observed = JSON.parse(readFileSync(ready));
    survivor = observed.pid;
    assert.equal(observed.pipe, true, 'interpreter must retain its stdout pipe');
    assert.equal(readFileSync(returned, 'utf8'), 'returned', 'timer must already have returned');
    // The line came while the interpreter still ran and held its stdout.
    process.kill(survivor, 0);
    const terminal = JSON.parse(firstLine);
    assert.equal(terminal.hardVerdict, 'cannot-check');
    assert.equal(terminal.profileId, null);
    const exit = await new Promise((resolve) => {
      if (shell.exitCode !== null) resolve(shell.exitCode);
      else shell.on('exit', resolve);
    });
    assert.equal(exit, 1);
    assert.equal(stdout, `${JSON.stringify(terminal)}\n`, 'exactly one terminal object');
    assert.deepEqual(readdirSync(root).sort(), [
      'interpreter',
      'ready.json',
      'timeout',
      'timer-returned',
    ]);
  } finally {
    if (!survivor && existsSync(ready)) survivor = JSON.parse(readFileSync(ready)).pid;
    if (survivor) {
      try {
        process.kill(survivor, 'SIGKILL');
      } catch {}
    }
    shell?.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
});

test('a timed-out unreaped probe cannot hold the terminal stdout pipe open', async () => {
  const source = readFileSync('apps/nanohost/deploy/install.sh', 'utf8');
  const code = source
    .split("<<'HOST_CHECK_PY'\n")[1]
    .split('\nHOST_CHECK_PY')[0]
    .split('# HOST_CHECK_MAIN')[0];
  const probe = `${code}
from unittest.mock import patch
with patch('os.killpg') as kill, patch('os.kill'):
    result = bounded(lambda: time.sleep(${outlivesHangLimitSeconds}), 0.02)
print(kill.call_args[0][0], file=sys.stderr)
assert result == {'error': 'timeout'}, result
print(compact(result))
`;
  // Suppressed kill models a child not immediately terminable; all effects are attempt-local.
  const checker = spawn('python3', ['-B', '-c', probe], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: hangLimitMs,
    killSignal: 'SIGKILL',
  });
  let stdout = '';
  let stderr = '';
  checker.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  checker.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let survivor;
  try {
    // 'close' needs the end of both pipes, so a probe that kept one open would delay it past the hang limit.
    const status = await new Promise((resolve, reject) => {
      const hung = setTimeout(
        () => reject(new Error(`a surviving probe holds the output pipes open: ${stderr}`)),
        hangLimitMs
      );
      checker.on('close', (code) => {
        clearTimeout(hung);
        resolve(code);
      });
    });
    survivor = Number(stderr);
    assert.equal(status, 0, stderr);
    assert.equal(stdout, '{"error":"timeout"}\n');
    process.kill(survivor, 0);
  } finally {
    survivor ??= Number.parseInt(stderr, 10);
    if (survivor > 1) {
      try {
        process.kill(survivor, 'SIGKILL');
      } catch {}
    }
    checker.stdout.destroy();
    checker.stderr.destroy();
  }
});

test('installer verifies its bundle once per mode without an unbounded shell checksum prepass', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-single-bundle-check-'));
  try {
    writeHostProfileFixture(root, readFileSync('apps/nanohost/deploy/host-manifest.json'));
    const bundle = join(root, 'bundle');
    const installer = join(bundle, 'install.sh');
    const counter = join(root, 'bundle-verifications');
    const unboundedMarker = join(root, 'unbounded-shell-check');
    const fakeBin = join(root, 'fake-bin');
    mkdirSync(fakeBin);
    for (const name of ['awk', 'sha256sum', 'python3']) {
      const path = join(fakeBin, name);
      writeFileSync(
        path,
        '#!/bin/sh\nprintf called >"$OPENKIT_TEST_UNBOUNDED_CHECK_MARKER"\nexit 97\n'
      );
      chmodSync(path, 0o755);
    }
    const timer = join(fakeBin, 'timeout');
    // This suite proves bundle-load count, not GNU timeout; the spawn deadline contains this double.
    writeFileSync(
      timer,
      '#!/bin/sh\n[ "$1:$2:$3" = "-s:KILL:240" ] || exit 96\nshift 3\nexec "$@"\n'
    );
    chmodSync(timer, 0o755);
    // Count actual verifier entries in the child, and keep host effects unavailable in every mode.
    const source = readFileSync(installer, 'utf8');
    const instrumented = source
      .replace('/usr/bin/timeout', process.platform === 'linux' ? '/usr/bin/timeout' : timer)
      .replace(
        "    sums = read_regular(root / 'SHA256SUMS').decode()",
        "    with (root.parent / 'bundle-verifications').open('a') as visits:\n        visits.write('verified\\n')\n    sums = read_regular(root / 'SHA256SUMS').decode()"
      )
      .replace(
        '    result = check(root)',
        '    result = check(root, lambda *_: None, lambda _: {})'
      )
      // A bundle read that blocks must reach the hang limit of this test, not the shorter limit of its probe.
      .replaceAll(
        'bounded(lambda: load_bundle(root), 30)',
        'bounded(lambda: load_bundle(root), 600)'
      );
    assert.notEqual(instrumented, source, 'fixture must instrument the actual verifier');
    assert.match(
      instrumented,
      /load_bundle\(root\), 600\)/,
      'the bundle read lacks its known limit'
    );
    writeFileSync(installer, instrumented);
    const release = JSON.parse(readFileSync(join(bundle, 'MANIFEST.json')));
    writeFileSync(
      join(bundle, 'SHA256SUMS'),
      release.files
        .filter((name) => name !== 'SHA256SUMS')
        .map(
          (name) =>
            `${createHash('sha256')
              .update(readFileSync(join(bundle, name)))
              .digest('hex')}  ${name}\n`
        )
        .join('')
    );
    const archive = spawnSync(
      'python3',
      [
        '-I',
        '-B',
        '-c',
        'import pathlib,sys,tarfile,json; root=pathlib.Path(sys.argv[1]); files=json.loads((root/"MANIFEST.json").read_text())["files"]; archive=tarfile.open(root.parent/"openkit-nanohost-v0.1.0-rc.1-linux-arm64.tar.gz","w:gz"); [archive.add(root/name,arcname="openkit-nanohost-v0.1.0-rc.1-linux-arm64/"+name) for name in files]; archive.close()',
        bundle,
      ],
      { encoding: 'utf8', timeout: hangLimitMs }
    );
    assert.equal(archive.status, 0, archive.stderr);
    for (const mode of [
      { label: 'staging', args: [], destdir: 'relative', error: /destdir=invalid/ },
      { label: 'host check', args: ['--check-host'], error: null },
      { label: 'disposition check', args: ['--check'], error: /host-prerequisites=cannot-check/ },
      { label: 'live installation', args: [], error: /host-prerequisites=cannot-check/ },
    ]) {
      rmSync(counter, { force: true });
      const result = spawnSync('/bin/sh', [installer, ...mode.args], {
        encoding: 'utf8',
        timeout: hangLimitMs,
        env: {
          ...process.env,
          DESTDIR: mode.destdir ?? '',
          PATH: `${fakeBin}:${process.env.PATH}`,
          OPENKIT_TEST_UNBOUNDED_CHECK_MARKER: unboundedMarker,
        },
      });
      assert.equal(
        existsSync(unboundedMarker),
        false,
        `${mode.label} used the unbounded shell checksum path`
      );
      assert.equal(result.status, 1, `${mode.label}: ${result.stdout}${result.stderr}`);
      if (mode.error) assert.match(result.stderr, mode.error);
      if (mode.args[0] === '--check-host') {
        const resultObject = JSON.parse(result.stdout);
        assert.equal(result.stdout, `${JSON.stringify(resultObject)}\n`);
        assert.equal(resultObject.hardVerdict, 'cannot-check');
      } else assert.equal(result.stdout, 'package=pass\n');
      assert.equal(
        readFileSync(counter, 'utf8'),
        'verified\n',
        `${mode.label} repeated bundle verification`
      );
    }
    rmSync(join(bundle, 'SHA256SUMS'));
    assert.equal(spawnSync('mkfifo', [join(bundle, 'SHA256SUMS')]).status, 0);
    const refused = spawnSync('/bin/sh', [installer], {
      encoding: 'utf8',
      timeout: hangLimitMs,
      env: {
        ...process.env,
        DESTDIR: join(root, 'stage'),
        PATH: `${fakeBin}:${process.env.PATH}`,
        OPENKIT_TEST_UNBOUNDED_CHECK_MARKER: unboundedMarker,
      },
    });
    assert.equal(
      refused.status,
      1,
      `FIFO checksum input must fail without hanging: ${refused.stderr}`
    );
    assert.equal(
      existsSync(join(root, 'stage')),
      false,
      'invalid bundle wrote a staging destination'
    );
    assert.equal(
      existsSync(unboundedMarker),
      false,
      'FIFO input reached the shell checksum prepass'
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('packaging and the bundled checker derive identical libc needs from both target ELF layouts', () => {
  const bytes = Buffer.alloc(1024);
  Buffer.from([127, 69, 76, 70, 2, 1, 1]).copy(bytes);
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(183, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(0x400120n, 24);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(3, 56);
  for (const [index, type, offset, size] of [
    [0, 1, 0, 1024],
    [1, 2, 256, 80],
    [2, 3, 240, 16],
  ]) {
    const row = 64 + index * 56;
    bytes.writeUInt32LE(type, row);
    bytes.writeUInt32LE(5, row + 4);
    bytes.writeBigUInt64LE(BigInt(offset), row + 8);
    bytes.writeBigUInt64LE(0x400000n + BigInt(offset), row + 16);
    bytes.writeBigUInt64LE(BigInt(size), row + 32);
    bytes.writeBigUInt64LE(BigInt(size), row + 40);
    bytes.writeBigUInt64LE(1n, row + 48);
  }
  Buffer.from('/lib/ld-test.so\0').copy(bytes, 240);
  const names = ['GLIBC_2.9', 'GLIBC_2.38', 'GLIBC_ABI_DT_RELR'];
  const strings = Buffer.from(`${names.join('\0')}\0`);
  strings.copy(bytes, 384);
  for (const [index, tag, value] of [
    [0, 5n, 0x400180n],
    [1, 10n, BigInt(strings.length)],
    [2, 0x6ffffffen, 0x400200n],
    [3, 0x6fffffffn, 1n],
  ]) {
    bytes.writeBigUInt64LE(tag, 256 + index * 16);
    bytes.writeBigUInt64LE(value, 264 + index * 16);
  }
  bytes.writeUInt16LE(1, 512);
  bytes.writeUInt16LE(names.length, 514);
  bytes.writeUInt32LE(16, 520);
  let nameOffset = 0;
  for (let index = 0; index < names.length; index += 1) {
    bytes.writeUInt32LE(nameOffset, 536 + index * 16);
    bytes.writeUInt32LE(index + 1 < names.length ? 16 : 0, 540 + index * 16);
    nameOffset += names[index].length + 1;
  }
  assertNanoHostElf(bytes, 'linux/arm64', 'fixture');
  const expected = { interpreter: '/lib/ld-test.so', symbols: names.sort(), maximumGlibc: '2.38' };
  assert.deepEqual(elfLibcRequirements(bytes), expected);
  const installer = readFileSync('apps/nanohost/deploy/install.sh', 'utf8');
  const code = installer
    .split("<<'HOST_CHECK_PY'\n")[1]
    .split('\nHOST_CHECK_PY')[0]
    .split('# HOST_CHECK_MAIN')[0];
  const root = mkdtempSync(join(tmpdir(), 'openkit-libc-needs-'));
  try {
    for (const [architecture, machine] of [
      ['arm64', 183],
      ['amd64', 62],
    ]) {
      bytes.writeUInt16LE(machine, 18);
      assert.doesNotThrow(() => assertNanoHostElf(bytes, `linux/${architecture}`, 'fixture'));
      assert.throws(
        () =>
          assertNanoHostElf(
            bytes,
            `linux/${architecture === 'amd64' ? 'arm64' : 'amd64'}`,
            'fixture'
          ),
        /ELF64/
      );
      const path = join(root, architecture);
      writeFileSync(path, bytes);
      const parsed = spawnSync(
        'python3',
        [
          '-I',
          '-B',
          '-c',
          `${code}\nprint(compact(elf_requirements(Path(sys.argv[1]), sys.argv[2])))`,
          path,
          architecture,
        ],
        { encoding: 'utf8' }
      );
      assert.equal(parsed.status, 0, parsed.stderr);
      assert.deepEqual(JSON.parse(parsed.stdout), expected);
    }
    bytes.writeUInt32LE(0, 540);
    assert.throws(() => elfLibcRequirements(bytes), /chain/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('host check names a missing adjacent archive on stderr without changing its JSON contract', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-missing-archive-reason-'));
  try {
    writeHostProfileFixture(root, readFileSync('apps/nanohost/deploy/host-manifest.json'));
    const bundle = join(root, 'bundle');
    const installer = join(bundle, 'install.sh');
    const archiveName = 'openkit-nanohost-v0.1.0-rc.1-linux-arm64.tar.gz';
    const archivePath = join(root, archiveName);
    const fakeBin = join(root, 'fake-bin');
    mkdirSync(fakeBin);
    const timer = join(fakeBin, 'timeout');
    writeFileSync(
      timer,
      '#!/bin/sh\n[ "$1:$2:$3" = "-s:KILL:240" ] || exit 96\nshift 3\nexec "$@"\n'
    );
    chmodSync(timer, 0o755);

    // Supply deterministic passing host facts so only the adjacent archive decides the verdict.
    const passingFacts = JSON.stringify({
      platform: { os: 'Linux', architecture: 'aarch64' },
      systemd: { active: true, unitParses: true, slice: 'openkit-nanohost.slice' },
      'service-principal': { user: 'root', capabilities: ['CAP_SYS_ADMIN', 'CAP_NET_ADMIN'] },
      'cgroup-v2': { filesystem: 'cgroup2fs' },
      namespaces: { names: ['mnt', 'net'] },
      seccomp: { supported: true },
      executable: { regularNonSymlink: true, executable: true },
      'docker-version': { version: 'Docker version 28.0.4, build abcdef1' },
      'git-version': { version: 'git version 2.55.0' },
      resolver: { regularNonSymlink: true, usableNameserver: true, nameservers: ['1.1.1.1'] },
      libc: { requiredSymbols: [], loaders: [], compatible: true },
      ancestors: { ancestors: [{ path: '/', directory: true, uid: 0, mode: 493 }] },
    });
    const passingCapacity = JSON.stringify({
      availableLogicalCpus: 4,
      availableMemoryBytes: 16 * 1024 ** 3,
      availableStorageBytes: 60 * 1024 ** 3,
    });
    const source = readFileSync(installer, 'utf8');
    const instrumented = source
      .replace('/usr/bin/timeout', process.platform === 'linux' ? '/usr/bin/timeout' : timer)
      .replace(
        "    data = read_regular(Path('/etc/machine-id'), 4096)",
        "    data = b'0123456789abcdef0123456789abcdef\\n'"
      )
      .replace(
        '    result = check(root)',
        `    result = check(root, lambda entry, *_: json.loads(${JSON.stringify(passingFacts)})[entry['probe']], lambda _: json.loads(${JSON.stringify(passingCapacity)}))`
      );
    assert.notEqual(instrumented, source, 'fixture must instrument install.sh');
    writeFileSync(installer, instrumented);

    const release = JSON.parse(readFileSync(join(bundle, 'MANIFEST.json')));
    writeFileSync(
      join(bundle, 'SHA256SUMS'),
      release.files
        .filter((name) => name !== 'SHA256SUMS')
        .map(
          (name) =>
            `${createHash('sha256')
              .update(readFileSync(join(bundle, name)))
              .digest('hex')}  ${name}\n`
        )
        .join('')
    );
    const buildArchive = spawnSync(
      'python3',
      [
        '-I',
        '-B',
        '-c',
        'import pathlib,sys,tarfile,json; root=pathlib.Path(sys.argv[1]); files=json.loads((root/"MANIFEST.json").read_text())["files"]; archive=tarfile.open(root.parent/"openkit-nanohost-v0.1.0-rc.1-linux-arm64.tar.gz","w:gz"); [archive.add(root/name,arcname="openkit-nanohost-v0.1.0-rc.1-linux-arm64/"+name) for name in files]; archive.close()',
        bundle,
      ],
      { encoding: 'utf8', timeout: hangLimitMs }
    );
    assert.equal(buildArchive.status, 0, buildArchive.stderr);

    // 1. With the adjacent archive present, --check-host passes with clean stderr.
    const present = spawnSync('/bin/sh', [installer, '--check-host'], {
      encoding: 'utf8',
      timeout: hangLimitMs,
    });
    assert.equal(present.status, 0, present.stdout + present.stderr);
    assert.equal(present.stderr, '');
    const presentJson = JSON.parse(present.stdout);
    assert.equal(present.stdout, `${JSON.stringify(presentJson)}\n`);
    assert.equal(presentJson.hardVerdict, 'requirements-met');

    // 2. Without the adjacent archive, --check-host keeps its 11-key JSON and explains why on stderr.
    rmSync(archivePath);
    const missing = spawnSync('/bin/sh', [installer, '--check-host'], {
      encoding: 'utf8',
      timeout: hangLimitMs,
    });
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    const missingJson = JSON.parse(missing.stdout);
    assert.equal(missing.stdout, `${JSON.stringify(missingJson)}\n`);
    assert.deepEqual(Object.keys(missingJson), [
      'schemaVersion',
      'profileId',
      'profileDigest',
      'productCommit',
      'archiveSha256',
      'machineIdentityDigest',
      'machineObservationDigest',
      'checkedAt',
      'hardVerdict',
      'recommendationObservation',
      'requirements',
    ]);
    assert.equal(missingJson.hardVerdict, 'cannot-check');
    assert.equal(missingJson.archiveSha256, null);
    assert.ok(
      missingJson.requirements.every((item) => item.outcome === 'met'),
      'all host requirements must remain met when only the archive is missing'
    );
    assert.match(missing.stderr, /archive-missing=/);
    assert.match(missing.stderr, new RegExp(archiveName.replaceAll('.', '\\.')));
    assert.match(missing.stderr, /beside the extracted directory/);

    // 3. Installation check (--check) also prints the missing-archive reason on stderr.
    const installCheck = spawnSync('/bin/sh', [installer, '--check'], {
      encoding: 'utf8',
      timeout: hangLimitMs,
    });
    assert.equal(installCheck.status, 1, installCheck.stdout + installCheck.stderr);
    assert.equal(installCheck.stdout, 'package=pass\n');
    assert.match(installCheck.stderr, /archive-missing=/);
    assert.match(installCheck.stderr, new RegExp(archiveName.replaceAll('.', '\\.')));
    assert.match(installCheck.stderr, /host-prerequisites=cannot-check/);

    // 4. A present but corrupted archive must not be mislabeled as missing.
    writeFileSync(archivePath, 'not a gzip archive\n');
    const corrupt = spawnSync('/bin/sh', [installer, '--check-host'], {
      encoding: 'utf8',
      timeout: hangLimitMs,
    });
    assert.equal(corrupt.status, 1, corrupt.stdout + corrupt.stderr);
    assert.equal(JSON.parse(corrupt.stdout).hardVerdict, 'cannot-check');
    assert.doesNotMatch(corrupt.stderr, /archive-missing=/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
