import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../../policy/admitted-document.js';
import { shutdownAllCoreStorageClients } from '../core-write-entry.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from '../fs-layout.js';

const TIME = '2026-12-22T00:00:00.000Z';

/** One data root with a Core database, one Workspace and its active members. */
export interface StorageFixture {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly memberIds: readonly string[];
  /** Direct connections, for arranging and inspecting rows only. */
  readonly core: Database.Database;
  readonly workspace: Database.Database;
  readonly close: () => Promise<void>;
}

function openBaseline(path: string, family: 'core' | 'user' | 'workspace'): Database.Database {
  mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma('journal_mode = WAL');
  const journal = JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../drizzle/${family}/meta/_journal.json`, import.meta.url)),
      'utf8'
    )
  ) as { readonly entries: ReadonlyArray<{ readonly tag: string }> };
  for (const entry of journal.entries) {
    sqlite.exec(
      readFileSync(
        fileURLToPath(new URL(`../../../drizzle/${family}/${entry.tag}.sql`, import.meta.url)),
        'utf8'
      )
    );
  }
  // Each test arranges only the rows that it needs.
  sqlite.pragma('foreign_keys = OFF');
  return sqlite;
}

/** Gives one person the database that holds what only they read, such as their read receipts. */
export function addUserDatabase({ dataRoot }: StorageFixture, userId: string): void {
  openBaseline(userDbPath(dataRoot, userId), 'user').close();
}

/** Creates a data root on the current baselines. The first member owns the Workspace. */
export function createStorageFixture(memberIds: readonly string[]): StorageFixture {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-storage-'));
  const unregisterPolicy = registerLoadedServerPolicy(dataRoot, () => EMPTY_COMPILED_SERVER_POLICY);
  const workspaceId = allocateEntityId('ws');
  const core = openBaseline(coreDbPath(dataRoot), 'core');
  core
    .prepare(
      `INSERT INTO workspace_registry
         (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'active', 1, 1, ?, ?)`
    )
    .run(workspaceId, memberIds[0], TIME, TIME);
  const workspace = openBaseline(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    'workspace'
  );
  workspace
    .prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{"kind":"general"}')`
    )
    .run(workspaceId);
  for (const userId of memberIds) {
    workspace
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', ?, 1, ?, ?)`
      )
      .run(workspaceId, userId, TIME, TIME, TIME);
  }
  return {
    dataRoot,
    workspaceId,
    memberIds,
    core,
    workspace,
    close: async () => {
      unregisterPolicy();
      // Another open connection would keep the WAL file and make the worker's clean close fail.
      workspace.close();
      core.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
