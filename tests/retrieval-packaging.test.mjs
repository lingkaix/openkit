// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const archiveName = 'mecab-ipadic-2.7.0-20250920.tar.gz';
const expected = 'a7ba9f645ffe7094e56ae1c4a81d100df8fbb1e28bbe1792622e9728e162db3d';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function provisionedArchivePath() {
  const cacheRoot =
    process.env.LINDERA_BUILD_DICTIONARY_CACHE_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'openkit/lindera');
  return join(cacheRoot, '5.3.0-fmt2', archiveName);
}

// Notice provenance reads metadata offline, so cold shards must fetch first.
test('retrieval tests fetch locked dependencies before offline notices and stop on fetch failure', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'retrieval-test-bootstrap-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const record = join(fixture, 'commands');
  for (const command of ['cargo', 'python3', 'bash'])
    writeFileSync(
      join(fixture, command),
      `#!/bin/sh\nprintf '%s\\n' '${command}' "$*" >> '${record}'\n` +
        (command === 'cargo' ? 'exit "${FETCH_EXIT:-0}"\n' : ''),
      { mode: 0o755 }
    );
  const recipe = JSON.parse(readFileSync(join(root, 'packages/retrieval-kernel/package.json')))
    .scripts.test;
  const run = (fetchExit) =>
    spawnSync('/bin/sh', ['-c', recipe], {
      cwd: join(root, 'packages/retrieval-kernel'),
      encoding: 'utf8',
      env: { ...process.env, PATH: fixture, FETCH_EXIT: String(fetchExit) },
    });
  assert.equal(run(0).status, 0);
  assert.deepEqual(readFileSync(record, 'utf8').trim().split('\n'), [
    'cargo',
    'fetch --locked',
    'python3',
    '-m unittest discover -s tests -p *_test.py',
    'bash',
    '../../scripts/retrieval-cargo.sh test --locked',
  ]);
  writeFileSync(record, '');
  assert.equal(run(23).status, 23);
  assert.deepEqual(readFileSync(record, 'utf8').trim().split('\n'), ['cargo', 'fetch --locked']);
});

test('pinned IPADIC fetches into a cold cache, refuses bad bytes, reuses offline, retains COPYING, and rejects cache corruption', async (t) => {
  const sourceArchive = provisionedArchivePath();
  assert.ok(
    existsSync(sourceArchive),
    `provisioned IPADIC archive missing at ${sourceArchive}; populate cache before running offline checks`
  );
  const archiveBytes = readFileSync(sourceArchive);
  assert.equal(sha(archiveBytes), expected);

  let goodRequests = 0;
  let badRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === `/${archiveName}`) {
      goodRequests += 1;
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(archiveBytes);
      return;
    }
    if (req.url === '/bad.tar.gz') {
      badRequests += 1;
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end('not the pinned ipadic archive');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  let serverClosed = false;
  const closeServer = async () => {
    if (serverClosed) return;
    serverClosed = true;
    await new Promise((resolveClose) => server.close(resolveClose));
  };
  t.after(closeServer);

  const fixture = mkdtempSync(join(tmpdir(), 'retrieval-dictionary-supply-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const run = (cache, extraArgs = []) =>
    new Promise((resolveRun) => {
      execFile(
        'python3',
        [join(root, 'scripts/retrieval-dictionary.py'), '--cache', cache, ...extraArgs],
        { encoding: 'utf8' },
        (error, stdout, stderr) => {
          const status = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
          resolveRun({ status, stdout, stderr });
        }
      );
    });

  // Cold SHA-256 mismatch refuses and leaves no admitted archive or stage file in the cache.
  const badCache = join(fixture, 'bad-cache');
  const badFetch = await run(badCache, ['--url', `${baseUrl}/bad.tar.gz`]);
  assert.notEqual(badFetch.status, 0);
  assert.match(badFetch.stderr, /IPADIC archive SHA-256 mismatch/);
  assert.equal(badRequests, 1);
  assert.deepEqual(readdirSync(join(badCache, '5.3.0-fmt2')), []);

  // Cold fetch from loopback server populates the cache and extracts exact COPYING notice.
  const cache = join(fixture, 'good-cache');
  const notice = join(cache, 'COPYING');
  const initial = await run(cache, ['--url', `${baseUrl}/${archiveName}`, '--notice', notice]);
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(goodRequests, 1);
  const cached = join(cache, '5.3.0-fmt2', archiveName);
  assert.equal(sha(readFileSync(cached)), expected);
  assert.deepEqual(
    readFileSync(notice),
    readFileSync(join(root, 'packages/retrieval-kernel/vendor/IPADIC-COPYING'))
  );

  // Corrupt cached archive is refused nonzero with bytes unchanged even while the server is live.
  const corruptCache = join(fixture, 'corrupt-cache');
  const populateCorrupt = await run(corruptCache, ['--url', `${baseUrl}/${archiveName}`]);
  assert.equal(populateCorrupt.status, 0, populateCorrupt.stderr);
  assert.equal(goodRequests, 2);
  const corruptCached = join(corruptCache, '5.3.0-fmt2', archiveName);
  writeFileSync(corruptCached, 'corrupt cached dictionary');
  const corrupt = await run(corruptCache, ['--url', `${baseUrl}/${archiveName}`]);
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /IPADIC archive SHA-256 mismatch/);
  assert.equal(readFileSync(corruptCached, 'utf8'), 'corrupt cached dictionary');
  assert.equal(goodRequests, 2, 'corrupt cache refusal must not contact the server');

  // Stop the server: cached archive reuses completely offline with no --archive or reachable URL.
  await closeServer();
  const offlineNotice = join(fixture, 'offline-COPYING');
  const reused = await run(cache, [
    '--url',
    `${baseUrl}/${archiveName}`,
    '--notice',
    offlineNotice,
  ]);
  assert.equal(reused.status, 0, reused.stderr);
  assert.deepEqual(
    readFileSync(offlineNotice),
    readFileSync(join(root, 'packages/retrieval-kernel/vendor/IPADIC-COPYING'))
  );
  const reusedDefault = await run(cache);
  assert.equal(reusedDefault.status, 0, reusedDefault.stderr);
});

test('every vendored missing-crate notice has exact revision and byte provenance', () => {
  const notices = join(root, 'packages/retrieval-kernel/notices');
  const records = JSON.parse(readFileSync(join(notices, 'UPSTREAM.json'), 'utf8'));
  assert.ok(records.length > 0);
  for (const record of records) {
    assert.match(record.revision, /^[a-f0-9]{40}$/);
    assert.ok(record.crate && record.version);
    assert.ok(record.url.startsWith('https://raw.githubusercontent.com/'));
    assert.ok(record.url.includes(`/${record.revision}/`));
    assert.equal(sha(readFileSync(join(notices, record.file))), record.sha256);
  }
  assert.ok(records.some((record) => record.crate === 'jieba-rs' && record.version === '0.11.0'));
});

// Runtime supply must be selected before NanoCore can serve Tasks from a clean checkout.
test('NanoCore build orders the kernel executable before its runtime consumer', () => {
  const result = spawnSync(
    join(root, 'node_modules/.bin/turbo'),
    ['run', 'build', '--filter=@openkit/nanocore', '--dry=json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  assert.equal(result.status, 0, result.stderr);
  const { tasks } = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  const kernel = tasks.find((task) => task.taskId === '@openkit/retrieval-kernel#build');
  const nanocore = tasks.find((task) => task.taskId === '@openkit/nanocore#build');
  assert.ok(kernel, 'NanoCore build must supply the retrieval kernel executable');
  assert.ok(nanocore?.dependencies.includes(kernel.taskId), 'kernel must precede NanoCore build');
});

test('CI candidate-app-index verifies App image license notices before uploading the candidate record', () => {
  const { parse } = createRequire(join(root, 'package.json'))('yaml');
  const ci = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const steps = ci.jobs['candidate-app-index']?.steps;
  assert.ok(Array.isArray(steps) && steps.length > 0, 'candidate-app-index must define steps');
  const rustSetupIndex = steps.findIndex(
    (step) =>
      step.uses?.startsWith('jdx/mise-action@') &&
      step.with?.working_directory === 'packages/retrieval-kernel'
  );
  const verifyIndex = steps.findIndex((step) =>
    (step.run ?? '').includes('packages/retrieval-kernel/verify-image-notices.py')
  );
  const uploadIndex = steps.findIndex(
    (step) =>
      step.uses?.startsWith('actions/upload-artifact@') &&
      step.with?.path === 'temp/candidate-platforms/${{ matrix.id }}.json'
  );
  assert.ok(
    rustSetupIndex >= 0,
    'candidate-app-index must set up pinned Rust for notice verification'
  );
  assert.equal(steps[rustSetupIndex].if, "matrix.id == 'app'");
  assert.ok(verifyIndex >= 0, 'candidate-app-index must verify App image license notices');
  assert.ok(verifyIndex > rustSetupIndex, 'notice verification must run after Rust setup');
  assert.equal(steps[verifyIndex].if, "matrix.id == 'app'");
  assert.ok(uploadIndex > verifyIndex, 'notice verification must precede candidate record upload');
});
