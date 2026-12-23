import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  nanoHostIncarnationIdFromBackendSessionId,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type EvidenceBundleRecord,
  type WorkspaceReconciliationRecord,
  WorkspaceReconciliationRecordSchema,
} from '@openkit/protocol/retained';
import type { WorkerBackendSessionRecord } from '../runtime/worker-backend-session-records.js';
import {
  listWorkspaceReconciliationRecords,
  matchesCompletedWorkspaceCaptureRecovery,
} from '../runtime/workspace-reconciliation-read.js';
import {
  type RawWorkspaceCapture,
  readWorkspaceCollection,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
} from '../runtime/workspace-snapshot-chain.js';
import { StoredWorkspaceReconciliationRecordV1Schema } from '../runtime/workspace-sync-outcomes-v1.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { listWorkspaceMaterializationRecords } from './workspace-handoff-read.js';

interface WorkspaceReconciliationRecordRow {
  readonly schemaVersion: unknown;
  readonly payload_json: string;
}

function workspaceScopeDigest(workspaceId: string): string {
  if (workspaceId.length < 1 || workspaceId.length > 512) {
    throw new Error('Worker Workspace is invalid.');
  }
  return `sha256:${sha256Hex(JSON.stringify({ workspaceId }))}`;
}
/** Only original backend facts used by this Workspace reconciliation tuple; no current-authority boolean. */
export type WorkspaceCaptureAnchor = Pick<
  WorkerBackendSessionRecord,
  | 'attemptId'
  | 'workspaceId'
  | 'threadId'
  | 'turnId'
  | 'launchId'
  | 'packageSnapshotId'
  | 'backendKind'
  | 'backendSessionId'
  | 'sandboxBindingRef'
  | 'state'
>;

/**
 * Persists known reconciliation facts while preserving owned annotations and unchanged payload bytes.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param record Reconciliation record to persist.
 * @returns Stored public workspace reconciliation record.
 */
export function recordWorkspaceReconciliationRecord(
  tx: StorageWriteTx,
  record: WorkspaceReconciliationRecord
): WorkspaceReconciliationRecord {
  return persistWorkspaceReconciliationRecordV1(
    tx,
    WorkspaceReconciliationRecordSchema.parse(record)
  );
}

/** Persists validated current or imported v1 facts with the existing annotation-preserving update. */
export function persistWorkspaceReconciliationRecordV1(
  tx: StorageWriteTx,
  record: WorkspaceReconciliationRecord
): WorkspaceReconciliationRecord {
  const parsed = StoredWorkspaceReconciliationRecordV1Schema.parse(record);
  const existing = tx.get<WorkspaceReconciliationRecordRow>(
    'SELECT schema_version AS schemaVersion,payload_json FROM workspace_reconciliation_records WHERE workspace_id = ? AND reconciliation_record_id = ?',
    parsed.workspaceId,
    parsed.id
  );
  const retained = existing
    ? readRetainedV1(existing, () => JSON.parse(existing.payload_json))
    : null;
  const retainedCore = existing
    ? StoredWorkspaceReconciliationRecordV1Schema.parse(retained)
    : null;
  // Only fixed known facts change; retained root and reachability additions stay with this owner.
  const payload = existing
    ? {
        ...retained,
        ...parsed,
        backendReachability: { ...retained.backendReachability, ...parsed.backendReachability },
      }
    : parsed;
  const payloadJson =
    existing && isDeepStrictEqual(retainedCore, parsed)
      ? existing.payload_json
      : JSON.stringify(payload);
  tx.run(
    `INSERT INTO workspace_reconciliation_records (
      reconciliation_record_id,
      workspace_id,
      trigger_reason,
      state_after,
      payload_json,
      started_at,
      finished_at,
      updated_at,
      schema_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, reconciliation_record_id) DO UPDATE SET
      trigger_reason = excluded.trigger_reason,
      state_after = excluded.state_after,
      payload_json = excluded.payload_json,
      finished_at = excluded.finished_at,
      updated_at = excluded.updated_at,
      schema_version = excluded.schema_version`,
    parsed.id,
    parsed.workspaceId,
    parsed.triggerReason,
    parsed.stateAfter,
    payloadJson,
    parsed.startedAt,
    parsed.finishedAt,
    parsed.finishedAt ?? parsed.startedAt,
    writeRetainedV1({}).schemaVersion
  );

  return parsed;
}

const captureBundleId = ({ collectionId }: WorkspaceCollectionIdentity) =>
  `evb_capture_${collectionId}`;

/** What a stored record says about the source of a capture, or null when it says nothing of one. */
export function readCaptureClaim({
  backendHandleSummary: { identity, candidateDigest },
  evidenceBundleIds,
}: Pick<WorkspaceReconciliationRecord, 'backendHandleSummary' | 'evidenceBundleIds'>): {
  readonly identity: WorkspaceCollectionIdentity;
  readonly bundleId: string;
  readonly digest: string;
} | null {
  if (identity === undefined) return null;
  const capture = WorkspaceCollectionIdentitySchema.parse(identity);
  const bundleId = captureBundleId(capture);
  if (!isDeepStrictEqual(evidenceBundleIds, candidateDigest === null ? [] : [bundleId]))
    throw new Error('A capture does not name the evidence of its source.');
  return candidateDigest === null
    ? null
    : { identity: capture, bundleId, digest: String(candidateDigest) };
}

/**
 * Links arrived source to existing restricted evidence and recovery authority, without accepting capture.
 * @param tx Confined storage write transaction of the owning Workspace.
 * @param workspaceId Owning Workspace id.
 * @param anchor Exact original durable backend anchor.
 * @param value Original attachment identity, derived by its caller from owned lineage.
 * @param source Verified immutable raw source, or null when publication remains incomplete.
 * @param successorAttemptId Optional successor attempt id linked to the recovery record.
 * @param recordEvidence Optional callback to persist the restricted evidence bundle inside the same transaction.
 * @returns Existing recovery decision or a requires-human record that retains the backend.
 * @throws For conflicting source, original lineage, materialization, or retained recovery authority.
 */
export function recordWorkspaceCaptureRecovery(
  tx: StorageWriteTx,
  workspaceId: string,
  anchor: WorkspaceCaptureAnchor,
  value: WorkspaceCollectionIdentity,
  source: RawWorkspaceCapture | null,
  successorAttemptId?: string,
  recordEvidence?: (bundle: EvidenceBundleRecord) => void
): WorkspaceReconciliationRecord {
  const identity = WorkspaceCollectionIdentitySchema.parse(value);
  const hash = createHash('sha256').update(anchor.packageSnapshotId).digest('hex');
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
  if (
    workspaceId !== anchor.workspaceId ||
    identity.workspaceId !== anchor.workspaceId ||
    identity.threadId !== anchor.threadId ||
    identity.turnId !== anchor.turnId ||
    identity.launchId !== anchor.launchId ||
    identity.packageSnapshotId !== anchor.packageSnapshotId ||
    identity.scopeDigest !== workspaceScopeDigest(anchor.workspaceId) ||
    identity.sandboxId !== incarnationId ||
    !['turn-end', 'release', 'successor', 'launch'].some(
      (boundary) => identity.collectionId === `${boundary}-${hash}`
    ) ||
    (source &&
      (!isDeepStrictEqual(source.identity, identity) ||
        source.result.byteLength !== source.candidate.length ||
        source.result.sha256 !==
          `sha256:${createHash('sha256').update(source.candidate).digest('hex')}`))
  )
    throw new Error('Workspace capture recovery source or owner conflicts.');
  const id = `wrr_capture_${identity.collectionId}`;
  const prior = listWorkspaceReconciliationRecords(tx, identity.workspaceId).find(
    (row) => row.id === id
  );
  const priorSuccessor =
    typeof prior?.backendHandleSummary.successorAttemptId === 'string'
      ? prior.backendHandleSummary.successorAttemptId
      : undefined;
  const linkedSuccessor = successorAttemptId ?? priorSuccessor;
  const summary = {
    attemptId: anchor.attemptId,
    backendSessionId: anchor.backendSessionId,
    sandboxBindingRef: anchor.sandboxBindingRef,
    identity,
    candidateDigest: source?.result.sha256 ?? null,
    ...(linkedSuccessor ? { successorAttemptId: linkedSuccessor } : {}),
  };
  if (prior) {
    const old = prior.backendHandleSummary;
    if (
      prior.workspaceId !== identity.workspaceId ||
      ![anchor.attemptId, anchor.launchId, anchor.packageSnapshotId].every((id) =>
        prior.affectedRecordIds.includes(id)
      ) ||
      old.attemptId !== summary.attemptId ||
      old.backendSessionId !== summary.backendSessionId ||
      old.sandboxBindingRef !== summary.sandboxBindingRef ||
      !isDeepStrictEqual(WorkspaceCollectionIdentitySchema.parse(old.identity), identity) ||
      (old.candidateDigest !== null && source && old.candidateDigest !== source.result.sha256)
    )
      throw new Error('Workspace capture recovery retained lineage conflicts.');
    if (source && old.candidateDigest === null && prior.stateAfter !== 'requires-human')
      throw new Error(
        'Terminal Workspace capture disposition lacks the newly available source proof.'
      );
    if (!source || old.candidateDigest !== null) return prior;
  }
  const timestamp = source?.result.collectedAt ?? prior?.startedAt ?? new Date().toISOString();
  const bundleId = captureBundleId(identity);
  const materializations = listWorkspaceMaterializationRecords(tx, identity.workspaceId).filter(
    (record) => record.packageSnapshotId === anchor.packageSnapshotId
  );
  if (
    materializations.some(
      (record) =>
        record.workerSessionId !== anchor.backendSessionId ||
        record.backendKind !== anchor.backendKind
    )
  )
    throw new Error('Workspace capture materialization lineage conflicts.');
  if (source) {
    recordEvidence?.({
      id: bundleId,
      workspaceId: identity.workspaceId,
      threadId: identity.threadId,
      turnId: identity.turnId,
      launchId: identity.launchId,
      goalId: null,
      backendType: anchor.backendKind,
      sourceKind: 'workspace-capture-raw',
      summary: 'Original capture source; only its SQL receipt establishes collection acceptance.',
      rawEvidenceRefs: ['complete', 'collection.json'].map((name) => ({
        kind: 'workspace-capture-raw',
        ref: `evidence/backend/workspace-capture/${identity.collectionId}/${name}`,
      })),
      redactedEvidenceRefs: [],
      contentDigests: [source.result.sha256],
      retentionClass: 'restricted-raw',
      sensitivityClass: 'restricted',
      importStatus: 'collected',
      requiredFeatures: [],
      createdAt: timestamp,
    });
  }
  return recordWorkspaceReconciliationRecord(tx, {
    ...prior,
    id,
    workspaceId: identity.workspaceId,
    triggerReason: 'backend_takeover',
    affectedRecordIds: [
      anchor.attemptId,
      anchor.launchId,
      anchor.packageSnapshotId,
      ...materializations.map((record) => record.id),
    ],
    backendHandleSummary: summary,
    backendReachability: { status: 'unknown', checkedAt: timestamp, detail: null },
    collectedOutputManifestIds: [],
    evidenceBundleIds: source ? [bundleId] : [],
    stateBefore: prior?.stateBefore ?? anchor.state,
    stateAfter: 'requires-human',
    quarantineRefs: [],
    requiredHumanDecision: 'inspect_recovery',
    retentionDecision: 'retain-backend',
    startedAt: prior?.startedAt ?? timestamp,
    finishedAt: null,
  });
}

/** Resolves only from the exact accepted receipt; runs inside the caller's write transaction. */
export function completeWorkspaceCaptureRecovery(
  tx: StorageWriteTx,
  workspaceId: string,
  anchor: WorkspaceCaptureAnchor,
  identity: WorkspaceCollectionIdentity,
  source: RawWorkspaceCapture | null,
  recordEvidence?: (bundle: EvidenceBundleRecord) => void
): WorkspaceReconciliationRecord {
  const receipt = readWorkspaceCollection(tx, identity);
  if (
    !receipt ||
    (source &&
      (!receipt.candidate?.equals(source.candidate) ||
        ['head', 'previousHead', 'acceptedBase', 'unstable', 'sha256', 'byteLength'].some(
          (key) =>
            !isDeepStrictEqual(
              receipt.result[key],
              source.result[key as keyof typeof source.result]
            )
        )))
  )
    throw new Error('Workspace recovery requires its exact accepted capture receipt.');
  const record = recordWorkspaceCaptureRecovery(
    tx,
    workspaceId,
    anchor,
    identity,
    source,
    undefined,
    recordEvidence
  );
  if (
    record.backendHandleSummary.candidateDigest !== null &&
    (!receipt.candidate || record.backendHandleSummary.candidateDigest !== receipt.result.sha256)
  )
    throw new Error('Accepted Workspace capture contradicts its recorded original digest.');
  if (matchesCompletedWorkspaceCaptureRecovery(record, anchor, identity, receipt)) return record;
  if (record.stateAfter !== 'requires-human')
    throw new Error('Workspace capture disposition changed before receipt resolution.');
  return recordWorkspaceReconciliationRecord(tx, {
    ...record,
    stateBefore: 'requires-human',
    stateAfter: 'recovered',
    requiredHumanDecision: null,
    retentionDecision: 'teardown-backend',
    finishedAt: String(receipt.result.collectedAt),
  });
}
