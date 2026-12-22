import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import {
  type BackendWorkspaceHandle,
  BackendWorkspaceHandleReaderSchema,
  type WorkerOutputManifest,
  WorkerOutputManifestReaderSchema,
  type WorkspaceInputSnapshot,
  WorkspaceInputSnapshotReaderSchema,
  type WorkspaceMaterializationRecord,
  WorkspaceMaterializationRecordReaderSchema,
  WorkspaceSynchronizationBackendKindSchema,
} from '@openkit/protocol/retained';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from '../runtime/workspace-materializer.js';
import {
  workspaceSnapshotAcceptedCommitIsKnown,
  workspaceSnapshotAcceptedCommitIsKnownSteps,
} from '../runtime/workspace-snapshot-chain.js';
import type { StorageReadTx } from './core-write-operation-table.js';

/**
 * Lists durable workspace input snapshots for one workspace.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Stored input snapshots in newest-first order.
 */
export function listWorkspaceInputSnapshots(
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceInputSnapshot[] {
  return listPayloadRows(
    tx,
    'workspace_input_snapshots',
    workspaceId,
    WorkspaceInputSnapshotReaderSchema
  );
}

/** Shares the original complete owner predicate in released native contributions. */
export function* readWorkspaceInputSnapshotsSteps(
  tx: StorageReadTx,
  workspaceId: string
): Generator<void, WorkspaceInputSnapshot[], void> {
  return yield* readPayloadRowsSteps(
    tx,
    'workspace_input_snapshots',
    workspaceId,
    WorkspaceInputSnapshotReaderSchema
  );
}

/**
 * Lists durable workspace materialization records for one workspace.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceId Workspace id.
 * @returns Stored materialization records in newest-first order.
 */
export function listWorkspaceMaterializationRecords(
  tx: StorageReadTx,
  workspaceId: string
): WorkspaceMaterializationRecord[] {
  return listPayloadRows(
    tx,
    'workspace_materialization_records',
    workspaceId,
    WorkspaceMaterializationRecordReaderSchema
  );
}

/** Shares the original complete owner predicate in released native contributions. */
export function* readWorkspaceMaterializationRecordsSteps(
  tx: StorageReadTx,
  workspaceId: string
): Generator<void, WorkspaceMaterializationRecord[], void> {
  return yield* readPayloadRowsSteps(
    tx,
    'workspace_materialization_records',
    workspaceId,
    WorkspaceMaterializationRecordReaderSchema
  );
}

/**
 * Lists durable backend workspace handles for one workspace.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceId Workspace id.
 * @returns Stored backend handles in newest-first order.
 */
export function listBackendWorkspaceHandles(
  tx: StorageReadTx,
  workspaceId: string
): BackendWorkspaceHandle[] {
  return listPayloadRows(
    tx,
    'backend_workspace_handles',
    workspaceId,
    BackendWorkspaceHandleReaderSchema
  );
}

/** Shares the original complete owner predicate in released native contributions. */
export function* readBackendWorkspaceHandlesSteps(
  tx: StorageReadTx,
  workspaceId: string
): Generator<void, BackendWorkspaceHandle[], void> {
  return yield* readPayloadRowsSteps(
    tx,
    'backend_workspace_handles',
    workspaceId,
    BackendWorkspaceHandleReaderSchema
  );
}

/**
 * Requires an exact backend-handle handoff for every workspace input in one immutable package.
 *
 * @param tx Confined storage read transaction.
 * @param environmentPackage Immutable package whose original inputs and logical slot define the expected handoff set.
 * @param expectedBackend Optional exact physical backend owner required by cleanup projection.
 * @returns Exact package-owned backend handles in storage order.
 * @throws Error when a declared input is missing, duplicated, or joined by an unexpected handle.
 */
export function requireCompleteBackendWorkspaceHandleHandoff(
  tx: StorageReadTx,
  environmentPackage: AgentEnvironmentPackage,
  expectedBackend?: {
    /** Exact backend family persisted by the Core anchor. */
    readonly backendKind: string;
    /** Exact backend version persisted by the Core anchor. */
    readonly backendVersion: string | null;
    /** Exact physical worker session id persisted by the Core anchor. */
    readonly workerSessionId: string;
  }
): BackendWorkspaceHandle[] {
  const steps = completeBackendHandoffSteps(tx, environmentPackage, expectedBackend, true);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Shares the original complete owner predicate in released native contributions. */
export function* requireCompleteBackendWorkspaceHandleHandoffSteps(
  tx: StorageReadTx,
  environmentPackage: AgentEnvironmentPackage,
  expectedBackend?: Parameters<typeof requireCompleteBackendWorkspaceHandleHandoff>[2]
): Generator<void, BackendWorkspaceHandle[], void> {
  return yield* completeBackendHandoffSteps(tx, environmentPackage, expectedBackend, false);
}

/** Keeps synchronous leaf inventories separate without a nested transaction over handoff validation. */
function* completeBackendHandoffSteps(
  tx: StorageReadTx,
  environmentPackage: AgentEnvironmentPackage,
  expectedBackend: Parameters<typeof requireCompleteBackendWorkspaceHandleHandoff>[2],
  synchronousLeafReads: boolean
): Generator<void, BackendWorkspaceHandle[], void> {
  const expectedRecordIds = new Set(
    environmentPackage.workspace.inputs.map(
      (input) => `wmr_${environmentPackage.snapshotId}_${input.id}`
    )
  );
  const handles = (
    synchronousLeafReads
      ? listBackendWorkspaceHandles(tx, environmentPackage.scope.workspaceId)
      : yield* readBackendWorkspaceHandlesSteps(tx, environmentPackage.scope.workspaceId)
  ).filter((handle) => handle.packageSnapshotId === environmentPackage.snapshotId);
  const actualRecordIds = handles.map((handle) => handle.materializationRecordId);
  const uniqueActualRecordIds = new Set(actualRecordIds);
  const materializationRecords = (
    synchronousLeafReads
      ? listWorkspaceMaterializationRecords(tx, environmentPackage.scope.workspaceId)
      : yield* readWorkspaceMaterializationRecordsSteps(tx, environmentPackage.scope.workspaceId)
  ).filter((record) => record.packageSnapshotId === environmentPackage.snapshotId);
  const materializationRecordsById = new Map(
    materializationRecords.map((record) => [record.id, record] as const)
  );
  const inputSnapshotsById = new Map(
    (synchronousLeafReads
      ? listWorkspaceInputSnapshots(tx, environmentPackage.scope.workspaceId)
      : yield* readWorkspaceInputSnapshotsSteps(tx, environmentPackage.scope.workspaceId)
    ).map((snapshot) => [snapshot.id, snapshot] as const)
  );
  const packageInputsById = new Map(
    environmentPackage.workspace.inputs.map((input) => [input.id, input] as const)
  );

  let incomplete =
    actualRecordIds.length !== uniqueActualRecordIds.size ||
    uniqueActualRecordIds.size !== expectedRecordIds.size ||
    [...uniqueActualRecordIds].some((recordId) => !expectedRecordIds.has(recordId)) ||
    materializationRecordsById.size !== expectedRecordIds.size;
  if (!incomplete) {
    for (const handle of handles) {
      const record = materializationRecordsById.get(handle.materializationRecordId);
      const inputId = record?.id.replace(`wmr_${environmentPackage.snapshotId}_`, '') ?? '';
      const packageInput = packageInputsById.get(inputId);
      const expectedInputSnapshotId = `wis_${environmentPackage.snapshotId}_${inputId}`;
      const snapshot = inputSnapshotsById.get(expectedInputSnapshotId);
      const expectedSourceId =
        packageInput && typeof packageInput.source.sourceId === 'string'
          ? packageInput.source.sourceId
          : undefined;
      let canonicalSnapshot =
        packageInput && snapshot && expectedBackend
          ? buildWorkspaceInputSnapshots({
              backendCapabilities: snapshot.backend.capabilitySummary,
              backendKind: WorkspaceSynchronizationBackendKindSchema.parse(
                expectedBackend.backendKind
              ),
              createdAt: snapshot.createdAt,
              environmentPackage: {
                ...environmentPackage,
                workspace: { ...environmentPackage.workspace, inputs: [packageInput] },
              },
            })[0]
          : undefined;
      // The immutable AEP retains the original source identity; the slot cursor or a capture receipt proves a later accepted Core commit used as the materialized base.
      const workSlot = (
        environmentPackage.extensions.openkit as {
          workerStorage?: { workSlotRef?: string };
        }
      )?.workerStorage?.workSlotRef;
      if (
        canonicalSnapshot &&
        packageInput?.access === 'read-write' &&
        packageInput.source.kind === 'git' &&
        snapshot?.base.commit &&
        snapshot.base.commit !== canonicalSnapshot.base.commit &&
        workSlot &&
        (synchronousLeafReads
          ? workspaceSnapshotAcceptedCommitIsKnown(
              tx,
              environmentPackage.scope.workspaceId,
              workSlot,
              environmentPackage.scope.threadId,
              snapshot.base.commit
            )
          : yield* workspaceSnapshotAcceptedCommitIsKnownSteps(
              tx,
              environmentPackage.scope.workspaceId,
              workSlot,
              environmentPackage.scope.threadId,
              snapshot.base.commit
            ))
      ) {
        canonicalSnapshot = {
          ...canonicalSnapshot,
          base: { ...canonicalSnapshot.base, commit: snapshot.base.commit },
        };
      }
      const canonicalRecord =
        canonicalSnapshot && expectedBackend && packageInput && record
          ? buildWorkspaceMaterializationRecords({
              createdAt: record.createdAt,
              inputSnapshots: [canonicalSnapshot],
              materialization: {
                backendKind: WorkspaceSynchronizationBackendKindSchema.parse(
                  expectedBackend.backendKind
                ),
                ...(record.readinessEvidence.some((evidence) =>
                  evidence.kind.startsWith('backend.')
                )
                  ? {
                      backendStatus: {
                        health: 'ready' as const,
                        version: expectedBackend.backendVersion,
                      },
                    }
                  : {}),
                packageSnapshotId: environmentPackage.snapshotId,
                requiredCapabilities: environmentPackage.backend.requiredCapabilities,
                sandbox: { name: expectedBackend.workerSessionId, state: 'created' },
                workspaceInputs: [{ id: packageInput.id, target: packageInput.target }],
              },
            })[0]
          : undefined;
      if (
        !record ||
        !packageInput ||
        !snapshot ||
        handle.id !== `bwh_${record.id}` ||
        handle.workspaceId !== environmentPackage.scope.workspaceId ||
        handle.materializationRecordId !== record.id ||
        handle.packageSnapshotId !== environmentPackage.snapshotId ||
        handle.retention !== 'until-reconciliation' ||
        handle.createdAt !== record.createdAt ||
        record.workspaceId !== environmentPackage.scope.workspaceId ||
        record.packageSnapshotId !== environmentPackage.snapshotId ||
        record.inputSnapshotId !== expectedInputSnapshotId ||
        record.strategy !== snapshot.strategy ||
        !isDeepStrictEqual(record.base, snapshot.base) ||
        record.sourceId !== expectedSourceId ||
        record.backendKind !== handle.backendKind ||
        record.workerSessionId !== handle.workerSessionId ||
        snapshot.workspaceId !== environmentPackage.scope.workspaceId ||
        snapshot.resourceId !== inputId ||
        snapshot.sourceId !== expectedSourceId ||
        !isDeepStrictEqual(handle.transportRefs, [
          { kind: 'materialized-root', ref: record.materializedRootRef },
        ]) ||
        (expectedBackend !== undefined &&
          (!canonicalSnapshot ||
            !canonicalRecord ||
            !isDeepStrictEqual(snapshot, canonicalSnapshot) ||
            !isDeepStrictEqual(record, canonicalRecord) ||
            handle.backendKind !== expectedBackend.backendKind ||
            handle.workerSessionId !== expectedBackend.workerSessionId))
      ) {
        incomplete = true;
        break;
      }
      yield;
    }
  }
  if (incomplete) {
    throw new Error(
      `Workspace backend handle handoff is incomplete for package ${environmentPackage.snapshotId}.`
    );
  }

  return handles;
}

/**
 * Lists JSON payload rows from one workspace sync table.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param tableName Workspace sync table name.
 * @param workspaceId Workspace id.
 * @param schema Payload schema parser.
 * @returns Parsed payloads in newest-first order.
 */
export function listPayloadRows<T>(
  tx: StorageReadTx,
  tableName:
    | 'workspace_input_snapshots'
    | 'workspace_materialization_records'
    | 'backend_workspace_handles'
    | 'worker_output_manifests'
    | 'workspace_change_sets',
  workspaceId: string,
  schema: { parse(value: unknown): T }
): T[] {
  const steps = readPayloadRowsSteps(tx, tableName, workspaceId, schema);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Shares the original complete owner predicate in released native contributions. */
function* readPayloadRowsSteps<T>(
  tx: StorageReadTx,
  tableName:
    | 'workspace_input_snapshots'
    | 'workspace_materialization_records'
    | 'backend_workspace_handles'
    | 'worker_output_manifests'
    | 'workspace_change_sets',
  workspaceId: string,
  schema: { parse(value: unknown): T }
): Generator<void, T[], void> {
  const result: T[] = [];
  let after: { createdAt: string; rowid: string } | undefined;
  for (;;) {
    const rows = tx.all<{
      pageRowid: string;
      pageCreatedAt: string;
      schemaVersion: unknown;
      payload_json: string;
    }>(
      `SELECT CAST(rowid AS TEXT) AS pageRowid, created_at AS pageCreatedAt,
        schema_version AS schemaVersion, payload_json
      FROM ${tableName}
      WHERE workspace_id = ?
        ${after ? 'AND (created_at > ? OR (created_at = ? AND rowid > ?))' : ''}
      ORDER BY created_at ASC, rowid ASC LIMIT 128`,
      workspaceId,
      ...(after ? [after.createdAt, after.createdAt, after.rowid] : [])
    );
    if (!rows.length) return result.reverse();
    const page = rows.map(({ pageRowid: _pageRowid, pageCreatedAt: _pageCreatedAt, ...row }) =>
      schema.parse(readRetainedV1(row, () => JSON.parse(row.payload_json)) as unknown)
    );
    result.push(...page);
    const last = rows.at(-1)!;
    after = { createdAt: last.pageCreatedAt, rowid: last.pageRowid };
    yield;
  }
}

/**
 * Lists durable worker output manifests for one workspace.
 *
 * @param tx Confined storage read transaction.
 * @param workspaceId Workspace id.
 * @returns Stored output manifests in newest-first order.
 */
export function listWorkerOutputManifests(
  tx: StorageReadTx,
  workspaceId: string
): WorkerOutputManifest[] {
  return listPayloadRows(
    tx,
    'worker_output_manifests',
    workspaceId,
    WorkerOutputManifestReaderSchema
  );
}
