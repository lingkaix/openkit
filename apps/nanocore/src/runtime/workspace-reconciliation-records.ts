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
export { listWorkspaceReconciliationRecords } from './workspace-reconciliation-read.js';

import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceReconciliationRecord } from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { assertCanonicalDirectory, readCanonicalFile } from '@openkit/storage';
import { listStoredWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import type { FsStore } from '../lib/store.js';
import { readProduct } from '../storage/control-store-product-records.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import { AgentSessionRecordSchema } from '../storage/workspace-file-records.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { readNanoHostOriginalSandboxBinding } from './nanohost-original-placement.js';
import {
  getWorkerBackendSession,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import { workerStorageScopeDigest } from './worker-storage-bindings.js';
import { listWorkspaceReconciliationRecords } from './workspace-reconciliation-read.js';
import {
  RawWorkspaceCaptureV1Schema,
  readRawWorkspaceCapture,
  readWorkspaceCollection,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
} from './workspace-snapshot-chain.js';

export { resolveWorkspaceReconciliationRecord } from '../storage/workspace-reconciliation-decision.js';

/** Returns the code-owned keys for the three original capture boundaries. */
function workspaceCaptureCollectionIds(packageSnapshotId: string): string[] {
  const hash = createHash('sha256').update(packageSnapshotId).digest('hex');
  return ['turn-end', 'release', 'successor'].map((boundary) => `${boundary}-${hash}`);
}

/** Selects an explicit teardown decision for one of the original package's capture keys. */
export function hasAbandonedWorkspaceCapture(
  db: WorkspaceDb,
  anchor: Pick<WorkerBackendSessionRecord, 'attemptId' | 'workspaceId' | 'packageSnapshotId'>
): boolean {
  const keys = workspaceCaptureCollectionIds(anchor.packageSnapshotId);
  return listWorkspaceReconciliationRecords(db, anchor.workspaceId).some(
    (record) =>
      keys.some((key) => record.id === `wrr_capture_${key}`) &&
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

/** Reads the retained source binding, not candidate bytes or current attachment authority. */
async function readWorkspaceCaptureMetadata(
  dataRoot: string,
  workspaceId: string,
  collectionId: string
) {
  const root = workspaceCapturePath(dataRoot, workspaceId, collectionId);
  for (const path of [
    join(dataRoot, 'workspaces', workspaceId),
    dirname(dirname(dirname(root))),
    dirname(dirname(root)),
    dirname(root),
    root,
  ]) {
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!metadata) return null;
    assertCanonicalDirectory(path);
  }
  const path = join(root, 'collection.json');
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 65_536)
    throw new Error('Workspace capture source metadata is invalid.');
  const bytes = readCanonicalFile(path);
  if (bytes.length > 65_536) throw new Error('Workspace capture source metadata is too large.');
  const source = readRetainedV1(
    JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)),
    (value) => RawWorkspaceCaptureV1Schema.parse(value)
  );
  if (source.identity.workspaceId !== workspaceId || source.identity.collectionId !== collectionId)
    throw new Error('Workspace capture source lineage conflicts.');
  return source.identity;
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
  retained: AgentEnvironmentPackage,
  identity: WorkspaceCollectionIdentity,
  store?: FsStore
): WorkspaceCollectionIdentity {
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
  const session = AgentSessionRecordSchema.parse(
    store
      ? store.getAgentSession(anchor.agentSessionId)
      : readProduct(db.sqlite, owner, 'agent-session', anchor.agentSessionId)?.record
  );
  const turn = readProduct(db.sqlite, owner, 'turn', anchor.turnId)?.record;
  const slot = (retained.extensions.openkit as { workerStorage?: { workSlotRef?: string } })
    .workerStorage?.workSlotRef;
  const original = requireNanoHostObservation(coreDb, (sqlite) =>
    readNanoHostOriginalSandboxBinding(
      { sqlite },
      {
        storageRef: identity.storageRef,
        workSlotRef: identity.workSlot,
        attachmentGeneration: identity.attachmentGeneration,
      }
    )
  );
  if (
    !turn ||
    turn.threadId !== anchor.threadId ||
    turn.agentSessionId !== anchor.agentSessionId ||
    turn.agentId !== retained.agent.agentId ||
    session.id !== anchor.agentSessionId ||
    session.workspaceId !== anchor.workspaceId ||
    session.threadId !== anchor.threadId ||
    session.agentId !== retained.agent.agentId ||
    !original ||
    identity.workspaceId !== anchor.workspaceId ||
    identity.threadId !== anchor.threadId ||
    identity.turnId !== anchor.turnId ||
    identity.agentSessionId !== anchor.agentSessionId ||
    identity.packageSnapshotId !== anchor.packageSnapshotId ||
    identity.workSlot !== slot ||
    identity.scopeDigest !== workerStorageScopeDigest(anchor.workspaceId) ||
    identity.sandboxId !== original.sandboxId ||
    original.retirementTarget.runtimeTargetId !== anchor.runtimeTargetId ||
    original.retirementTarget.deploymentId !== anchor.deploymentId ||
    original.retirementTarget.originHostEpochId !== anchor.originPhysicalEpoch ||
    !original.contributors.some(
      (contributor) =>
        contributor.workspaceId === identity.workspaceId &&
        contributor.threadId === identity.threadId &&
        contributor.workSlotRef === identity.workSlot &&
        contributor.attachmentGeneration === identity.attachmentGeneration
    )
  )
    throw new Error('Workspace capture original placement is unavailable or changed.');
  return identity;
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
  store?: FsStore,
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
  let fullOwner: WorkerBackendSessionRecord | undefined;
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
    environmentPackage ??= requireAgentEnvironmentPackageSnapshot(
      db,
      anchor.workspaceId,
      anchor.packageSnapshotId
    ).snapshot;
    const retained = db.sqlite
      .prepare(
        'SELECT schema_version AS schemaVersion, identity_json AS identity FROM workspace_snapshot_collections WHERE workspace_id=? AND collection_id=? LIMIT 2'
      )
      .all(anchor.workspaceId, collectionId) as Array<{ schemaVersion: unknown; identity: string }>;
    if (retained.length > 1)
      throw new Error('Workspace capture retained original identity is ambiguous.');
    const recorded = prior
      ? WorkspaceCollectionIdentitySchema.parse(prior.backendHandleSummary.identity)
      : retained[0]
        ? readRetainedV1(retained[0], () =>
            WorkspaceCollectionIdentitySchema.parse(JSON.parse(retained[0]!.identity))
          )
        : metadata;
    if (
      !recorded ||
      recorded.collectionId !== collectionId ||
      (metadata && !isDeepStrictEqual(metadata, recorded))
    )
      throw new Error('Workspace capture retained original identity conflicts.');
    const identity = originalCaptureIdentity(
      coreDb,
      db,
      owner,
      environmentPackage,
      recorded,
      store
    );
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
    if (receipt && !prior) continue;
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
