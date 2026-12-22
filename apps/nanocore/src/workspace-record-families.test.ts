import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import type { StorageReadTx } from './storage/control-store.js';
import { ensureWorkspaceLayoutRoot } from './storage/fs-layout.js';
import { applyNativeScopeMigrations } from './storage/migrate.js';
import { requireOwners, WorkspaceCopy } from './storage/workspace-copy.js';
import { WORKSPACE_RECORDS } from './workspace-record-families.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function newWorkspaceDatabase() {
  const sqlite = new Database(':memory:');
  cleanup.push(() => sqlite.close());
  applyNativeScopeMigrations(sqlite, 'workspace');
  const tx: StorageReadTx = {
    get: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).get(...params) as T,
    all: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).all(...params) as T[],
  };
  return { sqlite, copyWith: (...files: string[]) => copy(tx, files) };
}
const copy = (tx: StorageReadTx, files: readonly string[]) =>
  new WorkspaceCopy('ws_guard', '/nowhere', new Set(files), tx);

it('gives every table of a Workspace one owner that reads it from a copy', () => {
  const { sqlite, copyWith } = newWorkspaceDatabase();
  expect(() => requireOwners(WORKSPACE_RECORDS, copyWith())).not.toThrow();
  const tables = WORKSPACE_RECORDS.flatMap((records) => records.tables);
  expect(new Set(tables).size).toBe(tables.length);
  const known = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
  expect(tables.filter((table) => !known.includes(table))).toEqual([]);
});

it('gives every directory of a Workspace one owner, or leaves it out of every copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'nanocore-record-families-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  ensureWorkspaceLayoutRoot(root);
  const paths = WORKSPACE_RECORDS.flatMap((records) => [
    ...records.paths,
    ...(records.leftOut ?? []),
  ]);
  expect(new Set(paths).size).toBe(paths.length);
  const directories = readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) =>
    relative(root, join(entry.parentPath, entry.name))
  );
  expect(
    directories.filter(
      (directory) => !paths.some((path) => directory === path || directory.startsWith(`${path}/`))
    )
  ).toEqual([]);
});

it('refuses a copy with records that no owner reads', () => {
  const { sqlite, copyWith } = newWorkspaceDatabase();
  expect(() => requireOwners(WORKSPACE_RECORDS, copyWith('new-feature/state.json'))).toThrow(
    'new-feature/state.json'
  );
  sqlite.exec('CREATE TABLE new_feature (id TEXT PRIMARY KEY)');
  expect(() => requireOwners(WORKSPACE_RECORDS, copyWith())).toThrow('new_feature');
});
