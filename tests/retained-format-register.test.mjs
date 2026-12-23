// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/** Reads one repository file. */
function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
}

const register = JSON.parse(read('docs/core/retained-format-register.json'));
const baseline = read('apps/nanocore/drizzle/extensions/nanohost/0000_baseline.sql');
const journal = JSON.parse(read('apps/nanocore/drizzle/extensions/nanohost/meta/_journal.json'));
const tables = [...baseline.matchAll(/^CREATE TABLE `([a-z_]+)`/gmu)].map((m) => m[1]).sort();
const rows = register.sqliteAuthorityFamilies;

const nativeLocation = /`server\/extensions\/nanohost\/state\.sqlite`:\s*([^;]+)/u;

/** Extracts the table names one row assigns to the NanoHost extension database. */
function nanoHostTables(row) {
  const match = row.predecessorLocation.match(nativeLocation);
  if (!match) return [];
  return [...match[1].matchAll(/`([a-z_]+)`/gu)].map((name) => name[1]);
}

// DEBT-277 covers the other physical names. A NanoHost name can occur in several files.
const databases = {
  NanoHost: 'extensions/nanohost',
  Core: 'core',
  Workspace: 'workspace',
  User: 'user',
  App: 'app',
  ServerWork: 'services/server-work',
  Communication: 'services/communication',
  SecurityTrigger: 'services/security-trigger',
};
const physicalPairs = new Set();
for (const [family, directory] of Object.entries(databases)) {
  const sql = read(`apps/nanocore/drizzle/${directory}/0000_baseline.sql`);
  const names = [...sql.matchAll(/^CREATE TABLE [`"]?([a-z_0-9]+)[`"]?\s*\(/gmu)];
  assert.ok(names.length, `no baseline tables found for ${family}`);
  for (const [, table] of names) {
    if (tables.includes(table)) physicalPairs.add(`${family}.${table}`);
  }
}

/** Each physical copy of a NanoHost table name has one owner in the register. */
function assertNoSecondNanoHostClaim(registerRows) {
  const claimed = new Map();
  function claim(family, table, row) {
    const key = `${family}.${table}`;
    assert.ok(physicalPairs.has(key), `no physical table for ${key} claimed by ${row.family}`);
    assert.ok(!claimed.has(key), `${key} claimed twice by ${claimed.get(key)} and ${row.family}`);
    claimed.set(key, row.family);
  }
  for (const row of registerRows) {
    const native = nanoHostTables(row);
    if (native.length) {
      assert.match(row.versionMarkerOrIdentity, /J\(extensions\/nanohost\)/u, row.family);
      for (const table of native) claim('NanoHost', table, row);
    }
    // Other files declare one or more physical owners after each quoted name.
    const references = row.predecessorLocation
      .replace(nativeLocation, '')
      .matchAll(/`([a-z_0-9]+)`(?:\s*\(([A-Za-z/]+)\))?/gu);
    for (const [, table, scope] of references) {
      if (!tables.includes(table)) continue;
      assert.ok(scope, `${table} is registered outside NanoHost by ${row.family} without a scope`);
      for (const family of scope.split('/')) {
        assert.notEqual(family, 'NanoHost', `${row.family} claims the NanoHost pair for ${table}`);
        claim(family, table, row);
      }
    }
  }
  const missing = [...physicalPairs].filter((key) => !claimed.has(key));
  assert.deepEqual(missing, [], 'unclaimed physical table pairs');
}

test('the retained-format register carries the complete SQLite authority table', () => {
  assert.equal(register.schemaVersion, 1);
  assert.equal(register.kind, 'openkit-retained-format-register/v1');
  assert.equal(register.owner, 'docs/core/storage.md');
  assert.equal(register.source, 'pre-reset retained-format register, SQLite authority families');
  assert.equal(rows.length, 52, 'all SQLite Authority Families rows are present');
  assert.deepEqual(register.ownerCodes, {
    L: 'pre-reset storage layout record ownership owner',
    E: 'pre-reset schema evolution record envelope owner',
    G: 'pre-reset knowledge store implementation owner',
    B: 'pre-reset workspace backup export import owner',
    D: 'pre-reset work data retention format owner',
    I: 'pre-reset nanocore config identity contract owner',
    V: 'pre-reset persistent worker volumes owner',
    F: 'pre-reset evaluation foundation owner',
    X: 'pre-reset durable execution and control store owner',
  });
  const serialized = JSON.stringify(register);
  assert.equal(serialized.includes('legacy:'), false, 'the register cites no archived location');
  assert.equal(
    serialized.includes('S/'),
    false,
    'archived specification citations do not use pre-reset short paths'
  );
  assert.equal(
    /\]\(20\d{6}-[^)]+\.md/u.test(serialized),
    false,
    'archived Markdown targets are absent'
  );
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), [
      'family',
      'predecessorLocation',
      'predecessorOwner',
      'class',
      'versionMarkerOrIdentity',
      'readerBoundary',
      'fixtureSources',
      'gapOrLimit',
    ]);
    for (const value of Object.values(row)) {
      assert.equal(typeof value, 'string');
      assert.notEqual(value.trim(), '', `${row.family} has an empty register field`);
    }
  }
});

/** Asserts the NanoHost physical-owner boundary for one migrated register shape. */
function assertNanoHostBoundary(registerRows) {
  const nanoHostRows = registerRows.filter((row) => nanoHostTables(row).length > 0);
  for (const row of nanoHostRows) {
    assert.match(row.versionMarkerOrIdentity, /J\(extensions\/nanohost\)/u, row.family);
    assert.doesNotMatch(row.versionMarkerOrIdentity, /J\(core\)/u, row.family);
    assert.match(row.predecessorOwner, /NanoHost|pre-reset NanoHost runtime owner|L;|V/u);
    const combinedRow = Object.values(row).join(' | ');
    for (const forbidden of ['Core physical owner', 'remain in Core', 'Core-owned']) {
      assert.equal(
        combinedRow.includes(forbidden),
        false,
        `${row.family} names forbidden Core ownership: ${forbidden}`
      );
    }
    assert.notEqual(row.readerBoundary.trim(), '');
    assert.notEqual(row.gapOrLimit.trim(), '');
  }
  assertNoSecondNanoHostClaim(registerRows);
}

test('the retained-format register places every NanoHost baseline table in the NanoHost journal', () => {
  assert.equal(tables.length, 19);
  assert.deepEqual(
    journal.entries.map((entry) => [entry.idx, entry.tag]),
    [
      [0, '0000_baseline'],
      [1, '0001_drop_participant_launches'],
    ]
  );
  const nanoHostRows = rows.filter((row) => nanoHostTables(row).length > 0);
  assert.equal(nanoHostRows.length, 6, 'the six distinct NanoHost authority rows are retained');
  const named = nanoHostRows.flatMap(nanoHostTables).sort();
  assert.deepEqual(named, tables, 'each NanoHost table is registered exactly once');
  assert.doesNotThrow(() => assertNanoHostBoundary(rows));
});

for (const field of ['predecessorOwner', 'readerBoundary', 'fixtureSources']) {
  test(`a NanoHost row rejects a Core ownership claim in ${field}`, () => {
    const mutated = rows.map((row) => ({ ...row }));
    const nanoHostRow = mutated.find((row) => nanoHostTables(row).length > 0);
    assert.ok(nanoHostRow, 'fixture has a NanoHost row to mutate');
    nanoHostRow[field] = `${nanoHostRow[field]}; Core physical owner`;
    assert.throws(() => assertNanoHostBoundary(mutated), /Core physical owner/u);
  });
}

test('a second database claiming a NanoHost table is rejected', () => {
  const mutated = rows.map((row) => ({ ...row }));
  const coreRow = mutated.find(
    (row) => nanoHostTables(row).length === 0 && row.predecessorLocation.includes('core.sqlite')
  );
  assert.ok(coreRow, 'fixture has a Core row to mutate');
  coreRow.predecessorLocation += '; `worker_storage_bindings`';
  assert.throws(() => assertNoSecondNanoHostClaim(mutated), /registered outside NanoHost/u);
});

test('each physical copy of a shared table needs its own claim', () => {
  assert.equal(physicalPairs.size, 26);
  const mutated = structuredClone(rows);
  const owner = mutated.find((row) => row.predecessorLocation.includes('(Workspace/ServerWork)'));
  assert.ok(owner);
  owner.predecessorLocation = owner.predecessorLocation.replace(
    '(Workspace/ServerWork)',
    '(Workspace)'
  );
  assert.throws(
    () => assertNoSecondNanoHostClaim(mutated),
    /ServerWork\.lifecycle_original_commits/u
  );
});

test('two rows cannot claim the same physical table in one database', () => {
  const owner = rows.find((row) => row.predecessorLocation.includes('(Workspace/ServerWork)'));
  assert.ok(owner);
  assert.throws(
    () => assertNoSecondNanoHostClaim([...rows, { ...owner, family: 'duplicate' }]),
    /Workspace\.lifecycle_original_commits claimed twice/u
  );
});

for (const database of ['server/db/core.sqlite', 'W/db/workspace.sqlite']) {
  test(`a ${database} row cannot claim the NanoHost copy of a shared table`, () => {
    const mutated = structuredClone(rows);
    const owner = mutated.find((row) => row.predecessorLocation === `\`${database}\``);
    assert.ok(owner);
    owner.predecessorLocation += '; `lifecycle_original_commits` (NanoHost)';
    assert.throws(() => assertNoSecondNanoHostClaim(mutated), /claims the NanoHost pair/u);
  });
}

test('the retained-format register keeps the Workspace repository supply family at its current owner', () => {
  const supplyRows = register.workspaceRepositorySupply;
  assert.equal(supplyRows.length, 1);
  const [row] = supplyRows;
  assert.deepEqual(Object.keys(row), Object.keys(rows[0]));
  assert.equal(row.family, 'Workspace repository supply');
  assert.equal(row.predecessorOwner, 'docs/core/agent-supply.md#workspace-repository-supply');
  assert.match(read('docs/core/agent-supply.md'), /^## Workspace Repository Supply$/mu);
  assert.match(row.versionMarkerOrIdentity, /openkit\.workspace-repository/u);
});
