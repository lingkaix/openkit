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

/** Applies every migration of one database and lists the tables and `table.column` names that it then has. */
function tablesOf(directory) {
  const folder = new URL(`${directory}/`, migrations);
  const database = new DatabaseSync(':memory:');
  for (const name of readdirSync(folder)
    .filter((entry) => entry.endsWith('.sql'))
    .sort())
    database.exec(readFileSync(new URL(name, folder), 'utf8'));
  const rows = database
    .prepare(
      `SELECT t.name AS name, c.name AS "column" FROM sqlite_master AS t, pragma_table_info(t.name) AS c
       WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'`
    )
    .all();
  database.close();
  assert.ok(rows.length > 0, `${directory} has no tables`);
  return new Set(rows.flatMap(({ name, column }) => [name, `${name}.${column}`]));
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

/**
 * Lists each table, or `table.column`, that one location places in a database.
 *
 * A location has two forms: a database and its tables (`file`: `table`, `table` or Core/User SQLite: `table`), and a table and its databases (`table` (Core/User)).
 */
function placedTables(location) {
  const placed = [];
  const list = '((?:`[a-z_0-9.]+`(?:, | and )?)+)';
  const quoted = (names) => [...names.matchAll(/`([a-z_0-9.]+)`/gu)].map(([, name]) => name);
  for (const [, file, names] of location.matchAll(
    new RegExp(`\`([^\`]+\\.sqlite)\`: ${list}`, 'gu')
  ))
    for (const name of quoted(names)) placed.push([files[file] ?? file, name]);
  for (const [, scopes, names] of location.matchAll(
    new RegExp(`([A-Za-z/]+) SQLite: ${list}`, 'gu')
  ))
    for (const scope of scopes.split('/'))
      for (const name of quoted(names)) placed.push([scope, name]);
  for (const [, name, scopes] of location.matchAll(/`([a-z_0-9.]+)` \(([A-Z][A-Za-z/]+)\)/gu))
    for (const scope of scopes.split('/')) placed.push([scope, name]);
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

test('each NanoHost table, and each copy of it in another database, belongs to exactly one family', () => {
  const names = new Set([...databases.NanoHost].filter((name) => !name.includes('.')));
  const copies = Object.entries(databases).flatMap(([database, tables]) =>
    [...names].filter((name) => tables.has(name)).map((name) => `${database}.${name}`)
  );
  const claims = families.flatMap(({ predecessorLocation }) =>
    placedTables(predecessorLocation)
      .filter(([, name]) => names.has(name))
      .map(([database, name]) => `${database}.${name}`)
  );
  assert.deepEqual(claims.sort(), copies.sort());
});

test('a family with a NanoHost table names the migration journal of that database', () => {
  for (const { family, predecessorLocation, versionMarkerOrIdentity } of families) {
    if (!placedTables(predecessorLocation).some(([database]) => database === 'NanoHost')) continue;
    assert.match(versionMarkerOrIdentity, /J\(extensions\/nanohost\)/u, family);
    assert.doesNotMatch(versionMarkerOrIdentity, /J\((?!extensions\/nanohost\))/u, family);
  }
});

test('each table that a family names is placed in a database and exists there', () => {
  const wrong = [];
  for (const { family, predecessorLocation } of families) {
    const placed = placedTables(predecessorLocation);
    for (const [database, name] of placed)
      if (!databases[database]?.has(name)) wrong.push(`${family}: ${database} has no ${name}`);
    // A name in a form that `placedTables` does not read must not pass unchecked.
    const tables = new Set(placed.map(([, name]) => name.split('.')[0]));
    for (const [name] of predecessorLocation.matchAll(/(?<![\w.])[a-z]+(?:_[a-z0-9]+)+/gu))
      if (!tables.has(name)) wrong.push(`${family}: ${name} is not placed in a database`);
  }
  assert.deepEqual(wrong, []);
});

test('the format of the Workspace repository supply has its family', () => {
  const source = readFileSync(
    new URL('apps/nanocore/src/workspace/repository-source.ts', root),
    'utf8'
  );
  const [, extension] = source.match(/WORKSPACE_REPOSITORY_EXTENSION = '([^']+)'/u);
  const owners = families.filter(({ versionMarkerOrIdentity }) =>
    versionMarkerOrIdentity.includes(`"${extension}"`)
  );
  assert.deepEqual(
    owners.map(({ predecessorOwner }) => predecessorOwner),
    ['docs/core/agent-supply.md#workspace-repository-supply']
  );
});

test('each file and heading that a family names as owner or reader exists', () => {
  const wrong = [];
  for (const { family, predecessorOwner, readerBoundary } of families) {
    const text = `${predecessorOwner}\n${readerBoundary}`;
    const file = /((?:[\w.-]+\/)+[\w.-]+\.(?:tsx?|rs|md|mjs|json|sql))(?:#([\w-]+))?/gu;
    for (const [reference, named, heading] of text.matchAll(file)) {
      const path = named
        .replace(/^C\//u, 'apps/nanocore/src/')
        .replace(/^API\//u, 'packages/app-api-schemas/src/')
        .replace(/^P\//u, 'packages/protocol/')
        .replace(/^\.\.\//u, 'docs/');
      if (!existsSync(new URL(path, root)) || (heading && !anchorsOf(path).includes(heading)))
        wrong.push(`${family}: ${reference}`);
    }
    // A short path in another form, such as a group in braces, must not pass unchecked.
    for (const [rest] of text.replace(file, '').matchAll(/\b(?:C|API|P)\/\S*/gu))
      wrong.push(`${family}: write ${rest} as one path for each file`);
  }
  assert.deepEqual(wrong, []);
});
