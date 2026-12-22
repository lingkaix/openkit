import type {
  WorkerOutputManifest,
  WorkspaceReconciliationRecord,
  WorkspaceRecoveryDecision,
} from '@openkit/protocol/retained';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error-core.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import { StoredWorkspaceReconciliationRecordV1Schema } from '../runtime/workspace-sync-outcomes-v1.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { persistWorkspaceReconciliationRecordV1 } from './workspace-reconciliation-records.js';

interface ResumeWorkspaceRecoveryCollectionInput {
  /** Durable worker output manifests currently available for the workspace. */
  readonly workerOutputManifests?: readonly WorkerOutputManifest[];
}

/**
 * Resolves one human-required workspace reconciliation record.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param input Recovery decision input.
 * @returns Updated reconciliation record.
 * @throws StoreRecordNotFoundError for a missing record or OperationError for a known decision refusal.
 */
export function resolveWorkspaceReconciliationRecord(
  input: {
    /** Confined storage write transaction. */
    readonly tx: StorageWriteTx;
    /** Workspace id. */
    readonly workspaceId: string;
    /** Reconciliation record id. */
    readonly reconciliationRecordId: string;
    /** Human recovery decision. */
    readonly decision: WorkspaceRecoveryDecision;
    /** Decision timestamp. */
    readonly decidedAt: string;
  } & ResumeWorkspaceRecoveryCollectionInput
): WorkspaceReconciliationRecord {
  const record = listWorkspaceReconciliationRecords(input.tx, input.workspaceId).find(
    (candidate) => candidate.id === input.reconciliationRecordId
  );

  if (!record) {
    throw new StoreRecordNotFoundError(
      `Workspace reconciliation record not found: ${input.reconciliationRecordId}`
    );
  }
  if (record.stateAfter !== 'requires-human') {
    throw new OperationError(
      'workspace_recovery_decision_failed',
      `Workspace reconciliation record is already terminal: ${input.reconciliationRecordId}`,
      404
    );
  }

  if (record.id.startsWith('wrr_capture_') && input.decision !== 'abandon') {
    throw new OperationError(
      'workspace_recovery_decision_failed',
      'Unaccepted capture source supports only abandon with evidence retained.',
      409
    );
  }

  // #776: no terminal state or teardown is safe until real staging/isolation exists.
  if (input.decision === 'stage_verified' || input.decision === 'quarantine') {
    throw new OperationError(
      'workspace_recovery_decision_failed',
      'Workspace recovery staging and quarantine are unavailable. Use resume_collection with a matching durable output manifest, or abandon with evidence retained.',
      409
    );
  }

  const resumeCollection =
    input.decision === 'resume_collection'
      ? resolveResumeCollection({
          decidedAt: input.decidedAt,
          record,
          workerOutputManifests: input.workerOutputManifests ?? [],
        })
      : null;
  const updated = StoredWorkspaceReconciliationRecordV1Schema.parse({
    ...record,
    ...(resumeCollection ?? {}),
    stateBefore: 'requires-human',
    stateAfter: input.decision === 'resume_collection' ? 'recovered' : 'unrecoverable',
    requiredHumanDecision: null,
    retentionDecision: 'teardown-backend',
    finishedAt: input.decidedAt,
  });

  return persistWorkspaceReconciliationRecordV1(input.tx, updated);
}

/**
 * Resolves the durable portion of automatic recovery collection.
 *
 * @param input Resume collection candidates and target record.
 * @returns Reconciliation fields collected from durable workspace sync rows.
 */
function resolveResumeCollection(input: {
  /** Decision timestamp. */
  readonly decidedAt: string;
  /** Reconciliation record being resumed. */
  readonly record: WorkspaceReconciliationRecord;
  /** Durable worker output manifests currently available for the workspace. */
  readonly workerOutputManifests: readonly WorkerOutputManifest[];
}): Pick<
  WorkspaceReconciliationRecord,
  'backendReachability' | 'collectedOutputManifestIds' | 'evidenceBundleIds'
> {
  const affectedRecordIds = new Set(input.record.affectedRecordIds);
  const existingManifestIds = new Set(input.record.collectedOutputManifestIds);
  const matchingOutputManifestIds = input.workerOutputManifests
    .filter(
      (manifest) =>
        affectedRecordIds.has(manifest.materializationRecordId) ||
        existingManifestIds.has(manifest.id)
    )
    .map((manifest) => manifest.id);
  const collectedOutputManifestIds = uniqueStrings([
    ...input.record.collectedOutputManifestIds,
    ...matchingOutputManifestIds,
  ]);

  if (matchingOutputManifestIds.length === 0) {
    throw new OperationError(
      'workspace_recovery_decision_failed',
      `Workspace recovery collection has no durable output manifest: ${input.record.id}`,
      404
    );
  }

  return {
    backendReachability: {
      checkedAt: input.decidedAt,
      detail:
        'Recovered from durable worker output manifests; live backend reachability was not required.',
      status: 'unknown',
    },
    collectedOutputManifestIds,
    evidenceBundleIds: input.record.evidenceBundleIds,
  };
}

/**
 * Deduplicates strings while preserving first-seen order.
 *
 * @param values Candidate string values.
 * @returns Unique values in stable order.
 */
function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}
