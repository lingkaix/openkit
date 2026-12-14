import { isDeepStrictEqual } from 'node:util';
import { nanoHostIncarnationIdFromBackendSessionId, readRetainedV1 } from '@openkit/protocol';
import {
  readReleasedSandboxRefusalPredecessor,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { getWorkerBackendSessionByPackage } from '../runtime/worker-backend-session-records.js';
import { getWorkerStorageBindingForSandbox } from '../runtime/worker-storage-binding-records.js';
import {
  acceptWorkspaceBaseline,
  authorizeWorkspaceBaselineInitialization,
  continueUnacceptedWorkspaceBaselineIdentity,
  WorkspaceCollectionIdentitySchema,
} from '../runtime/workspace-snapshot-chain.js';
import type { CoreDb, WorkspaceDb } from './db.js';
import type { ControlWorkspaceBaseline } from './workspace-baseline-codecs.js';

/** Runs one original baseline stage inside the existing physical owner's savepoint. */
export function applyWorkspaceBaselineInDb(
  db: WorkspaceDb,
  input: ControlWorkspaceBaseline,
  peers?: { readonly core: CoreDb; readonly native: CoreDb['sqlite'] }
): void {
  if (input.action === 'initialize') {
    authorizeWorkspaceBaselineInitialization(db, input.identity);
    if (peers) continueUnfinishedBaseline(db, input.identity, peers.core, peers.native);
  } else
    acceptWorkspaceBaseline(
      db,
      input.identity,
      input.head,
      input.expectedTree,
      input.acceptedCommit
    );
}

/** Moves the unused source-scan permission only after exact predecessor release and successor attach. */
function continueUnfinishedBaseline(
  db: WorkspaceDb,
  identity: ControlWorkspaceBaseline['identity'],
  core: CoreDb,
  native: CoreDb['sqlite']
): void {
  const entry = db.sqlite
    .prepare(`SELECT schema_version AS schemaVersion, baseline_identity_json AS original
    FROM workspace_snapshot_cursors WHERE workspace_id=? AND storage_ref=? AND work_slot=?
      AND accepted_base_json IS NULL AND head_json IS NULL`)
    .get(db.workspaceId, identity.storageRef, identity.workSlot) as
    | {
        schemaVersion: unknown;
        original: string;
      }
    | undefined;
  if (!entry) return;
  const original = readRetainedV1(entry, () =>
    WorkspaceCollectionIdentitySchema.parse(JSON.parse(entry.original))
  );
  if (isDeepStrictEqual(original, identity)) return;
  const next = {
    ...original,
    launchId: identity.launchId,
    packageSnapshotId: identity.packageSnapshotId,
    sandboxId: identity.sandboxId,
    attachmentGeneration: original.attachmentGeneration + 1,
  };
  if (
    identity.launchId === original.launchId ||
    !isDeepStrictEqual(next, identity) ||
    original.collectionId !== 'baseline'
  )
    return;
  const anchor = getWorkerBackendSessionByPackage({ sqlite: native }, identity.packageSnapshotId);
  if (!anchor) return;
  const attempt = requireSchedulerExecutionAttempt(core, anchor.attemptId);
  const predecessor = readReleasedSandboxRefusalPredecessor(core, attempt, anchor.attemptId);
  if (
    !predecessor ||
    predecessor.inputRef !== original.packageSnapshotId ||
    predecessor.launchId !== original.launchId ||
    attempt.phase !== 'open' ||
    attempt.deadline !== null ||
    attempt.workspaceId !== identity.workspaceId ||
    attempt.threadId !== identity.threadId ||
    attempt.turnId !== identity.turnId ||
    attempt.launchId !== identity.launchId ||
    attempt.inputRef !== identity.packageSnapshotId ||
    anchor.sandboxBindingRef !== attempt.bindingRef ||
    nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) !== identity.sandboxId
  )
    return;
  const hold = getWorkerStorageBindingForSandbox({ sqlite: native }, anchor);
  const target = getNanoHostRuntimeTarget({ sqlite: native }, anchor.runtimeTargetId);
  if (
    !target?.ready ||
    target.deploymentId !== anchor.deploymentId ||
    target.physicalEpoch !== anchor.originPhysicalEpoch ||
    hold?.state !== 'attached' ||
    hold.storageRef !== identity.storageRef ||
    hold.scopeDigest !== identity.scopeDigest ||
    hold.runtimeTargetId !== anchor.runtimeTargetId ||
    hold.deploymentId !== anchor.deploymentId ||
    hold.reservationLaunchId !== identity.launchId ||
    hold.currentThreadId !== identity.threadId ||
    hold.currentWorkSlotRef !== identity.workSlot ||
    hold.attachmentGeneration !== identity.attachmentGeneration
  )
    return;
  continueUnacceptedWorkspaceBaselineIdentity(db, identity, entry.original);
}
