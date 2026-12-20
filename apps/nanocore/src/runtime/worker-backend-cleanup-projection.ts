import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { BackendWorkspaceHandle, RuntimeEvidenceRecord } from '@openkit/protocol/retained';
import type { WorkspaceDb } from '../storage/db.js';
import {
  type RecordWorkerBackendTeardownEvidenceInput,
  recordWorkerBackendTeardownEvidence,
} from './runtime-evidence.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceMaterializationRecords,
  requireCompleteBackendWorkspaceHandleHandoff,
  updateBackendWorkspaceHandleCleanupStatus,
} from './workspace-sync-records.js';

/** Final successful backend cleanup input accepted by the authoritative workspace projector. */
export type ProjectWorkerBackendCleanupInput = Omit<
  RecordWorkerBackendTeardownEvidenceInput,
  'outcome'
> & {
  /** Immutable package whose workspace handoff must be complete inside this transaction. */
  readonly environmentPackage: AgentEnvironmentPackage;
  /** Exact physical worker session id persisted by the Core anchor. */
  readonly backendSessionId: string;
  /** Only final physical success is authoritative workspace teardown evidence. */
  readonly outcome: 'succeeded';
  /** Durable Core proof of whether the workspace handoff transaction was published. */
  readonly workspaceHandoffState: 'pending' | 'complete';
  /** Exact physical cleanup and its recovery proof establish an unpublished handoff; empty tables alone are insufficient. */
  readonly materializationNotPublished?: boolean | undefined;
};

/** Atomic workspace projection produced after one physical backend cleanup attempt. */
export interface WorkerBackendCleanupProjectionResult {
  /** Package workspace handles updated by the projection. */
  readonly handles: BackendWorkspaceHandle[];
  /** Package-level teardown evidence written even when the package has no workspace inputs. */
  readonly evidence: RuntimeEvidenceRecord;
  /** Whether Core may repair a pending handoff marker to complete. */
  readonly workspaceHandoffComplete: boolean;
}

/**
 * Atomically projects backend cleanup into workspace handles and package teardown evidence.
 *
 * @param workspaceDb Workspace database owned by the scheduler admission user.
 * @param input Complete package-level teardown evidence input.
 * @returns Updated handles and deterministic teardown evidence after native durable acknowledgement.
 * @throws Error on refusal or unknown acknowledgement; no physical release is inferred.
 */
export async function projectWorkerBackendCleanup(
  workspaceDb: WorkspaceDb,
  input: ProjectWorkerBackendCleanupInput
): Promise<WorkerBackendCleanupProjectionResult> {
  if (workspaceDb.sqlite.inTransaction)
    throw new Error('Cleanup publication cannot span a Main transaction.');
  const { getControlStoreWorkerClient } = await import('../storage/control-store-worker-client.js');
  const { nativeProductScope } = await import('../storage/workspace-file-records.js');
  const scope = nativeProductScope(workspaceDb.dataRoot, {
    kind: 'workspace',
    workspaceId: workspaceDb.workspaceId,
  });
  const client = getControlStoreWorkerClient();
  const database = `workspace:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot: workspaceDb.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  return client.projectCleanup(database, input);
}

/** Applies the whole cleanup decision in the caller's owning transaction, without opening or committing a sibling body. */
export function projectWorkerBackendCleanupInDb(
  workspaceDb: WorkspaceDb,
  input: ProjectWorkerBackendCleanupInput
): WorkerBackendCleanupProjectionResult {
  if (!workspaceDb.sqlite.inTransaction)
    throw new Error('Backend cleanup projection requires its owning transaction.');
  const packageHandles = listBackendWorkspaceHandles(workspaceDb, input.workspaceId).filter(
    (handle) => handle.packageSnapshotId === input.packageSnapshotId
  );
  const packageMaterializations = listWorkspaceMaterializationRecords(
    workspaceDb,
    input.workspaceId
  ).filter((record) => record.packageSnapshotId === input.packageSnapshotId);
  const anyHandoffRows = packageHandles.length > 0 || packageMaterializations.length > 0;
  const workspaceHandoffComplete =
    input.workspaceHandoffState === 'complete' ||
    anyHandoffRows ||
    input.environmentPackage.workspace.inputs.length === 0 ||
    input.materializationNotPublished === true;
  // Main may have observed empty tables before another native publication committed.
  // Refuse the stale proof in this transaction; the next pass must use the existing takeover owner.
  if (input.materializationNotPublished === true && anyHandoffRows)
    throw new Error(
      `Workspace backend handle handoff is incomplete for package ${input.packageSnapshotId}.`
    );
  // Exact no-materialization proof survives the complete marker.
  // Published rows still require the full handoff validator after their takeover/disposition has been evaluated.
  if (
    anyHandoffRows ||
    (input.workspaceHandoffState === 'complete' && input.materializationNotPublished !== true)
  ) {
    const verifiedHandles = requireCompleteBackendWorkspaceHandleHandoff(
      workspaceDb,
      input.environmentPackage,
      {
        backendKind: input.backendType,
        backendVersion: input.backendVersion,
        workerSessionId: input.backendSessionId,
      }
    );
    if (
      verifiedHandles.some(
        (handle) =>
          (handle.cleanupStatus === 'pending' && handle.updatedAt !== handle.createdAt) ||
          (handle.cleanupStatus === 'cleaned' && handle.updatedAt !== input.completedAt) ||
          !['pending', 'retained', 'cleaned'].includes(handle.cleanupStatus)
      )
    ) {
      throw new Error(
        `Workspace backend handle handoff is incomplete for package ${input.packageSnapshotId}.`
      );
    }
  }
  const handles = updateBackendWorkspaceHandleCleanupStatus(
    workspaceDb,
    input.workspaceId,
    input.packageSnapshotId,
    'cleaned',
    input.completedAt
  );
  const evidence = recordWorkerBackendTeardownEvidence(workspaceDb, input);
  return { evidence, handles, workspaceHandoffComplete };
}
