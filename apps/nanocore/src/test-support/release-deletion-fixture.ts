import Database from 'better-sqlite3';
import {
  createWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  markWorkerStoragePurgePending,
  reserveWorkerStorageAttachment,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { listSchedulerAdmissionEntriesForWorkspace } from '../scheduler-records.js';
import { type CoreDb, serverStoragePath } from '../storage/db.js';
import { recordTestNativeRuntimeTarget } from './native-environment.js';

/**
 * Plants Worker storage for Workspace deletion checks.
 * Idle metadata and reservations come from the storage owner.
 * This helper does not call the retired unqualified release.
 */

/** Contributor the current actor cannot inspect. Reserve admits it; deletion must not disclose it. */
export const hiddenDeletionContributor = {
  responsibleUserId: 'removed-user',
  threadId: 'private-thread',
} as const;

const deletionStorageLayout: WorkerStorageLayout = {
  family: null,
  version: null,
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }],
};

export type UnprovedDeletionStorageShape = 'idle' | 'reserved' | 'unknown' | 'purge-pending';

export type DeletionStorageFault = 'unsupported-schema' | 'invalid-targets' | 'orphan-contributor';

export interface PlantedDeletionStorage {
  readonly sqlite: Database.Database;
  readonly storageRef: string;
  readonly revision: number;
  readonly state: UnprovedDeletionStorageShape;
  readonly threadId: string | null;
}

const admittedTargets = new Map<
  string,
  { readonly targetId: string; readonly deploymentId: string }
>();

/** Records one fresh Native target so a later plant can stay synchronous. */
export async function admitDeletionStorageTarget(coreDb: CoreDb) {
  const cached = admittedTargets.get(coreDb.dataRoot);
  if (cached) return cached;
  const target = await recordTestNativeRuntimeTarget(coreDb);
  const admitted = { targetId: target.targetId, deploymentId: target.deploymentId };
  admittedTargets.set(coreDb.dataRoot, admitted);
  return admitted;
}

function openPlantedDeletionStorage(coreDb: CoreDb): Database.Database {
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    fileMustExist: true,
  });
  sqlite.pragma('busy_timeout = 5000');
  return sqlite;
}

/** Uses the scheduler owner's census. A selected queued, denied, or admitted ref blocks purge. */
function hasSelectedSchedulerReference(
  coreDb: CoreDb,
  workspaceId: string,
  storageRef: string
): boolean {
  return listSchedulerAdmissionEntriesForWorkspace(coreDb, {
    statuses: ['queued', 'denied', 'admitted'],
    workspaceId,
  }).some(
    (entry) =>
      entry.workerStorageChoice?.kind === 'selected' &&
      entry.workerStorageChoice.storageRef === storageRef
  );
}

function plantedDeletionStorage(
  sqlite: Database.Database,
  binding: { readonly storageRef: string; readonly revision: number },
  state: UnprovedDeletionStorageShape,
  threadId: string | null
): PlantedDeletionStorage {
  return {
    sqlite,
    storageRef: binding.storageRef,
    revision: binding.revision,
    state,
    threadId,
  };
}

/**
 * Creates one owner binding for a deletion refusal.
 * Idle and purge-pending have no contributor. Reserved and unknown keep the supplied one.
 */
export function plantUnprovedDeletionStorage(
  coreDb: CoreDb,
  workspaceId: string,
  shape: UnprovedDeletionStorageShape,
  contributor?: { readonly responsibleUserId: string; readonly threadId: string }
): PlantedDeletionStorage {
  const target = admittedTargets.get(coreDb.dataRoot);
  if (!target) throw new Error('Deletion storage target is not admitted.');
  if ((shape === 'idle' || shape === 'purge-pending') && contributor !== undefined) {
    throw new Error('Never-attached Worker storage has no contributor.');
  }
  const sqlite = openPlantedDeletionStorage(coreDb);
  try {
    const created = createWorkerStorageBinding(
      { sqlite },
      {
        workspaceId,
        runtimeTargetId: target.targetId,
        deploymentId: target.deploymentId,
        layout: deletionStorageLayout,
      }
    );
    if (created.state !== 'idle') {
      throw new Error(`Worker storage create left state ${created.state}.`);
    }
    if (shape === 'purge-pending') {
      const pending = markWorkerStoragePurgePending(
        { sqlite },
        {
          authorizePurge: () => true,
          expectedRevision: created.revision,
          hasSurvivingReferences: () =>
            hasSelectedSchedulerReference(coreDb, workspaceId, created.storageRef),
          storageRef: created.storageRef,
        }
      );
      if (pending.state !== 'purge-pending') {
        throw new Error(`Worker storage purge reservation left state ${pending.state}.`);
      }
      return plantedDeletionStorage(sqlite, pending, pending.state, null);
    }
    if (shape === 'idle') return plantedDeletionStorage(sqlite, created, created.state, null);
    const selected = contributor ?? hiddenDeletionContributor;
    const reserved = reserveWorkerStorageAttachment(
      { sqlite },
      {
        storageRef: created.storageRef,
        expectedRevision: created.revision,
        runtimeTargetId: target.targetId,
        workspaceId,
        agentSessionId: 'former-session',
        responsibleUserId: selected.responsibleUserId,
        threadId: selected.threadId,
        purpose: 'work',
        layout: created.layout,
        authorizeContributor: () => true,
      }
    );
    if (reserved.state !== 'reserved') {
      throw new Error(`Worker storage reservation left state ${reserved.state}.`);
    }
    if (shape === 'reserved') {
      return plantedDeletionStorage(sqlite, reserved, reserved.state, selected.threadId);
    }
    const unknown = markWorkerStorageAttachmentUnknown(
      { sqlite },
      {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        storageRef: reserved.storageRef,
      }
    );
    if (unknown.state !== 'unknown') {
      throw new Error(`Worker storage unknown fence left state ${unknown.state}.`);
    }
    return plantedDeletionStorage(sqlite, unknown, unknown.state, selected.threadId);
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/** Damages one lawful binding so absence proof fails closed. */
export function damageDeletionStorageRecord(
  sqlite: Database.Database,
  kind: DeletionStorageFault
): void {
  if (kind === 'orphan-contributor') {
    sqlite.pragma('foreign_keys = OFF');
    try {
      // RAW-SQL(corruption): orphan a retained contributor; the product owner preserves its parent row.
      const deleted = sqlite.prepare('DELETE FROM worker_storage_bindings').run();
      if (deleted.changes !== 1) {
        throw new Error(`Orphan fault deleted ${deleted.changes} Worker storage bindings.`);
      }
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }
    return;
  }
  let sql: string;
  if (kind === 'unsupported-schema') {
    // RAW-SQL(corruption): retain an unsupported version; the product writer emits only its supported version.
    sql = 'UPDATE worker_storage_bindings SET schema_version = 999';
  } else {
    // RAW-SQL(corruption): retain invalid targets; the product writer validates the target shape before writing.
    sql = "UPDATE worker_storage_bindings SET targets_json = 'invalid'";
  }
  const changed = sqlite.prepare(sql).run();
  if (changed.changes !== 1) {
    throw new Error(`Deletion storage fault changed ${changed.changes} rows.`);
  }
}
