import { verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { nanoHostSandboxId } from '../runtime/nanohost-effect-identity.js';
import {
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  releaseWorkerStorageAttachment,
  WorkerStorageBindingError,
  type WorkerStorageTarget,
} from '../runtime/worker-storage-binding-records.js';
import {
  commitInSingleFileTransaction,
  registerHostLossCommitHook,
} from './lifecycle-commit-p03.js';

export {
  isSandboxReadyByBinding,
  type OriginalAllocationReadbackKey,
  readCommittedAllocationByCreateKey,
} from './sandbox-allocation-read.js';
export { completeSandboxStopAtomicInTransaction } from './sandbox-stop-atomic.js';

const DEFAULT_IDLE_TTL_MS = 300_000;
const DEFAULT_STOP_DEADLINE_MS = 60_000;

function addIsoOffset(timestamp: string, offsetMs: number): string {
  const parsed = Date.parse(timestamp);
  const base = Number.isFinite(parsed) ? parsed : Date.now();
  return new Date(base + offsetMs).toISOString();
}

export interface SandboxAllocationInput {
  readonly sandboxRuntimeId: string;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly imageDigest: string;
  readonly createRequestId: string;
  readonly storageRef?: string;
  readonly allocDeadlineAt: string;
  readonly maxActiveTurns: number;
  readonly timestamp: string;
}

/**
 * Commits Sandbox(Allocating) and its original Create intent in the same Deployment transaction
 * as Volume V1 (Ready -> Attached), enforcing Host slot_count capacity (A1, A2). Owned by Execution (P08).
 */
export function allocateSandboxInTransaction(
  sqlite: Database.Database,
  input: SandboxAllocationInput
): void {
  if (!sqlite.inTransaction) {
    throw new Error('Sandbox(Allocating) requires an active Deployment transaction.');
  }
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const target = db
        .prepare(
          `SELECT physical_epoch AS physicalEpoch, predecessor_fenced AS predecessorFenced,
                  ready, fresh_empty AS freshEmpty, slot_count AS slotCount
           FROM nanohost_runtime_targets WHERE target_id = ?`
        )
        .get(input.runtimeTargetId) as
        | {
            readonly freshEmpty: 0 | 1;
            readonly physicalEpoch: string | null;
            readonly predecessorFenced: 0 | 1;
            readonly ready: 0 | 1;
            readonly slotCount: number;
          }
        | undefined;
      if (
        !target ||
        target.ready !== 1 ||
        target.predecessorFenced !== 1 ||
        target.physicalEpoch !== input.originPhysicalEpoch
      ) {
        throw new Error('Sandbox(Allocating) requires an Online Host on the matching Epoch.');
      }

      const existing = db
        .prepare(
          `SELECT lifecycle_state AS lifecycleState, sandbox_binding_ref AS sandboxBindingRef,
                  create_request_id AS createRequestId
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly lifecycleState: string;
            readonly sandboxBindingRef: string;
            readonly createRequestId: string | null;
          }
        | undefined;
      if (existing) {
        if (
          existing.lifecycleState === 'allocating' &&
          existing.sandboxBindingRef === input.sandboxBindingRef &&
          existing.createRequestId === input.createRequestId
        ) {
          return { kind: 'idempotent', value: undefined };
        }
        throw new Error('Sandbox(Allocating) incarnation conflicts with an existing Sandbox row.');
      }

      const slotUsage = db
        .prepare(
          `SELECT COUNT(*) AS occupied
           FROM sandbox_runtime_records
           WHERE runtime_target_id = ?
             AND lifecycle_state NOT IN ('cleaned', 'stopped')`
        )
        .get(input.runtimeTargetId) as { readonly occupied: number };
      if (slotUsage.occupied >= target.slotCount) {
        throw new WorkerStorageBindingError(
          'occupied',
          'NanoHost has no free physical Sandbox slot.'
        );
      }

      return { kind: 'proceed', evidence: { existingRowPresent: false } };
    },
    ({ existingRowPresent }) => {
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'Sandbox',
        originalKey: input.sandboxRuntimeId,
        versionEvidence: { kind: 'initial', existingRowPresent },
        liveAuthority: true,
      });
    },
    (db) => {
      const capacity = Math.max(1, input.maxActiveTurns);
      db.prepare(
        `INSERT INTO sandbox_runtime_records (
           sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
           sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
           environment_class, max_open_sessions, max_harnesses, max_active_turns,
           lifecycle_state, health_state, drain_state, cleanup_state,
           created_at, updated_at, create_request_id, alloc_deadline_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'shared-worker', ?, 8, ?,
           'allocating', 'allocating', 'accepting', 'clean', ?, ?, ?, ?)`
      ).run(
        input.sandboxRuntimeId,
        input.runtimeTargetId,
        input.originPhysicalEpoch,
        input.sandboxBindingRef,
        input.sandboxIntegrationBindingRef,
        input.sandboxCompatibilityKey,
        input.imageDigest,
        Math.max(64, capacity),
        capacity,
        input.timestamp,
        input.timestamp,
        input.createRequestId,
        input.allocDeadlineAt
      );
    },
    () => ({
      originalKey: `create:${input.createRequestId}`,
      ownerModule: 'Execution' as const,
      objectName: 'Sandbox',
      requestId: input.createRequestId,
      committedState: 'Allocating',
      intent: {
        sandboxRuntimeId: input.sandboxRuntimeId,
        sandboxBindingRef: input.sandboxBindingRef,
        runtimeTargetId: input.runtimeTargetId,
        originPhysicalEpoch: input.originPhysicalEpoch,
        createRequestId: input.createRequestId,
        ...(input.storageRef ? { storageRef: input.storageRef } : {}),
      },
      committedAt: input.timestamp,
    })
  );
}

/**
 * Transitions Sandbox(Allocating) on Create settlement inside the Deployment transaction:
 * - S1 (Allocating -> Ready) when authenticated ReadyAck arrives with live authority (persists idle_expires_at)
 * - S2 (Allocating -> Stopping) when live authority is gone at ReadyAck (A5) or same-Epoch failure needs Stop (A7)
 * - S2 -> S12 (Allocating -> Stopping -> Stopped) when pre-Ready cleanup is proved
 * - S3 (Allocating -> Lost) ONLY on Host/Epoch loss
 */
export function settleAllocatedSandboxInTransaction(
  sqlite: Database.Database,
  input: {
    readonly sandboxBindingRef: string;
    readonly originPhysicalEpoch?: string;
    readonly outcome: 'ready' | 'stopping' | 'stopped' | 'lost';
    readonly liveAuthority?: boolean;
    readonly receiptDigest?: string;
    readonly idleExpiresAt?: string;
    readonly stopDeadlineAt?: string;
    readonly timestamp: string;
  }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, lifecycle_state AS lifecycleState,
                  origin_physical_epoch AS originPhysicalEpoch,
                  create_request_id AS createRequestId
           FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?`
        )
        .get(input.sandboxBindingRef) as
        | {
            readonly sandboxRuntimeId: string;
            readonly lifecycleState: string;
            readonly originPhysicalEpoch: string;
            readonly createRequestId: string | null;
          }
        | undefined;
      if (!row || row.lifecycleState !== 'allocating') {
        return { kind: 'idempotent', value: undefined };
      }
      if (input.originPhysicalEpoch && row.originPhysicalEpoch !== input.originPhysicalEpoch) {
        return { kind: 'idempotent', value: undefined };
      }
      const effectiveOutcome =
        input.outcome === 'ready' && input.liveAuthority === false ? 'stopping' : input.outcome;
      return { kind: 'proceed', evidence: { row, effectiveOutcome } };
    },
    ({ row, effectiveOutcome }) => {
      const versionEvidence = {
        kind: 'generation' as const,
        expected: input.originPhysicalEpoch ?? row.originPhysicalEpoch,
        actual: row.originPhysicalEpoch,
      };
      if (effectiveOutcome === 'ready') {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Sandbox',
          edgeId: 'S1',
          originalKey: row.sandboxRuntimeId,
          currentState: 'Allocating',
          nextState: 'Ready',
          versionEvidence,
          liveAuthority: input.liveAuthority !== false,
        });
        return;
      }
      if (effectiveOutcome === 'stopping') {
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
        return;
      }
      if (effectiveOutcome === 'stopped') {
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
        return;
      }
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'Sandbox',
        edgeId: 'S3',
        originalKey: row.sandboxRuntimeId,
        currentState: 'Allocating',
        nextState: 'Lost',
        versionEvidence,
        liveAuthority: true,
      });
    },
    (db, { row, effectiveOutcome }) => {
      const nextLifecycle =
        effectiveOutcome === 'ready'
          ? 'open'
          : effectiveOutcome === 'stopping'
            ? 'closing'
            : effectiveOutcome === 'stopped'
              ? 'stopped'
              : 'lost';
      const nextHealth = effectiveOutcome === 'ready' ? 'ready' : 'unknown';
      const nextDrain = effectiveOutcome === 'ready' ? null : 'draining';
      const nextCleanup =
        effectiveOutcome === 'ready' ? null : effectiveOutcome === 'lost' ? 'unknown' : 'clean';
      const nextIdleExpiresAt =
        effectiveOutcome === 'ready'
          ? (input.idleExpiresAt ?? addIsoOffset(input.timestamp, DEFAULT_IDLE_TTL_MS))
          : null;
      const nextStopDeadlineAt =
        effectiveOutcome === 'stopping'
          ? (input.stopDeadlineAt ?? addIsoOffset(input.timestamp, DEFAULT_STOP_DEADLINE_MS))
          : null;
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET lifecycle_state = ?, health_state = ?,
             drain_state = COALESCE(?, drain_state),
             cleanup_state = COALESCE(?, cleanup_state),
             idle_expires_at = COALESCE(?, idle_expires_at),
             stop_deadline_at = COALESCE(?, stop_deadline_at),
             updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = 'allocating'`
      ).run(
        nextLifecycle,
        nextHealth,
        nextDrain,
        nextCleanup,
        nextIdleExpiresAt,
        nextStopDeadlineAt,
        input.timestamp,
        row.sandboxRuntimeId
      );
    },
    ({ row, effectiveOutcome }) => ({
      originalKey: `create-settle:${row.sandboxRuntimeId}`,
      ownerModule: 'Execution' as const,
      objectName: 'Sandbox',
      edgeId:
        effectiveOutcome === 'ready'
          ? 'S1'
          : effectiveOutcome === 'stopping'
            ? 'S2'
            : effectiveOutcome === 'stopped'
              ? 'S12'
              : 'S3',
      requestId: row.createRequestId,
      committedState:
        effectiveOutcome === 'ready'
          ? 'Ready'
          : effectiveOutcome === 'stopping'
            ? 'Stopping'
            : effectiveOutcome === 'stopped'
              ? 'Stopped'
              : 'Lost',
      intent: {
        sandboxRuntimeId: row.sandboxRuntimeId,
        sandboxBindingRef: input.sandboxBindingRef,
        originPhysicalEpoch: row.originPhysicalEpoch,
        outcome: effectiveOutcome,
      },
      ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
      committedAt: input.timestamp,
    })
  );
}

/**
 * Atomically marks affected non-Stopped Sandboxes on a lost or fenced Host as Lost via
 * S3 (Allocating -> Lost), S8 (Ready -> Lost), S9 (InUse -> Lost + J1 on Claimed members),
 * or S10 (Stopping -> Lost) inside the same single-file Deployment transaction as H1/H3/H4.
 */
export function quarantineHostSandboxesOnLoss(
  sqlite: Database.Database,
  loss: {
    readonly targetId: string;
    readonly lostPhysicalEpoch: string | null;
    readonly observedAt: string;
    readonly survivingSandboxLocators?: readonly string[] | undefined;
  }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const rows = db
        .prepare(
          `SELECT s.sandbox_runtime_id AS sandboxRuntimeId,
                  s.sandbox_binding_ref AS sandboxBindingRef,
                  s.origin_physical_epoch AS originPhysicalEpoch,
                  s.lifecycle_state AS lifecycleState,
                  s.drain_state AS drainState,
                  s.cleanup_state AS cleanupState,
                  EXISTS (
                    SELECT 1 FROM sandbox_participants p
                    WHERE p.sandbox_incarnation = s.sandbox_runtime_id AND p.state <> 'disposed'
                  ) AS hasLiveParticipants,
                  EXISTS (
                    SELECT 1 FROM harness_instance_records h
                    WHERE h.sandbox_runtime_id = s.sandbox_runtime_id AND h.open_session_count > 0
                  ) AS hasOpenHarnesses
           FROM sandbox_runtime_records s
           WHERE s.runtime_target_id = ?
             AND (? IS NULL OR s.origin_physical_epoch = ?)
             AND s.lifecycle_state NOT IN ('lost', 'cleaned', 'stopped')`
        )
        .all(loss.targetId, loss.lostPhysicalEpoch, loss.lostPhysicalEpoch) as Array<{
        readonly sandboxRuntimeId: string;
        readonly sandboxBindingRef: string;
        readonly originPhysicalEpoch: string;
        readonly lifecycleState: string;
        readonly drainState: string;
        readonly cleanupState: string;
        readonly hasLiveParticipants: 0 | 1;
        readonly hasOpenHarnesses: 0 | 1;
      }>;
      const surviving = loss.survivingSandboxLocators
        ? new Set(loss.survivingSandboxLocators)
        : null;
      const affected = surviving
        ? rows.filter((row) => !surviving.has(nanoHostSandboxId(row.sandboxRuntimeId)))
        : rows;
      if (affected.length === 0) {
        return { kind: 'idempotent', value: undefined };
      }
      const plan = affected.map((row) => {
        const sandboxLocator = nanoHostSandboxId(row.sandboxRuntimeId);
        const claimedMembers = db
          .prepare(
            `SELECT participant_id AS participantId
             FROM sandbox_participants
             WHERE sandbox_id = ? AND sandbox_incarnation = ? AND state = 'claimed'`
          )
          .all(sandboxLocator, row.sandboxRuntimeId) as Array<{
          readonly participantId: string;
        }>;
        const mapped: { readonly edgeId: 'S3' | 'S8' | 'S9' | 'S10'; readonly fromState: string } =
          row.lifecycleState === 'allocating'
            ? { edgeId: 'S3', fromState: 'Allocating' }
            : row.lifecycleState === 'closing' || row.drainState === 'draining'
              ? { edgeId: 'S10', fromState: 'Stopping' }
              : row.hasLiveParticipants === 1 ||
                  claimedMembers.length > 0 ||
                  row.hasOpenHarnesses === 1
                ? { edgeId: 'S9', fromState: 'InUse' }
                : { edgeId: 'S8', fromState: 'Ready' };
        return { row, sandboxLocator, mapped, claimedMembers };
      });
      return { kind: 'proceed', evidence: plan };
    },
    (plan) => {
      for (const { row, sandboxLocator, mapped, claimedMembers } of plan) {
        const versionEvidence = {
          kind: 'generation' as const,
          expected: loss.lostPhysicalEpoch ?? row.originPhysicalEpoch,
          actual: row.originPhysicalEpoch,
        };
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Sandbox',
          edgeId: mapped.edgeId,
          originalKey: row.sandboxRuntimeId,
          currentState: mapped.fromState,
          nextState: 'Lost',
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
      }
    },
    (db, plan) => {
      for (const { row, sandboxLocator, claimedMembers } of plan) {
        db.prepare(
          `UPDATE sandbox_runtime_records
           SET lifecycle_state = 'lost', health_state = 'unknown', drain_state = 'draining',
               cleanup_state = 'unknown', updated_at = ?
           WHERE sandbox_runtime_id = ? AND lifecycle_state = ?`
        ).run(loss.observedAt, row.sandboxRuntimeId, row.lifecycleState);

        if (claimedMembers.length > 0) {
          db.prepare(
            `UPDATE sandbox_participants
             SET state = 'closing'
             WHERE sandbox_id = ? AND sandbox_incarnation = ? AND state = 'claimed'`
          ).run(sandboxLocator, row.sandboxRuntimeId);
        }
      }
    }
  );
}

registerHostLossCommitHook(
  'Execution',
  ({ db, targetId, lostPhysicalEpoch, observedAt, survivingSandboxLocators }) => {
    quarantineHostSandboxesOnLoss(db, {
      targetId,
      lostPhysicalEpoch,
      observedAt,
      survivingSandboxLocators,
    });
  }
);

/**
 * Transitions Sandbox into Stopping via S2 (Allocating -> Stopping), S6 (Ready -> Stopping),
 * or S7 (InUse -> Stopping + whole-set J1 on Claimed members) with durable stop intent,
 * absolute stop_deadline_at, first_send_state = 'unsent', and whole_retirement_pinned = 1 (r04).
 */
export function beginSandboxStopInTransaction(
  sqlite: Database.Database,
  input: {
    readonly sandboxRuntimeId: string;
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
                  lifecycle_state AS lifecycleState, stop_request_id AS stopRequestId
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly sandboxRuntimeId: string;
            readonly originPhysicalEpoch: string;
            readonly lifecycleState: string;
            readonly stopRequestId: string | null;
          }
        | undefined;
      if (!row || row.lifecycleState === 'stopped' || row.lifecycleState === 'lost') {
        return { kind: 'idempotent', value: undefined };
      }
      if (row.lifecycleState === 'closing' && row.stopRequestId === input.stopRequestId) {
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
    (db, { row, sandboxLocator, claimedMembers }) => {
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
      if (claimedMembers.length > 0) {
        db.prepare(
          `UPDATE sandbox_participants
           SET state = 'closing'
           WHERE sandbox_id = ? AND sandbox_incarnation = ? AND state = 'claimed'`
        ).run(sandboxLocator, row.sandboxRuntimeId);
      }
    }
  );
}

/** Drives S2 (Allocating -> Stopping) for Allocating Sandboxes past alloc_deadline_at (A6). */
export function expireAllocatingSandboxesInTransaction(
  sqlite: Database.Database,
  input: { readonly runtimeTargetId: string; readonly now: string }
): string[] {
  const expired = sqlite
    .prepare(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId, create_request_id AS createRequestId
       FROM sandbox_runtime_records
       WHERE runtime_target_id = ? AND lifecycle_state = 'allocating'
         AND alloc_deadline_at IS NOT NULL AND alloc_deadline_at <= ?`
    )
    .all(input.runtimeTargetId, input.now) as Array<{
    readonly sandboxRuntimeId: string;
    readonly createRequestId: string | null;
  }>;
  for (const row of expired) {
    beginSandboxStopInTransaction(sqlite, {
      sandboxRuntimeId: row.sandboxRuntimeId,
      stopRequestId: row.createRequestId
        ? `stop-alloc-expired:${row.createRequestId}`
        : `stop-alloc-expired:${row.sandboxRuntimeId}`,
      timestamp: input.now,
    });
  }
  return expired.map((row) => row.sandboxRuntimeId);
}

/** Reverts Stopping -> Ready via S11 ONLY when first_send_state is proved 'unsent' (r04). */
export function revertUnusedStopToReadyInTransaction(
  sqlite: Database.Database,
  input: {
    readonly sandboxRuntimeId: string;
    readonly stopRequestId: string;
    readonly idleExpiresAt?: string;
    readonly timestamp: string;
  }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, origin_physical_epoch AS originPhysicalEpoch,
                  lifecycle_state AS lifecycleState, stop_request_id AS stopRequestId,
                  first_send_state AS firstSendState
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly sandboxRuntimeId: string;
            readonly originPhysicalEpoch: string;
            readonly lifecycleState: string;
            readonly stopRequestId: string | null;
            readonly firstSendState: string | null;
          }
        | undefined;
      if (
        !row ||
        row.lifecycleState !== 'closing' ||
        row.stopRequestId !== input.stopRequestId ||
        row.firstSendState !== 'unsent'
      ) {
        throw new Error('Sandbox S11 revert requires an unsent original Stop intent.');
      }
      return { kind: 'proceed', evidence: row };
    },
    (row) => {
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'Sandbox',
        edgeId: 'S11',
        originalKey: row.sandboxRuntimeId,
        currentState: 'Stopping',
        nextState: 'Ready',
        versionEvidence: {
          kind: 'generation',
          expected: row.originPhysicalEpoch,
          actual: row.originPhysicalEpoch,
        },
        liveAuthority: true,
      });
    },
    (db, row) => {
      const idleExpiresAt =
        input.idleExpiresAt ?? addIsoOffset(input.timestamp, DEFAULT_IDLE_TTL_MS);
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET lifecycle_state = 'open', health_state = 'ready', drain_state = 'accepting',
             stop_request_id = NULL, stop_deadline_at = NULL, first_send_state = NULL,
             whole_retirement_pinned = 0, idle_expires_at = ?, updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = 'closing' AND first_send_state = 'unsent'`
      ).run(idleExpiresAt, input.timestamp, row.sandboxRuntimeId);
    }
  );
}

/** Transitions a single Stopping Sandbox -> Lost (S10) without fencing the Host Epoch (r04, D16). */
export function markSandboxStopLostInTransaction(
  sqlite: Database.Database,
  input: { readonly sandboxRuntimeId: string; readonly timestamp: string }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, origin_physical_epoch AS originPhysicalEpoch,
                  lifecycle_state AS lifecycleState
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly sandboxRuntimeId: string;
            readonly originPhysicalEpoch: string;
            readonly lifecycleState: string;
          }
        | undefined;
      if (!row || row.lifecycleState === 'lost' || row.lifecycleState === 'stopped') {
        return { kind: 'idempotent', value: undefined };
      }
      if (row.lifecycleState !== 'closing') {
        throw new Error('Sandbox S10 requires Stopping state.');
      }
      return { kind: 'proceed', evidence: row };
    },
    (row) => {
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'Sandbox',
        edgeId: 'S10',
        originalKey: row.sandboxRuntimeId,
        currentState: 'Stopping',
        nextState: 'Lost',
        versionEvidence: {
          kind: 'generation',
          expected: row.originPhysicalEpoch,
          actual: row.originPhysicalEpoch,
        },
        liveAuthority: true,
      });
    },
    (db, row) => {
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET lifecycle_state = 'lost', health_state = 'unknown', drain_state = 'draining',
             cleanup_state = 'unknown', updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = 'closing'`
      ).run(input.timestamp, row.sandboxRuntimeId);
    }
  );
}

/** Resolves a D13 writer_hold Attached Volume via V2 (Ready) or V3 (Lost) without repeating S13 (A9). */
export function resolveWorkerStorageWriterHoldInTransaction(
  sqlite: Database.Database,
  input: {
    readonly storageRef: string;
    readonly expectedRevision: number;
    readonly attachmentGeneration: number;
    readonly sandboxBindingRef: string;
    readonly outcome: 'available' | 'lost';
    readonly initializedTargets?: readonly WorkerStorageTarget[];
    readonly timestamp: string;
  }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT writer_hold AS writerHold, state
           FROM worker_storage_bindings WHERE storage_ref = ?`
        )
        .get(input.storageRef) as
        | { readonly writerHold: 0 | 1; readonly state: string }
        | undefined;
      if (!row || row.state !== 'attached' || row.writerHold !== 1) {
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Worker storage does not hold an active D13 writer hold.'
        );
      }
      return { kind: 'proceed', evidence: row };
    },
    () => {},
    (db) => {
      if (input.outcome === 'available') {
        releaseWorkerStorageAttachment(
          { sqlite: db },
          {
            storageRef: input.storageRef,
            expectedRevision: input.expectedRevision,
            attachmentGeneration: input.attachmentGeneration,
            sandboxBindingRef: input.sandboxBindingRef,
            cleanupProved: true,
            now: input.timestamp,
            ...(input.initializedTargets ? { initializedTargets: input.initializedTargets } : {}),
          }
        );
      } else {
        markWorkerStorageAttachmentUnknown(
          { sqlite: db },
          {
            storageRef: input.storageRef,
            expectedRevision: input.expectedRevision,
            attachmentGeneration: input.attachmentGeneration,
            sandboxBindingRef: input.sandboxBindingRef,
            clearOccupant: true,
            now: input.timestamp,
          }
        );
      }
    }
  );
}

/** Transitions a terminal Lost Volume -> Abandoned (V4) to isolate it before provisioning fresh storage (r06). */
export function abandonQuarantinedVolumeInTransaction(
  sqlite: Database.Database,
  input: {
    readonly storageRef: string;
    readonly expectedRevision: number;
    readonly liveAuthority: boolean;
    readonly timestamp: string;
  }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const binding = getWorkerStorageBinding({ sqlite: db }, { storageRef: input.storageRef });
      if (!binding) {
        throw new WorkerStorageBindingError(
          'not_found',
          'Worker storage association was not found.'
        );
      }
      if (binding.state === 'abandoned') {
        return { kind: 'idempotent', value: undefined };
      }
      if (binding.state !== 'unknown') {
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Only a Lost Volume can be abandoned.'
        );
      }
      return { kind: 'proceed', evidence: binding };
    },
    (binding) => {
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'Volume',
        edgeId: 'V4',
        originalKey: binding.storageRef,
        currentState: 'Lost',
        nextState: 'Abandoned',
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedRevision,
          actual: binding.revision,
        },
        liveAuthority: input.liveAuthority,
      });
    },
    (db, binding) => {
      const changed = db
        .prepare(
          `UPDATE worker_storage_bindings
           SET revision = revision + 1, state = 'abandoned', writer_hold = 0,
               current_agent_session_id = NULL, current_thread_id = NULL,
               current_work_slot_ref = NULL, current_sandbox_binding_ref = NULL, updated_at = ?
           WHERE storage_ref = ? AND revision = ? AND state = 'unknown'`
        )
        .run(input.timestamp, binding.storageRef, binding.revision);
      if (changed.changes !== 1) {
        throw new WorkerStorageBindingError(
          'revision_conflict',
          'Worker storage revision changed.'
        );
      }
    }
  );
}

const DELETE_REPEAT_BASE_BACKOFF_MS = 500;
const DELETE_REPEAT_MAX_BACKOFF_MS = 8_000;

export type SandboxDeleteRepeatDecision =
  | {
      readonly kind: 'dispatch';
      readonly sandboxRuntimeId: string;
      readonly stopRequestId: string;
      readonly repeatCount: number;
      readonly nextRepeatAt: string;
      readonly stopDeadlineAt: string;
    }
  | { readonly kind: 'wait'; readonly nextRepeatAt: string }
  | { readonly kind: 'result_only_fallback'; readonly reason: 'capability_absent' | 'epoch_changed' }
  | { readonly kind: 'expired_to_lost' }
  | { readonly kind: 'inactive' };

/**
 * Reserves one durable delete_repeat send before wire write (r08, G4).
 * Enforces Host Online on origin_physical_epoch, Host deleteRepeat capability (else Option A
 * result-only fallback), stop_deadline_at (else S10 -> Lost), and capped backoff while keeping
 * the original Stopping row eligible across subsequent windows after retry-window packet loss.
 */
export function reserveSandboxDeleteRepeatInTransaction(
  sqlite: Database.Database,
  input: {
    readonly sandboxRuntimeId: string;
    readonly deleteRepeatSupported: boolean;
    readonly now: string;
  }
): SandboxDeleteRepeatDecision {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const row = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, runtime_target_id AS runtimeTargetId,
                  origin_physical_epoch AS originPhysicalEpoch, lifecycle_state AS lifecycleState,
                  stop_request_id AS stopRequestId, stop_deadline_at AS stopDeadlineAt,
                  delete_repeat_count AS deleteRepeatCount,
                  delete_next_repeat_at AS deleteNextRepeatAt
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly sandboxRuntimeId: string;
            readonly runtimeTargetId: string;
            readonly originPhysicalEpoch: string;
            readonly lifecycleState: string;
            readonly stopRequestId: string | null;
            readonly stopDeadlineAt: string | null;
            readonly deleteRepeatCount: number;
            readonly deleteNextRepeatAt: string | null;
          }
        | undefined;
      if (!row || row.lifecycleState !== 'closing' || !row.stopRequestId) {
        return { kind: 'idempotent', value: { kind: 'inactive' } as SandboxDeleteRepeatDecision };
      }
      if (row.stopDeadlineAt && Date.parse(input.now) >= Date.parse(row.stopDeadlineAt)) {
        return {
          kind: 'proceed',
          evidence: {
            mode: 'expire' as 'expire' | 'repeat',
            row,
            targetEpoch: row.originPhysicalEpoch,
          },
        };
      }
      if (!input.deleteRepeatSupported) {
        return {
          kind: 'idempotent',
          value: {
            kind: 'result_only_fallback',
            reason: 'capability_absent',
          } as SandboxDeleteRepeatDecision,
        };
      }
      const target = db
        .prepare(
          `SELECT ready, predecessor_fenced AS predecessorFenced, physical_epoch AS physicalEpoch
           FROM nanohost_runtime_targets WHERE target_id = ?`
        )
        .get(row.runtimeTargetId) as
        | {
            readonly ready: 0 | 1;
            readonly predecessorFenced: 0 | 1;
            readonly physicalEpoch: string | null;
          }
        | undefined;
      if (
        !target ||
        target.ready !== 1 ||
        target.predecessorFenced !== 1 ||
        target.physicalEpoch !== row.originPhysicalEpoch
      ) {
        return {
          kind: 'idempotent',
          value: {
            kind: 'result_only_fallback',
            reason: 'epoch_changed',
          } as SandboxDeleteRepeatDecision,
        };
      }
      if (
        row.deleteNextRepeatAt &&
        Date.parse(input.now) < Date.parse(row.deleteNextRepeatAt)
      ) {
        return {
          kind: 'idempotent',
          value: { kind: 'wait', nextRepeatAt: row.deleteNextRepeatAt } as SandboxDeleteRepeatDecision,
        };
      }
      return {
        kind: 'proceed',
        evidence: { mode: 'repeat' as const, row, targetEpoch: target.physicalEpoch },
      };
    },
    ({ mode, row, targetEpoch }) => {
      if (mode === 'expire') {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Sandbox',
          edgeId: 'S10',
          originalKey: row.sandboxRuntimeId,
          currentState: 'Stopping',
          nextState: 'Lost',
          versionEvidence: {
            kind: 'generation',
            expected: row.originPhysicalEpoch,
            actual: targetEpoch,
          },
          liveAuthority: true,
        });
        return;
      }
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'Sandbox',
        originalKey: row.sandboxRuntimeId,
        versionEvidence: {
          kind: 'generation',
          expected: row.originPhysicalEpoch,
          actual: targetEpoch,
        },
        liveAuthority: true,
      });
    },
    (db, { mode, row }) => {
      if (mode === 'expire') {
        db.prepare(
          `UPDATE sandbox_runtime_records
           SET lifecycle_state = 'lost', health_state = 'unknown', drain_state = 'draining',
               cleanup_state = 'unknown', updated_at = ?
           WHERE sandbox_runtime_id = ? AND lifecycle_state = 'closing'`
        ).run(input.now, row.sandboxRuntimeId);
        return { kind: 'expired_to_lost' } as SandboxDeleteRepeatDecision;
      }
      const nextCount = row.deleteRepeatCount + 1;
      const backoffMs = Math.min(
        DELETE_REPEAT_BASE_BACKOFF_MS * 2 ** Math.min(row.deleteRepeatCount, 10),
        DELETE_REPEAT_MAX_BACKOFF_MS
      );
      const stopDeadlineAt =
        row.stopDeadlineAt ?? addIsoOffset(input.now, DEFAULT_STOP_DEADLINE_MS);
      const candidateNextMs = Date.parse(input.now) + backoffMs;
      const deadlineMs = Date.parse(stopDeadlineAt);
      const nextRepeatAt = new Date(
        Number.isFinite(deadlineMs) ? Math.min(candidateNextMs, deadlineMs) : candidateNextMs
      ).toISOString();
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET delete_repeat_count = ?, delete_next_repeat_at = ?,
             first_send_state = 'sent', stop_deadline_at = ?, updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = 'closing'
           AND delete_repeat_count = ?`
      ).run(
        nextCount,
        nextRepeatAt,
        stopDeadlineAt,
        input.now,
        row.sandboxRuntimeId,
        row.deleteRepeatCount
      );
      return {
        kind: 'dispatch',
        sandboxRuntimeId: row.sandboxRuntimeId,
        stopRequestId: row.stopRequestId!,
        repeatCount: nextCount,
        nextRepeatAt,
        stopDeadlineAt,
      };
    }
  );
}

/** Lists all Stopping Sandboxes still eligible for level-triggered delete_repeat on this Epoch (G4). */
export function listEligibleSandboxDeleteRepeats(
  sqlite: Database.Database,
  input: {
    readonly runtimeTargetId: string;
    readonly originPhysicalEpoch: string;
    readonly now: string;
  }
): Array<{
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly stopRequestId: string;
  readonly deleteRepeatCount: number;
  readonly deleteNextRepeatAt: string | null;
  readonly stopDeadlineAt: string | null;
}> {
  return sqlite
    .prepare(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId, sandbox_binding_ref AS sandboxBindingRef,
              stop_request_id AS stopRequestId, delete_repeat_count AS deleteRepeatCount,
              delete_next_repeat_at AS deleteNextRepeatAt, stop_deadline_at AS stopDeadlineAt
       FROM sandbox_runtime_records
       WHERE runtime_target_id = ? AND origin_physical_epoch = ?
         AND lifecycle_state = 'closing' AND stop_request_id IS NOT NULL
         AND (stop_deadline_at IS NULL OR stop_deadline_at > ?)
       ORDER BY created_at ASC`
    )
    .all(input.runtimeTargetId, input.originPhysicalEpoch, input.now) as Array<{
    readonly sandboxRuntimeId: string;
    readonly sandboxBindingRef: string;
    readonly stopRequestId: string;
    readonly deleteRepeatCount: number;
    readonly deleteNextRepeatAt: string | null;
    readonly stopDeadlineAt: string | null;
  }>;
}
