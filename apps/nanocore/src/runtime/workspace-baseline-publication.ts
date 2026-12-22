import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type FilesBaselinePublishInput,
  filesSyncStorageOperations,
} from '../storage-operations/files.js';
import type { WorkspaceSnapshotPair } from './workspace-collect-wire.js';
import type { WorkspaceCollectionIdentity } from './workspace-snapshot-chain.js';

async function publishBaseline(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  baseline: FilesBaselinePublishInput,
  caller: StorageCaller = CORE_CALLER
): Promise<void> {
  const target = await workspaceTarget(db.dataRoot, db.workspaceId, { access: 'write' });
  await getCoreStorageClient(db.dataRoot).write(
    target,
    filesSyncStorageOperations.ops.baselinePublish,
    { workspaceId: db.workspaceId, caller, baseline }
  );
}

/** Publishes only the original initialization identity, before the separate Host source verification. */
export async function authorizeWorkspaceBaselineInitialization(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  identity: WorkspaceCollectionIdentity,
  _continueReleasedPredecessor?: true,
  caller: StorageCaller = CORE_CALLER
): Promise<void> {
  await publishBaseline(db, { action: 'initialize', identity }, caller);
}

/** Publishes the accepted pair only after independent Host source verification, preserving pair-based replay. */
export async function acceptWorkspaceBaseline(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  identity: WorkspaceCollectionIdentity,
  head: WorkspaceSnapshotPair,
  expectedTree: string | null,
  acceptedCommit: string | null = null,
  caller: StorageCaller = CORE_CALLER
): Promise<void> {
  await publishBaseline(
    db,
    { action: 'accept', identity, head, expectedTree, acceptedCommit },
    caller
  );
}
