import { timingSafeEqual } from 'node:crypto';
import { canonicalJsonText } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  getNanoHostRuntimeTarget,
  type NanoHostRuntimeTargetRecord,
} from '../runtime/nanohost-runtime-target-records.js';
import {
  getWorkerBackendSessionByPackage,
  readNanoHostWorkerLease,
  readNanoHostWorkerRouteBinding,
} from '../runtime/worker-backend-session-records.js';
import {
  getWorkerControlAcceptedFinalStatus,
  hasPendingWorkerCancellationFinal,
} from '../runtime/worker-control-final-receipt.js';
import type {
  WorkerBindingProof,
  WorkerControlFinalStatusTokenBindingResolution,
  WorkerControlLineage,
} from '../runtime/worker-control-gateway.js';
import type { CoreDb } from './db.js';
import {
  type NanoHostExecutionAttemptRecord,
  type NanoHostRecoveryLease,
  type NanoHostWorkerCoordinates,
  readRetainedNanoHostSubmission,
} from './nanohost-submitted-lease.js';

/** Result from resolving a durable execution attempt token binding. */
export type NanoHostAttemptTokenBindingResolution =
  | {
      /** Token binding is valid for a live attempt. */
      readonly status: 'accepted';
      /** Bound live attempt. */
      readonly attempt: NanoHostExecutionAttemptRecord;
    }
  | {
      /** Token binding is not usable. */
      readonly status: 'rejected';
      /** Stable rejection reason. */
      readonly reason:
        | 'binding-not-found'
        | 'lineage-mismatch'
        | 'attempt-not-live'
        | 'reconnect-required';
    };

const WorkerRecoveryStateSchema = z.object({
  sessionCompatibilityKey: z.string().nullable().default(null),
  heartbeatTimeoutMs: z.number().int().positive(),
  heartbeatDeadline: z.string(),
  startupDeadline: z.string(),
  lastAcceptedHeartbeatAt: z.string().nullable(),
  lastWorkerSequence: z.number().int().nonnegative().nullable(),
  recoveryState: z.string().nullable(),
  recoveryDeadline: z.string().nullable(),
  workerProcessKeyHash: z.string().nullable().default(null),
});

function hasAcknowledgedNanoHostClosedPlacement(
  sqlite: Database.Database,
  target: NanoHostRuntimeTargetRecord | null,
  placement: {
    readonly deploymentId: string;
    readonly runtimeTargetId: string;
    readonly physicalEpoch: string;
    readonly generation: string;
  }
): boolean {
  if (
    !target ||
    target.targetId !== placement.runtimeTargetId ||
    target.deploymentId !== placement.deploymentId ||
    String(target.connectionGeneration) !== placement.generation ||
    target.ready ||
    target.freshEmpty ||
    !target.predecessorFenced ||
    target.physicalEpoch !== null
  )
    return false;
  const history = sqlite
    .prepare(
      `SELECT closed_up_to_generation AS closedUpToGeneration
       FROM nanohost_physical_epochs
       WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`
    )
    .get(placement.deploymentId, placement.runtimeTargetId, placement.physicalEpoch) as
    | { readonly closedUpToGeneration: number }
    | undefined;
  return !!history && history.closedUpToGeneration >= Number(placement.generation);
}

function readNanoHostRecoveryLease(sqlite: Database.Database, lease: NanoHostRecoveryLease) {
  const { grant, attempt } = lease;
  if (
    grant.attemptId !== attempt.attemptId ||
    grant.turnId !== attempt.turnId ||
    grant.operationId !== attempt.operationId ||
    grant.inputRef !== attempt.inputRef ||
    grant.bindingRef !== attempt.bindingRef ||
    grant.deadline !== attempt.deadline ||
    grant.backendId !== attempt.backendId
  )
    throw new Error('NanoHost recovery grant does not cover the original attempt.');
  const native = readNanoHostWorkerLease({ sqlite }, grant, attempt);
  if (!native) throw new Error('NanoHost recovery lease is missing.');
  const json = sqlite
    .prepare('SELECT worker_recovery_json FROM worker_backend_sessions WHERE attempt_id = ?')
    .pluck()
    .get(attempt.attemptId);
  if (typeof json !== 'string')
    throw new Error('NanoHost recovery has no original liveness proof.');
  const parsedRaw = JSON.parse(json) as Record<string, unknown>;
  if (canonicalJsonText(parsedRaw) !== json) throw new Error('NanoHost recovery proof is invalid.');
  const proof = WorkerRecoveryStateSchema.parse(parsedRaw);
  return {
    session: native.session,
    proof,
    attempt: {
      ...attempt,
      ...proof,
      workerControlTokenHash: native.binding.control,
      workerInferenceTokenHash: native.binding.inference,
      workerCapabilityTokenHash: native.binding.capability,
    },
  };
}

type Binding = Omit<WorkerBindingProof, 'token'>;

export function nanoHostWorkerLineage(original: NanoHostWorkerCoordinates): WorkerControlLineage {
  const { workspaceId, threadId, turnId, launchId, inputRef } = original.lease.attempt;
  return {
    workspaceId,
    threadId,
    turnId,
    launchId,
    packageSnapshotId: inputRef,
    requestId: original.requestId,
  };
}

export function matchesNanoHostWorkerLineage(
  original: NanoHostWorkerCoordinates,
  actual: WorkerControlLineage
): boolean {
  const expected = nanoHostWorkerLineage(original);
  return (
    expected.workspaceId === actual.workspaceId &&
    expected.threadId === actual.threadId &&
    expected.turnId === actual.turnId &&
    expected.launchId === actual.launchId &&
    expected.packageSnapshotId === actual.packageSnapshotId &&
    expected.requestId === (actual.requestId ?? null)
  );
}

/** Shared read-only binding validation for App, hydration and the Native writers. */
export function inspectNanoHostWorkerBinding(
  sqlite: Database.Database,
  original: NanoHostWorkerCoordinates,
  input: Binding
) {
  if (input.sandboxBindingRef !== original.lease.grant.bindingRef)
    return { status: 'rejected', reason: 'binding-not-found' } as const;
  if (!matchesNanoHostWorkerLineage(original, input.lineage))
    return { status: 'rejected', reason: 'lineage-mismatch' } as const;
  const native = readNanoHostRecoveryLease(sqlite, original.lease);
  if (input.tokenHash !== undefined) {
    const { attempt } = native;
    const hash =
      input.tokenFamily === 'capability'
        ? attempt.workerCapabilityTokenHash
        : input.tokenFamily === 'inference'
          ? attempt.workerInferenceTokenHash
          : attempt.workerControlTokenHash;
    if (
      !hash ||
      !/^[0-9a-f]{64}$/.test(input.tokenHash) ||
      !timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(input.tokenHash, 'hex'))
    )
      return { status: 'rejected', reason: 'binding-not-found' } as const;
  }
  const { session } = native;
  const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
  const currentPlacement =
    session.state === 'launching' &&
    session.physicalCleanedAt === null &&
    session.workspaceHandoffState === 'complete' &&
    !!target?.ready &&
    target.predecessorFenced &&
    target.deploymentId === session.deploymentId &&
    target.physicalEpoch === session.originPhysicalEpoch;
  return {
    status: 'accepted',
    ...native,
    currentPlacement,
    target,
    submissionGeneration: original.lease.grant.generation,
  } as const;
}

export function nanoHostWorkerBindingLiveness(
  native: Extract<ReturnType<typeof inspectNanoHostWorkerBinding>, { status: 'accepted' }>,
  now: string
) {
  if (
    !native.currentPlacement ||
    native.attempt.phase !== 'open' ||
    !native.attempt.deadline ||
    native.attempt.deadline <= now
  )
    return { status: 'rejected', reason: 'attempt-not-live' } as const;
  const { proof } = native;
  if (
    proof.recoveryState === 'awaiting-reconnect' &&
    proof.recoveryDeadline &&
    proof.recoveryDeadline > now
  )
    return { status: 'rejected', reason: 'reconnect-required' } as const;
  if (proof.recoveryState || proof.heartbeatDeadline <= now)
    return { status: 'rejected', reason: 'attempt-not-live' } as const;
  return { status: 'accepted', attempt: native.attempt } as const;
}

/** Checks first-final record authority without re-admitting the closed placement for effects. */
export function nanoHostWorkerCancellationFinalEligible(
  sqlite: Database.Database,
  native: Extract<ReturnType<typeof inspectNanoHostWorkerBinding>, { status: 'accepted' }>,
  now: string
): boolean {
  if (!hasPendingWorkerCancellationFinal(native.attempt, now)) return false;
  if (native.currentPlacement) return true;
  const { session, target, submissionGeneration } = native;
  return (
    session.state === 'launching' &&
    session.physicalCleanedAt === null &&
    session.workspaceHandoffState === 'complete' &&
    hasAcknowledgedNanoHostClosedPlacement(sqlite, target, {
      deploymentId: session.deploymentId,
      runtimeTargetId: session.runtimeTargetId,
      physicalEpoch: session.originPhysicalEpoch,
      generation: submissionGeneration,
    })
  );
}

export function resolveAdmittedNanoHostWorkerBinding(
  coreDb: CoreDb,
  sqlite: Database.Database,
  input: WorkerBindingProof,
  now = new Date().toISOString()
): NanoHostAttemptTokenBindingResolution {
  const native = readBinding(coreDb, sqlite, input);
  return native.status === 'rejected' ? native : nanoHostWorkerBindingLiveness(native, now);
}

export function resolveAdmittedNanoHostFinalBinding(
  coreDb: CoreDb,
  sqlite: Database.Database,
  input: WorkerBindingProof,
  now = new Date().toISOString()
): WorkerControlFinalStatusTokenBindingResolution {
  return sqlite
    .transaction((): WorkerControlFinalStatusTokenBindingResolution => {
      const native = readBinding(coreDb, sqlite, input);
      if (native.status === 'rejected') return native;
      const live = nanoHostWorkerBindingLiveness(native, now);
      if (!native.attempt.deadline || native.attempt.deadline <= now)
        return { status: 'rejected', reason: 'attempt-not-live' };
      if (getWorkerControlAcceptedFinalStatus({ sqlite }, input.lineage))
        return { status: 'accepted', replayOnly: true };
      if (live.status === 'accepted') return { status: 'accepted', replayOnly: false };
      // A Core decision can precede Native final acceptance across a lost acknowledgement.
      // Only the deciding writer may supply that exact semantic receipt.
      if (
        native.currentPlacement &&
        native.attempt.phase === 'closing' &&
        native.attempt.terminalCause === 'worker-final-status' &&
        native.attempt.fenceRef === null &&
        native.proof.recoveryState === null &&
        native.proof.heartbeatDeadline > now
      )
        return { status: 'accepted', replayOnly: false };
      if (nanoHostWorkerCancellationFinalEligible(sqlite, native, now))
        return { status: 'accepted', replayOnly: false, cancellationOnly: true };
      return live;
    })
    .deferred();
}

/** Resolves the only Native session named by the requested package and its pinned Core grant. */
export function readOriginalNanoHostWorkerCoordinates(
  coreDb: CoreDb,
  sqlite: Database.Database,
  input: Pick<Binding, 'sandboxBindingRef' | 'lineage'>
): NanoHostWorkerCoordinates | null {
  const session = getWorkerBackendSessionByPackage({ sqlite }, input.lineage.packageSnapshotId);
  if (!session || session.sandboxBindingRef !== input.sandboxBindingRef) return null;
  const original = readRetainedNanoHostSubmission(coreDb, session.attemptId);
  return original && readNanoHostWorkerRouteBinding({ sqlite }, original.lease.grant)
    ? original
    : null;
}

function readBinding(coreDb: CoreDb, sqlite: Database.Database, input: WorkerBindingProof) {
  const original = readOriginalNanoHostWorkerCoordinates(coreDb, sqlite, input);
  if (
    !original ||
    input.token !== undefined ||
    (input.tokenHash === undefined) !== (input.tokenFamily === undefined)
  )
    return { status: 'rejected', reason: 'binding-not-found' } as const;
  return inspectNanoHostWorkerBinding(sqlite, original, input);
}
