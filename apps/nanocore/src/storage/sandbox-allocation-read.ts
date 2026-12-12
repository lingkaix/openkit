import type { OriginalKeyReadback } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  getWorkerStorageBinding,
  type WorkerStorageBinding,
} from '../runtime/worker-storage-binding-records.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';

export interface OriginalAllocationReadbackKey {
  readonly storageRef?: string | undefined;
  readonly runtimeTargetId?: string | undefined;
  readonly originPhysicalEpoch?: string | undefined;
  readonly createRequestId: string;
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly expectedGeneration?: number | undefined;
}

interface SandboxAllocationReadRow {
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly lifecycleState: string;
  readonly healthState: string;
  readonly membershipRevision: number;
  readonly idleExpiresAt: string | null;
  readonly createRequestId: string | null;
}

function selectSandboxRow(
  sqlite: Database.Database,
  filter: {
    readonly sandboxBindingRef?: string;
    readonly createRequestId?: string;
    readonly sandboxRuntimeId?: string;
  }
): SandboxAllocationReadRow | undefined {
  return sqlite
    .prepare(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId,
              sandbox_binding_ref AS sandboxBindingRef,
              runtime_target_id AS runtimeTargetId,
              origin_physical_epoch AS originPhysicalEpoch,
              lifecycle_state AS lifecycleState,
              health_state AS healthState, membership_revision AS membershipRevision,
              idle_expires_at AS idleExpiresAt, create_request_id AS createRequestId
       FROM sandbox_runtime_records
       WHERE (? IS NOT NULL AND sandbox_binding_ref = ?)
          OR (? IS NOT NULL AND create_request_id = ?)
          OR (? IS NOT NULL AND sandbox_runtime_id = ?)`
    )
    .get(
      filter.sandboxBindingRef ?? null,
      filter.sandboxBindingRef ?? null,
      filter.createRequestId ?? null,
      filter.createRequestId ?? null,
      filter.sandboxRuntimeId ?? null,
      filter.sandboxRuntimeId ?? null
    ) as SandboxAllocationReadRow | undefined;
}

/** Returns whether the Sandbox bound to sandboxBindingRef has settled to Ready (S1). */
export function isSandboxReadyByBinding(
  sqlite: Database.Database,
  sandboxBindingRef: string
): boolean {
  const row = selectSandboxRow(sqlite, { sandboxBindingRef });
  // S1 publishes the initial idle deadline atomically. S4 clears it on the first JOIN.
  return (
    row?.lifecycleState === 'open' &&
    row.healthState === 'ready' &&
    (row.membershipRevision > 0 ||
      (row.idleExpiresAt !== null && Number.isFinite(Date.parse(row.idleExpiresAt))))
  );
}

/**
 * Reads back a coupled Volume(V1) + Sandbox(Allocating) commit directly from its durable
 * original commit record (lifecycle_original_commits) by original Create key (A3, S-1).
 * Never infers commit solely from current Sandbox/Volume rows.
 */
export function readCommittedAllocationByCreateKey(
  sqlite: Database.Database,
  key: OriginalAllocationReadbackKey
): OriginalKeyReadback<WorkerStorageBinding> {
  const original = readDurableOriginalCommitByKey(sqlite, `create:${key.createRequestId}`);
  if (original) {
    try {
      const intent = JSON.parse(original.intentJson) as {
        readonly sandboxRuntimeId?: string;
        readonly sandboxBindingRef?: string;
        readonly createRequestId?: string;
        readonly storageRef?: string;
        readonly attachmentGeneration?: number;
        readonly runtimeTargetId?: string;
        readonly originPhysicalEpoch?: string;
        readonly binding?: WorkerStorageBinding;
      };
      const intentMatches =
        intent.sandboxRuntimeId === key.sandboxRuntimeId &&
        intent.sandboxBindingRef === key.sandboxBindingRef &&
        intent.createRequestId === key.createRequestId &&
        (key.storageRef === undefined || intent.storageRef === key.storageRef) &&
        (key.runtimeTargetId === undefined || intent.runtimeTargetId === key.runtimeTargetId) &&
        (key.originPhysicalEpoch === undefined ||
          intent.originPhysicalEpoch === key.originPhysicalEpoch) &&
        (intent.attachmentGeneration === undefined ||
          key.expectedGeneration === undefined ||
          intent.attachmentGeneration === key.expectedGeneration);
      if (!intentMatches) {
        return { kind: 'unknown', holdExit: 'allocation_original_key_conflict' };
      }
      // A later revision of this Volume can share the same attachment generation.
      const binding = intent.binding;
      if (
        original.committedState === 'Allocating' &&
        original.requestId === key.createRequestId &&
        binding?.state === 'attached' &&
        binding.storageRef === intent.storageRef &&
        binding.runtimeTargetId === intent.runtimeTargetId &&
        binding.currentSandboxBindingRef === key.sandboxBindingRef &&
        binding.attachmentGeneration === intent.attachmentGeneration
      ) {
        return { kind: 'committed', value: binding };
      }
      return { kind: 'unknown', holdExit: 'allocation_original_binding_missing' };
    } catch {
      return { kind: 'unknown', holdExit: 'allocation_original_record_unreadable' };
    }
  }

  const sandboxRow = selectSandboxRow(sqlite, {
    createRequestId: key.createRequestId,
    sandboxRuntimeId: key.sandboxRuntimeId,
  });
  const binding =
    key.storageRef && getWorkerStorageBinding({ sqlite }, { storageRef: key.storageRef });
  if (!sandboxRow && (!binding || binding.currentSandboxBindingRef !== key.sandboxBindingRef)) {
    return { kind: 'verified_absent' };
  }
  return { kind: 'unknown', holdExit: 'allocation_original_key_ambiguous' };
}
