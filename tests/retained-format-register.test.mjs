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

/** Extracts the table names one row assigns to the NanoHost extension database. */
function nanoHostTables(row) {
  const match = row.predecessorLocation.match(
    /`server\/extensions\/nanohost\/state\.sqlite`:\s*([^;]+)/u
  );
  if (!match) return [];
  return [...match[1].matchAll(/`([a-z_]+)`/gu)].map((name) => name[1]);
}

/** Asserts that no non-NanoHost row claims a NanoHost baseline table. */
function assertNoSecondNanoHostClaim(registerRows) {
  const nanoHostRowTables = registerRows.flatMap(nanoHostTables);
  for (const row of registerRows) {
    if (nanoHostTables(row).length > 0) continue;
    for (const table of nanoHostRowTables) {
      assert.equal(
        row.predecessorLocation.includes(`\`${table}\``),
        false,
        `${table} is registered outside NanoHost by ${row.family}`
      );
    }
  }
}

test('the retained-format register carries the complete SQLite authority table', () => {
  assert.equal(register.schemaVersion, 1);
  assert.equal(register.kind, 'openkit-retained-format-register/v1');
  assert.equal(register.owner, 'docs/core/storage.md');
  assert.equal(
    register.source,
    'legacy:docs/specs/20261017-retained_format_register.md#sqlite-authority-families'
  );
  assert.equal(rows.length, 45, 'all SQLite Authority Families rows are present');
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

test('the retained-format register places every NanoHost baseline table in the NanoHost journal', () => {
  assert.equal(tables.length, 14);
  assert.deepEqual(
    journal.entries.map((entry) => [entry.idx, entry.tag]),
    [[0, '0000_baseline']]
  );
  const nanoHostRows = rows.filter((row) => nanoHostTables(row).length > 0);
  assert.equal(nanoHostRows.length, 3, 'the three distinct NanoHost authority rows are retained');
  const named = nanoHostRows.flatMap(nanoHostTables).sort();
  assert.deepEqual(named, tables, 'each NanoHost table is registered exactly once');
  for (const row of nanoHostRows) {
    assert.match(row.versionMarkerOrIdentity, /J\(extensions\/nanohost\)/u, row.family);
    assert.doesNotMatch(row.versionMarkerOrIdentity, /J\(core\)/u, row.family);
    assert.match(row.predecessorOwner, /NanoHost|S\/20260802-nanohost_runtime_and_transport|L;|V/u);
    assert.notEqual(row.readerBoundary.trim(), '');
    assert.notEqual(row.gapOrLimit.trim(), '');
  }
  assert.doesNotThrow(() => assertNoSecondNanoHostClaim(rows));
});

test('a second database claiming a NanoHost table is rejected', () => {
  const mutated = rows.map((row) => ({ ...row }));
  const coreRow = mutated.find(
    (row) => nanoHostTables(row).length === 0 && row.predecessorLocation.includes('core.sqlite')
  );
  assert.ok(coreRow, 'fixture has a Core row to mutate');
  coreRow.predecessorLocation += '; `worker_storage_bindings`';
  assert.throws(() => assertNoSecondNanoHostClaim(mutated), /registered outside NanoHost/u);
});
