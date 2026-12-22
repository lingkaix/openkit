import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel, receiveMessageOnPort, type Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { invalidateWorkspaceMembershipSnapshot } from '../auth/workspace-membership-context.js';
import { admitWorkspaceMemberInWorkspaceDb } from '../auth/workspace-membership-native.js';
import { bindWorkspaceSqlite, type CoreDb, readWorkspaceLifecycle } from '../storage/db.js';
import { ensureWorkspaceLayoutRoot, workspaceGenerationPath } from '../storage/fs-layout.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import {
  type RecordWorkspaceOwnerMembershipInput as OwnerReservationInput,
  recordWorkspaceOwnerMembership as reserveWorkspaceOwnerMembership,
} from '../storage/workspace-owner-records.js';
import { initialWorkspaceW1 } from '../storage/workspace-recovery-target-native.js';
import { withTestWorkspaceMembershipWriteTransaction as withWorkspaceMembershipWriteTransaction } from './workspace-membership-tx.js';

let publisher: Worker | undefined;
function setupPublisher() {
  // This fixture has its own channel. Product worker fault gates must count only product workers.
  const { Worker } = process.getBuiltinModule('node:worker_threads');
  const compiled = new URL('./workspace-membership-worker.js', import.meta.url);
  const source = new URL('./workspace-membership-worker.ts', import.meta.url);
  const worker =
    process.env.VITEST === 'true'
      ? new Worker(
          join(
            tmpdir(),
            'nanocore-worker',
            'dist',
            'test-support',
            'workspace-membership-worker.js'
          )
        )
      : existsSync(compiled)
        ? new Worker(compiled)
        : new Worker(
            `import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href)}).then(({register})=>{register();return import(${JSON.stringify(source.href)})})`,
            { eval: true }
          );
  worker.unref();
  return worker;
}

export { WorkspaceOwnerMembershipRemovedError } from '../storage/workspace-owner-records.js';

export type RecordWorkspaceOwnerMembershipInput = OwnerReservationInput & {
  readonly memberUserIds?: readonly string[];
};

/** Synchronous private fixture setup: stage gen1, then call the same Core W1 writer as production. */
export function recordWorkspaceOwnerMembership(input: RecordWorkspaceOwnerMembershipInput): void {
  const { memberUserIds, ...reservation } = input;
  reserveWorkspaceOwnerMembership(reservation);
  if (input.publish === false) return;
  const { coreDb, workspaceId, ownerUserId } = input;
  const read = () => readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
  const predecessor = read();
  if (predecessor?.state !== 'restoring' || predecessor.generation !== null) return;
  const root = join(coreDb.dataRoot, 'workspaces', workspaceId);
  const path = workspaceGenerationPath(root, workspaceId, 1);
  if (!existsSync(path)) {
    ensureWorkspaceLayoutRoot(root);
    const sqlite = new Database(path);
    try {
      applyScopedMigrations(bindWorkspaceSqlite(sqlite, coreDb.dataRoot, workspaceId));
    } finally {
      sqlite.close();
    }
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  withWorkspaceMembershipWriteTransaction(coreDb.dataRoot, workspaceId, 1, (wsSqlite) => {
    admitWorkspaceMemberInWorkspaceDb(wsSqlite, {
      workspaceId,
      userId: ownerUserId,
      ownerUserId,
      invitationId: null,
      nowIso,
      allowRejoin: false,
    });
    for (const userId of new Set(memberUserIds ?? [])) {
      if (userId === ownerUserId) continue;
      admitWorkspaceMemberInWorkspaceDb(wsSqlite, {
        workspaceId,
        userId,
        ownerUserId,
        invitationId: null,
        nowIso,
        allowRejoin: false,
      });
    }
  });
  if (coreDb.sqlite.inTransaction)
    throw new Error('Fixture W1 requires the Main transaction to end before publication.');
  publisher ??= setupPublisher();
  const done = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  try {
    const publication = initialWorkspaceW1(workspaceId, ownerUserId, predecessor.revision, nowIso);
    publisher.postMessage({ dataRoot: coreDb.dataRoot, publication, done, port: port2 }, [port2]);
    if (Atomics.wait(done, 0, 0, 30000) === 'timed-out') {
      void publisher.terminate();
      publisher = undefined;
      throw new Error('Workspace fixture publication timed out.');
    }
    const reply = receiveMessageOnPort(port1);
    if (!reply) throw new Error('Workspace fixture worker did not report its outcome.');
    if (reply.message !== null) throw reply.message;
    invalidateWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId);
  } finally {
    port1.close();
  }
}

/** Returns the revision selected by W1 for test requests that require a registry CAS. */
export function readPublishedWorkspaceRevision(coreDb: CoreDb, workspaceId: string): number {
  const selected = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
  if (!selected || selected.generation === null) {
    throw new Error('Test Workspace has no published generation.');
  }
  return selected.revision;
}

/** Retains complete Core receipts in commit order, including setup W1 receipts. */
export function readCoreTestReceipts(coreDb: CoreDb) {
  return coreDb.sqlite.prepare('SELECT * FROM idempotency_requests ORDER BY rowid').all();
}
