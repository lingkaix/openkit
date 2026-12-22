import { existsSync, rmSync } from 'node:fs';
import { type ActorRef, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { and, eq, isNull } from 'drizzle-orm';
import { vi } from 'vitest';
import { admitWorkspaceMemberInWorkspaceDb } from '../auth/workspace-membership-native.js';
import { collectionTableName, quoteIdent } from '../generative-kernel/native.js';
import { FsStore, type FsStoreOptions } from '../lib/store.js';
import { openExistingAppDb } from '../storage/app-db.js';
import { commandRequestKey } from '../storage/command-request-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import {
  type CoreDb,
  openCoreDb,
  openUserDb,
  openUserReadDb,
  openWorkspaceDb,
  readWorkspaceLifecycle,
  type UserDb,
  type WorkspaceDb,
} from '../storage/db.js';
import { coreDbPath } from '../storage/fs-layout.js';
import { readDurableOriginalCommitByKey } from '../storage/lifecycle-commit-p03.js';
import { closeWorkspaceProductReadHandles } from '../storage/main-read-handles.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { vaultInjectionReceipts } from '../storage/schema/index.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { ensureLocalUser } from './local-user.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';
import { withTestWorkspaceMembershipWriteTransaction as withWorkspaceMembershipWriteTransaction } from './workspace-membership-tx.js';

export { closeWorkspaceProductReadHandles, shutdownControlStoreWorkerClient };

/** Constructs the genuine storage-owner error class without opening a test database. */
export function createTestSqliteError(message: string, code: 'SQLITE_BUSY' | 'SQLITE_LOCKED') {
  return new Database.SqliteError(message, code);
}

/**
 * Changes only an existing Workspace revision for explicit physical-corruption fixtures.
 * This bypasses product admission solely after genuine owner setup; it creates no lifecycle, receipt or Audit.
 * Callers must exclude real writers and restore the original revision in finally.
 * @param dataRoot Private fixture root containing the existing Workspace.
 * @param workspaceId Exact Workspace whose physical revision is damaged or restored.
 * @param revision Explicit fault value or the original revision to restore.
 */
export function setTestWorkspaceRevision(
  dataRoot: string,
  workspaceId: string,
  revision: number
): void {
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
  const db = new Database(scope.path, { fileMustExist: true });
  try {
    db.prepare('UPDATE control_workspaces SET revision=? WHERE id=?').run(revision, workspaceId);
  } finally {
    db.close();
  }
}

/**
 * Deletes one existing AuthSession as a deliberate credential-currentness fault after valid owner setup.
 * Callers use this only in disposable fixtures and retain root and writer cleanup ownership.
 */
export function deleteTestAuthSession(coreDb: CoreDb, sessionId: string): void {
  const changed = coreDb.sqlite.prepare('DELETE FROM session WHERE id = ?').run(sessionId);
  if (changed.changes !== 1) throw new Error('AuthSession fault requires one existing session.');
}

/**
 * Creates a Store after initializing the native Core schema in a caller-owned fixture root.
 * Existing databases are never repaired or replaced. Callers retain root and writer cleanup ownership.
 *
 * @param options Explicit fixture storage options; omitted roots retain in-memory Store behavior.
 * @returns The production Store with its file-backed read prerequisites already present.
 */
export function createTestStore(options: FsStoreOptions = {}): FsStore {
  if (options.dataRoot) initializeTestCore(options.dataRoot);
  return new FsStore(options);
}

/** Adds a distinct active human and ordinary Workspace membership to a private fixture. */
export function recordTestWorkspaceMember(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string
): void {
  const now = Date.now();
  const joinedAt = new Date(now).toISOString();
  coreDb.sqlite.transaction(() => {
    coreDb.sqlite
      .prepare(`INSERT INTO users
      (id, kind, display_name, email, email_verified, created_at, updated_at, status)
      VALUES (?, 'human', 'Workspace member', ?, 0, ?, ?, 'active')`)
      .run(userId, `${userId}@example.invalid`, now, now);
  })();
  const fact = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
  withWorkspaceMembershipWriteTransaction(
    coreDb.dataRoot,
    workspaceId,
    fact?.generation ?? 1,
    (wsSqlite) =>
      admitWorkspaceMemberInWorkspaceDb(wsSqlite, {
        workspaceId,
        userId,
        ownerUserId: fact?.ownerId ?? userId,
        invitationId: null,
        nowIso: joinedAt,
        allowRejoin: true,
      })
  );
}

/** Drains the real writer with its admitted handles before fixture restart or disposal. */
export async function shutdownTestStoreWorker(): Promise<void> {
  await shutdownControlStoreWorkerClient();
}

/**
 * Disposes a private Store fixture after its callers have joined work.
 * Supplied readonly snapshots close before native reader drain; setup writers close after that drain.
 * Other handles remain caller-owned. A failed drain retains the root; this is not a stop/reopen operation.
 * @param dataRoot Exact disposable root owned by this fixture.
 * @param databases Caller-owned handles; readonly snapshots release before drain, setup writers after.
 */
export async function disposeTestStore(
  dataRoot: string,
  ...databases: (CoreDb | UserDb | WorkspaceDb)[]
): Promise<void> {
  for (const database of databases) {
    if (database.sqlite.open && database.sqlite.readonly) database.sqlite.close();
  }
  await shutdownTestStoreWorker();
  for (const database of databases) {
    if (database.sqlite.open) database.sqlite.close();
  }
  closeWorkspaceProductReadHandles(dataRoot);
  rmSync(dataRoot, { recursive: true, force: true });
}

/** Initializes the absent Core schema in a private fixture root before a caller constructs its own Store. */
export function initializeTestCore(dataRoot: string): void {
  if (!existsSync(coreDbPath(dataRoot))) {
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
    } finally {
      coreDb.sqlite.close();
    }
  }
}

/** Opens a migrated private Core fixture on the original handle, preserving its owner's fresh-initialization proof. */
export function createTestCoreDb(dataRoot: string): CoreDb {
  const exists = existsSync(coreDbPath(dataRoot));
  const coreDb = openCoreDb(dataRoot);
  try {
    if (!exists) applyMigrations(coreDb);
    return coreDb;
  } catch (error) {
    coreDb.sqlite.close();
    throw error;
  }
}

/** Binds a modeled exposure receipt to its original attempt in a private, idle test fixture. */
export function recordTestExposedAttempt(
  coreDb: CoreDb,
  receiptId: string,
  attemptId: string
): void {
  const result = coreDb.db
    .update(vaultInjectionReceipts)
    .set({ attemptId })
    .where(
      and(eq(vaultInjectionReceipts.receiptId, receiptId), isNull(vaultInjectionReceipts.attemptId))
    )
    .run();
  if (result.changes !== 1) throw new Error('Fixture receipt was absent or already bound.');
}

/**
 * Injects one backend-identity fault into a genuine attempt in a disposable Core fixture.
 * Drains the native writer before corruption; callers exclude other fixture producers.
 * This changes no lifecycle, receipt or Audit and grants no execution authority.
 * @param coreDb Existing fixture owner containing the original attempt.
 * @param attemptId Exact attempt to corrupt after valid owner setup.
 * @param backendId Deliberately unavailable backend identity.
 */
export async function setTestExecutionAttemptBackend(
  coreDb: CoreDb,
  attemptId: string,
  backendId: string
): Promise<void> {
  await shutdownControlStoreWorkerClient();
  const changed = coreDb.sqlite
    .prepare('UPDATE scheduler_execution_attempts SET backend_id=? WHERE attempt_id=?')
    .run(backendId, attemptId);
  if (changed.changes !== 1) throw new Error('Backend fault requires one existing attempt.');
}

/**
 * Injects one contradictory Turn reference into a genuine native session in a disposable fixture.
 * Callers exclude other fixture producers; the acknowledged Native opening remains admitted.
 * This changes no lifecycle, receipt or Audit and grants no cleanup authority.
 * @param coreDb Existing fixture owner containing the original native session.
 * @param attemptId Exact session owner to corrupt after valid setup.
 * @param turnId Deliberately mismatched retained Turn reference.
 */
export async function setTestBackendSessionTurn(
  coreDb: CoreDb,
  attemptId: string,
  turnId: string
): Promise<void> {
  const { mutateAdmittedTestNanoHost } = await import('./admitted-nanohost.js');
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    const changed = sqlite
      .prepare('UPDATE worker_backend_sessions SET turn_id=? WHERE attempt_id=?')
      .run(turnId, attemptId);
    if (changed.changes !== 1)
      throw new Error('Lineage fault requires one existing backend session.');
  });
}

/** Seeds the sealed direct-task Turn and its one task.start receipt. This is not checkpoint evidence. */
export function seedTestDirectTaskCloseout(
  workspaceDb: WorkspaceDb,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly actorId: string;
    readonly requestId: string;
    readonly inputHash: string;
    readonly startedAt: string;
    readonly completedAt: string;
    readonly expiresAt: string;
  }
): void {
  workspaceDb.sqlite
    .prepare(
      `INSERT OR IGNORE INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES (?, 1, 1, '{}')`
    )
    .run(workspaceDb.workspaceId);
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
       VALUES (?, ?, 'active', 1, 1, '{}')`
    )
    .run(input.threadId, workspaceDb.workspaceId);
  const record = writeRetainedV1({
    id: input.turnId,
    owner: { kind: 'workspace' as const, workspaceId: workspaceDb.workspaceId },
    threadId: input.threadId,
    triggerActor: { kind: 'user' as const, id: input.actorId },
    error: null,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    durationMs: null,
    configVersion: null,
  });
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO control_turns (
         id, thread_id, status, schema_version, revision, record_json
       ) VALUES (?, ?, 'Completed', 1, 1, ?)`
    )
    .run(input.turnId, input.threadId, JSON.stringify(record));
  seedTestDirectTaskReceipt(workspaceDb, {
    threadId: input.threadId,
    responseTurnId: input.turnId,
    actorId: input.actorId,
    requestId: input.requestId,
    inputHash: input.inputHash,
    startedAt: input.startedAt,
    expiresAt: input.expiresAt,
  });
}

/** Seeds one exact task.start receipt for an already sealed direct-task closeout fixture. */
export function seedTestDirectTaskReceipt(
  workspaceDb: WorkspaceDb,
  input: {
    readonly threadId: string;
    readonly responseTurnId: string;
    readonly actorId: string;
    readonly requestId: string;
    readonly inputHash: string;
    readonly startedAt: string;
    readonly expiresAt: string;
  }
): void {
  const scope = {
    actorId: input.actorId,
    workspaceId: workspaceDb.workspaceId,
    threadId: input.threadId,
  };
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO idempotency_requests (
         schema_version, request_key, command_name, request_id, scope_json, input_hash,
         response_kind, response_id, response_json, created_at, expires_at
       ) VALUES (1, ?, 'task.start', ?, ?, ?, 'turn', ?, NULL, ?, ?)`
    )
    .run(
      commandRequestKey('task.start', input.requestId, scope),
      input.requestId,
      JSON.stringify(scope),
      input.inputHash,
      input.responseTurnId,
      input.startedAt,
      input.expiresAt
    );
}

export function deleteTestWorkerCheckpointRow(
  workspaceDb: WorkspaceDb,
  threadId: string,
  turnId: string
): void {
  const deleted = workspaceDb.sqlite
    .prepare(
      `DELETE FROM worker_turn_checkpoints
       WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`
    )
    .run(workspaceDb.workspaceId, threadId, turnId);
  if (deleted.changes !== 1) throw new Error('Expected one checkpoint row to delete.');
}

/** Reads the exact Item revision settlement through the lifecycle owner. */
export function readTestItemSettlement(workspaceDb: WorkspaceDb, turnId: string, itemId: string) {
  return readDurableOriginalCommitByKey(workspaceDb.sqlite, `item-settle:${turnId}:${itemId}`);
}

/** Opens only an already initialized Workspace fixture; creates no records or authority. */
export function createTestWorkspaceDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  return openWorkspaceDb(dataRoot, workspaceId);
}

/** Closes the exact caller-owned fixture handle after native work has drained. */
export function closeTestCoreDb(coreDb: CoreDb | WorkspaceDb): void {
  if (coreDb.sqlite.open) coreDb.sqlite.close();
}

/** Opens an existing User file read-only for raw-row evidence. The caller closes it. */
export function openTestUserReadDb(dataRoot: string, userId: string): UserDb {
  return openUserReadDb(dataRoot, userId);
}

/** Opens and migrates a private User fixture without creating identity or authorization facts. */
export function createTestUserDb(
  dataRoot: string,
  userId: string
): { userDb: UserDb; close: () => void } {
  const userDb = openUserDb(dataRoot, userId);
  try {
    applyScopedMigrations(userDb);
  } catch (error) {
    userDb.sqlite.close();
    throw error;
  }
  return {
    userDb,
    close: () => {
      if (userDb.sqlite.open) userDb.sqlite.close();
    },
  };
}

/**
 * Opens the existing native owner for an already migrated private Workspace fixture.
 * Callers must drain the shared client before they close handles or remove fixture roots.
 *
 * @param workspaceDb Existing migrated Workspace handle; no authority or schema is created.
 * @returns Acknowledgement that the exact existing native scope is open.
 */
export async function openTestNativeWorkspace(workspaceDb: WorkspaceDb): Promise<void> {
  const scope = nativeProductScope(workspaceDb.dataRoot, {
    kind: 'workspace',
    workspaceId: workspaceDb.workspaceId,
  });
  await getControlStoreWorkerClient().open({
    database: `workspace:${scope.path}`,
    path: scope.path,
    dataRoot: workspaceDb.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
}

/**
 * Opens the existing native owner for an already migrated Core fixture root.
 * Callers must drain the shared client before they close handles or remove fixture roots.
 */
export async function openTestNativeCore(coreDb: CoreDb): Promise<void> {
  const scope = nativeProductScope(coreDb.dataRoot, { kind: 'server' });
  await getControlStoreWorkerClient().open({
    database: `core:${scope.path}`,
    path: scope.path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
}

/**
 * Observes one actual record COUNT in a valid private app, without exposing SQL or a handle.
 * The callback can run a genuine native writer between count and selected rows; results stay unchanged.
 * The caller restores the observer in finally after draining any callback work.
 * @param scope Existing app and admitted collection in the caller-owned fixture root.
 * @param afterCount One synchronous interleaving after the actual COUNT result is available.
 * @returns Cleanup for the exact observer and its private read handle.
 */
export function observeTestAppRecordCount(
  scope: { dataRoot: string; workspaceId: string; appId: string; collectionId: string },
  afterCount: () => void
): () => void {
  const observer = openExistingAppDb(scope.dataRoot, scope.workspaceId, scope.appId);
  const table = quoteIdent(collectionTableName(scope.collectionId));
  const prepare = Database.prototype.prepare;
  let observed = false;
  const instrumentation = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    const statement = prepare.call(this, sql) as Database.Statement;
    if (
      this.name === observer.sqlite.name &&
      !observed &&
      sql.startsWith(`SELECT COUNT(*) AS total FROM ${table} `)
    ) {
      const get = statement.get.bind(statement);
      vi.spyOn(statement, 'get').mockImplementation((...parameters: unknown[]) => {
        const count = get(...parameters);
        observed = true;
        afterCount();
        return count;
      });
    }
    return statement;
  });
  return () => {
    instrumentation.mockRestore();
    if (observer.sqlite.open) observer.sqlite.close();
  };
}

/**
 * Corrupts only a genuine existing Turn principal while its owner excludes SQL writes.
 * Caller holds the real post-ACK publication return before dispatch, with no concurrent fixture producer.
 * The short exclusive SQL transaction refuses a competing writer; the Main client lifetime remains active.
 * Release and settle Main before shutdown and exact restoration. This creates no successful execution.
 * @param dataRoot Existing private fixture root.
 * @param workspaceId Exact owning Workspace.
 * @param turnId Existing genuine frozen delivery Turn.
 * @param actor Deliberately contradictory retained actor.
 * @returns Restore callback for exact original bytes under the same SQL-write exclusion.
 */
export function setTestTurnTriggerActor(
  dataRoot: string,
  workspaceId: string,
  turnId: string,
  actor: ActorRef
): () => void {
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
  const db = new Database(scope.path, { fileMustExist: true });
  let original: string;
  try {
    db.transaction(() => {
      const row = db.prepare('SELECT record_json FROM control_turns WHERE id=?').get(turnId) as
        | { record_json: string }
        | undefined;
      if (!row) throw new Error('Retained fault requires an existing genuine Turn.');
      original = row.record_json;
      const record = JSON.parse(original);
      db.prepare('UPDATE control_turns SET record_json=? WHERE id=?').run(
        JSON.stringify({ ...record, triggerActor: actor }),
        turnId
      );
    }).exclusive();
  } finally {
    db.close();
  }
  return () => {
    const restore = new Database(scope.path, { fileMustExist: true });
    try {
      restore
        .transaction(() => {
          restore
            .prepare('UPDATE control_turns SET record_json=? WHERE id=?')
            .run(original, turnId);
        })
        .exclusive();
    } finally {
      restore.close();
    }
  };
}

/** Publish the local fixture's selected Workspace before testing a native writer. */
export function publishLocalTestWorkspace(dataRoot: string, workspaceId: string): void {
  const coreDb = createTestCoreDb(dataRoot);
  try {
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: ensureLocalUser(coreDb) });
  } finally {
    closeTestCoreDb(coreDb);
  }
}
