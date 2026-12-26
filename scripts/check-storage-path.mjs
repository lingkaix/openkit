#!/usr/bin/env node
/**
 * Keeps database work on the one storage path of NanoCore.
 *
 * Main asks the storage worker through registered operations. Production code outside the storage
 * mechanism therefore opens no database, starts no transaction, and writes no receipt or audit row of
 * its own, and a table that a registered write changes has no other writer. Code that still does is
 * listed with its count in `storage-path-baseline.json`; a file may only lose entries.
 *
 * One file writes a table. A table that several files write is listed with their number. A table name
 * that is computed at run time names no table here, so this check does not see it.
 *
 * `--update` records lower counts and never higher ones.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const defaultRoot = resolve(import.meta.dirname, '..');
const { values: options } = parseArgs({
  options: {
    root: { type: 'string', default: defaultRoot },
    baseline: { type: 'string', default: join(import.meta.dirname, 'storage-path-baseline.json') },
    update: { type: 'boolean', default: false },
    create: { type: 'boolean', default: false },
    'check-owners': { type: 'boolean', default: false },
  },
});
const source = join(options.root, 'apps/nanocore/src');
const sourceRoot = resolve(source);

function isRegularFileUnder(baseDir, rel) {
  if (typeof rel !== 'string' || rel.trim().length === 0 || rel.includes('\\')) return false;
  const target = resolve(baseDir, rel);
  if (!target.startsWith(`${baseDir}${sep}`)) return false;
  const canonical = relative(baseDir, target).split(sep).join('/');
  if (rel !== canonical) return false;
  return existsSync(target) && statSync(target).isFile();
}

/** What each rule finds, and the only files that may do it. */
const RULES = {
  'native-database': {
    find: /\bfrom 'better-sqlite3'|\bfrom 'drizzle-orm\/better-sqlite3'|\.sqlite\b|\bnew Database\(/g,
    say: 'use a registered read or write through getCoreStorageClient; no database handle on Main',
    // Boot preparation runs before the storage worker starts and before a listener opens.
    owners: [
      'generative-kernel/app-database.ts',
      'generative-kernel/app-snapshot-worker.ts',
      'storage/boot-preparation.ts',
      'storage/control-store.ts',
      'storage/core-write-operation-table.ts',
      'storage/db.ts',
      'storage/migrate.ts',
      'storage/storage-worker.ts',
      'storage/user-database.ts',
    ],
  },
  transaction: {
    find: /\.transaction\(|['"`]\s*BEGIN\b/g,
    say: 'the storage worker owns every transaction; put the decision in a registered write',
    owners: ['storage/control-store.ts', 'storage/migrate.ts'],
  },
  'receipt-write': {
    find: /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+idempotency_requests\b/gi,
    say: 'declare `receipt` on the registered write; the operation table stores and replays it',
    owners: ['storage/core-write-operation-table.ts'],
  },
  'audit-write': {
    find: /\bINSERT(?:\s+OR\s+\w+)?\s+INTO\s+audit_events\b/gi,
    say: 'use appendAuditEvent inside the write, or recordServerAuditEvent and its siblings',
    owners: ['audit-events.ts'],
  },
  'second-writer': {
    say: 'a registered write owns this table; delete this statement or move it into that write',
    owners: ['generative-kernel/app-database.ts', 'storage/migrate.ts', 'storage/user-database.ts'],
  },
  'several-writers': {
    say: 'one file writes a table; put the write beside the others, or call the file that owns it',
    owners: [],
  },
  'test-support': {
    find: /\b(?:from|import)\s*\(?\s*'[^']*\/test-support\//g,
    say: 'production code uses no test support; this check does not read those directories',
    owners: [],
  },
  'retired-path': {
    find: /\/(?:control-store-worker(?:-client)?|core-write-ports|control-store-admission\w*)\.js'/g,
    say: 'this module is deleted; use the registered operation of the owner',
    owners: [],
  },
};

function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, (comment) =>
    comment.replace(/[^\n]/g, ' ')
  );
}

const WRITE =
  /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+[`"]?([a-z]\w+)/g;

/** Splits write statements: one that is prepared runs on a raw handle, any other in a storage write. */
function writeStatements(text) {
  return [...text.matchAll(WRITE)].map((match) => ({
    index: match.index,
    table: match[1],
    raw: /\.prepare(?:<[^(]*>)?\(\s*[`'"]\s*$/.test(text.slice(0, match.index)),
  }));
}

const found = {};
const places = {};
const sources = new Map();
for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.ts') || /\.(?:test|bench)\.ts$/.test(entry.name)) {
    continue;
  }
  const path = join(entry.parentPath, entry.name);
  const file = relative(source, path);
  if (file.startsWith('test-support/') || file.startsWith('storage/test-support/')) continue;
  sources.set(file, withoutComments(readFileSync(path, 'utf8')));
}
const lineOf = (file, index) => sources.get(file).slice(0, index).split('\n').length;
const statements = new Map([...sources].map(([file, text]) => [file, writeStatements(text)]));
const ownedTables = new Set(
  [...statements.values()].flat().flatMap(({ raw, table }) => (raw ? [] : [table]))
);
for (const [file, text] of sources) {
  for (const [rule, { find, owners }] of Object.entries(RULES)) {
    if (rule === 'several-writers') continue;
    if (owners.includes(file)) continue;
    const matches = find
      ? [...text.matchAll(find)]
      : statements.get(file).filter(({ raw, table }) => raw && ownedTables.has(table));
    const lines = matches.map(({ index }) => lineOf(file, index));
    if (lines.length === 0) continue;
    found[file] ??= {};
    found[file][rule] = lines.length;
    places[`${file} ${rule}`] = lines;
  }
}

const writers = Map.groupBy(
  [...statements].flatMap(([file, writes]) => writes.map((write) => ({ file, ...write }))),
  ({ table }) => table
);
for (const [table, writes] of writers) {
  const files = new Set(writes.map(({ file }) => file));
  if (files.size < 2) continue;
  found[`table ${table}`] = { 'several-writers': files.size };
  places[`table ${table} several-writers`] = writes.map(
    ({ file, index }) => `${file}:${lineOf(file, index)}`
  );
}

const sorted = (counts) =>
  `${JSON.stringify(Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`;
if (options.create) {
  writeFileSync(options.baseline, sorted(found));
}
const baseline = JSON.parse(readFileSync(options.baseline, 'utf8'));
let missingPaths = 0;
if (options['check-owners'] || resolve(options.root) === defaultRoot) {
  const seenOwners = new Set();
  for (const [rule, { owners }] of Object.entries(RULES)) {
    for (const owner of owners) {
      const key = `${rule}\0${owner}`;
      if (seenOwners.has(key)) continue;
      seenOwners.add(key);
      if (!isRegularFileUnder(sourceRoot, owner)) {
        missingPaths += 1;
        console.error(`apps/nanocore/src/${owner}: missing owner path for ${rule}`);
      }
    }
  }
}
if (!options.update && !options.create) {
  for (const file of Object.keys(baseline).sort()) {
    if (file.startsWith('table ')) continue;
    if (!isRegularFileUnder(sourceRoot, file)) {
      missingPaths += 1;
      console.error(
        `apps/nanocore/src/${file}: baseline path does not exist (run --update if removed, or update moved path)`
      );
    }
  }
}
let grown = 0;
for (const [file, rules] of Object.entries(found)) {
  for (const [rule, count] of Object.entries(rules)) {
    const allowed = baseline[file]?.[rule] ?? 0;
    if (count <= allowed) continue;
    grown += 1;
    const lines = places[`${file} ${rule}`].join(', ');
    console.error(
      `${rule === 'several-writers' ? file : `apps/nanocore/src/${file}`}: ${rule} ${count} (at most ${allowed}), at ${lines}: ${RULES[rule].say}`
    );
  }
}
if (options.update && grown === 0 && missingPaths === 0)
  writeFileSync(options.baseline, sorted(found));

const total = (counts) =>
  Object.values(counts).reduce(
    (sum, rules) => sum + Object.values(rules).reduce((a, b) => a + b, 0),
    0
  );
console.log(
  `storage path: ${grown} grown, ${total(found)} left in ${Object.keys(found).length} files (baseline ${total(baseline)})`
);
process.exitCode = grown === 0 && missingPaths === 0 ? 0 : 1;
