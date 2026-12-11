import type { OriginalKeyReadback } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  getWorkerStorageBinding,
  type WorkerStorageBinding,
} from '../runtime/worker-storage-binding-records.js';

export interface OriginalAllocationReadbackKey {
  readonly storageRef: string;
  readonly createRequestId: string;
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly expectedGeneration?: number;
}

interface SandboxAllocationReadRow {
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly lifecycleState: string;
  readonly healthState: string;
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
              health_state AS healthState,
              create_request_id AS createRequestId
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
  return row?.lifecycleState === 'open' && row.healthState === 'ready';
}

/**
 * Reads back a coupled Volume(V1) + Sandbox(Allocating) commit by its original Create key.
 * Used for both idempotent retry inside the deciding transaction and original-key readback
 * after an unknown P03 Worker post (A3).
 */
export function readCommittedAllocationByCreateKey(
  sqlite: Database.Database,
  key: OriginalAllocationReadbackKey
): OriginalKeyReadback<WorkerStorageBinding> {
  const sandboxRow = selectSandboxRow(sqlite, {
    createRequestId: key.createRequestId,
    sandboxRuntimeId: key.sandboxRuntimeId,
  });
  const binding = getWorkerStorageBinding({ sqlite }, { storageRef: key.storageRef });

  const sandboxMatches =
    sandboxRow !== undefined &&
    sandboxRow.sandboxRuntimeId === key.sandboxRuntimeId &&
    sandboxRow.sandboxBindingRef === key.sandboxBindingRef &&
    sandboxRow.createRequestId === key.createRequestId;
  const bindingMatches =
    binding !== null &&
    binding.state === 'attached' &&
    binding.currentSandboxBindingRef === key.sandboxBindingRef &&
    (key.expectedGeneration === undefined ||
      binding.attachmentGeneration === key.expectedGeneration);

  if (sandboxMatches && bindingMatches) {
    return { kind: 'committed', value: binding };
  }
  if (!sandboxRow && (!binding || binding.currentSandboxBindingRef !== key.sandboxBindingRef)) {
    return { kind: 'verified_absent' };
  }
  return { kind: 'unknown', holdExit: 'allocation_original_key_ambiguous' };
}
