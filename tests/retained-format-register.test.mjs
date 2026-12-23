// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const root = new URL('..', import.meta.url);
const migrations = new URL('apps/nanocore/drizzle/', root);
const register = JSON.parse(
  readFileSync(new URL('docs/core/retained-format-register.json', root), 'utf8')
);
const families = Object.values(register)
  .filter((value) => Array.isArray(value) && typeof value[0] === 'object')
  .flat();

/** Applies every migration of one database and lists the tables that it then has. */
function tablesOf(directory) {
  const folder = new URL(`${directory}/`, migrations);
  const database = new DatabaseSync(':memory:');
  for (const name of readdirSync(folder)
    .filter((entry) => entry.endsWith('.sql'))
    .sort())
    database.exec(readFileSync(new URL(name, folder), 'utf8'));
  const rows = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();
  database.close();
  assert.ok(rows.length > 0, `${directory} has no tables`);
  return new Set(rows.map(({ name }) => name));
}

const databases = {
  NanoHost: tablesOf('extensions/nanohost'),
  Core: tablesOf('core'),
  Workspace: tablesOf('workspace'),
  User: tablesOf('user'),
  App: tablesOf('app'),
};
const files = {
  'server/extensions/nanohost/state.sqlite': 'NanoHost',
  'server/db/core.sqlite': 'Core',
  'W/db/workspace.sqlite': 'Workspace',
  'users/<userId>/db/user.sqlite': 'User',
};

/** Lists each table that one location places in a named database: `file`: `table`, or `table` (Database/Database). */
function placedTables(location) {
  const placed = [];
  for (const [, file, list] of location.matchAll(/`([^`]+\.sqlite)`: ((?:`[a-z_0-9]+`(?:, )?)+)/gu))
    for (const [, table] of list.matchAll(/`([a-z_0-9]+)`/gu)) placed.push([files[file], table]);
  for (const [, file, table] of location.matchAll(/`([^`:]+\.sqlite): ([a-z_0-9]+)/gu))
    placed.push([files[file], table]);
  for (const [, table, scopes] of location.matchAll(/`([a-z_0-9]+)` \(([A-Z][A-Za-z/]+)\)/gu))
    for (const scope of scopes.split('/')) placed.push([scope, table]);
  return placed;
}

/** The GitHub anchor of each heading of one Markdown file. */
function anchorsOf(path) {
  const headings = readFileSync(new URL(path, root), 'utf8').matchAll(/^#+ (.+)$/gmu);
  return [...headings].map(([, heading]) =>
    heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/\s/gu, '-')
  );
}

test('each family is listed once and has every field filled', () => {
  const names = families.map(({ family }) => family);
  assert.ok(names.length > 0);
  assert.deepEqual(
    names.filter((name, index) => names.indexOf(name) !== index),
    []
  );
  const fields = Object.keys(families[0]);
  for (const row of families) {
    assert.deepEqual(Object.keys(row), fields, row.family);
    for (const [field, value] of Object.entries(row))
      assert.ok(typeof value === 'string' && value.trim() !== '', `${row.family}: ${field}`);
  }
});

test('each NanoHost table belongs to exactly one family', () => {
  const claims = families.flatMap(({ predecessorLocation }) =>
    placedTables(predecessorLocation)
      .filter(([database]) => database === 'NanoHost')
      .map(([, table]) => table)
  );
  assert.deepEqual(claims.sort(), [...databases.NanoHost].sort());
});

test('a table that a family places in a database exists there', () => {
  const absent = families.flatMap(({ family, predecessorLocation }) =>
    placedTables(predecessorLocation)
      .filter(([database, table]) => !databases[database]?.has(table))
      .map(([database, table]) => `${family}: ${database}.${table}`)
  );
  assert.deepEqual(absent, []);
});

test('each file and heading that a family names as owner or reader exists', () => {
  const absent = [];
  for (const { family, predecessorOwner, readerBoundary } of families) {
    const references = `${predecessorOwner}\n${readerBoundary}`.matchAll(
      /((?:[\w.-]+\/)+[\w.-]+\.(?:tsx?|rs|md|mjs|json|sql))(?:#([\w-]+))?/gu
    );
    for (const [reference, named, heading] of references) {
      const path = named
        .replace(/^C\//u, 'apps/nanocore/src/')
        .replace(/^API\//u, 'packages/app-api-schemas/src/')
        .replace(/^P\//u, 'packages/protocol/')
        .replace(/^\.\.\//u, 'docs/');
      if (!existsSync(new URL(path, root)) || (heading && !anchorsOf(path).includes(heading)))
        absent.push(`${family}: ${reference}`);
    }
  }
  assert.deepEqual(absent, []);
});
