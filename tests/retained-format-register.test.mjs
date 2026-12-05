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

test('the retained-format register places every NanoHost baseline table in the NanoHost journal', () => {
  assert.equal(tables.length, 14);
  assert.deepEqual(
    journal.entries.map((entry) => [entry.idx, entry.tag]),
    [[0, '0000_baseline']]
  );
  assert.equal(register.schemaVersion, 1);
  assert.equal(register.kind, 'openkit-retained-format-register/v1');
  assert.equal(register.owner, 'docs/core/storage.md');
  const rows = register.sqliteAuthorityFamilies.filter(
    (family) => family.database === 'server/extensions/nanohost/state.sqlite'
  );
  assert.equal(rows.length, 1, 'NanoHost has exactly one registered authority family');
  assert.equal(rows[0].journal, 'extensions/nanohost');
  assert.deepEqual(
    rows[0].tables.slice().sort(),
    tables,
    'each NanoHost table is registered exactly once'
  );
});
