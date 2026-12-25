// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('..', import.meta.url);
const migrations = new URL('apps/nanocore/drizzle/', root);
const register = JSON.parse(
  readFileSync(new URL('docs/core/retained-format-register.json', root), 'utf8')
);
const families = Object.values(register)
  .filter((value) => Array.isArray(value) && typeof value[0] === 'object')
  .flat();

/** The first identifier of `text`, and what follows it. */
function identifier(text) {
  const source = text.trimStart();
  const match = source.match(/^(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_]\w*))/u);
  if (!match) return null;
  return {
    name: match[1] ?? match[2] ?? match[3] ?? match[4],
    rest: source.slice(match[0].length),
  };
}

/** SQL statements, with comments removed and each statement ended by `;` outside quotes and parentheses. */
function statementsOf(sql) {
  const stripped = sql.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/--[^\n]*/gu, ' ');
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (const char of stripped) {
    if (quote) {
      if (char === quote) quote = null;
      current += char;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ';' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Ordinary column names in a CREATE TABLE body. A generated column is not one of them. */
function columnsOf(body) {
  const columns = [];
  let depth = 0;
  let quote = null;
  let part = '';
  const push = (text) => {
    const id = identifier(text);
    if (!id) return;
    const kind = id.name.toUpperCase();
    if (['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN'].includes(kind)) return;
    if (/\bGENERATED\b/iu.test(text)) return;
    columns.push(id.name);
  };
  for (const char of body) {
    if (quote) {
      if (char === quote) quote = null;
      part += char;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      part += char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      push(part);
      part = '';
      continue;
    }
    part += char;
  }
  push(part);
  return columns;
}

/**
 * Lists the tables and `table.column` names that the migrations of one database leave behind.
 * Reads CREATE TABLE, ALTER TABLE ADD COLUMN, RENAME TO and DROP TABLE from the migration text.
 * An ALTER TABLE or CREATE TABLE it does not read fails the check.
 */
function tablesOf(directory) {
  const folder = new URL(`${directory}/`, migrations);
  const tables = new Map();
  for (const name of readdirSync(folder)
    .filter((entry) => entry.endsWith('.sql'))
    .sort()) {
    for (const statement of statementsOf(readFileSync(new URL(name, folder), 'utf8'))) {
      const create = statement.match(
        /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+)\s*\(([\s\S]*)\)\s*$/iu
      );
      if (create) {
        tables.set(identifier(create[1]).name, columnsOf(create[2]));
        continue;
      }
      const added = statement.match(/^ALTER\s+TABLE\s+(\S+)\s+ADD\s+(?:COLUMN\s+)?(\S+)/iu);
      if (added) {
        tables.get(identifier(added[1]).name).push(identifier(added[2]).name);
        continue;
      }
      const renamed = statement.match(/^ALTER\s+TABLE\s+(\S+)\s+RENAME\s+TO\s+(\S+)/iu);
      if (renamed) {
        const from = identifier(renamed[1]).name;
        tables.set(identifier(renamed[2]).name, tables.get(from));
        tables.delete(from);
        continue;
      }
      const dropped = statement.match(/^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\S+)/iu);
      if (dropped) {
        tables.delete(identifier(dropped[1]).name);
        continue;
      }
      if (/^ALTER\s+TABLE\b/iu.test(statement)) {
        assert.fail(`${name} leaves an ALTER TABLE unread: ${statement.slice(0, 80)}`);
      }
      if (/^CREATE\s+TABLE\b/iu.test(statement)) {
        assert.fail(`${name} leaves a CREATE TABLE unread: ${statement.slice(0, 80)}`);
      }
    }
  }
  const names = new Set();
  for (const [table, columns] of tables) {
    names.add(table);
    for (const column of columns) names.add(`${table}.${column}`);
  }
  assert.ok(names.size > 0, `${directory} has no tables`);
  return names;
}

const databases = {
  NanoHost: tablesOf('extensions/nanohost'),
  ServerKnowledge: tablesOf('services/server-knowledge'),
  Core: tablesOf('core'),
  Workspace: tablesOf('workspace'),
  User: tablesOf('user'),
  App: tablesOf('app'),
};
const files = {
  'server/extensions/nanohost/state.sqlite': 'NanoHost',
  'server/knowledge/knowledge.sqlite': 'ServerKnowledge',
  'server/db/core.sqlite': 'Core',
  'W/db/ws_<workspaceId>.gen_<generation>.sqlite': 'Workspace',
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
