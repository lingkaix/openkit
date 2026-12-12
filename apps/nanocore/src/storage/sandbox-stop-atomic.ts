import { verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { nanoHostSandboxId } from '../runtime/nanohost-effect-identity.js';
import {
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  releaseWorkerStorageAttachment,
  type WorkerStorageTarget,
} from '../runtime/worker-storage-binding-records.js';
import {
  commitInSingleFileTransaction,
  readDurableOriginalCommitByKey,
} from './lifecycle-commit-p03.js';
import { closeSandboxParticipantInTransaction } from './sandbox-participant-native.js';

const DEFAULT_STOP_DEADLINE_MS = 60_000;

function addIsoOffset(timestamp: string, offsetMs: number): string {
  const parsed = Date.parse(timestamp);
  const base = Number.isFinite(parsed) ? parsed : Date.now();
  return new Date(base + offsetMs).toISOString();
}

/**
 * Transitions Sandbox -> Stopping via S2 (Allocating), S6 (Ready), or S7 (InUse) and
 * atomically transitions every Claimed SandboxParticipant -> Closing (J1) while setting
 * whole_retirement_pinned = 1 (r04, r05, r10).
 */
export function beginSandboxStopInTransaction(
  sqlite: Database.Database,
  input: {
    readonly sandboxRuntimeId?: string;
    readonly sandboxBindingRef?: string;
    readonly stopRequestId: string;
    readonly stopDeadlineAt?: string;
    readonly timestamp: string;
  }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, origin_physical_epoch AS originPhysicalEpoch,
                  lifecycle_state AS lifecycleState
           FROM sandbox_runtime_records
           WHERE (? IS NOT NULL AND sandbox_runtime_id = ?)
              OR (? IS NULL AND sandbox_binding_ref = ?)`
        )
        .get(
          input.sandboxRuntimeId ?? null,
          input.sandboxRuntimeId ?? null,
          input.sandboxRuntimeId ?? null,
          input.sandboxBindingRef ?? null
        ) as
        | {
            readonly sandboxRuntimeId: string;
            readonly originPhysicalEpoch: string;
            readonly lifecycleState: string;
          }
        | undefined;
      if (
        !row ||
        row.lifecycleState === 'closing' ||
        row.lifecycleState === 'lost' ||
        row.lifecycleState === 'stopped' ||
        row.lifecycleState === 'cleaned'
      ) {
        return { kind: 'idempotent', value: undefined };
      }
      const sandboxLocator = nanoHostSandboxId(row.sandboxRuntimeId);
      const claimedMembers = db
        .prepare(
          `SELECT participant_id AS participantId
           FROM sandbox_participants
           WHERE sandbox_id = ? AND sandbox_incarnation = ? AND state = 'claimed'`
        )
        .all(sandboxLocator, row.sandboxRuntimeId) as Array<{ readonly participantId: string }>;
      const hasOpenHarnesses = db
        .prepare(
          `SELECT 1 FROM harness_instance_records
           WHERE sandbox_runtime_id = ? AND open_session_count > 0 LIMIT 1`
        )
        .get(row.sandboxRuntimeId);
      const edge: { readonly edgeId: 'S2' | 'S6' | 'S7'; readonly fromState: string } =
        row.lifecycleState === 'allocating'
          ? { edgeId: 'S2', fromState: 'Allocating' }
          : claimedMembers.length > 0 || hasOpenHarnesses
            ? { edgeId: 'S7', fromState: 'InUse' }
            : { edgeId: 'S6', fromState: 'Ready' };
      return { kind: 'proceed', evidence: { row, sandboxLocator, claimedMembers, edge } };
    },
    ({ row, sandboxLocator, claimedMembers, edge }) => {
      const versionEvidence = {
        kind: 'generation' as const,
        expected: row.originPhysicalEpoch,
        actual: row.originPhysicalEpoch,
      };
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'Sandbox',
        edgeId: edge.edgeId,
        originalKey: row.sandboxRuntimeId,
        currentState: edge.fromState,
        nextState: 'Stopping',
        versionEvidence,
        liveAuthority: true,
      });
      for (const member of claimedMembers) {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'SandboxParticipant',
          edgeId: 'J1',
          originalKey: `${sandboxLocator}:${row.sandboxRuntimeId}:${member.participantId}`,
          currentState: 'Claimed',
          nextState: 'Closing',
          versionEvidence,
          liveAuthority: true,
        });
      }
    },
    (db, { row, claimedMembers }) => {
      const stopDeadlineAt =
        input.stopDeadlineAt ?? addIsoOffset(input.timestamp, DEFAULT_STOP_DEADLINE_MS);
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET lifecycle_state = 'closing', drain_state = 'draining',
             stop_request_id = COALESCE(stop_request_id, ?),
             stop_deadline_at = COALESCE(stop_deadline_at, ?),
             first_send_state = COALESCE(first_send_state, 'unsent'),
             whole_retirement_pinned = 1, updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = ?`
      ).run(
        input.stopRequestId,
        stopDeadlineAt,
        input.timestamp,
        row.sandboxRuntimeId,
        row.lifecycleState
      );
      for (const member of claimedMembers) {
        closeSandboxParticipantInTransaction(db, {
          sandboxRuntimeId: row.sandboxRuntimeId,
          participantId: member.participantId,
          phase: 'begin',
          timestamp: input.timestamp,
        });
      }
    },
    ({ row, edge }) => ({
      originalKey: `stop-begin:${row.sandboxRuntimeId}:${input.stopRequestId}`,
      ownerModule: 'Execution' as const,
      objectName: 'Sandbox',
      edgeId: edge.edgeId,
      requestId: input.stopRequestId,
      committedState: 'Stopping',
      intent: {
        sandboxRuntimeId: row.sandboxRuntimeId,
        stopRequestId: input.stopRequestId,
      },
      committedAt: input.timestamp,
    })
  );
}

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
    readonly stopRequestId?: string;
    readonly receiptDigest?: string;
    /** Caller already holds a Host delete receipt for this incarnation. Missing or mismatched proof is incomplete. */
    readonly heldIncarnationId?: string;
    /** Only the existing retirement owner may supply its verified Workspace Stop journal. */
    readonly workspaceStopJournalVerified?: boolean;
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
  if ((input.stopRequestId === undefined) !== (input.receiptDigest === undefined)) {
    throw new Error('Stop completion requires both the original request and receipt digest.');
  }
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, sandbox_binding_ref AS sandboxBindingRef,
                  origin_physical_epoch AS originPhysicalEpoch, lifecycle_state AS lifecycleState,
                  stop_request_id AS stopRequestId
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
            readonly stopRequestId: string | null;
          }
        | undefined;
      const held = input.heldIncarnationId !== undefined;
      if (
        !row ||
        (input.originPhysicalEpoch && row.originPhysicalEpoch !== input.originPhysicalEpoch) ||
        (held && row.sandboxRuntimeId !== input.heldIncarnationId)
      ) {
        if (held) throw new Error('Sandbox release evidence is incomplete.');
        return { kind: 'idempotent', value: undefined };
      }
      const physicalStopRecorded = /^[0-9a-f]{64}$/.test(row.stopRequestId ?? '');
      if (physicalStopRecorded && input.proofKind === 'stopped_ack' && !input.stopRequestId) {
        throw new Error('StoppedAck must name the retained physical Stop.');
      }
      // A local fence/pin never carried the physical Stop. A real request cannot be replaced.
      const workspaceProvedOriginal =
        input.workspaceStopJournalVerified === true && !physicalStopRecorded;
      const admittedByRuntimeId = held && input.sandboxRuntimeId === row.sandboxRuntimeId;
      if (
        input.stopRequestId !== undefined &&
        ((!workspaceProvedOriginal && input.stopRequestId !== row.stopRequestId) ||
          (!admittedByRuntimeId && input.sandboxBindingRef !== row.sandboxBindingRef))
      ) {
        throw new Error('Stop completion conflicts with the original Stop.');
      }
      const originalKey = `stop-complete:${input.stopRequestId ?? row.sandboxRuntimeId}`;
      if (row.lifecycleState === 'stopped') {
        if (
          input.receiptDigest &&
          readDurableOriginalCommitByKey(db, originalKey)?.receiptDigest !== input.receiptDigest
        ) {
          throw new Error('Stop completion conflicts with the retained Host receipt.');
        }
        return { kind: 'idempotent', value: undefined };
      }
      const sandboxLocator = nanoHostSandboxId(row.sandboxRuntimeId);
      const closingMembers = db
        .prepare(
          `SELECT participant_id AS participantId, state
           FROM sandbox_participants
           WHERE sandbox_id = ? AND sandbox_incarnation = ? AND state IN ('claimed', 'closing')`
        )
        .all(sandboxLocator, row.sandboxRuntimeId) as Array<{
        readonly participantId: string;
        readonly state: 'claimed' | 'closing';
      }>;
      const fromLost = row.lifecycleState === 'lost' || row.lifecycleState === 'failed';
      return {
        kind: 'proceed',
        evidence: { row, sandboxLocator, closingMembers, fromLost, originalKey },
      };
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
        if (member.state === 'claimed') {
          verifyLifecycleGate({
            ownerModule: 'Execution',
            object: 'SandboxParticipant',
            edgeId: 'J1',
            originalKey: `${sandboxLocator}:${row.sandboxRuntimeId}:${member.participantId}`,
            currentState: 'Claimed',
            nextState: 'Closing',
            versionEvidence,
            liveAuthority: true,
          });
        }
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
    (db, { row, closingMembers, originalKey }) => {
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET lifecycle_state = 'stopped', health_state = 'unknown', drain_state = 'draining',
             cleanup_state = 'clean', whole_retirement_pinned = 0,
             stop_request_id = COALESCE(?, stop_request_id), updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = ?`
      ).run(input.stopRequestId ?? null, input.timestamp, row.sandboxRuntimeId, row.lifecycleState);

      // A covered whole Stop ends every continuity binding in this exact incarnation.
      drizzle(db).run(sql`DELETE FROM agent_session_runtime_bindings
        WHERE harness_instance_id IN (SELECT harness_instance_id FROM harness_instance_records
          WHERE sandbox_runtime_id = ${row.sandboxRuntimeId})`);
      drizzle(db).run(sql`UPDATE harness_instance_records SET open_session_count = 0,
        active_turn_count = 0, updated_at = ${input.timestamp}
        WHERE sandbox_runtime_id = ${row.sandboxRuntimeId}`);

      for (const member of closingMembers) {
        if (member.state === 'claimed') {
          closeSandboxParticipantInTransaction(db, {
            sandboxRuntimeId: row.sandboxRuntimeId,
            participantId: member.participantId,
            phase: 'begin',
            timestamp: input.timestamp,
          });
        }
        closeSandboxParticipantInTransaction(db, {
          sandboxRuntimeId: row.sandboxRuntimeId,
          participantId: member.participantId,
          phase: 'dispose',
          wholeStopOriginalKey: originalKey,
          timestamp: input.timestamp,
        });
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
    },
    ({ row, fromLost, originalKey }) => ({
      originalKey,
      ...(input.stopRequestId ? { requestId: input.stopRequestId } : {}),
      ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
      ownerModule: 'Execution' as const,
      objectName: 'Sandbox',
      edgeId: fromLost ? 'S13' : 'S12',
      committedState: 'Stopped',
      intent: {
        sandboxRuntimeId: row.sandboxRuntimeId,
        sandboxBindingRef: row.sandboxBindingRef,
        originPhysicalEpoch: row.originPhysicalEpoch,
        proofKind: input.proofKind,
      },
      committedAt: input.timestamp,
    })
  );
}
