import {
  canonicalJsonText,
  isEntityId,
  NanoHostPhysicalEpochSchema,
  readRetainedV1,
  SandboxIncarnationIdSchema,
  SandboxParticipantIncarnationSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';
import { nanoHostIncarnationIdFromBackendSessionId } from '../runtime/nanohost-effect-identity.js';
import { requireStoredNanoHostPhysicalEpoch } from '../runtime/nanohost-runtime-target-records.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from './core-write-operation-table.js';
import type {
  WorkerBackendSessionState,
  WorkerBackendWorkspaceHandoffState,
} from './schema/index.js';
import { CORE_CALLER, type StorageCaller } from './storage-caller.js';
import { coreTarget, nanohostTarget } from './workspace-target.js';

const BackendSessionStateSchema = z.enum([
  'materializing',
  'materialized',
  'launching',
  'cleanup-pending',
  'cleanup-failed',
  'physical-cleaned',
  'cleaned',
]);

const ReferenceLineageSchema = z.object({ imageRef: z.string() });
const BuildLineageSchema = z.object({
  buildArgumentsDigest: z.string(),
  buildContextDigest: z.string(),
  buildInputDigest: z.string(),
  resultingImageDigest: z.string(),
});

const BackendIdentitySchema = z
  .object({
    launchId: z.string(),
    backendKind: z.string(),
    backendSessionId: SandboxIncarnationIdSchema,
    deploymentId: z.string(),
    packageSnapshotId: z.string(),
    runtimeTargetId: z.string(),
    stagingDirectoryRef: z.string(),
    transientProviderInstanceId: z.string().nullable(),
  })
  .strict();

const PositiveGenerationSchema = z.number().int().positive().safe();

const AttachmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('compute-only') }),
  z.strictObject({
    kind: z.literal('attached'),
    volumeId: z.string().min(1),
    volumeGeneration: PositiveGenerationSchema,
    storageRef: z.string().min(1),
    attachmentGeneration: PositiveGenerationSchema,
  }),
]);

/** Exact choice made by Compute before publishing the original reservation. */
export const NanoHostOriginalReservationSelectionSchema = SandboxParticipantIncarnationSchema.omit({
  workspaceId: true,
}).extend({ attachment: AttachmentSchema });

/** Immutable part of the creator's materializing row, including an explicit no-attachment choice. */
export const NanoHostOriginalPlacementSchema = NanoHostOriginalReservationSelectionSchema.extend({
  schemaVersion: z.literal(1),
  hostId: z.string().min(1),
  deploymentId: z.string().min(1),
  targetId: z.string().min(1),
  hostStoreId: z.string().regex(/^[0-9a-f]{64}$/),
  originalEpoch: NanoHostPhysicalEpochSchema,
});

const clockFields = { observedAt: z.string().optional() };
const attemptFields = { attemptId: z.string().min(1), ...clockFields };

const routeHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
/** Durable v1 route-token hash binding persisted on `worker_backend_sessions.worker_route_binding_json`. */
export const WorkerRouteBindingV1Schema = z
  .strictObject({
    version: z.literal(1),
    operationId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    generation: z.string().regex(/^[1-9][0-9]*$/),
    deadline: z.iso.datetime({ precision: 3 }),
    control: routeHashSchema,
    inference: routeHashSchema,
    capability: routeHashSchema,
    harnessInstanceId: z.string().min(1),
    harnessOperationId: routeHashSchema,
    harnessSequence: z.number().int().nonnegative().safe(),
  })
  .refine((value) => new Set([value.control, value.inference, value.capability]).size === 3);
export type WorkerRouteBindingV1 = z.output<typeof WorkerRouteBindingV1Schema>;

/** Closed backend-session lifecycle command tuples; clocks are values, never callbacks. */
export const ControlBackendSessionInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('materializing'),
      attemptId: z.string().min(1).optional(),
      identity: BackendIdentitySchema,
      backendVersion: z.string().nullable(),
      backendLineage: z.discriminatedUnion('kind', [
        ReferenceLineageSchema.extend({ kind: z.literal('reference') }).strict(),
        BuildLineageSchema.extend({ kind: z.literal('build') }).strict(),
      ]),
      lineage: z
        .object({ workspaceId: z.string(), threadId: z.string(), turnId: z.string() })
        .strict(),
      sandboxBindingRef: z.string(),
      originalReservation: NanoHostOriginalReservationSelectionSchema.optional(),
      ...clockFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('transition'),
      ...attemptFields,
      fromState: BackendSessionStateSchema,
      toState: BackendSessionStateSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('launching'),
      ...attemptFields,
      routeBinding: WorkerRouteBindingV1Schema.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('handoff'), ...attemptFields }).strict(),
  z.object({ kind: z.literal('retire-orphan'), ...attemptFields }).strict(),
]);

/** Exact request to the NanoHost backend-session storage owner. */
export type ControlBackendSessionInput = z.infer<typeof ControlBackendSessionInputSchema>;

/** Complete canonical backend-session row returned after durable acknowledgement. */
export const ControlBackendSessionResultSchema = z.object({
  attemptId: z.string(),
  workspaceId: z.string(),
  threadId: z.string(),
  turnId: z.string(),
  launchId: z.string(),
  packageSnapshotId: z.string(),
  backendKind: z.string(),
  deploymentId: z.string(),
  backendVersion: z.string().nullable(),
  runtimeTargetId: z.string(),
  originPhysicalEpoch: z.string(),
  backendLineage: z.union([ReferenceLineageSchema, BuildLineageSchema]),
  originalPlacement: NanoHostOriginalPlacementSchema.optional(),
  sandboxBindingRef: z.string(),
  backendSessionId: SandboxIncarnationIdSchema,
  stagingDirectoryRef: z.string(),
  transientProviderInstanceId: z.string().nullable(),
  workspaceHandoffState: z.enum(['pending', 'complete']),
  state: BackendSessionStateSchema,
  physicalCleanedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Canonical backend-session projection. */
export type ControlBackendSessionResult = z.infer<typeof ControlBackendSessionResultSchema>;

/** Active or closing resident Worker joined to its backend session, handle, and original join commit. */
export const WorkspaceResidentWorkerSchema = z.strictObject({
  id: z.string().min(1),
  agentId: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  runId: z.string().min(1),
  state: z.enum(['claimed', 'closing']),
  occupied: z.number().int().min(0).max(1),
  updatedAt: z.string().min(1),
  environmentPackageSnapshotId: z.string().nullable(),
});
export type WorkspaceResidentWorker = z.infer<typeof WorkspaceResidentWorkerSchema>;

/** Authoritative NanoHost + Core closeout proof evaluated for interrupted-worker recovery. */
export const WorkerRecoveryCloseoutProofSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('closed-clean'),
    attemptId: z.string().min(1),
    launchId: z.string().min(1),
    packageSnapshotId: z.string().min(1),
    sandboxRuntimeId: z.string().min(1),
    physicalCleanedAt: z.string().min(1),
  }),
  z.strictObject({
    status: z.enum(['reconnect-pending', 'stale', 'recovery-required']),
    attemptId: z.string().min(1).optional(),
  }),
]);
export type WorkerRecoveryCloseoutProof = z.infer<typeof WorkerRecoveryCloseoutProofSchema>;

const CONFIRMED_INTERRUPTION_CAUSES = new Set([
  'aborted',
  'turn_interrupted',
  'interrupted',
  'cancelled',
]);

function readBackendRecoveryState(workerRecoveryJson: string | null): {
  readonly state: string | null;
  readonly deadline: string | null;
  readonly malformed: boolean;
} {
  if (workerRecoveryJson === null) {
    return { state: null, deadline: null, malformed: false };
  }
  try {
    const parsed = JSON.parse(workerRecoveryJson) as {
      readonly recoveryState?: unknown;
      readonly recoveryDeadline?: unknown;
    };
    const state = typeof parsed.recoveryState === 'string' ? parsed.recoveryState : null;
    const deadline = typeof parsed.recoveryDeadline === 'string' ? parsed.recoveryDeadline : null;
    return { state, deadline, malformed: false };
  } catch {
    return { state: null, deadline: null, malformed: true };
  }
}

/** Ordered execution attempt row used by the single shared effective-attempt selector. */
export interface StoredExecutionAttemptSelectionRow {
  readonly attemptId: string;
  readonly queueEntryId: string;
  readonly launchId: string | null;
  readonly inputRef: string | null;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
  readonly operationId: string | null;
  readonly terminalCause: string | null;
}

/** Shared predicate identifying a closed pre-launch busy refusal with no operation evidence. */
export function isBusyRefusalAttemptRow(row: {
  readonly phase: string;
  readonly disposition: string;
  readonly terminalCause: string | null;
  readonly operationId: string | null;
}): boolean {
  return (
    row.phase === 'closed' &&
    row.disposition === 'not_accepted' &&
    (row.terminalCause === 'busy' || row.terminalCause === 'backend-busy') &&
    row.operationId === null
  );
}

/**
 * Single owner selection of the original and effective execution attempt for one Turn across claim,
 * checkpoint, and backend closeout inspection (`landing-worker-ckpt-1222.md` step 2).
 */
export function selectEffectiveAttemptForTurnInTx(
  coreTx: StorageReadTx,
  scope: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  }
): {
  readonly originalAttempt: StoredExecutionAttemptSelectionRow | null;
  readonly effectiveAttempt: StoredExecutionAttemptSelectionRow | null;
  readonly nonBusyAttempts: readonly StoredExecutionAttemptSelectionRow[];
} {
  const all = coreTx.all<StoredExecutionAttemptSelectionRow>(
    `SELECT attempt_id AS attemptId,
            queue_entry_id AS queueEntryId,
            launch_id AS launchId,
            input_ref AS inputRef,
            phase,
            disposition,
            operation_id AS operationId,
            terminal_cause AS terminalCause
     FROM scheduler_execution_attempts
     WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
     ORDER BY created_at ASC, attempt_id ASC`,
    scope.workspaceId,
    scope.threadId,
    scope.turnId
  );
  const nonBusy: StoredExecutionAttemptSelectionRow[] = [];
  for (const row of all) {
    if (isBusyRefusalAttemptRow(row)) continue;
    nonBusy.push(row);
  }
  return {
    originalAttempt: nonBusy[0] ?? null,
    effectiveAttempt: nonBusy.at(-1) ?? null,
    nonBusyAttempts: nonBusy,
  };
}

function evaluateWorkerRecoveryCloseoutInTx(
  nanohostTx: StorageReadTx,
  coreTx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly now: string;
  }
): WorkerRecoveryCloseoutProof {
  const { nonBusyAttempts } = selectEffectiveAttemptForTurnInTx(coreTx, input);
  if (nonBusyAttempts.length !== 1) {
    return { status: 'recovery-required' };
  }
  const attempt = nonBusyAttempts[0]!;
  if (!attempt.launchId) {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  const competing = coreTx.get<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM scheduler_execution_attempts
     WHERE attempt_id <> ? AND phase <> 'closed'
       AND ((workspace_id = ? AND thread_id = ?) OR launch_id = ?)
     LIMIT 1`,
    attempt.attemptId,
    input.workspaceId,
    input.threadId,
    attempt.launchId
  );
  if (competing?.present === 1) {
    return { status: 'stale', attemptId: attempt.attemptId };
  }
  const backend = nanohostTx.get<{
    readonly workspace_id: string;
    readonly thread_id: string;
    readonly turn_id: string;
    readonly launch_id: string;
    readonly package_snapshot_id: string;
    readonly backend_session_id: string;
    readonly sandbox_binding_ref: string | null;
    readonly workspace_handoff_state: string;
    readonly state: string;
    readonly physical_cleaned_at: string | null;
    readonly worker_recovery_json: string | null;
  }>(
    `SELECT workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
            backend_session_id, sandbox_binding_ref, workspace_handoff_state,
            state, physical_cleaned_at, worker_recovery_json
     FROM worker_backend_sessions
     WHERE attempt_id = ?`,
    attempt.attemptId
  );
  const recovery = readBackendRecoveryState(backend?.worker_recovery_json ?? null);
  if (recovery.malformed) {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  const awaitingReconnect =
    recovery.state === 'awaiting-reconnect' &&
    (recovery.deadline === null || recovery.deadline > input.now);

  if (attempt.phase === 'open') {
    if (awaitingReconnect) {
      return { status: 'reconnect-pending', attemptId: attempt.attemptId };
    }
    if (recovery.state === 'needs-evidence') {
      return { status: 'recovery-required', attemptId: attempt.attemptId };
    }
    return { status: 'stale', attemptId: attempt.attemptId };
  }
  if (attempt.phase === 'closing') {
    if (awaitingReconnect) {
      return { status: 'reconnect-pending', attemptId: attempt.attemptId };
    }
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  if (attempt.phase !== 'closed') {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  if (
    attempt.disposition !== 'accepted' ||
    !attempt.terminalCause ||
    !CONFIRMED_INTERRUPTION_CAUSES.has(attempt.terminalCause)
  ) {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  if (
    !backend ||
    backend.workspace_id !== input.workspaceId ||
    backend.thread_id !== input.threadId ||
    backend.turn_id !== input.turnId ||
    backend.launch_id !== attempt.launchId ||
    (attempt.inputRef !== null && backend.package_snapshot_id !== attempt.inputRef) ||
    !backend.sandbox_binding_ref ||
    backend.state !== 'cleaned' ||
    !backend.physical_cleaned_at ||
    backend.workspace_handoff_state !== 'complete' ||
    recovery.state !== null
  ) {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  const sandbox = nanohostTx.get<{
    readonly lifecycle_state: string;
    readonly sandbox_binding_ref: string;
  }>(
    `SELECT lifecycle_state, sandbox_binding_ref
     FROM sandbox_runtime_records
     WHERE sandbox_runtime_id = ?`,
    backend.backend_session_id
  );
  if (
    !sandbox ||
    sandbox.lifecycle_state !== 'stopped' ||
    sandbox.sandbox_binding_ref !== backend.sandbox_binding_ref
  ) {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  const participants = nanohostTx.all<{ readonly state: string }>(
    `SELECT state
     FROM sandbox_participants
     WHERE sandbox_incarnation = ? AND workspace_id = ? AND thread_id = ? AND turn_id = ? AND attempt_id = ?`,
    backend.backend_session_id,
    input.workspaceId,
    input.threadId,
    input.turnId,
    attempt.attemptId
  );
  if (participants.length === 0 || participants.some((row) => row.state !== 'disposed')) {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  const stillAttached = nanohostTx.get<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM worker_storage_bindings
     WHERE current_sandbox_binding_ref = ?
     LIMIT 1`,
    backend.sandbox_binding_ref
  );
  if (stillAttached?.present === 1) {
    return { status: 'recovery-required', attemptId: attempt.attemptId };
  }
  return {
    status: 'closed-clean',
    attemptId: attempt.attemptId,
    launchId: attempt.launchId,
    packageSnapshotId: backend.package_snapshot_id,
    sandboxRuntimeId: backend.backend_session_id,
    physicalCleanedAt: backend.physical_cleaned_at,
  };
}

/** Known domain refusals stay distinct from private SQL and storage failures. */
export class BackendSessionRefusal extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BackendSessionRefusal';
  }
}

/** Raw SQLite row shape for `worker_backend_sessions`. */
export interface WorkerBackendSessionRow {
  readonly schemaVersion: unknown;
  readonly attempt_id: string;
  readonly workspace_id: string;
  readonly thread_id: string;
  readonly turn_id: string;
  readonly launch_id: string;
  readonly package_snapshot_id: string;
  readonly backend_kind: string;
  readonly deployment_id: string;
  readonly backend_version: string | null;
  readonly runtime_target_id: string;
  readonly origin_physical_epoch: string;
  readonly backend_lineage_json: string;
  readonly original_placement_json: string | null;
  readonly sandbox_binding_ref: string;
  readonly backend_session_id: string;
  readonly staging_directory_ref: string;
  readonly transient_provider_instance_id: string | null;
  readonly workspace_handoff_state: WorkerBackendWorkspaceHandoffState;
  readonly state: WorkerBackendSessionState;
  readonly physical_cleaned_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const ALLOWED_TRANSITIONS: Readonly<
  Record<WorkerBackendSessionState, readonly WorkerBackendSessionState[]>
> = {
  materializing: ['materialized', 'cleanup-pending'],
  materialized: ['launching', 'cleanup-pending'],
  launching: ['cleanup-pending'],
  'cleanup-pending': ['cleanup-failed', 'physical-cleaned'],
  'cleanup-failed': ['cleanup-pending'],
  'physical-cleaned': ['cleaned'],
  cleaned: [],
};

/** Returns the canonical `worker_backend_sessions` SELECT projection. */
export function workerBackendSessionSelectSql(): string {
  return `SELECT schema_version AS schemaVersion, attempt_id, workspace_id, thread_id, turn_id, launch_id,
                 package_snapshot_id, backend_kind, deployment_id, backend_version,
                 backend_session_id, runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
                 staging_directory_ref, transient_provider_instance_id, workspace_handoff_state,
                 original_placement_json, state, physical_cleaned_at, created_at, updated_at
          FROM worker_backend_sessions`;
}

function parseBackendLineage(value: string): ControlBackendSessionResult['backendLineage'] {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BackendSessionRefusal('Worker backend session lineage is invalid.');
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.kind !== undefined ||
    (record.requiredFeatures !== undefined &&
      (!Array.isArray(record.requiredFeatures) || record.requiredFeatures.length !== 0))
  ) {
    throw new BackendSessionRefusal('Worker backend session lineage is invalid.');
  }
  if (typeof record.imageRef === 'string') {
    if (
      [
        'buildArgumentsDigest',
        'buildContextDigest',
        'buildInputDigest',
        'resultingImageDigest',
      ].some((key) => key in record)
    ) {
      throw new BackendSessionRefusal('Worker backend session lineage is invalid.');
    }
    return { imageRef: record.imageRef };
  }
  const keys = [
    'buildArgumentsDigest',
    'buildContextDigest',
    'buildInputDigest',
    'resultingImageDigest',
  ] as const;
  if (!('imageRef' in record) && keys.every((key) => typeof record[key] === 'string')) {
    return {
      buildArgumentsDigest: record.buildArgumentsDigest as string,
      buildContextDigest: record.buildContextDigest as string,
      buildInputDigest: record.buildInputDigest as string,
      resultingImageDigest: record.resultingImageDigest as string,
    };
  }
  throw new BackendSessionRefusal('Worker backend session lineage is invalid.');
}

/** Maps a raw `worker_backend_sessions` SQLite row to the canonical public projection. */
export function mapWorkerBackendSessionRow(
  row: WorkerBackendSessionRow
): ControlBackendSessionResult {
  return readRetainedV1(row, () => {
    const backendSessionId = nanoHostIncarnationIdFromBackendSessionId(row.backend_session_id);
    const originPhysicalEpoch = requireStoredNanoHostPhysicalEpoch(row.origin_physical_epoch);
    let originalPlacement: ControlBackendSessionResult['originalPlacement'];
    if (row.original_placement_json !== null) {
      const placement = NanoHostOriginalPlacementSchema.parse(
        JSON.parse(row.original_placement_json)
      );
      if (
        placement.targetId !== row.runtime_target_id ||
        placement.deploymentId !== row.deployment_id ||
        placement.incarnationId !== backendSessionId ||
        placement.sandboxId !== placement.incarnationId ||
        placement.originalEpoch !== row.origin_physical_epoch
      ) {
        throw new BackendSessionRefusal('Original Sandbox placement conflicts with its creator.');
      }
      originalPlacement = placement;
    }
    return {
      attemptId: row.attempt_id,
      workspaceId: row.workspace_id,
      threadId: row.thread_id,
      turnId: row.turn_id,
      launchId: row.launch_id,
      packageSnapshotId: row.package_snapshot_id,
      backendKind: row.backend_kind,
      deploymentId: row.deployment_id,
      backendVersion: row.backend_version,
      runtimeTargetId: row.runtime_target_id,
      originPhysicalEpoch,
      backendLineage: parseBackendLineage(row.backend_lineage_json),
      ...(originalPlacement ? { originalPlacement } : {}),
      sandboxBindingRef: row.sandbox_binding_ref,
      backendSessionId,
      stagingDirectoryRef: row.staging_directory_ref,
      transientProviderInstanceId: row.transient_provider_instance_id,
      workspaceHandoffState: row.workspace_handoff_state,
      state: row.state,
      physicalCleanedAt: row.physical_cleaned_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

function assertObject(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value;
}

function selectByAttemptInTx(
  tx: StorageReadTx,
  attemptId: string
): ControlBackendSessionResult | null {
  const row = tx.get<WorkerBackendSessionRow>(
    `${workerBackendSessionSelectSql()} WHERE attempt_id = ?`,
    attemptId
  );
  return row ? mapWorkerBackendSessionRow(row) : null;
}

function refuseBackendSession(
  check: string,
  code: 'backend_session_refused' | 'backend_session_not_found' = 'backend_session_refused'
): never {
  throw new StorageOperationRefusalError(code, {
    owner: 'Execution',
    check,
    stage: 'execute',
  });
}

function normalizeLineage(
  lineage: Extract<ControlBackendSessionInput, { kind: 'materializing' }>['backendLineage']
): ControlBackendSessionResult['backendLineage'] {
  if (lineage.kind === 'reference') {
    return { imageRef: lineage.imageRef };
  }
  return {
    buildArgumentsDigest: lineage.buildArgumentsDigest,
    buildContextDigest: lineage.buildContextDigest,
    buildInputDigest: lineage.buildInputDigest,
    resultingImageDigest: lineage.resultingImageDigest,
  };
}

function mutateBackendSessionInTx(
  tx: StorageWriteTx,
  readTx: StorageReadTx,
  input: ControlBackendSessionInput,
  nowIso: string
): ControlBackendSessionResult {
  const timestamp = input.observedAt ?? nowIso;

  if (input.kind === 'transition' || input.kind === 'retire-orphan') {
    const fromState: WorkerBackendSessionState =
      input.kind === 'retire-orphan' ? 'physical-cleaned' : input.fromState;
    const toState: WorkerBackendSessionState =
      input.kind === 'retire-orphan' ? 'cleaned' : input.toState;
    if (!ALLOWED_TRANSITIONS[fromState].includes(toState)) {
      refuseBackendSession('invalid-transition');
    }
    const existing = selectByAttemptInTx(readTx, input.attemptId);
    if (!existing) refuseBackendSession('session-missing', 'backend_session_not_found');
    if (
      toState === 'launching' &&
      (existing.state !== 'materialized' || existing.workspaceHandoffState !== 'complete')
    ) {
      refuseBackendSession('launching-precondition');
    }
    const updated =
      toState === 'launching'
        ? tx.run(
            `UPDATE worker_backend_sessions
             SET state = ?, updated_at = ?
             WHERE attempt_id = ? AND state = ? AND workspace_handoff_state = 'complete'`,
            toState,
            timestamp,
            input.attemptId,
            fromState
          )
        : tx.run(
            `UPDATE worker_backend_sessions
             SET state = ?,
                 physical_cleaned_at = CASE WHEN ? = 'physical-cleaned' THEN ? ELSE physical_cleaned_at END,
                 updated_at = ?
             WHERE attempt_id = ? AND state = ?`,
            toState,
            toState,
            timestamp,
            timestamp,
            input.attemptId,
            fromState
          );
    if (updated.changes !== 1) refuseBackendSession('transition-cas-conflict');
    return selectByAttemptInTx(readTx, input.attemptId)!;
  }

  if (input.kind === 'handoff') {
    const existing = selectByAttemptInTx(readTx, input.attemptId);
    if (!existing) refuseBackendSession('handoff-missing', 'backend_session_not_found');
    const updated = tx.run(
      `UPDATE worker_backend_sessions
       SET workspace_handoff_state = 'complete', updated_at = ?
       WHERE attempt_id = ? AND workspace_handoff_state = 'pending'`,
      timestamp,
      input.attemptId
    );
    if (updated.changes !== 1) refuseBackendSession('handoff-cas-conflict');
    return selectByAttemptInTx(readTx, input.attemptId)!;
  }

  if (input.kind === 'launching') {
    const existing = selectByAttemptInTx(readTx, input.attemptId);
    if (!existing) refuseBackendSession('launching-missing', 'backend_session_not_found');
    if (existing.state !== 'materialized' || existing.workspaceHandoffState !== 'complete') {
      refuseBackendSession('launching-precondition');
    }
    const routeBindingJson = input.routeBinding ? canonicalJsonText(input.routeBinding) : null;
    const updated = tx.run(
      `UPDATE worker_backend_sessions
       SET state = 'launching',
           worker_route_binding_json = COALESCE(?, worker_route_binding_json),
           updated_at = ?
       WHERE attempt_id = ? AND state = 'materialized' AND workspace_handoff_state = 'complete'`,
      routeBindingJson,
      timestamp,
      input.attemptId
    );
    if (updated.changes !== 1) refuseBackendSession('launching-cas-conflict');
    return selectByAttemptInTx(readTx, input.attemptId)!;
  }

  // input.kind === 'materializing'
  const attemptId = input.attemptId;
  if (!attemptId) {
    refuseBackendSession('materializing-attempt-id-required');
  }
  const runtimeTarget = readTx.get<{
    readonly identityId: string;
    readonly deploymentId: string;
    readonly predecessorFenced: 0 | 1;
    readonly ready: 0 | 1;
    readonly physicalEpoch: string | null;
    readonly receiptStoreId: string | null;
  }>(
    `SELECT identity_id AS identityId, deployment_id AS deploymentId,
            predecessor_fenced AS predecessorFenced, ready,
            physical_epoch AS physicalEpoch, receipt_store_id AS receiptStoreId
     FROM nanohost_runtime_targets
     WHERE target_id = ?`,
    input.identity.runtimeTargetId
  );
  if (
    !runtimeTarget ||
    runtimeTarget.deploymentId !== input.identity.deploymentId ||
    runtimeTarget.predecessorFenced !== 1 ||
    runtimeTarget.ready !== 1 ||
    !runtimeTarget.physicalEpoch ||
    !isEntityId('hepoch', runtimeTarget.physicalEpoch)
  ) {
    refuseBackendSession('materializing-target-not-ready');
  }
  const originPhysicalEpoch = runtimeTarget.physicalEpoch;
  const normalizedLineage = normalizeLineage(input.backendLineage);
  const existing = selectByAttemptInTx(readTx, attemptId);
  if (existing) {
    const matches =
      existing.workspaceId === input.lineage.workspaceId &&
      existing.threadId === input.lineage.threadId &&
      existing.turnId === input.lineage.turnId &&
      existing.launchId === input.identity.launchId &&
      existing.packageSnapshotId === input.identity.packageSnapshotId &&
      existing.backendKind === input.identity.backendKind &&
      existing.deploymentId === input.identity.deploymentId &&
      existing.backendVersion === input.backendVersion &&
      JSON.stringify(existing.backendLineage) === JSON.stringify(normalizedLineage) &&
      existing.runtimeTargetId === input.identity.runtimeTargetId &&
      existing.originPhysicalEpoch === originPhysicalEpoch &&
      existing.sandboxBindingRef === input.sandboxBindingRef &&
      existing.backendSessionId === input.identity.backendSessionId &&
      existing.stagingDirectoryRef === input.identity.stagingDirectoryRef &&
      existing.transientProviderInstanceId === input.identity.transientProviderInstanceId;
    if (!matches || existing.state !== 'materializing') {
      refuseBackendSession('materializing-replay-conflict');
    }
    return existing;
  }

  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(input.identity.backendSessionId);
  const bindingConflict = readTx.get(
    `SELECT 1 FROM sandbox_runtime_records
     WHERE sandbox_binding_ref = ? AND sandbox_runtime_id <> ?
     UNION ALL
     SELECT 1 FROM worker_backend_sessions
     WHERE sandbox_binding_ref = ? AND backend_session_id <> ?
     LIMIT 1`,
    input.sandboxBindingRef,
    incarnationId,
    input.sandboxBindingRef,
    incarnationId
  );
  if (bindingConflict) {
    refuseBackendSession('materializing-binding-incarnation-conflict');
  }

  let originalPlacementJson: string | null = null;
  if (input.originalReservation) {
    if (input.originalReservation.attachment.kind !== 'compute-only') {
      refuseBackendSession('materializing-attached-reservation-forbidden');
    }
    if (!runtimeTarget.receiptStoreId) {
      refuseBackendSession('materializing-receipt-store-missing');
    }
    const placement = NanoHostOriginalPlacementSchema.parse({
      schemaVersion: 1,
      dbGeneration: input.originalReservation.dbGeneration,
      sandboxId: input.originalReservation.sandboxId,
      incarnationId: input.originalReservation.incarnationId,
      attachment: input.originalReservation.attachment,
      hostId: runtimeTarget.identityId,
      hostStoreId: runtimeTarget.receiptStoreId,
      deploymentId: input.identity.deploymentId,
      targetId: input.identity.runtimeTargetId,
      originalEpoch: originPhysicalEpoch,
    });
    if (
      placement.incarnationId !== incarnationId ||
      placement.sandboxId !== placement.incarnationId
    ) {
      refuseBackendSession('materializing-placement-mismatch');
    }
    const existingPin = readTx.get(
      `SELECT 1 FROM worker_backend_sessions
       WHERE backend_session_id = ? AND workspace_id = ?
         AND runtime_target_id = ? AND origin_physical_epoch = ?
         AND original_placement_json IS NOT NULL
       LIMIT 1`,
      incarnationId,
      input.lineage.workspaceId,
      input.identity.runtimeTargetId,
      originPhysicalEpoch
    );
    if (existingPin) {
      refuseBackendSession('materializing-pin-already-exists');
    }
    originalPlacementJson = canonicalJsonText(placement);
  }

  tx.run(
    `INSERT INTO worker_backend_sessions (
       attempt_id, workspace_id, thread_id, turn_id, launch_id,
       package_snapshot_id, backend_kind, deployment_id, backend_version,
       backend_session_id, runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
       staging_directory_ref, transient_provider_instance_id,
       workspace_handoff_state, original_placement_json, state, physical_cleaned_at, created_at, updated_at, schema_version
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'materializing', NULL, ?, ?, ?)`,
    attemptId,
    input.lineage.workspaceId,
    input.lineage.threadId,
    input.lineage.turnId,
    input.identity.launchId,
    input.identity.packageSnapshotId,
    input.identity.backendKind,
    input.identity.deploymentId,
    input.backendVersion,
    input.identity.backendSessionId,
    input.identity.runtimeTargetId,
    originPhysicalEpoch,
    JSON.stringify(normalizedLineage),
    input.sandboxBindingRef,
    input.identity.stagingDirectoryRef,
    input.identity.transientProviderInstanceId,
    originalPlacementJson,
    timestamp,
    timestamp,
    writeRetainedV1({}).schemaVersion
  );
  return selectByAttemptInTx(readTx, attemptId)!;
}

/** Sealed Execution operations for `worker_backend_sessions` on `nanohost.sqlite`. */
export const workerBackendSessionStorageOperations = defineOwnerStorageOperations('Execution', {
  get: {
    kind: 'read',
    op: 'execution.backend-session.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly attemptId: string } => {
      const obj = assertObject(payload, 'execution.backend-session.get');
      return { attemptId: assertNonEmptyString(obj.attemptId, 'attemptId') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): ControlBackendSessionResult | null =>
      value === null ? null : ControlBackendSessionResultSchema.parse(value),
    handler: (ctx, p: { readonly attemptId: string }): ControlBackendSessionResult | null =>
      selectByAttemptInTx(ctx.tx, p.attemptId),
  },

  listForTurns: {
    kind: 'read',
    op: 'execution.backend-session.list-for-turns',
    families: ['nanohost'],
    validateInput: (
      payload: unknown
    ): { readonly workspaceId: string; readonly turnIds: readonly string[] } => {
      const obj = assertObject(payload, 'execution.backend-session.list-for-turns');
      const workspaceId = assertNonEmptyString(obj.workspaceId, 'workspaceId');
      if (!Array.isArray(obj.turnIds)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'turnIds',
          stage: 'validate',
        });
      }
      const turnIds = obj.turnIds.map((item, idx) => assertNonEmptyString(item, `turnIds[${idx}]`));
      return { workspaceId, turnIds };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): ControlBackendSessionResult[] =>
      z.array(ControlBackendSessionResultSchema).parse(value),
    handler: (
      ctx,
      p: { readonly workspaceId: string; readonly turnIds: readonly string[] }
    ): ControlBackendSessionResult[] => {
      if (p.turnIds.length === 0) return [];
      const placeholders = p.turnIds.map(() => '?').join(', ');
      const rows = ctx.tx.all<WorkerBackendSessionRow>(
        `${workerBackendSessionSelectSql()}
         WHERE workspace_id = ? AND turn_id IN (${placeholders})
         ORDER BY attempt_id ASC`,
        p.workspaceId,
        ...p.turnIds
      );
      return rows.map(mapWorkerBackendSessionRow);
    },
  },

  list: {
    kind: 'read',
    op: 'execution.backend-session.list',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly scope: 'nanohost' } => {
      assertObject(payload, 'execution.backend-session.list');
      return { scope: 'nanohost' };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): ControlBackendSessionResult[] =>
      z.array(ControlBackendSessionResultSchema).parse(value),
    handler: (ctx): ControlBackendSessionResult[] =>
      ctx.tx
        .all<WorkerBackendSessionRow>(`${workerBackendSessionSelectSql()} ORDER BY attempt_id ASC`)
        .map(mapWorkerBackendSessionRow),
  },

  getByPackage: {
    kind: 'read',
    op: 'execution.backend-session.get-by-package',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly packageSnapshotId: string } => {
      const obj = assertObject(payload, 'execution.backend-session.get-by-package');
      return {
        packageSnapshotId: assertNonEmptyString(obj.packageSnapshotId, 'packageSnapshotId'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): ControlBackendSessionResult | null =>
      value === null ? null : ControlBackendSessionResultSchema.parse(value),
    handler: (
      ctx,
      p: { readonly packageSnapshotId: string }
    ): ControlBackendSessionResult | null => {
      const row = ctx.tx.get<WorkerBackendSessionRow>(
        `${workerBackendSessionSelectSql()} WHERE package_snapshot_id = ?`,
        p.packageSnapshotId
      );
      return row ? mapWorkerBackendSessionRow(row) : null;
    },
  },

  getHarnessAdapterId: {
    kind: 'read',
    op: 'execution.harness.get-adapter-id',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly harnessInstanceId: string } => {
      const obj = assertObject(payload, 'execution.harness.get-adapter-id');
      return {
        harnessInstanceId: assertNonEmptyString(obj.harnessInstanceId, 'harnessInstanceId'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): string | null =>
      value === null || typeof value === 'string' ? value : null,
    handler: (ctx, p: { readonly harnessInstanceId: string }): string | null => {
      const row = ctx.tx.get<{ readonly adapter_id: string }>(
        `SELECT adapter_id FROM harness_instance_records WHERE harness_instance_id = ?`,
        p.harnessInstanceId
      );
      return row?.adapter_id ?? null;
    },
  },

  listWorkspaceResidents: {
    kind: 'read',
    op: 'execution.residents.list-for-workspace',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown): { readonly workspaceId: string } => {
      const parsed = z.strictObject({ workspaceId: z.string().min(1) }).safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'execution.residents.list-for-workspace',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkspaceResidentWorker[] =>
      z.array(WorkspaceResidentWorkerSchema).parse(value),
    handler: (ctx, p: { readonly workspaceId: string }): WorkspaceResidentWorker[] => {
      // Core selects the generation in the same view, so no Worker of another one is reported.
      const selected = ctx.tx.get<{ readonly generation: number | null }>(
        'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?',
        p.workspaceId
      );
      if (!selected?.generation)
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Execution',
          check: 'execution.residents.list-for-workspace.generation',
          stage: 'handler',
        });
      // Without this view no NanoHost store was ever created, so no Worker exists.
      if (!ctx.ownerTx) return [];
      const rows = ctx.ownerTx.all<{
        readonly id: string | null;
        readonly agentId: string | null;
        readonly threadId: string | null;
        readonly turnId: string | null;
        readonly runId: string | null;
        readonly state: string | null;
        readonly occupied: number | null;
        readonly updatedAt: string | null;
        readonly environmentPackageSnapshotId: string | null;
      }>(
        `SELECT
           p.original_launch_ref AS id,
           p.agent_id AS agentId,
           p.thread_id AS threadId,
           p.turn_id AS turnId,
           p.run_occurrence_id AS runId,
           p.state AS state,
           p.turn_occupied AS occupied,
           w.package_snapshot_id AS environmentPackageSnapshotId,
           coalesce(h.updated_at, w.updated_at, c.committed_at) AS updatedAt
         FROM sandbox_participants p
         LEFT JOIN worker_backend_sessions w
           ON w.attempt_id = p.run_occurrence_id
          AND w.launch_id = p.original_launch_ref
          AND w.workspace_id = p.workspace_id
          AND w.thread_id = p.thread_id
          AND w.turn_id = p.turn_id
         LEFT JOIN harness_handles h
           ON h.harness_handle_id = p.harness_handle_id
          AND h.launch_id = p.original_launch_ref
         LEFT JOIN lifecycle_original_commits c
           ON c.original_key = 'sp-join:' || p.sandbox_incarnation || ':' || p.participant_id
         WHERE p.workspace_id = ?
           AND p.db_generation = ?
           AND p.state IN ('claimed', 'closing')
         ORDER BY p.thread_id ASC, p.original_launch_ref ASC`,
        p.workspaceId,
        selected.generation
      );
      const seenThreads = new Set<string>();
      const residents: WorkspaceResidentWorker[] = [];
      for (const row of rows) {
        const parsed = WorkspaceResidentWorkerSchema.safeParse(row);
        if (!parsed.success || seenThreads.has(parsed.data.threadId)) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Execution',
            check: 'execution.residents.list-for-workspace.unambiguous',
            stage: 'handler',
          });
        }
        seenThreads.add(parsed.data.threadId);
        residents.push(parsed.data);
      }
      return residents;
    },
  },

  readRecoveryCloseout: {
    kind: 'read',
    op: 'execution.backend-session.read-recovery-closeout',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (
      payload: unknown
    ): {
      readonly workspaceId: string;
      readonly candidates: readonly { readonly threadId: string; readonly turnId: string }[];
      readonly now: string;
    } => {
      const parsed = z
        .strictObject({
          workspaceId: z.string().min(1),
          candidates: z.array(
            z.strictObject({
              threadId: z.string().min(1),
              turnId: z.string().min(1),
            })
          ),
          now: z.string().min(1),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'execution.backend-session.read-recovery-closeout',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): Record<string, WorkerRecoveryCloseoutProof> =>
      z.record(z.string(), WorkerRecoveryCloseoutProofSchema).parse(value),
    handler: (
      ctx,
      p: {
        readonly workspaceId: string;
        readonly candidates: readonly { readonly threadId: string; readonly turnId: string }[];
        readonly now: string;
      }
    ): Record<string, WorkerRecoveryCloseoutProof> => {
      const results: Record<string, WorkerRecoveryCloseoutProof> = {};
      for (const candidate of p.candidates) {
        // Without this view no NanoHost store was ever created, so nothing proves the end of a Turn.
        results[candidate.turnId] = ctx.ownerTx
          ? evaluateWorkerRecoveryCloseoutInTx(ctx.ownerTx, ctx.tx, {
              workspaceId: p.workspaceId,
              threadId: candidate.threadId,
              turnId: candidate.turnId,
              now: p.now,
            })
          : { status: 'recovery-required' };
      }
      return results;
    },
  },

  mutate: {
    kind: 'write',
    op: 'execution.backend-session.mutate',
    families: ['nanohost'],
    validateInput: (payload: unknown): ControlBackendSessionInput => {
      const parsed = ControlBackendSessionInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'execution.backend-session.mutate',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): ControlBackendSessionResult =>
      ControlBackendSessionResultSchema.parse(value),
    answer: {
      requested: (_ctx, input: ControlBackendSessionInput) =>
        input.kind === 'materializing'
          ? (input.attemptId ?? input.identity.packageSnapshotId)
          : input.attemptId,
      key: (record: ControlBackendSessionResult) => record.attemptId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: ControlBackendSessionInput): ControlBackendSessionResult => {
      try {
        return mutateBackendSessionInTx(ctx.tx, ctx.readTx, input, ctx.now);
      } catch (error) {
        if (error instanceof StorageOperationRefusalError) throw error;
        if (error instanceof BackendSessionRefusal) {
          refuseBackendSession('backend-session-refusal');
        }
        throw error;
      }
    },
  },
});

/** Sealed operation tokens for worker backend-session storage. */
export const workerBackendSessionStorageOps = workerBackendSessionStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Reads one NanoHost backend session by attempt ID off-Main. */
export async function readWorkerBackendSessionOffMain(
  dataRoot: string,
  attemptId: string
): Promise<ControlBackendSessionResult | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerBackendSessionStorageOps.get,
    { attemptId }
  );
}

/** Lists NanoHost backend sessions for one Workspace's requested Turn IDs off-Main. */
export async function listWorkspaceTurnBackendSessionsOffMain(
  dataRoot: string,
  workspaceId: string,
  turnIds: readonly string[]
): Promise<ControlBackendSessionResult[]> {
  if (turnIds.length === 0) return [];
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerBackendSessionStorageOps.listForTurns,
    { workspaceId, turnIds: [...new Set(turnIds)] }
  );
}

/** Lists all NanoHost backend sessions in stable attempt order off-Main. */
export async function listWorkerBackendSessionsOffMain(
  dataRoot: string
): Promise<ControlBackendSessionResult[]> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerBackendSessionStorageOps.list,
    { scope: 'nanohost' }
  );
}

/** Reads the NanoHost backend session pinned to one package snapshot off-Main. */
export async function getWorkerBackendSessionByPackageOffMain(
  dataRoot: string,
  packageSnapshotId: string
): Promise<ControlBackendSessionResult | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerBackendSessionStorageOps.getByPackage,
    { packageSnapshotId }
  );
}

/** Reads the selected adapter kind for one Harness instance off-Main. */
export async function readHarnessAdapterIdOffMain(
  dataRoot: string,
  harnessInstanceId: string
): Promise<string | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerBackendSessionStorageOps.getHarnessAdapterId,
    { harnessInstanceId }
  );
}

/**
 * Lists the Workers that exist now for the selected database of one Workspace.
 *
 * The list is empty when no NanoHost store was ever created. A lost or damaged store and an ambiguous
 * inventory are refused.
 */
export async function listWorkspaceResidentWorkersOffMain(
  dataRoot: string,
  workspaceId: string,
  options?: { readonly signal?: AbortSignal | undefined }
): Promise<readonly WorkspaceResidentWorker[]> {
  return withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workerBackendSessionStorageOps.listWorkspaceResidents,
      { workspaceId },
      options
    )
  );
}

/** Evaluates authoritative NanoHost + Core backend closeout proofs for candidate Turns off-Main. */
export async function readWorkerRecoveryCloseoutOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly candidates: readonly { readonly threadId: string; readonly turnId: string }[];
    readonly now?: string | undefined;
  },
  options?: { readonly signal?: AbortSignal | undefined }
): Promise<Readonly<Record<string, WorkerRecoveryCloseoutProof>>> {
  const { workspaceId, candidates, now = new Date().toISOString() } = input;
  if (candidates.length === 0) return {};
  return withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workerBackendSessionStorageOps.readRecoveryCloseout,
      { workspaceId, candidates, now },
      options
    )
  );
}

/** Runs a Core read that also sees the NanoHost store. A lost or held store is unavailable. */
export async function withNanoHostStore<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open')
      throw new OperationError('operation_storage_unavailable', 'Storage is unavailable.', 503, {
        cause: error,
      });
    throw error;
  }
}

/** Executes one durable backend-session state transition off-Main. */
export async function mutateWorkerBackendSessionOffMain(
  dataRoot: string,
  input: ControlBackendSessionInput
): Promise<ControlBackendSessionResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    workerBackendSessionStorageOps.mutate,
    ControlBackendSessionInputSchema.parse(input)
  );
  return value;
}
