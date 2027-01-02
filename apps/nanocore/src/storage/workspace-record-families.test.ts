import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import type { StorageReadTx } from './control-store.js';
import { ensureWorkspaceLayoutRoot } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { ownersOf, verifyWorkspaceCopy, WorkspaceCopy, withoutOwner } from './workspace-copy.js';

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
  expect(withoutOwner(WORKSPACE_RECORDS, copyWith())).toEqual([]);
  const tables = WORKSPACE_RECORDS.flatMap((records) => records.tables);
  expect(new Set(tables).size).toBe(tables.length);
  const known = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
  expect(tables.filter((table) => !known.includes(table))).toEqual([]);
});

it('gives every directory of a Workspace one owner, or leaves it out of every copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'nanocore-record-families-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  ensureWorkspaceLayoutRoot(root);
  const leftOut = WORKSPACE_RECORDS.flatMap((records) => records.leftOut ?? []);
  const paths = WORKSPACE_RECORDS.flatMap((records) => records.paths);
  for (const path of paths)
    expect(ownersOf(WORKSPACE_RECORDS, path.replace('*', 'x')), path).toHaveLength(1);

  // A directory that only leads to directories with owners has no files of its own.
  const leads = (directory: string) => paths.some((path) => path.startsWith(`${directory}/`));
  const directories = readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) =>
    relative(root, join(entry.parentPath, entry.name))
  );
  expect(
    directories.filter(
      (directory) =>
        !leads(directory) &&
        !leftOut.includes(directory.split('/')[0]!) &&
        ownersOf(WORKSPACE_RECORDS, `${directory}/file`).length !== 1
    )
  ).toEqual([]);
});

it('says for every table and path of a Workspace once what an export does with it', () => {
  for (const { name, tables, paths, exports } of WORKSPACE_RECORDS) {
    const { rows = [], written = [], leftOut = {} } = exports;
    expect([...rows, ...written, ...Object.keys(leftOut)].sort(), name).toEqual(
      [...tables, ...paths].sort()
    );
    expect(
      Object.values(leftOut).filter((reason) => !reason.trim()),
      name
    ).toEqual([]);
    expect(Boolean(exports.write), name).toBe(written.length > 0);
  }
});

it('refuses a copy with records that no owner reads', async () => {
  const { sqlite, copyWith } = newWorkspaceDatabase();
  for (const file of ['new-feature/state.json', 'evidence/new.json', 'evidence/backend/new/1'])
    await expect(verifyWorkspaceCopy(WORKSPACE_RECORDS, copyWith(file))).rejects.toThrow(file);
  sqlite.exec('CREATE TABLE new_feature (id TEXT PRIMARY KEY)');
  await expect(verifyWorkspaceCopy(WORKSPACE_RECORDS, copyWith())).rejects.toThrow('new_feature');
});
