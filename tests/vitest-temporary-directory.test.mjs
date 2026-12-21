// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import setupTemporaryDirectory from './support/vitest-global-setup.mjs';

const root = resolve(import.meta.dirname, '..');
const setup = join(root, 'tests/support/vitest-global-setup.mjs');
const require = createRequire(join(root, 'apps/nanocore/package.json'));
const vitest = dirname(require.resolve('vitest/package.json'));

/**
 * Observes one spawned child so readiness and exit waits stay bounded. A child that
 * outlives its exit allowance is SIGKILLed and reaped before the assertion fails,
 * so a regression cannot hang the suite or leak the process.
 */
function observeSpawnedChild(child) {
  let output = '';
  let exit = null;
  const exited = new Promise((resolve) =>
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      resolve(exit);
    })
  );
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  return {
    get output() {
      return output;
    },
    get exit() {
      return exit;
    },
    async waitReady(predicate, timeoutMs, description) {
      for (let attempt = 0; attempt * 100 < timeoutMs && !predicate() && !exit; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(predicate(), `${description}: ${output}`);
    },
    async exitWithin(timeoutMs, description) {
      let timer;
      const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      const result = await Promise.race([exited, expired]);
      clearTimeout(timer);
      if (result !== 'timeout') return result;
      child.kill('SIGKILL');
      let reapTimer;
      await Promise.race([
        exited,
        new Promise((resolve) => {
          reapTimer = setTimeout(resolve, 5_000);
        }),
      ]);
      clearTimeout(reapTimer);
      assert.fail(`${description}: child survived ${timeoutMs}ms and was SIGKILLed: ${output}`);
    },
    async reap() {
      if (exit) return;
      child.kill('SIGKILL');
      let reapTimer;
      await Promise.race([
        exited,
        new Promise((resolve) => {
          reapTimer = setTimeout(resolve, 5_000);
        }),
      ]);
      clearTimeout(reapTimer);
    },
  };
}

test('every Vitest configuration starts with the shared temporary-directory setup', () => {
  const configs = ['apps/web/vite.config.ts'];
  for (const name of readdirSync(join(root, 'apps/nanocore')))
    if (/^vitest.*\.config\.ts$/.test(name)) configs.push(`apps/nanocore/${name}`);
  for (const directory of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const manifest = join(root, 'packages', directory.name, 'package.json');
    if (!existsSync(manifest)) continue;
    const { scripts } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (/\bvitest\b/.test(scripts?.test ?? ''))
      configs.push(`packages/${directory.name}/vitest.config.ts`);
  }
  // Vite plugins can retain background workers after config import. Bound that probe to its own process.
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    import { join } from 'node:path';
    for (const config of ${JSON.stringify(configs)}) {
      const { default: resolved } = await import(pathToFileURL(join(${JSON.stringify(root)}, config)).href);
      assert.equal(resolved.test.globalSetup[0], ${JSON.stringify(setup)}, config);
    }
    process.exit(0);
  `,
    ],
    { encoding: 'utf8', timeout: 30_000 }
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

for (const replacement of ['directory', 'symlink']) {
  test(`temporary-directory teardown preserves a caller replacement ${replacement}`, () => {
    const fixture = mkdtempSync(join(tmpdir(), 'vitest-root-ownership-'));
    const teardown = setupTemporaryDirectory();
    const runRoot = tmpdir();
    try {
      renameSync(runRoot, join(fixture, 'original'));
      if (replacement === 'directory') mkdirSync(runRoot);
      else {
        const target = join(fixture, 'caller');
        mkdirSync(target);
        symlinkSync(target, runRoot, 'dir');
      }
      const marker = join(runRoot, 'caller-marker');
      writeFileSync(marker, 'caller directory must survive');
      teardown();
      assert.equal(existsSync(runRoot), true);
      assert.equal(readFileSync(marker, 'utf8'), 'caller directory must survive');
      assert.equal(existsSync(join(fixture, 'original')), true);
    } finally {
      teardown();
      rmSync(runRoot, { recursive: true, force: true });
      rmSync(fixture, { recursive: true, force: true });
    }
  });
}

test('Vitest reclaims the invocation directory when SIGTERM terminates a hanging run', async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'vitest-tmp-sigterm-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const parent = join(fixture, 'tmp');
  mkdirSync(parent);
  const observed = join(fixture, 'observed.json');
  const vitestImport = pathToFileURL(join(vitest, 'dist/index.js')).href;
  writeFileSync(
    join(fixture, 'hanging.test.js'),
    `
    import { test } from ${JSON.stringify(vitestImport)};
    import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    test('hanging worker fixture', async () => {
      const run = tmpdir();
      const leaked = mkdtempSync(join(run, 'deliberate-fixture-leak-'));
      writeFileSync(join(leaked, 'data'), 'fixture');
      appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ run, leaked }) + '\\n');
      await new Promise(() => {});
    });
  `
  );
  writeFileSync(
    join(fixture, 'vitest.config.mjs'),
    `export default { test: {
    globalSetup: [${JSON.stringify(setup)}], pool: 'forks',
    include: ['hanging.test.js'], maxWorkers: 1, fileParallelism: false, testTimeout: 3_600_000,
  } };`
  );
  const child = spawn(process.execPath, [join(vitest, 'vitest.mjs'), 'run'], {
    cwd: fixture,
    env: { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observer = observeSpawnedChild(child);
  t.after(() => observer.reap());
  await observer.waitReady(
    () => existsSync(observed),
    30_000,
    'the hanging worker must execute before SIGTERM'
  );
  if (!observer.exit) child.kill('SIGTERM');
  const exit = await observer.exitWithin(10_000, 'the SIGTERM-terminated Vitest run');
  assert.deepEqual(
    exit,
    { code: 143, signal: null },
    `Vitest must keep its own SIGTERM exit status: ${observer.output}`
  );
  const { run, leaked } = JSON.parse(readFileSync(observed, 'utf8').trim());
  assert.ok(run.startsWith(parent + '/'), 'the worker used the invocation directory');
  assert.equal(existsSync(run), false, `${run} survives SIGTERM: ${observer.output}`);
  assert.equal(existsSync(leaked), false, `${leaked} survives SIGTERM: ${observer.output}`);
  assert.deepEqual(
    readdirSync(parent),
    [],
    'the terminated run must leave no entries in its parent'
  );
});

test('temporary-directory setup reclaims and still dies by SIGTERM as the only listener', async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'vitest-tmp-sole-listener-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const parent = join(fixture, 'tmp');
  mkdirSync(parent);
  const ready = join(fixture, 'ready');
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import setup from ${JSON.stringify(pathToFileURL(setup).href)};
    import { writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    setup();
    writeFileSync(process.env.VITEST_TMP_PROBE_READY, tmpdir());
    setInterval(() => {}, 1000);
  `,
    ],
    {
      env: {
        ...process.env,
        TMPDIR: parent,
        TMP: parent,
        TEMP: parent,
        VITEST_TMP_PROBE_READY: ready,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const observer = observeSpawnedChild(child);
  t.after(() => observer.reap());
  await observer.waitReady(() => existsSync(ready), 10_000, 'the probe process must start');
  const run = readFileSync(ready, 'utf8');
  assert.ok(run.startsWith(parent + '/'), 'the probe used the invocation directory');
  assert.equal(existsSync(run), true);
  if (!observer.exit) child.kill('SIGTERM');
  const exit = await observer.exitWithin(10_000, 'the sole-listener probe');
  assert.deepEqual(
    exit,
    { code: null, signal: 'SIGTERM' },
    `the kill must not be swallowed: ${observer.output}`
  );
  assert.equal(existsSync(run), false, `${run} survives SIGTERM: ${observer.output}`);
  assert.deepEqual(readdirSync(parent), [], 'the terminated probe must leave no entries');
});

test('two active setups reclaim every root and still die by SIGTERM', async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'vitest-tmp-two-setups-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const parent = join(fixture, 'tmp');
  mkdirSync(parent);
  const ready = join(fixture, 'ready');
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import setup from ${JSON.stringify(pathToFileURL(setup).href)};
    import { writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    setup();
    const first = tmpdir();
    setup();
    writeFileSync(process.env.VITEST_TMP_PROBE_READY, JSON.stringify({ first, second: tmpdir() }));
    setInterval(() => {}, 1000);
  `,
    ],
    {
      env: {
        ...process.env,
        TMPDIR: parent,
        TMP: parent,
        TEMP: parent,
        VITEST_TMP_PROBE_READY: ready,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const observer = observeSpawnedChild(child);
  t.after(() => observer.reap());
  await observer.waitReady(() => existsSync(ready), 10_000, 'the two-setup probe must start');
  const { first, second } = JSON.parse(readFileSync(ready, 'utf8'));
  assert.notEqual(first, second, 'each setup isolates its own invocation directory');
  for (const root of [first, second]) {
    assert.ok(root.startsWith(parent + '/'), 'the probe used the parent temporary directory');
    assert.equal(existsSync(root), true);
  }
  if (!observer.exit) child.kill('SIGTERM');
  const exit = await observer.exitWithin(10_000, 'the two-setup probe');
  assert.deepEqual(
    exit,
    { code: null, signal: 'SIGTERM' },
    `two active setups must not count each other as an exit owner: ${observer.output}`
  );
  assert.equal(existsSync(first), false, `${first} survives SIGTERM: ${observer.output}`);
  assert.equal(existsSync(second), false, `${second} survives SIGTERM: ${observer.output}`);
  assert.deepEqual(readdirSync(parent), [], 'the terminated probe must leave no entries');
});

async function runTwoProjectControl(t, fixturePrefix) {
  const fixture = mkdtempSync(join(tmpdir(), fixturePrefix));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const parent = join(fixture, 'tmp');
  mkdirSync(parent);
  const observed = join(fixture, 'observed.json');
  const vitestImport = pathToFileURL(join(vitest, 'dist/index.js')).href;
  writeFileSync(
    join(fixture, 'hanging.test.js'),
    `
    import { test } from ${JSON.stringify(vitestImport)};
    import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    test('hanging worker fixture', async () => {
      const run = tmpdir();
      const leaked = mkdtempSync(join(run, 'deliberate-fixture-leak-'));
      writeFileSync(join(leaked, 'data'), 'fixture');
      appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ run, leaked }) + '\\n');
      await new Promise(() => {});
    });
  `
  );
  writeFileSync(
    join(fixture, 'vitest.config.mjs'),
    `export default { test: {
    pool: 'forks', maxWorkers: 1, fileParallelism: false, testTimeout: 3_600_000,
    projects: [
      { test: { name: 'a', include: ['hanging.test.js'], globalSetup: [${JSON.stringify(setup)}] } },
      { test: { name: 'b', include: ['hanging.test.js'], globalSetup: [${JSON.stringify(setup)}] } },
    ],
  } };`
  );
  const child = spawn(process.execPath, [join(vitest, 'vitest.mjs'), 'run'], {
    cwd: fixture,
    env: { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observer = observeSpawnedChild(child);
  t.after(() => observer.reap());
  await observer.waitReady(
    () => existsSync(observed),
    30_000,
    'the two-project worker must execute before SIGHUP'
  );
  const records = readFileSync(observed, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(records.length > 0, 'at least one project worker must observe its directory');
  const { run } = records[0];
  assert.ok(run.startsWith(parent + '/'), 'the worker used the invocation directory');
  const invocationComponents = relative(parent, run).split(sep);
  assert.equal(
    invocationComponents.length,
    2,
    `both per-project setups must be active, the second nested inside the first: ${run}`
  );
  assert.ok(
    invocationComponents.every((component) => component.startsWith('openkit-vitest-')),
    `both nested invocation roots must be openkit-vitest- directories: ${run}`
  );
  assert.ok(readdirSync(parent).length > 0, 'the invocation roots must exist before SIGHUP');
  if (!observer.exit) child.kill('SIGHUP');
  const exit = await observer.exitWithin(10_000, 'the SIGHUP-terminated two-project run');
  assert.deepEqual(
    exit,
    { code: null, signal: 'SIGHUP' },
    `two active setups must not swallow SIGHUP: ${observer.output}`
  );
  assert.deepEqual(
    readdirSync(parent),
    [],
    `the terminated run must leave no entries in its parent: ${observer.output}`
  );
}

test('two projects sharing one global setup die by SIGHUP and reclaim every root', async (t) => {
  await runTwoProjectControl(t, 'vitest-tmp-two-projects-');
});

test('the two-project control is independent of an openkit-vitest- prefixed caller path', async (t) => {
  await runTwoProjectControl(t, 'openkit-vitest-caller-');
});

for (const projects of [false, true]) {
  for (const failing of [false, true]) {
    test(`Vitest ${projects ? 'projects' : 'suite'} removes worker temporary files after ${failing ? 'failure' : 'success'}`, (t) => {
      const fixture = mkdtempSync(join(tmpdir(), 'vitest-tmp-regression-'));
      t.after(() => rmSync(fixture, { recursive: true, force: true }));
      const parent = join(fixture, 'tmp');
      mkdirSync(parent);
      const observed = join(fixture, 'observed.json');
      const vitestImport = pathToFileURL(join(vitest, 'dist/index.js')).href;
      writeFileSync(
        join(fixture, 'subject.test.js'),
        `
      import { test, expect } from ${JSON.stringify(vitestImport)};
      import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      test('real worker temporary directory', () => {
        const run = tmpdir();
        const leaked = mkdtempSync(join(run, 'deliberate-fixture-leak-'));
        writeFileSync(join(leaked, 'data'), 'fixture');
        appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ run, leaked }) + '\\n');
        expect(run).not.toBe(${JSON.stringify(parent)});
        expect(run.startsWith(${JSON.stringify(parent + '/')})).toBe(true);
        ${failing ? "throw new Error('deliberate subject failure');" : ''}
      });
    `
      );
      writeFileSync(
        join(fixture, 'vitest.config.mjs'),
        `export default { test: {
      globalSetup: [${JSON.stringify(setup)}], pool: 'forks',
      include: ['subject.test.js'], maxWorkers: 1, fileParallelism: false,
      ${projects ? "projects: [{ test: { name: 'first', include: ['subject.test.js'] } }, { test: { name: 'second', include: ['subject.test.js'] } }]," : ''}
    } };`
      );
      const result = spawnSync(process.execPath, [join(vitest, 'vitest.mjs'), 'run'], {
        cwd: fixture,
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent },
      });
      assert.equal(result.status, failing ? 1 : 0, result.stdout + result.stderr);
      assert.ok(existsSync(observed), 'the real worker must execute before cleanup is assessed');
      const records = readFileSync(observed, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(records.length, projects ? 2 : 1);
      assert.equal(
        new Set(records.map(({ run }) => run)).size,
        1,
        'projects share one invocation directory'
      );
      for (const { run, leaked } of records) {
        assert.equal(existsSync(run), false);
        assert.equal(existsSync(leaked), false);
      }
      assert.deepEqual(
        readdirSync(parent),
        [],
        'the completed run must leave no entries in its parent'
      );
    });
  }
}
