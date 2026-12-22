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
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { nanoHostIncarnationIdFromBackendSessionId } from '@openkit/protocol';
import type {
  EvidenceBundleRecord,
  WorkspaceReconciliationRecord,
} from '@openkit/protocol/retained';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type FilesCaptureReadQuery,
  filesSyncStorageOperations,
} from '../storage-operations/files.js';
import { findNamedAgentEnvironmentPackageSnapshotAsync } from './aep-snapshot-ledger.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

import { workerStorageScopeDigest } from './worker-storage-bindings.js';
import {
  listWorkspaceReconciliationRecords,
  matchesCompletedWorkspaceCaptureRecovery,
} from './workspace-reconciliation-read.js';
import {
  readRawWorkspaceCapture,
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
  tx: StorageReadTx,
  anchor: Pick<WorkerBackendSessionRecord, 'attemptId' | 'workspaceId' | 'packageSnapshotId'>,
  boundary: 'turn-end' | 'release' | 'successor' | 'launch'
): boolean {
  return abandonedCapture(
    listWorkspaceReconciliationRecords(tx, anchor.workspaceId),
    anchor,
    boundary
  );
}

function abandonedCapture(
  records: readonly WorkspaceReconciliationRecord[],
  anchor: Pick<WorkerBackendSessionRecord, 'attemptId' | 'packageSnapshotId'>,
  boundary: string
) {
  const key = `${boundary}-${createHash('sha256').update(anchor.packageSnapshotId).digest('hex')}`;
  return records.some(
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
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceReconciliationRecord[] {
  return [...listWorkspaceReconciliationRecords(tx, workspaceId)].reverse();
}

type CaptureScope = Pick<WorkspaceDb, 'workspaceId' | 'dataRoot'>;

interface CaptureAttachmentFact {
  readonly threadId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly agentId: string | null;
  readonly retainedStorage: {
    readonly storageRef: string;
    readonly workSlotRef: string;
    readonly attachmentGeneration: number;
  } | null;
}

interface CaptureCollectionFact {
  readonly identity: WorkspaceCollectionIdentity;
  readonly result: Record<string, unknown>;
  readonly hasCandidate: boolean;
}

async function readCaptureOffMain<T>(
  db: CaptureScope,
  query: FilesCaptureReadQuery
): Promise<{ readonly value: T; readonly databasePath: string }> {
  const target = await workspaceTarget(db.dataRoot, db.workspaceId, { access: 'read' });
  const value = (await getCoreStorageClient(db.dataRoot).read(
    target,
    filesSyncStorageOperations.ops.captureRead,
    { workspaceId: db.workspaceId, caller: CORE_CALLER, query }
  )) as T;
  return { value, databasePath: target.dbPath };
}

export async function readAbandonedWorkspaceCapture(
  db: CaptureScope,
  anchor: Pick<WorkerBackendSessionRecord, 'attemptId' | 'packageSnapshotId'>,
  boundary: Parameters<typeof hasAbandonedWorkspaceCapture>[2]
): Promise<boolean> {
  const {
    value: { records },
  } = await readCaptureOffMain<{ readonly records: WorkspaceReconciliationRecord[] }>(db, {
    kind: 'records',
    collectionIds: workspaceCaptureCollectionIds(anchor.packageSnapshotId),
  });
  return abandonedCapture(records, anchor, boundary);
}

/** Derives original capture lineage from admitted records, never replacement attachment state. */
async function originalCaptureIdentity(
  db: CaptureScope,
  anchor: WorkerBackendSessionRecord,
  retained: AgentEnvironmentPackage
): Promise<
  Omit<WorkspaceCollectionIdentity, 'collectionId' | 'attachmentGeneration'> & {
    historicalGeneration: number | undefined;
  }
> {
  // Callers supply the exact snapshot and anchor from their validated owning readers.
  if (
    retained.snapshotId !== anchor.packageSnapshotId ||
    retained.scope.workspaceId !== anchor.workspaceId ||
    retained.scope.threadId !== anchor.threadId ||
    retained.scope.turnId !== anchor.turnId ||
    retained.scope.launchId !== anchor.launchId ||
    retained.backend.preferred !== anchor.backendKind
  )
    throw new Error('Workspace capture original package or backend lineage conflicts.');
  const { value: launch } = await readCaptureOffMain<CaptureAttachmentFact>(db, {
    kind: 'attachment',
    threadId: anchor.threadId,
    turnId: anchor.turnId,
    attemptId: anchor.attemptId,
  });
  const slot = (retained.extensions.openkit as { workerStorage?: { workSlotRef?: string } })
    .workerStorage?.workSlotRef;
  const original = launch.retainedStorage;
  if (
    launch.threadId !== anchor.threadId ||
    launch.launchId !== anchor.launchId ||
    launch.packageSnapshotId !== anchor.packageSnapshotId ||
    launch.agentId !== retained.agent.agentId ||
    !original ||
    original.workSlotRef !== slot
  )
    throw new Error('Workspace capture original AgentSession attachment is unavailable.');
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
  return {
    workspaceId: anchor.workspaceId,
    threadId: anchor.threadId,
    turnId: anchor.turnId,
    launchId: anchor.launchId,
    packageSnapshotId: anchor.packageSnapshotId,
    storageRef: original.storageRef,
    workSlot: original.workSlotRef,
    historicalGeneration: original.attachmentGeneration,
    scopeDigest: workerStorageScopeDigest(anchor.workspaceId),
    sandboxId: incarnationId,
  };
}

/**
 * Normalizes exact original sources; false proves no pending source, not completed invocation.
 * @param coreDb Existing Core connection owning the exact backend anchor.
 * @param db Original Workspace coordinates for the retained read-only peer.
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
  db: CaptureScope,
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
        | 'launchId'
        | 'sandboxBindingRef'
      >
    >,
  environmentPackage?: AgentEnvironmentPackage,
  _store?: unknown,
  beforePublication?: () => void,
  publicationGuard?: NanoHostFinalPublicationGuard
): Promise<boolean> {
  if (
    coreDb.dataRoot !== db.dataRoot ||
    db.workspaceId !== anchor.workspaceId ||
    (environmentPackage && environmentPackage.snapshotId !== anchor.packageSnapshotId)
  )
    throw new Error('Workspace capture recovery scope conflicts.');
  const collectionIds = workspaceCaptureCollectionIds(anchor.packageSnapshotId);
  const {
    value: { records },
    databasePath,
  } = await readCaptureOffMain<{ readonly records: WorkspaceReconciliationRecord[] }>(db, {
    kind: 'records',
    collectionIds,
  });
  let original: Awaited<ReturnType<typeof originalCaptureIdentity>> | undefined;
  let fullOwner: WorkerBackendSessionRecord | undefined =
    'backendLineage' in anchor ? anchor : undefined;
  let blocked = false;
  for (const collectionId of workspaceCaptureCollectionIds(anchor.packageSnapshotId)) {
    const prior = records.find((row) => row.id === `wrr_capture_${collectionId}`);
    // The exact package key is safe to probe before requiring optional historical attachment proof.
    const metadata = await readWorkspaceCaptureMetadata(db.dataRoot, db.workspaceId, collectionId);
    if (!metadata && !prior) continue;
    fullOwner ??=
      ((await requireNanoHostSnapshot(
        coreDb,
        'nanohost.backend-session' as never,
        {
          attemptId: anchor.attemptId,
        } as never
      )) as WorkerBackendSessionRecord | null) ?? undefined;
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
          'launchId',
          'sandboxBindingRef',
        ] as const
      ).some((key) => anchor[key] !== undefined && owner[key] !== anchor[key])
    )
      throw new Error('Workspace capture original backend owner is unavailable or changed.');
    if (!original) {
      if (!environmentPackage) {
        const snapshot = await findNamedAgentEnvironmentPackageSnapshotAsync(
          { workspaceId: db.workspaceId, databasePath },
          anchor.workspaceId,
          owner.launchId,
          anchor.packageSnapshotId
        );
        if (!snapshot) {
          throw new Error(
            `Agent environment package snapshot not found: ${anchor.packageSnapshotId}`
          );
        }
        environmentPackage = snapshot.snapshot;
      }
      original = await originalCaptureIdentity(db, owner, environmentPackage);
    }
    const { historicalGeneration, ...lineage } = original;
    const expected = { ...lineage, collectionId };
    const { value: receipt } = await readCaptureOffMain<CaptureCollectionFact | null>(db, {
      kind: 'collection',
      storageRef: expected.storageRef,
      workSlot: expected.workSlot,
      collectionId,
    });
    const recorded = prior
      ? WorkspaceCollectionIdentitySchema.parse(prior.backendHandleSummary.identity)
      : receipt?.identity;
    if (receipt && !isDeepStrictEqual(receipt.identity, recorded))
      throw new Error('Workspace capture retained receipt identity conflicts.');
    let attachmentGeneration = recorded?.attachmentGeneration;
    if (recorded) {
      const { attachmentGeneration: _generation, ...coordinates } = recorded;
      if (!isDeepStrictEqual(coordinates, expected))
        throw new Error('Workspace capture retained original identity conflicts.');
    } else {
      const hold = (await requireNanoHostSnapshot(
        coreDb,
        'nanohost.sandbox-storage' as never,
        [owner.sandboxBindingRef] as never
      )) as {
        readonly storageRef: string;
        readonly scopeDigest: string;
        readonly workspaceId: string;
        readonly runtimeTargetId: string;
        readonly deploymentId: string;
        readonly attachmentGeneration: number;
        readonly contributors: readonly {
          readonly threadId: string;
          readonly workSlotRef: string;
          readonly attachmentGeneration: number;
        }[];
      } | null;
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
    // Both owning readers verify candidate bytes against their SHA-256 and length.
    // Compare their verified coordinates without transferring raw capture bodies to Main.
    if (
      source &&
      receipt &&
      (!receipt.hasCandidate ||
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
      const { value: bundle } = await readCaptureOffMain<EvidenceBundleRecord | null>(db, {
        kind: 'bundle',
        collectionId,
      });
      if (
        !source ||
        digest !== source.result.sha256 ||
        !bundle ||
        !record.evidenceBundleIds.includes(bundle.id) ||
        bundle.workspaceId !== identity.workspaceId ||
        bundle.threadId !== identity.threadId ||
        bundle.turnId !== identity.turnId ||
        bundle.launchId !== identity.launchId ||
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
