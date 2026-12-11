import { verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { nanoHostSandboxId } from '../runtime/nanohost-effect-identity.js';
import {
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  releaseWorkerStorageAttachment,
  type WorkerStorageTarget,
} from '../runtime/worker-storage-binding-records.js';
import { commitInSingleFileTransaction } from './lifecycle-commit-p03.js';

/**
 * Atomically commits Sandbox Stopped (S12 or S13) + SandboxParticipant J2 (Closing -> Disposed)
 * + Volume settlement (V2 Ready, V3 Lost, or D13 writer_hold=1 on Attached) in ONE single-file
 * nanohost transaction, retaining the readable Stopped Sandbox row (r05, r06, A6, A8, A9, D13, D14).
 */
export function completeSandboxStopAtomicInTransaction(
  sqlite: Database.Database,
  input: {
    readonly sandboxBindingRef: string;
    readonly sandboxRuntimeId?: string;
    readonly originPhysicalEpoch?: string;
    readonly workspaceCleanupReadbackVerified: boolean;
    readonly proofKind: 'stopped_ack' | 'host_fence_or_watermark';
    readonly storageSettlement?: {
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly attachmentGeneration: number;
      readonly outcome: 'available' | 'lost' | 'inspect_unreadable';
      readonly initializedTargets?: readonly WorkerStorageTarget[];
      readonly createOriginPhysicalEpoch?: string;
    };
    readonly timestamp: string;
  }
): void {
  if (!input.workspaceCleanupReadbackVerified) {
    throw new Error('D14: Sandbox S12/S13 requires verified Workspace cleanup readback.');
  }
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, sandbox_binding_ref AS sandboxBindingRef,
                  origin_physical_epoch AS originPhysicalEpoch, lifecycle_state AS lifecycleState
           FROM sandbox_runtime_records
           WHERE (? IS NOT NULL AND sandbox_runtime_id = ?)
              OR (? IS NULL AND sandbox_binding_ref = ?)`
        )
        .get(
          input.sandboxRuntimeId ?? null,
          input.sandboxRuntimeId ?? null,
          input.sandboxRuntimeId ?? null,
          input.sandboxBindingRef
        ) as
        | {
            readonly sandboxRuntimeId: string;
            readonly sandboxBindingRef: string;
            readonly originPhysicalEpoch: string;
            readonly lifecycleState: string;
          }
        | undefined;
      if (!row || row.lifecycleState === 'stopped') {
        return { kind: 'idempotent', value: undefined };
      }
      if (input.originPhysicalEpoch && row.originPhysicalEpoch !== input.originPhysicalEpoch) {
        return { kind: 'idempotent', value: undefined };
      }
      const sandboxLocator = nanoHostSandboxId(row.sandboxRuntimeId);
      const closingMembers = db
        .prepare(
          `SELECT participant_id AS participantId
           FROM sandbox_participants
           WHERE sandbox_id = ? AND sandbox_incarnation = ? AND state = 'closing'`
        )
        .all(sandboxLocator, row.sandboxRuntimeId) as Array<{ readonly participantId: string }>;
      const fromLost = row.lifecycleState === 'lost' || row.lifecycleState === 'failed';
      return { kind: 'proceed', evidence: { row, sandboxLocator, closingMembers, fromLost } };
    },
    ({ row, sandboxLocator, closingMembers, fromLost }) => {
      const versionEvidence = {
        kind: 'generation' as const,
        expected: input.originPhysicalEpoch ?? row.originPhysicalEpoch,
        actual: row.originPhysicalEpoch,
      };
      if (fromLost) {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Sandbox',
          edgeId: 'S13',
          originalKey: row.sandboxRuntimeId,
          currentState: 'Lost',
          nextState: 'Stopped',
          versionEvidence,
          liveAuthority:
            input.proofKind === 'host_fence_or_watermark' || input.proofKind === 'stopped_ack',
        });
      } else {
        if (row.lifecycleState === 'allocating') {
          verifyLifecycleGate({
            ownerModule: 'Execution',
            object: 'Sandbox',
            edgeId: 'S2',
            originalKey: row.sandboxRuntimeId,
            currentState: 'Allocating',
            nextState: 'Stopping',
            versionEvidence,
            liveAuthority: true,
          });
        } else if (row.lifecycleState === 'open') {
          verifyLifecycleGate({
            ownerModule: 'Execution',
            object: 'Sandbox',
            edgeId: 'S6',
            originalKey: row.sandboxRuntimeId,
            currentState: 'Ready',
            nextState: 'Stopping',
            versionEvidence,
            liveAuthority: true,
          });
        }
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Sandbox',
          edgeId: 'S12',
          originalKey: row.sandboxRuntimeId,
          currentState: 'Stopping',
          nextState: 'Stopped',
          versionEvidence,
          liveAuthority: true,
        });
      }
      for (const member of closingMembers) {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'SandboxParticipant',
          edgeId: 'J2',
          originalKey: `${sandboxLocator}:${row.sandboxRuntimeId}:${member.participantId}`,
          currentState: 'Closing',
          nextState: 'Disposed',
          versionEvidence,
          liveAuthority: true,
        });
      }
    },
    (db, { row, sandboxLocator, closingMembers }) => {
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET lifecycle_state = 'stopped', health_state = 'unknown', drain_state = 'draining',
             cleanup_state = 'clean', whole_retirement_pinned = 0, updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = ?`
      ).run(input.timestamp, row.sandboxRuntimeId, row.lifecycleState);

      if (closingMembers.length > 0) {
        db.prepare(
          `UPDATE sandbox_participants
           SET state = 'disposed'
           WHERE sandbox_id = ? AND sandbox_incarnation = ? AND state = 'closing'`
        ).run(sandboxLocator, row.sandboxRuntimeId);
      }

      const storage = input.storageSettlement;
      if (storage) {
        if (storage.outcome === 'available') {
          releaseWorkerStorageAttachment(
            { sqlite: db },
            {
              storageRef: storage.storageRef,
              expectedRevision: storage.expectedRevision,
              attachmentGeneration: storage.attachmentGeneration,
              sandboxBindingRef: row.sandboxBindingRef,
              cleanupProved: true,
              now: input.timestamp,
              ...(storage.createOriginPhysicalEpoch
                ? { createOriginPhysicalEpoch: storage.createOriginPhysicalEpoch }
                : {}),
              ...(storage.initializedTargets
                ? { initializedTargets: storage.initializedTargets }
                : {}),
            }
          );
        } else if (storage.outcome === 'lost') {
          markWorkerStorageAttachmentUnknown(
            { sqlite: db },
            {
              storageRef: storage.storageRef,
              expectedRevision: storage.expectedRevision,
              attachmentGeneration: storage.attachmentGeneration,
              sandboxBindingRef: row.sandboxBindingRef,
              clearOccupant: true,
              now: input.timestamp,
            }
          );
        } else {
          // D13 writer hold: keep Volume Attached at original generation with writer_hold = 1
          // until a later storage.inspect decides V2 or V3 without repeating S12/S13 (A9).
          const binding = getWorkerStorageBinding(
            { sqlite: db },
            { storageRef: storage.storageRef }
          );
          if (
            binding &&
            binding.state === 'attached' &&
            binding.revision === storage.expectedRevision &&
            binding.attachmentGeneration === storage.attachmentGeneration &&
            binding.currentSandboxBindingRef === row.sandboxBindingRef
          ) {
            verifyObjectFactGate({
              ownerModule: 'Execution',
              object: 'Volume',
              originalKey: binding.storageRef,
              versionEvidence: {
                kind: 'revision',
                expected: storage.expectedRevision,
                actual: binding.revision,
              },
              liveAuthority: true,
            });
            db.prepare(
              `UPDATE worker_storage_bindings
               SET revision = revision + 1, writer_hold = 1, updated_at = ?
               WHERE storage_ref = ? AND revision = ? AND attachment_generation = ?
                 AND state = 'attached'`
            ).run(
              input.timestamp,
              binding.storageRef,
              binding.revision,
              binding.attachmentGeneration
            );
          }
        }
      }
    }
  );
}
