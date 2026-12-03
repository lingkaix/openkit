import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sqlTableDefinitions } from '../scripts/lib/storage-fitness-oracles.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DRIZZLE = 'apps/nanocore/drizzle';

/** Reads one repository file. */
function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
}

const register = read('docs/specs/20261017-retained_format_register.md');

/** Reads only the explicit current journal and table list from each SQLite family row. */
function sqliteRows() {
  const section = register.split('### SQLite Authority Families')[1].split('\n### ')[0];
  const rows = [];
  for (const line of section.split('\n')) {
    if (!line.startsWith('| ')) continue;
    const [family, , association, owner, , marker] = line.split(' | ');
    if (['Current journal tables', '---', '—'].includes(association)) continue;
    assert.match(
      association,
      /^`J\([a-z-]+(?:\/[a-z0-9-]+)?\)`(?:, `J\([a-z-]+(?:\/[a-z0-9-]+)?\)`)*: `[a-z_][a-z0-9_]*`(?:, `[a-z_][a-z0-9_]*`)*$/u,
      family
    );
    const [journals, names] = association.split(': ');
    rows.push({
      family,
      owner,
      marker,
      journals: [...journals.matchAll(/`J\(([^)]+)\)`/gu)].map((match) => match[1]),
      tables: [...names.matchAll(/`([^`]+)`/gu)].map((match) => match[1]),
    });
  }
  return rows;
}

test('every baseline table belongs to a register family in its owner database', () => {
  const ownersByTable = new Map();
  for (const { journals, tables } of sqliteRows()) {
    for (const table of tables) {
      const owners = ownersByTable.get(table) ?? new Set();
      for (const journal of journals) owners.add(journal);
      ownersByTable.set(table, owners);
    }
  }
  const findings = [];
  const files = globSync(`${DRIZZLE}/**/0000_baseline.sql`, { cwd: ROOT }).sort();
  assert.ok(files.length > 0, 'no owner baselines found');
  for (const file of files) {
    const journal = relative(DRIZZLE, dirname(file)).replaceAll('\\', '/');
    const definitions = sqlTableDefinitions(read(file));
    assert.ok(definitions.length > 0, `${file}: no table definitions found`);
    for (const { name, line } of definitions) {
      if (!ownersByTable.get(name)?.has(journal)) {
        findings.push(`${file}:${line} INV-2/INV-15 ${name}: no table family for ${journal}`);
      }
    }
  }
  assert.ok(findings.length === 0, `\n${findings.join('\n')}`);
});

test('the retained-format register places every NanoHost baseline table in the NanoHost journal', () => {
  const nanoHost = 'extensions/nanohost';
  const directory = `${DRIZZLE}/${nanoHost}`;
  const journal = JSON.parse(read(`${directory}/meta/_journal.json`));
  const tables = sqlTableDefinitions(read(`${directory}/0000_baseline.sql`))
    .map((table) => table.name)
    .sort();
  assert.equal(tables.length, 16);
  assert.deepEqual(
    journal.entries.map((entry) => [entry.idx, entry.tag]),
    [[0, '0000_baseline']]
  );
  const allRows = sqliteRows();
  const rows = allRows.filter((row) => row.journals.includes(nanoHost));
  const named = rows.flatMap((row) => row.tables);
  assert.deepEqual(named.sort(), tables, 'each NanoHost table is registered exactly once');
  for (const row of rows) {
    assert.match(row.marker, /J\(extensions\/nanohost\)/u, row.family);
    assert.doesNotMatch(
      `${row.owner} ${row.marker}`,
      /J\(core\)|Core physical owner|remain in Core|Core-owned/u,
      row.family
    );
  }
  for (const row of allRows)
    if (row.journals.some((journal) => journal !== nanoHost))
      for (const table of tables)
        assert.ok(!row.tables.includes(table), `${table} is registered outside NanoHost`);
});
