import { verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { nanoHostSandboxId } from '../runtime/nanohost-effect-identity.js';
import { WorkerStorageBindingError } from '../runtime/worker-storage-binding-records.js';
import {
  commitInSingleFileTransaction,
  registerHostLossCommitHook,
} from './lifecycle-commit-p03.js';

export {
  isSandboxReadyByBinding,
  type OriginalAllocationReadbackKey,
  readCommittedAllocationByCreateKey,
} from './sandbox-allocation-read.js';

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
    }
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
                  origin_physical_epoch AS originPhysicalEpoch
           FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?`
        )
        .get(input.sandboxBindingRef) as
        | {
            readonly sandboxRuntimeId: string;
            readonly lifecycleState: string;
            readonly originPhysicalEpoch: string;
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
      if (effectiveOutcome === 'ready') {
        const idleExpiresAt =
          input.idleExpiresAt ?? addIsoOffset(input.timestamp, DEFAULT_IDLE_TTL_MS);
        db.prepare(
          `UPDATE sandbox_runtime_records
           SET lifecycle_state = 'open', health_state = 'ready',
               idle_expires_at = ?, updated_at = ?
           WHERE sandbox_runtime_id = ? AND lifecycle_state = 'allocating'`
        ).run(idleExpiresAt, input.timestamp, row.sandboxRuntimeId);
        return;
      }
      if (effectiveOutcome === 'stopping') {
        const stopDeadlineAt =
          input.stopDeadlineAt ?? addIsoOffset(input.timestamp, DEFAULT_STOP_DEADLINE_MS);
        db.prepare(
          `UPDATE sandbox_runtime_records
           SET lifecycle_state = 'closing', health_state = 'unknown', drain_state = 'draining',
               cleanup_state = 'clean', stop_deadline_at = ?, updated_at = ?
           WHERE sandbox_runtime_id = ? AND lifecycle_state = 'allocating'`
        ).run(stopDeadlineAt, input.timestamp, row.sandboxRuntimeId);
        return;
      }
      if (effectiveOutcome === 'stopped') {
        db.prepare(
          `DELETE FROM sandbox_runtime_records
           WHERE sandbox_runtime_id = ? AND lifecycle_state = 'allocating'`
        ).run(row.sandboxRuntimeId);
        return;
      }
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET lifecycle_state = 'lost', health_state = 'unknown', drain_state = 'draining',
             cleanup_state = 'unknown', updated_at = ?
         WHERE sandbox_runtime_id = ? AND lifecycle_state = 'allocating'`
      ).run(input.timestamp, row.sandboxRuntimeId);
    }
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
