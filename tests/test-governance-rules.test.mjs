// Contract: docs/toolchain.md Test Execution Environment and scripts/README.md
// `validate-test-governance.mjs` skip authorization, platform, container, and storage-boundary rules.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { rootNodeInventory } from '../scripts/release-tests.mjs';
import { repository } from './support/git-repository.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const governanceScript = join(repoRoot, 'scripts/validate-test-governance.mjs');

/**
 * Imports the future test-governance module after proving the script exists.
 *
 * @returns {Promise<{
 *   runTestSuite: (options: {
 *     allowedSkipDeclarations?: { file: string; name: string }[];
 *     command: string[];
 *     discoveredTestFiles?: string[];
 *   }) => string[];
 *   validateTestGovernance: (root: string) => string[];
 * }>} Governance exports.
 */
async function loadGovernance() {
  assert.equal(
    existsSync(governanceScript),
    true,
    'scripts/validate-test-governance.mjs is missing'
  );
  const module = await import(pathToFileURL(governanceScript).href);
  assert.equal(
    typeof module.validateTestGovernance,
    'function',
    'scripts/validate-test-governance.mjs does not export validateTestGovernance'
  );
  assert.equal(
    typeof module.runTestSuite,
    'function',
    'scripts/validate-test-governance.mjs does not export runTestSuite'
  );
  return module;
}

/**
 * Writes one isolated fixture repository for governance checks.
 *
 * @param {Record<string, string>} files Repository-relative path to file body.
 * @returns {string} Temporary root.
 */
function writeFixtureRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-test-governance-'));
  for (const [relativePath, body] of Object.entries(files)) {
    const path = join(root, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  return root;
}

test('a fixed date that is still to come is refused in tests and their support', async (t) => {
  const { validateTestGovernance } = await loadGovernance();
  // The dates and the check read one clock, at noon, so no day ends between them.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T12:00:00.000Z') });
  const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
  const use = (date) => `export const expiresAt = '${date}';\n`;
  const root = writeFixtureRepo({
    'packages/a/src/soon.test.ts': use(inDays(2)),
    'packages/a/src/later-test-support.ts': use(inDays(4000).slice(0, 10)),
    'scripts/tool.test.py': `EXPIRES_AT = "${inDays(300)}"\n`,
    'packages/a/src/passed.test.ts': use(inDays(-2)) + use('2099-01-01T00:00:00.000Z'),
    'packages/a/src/product.ts': use(inDays(2)),
    'packages/a/src/this-hour.test.ts': use(inDays(1 / 24)),
    'packages/a/src/an-hour-ago.test.ts': use(inDays(-1 / 24)),
    'packages/a/src/this-day.test.ts': use(inDays(0).slice(0, 10)),
  });
  try {
    assert.deepEqual(
      validateTestGovernance(root)
        .filter((error) => error.includes('will pass'))
        .map((error) => error.slice(root.length + 1).split(':')[0])
        .sort(),
      [
        'packages/a/src/later-test-support.ts',
        'packages/a/src/soon.test.ts',
        'packages/a/src/this-day.test.ts',
        'packages/a/src/this-hour.test.ts',
        'scripts/tool.test.py',
      ]
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance rejects a skip reachable from catch', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/catch-skip.test.mjs': `import test from 'node:test';
test('hidden skip', (t) => {
  try {
    throw new Error('missing capability');
  } catch {
    t.skip('unavailable');
  }
});
`,
  });

  try {
    const errors = validateTestGovernance(root);
    assert.ok(errors.length > 0, 'catch-skip fixture was accepted');
    assert.match(errors.join('\n'), /skip|catch/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance allows pre-run platform predicates and declared env opt-in', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/allowed-skip.test.mjs': `import test from 'node:test';
test.skipIf(process.platform === 'win32')('platform predicate', () => {});
test.skipIf(process.env.OPENKIT_E2E_REAL_CODEX !== '1')('declared opt-in', () => {});
`,
  });

  try {
    assert.deepEqual(validateTestGovernance(root), []);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance accepts an imperative skip guarded by a pre-run OPENKIT opt-in', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/imperative-opt-in.test.mjs': `import test from 'node:test';
test('real gate', (t) => {
  if (process.env.OPENKIT_REAL_GATE !== '1') t.skip('opt-in disabled');
});
`,
  });

  try {
    assert.deepEqual(validateTestGovernance(root), []);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance rejects a skip nested under an unadmitted control-flow condition', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/nested-skip.test.mjs': `import test from 'node:test';
test('nested skip', (t) => {
  const capabilityFailed = true;
  if (capabilityFailed) {
    if (process.env.OPENKIT_REAL_GATE !== '1') t.skip('unavailable');
  }
});
`,
  });

  try {
    const errors = validateTestGovernance(root);
    assert.ok(errors.length > 0, 'nested runtime condition around an OPENKIT skip was accepted');
    assert.match(errors.join('\n'), /skip|pre-run|runtime/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance rejects skipIf that is not wholly a pre-run predicate', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/mixed-skip.test.mjs': `import test from 'node:test';
const capabilityFailed = true;
test.skipIf(capabilityFailed || process.env.OPENKIT_OPT_IN !== "1")('mixed predicate', () => {});
`,
  });

  try {
    const errors = validateTestGovernance(root);
    assert.ok(errors.length > 0, 'mixed skipIf predicate was accepted');
    assert.match(errors.join('\n'), /skipIf|pre-run/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance rejects skipIf(true) as an undeclared opt-in', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/literal-skip.test.mjs': `import test from 'node:test';
test.skipIf(true)('literal skip', () => {});
`,
  });

  try {
    const errors = validateTestGovernance(root);
    assert.ok(errors.length > 0, 'skipIf(true) was accepted as a declared opt-in');
    assert.match(errors.join('\n'), /skipIf|pre-run|opt-in/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance ratchets new SQL and internal SQLite access outside storage owners', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const rawSql = "db.prepare('INSERT INTO threads (id) VALUES (?)').run('thread-1');";
  const handle = 'const handle = fixture.workspaceDb.sqlite;';
  // Test Strategy: Test Authority And Lifecycle requires setup through owners.
  const table = [
    { id: 'raw-sql', source: rawSql },
    { id: 'sqlite-handle', source: handle },
    { id: 'sqlite-element-handle', source: "const handle = fixture.workspaceDb['sqlite'];" },
    {
      id: 'node-sqlite',
      source: "import { DatabaseSync as Sqlite } from 'node:sqlite'; new Sqlite(':memory:');",
    },
    {
      id: 'better-sqlite',
      source: "import Sqlite from 'better-sqlite3'; new Sqlite(':memory:');",
    },
    {
      id: 'nanocore-storage-owner',
      allowed: true,
      path: 'apps/nanocore/src/storage/ratchet-owner.test.ts',
      source: `${rawSql}\n${handle}`,
    },
    {
      id: 'storage-package-owner',
      allowed: true,
      path: 'packages/storage/src/ratchet-owner.test.ts',
      source: `${rawSql}\n${handle}`,
    },
    {
      id: 'owner-methods',
      allowed: true,
      source: "await createDemoFixture(); createThread(store, input); client.prepare('request');",
    },
    {
      id: 'non-sql-command-and-request-text',
      allowed: true,
      source: `import { exec } from 'node:child_process';
exec('git commit -m example');
client.exec('request SELECT status');
client.prepare('request UPDATE status');
/SELECT/.exec('SELECT 1');`,
    },
    {
      id: 'inert-examples',
      allowed: true,
      source: `const example = ${JSON.stringify(rawSql)};\n// ${handle}`,
    },
  ];
  const roots = [];

  try {
    const observed = table.map((row) => {
      const path = row.path ?? `apps/nanocore/src/ratchet-${row.id}.test.ts`;
      const root = writeFixtureRepo({ ...row.files, [path]: row.source });
      roots.push(root);
      const errors = validateTestGovernance(root);
      return [
        row.id,
        row.allowed ? errors : errors.some((error) => error.includes(path) && /sql/i.test(error)),
      ];
    });
    assert.deepEqual(
      Object.fromEntries(observed),
      Object.fromEntries(table.map((row) => [row.id, row.allowed ? [] : true])),
      'new SQL and SQLite handle use must be refused; owner files remain admitted'
    );
  } finally {
    for (const root of roots) rmSync(root, { force: true, recursive: true });
  }
});

// DESIGN.md §10 keeps interactive presentations on the Thread item.
test('overlapping edits use the main Thread presentation fixture', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'apps/web/src/screens/chat/GenerativePresentationView.test.tsx': '',
    'apps/web/src/screens/chat/GenerativePresentationView.overlap.test.tsx': '',
  });
  try {
    const errors = validateTestGovernance(root);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /GenerativePresentationView\.overlap\.test\.tsx: retired/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// The timeline fixtures share the provider and delayed-response setup (D-P6).
test('timeline data fixtures cannot re-export a second mount or a deferred reply', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const fixtures = 'apps/web/src/screens/chat/timeline/__fixtures__';
  const root = writeFixtureRepo({
    [`${fixtures}/tw9verify.tsx`]: `
      export function Frame() {}
      export const queryOwner = () => {};
      export function client() {}
    `,
    [`${fixtures}/tw57fix.tsx`]: `
      export { deferred } from '../../../../test/deferred';
      export function queryOwner() {}
      export function Harness() {}
    `,
    'apps/web/src/test/deferred.ts': 'export function deferred() {}',
  });
  try {
    const errors = validateTestGovernance(root);
    assert.equal(errors.length, 3);
    for (const name of ['Frame', 'queryOwner', 'deferred']) {
      assert.ok(errors.some((error) => error.includes(`retired fixture export ${name}`)));
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// DESIGN.md §§3.4 and 10 keep phone navigation and live updates with their consumers.
test('the Web timeline excludes synthetic harnesses and retired calculations', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const chat = 'apps/web/src/screens/chat';
  const root = writeFixtureRepo({
    [`${chat}/render-parent.test.tsx`]: '',
    [`${chat}/timeline/phone-stack.behavior.test.tsx`]: '',
    [`${chat}/timeline/window.ts`]: 'export function textFrames() {}',
    [`${chat}/timeline/window.test.tsx`]: 'expect(windowPollMs(input)).toBe(false);',
  });
  try {
    const errors = validateTestGovernance(root);
    assert.equal(errors.length, 3);
    assert.equal(errors.filter((error) => error.includes('synthetic timeline')).length, 2);
    assert.ok(errors.some((error) => error.includes('retired timeline helper textFrames')));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// apps/web/README.md puts keyboard and reading-order acceptance in p6-accept.
test('phone paging and history share the single acceptance fixture', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'apps/web/e2e/p6-accept.spec.ts': '',
    'apps/web/e2e/p6fix.spec.ts': '',
  });
  try {
    const errors = validateTestGovernance(root);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /p6fix\.spec\.ts: retired phone fixture/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// apps/web/README.md directs first-run administrators to Server settings.
test('first-run guidance rejects retired file instructions without banning configuration fixtures', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'apps/web/src/screens/workspace/workspace.test.tsx': String.raw`
      function expectWelcome() { expect(main).toHaveTextContent('agents/pi.agent.jsonc'); }
      describe('First run', () => {
        it('guides administrators', () => expect(main).toHaveTextContent(/set.*server\.jsonc/));
        it('shows settings', () => expect(main).toHaveTextContent('Server settings'));
      });
      it('reads a configuration fixture', () => openFixture('server.jsonc'));
    `,
  });
  try {
    const errors = validateTestGovernance(root);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /:2: .*first-run/);
    assert.match(errors[1], /:4: .*first-run/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// TA-6 requires setup through the configuration owner on running Core.
for (const name of ['useModelProvider', 'oneWorkerPerSandbox']) {
  test(`NanoCore test support refuses the retired ${name} helper`, async () => {
    const { validateTestGovernance } = await loadGovernance();
    const root = writeFixtureRepo({
      'apps/nanocore/src/test-support/setup.ts': `export function ${name}() {}`,
    });
    try {
      assert.ok(validateTestGovernance(root).some((error) => error.includes(name)));
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
}

// Contract: docs/decisions/20261224-one_storage_rule_for_tests_and_their_support.md.
test('validateTestGovernance refuses storage access in NanoCore test support outside the storage owner, with no filename filter', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const read = "const rows = sqlite.prepare('SELECT * FROM sandbox_runtime_records').all();";
  const owned = 'export const ready = (owner) => owner.readSnapshot("nanohost.available", []);';
  const nanocore = 'apps/nanocore/src';
  const table = [
    { path: `${nanocore}/test-support/new-read.ts`, source: read, refused: true },
    // The historical miss: a nested worker module of test support, not named like a test.
    {
      path: `${nanocore}/test-support/nested-worker-module.ts`,
      source: `import Database from 'better-sqlite3';\n${read}`,
      refused: true,
    },
    { path: `${nanocore}/runtime/x.test-support.ts`, source: read, refused: true },
    { path: `${nanocore}/runtime/x.fixture.ts`, source: read, refused: true },
    { path: `${nanocore}/storage/test-support/x.ts`, source: read, refused: false },
    { path: `${nanocore}/test-support/owner.ts`, source: owned, refused: false },
    { path: 'packages/x/src/test-support/read.ts', source: read, refused: false },
  ];
  const root = writeFixtureRepo(
    Object.fromEntries(table.map(({ path, source }) => [path, source]))
  );
  try {
    const errors = validateTestGovernance(root).filter((error) => /around its owner/.test(error));
    assert.deepEqual(
      table.map(({ path }) => [path, errors.some((error) => error.includes(path))]),
      table.map(({ path, refused }) => [path, refused])
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance refuses a new use of the test support of the storage owner from outside it', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const nanocore = 'apps/nanocore/src';
  const uses = (path) => `import { rows } from '${path}/test-support/any-rows.js';\nrows();`;
  const table = [
    // It names no database, so only its import tells what it does.
    { path: `${nanocore}/contract/new.test.ts`, source: uses('../storage'), refused: true },
    { path: `${nanocore}/new.test.ts`, source: uses('./storage'), refused: true },
    {
      path: `${nanocore}/contract/later.test.ts`,
      source: "const { rows } = await import('../storage/test-support/any-rows.js');",
      refused: true,
    },
    { path: `${nanocore}/test-support/around.ts`, source: uses('../storage'), refused: true },
    { path: `${nanocore}/storage/rows.test.ts`, source: uses('.'), refused: false },
    { path: `${nanocore}/contract/public.test.ts`, source: uses('..'), refused: false },
    { path: `${nanocore}/attention.test.ts`, source: uses('./storage'), refused: true },
    // The moved raw-row files no longer have importer exceptions at their old paths.
    { path: `${nanocore}/artifact-reviews.test.ts`, source: uses('./storage'), refused: true },
    {
      path: `${nanocore}/docker/app-persistence-smoke.test.ts`,
      source: uses('../storage'),
      refused: true,
    },
  ];
  const root = writeFixtureRepo(
    Object.fromEntries(table.map(({ path, source }) => [path, source]))
  );
  try {
    const errors = validateTestGovernance(root);
    assert.deepEqual(
      table.map(({ path }) => [path, errors.some((error) => error.includes(path))]),
      table.map(({ path, refused }) => [path, refused])
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// Contract: T-TEST-VALUE (files split by cohesion) and cohesion-survey-1220.md — file size alone is not a
// violation (apps/nanocore/AGENTS.md prefers a larger cohesive file over arbitrary splitting), so
// line counts are a non-blocking trend.
test('testFileLineTrend measures NanoCore test files over 3,000 lines without blocking them', async () => {
  const { validateTestGovernance, testFileLineTrend } = await loadGovernance();
  const path = 'apps/nanocore/src/runtime/large.test.ts';
  const body = (lines) => "it('x', () => {});\n".repeat(lines);
  const root = writeFixtureRepo({
    [path]: body(3400),
    'apps/nanocore/src/runtime/exactly-at-limit.test.ts': body(3000),
    'packages/x/src/large.test.ts': body(4000),
  });
  try {
    assert.deepEqual(validateTestGovernance(root), []);
    assert.deepEqual(testFileLineTrend(root), { files: 1, excessLines: 400 });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('scanNanoCoreRawSqlWrites counts literal writes and ignores reads, schema, and trigger bodies', async () => {
  const { scanNanoCoreRawSqlWrites } = await loadGovernance();
  const path = 'apps/nanocore/src/raw-sql-probe.test.ts';
  const writes = [
    "db.prepare('INSERT INTO threads (id) VALUES (?)').run('thread-1');",
    "db.exec(\"INSERT INTO threads (id) VALUES ('thread-2'); UPDATE threads SET id = 'thread-3' WHERE id = 'thread-2'; DELETE FROM threads WHERE id = 'thread-3';\");",
    "db.prepare('UPDATE threads SET id = ? WHERE id = ?').run('thread-2', 'thread-1');",
    "db.prepare('DELETE FROM threads WHERE id = ?').run('thread-2');",
    "db.prepare('REPLACE INTO threads (id) VALUES (?)').run('thread-3');",
  ];
  const writeCount = 7;
  const readsAndSchema = [
    "db.prepare('SELECT id FROM threads').all();",
    "db.exec('CREATE TABLE example (id TEXT)');",
    "db.exec('CREATE TRIGGER example_trigger BEFORE INSERT ON example BEGIN UPDATE example SET id = new.id; END;');",
  ].join('\n');
  const root = writeFixtureRepo({
    [path]: `${writes.join('\n')}\n${readsAndSchema}`,
  });

  try {
    assert.equal(scanNanoCoreRawSqlWrites(root), writeCount);
    writeFileSync(join(root, path), readsAndSchema);
    assert.equal(scanNanoCoreRawSqlWrites(root), 0);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('scanNanoCoreRawSqlWrites counts raw-SQL writes only in non-owner NanoCore test files', async () => {
  const { scanNanoCoreRawSqlWrites } = await loadGovernance();
  const write = "db.prepare('INSERT INTO threads (id) VALUES (?)').run('thread-1');";
  const root = writeFixtureRepo({
    'apps/nanocore/src/storage/ratchet-owner.test.ts': write,
    'apps/web/e2e/generative-native.spec.ts': write,
    'packages/worker-shim/src/adapters/opencode.test.ts': write,
  });

  try {
    assert.equal(scanNanoCoreRawSqlWrites(root), 0);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

/** Runs one SQL literal on a disposable database seeded with id 7. */
function rowsAfterDisposableSql(sql) {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        "import { DatabaseSync } from 'node:sqlite';",
        "import { readFileSync } from 'node:fs';",
        'const sql = readFileSync(0, "utf8");',
        "const db = new DatabaseSync(':memory:');",
        "db.exec('CREATE TABLE t (id INTEGER, end INTEGER)');",
        "db.exec('INSERT INTO t (id, end) VALUES (7, 7)');",
        'db.exec(sql);',
        "const rows = db.prepare('SELECT id FROM t ORDER BY id').all().map((row) => row.id);",
        'process.stdout.write(JSON.stringify(rows));',
      ].join('\n'),
    ],
    { encoding: 'utf8', input: sql }
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

/**
 * Derives the top-level write count from SQLite.
 * The trigger body must leave the seeded row untouched. A trailing DELETE empties it.
 */
function writesObservedBySqlite(sql) {
  const triggerEnd = sql.lastIndexOf('END;');
  assert.notEqual(triggerEnd, -1, 'fixture trigger has no END terminator');
  const body = sql.slice(0, triggerEnd + 'END;'.length);
  assert.deepEqual(rowsAfterDisposableSql(body), [7]);
  const after = rowsAfterDisposableSql(sql);
  if (after.length === 1 && after[0] === 7) return 0;
  assert.deepEqual(after, []);
  return 1;
}

test('scanNanoCoreRawSqlWrites classifies SQLite statements rather than string prefixes', async (t) => {
  const { scanNanoCoreRawSqlWrites } = await loadGovernance();
  const path = 'apps/nanocore/src/raw-sql-probe.test.ts';
  const cases = [
    { name: 'empty statement before a write', sql: '; DELETE FROM t', writes: 1 },
    {
      name: 'write inside a savepoint batch',
      sql: 'SAVEPOINT probe; DELETE FROM t; RELEASE probe',
      writes: 1,
    },
    {
      name: 'outer write after a CTE',
      sql: 'WITH doomed AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM doomed)',
      writes: 1,
    },
    {
      name: 'literal template span after a substitution',
      source: `const value = 1;\ndb.exec(\`SELECT ${String.fromCharCode(36)}{value}; DELETE FROM t\`);`,
      writes: 1,
    },
    {
      name: 'bracket-quoted identifier containing a write-looking segment',
      sql: 'SELECT 1 AS [ignored; UPDATE]',
      writes: 0,
    },
    {
      name: 'temporary trigger body is not a top-level write',
      sql: 'CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; UPDATE t SET id=1; END;',
      writes: 0,
    },
    {
      name: 'trigger body CASE END does not terminate the trigger',
      sql: 'CREATE TRIGGER tr2 AFTER INSERT ON t BEGIN SELECT CASE WHEN 1 THEN 1 ELSE 0 END; UPDATE t SET id=1; END;',
      writes: 0,
    },
    {
      name: 'real write after a trigger is still counted',
      sql: 'CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; UPDATE t SET id=1; END; DELETE FROM t',
      writes: 1,
    },
    {
      name: 'temporary-full trigger form with a following write',
      sql: 'CREATE TEMPORARY TRIGGER tr3 AFTER INSERT ON t BEGIN SELECT 1; END; INSERT INTO t (id) VALUES (1)',
      writes: 1,
    },
    {
      name: 'END as an unquoted alias inside a trigger is not the terminator',
      sql: 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN\n  SELECT 1 AS end;\n  UPDATE t SET id=1;\nEND;',
      writes: 0,
      observe: true,
    },
    {
      name: 'a write after a trigger that uses END as an alias counts once',
      sql: 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN\n  SELECT 1 AS end;\n  UPDATE t SET id=1;\nEND;\nDELETE FROM t',
      writes: 1,
      observe: true,
    },
    {
      name: 'END as an unquoted column name inside a trigger is not the terminator',
      sql: 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN\n  SELECT end FROM t;\n  UPDATE t SET id=1;\nEND;\nDELETE FROM t',
      writes: 1,
      observe: true,
    },
  ];
  for (const row of cases) {
    await t.test(row.name, () => {
      const source = row.source ?? `db.exec(${JSON.stringify(row.sql)});`;
      const root = writeFixtureRepo({ [path]: source });
      try {
        if (row.observe === true) {
          assert.equal(writesObservedBySqlite(row.sql), row.writes);
        }
        assert.equal(scanNanoCoreRawSqlWrites(root), row.writes);
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    });
  }
});

test('validateTestGovernance rejects ordinary docker invocation and allows Dockerfile reads', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const invocation = (runtime) => `import { spawnSync } from 'node:child_process';
import test from 'node:test';
test('runs ${runtime}', () => {
  spawnSync('${runtime}', ['info']);
});
`;
  const table = [
    { allowed: false, id: 'docker', runtime: 'docker', source: invocation('docker') },
    { allowed: false, id: 'podman', runtime: 'podman', source: invocation('podman') },
    { allowed: false, id: 'nerdctl', runtime: 'nerdctl', source: invocation('nerdctl') },
    {
      allowed: true,
      id: 'dockerfile-text',
      source: `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
test('reads Dockerfile text', () => {
  assert.match(readFileSync('containers/test-env/Dockerfile', 'utf8'), /^FROM /m);
});
`,
    },
    {
      allowed: true,
      id: 'container-subject',
      files: {
        'package.json': `${JSON.stringify({
          name: 'fixture',
          scripts: {
            'test:container-subject':
              'bash scripts/test-env.sh host node --test tests/container-subject.test.mjs',
          },
        })}\n`,
      },
      runtime: 'docker',
      source: `// openkit-test-container-subject
${invocation('docker')}`,
    },
  ];
  const roots = [];

  try {
    assert.deepEqual(
      Object.fromEntries(
        table.map((row) => {
          const root = writeFixtureRepo({
            [`tests/${row.id}.test.mjs`]: row.source,
            ...row.files,
          });
          roots.push(root);
          const errors = validateTestGovernance(root);
          if (row.allowed) return [row.id, errors];
          const text = errors.join('\n');
          return [
            row.id,
            {
              namesContainerFamily: /container runtime/i.test(text),
              namesRuntime: new RegExp(`\\b${row.runtime}\\b`, 'i').test(text),
            },
          ];
        })
      ),
      Object.fromEntries(
        table.map((row) => [
          row.id,
          row.allowed ? [] : { namesContainerFamily: true, namesRuntime: true },
        ])
      )
    );
  } finally {
    for (const root of roots) rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance rejects literal container runtime basename and env-prefixed path', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const table = [
    {
      id: 'execFileSync-basename',
      runtime: 'docker',
      source: `import { execFileSync } from 'node:child_process';
import test from 'node:test';
test('runs docker', () => {
  execFileSync('/usr/bin/docker', ['info']);
});
`,
    },
    {
      id: 'execSync-env-prefix',
      runtime: 'docker',
      source: `import { execSync } from 'node:child_process';
import test from 'node:test';
test('runs docker', () => {
  execSync('DOCKER_HOST=unix:///tmp/docker.sock /usr/bin/docker info');
});
`,
    },
  ];
  const roots = [];

  try {
    assert.deepEqual(
      Object.fromEntries(
        table.map((row) => {
          const root = writeFixtureRepo({ [`tests/${row.id}.test.mjs`]: row.source });
          roots.push(root);
          const text = validateTestGovernance(root).join('\n');
          return [
            row.id,
            {
              namesContainerFamily: /container runtime/i.test(text),
              namesRuntime: new RegExp(`\\b${row.runtime}\\b`, 'i').test(text),
            },
          ];
        })
      ),
      Object.fromEntries(
        table.map((row) => [row.id, { namesContainerFamily: true, namesRuntime: true }])
      )
    );
  } finally {
    for (const root of roots) rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance requires a declaration for enumerated platform interfaces', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const table = [
    {
      family: 'process.platform',
      finding: /process\.platform/u,
      source: `import test from 'node:test';
test('uses process.platform', () => {
  if (process.platform === 'darwin') {
    throw new Error('implicit');
  }
});
`,
    },
    {
      family: 'node:os',
      finding: /node:os|\bos\.(?:arch|platform)\b/u,
      source: `import { arch, platform } from 'node:os';
import test from 'node:test';
test('uses os accessors', () => {
  platform();
  arch();
});
`,
    },
    {
      family: 'process-group',
      finding: /process\.kill|detached|process-group|signal/u,
      source: `import { spawn } from 'node:child_process';
import test from 'node:test';
test('uses process-group operations', () => {
  process.kill(process.pid, 0);
  spawn('true', { detached: true });
});
`,
    },
    {
      family: 'proc-cgroup',
      finding: /\/proc|cgroup/u,
      source: `import { readFileSync } from 'node:fs';
import test from 'node:test';
test('reads proc and cgroup paths', () => {
  readFileSync('/proc/self/cgroup');
  readFileSync('/sys/fs/cgroup');
});
`,
    },
    {
      family: 'path-links',
      finding: /realpath|readlink|symlink|link-resolution|case-sensitiv/u,
      source: `import { readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import test from 'node:test';
test('resolves path links', () => {
  symlinkSync('target', 'link');
  realpathSync('link');
  readlinkSync('link');
});
`,
    },
  ];
  const processGroup = table.find((row) => row.family === 'process-group');
  const roots = [];

  try {
    const observed = {};
    const expected = {};
    for (const row of table) {
      const undeclared = writeFixtureRepo({
        [`tests/${row.family}-undeclared.test.mjs`]: row.source,
      });
      const posix = writeFixtureRepo({
        [`tests/${row.family}-posix.test.mjs`]: `// openkit-test-platform: posix
${row.source}`,
      });
      roots.push(undeclared, posix);
      observed[`${row.family}:undeclared`] = row.finding.test(
        validateTestGovernance(undeclared).join('\n')
      );
      observed[`${row.family}:posix`] = validateTestGovernance(posix);
      expected[`${row.family}:undeclared`] = true;
      expected[`${row.family}:posix`] = [];
    }
    const divergence = writeFixtureRepo({
      'tests/platform-divergence.test.mjs': `// openkit-test-platform-divergence
${processGroup.source}`,
    });
    const predicates = writeFixtureRepo({
      'tests/platform-predicates.test.mjs': `import test from 'node:test';
test.skipIf(process.platform === 'win32')('declared skipIf platform', () => {});
test.runIf(process.platform === 'linux')('declared runIf platform', () => {});
`,
    });
    roots.push(divergence, predicates);
    observed.divergence = validateTestGovernance(divergence);
    observed.predicates = validateTestGovernance(predicates);
    expected.divergence = [];
    expected.predicates = [];
    assert.deepEqual(observed, expected);
  } finally {
    for (const root of roots) rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance does not let one platform-guarded test exempt an unguarded process.kill', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/mixed-platform.test.mjs': `import test from 'node:test';
test.skipIf(process.platform === 'win32')('guarded', () => {});
test('unguarded kill', () => {
  process.kill(process.pid, 0);
});
`,
  });

  try {
    const text = validateTestGovernance(root).join('\n');
    assert.match(text, /process\.kill|process-group|signal/u);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance accepts container-subject pragma only under host placement', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const source = `// openkit-test-container-subject
import { spawnSync } from 'node:child_process';
import test from 'node:test';
test('runs docker', () => {
  spawnSync('docker', ['info']);
});
`;
  const roots = [];

  try {
    const observed = Object.fromEntries(
      ['absent', 'any', 'host'].map((placement) => {
        const files = { 'tests/container-subject.test.mjs': source };
        if (placement !== 'absent') {
          files['package.json'] = `${JSON.stringify({
            name: 'fixture',
            scripts: {
              'test:container-subject': `bash scripts/test-env.sh ${placement} node --test tests/container-subject.test.mjs`,
            },
          })}\n`;
        }
        const root = writeFixtureRepo(files);
        roots.push(root);
        const errors = validateTestGovernance(root);
        if (placement === 'host') return [placement, errors];
        const text = errors.join('\n');
        return [
          placement,
          {
            namesContainerFamily: /container runtime/i.test(text),
            namesRuntime: /\bdocker\b/i.test(text),
          },
        ];
      })
    );
    assert.deepEqual(observed, {
      absent: { namesContainerFamily: true, namesRuntime: true },
      any: { namesContainerFamily: true, namesRuntime: true },
      host: [],
    });
  } finally {
    for (const root of roots) rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance rejects unmapped execSync docker info despite container-subject pragma', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'tests/subject.test.mjs': `// openkit-test-container-subject
import { execSync } from 'node:child_process';
import test from 'node:test';
test('runs docker', () => {
  execSync('docker info');
});
`,
  });

  try {
    const text = validateTestGovernance(root).join('\n');
    assert.match(text, /container runtime/i);
    assert.match(text, /\bdocker\b/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance does not treat an echoed path as host placement', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      scripts: {
        'test:subject': 'echo tests/subject.test.mjs && bash scripts/test-env.sh host true',
      },
    })}\n`,
    'tests/subject.test.mjs': `// openkit-test-container-subject
import { spawnSync } from 'node:child_process';
import test from 'node:test';
test('runs docker', () => {
  spawnSync('docker', ['info']);
});
`,
  });

  try {
    const text = validateTestGovernance(root).join('\n');
    assert.match(text, /container runtime/i);
    assert.match(text, /\bdocker\b/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance does not host-map a test path echoed after the host command', async () => {
  const { validateTestGovernance } = await loadGovernance();
  const root = writeFixtureRepo({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      scripts: {
        'test:subject': 'bash scripts/test-env.sh host true && echo tests/subject.test.mjs',
      },
    })}\n`,
    'tests/subject.test.mjs': `// openkit-test-container-subject
import { spawnSync } from 'node:child_process';
import test from 'node:test';
test('runs docker', () => {
  spawnSync('docker', ['info']);
});
`,
  });

  try {
    const text = validateTestGovernance(root).join('\n');
    assert.match(text, /container runtime/i);
    assert.match(text, /\bdocker\b/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('validateTestGovernance CLI exits nonzero on findings', async () => {
  await loadGovernance();
  const root = writeFixtureRepo({
    'tests/catch-skip.test.mjs': `import test from 'node:test';
test('hidden skip', (t) => {
  try {
    throw new Error('missing');
  } catch {
    t.skip();
  }
});
`,
  });

  try {
    const result = spawnSync(process.execPath, [governanceScript, root], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.notEqual(result.status, null);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('runTestSuite authorizes skips only through file-bound declarations', async () => {
  const { runTestSuite } = await loadGovernance();
  const reporter = writeFixtureRepo({
    'tests/declared.test.mjs': `import test from 'node:test';
test.skipIf(process.env.OPENKIT_REAL_GATE !== '1')('leaf', () => {});
`,
    'report-flat.mjs': `process.stdout.write('ok 1 - undeclared # SKIP\\n');
`,
    'report-hierarchy.mjs': `process.stdout.write('ok 1 - tests/declared.test.mjs > declared suite > leaf # SKIP\\n');
`,
  });

  try {
    const deniedFileLess = runTestSuite({
      allowedSkipDeclarations: [],
      command: [process.execPath, join(reporter, 'report-flat.mjs')],
      discoveredTestFiles: [],
    });
    assert.ok(
      deniedFileLess.length > 0,
      'file-less TAP skip was accepted without a file-bound declaration'
    );
    const accepted = runTestSuite({
      allowedSkipDeclarations: [{ file: 'tests/declared.test.mjs', name: 'leaf' }],
      command: [process.execPath, join(reporter, 'report-hierarchy.mjs')],
      discoveredTestFiles: ['tests/declared.test.mjs'],
    });
    assert.deepEqual(accepted, []);
  } finally {
    rmSync(reporter, { force: true, recursive: true });
  }
});

test('runTestSuite does not authorize a skip title declared by a different file', async () => {
  await loadGovernance();
  const root = writeFixtureRepo({
    'tests/declared.test.mjs': `import test from 'node:test';
test.skipIf(process.platform === 'win32')('shared title', () => {});
`,
    'report.mjs': `process.stdout.write('ok 1 - shared title # SKIP\\n');
`,
  });

  try {
    const result = spawnSync(
      process.execPath,
      [governanceScript, '--run', '--', process.execPath, join(root, 'report.mjs')],
      { cwd: root, encoding: 'utf8' }
    );
    assert.notEqual(result.status, 0, 'duplicate skip title was authorized by another file');
    assert.notEqual(result.status, null);
    assert.match(result.stderr, /skip|undeclared|shared title/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('runTestSuite fails closed when a reporter path suffix-matches two declaring corpus files', async () => {
  await loadGovernance();
  const declared = `import test from 'node:test';
test.skipIf(process.platform === 'win32')('leaf', () => {});
`;
  const undeclared = `import test from 'node:test';
test('other', () => {});
`;
  const root = writeFixtureRepo({
    'pkg-a/src/shared.test.ts': declared,
    'pkg-b/src/shared.test.ts': undeclared,
    'report.mjs': `process.stdout.write('ok 1 - src/shared.test.ts > declared suite > leaf # SKIP\\n');
`,
  });

  try {
    const result = spawnSync(
      process.execPath,
      [governanceScript, '--run', '--', process.execPath, join(root, 'report.mjs')],
      { cwd: root, encoding: 'utf8' }
    );
    assert.notEqual(
      result.status,
      0,
      'ambiguous src/shared.test.ts suffix authorized a skip declared in only one file'
    );
    assert.notEqual(result.status, null);
    assert.match(result.stderr, /skip|undeclared|leaf/i);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('runTestSuite rejects Vitest skipped-test summary output', async () => {
  const { runTestSuite } = await loadGovernance();
  const reporter = writeFixtureRepo({
    'report.mjs': `process.stdout.write('\\n RUN  v4.1.4 /fixture\\n\\n\\n Test Files  1 skipped (1)\\n      Tests  1 skipped (1)\\n');
`,
  });

  try {
    const errors = runTestSuite({
      command: [process.execPath, join(reporter, 'report.mjs')],
    });
    assert.ok(errors.length > 0, 'Vitest skipped-test summary was accepted');
    assert.match(errors.join('\n'), /skip/i);
  } finally {
    rmSync(reporter, { force: true, recursive: true });
  }
});

test('runTestSuite rejects Vitest skipped-test summary even when a file-bound declaration exists', async () => {
  const { runTestSuite } = await loadGovernance();
  const reporter = writeFixtureRepo({
    'report.mjs': `process.stdout.write('\\n RUN  v4.1.4 /fixture\\n\\n\\n Test Files  1 skipped (1)\\n      Tests  1 skipped (1)\\n');
`,
  });

  try {
    const errors = runTestSuite({
      allowedSkipDeclarations: [{ file: 'src/file.test.ts', name: 'declared' }],
      command: [process.execPath, join(reporter, 'report.mjs')],
      discoveredTestFiles: ['src/file.test.ts'],
    });
    assert.ok(
      errors.length > 0,
      'Vitest skipped-test summary was accepted because a file-bound declaration existed'
    );
    assert.match(errors.join('\n'), /skip/i);
  } finally {
    rmSync(reporter, { force: true, recursive: true });
  }
});

test('runTestSuite retains full repository-scale reporter output', async () => {
  const { runTestSuite } = await loadGovernance();
  const reporter = writeFixtureRepo({
    'report.mjs': `process.stdout.write('ok 1 - ordinary test\\n'.repeat(100_000));
`,
  });

  try {
    const errors = runTestSuite({
      command: [process.execPath, join(reporter, 'report.mjs')],
    });
    assert.deepEqual(errors, []);
  } finally {
    rmSync(reporter, { force: true, recursive: true });
  }
});

for (const colored of [false, true]) {
  test(`runTestSuite attributes ${colored ? 'colored' : 'plain'} Turbo tap-flat skip lines by hierarchy component`, async () => {
    const { runTestSuite } = await loadGovernance();
    const line = '@openkit/nanocore:test: ok 1 - src/file.test.ts > declared suite > leaf # SKIP\n';
    const reporter = writeFixtureRepo({
      'report.mjs': `process.stdout.write(${JSON.stringify(colored ? `\u001b[90m${line.replace('ok 1', '\u001b[34mok 1')}\u001b[39m` : line)});
`,
    });

    try {
      const discoveredTestFiles = ['src/file.test.ts'];
      const observed = Object.fromEntries(
        [
          ['empty', []],
          ['unrelated', [{ file: 'src/file.test.ts', name: 'undeclared' }]],
          ['leaf', [{ file: 'src/file.test.ts', name: 'leaf' }]],
          ['suite', [{ file: 'src/file.test.ts', name: 'declared suite' }]],
        ].map(([id, allowedSkipDeclarations]) => {
          const errors = runTestSuite({
            allowedSkipDeclarations,
            command: [process.execPath, join(reporter, 'report.mjs')],
            discoveredTestFiles,
          });
          return [id, errors.length === 0];
        })
      );
      assert.deepEqual(observed, {
        empty: false,
        unrelated: false,
        leaf: true,
        suite: true,
      });
    } finally {
      rmSync(reporter, { force: true, recursive: true });
    }
  });
}

for (const color of ['FORCE_COLOR', 'NO_COLOR']) {
  for (const reporter of ['default', 'spec', 'tap']) {
    test(`root skip guard rejects a real undeclared Node skip with the ${reporter} reporter and ${color}=1`, () => {
      const root = writeFixtureRepo({
        'subject.test.mjs': `import test from 'node:test';
test.skip('real-undeclared', () => {});
`,
      });
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      delete env.FORCE_COLOR;
      delete env.NO_COLOR;
      delete env.NODE_DISABLE_COLORS;
      env[color] = '1';
      try {
        const result = spawnSync(
          process.execPath,
          [
            governanceScript,
            '--run',
            '--',
            process.execPath,
            '--test',
            ...(reporter === 'default' ? [] : [`--test-reporter=${reporter}`]),
            join(root, 'subject.test.mjs'),
          ],
          { cwd: root, encoding: 'utf8', env }
        );
        assert.equal(result.status, 1, result.stdout + result.stderr);
        const stdout = stripVTControlCharacters(result.stdout);
        assert.match(stdout, /(?:ℹ|#) skipped 1/);
        // Node's TAP reporter emits plain TAP even when color is forced.
        if (color === 'FORCE_COLOR' && reporter !== 'tap') assert.notEqual(result.stdout, stdout);
        if (color === 'NO_COLOR') assert.equal(result.stdout, stdout);
        assert.match(
          result.stderr,
          reporter === 'tap'
            ? /Test suite reported undeclared skip: real-undeclared/
            : /reported 1 skipped test\(s\) that cannot be attributed/
        );
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    });
  }
}

// scripts/README.md, Test Rules. Use the normal repository entry on actual Git changes.
function changes(r, env = {}) {
  return spawnSync(process.execPath, [governanceScript], {
    cwd: r.dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, OPENKIT_CHANGE_BASE: r.base, ...env },
  });
}

test('the repository gate sees committed row setup, staged configuration and untracked titles', (t) => {
  const r = repository(t);
  const storage = join(r.dir, 'apps/nanocore/src/storage');
  mkdirSync(storage, { recursive: true });
  const path = join(storage, 'actor.test.ts');
  writeFileSync(
    path,
    `core.prepare(
  'INSERT OR IGNORE INTO users (id) VALUES (?)'
).run('actor');
`
  );
  r.commit('direct actor setup');
  writeFileSync(
    join(storage, 'boot.spec.tsx'),
    `import {writeFileSync as write} from 'node:fs';
const file = join(workspaceRoot, 'config', 'workspace.jsonc');
write(file, '{}');
`
  );
  r.git('add', '-A');
  writeFileSync(
    join(r.dir, 'upgrade-1225.test.mjs'),
    `describe('upgrade (A-STO-20)', () => {
  it.each([1])('refuses invalid migration history (f20-additive-migration-proof)', () => {});
});
`
  );
  const result = changes(r);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /actor.test.ts:\d+: W1.*owner/);
  assert.match(result.stderr, /boot.spec.tsx:\d+: W2.*config.apply/);
  assert.match(result.stderr, /upgrade-1225.test.mjs:1: W3.*filename/);
  assert.match(result.stderr, /upgrade-1225.test.mjs:2: W3.*title/);
});

test('the repository gate refuses a Node test file that no runner selects', (t) => {
  const r = repository(t);
  const put = (file, body = "import test from 'node:test';\ntest('works', () => {});\n") => {
    mkdirSync(dirname(join(r.dir, file)), { recursive: true });
    writeFileSync(join(r.dir, file), body);
  };
  const workflow = '.github/workflows/ci.yml';
  put(workflow, readFileSync(join(repoRoot, workflow), 'utf8'));
  const selected = [
    'apps/nanocore/e2e/_lib/support.test.mjs',
    'apps/nanocore/e2e/provider-subscription-real-lifecycle-runner.test.mjs',
    'containers/workers/helper.test.mjs',
    'scripts/tool/tool.test.mjs',
    'tests/root.test.mjs',
  ];
  for (const file of selected) put(file);
  // A CI job runs this one on the host, so the root suite must not run it again.
  const onHost = 'scripts/docker/app-admin-recovery-smoke.test.mjs';
  put(
    onHost,
    "// openkit-test-container-subject\nimport test from 'node:test';\ntest('works', () => {});\n"
  );
  const call = "('works', () => {});\n";
  const strays = {
    'apps/nanohost/tests/stray.test.mjs': `import test from 'node:test';\ntest${call}`,
    'scripts/tool/required.test.cts': `const test = require('node:test');\ntest${call}`,
    'scripts/tool/imported.test.mts': `const { test } = await import('node:test');\ntest${call}`,
  };
  for (const [file, body] of Object.entries(strays)) put(file, body);
  // Vitest selects its own TypeScript tests, also when one names the Node runner in a text.
  const ofVitest = 'packages/tool/src/tool.test.ts';
  put(ofVitest, `import { test } from 'vitest';\ntest('reads node:test', () => 'node:test');\n`);
  r.commit('tests with and without a runner');

  const refused = changes(r);
  assert.equal(refused.status, 1, refused.stderr);
  for (const file of Object.keys(strays)) assert.ok(refused.stderr.includes(file), refused.stderr);
  for (const file of [...selected, onHost, ofVitest])
    assert.ok(!refused.stderr.includes(file), refused.stderr);

  for (const file of Object.keys(strays)) rmSync(join(r.dir, file));
  r.commit('no test without a runner');
  const accepted = changes(r);
  assert.equal(accepted.status, 0, accepted.stderr);
  const { files, host } = rootNodeInventory(r.dir);
  assert.deepEqual(files, selected);
  assert.deepEqual(
    host.map(({ file }) => file),
    [onHost]
  );
});

test('a container test in tests/ runs only in its host job, and the repository gate refuses it without one', (t) => {
  const r = repository(t);
  const file = 'tests/container.test.mjs';
  const workflow = join(r.dir, '.github/workflows/ci.yml');
  const jobs = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const job = jobs.match(/^ {2}app-image-admin-recovery:\n(?: {4}.*\n)*? {4}if: .*$/mu)[0];
  const command = `bash scripts/test-env.sh host node --test ${file}`;
  mkdirSync(dirname(workflow), { recursive: true });
  mkdirSync(join(r.dir, 'tests'));
  writeFileSync(
    join(r.dir, file),
    "// openkit-test-container-subject\nimport test from 'node:test';\ntest('works', () => {});\n"
  );
  writeFileSync(
    join(r.dir, 'package.json'),
    JSON.stringify({ name: 'fixture', scripts: { 'test:container': command } })
  );
  writeFileSync(workflow, `jobs:\n${job}\n    steps:\n      - run: true\n`);
  r.commit('a container test without a job');
  const refused = changes(r);
  assert.equal(refused.status, 1, refused.stderr);
  assert.ok(refused.stderr.includes(file), refused.stderr);

  writeFileSync(workflow, `jobs:\n${job}\n    steps:\n      - run: ${command}\n`);
  r.commit('its job');
  const accepted = changes(r);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(rootNodeInventory(r.dir), {
    files: [],
    host: [{ file, job: 'app-image-admin-recovery' }],
  });
});

test('only edits to setup or titles count and a reason covers only its damage write', (t) => {
  const r = repository(t);
  const file = join(r.dir, 'a.test.ts');
  const stock = `test('finding 17', () => {
  writeFileSync(
    join(root, 'config', 'workspace.jsonc'),
    'old'
  );
});
`;
  writeFileSync(file, stock);
  r.base = r.commit('old setup');
  writeFileSync(
    file,
    stock.replace(
      '});',
      `  // A-STO-20
  await config.apply(input);
  writeFileSync('catalog.json', '{'); // write-time-exception: malformed JSON cannot pass apply
  writeFileSync('latest.json', 'ok');
});`
    )
  );
  assert.equal(changes(r).status, 0);
  writeFileSync(
    file,
    stock.replace("'old'", "'new'") +
      `
appendFile('catalog.json', ''); // write-time-exception:
test('round 3', () => {}); // write-time-exception: named damage
`
  );
  const result = changes(r);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a.test.ts:4: W2/);
  assert.match(result.stderr, /a.test.ts:8: W2/);
  assert.match(result.stderr, /a.test.ts:9: W3/);
  assert.doesNotMatch(result.stderr, /a.test.ts:1: W3/);
});

test('a missing comparison cannot admit an empty change', (t) => {
  const result = changes(repository(t), { OPENKIT_CHANGE_BASE: `${'0'.repeat(39)}1` });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /comparison/);
});

test('awaited damage accepts its own reason and bound values are not SQL', (t) => {
  const r = repository(t);
  const storage = join(r.dir, 'apps/nanocore/src/storage');
  mkdirSync(storage, { recursive: true });
  writeFileSync(
    join(storage, 'fault.test.ts'),
    `await writeFile('catalog.json', '{'); // write-time-exception: invalid syntax is rejected by apply
db.prepare('SELECT ?').run('DELETE');
db.run('DELETE FROM users');
`
  );
  const result = changes(r);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fault.test.ts:3: W1/);
  assert.doesNotMatch(result.stderr, /fault.test.ts:[12]: W/);
});

test('restoring a working copy cannot conceal an indexed configuration write', (t) => {
  const r = repository(t);
  const path = join(r.dir, 'boot.test.ts');
  const stock = "writeFileSync('catalog.json', old);\n";
  writeFileSync(path, stock);
  r.base = r.commit('old setup');
  writeFileSync(path, `${stock}writeFileSync('server.jsonc', data);\n`);
  r.git('add', 'boot.test.ts');
  writeFileSync(path, stock);
  const result = changes(r);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /boot.test.ts:2: W2/);
  assert.doesNotMatch(result.stderr, /boot.test.ts:1: W2/);
});

test('a changed filename behind a fixed configuration directory is checked once', (t) => {
  const r = repository(t);
  const path = join(r.dir, 'config.test.ts');
  const stock = "const leaf = 'one.jsonc';\nwriteFileSync(join(root, 'config', leaf), data);\n";
  writeFileSync(path, stock);
  r.base = r.commit('existing configuration');
  writeFileSync(path, stock.replace('one.jsonc', 'two.jsonc'));
  const result = changes(r);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.match(/config.test.ts:1: W2/g)?.length, 1);
});

test('a named prepared read binds a string without executing it as SQL', (t) => {
  const r = repository(t);
  const storage = join(r.dir, 'apps/nanocore/src/storage');
  mkdirSync(storage, { recursive: true });
  writeFileSync(
    join(storage, 'bind.test.ts'),
    "const stmt = db.prepare('SELECT ?');\nstmt.run('DELETE');\n"
  );
  const result = changes(r);
  assert.equal(result.status, 0, result.stderr);
});
