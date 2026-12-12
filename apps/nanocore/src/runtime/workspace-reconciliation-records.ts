import {
  type NanoHostFinalPublicationGuard,
  publishWorkspaceCaptureCompletion,
  publishWorkspaceCaptureRecovery,
} from './workspace-capture-publication.js';

export {
  completeWorkspaceCaptureRecovery,
  recordWorkspaceCaptureRecovery,
  recordWorkspaceReconciliationRecord,
} from '../storage/workspace-reconciliation-records.js';
export {
  listWorkspaceReconciliationRecords,
  type VerifiedWorkspaceCapture,
  verifyWorkspaceCaptureAtGateInDb,
  verifyWorkspaceCaptureSourcesAtGate,
} from './workspace-reconciliation-read.js';

import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceReconciliationRecord } from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { nanoHostIncarnationIdFromBackendSessionId, readRetainedV1 } from '@openkit/protocol';
import { listStoredWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import type { FsStore } from '../lib/store.js';
import { readProduct } from '../storage/control-store-product-records.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import { readOriginalTurnRun } from '../storage/turn-launch-records.js';
import { readRetainedCaptureSandboxId } from '../storage/workspace-capture-native.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  getWorkerBackendSession,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import { getWorkerStorageBindingForSandbox } from './worker-storage-binding-records.js';
import { workerStorageScopeDigest } from './worker-storage-bindings.js';
import {
  listWorkspaceReconciliationRecords,
  matchesCompletedWorkspaceCaptureRecovery,
} from './workspace-reconciliation-read.js';
import {
  readRawWorkspaceCapture,
  readWorkspaceCollection,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
} from './workspace-snapshot-chain.js';

export { resolveWorkspaceReconciliationRecord } from '../storage/workspace-reconciliation-decision.js';

/** Returns the code-owned keys for the four original capture boundaries. */
function workspaceCaptureCollectionIds(packageSnapshotId: string): string[] {
  const hash = createHash('sha256').update(packageSnapshotId).digest('hex');
  return ['turn-end', 'release', 'successor', 'launch'].map((boundary) => `${boundary}-${hash}`);
}

/** Selects an explicit teardown decision for the original package's capture at one exact boundary. */
export function hasAbandonedWorkspaceCapture(
  db: WorkspaceDb,
  anchor: Pick<WorkerBackendSessionRecord, 'attemptId' | 'workspaceId' | 'packageSnapshotId'>,
  boundary: 'turn-end' | 'release' | 'successor' | 'launch'
): boolean {
  const key = `${boundary}-${createHash('sha256').update(anchor.packageSnapshotId).digest('hex')}`;
  return listWorkspaceReconciliationRecords(db, anchor.workspaceId).some(
    (record) =>
      record.id === `wrr_capture_${key}` &&
      record.stateBefore === 'requires-human' &&
      record.stateAfter === 'unrecoverable' &&
      record.retentionDecision === 'teardown-backend' &&
      record.requiredHumanDecision === null &&
      record.finishedAt !== null &&
      record.backendHandleSummary.attemptId === anchor.attemptId
  );
}

/** Resolves an original raw capture directory from trusted Workspace and boundary coordinates. */
function workspaceCapturePath(dataRoot: string, workspaceId: string, collectionId: string): string {
  return join(
    dataRoot,
    'workspaces',
    workspaceId,
    'evidence',
    'backend',
    'workspace-capture',
    collectionId
  );
}

/** Reads an exact raw source directory. Only a missing directory supplies absence. */
function readWorkspaceCaptureMetadata(dataRoot: string, workspaceId: string, collectionId: string) {
  return lstat(workspaceCapturePath(dataRoot, workspaceId, collectionId)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  );
}

/** Checks exact raw source presence without acquiring publication authority. */
export async function hasOriginalWorkspaceCaptureSource(
  dataRoot: string,
  anchor: Pick<WorkerBackendSessionRecord, 'workspaceId' | 'packageSnapshotId'>
): Promise<boolean> {
  for (const collectionId of workspaceCaptureCollectionIds(anchor.packageSnapshotId)) {
    if (await readWorkspaceCaptureMetadata(dataRoot, anchor.workspaceId, collectionId)) return true;
  }
  return false;
}

/**
 * Lists durable workspace reconciliation records for export in stable order.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Exportable reconciliation records in oldest-first order.
 */
export function listExportableWorkspaceReconciliationRecords(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): WorkspaceReconciliationRecord[] {
  return [...listWorkspaceReconciliationRecords(workspaceDb, workspaceId)].reverse();
}

/** Derives original capture lineage from admitted records, never replacement attachment state. */
function originalCaptureIdentity(
  coreDb: CoreDb,
  db: WorkspaceDb,
  anchor: WorkerBackendSessionRecord,
  retained: AgentEnvironmentPackage
): Omit<WorkspaceCollectionIdentity, 'collectionId' | 'attachmentGeneration'> & {
  historicalGeneration: number | undefined;
} {
  // Callers supply the exact snapshot and anchor from their validated owning readers.
  if (
    retained.snapshotId !== anchor.packageSnapshotId ||
    retained.scope.workspaceId !== anchor.workspaceId ||
    retained.scope.threadId !== anchor.threadId ||
    retained.scope.turnId !== anchor.turnId ||
    retained.scope.agentSessionId !== anchor.agentSessionId ||
    retained.backend.preferred !== anchor.backendKind
  )
    throw new Error('Workspace capture original package or backend lineage conflicts.');
  const owner = { kind: 'workspace' as const, workspaceId: db.workspaceId };
  const { launch } = readOriginalTurnRun(
    db.sqlite,
    anchor.workspaceId,
    anchor.threadId,
    anchor.turnId,
    anchor.attemptId
  );
  const turn = readProduct(db.sqlite, owner, 'turn', anchor.turnId)?.record;
  const slot = (retained.extensions.openkit as { workerStorage?: { workSlotRef?: string } })
    .workerStorage?.workSlotRef;
  const original = launch.retainedStorage;
  if (
    !turn ||
    turn.threadId !== anchor.threadId ||
    launch.launchId !== anchor.agentSessionId ||
    launch.packageSnapshotId !== anchor.packageSnapshotId ||
    turn.agentId !== retained.agent.agentId ||
    !original ||
    original.workSlotRef !== slot
  )
    throw new Error('Workspace capture original AgentSession attachment is unavailable.');
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
  return {
    workspaceId: anchor.workspaceId,
    threadId: anchor.threadId,
    turnId: anchor.turnId,
    agentSessionId: anchor.agentSessionId,
    packageSnapshotId: anchor.packageSnapshotId,
    storageRef: original.storageRef,
    workSlot: original.workSlotRef,
    historicalGeneration: original.attachmentGeneration,
    scopeDigest: workerStorageScopeDigest(anchor.workspaceId),
    sandboxId:
      anchor.backendSessionId === incarnationId
        ? incarnationId
        : requireNanoHostObservation(coreDb, (sqlite) =>
            readRetainedCaptureSandboxId(sqlite, anchor)
          ),
  };
}

/**
 * Normalizes exact original sources; false proves no pending source, not completed invocation.
 * @param coreDb Existing Core connection owning the exact backend anchor.
 * @param db Caller-admitted and migrated Workspace connection.
 * @param anchor Original backend identity or Core identity projection; full owner proof is required only when capture is present.
 * @param environmentPackage Already verified original snapshot; absent callers defer its owning read until a source or preclaim exists.
 * @param store Optional current Store; absent callers read the same admitted native database.
 * @param beforePublication Optional synchronous guard run just before each capture publication; it throws to hold.
 * @param publicationGuard Optional K8b commitment that each capture publication's Workspace commit rechecks.
 * @returns Whether any of the three original boundaries lacks its exact durable abandon.
 * @throws For unavailable or contradictory original proof, source, evidence, or recovery authority.
 */
export async function hasPendingWorkspaceCapture(
  coreDb: CoreDb,
  db: WorkspaceDb,
  anchor: (
    | WorkerBackendSessionRecord
    | Pick<WorkerBackendSessionRecord, 'attemptId' | 'workspaceId' | 'packageSnapshotId'>
  ) &
    Partial<
      Pick<
        WorkerBackendSessionRecord,
        | 'backendSessionId'
        | 'runtimeTargetId'
        | 'originPhysicalEpoch'
        | 'agentSessionId'
        | 'sandboxBindingRef'
      >
    >,
  environmentPackage?: AgentEnvironmentPackage,
  _store?: FsStore,
  beforePublication?: () => void,
  publicationGuard?: NanoHostFinalPublicationGuard
): Promise<boolean> {
  if (
    coreDb.dataRoot !== db.dataRoot ||
    db.workspaceId !== anchor.workspaceId ||
    (environmentPackage && environmentPackage.snapshotId !== anchor.packageSnapshotId)
  )
    throw new Error('Workspace capture recovery scope conflicts.');
  const records = listWorkspaceReconciliationRecords(db, db.workspaceId);
  let original: ReturnType<typeof originalCaptureIdentity> | undefined;
  let fullOwner: WorkerBackendSessionRecord | undefined =
    'backendLineage' in anchor ? anchor : undefined;
  let blocked = false;
  for (const collectionId of workspaceCaptureCollectionIds(anchor.packageSnapshotId)) {
    const prior = records.find((row) => row.id === `wrr_capture_${collectionId}`);
    // The exact package key is safe to probe before requiring optional historical attachment proof.
    const metadata = await readWorkspaceCaptureMetadata(db.dataRoot, db.workspaceId, collectionId);
    if (!metadata && !prior) continue;
    fullOwner ??=
      requireNanoHostObservation(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, anchor.attemptId)
      ) ?? undefined;
    const owner = fullOwner;
    if (
      !owner ||
      (
        [
          'attemptId',
          'workspaceId',
          'packageSnapshotId',
          'backendSessionId',
          'runtimeTargetId',
          'originPhysicalEpoch',
          'agentSessionId',
          'sandboxBindingRef',
        ] as const
      ).some((key) => anchor[key] !== undefined && owner[key] !== anchor[key])
    )
      throw new Error('Workspace capture original backend owner is unavailable or changed.');
    if (!original) {
      environmentPackage ??= requireAgentEnvironmentPackageSnapshot(
        db,
        anchor.workspaceId,
        anchor.packageSnapshotId
      ).snapshot;
      original = originalCaptureIdentity(coreDb, db, owner, environmentPackage);
    }
    const { historicalGeneration, ...lineage } = original;
    const expected = { ...lineage, collectionId };
    const retained = db.sqlite
      .prepare(
        'SELECT schema_version AS schemaVersion, identity_json AS identity FROM workspace_snapshot_collections WHERE workspace_id=? AND storage_ref=? AND work_slot=? AND collection_id=?'
      )
      .get(expected.workspaceId, expected.storageRef, expected.workSlot, collectionId) as
      | { schemaVersion: unknown; identity: string }
      | undefined;
    const recorded = prior
      ? WorkspaceCollectionIdentitySchema.parse(prior.backendHandleSummary.identity)
      : retained
        ? readRetainedV1(retained, () =>
            WorkspaceCollectionIdentitySchema.parse(JSON.parse(retained.identity))
          )
        : undefined;
    let attachmentGeneration = recorded?.attachmentGeneration;
    if (recorded) {
      const { attachmentGeneration: _generation, ...coordinates } = recorded;
      if (!isDeepStrictEqual(coordinates, expected))
        throw new Error('Workspace capture retained original identity conflicts.');
    } else {
      const hold = requireNanoHostObservation(coreDb, (sqlite) =>
        getWorkerStorageBindingForSandbox({ sqlite }, owner)
      );
      if (hold) {
        if (
          hold.storageRef !== expected.storageRef ||
          hold.scopeDigest !== expected.scopeDigest ||
          hold.workspaceId !== expected.workspaceId ||
          hold.runtimeTargetId !== owner.runtimeTargetId ||
          hold.deploymentId !== owner.deploymentId ||
          !hold.contributors.some(
            (contributor) =>
              contributor.threadId === owner.threadId &&
              contributor.workSlotRef === expected.workSlot &&
              contributor.attachmentGeneration === hold.attachmentGeneration
          )
        )
          throw new Error('Workspace capture original writer is unavailable or changed.');
        attachmentGeneration = hold.attachmentGeneration;
      } else {
        // Older raw-only records are still addressable by their original recorded lineage.
        attachmentGeneration = historicalGeneration;
      }
    }
    const identity = WorkspaceCollectionIdentitySchema.parse({ ...expected, attachmentGeneration });
    const source = await readRawWorkspaceCapture(db.dataRoot, identity);
    const receipt = readWorkspaceCollection(db, identity);
    if (
      source &&
      receipt &&
      (!receipt.candidate?.equals(source.candidate) ||
        ['head', 'previousHead', 'acceptedBase', 'unstable', 'sha256', 'byteLength'].some(
          (key) =>
            !isDeepStrictEqual(
              receipt.result[key],
              source.result[key as keyof typeof source.result]
            )
        ))
    )
      throw new Error('Accepted Workspace capture conflicts with its original source.');
    if (
      receipt &&
      (!prior ||
        ((!source || prior.backendHandleSummary.candidateDigest !== null) &&
          matchesCompletedWorkspaceCaptureRecovery(prior, owner, identity, receipt)))
    )
      continue;
    if (
      receipt &&
      prior &&
      (prior.stateAfter === 'requires-human' || prior.stateAfter === 'recovered')
    ) {
      beforePublication?.();
      await publishWorkspaceCaptureCompletion(db, fullOwner!, identity, source, publicationGuard);
      continue;
    }
    beforePublication?.();
    const record = await publishWorkspaceCaptureRecovery(
      db,
      fullOwner!,
      identity,
      source,
      publicationGuard
    );
    const digest = record.backendHandleSummary.candidateDigest;
    if (digest !== null) {
      const bundle = listStoredWorkspaceEvidenceBundles(db, db.workspaceId).find(
        (row) => row.id === `evb_capture_${collectionId}`
      );
      if (
        !source ||
        digest !== source.result.sha256 ||
        !bundle ||
        !record.evidenceBundleIds.includes(bundle.id) ||
        bundle.workspaceId !== identity.workspaceId ||
        bundle.threadId !== identity.threadId ||
        bundle.turnId !== identity.turnId ||
        bundle.agentSessionId !== identity.agentSessionId ||
        bundle.backendType !== fullOwner!.backendKind ||
        bundle.sourceKind !== 'workspace-capture-raw' ||
        !['collected', 'verified'].includes(bundle.importStatus) ||
        bundle.retentionClass !== 'restricted-raw' ||
        bundle.sensitivityClass !== 'restricted' ||
        !isDeepStrictEqual(bundle.contentDigests, [digest]) ||
        !isDeepStrictEqual(
          bundle.rawEvidenceRefs,
          ['complete', 'collection.json'].map((name) => ({
            kind: 'workspace-capture-raw',
            ref: `evidence/backend/workspace-capture/${collectionId}/${name}`,
          }))
        )
      )
        throw new Error('Workspace capture recovery has no retained original evidence index.');
    }
    blocked ||= !(
      record.stateBefore === 'requires-human' &&
      record.stateAfter === 'unrecoverable' &&
      record.retentionDecision === 'teardown-backend' &&
      record.requiredHumanDecision === null &&
      record.finishedAt !== null
    );
  }
  return blocked;
}
