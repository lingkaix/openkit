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
  assert.deepEqual(register.ownerCodes, {
    L: 'legacy:docs/specs/20260703-storage_layout_record_ownership.md',
    E: 'legacy:docs/specs/20260703-schema_evolution_record_envelope.md',
    G: 'legacy:docs/specs/20260703-knowledge_store_implementation.md',
    B: 'legacy:docs/specs/20260704-workspace_backup_export_import.md',
    D: 'legacy:docs/specs/20260921-work_data_retention_format.md',
    I: 'legacy:docs/specs/20260628-nanocore_config_identity_contract.md',
    V: 'legacy:docs/specs/20260910-persistent_worker_volumes.md',
    F: 'legacy:docs/specs/20261017-evaluation_foundation.md',
    X: 'legacy:docs/specs/20261019-durable_execution_and_control_store.md',
  });
  const serialized = JSON.stringify(register);
  assert.equal(
    serialized.includes('S/'),
    false,
    'archived specification citations use legacy markers'
  );
  assert.equal(
    /\]\(20\d{6}-[^)]+\.md/u.test(serialized),
    false,
    'archived Markdown targets use legacy markers'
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
    assert.match(
      row.predecessorOwner,
      /NanoHost|legacy:docs\/specs\/20260802-nanohost_runtime_and_transport|L;|V/u
    );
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
  assert.equal(tables.length, 14);
  assert.deepEqual(
    journal.entries.map((entry) => [entry.idx, entry.tag]),
    [[0, '0000_baseline']]
  );
  const nanoHostRows = rows.filter((row) => nanoHostTables(row).length > 0);
  assert.equal(nanoHostRows.length, 3, 'the three distinct NanoHost authority rows are retained');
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
