// openkit-test-platform: posix
// No real network: pinned Linux/x64 clients and a private POSIX helper alias.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { downloadNativeClientTools } from '../scripts/download-native-client-tools.mjs';
import { verifyToolDownload } from '../scripts/install-security-tools.mjs';
import { prepareNativeCredentialHelper } from './support/native-credential-helper.mjs';

const pins = {
  aws: {
    version: '2.44.7',
    url: 'https://awscli.amazonaws.com/awscli-exe-linux-x86_64-2.44.7.zip',
    sha256: '814ff4b326b77832924082ce5b23a562795d56972db977a6fe0a64ff683c7129',
    filename: 'aws.zip',
    publishedAt: '2026-12-22T19:40:11Z',
  },
  docker: {
    version: '5:29.10.2-1~debian.13~trixie',
    url: 'https://download.docker.com/linux/debian/dists/trixie/pool/stable/amd64/docker-ce-cli_29.10.2-1~debian.13~trixie_amd64.deb',
    sha256: '30db99b3dd3b948e9c18749307fdcaf55724c26f5b7a6a7a029dc0eb1ec95f67',
    filename: 'docker-cli.deb',
    publishedAt: '2026-12-11T11:32:33Z',
  },
  kubectl: {
    version: 'v1.38.0',
    url: 'https://dl.k8s.io/release/v1.38.0/bin/linux/amd64/kubectl',
    sha256: '1926169e7cc6b4db41157ea544fb523ef2bf610602d2685839e5628fea9c6cdd',
    filename: 'kubectl',
    publishedAt: '2026-12-16T16:25:21Z',
  },
  openssh: {
    version: '1:10.0p1-7+deb13u4',
    url: 'https://deb.debian.org/debian/pool/main/o/openssh/openssh-client_10.0p1-7+deb13u4_amd64.deb',
    sha256: '8fff343654f86c3b3266f94cd338c7b4da2e386da029327815118ea00bce03b9',
    filename: 'openssh-client.deb',
    publishedAt: '2026-05-06T19:04:38Z',
  },
};

test('four official suppliers are literal, version-bound and linux/amd64-only', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../scripts/native-client-tools.json', import.meta.url), 'utf8')
  );
  assert.equal(manifest.platform, 'linux');
  assert.equal(manifest.architecture, 'amd64');
  assert.deepEqual(Object.keys(manifest.tools).sort(), Object.keys(pins).sort());
  // Selection-time cutoff, not a fake installer mode or a newly eligible version mid-batch.
  const selectedAt = Date.parse('2026-12-26T19:08:00Z');
  for (const [name, pin] of Object.entries(manifest.tools)) {
    assert.deepEqual(pin, pins[name]);
    const { publishedAt } = pin;
    assert.ok(
      Number.isFinite(Date.parse(publishedAt)),
      `${name} needs recorded publication/asset date`
    );
    assert.ok(
      Date.parse(publishedAt) <= selectedAt - 72 * 60 * 60 * 1000,
      `${name} violates the three-day selection rule`
    );
    assert.equal(new URL(pin.url).protocol, 'https:');
    assert.match(pin.sha256, /^[a-f0-9]{64}$/u);
    assert.doesNotMatch(pin.url, /(?:latest|nightly|canary|\{[^}]*\})/iu);
    assert.doesNotMatch(pin.filename, /[/\\]|^\.{1,2}$/u);
  }
});

test('the existing byte verifier accepts exact bytes and refuses corrupt or malformed checksums', () => {
  const bytes = Buffer.from('bounded synthetic verifier input, not an official archive');
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.doesNotThrow(() => verifyToolDownload(bytes, digest));
  assert.throws(
    () => verifyToolDownload(Buffer.concat([bytes, Buffer.from('changed')]), digest),
    /checksum/iu
  );
  for (const invalid of [
    undefined,
    '',
    'sha256:' + digest,
    digest.toUpperCase(),
    '0'.repeat(63),
    'z'.repeat(64),
  ])
    assert.throws(() => verifyToolDownload(bytes, invalid), /checksum/iu);
});

test('corrupt supplier bytes fail closed before any archive/binary file is written', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-native-supply-corrupt-'));
  let fetched = 0;
  const timeoutDurations = [];
  const actualTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    timeoutDurations.push(milliseconds);
    return actualTimeout(milliseconds);
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    fetched++;
    assert.ok(Object.values(pins).some((pin) => pin.url === String(url)));
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        Uint8Array.from(Buffer.from('not any pinned official archive')).buffer,
    };
  });
  try {
    await assert.rejects(
      downloadNativeClientTools({ directory, architecture: 'x64' }),
      /checksum/iu
    );
    assert.equal(fetched, 1, 'do not continue supply or retry a checksum failure');
    assert.deepEqual(timeoutDurations, [60000]);
    assert.deepEqual(
      readdirSync(directory),
      [],
      'unverified bytes must not reach a later CLI/extraction phase'
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('bad HTTP status refuses without consuming a body or writing files', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-native-supply-http-'));
  let bodies = 0;
  let fetched = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetched++;
    return {
      ok: false,
      status: 503,
      arrayBuffer: async () => {
        bodies++;
        throw Error('error response is not an archive');
      },
    };
  });
  try {
    await assert.rejects(downloadNativeClientTools({ directory, architecture: 'x64' }));
    assert.equal(fetched, 1);
    assert.equal(bodies, 0);
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('unsupported architecture is refused before fetch or content write', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-native-supply-arch-'));
  let fetched = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetched++;
    throw Error('must not fetch');
  });
  try {
    for (const architecture of ['arm64', 'ia32', 'amd64', 'unknown'])
      await assert.rejects(
        downloadNativeClientTools({ directory, architecture }),
        /unsupported|architecture|platform/iu
      );
    assert.equal(fetched, 0);
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('default architecture follows the real current Node architecture, never a host fallback', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-native-supply-current-'));
  let fetched = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetched++;
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  });
  try {
    await assert.rejects(downloadNativeClientTools({ directory }));
    assert.equal(fetched, process.platform === 'linux' && process.arch === 'x64' ? 1 : 0);
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('normal worker setup exposes only the repo-built canonical helper before worker clocks without stdout pollution', () => {
  const setup = readFileSync(
    new URL('../apps/nanocore/vitest-worker-setup.mjs', import.meta.url),
    'utf8'
  );
  assert.match(
    setup,
    /\['exec', 'turbo', 'run', 'build', '--filter=@openkit\/worker-shim', '--output-logs=errors-only'\]/u
  );
  assert.match(setup, /stdio:\s*\['ignore',\s*2,\s*2\]/u);
  assert.doesNotMatch(setup, /(?:console\.log|process\.stdout\.write)\s*\(/u);
  assert.match(
    setup,
    /cli:\s*join\(appRoot,\s*['"]\.\.\/\.\.\/packages\/worker-shim\/dist\/credential-helper-cli\.js['"]\)/u
  );
  const root = mkdtempSync(join(tmpdir(), 'native-canonical-helper-'));
  const previous = process.env.PATH;
  const cli = fileURLToPath(
    new URL('../packages/worker-shim/dist/credential-helper-cli.js', import.meta.url)
  );
  try {
    // Vitest starts its workers after global setup resolves. Inspect the environment they inherit.
    const prepared = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
      import assert from 'node:assert/strict';
      import { accessSync, constants, readlinkSync } from 'node:fs';
      import { delimiter, join } from 'node:path';
      import setup from './apps/nanocore/vitest-worker-setup.mjs';
      await setup();
      const bin = process.env.PATH.split(delimiter)[0];
      assert.equal(bin, join(process.env.TMPDIR, 'nanocore-worker', 'bin'));
      const alias = join(bin, 'docker-credential-openkit');
      assert.equal(readlinkSync(alias), ${JSON.stringify(cli)});
      accessSync(alias, constants.X_OK);
    `,
      ],
      { encoding: 'utf8', env: { ...process.env, TMPDIR: root }, timeout: 180000 }
    );
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(prepared.stdout, '');
    for (const entry of [
      'index.js',
      'storage/storage-worker-entry.bundle.mjs',
      'storage/file-worker-entry.bundle.mjs',
    ]) {
      const shipped = readFileSync(join('apps/nanocore/dist', entry));
      const worker = readFileSync(join(root, 'nanocore-worker/dist', entry));
      assert.ok(worker.equals(shipped), `workers must use the shipped ${entry}`);
    }
    prepareNativeCredentialHelper({ root, cli });
    const bin = join(root, 'bin');
    assert.equal(readlinkSync(join(bin, 'docker-credential-openkit')), cli);
    assert.equal(process.env.PATH, `${bin}${delimiter}${previous ?? ''}`);
    const fixture = readFileSync(
      new URL('./support/native-credential-helper.mjs', import.meta.url),
      'utf8'
    );
    assert.doesNotMatch(fixture, /(?:console\.log|process\.stdout\.write)\s*\(/u);
    assert.doesNotMatch(fixture, /['"]\/usr\/(?:local\/)?bin\/docker-credential-openkit['"]/u);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('downloader reuses the original verifier and contains no extraction/execution or mutable pin overrides', () => {
  const source = readFileSync(
    new URL('../scripts/download-native-client-tools.mjs', import.meta.url),
    'utf8'
  );
  assert.match(
    source,
    /import\s*\{\s*verifyToolDownload\s*\}\s*from\s*['"]\.\/install-security-tools\.mjs['"]/u
  );
  assert.doesNotMatch(
    source,
    /node:child_process|\b(?:execFileSync|execSync|spawnSync|spawn|chmodSync)\s*\(/u
  );
  assert.doesNotMatch(source, /['"](?:--manifest|--url|--sha256|--skip-verify)['"]/u);
});
