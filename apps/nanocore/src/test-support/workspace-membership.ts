import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  admitWorkspaceMemberInWorkspaceDb,
  withWorkspaceMembershipWriteTransaction,
} from '../auth/workspace-membership-native.js';
import { bindWorkspaceSqlite, type CoreDb, readWorkspaceLifecycle } from '../storage/db.js';
import { ensureWorkspaceLayoutRoot, workspaceGenerationPath } from '../storage/fs-layout.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import {
  type RecordWorkspaceOwnerMembershipInput as OwnerReservationInput,
  recordWorkspaceOwnerMembership as reserveWorkspaceOwnerMembership,
} from '../storage/workspace-owner-records.js';
import {
  initialWorkspaceW1,
  publishWorkspaceW1InDb,
} from '../storage/workspace-recovery-target-native.js';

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
  coreDb.sqlite
    .transaction(() => {
      publishWorkspaceW1InDb(
        coreDb,
        initialWorkspaceW1(workspaceId, ownerUserId, predecessor.revision, nowIso)
      );
    })
    .immediate();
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
