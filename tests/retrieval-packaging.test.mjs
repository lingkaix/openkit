// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const archiveName = 'mecab-ipadic-2.7.0-20250920.tar.gz';
const expected = 'a7ba9f645ffe7094e56ae1c4a81d100df8fbb1e28bbe1792622e9728e162db3d';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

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

test('vendored IPADIC is exact, caches without downloads, retains COPYING, and rejects cache corruption', () => {
  const archive = join(root, 'packages/retrieval-kernel/vendor', archiveName);
  assert.equal(sha(readFileSync(archive)), expected);
  const cache = mkdtempSync(join(tmpdir(), 'retrieval-dictionary-supply-'));
  const notice = join(cache, 'COPYING');
  const run = () =>
    spawnSync(
      'python3',
      [join(root, 'scripts/retrieval-dictionary.py'), '--cache', cache, '--notice', notice],
      { encoding: 'utf8' }
    );
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  const cached = join(cache, '5.3.0-fmt2', archiveName);
  assert.equal(sha(readFileSync(cached)), expected);
  assert.deepEqual(
    readFileSync(notice),
    readFileSync(join(root, 'packages/retrieval-kernel/vendor/IPADIC-COPYING'))
  );
  const reused = run();
  assert.equal(reused.status, 0, reused.stderr);
  writeFileSync(cached, 'corrupt cached dictionary');
  const corrupt = run();
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /IPADIC archive SHA-256 mismatch/);
  assert.equal(readFileSync(cached, 'utf8'), 'corrupt cached dictionary');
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
