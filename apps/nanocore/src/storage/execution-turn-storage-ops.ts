import { randomUUID } from 'node:crypto';
import {
  type ActorRef,
  ActorRefSchema,
  allocateEntityId,
  NanoHostPhysicalEpochSchema,
  ReasoningEffortSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { workerInputId } from '../runtime/turn-command-operations.js';
import { carriesOutcomes } from '../runtime/worker-outcomes.js';
import {
  parseSchedulerWorkerStorageChoice,
  SchedulerCredentialRefSchema,
  schedulerAdmissionInputHash,
} from '../scheduler-records.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
} from './core-write-operation-table.js';
import {
  onlineHostSubject,
  type SandboxParticipantSubjectKey,
} from './lifecycle-bindings-execution.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from './lifecycle-commit-p03.js';
import { CORE_CALLER, parseStorageCaller, type StorageCaller } from './storage-caller.js';
import type { ApprovedStorageRefusalCode } from './storage-refusals.js';
import {
  isBusyRefusalAttemptRow,
  type StoredExecutionAttemptSelectionRow,
  selectEffectiveAttemptForTurnInTx,
  withNanoHostStore,
} from './worker-backend-session-storage-ops.js';

export {
  isBusyRefusalAttemptRow,
  type StoredExecutionAttemptSelectionRow,
  selectEffectiveAttemptForTurnInTx,
};

import { coreTarget, nanohostTarget, workspaceTarget } from './workspace-target.js';

const sha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const storeIdSchema = z.string().regex(/^[0-9a-f]{64}$/);

function refuseExecution(
  code: ApprovedStorageRefusalCode,
  check: string,
  stage: 'validate' | 'authorize' | 'load' | 'execute'
): never {
  throw new StorageOperationRefusalError(code, { owner: 'Execution', check, stage });
}

function authorizeCoreOnly(
  _ctx: unknown,
  input: { readonly caller: StorageCaller }
): StorageAuthorityDecision<StorageCaller> {
  return input.caller.kind === 'core'
    ? { allowed: true, grant: CORE_CALLER }
    : { allowed: false, refusal: 'forbidden' };
}

function parseInput<T>(schema: z.ZodType<T>, payload: unknown, check: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    refuseExecution('invalid_request', check, 'validate');
  }
  return parsed.data;
}

const ClaimTurnInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  queueEntryId: z.string().min(1),
  backendId: z.string().min(1),
  requestId: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  inputId: z.string().min(1),
  inputDigest: storeIdSchema,
  triggerActor: ActorRefSchema,
  requestedAgentId: z.string().min(1),
  profileRef: z.string().min(1).nullable().optional(),
  modelId: z.string().min(1).nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  workerStorageChoice: z.unknown().nullable().optional(),
  credentialRef: SchedulerCredentialRefSchema.nullable().optional(),
  serverAdminTokenId: z.string().min(1).nullable().optional(),
  attemptId: z.string().min(1),
  launchId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
});
type ClaimTurnInput = z.output<typeof ClaimTurnInputSchema>;

/** Durable claim result for one admitted Worker Turn. */
export interface WorkerTurnClaimResult {
  readonly status: 'claimed' | 'already-owned';
  readonly queueEntryId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
}

const UpdateAttemptInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('accept'),
    attemptId: z.string().min(1),
    bindingRef: z.string().min(1),
    operationId: z.string().min(1),
    deadline: z.string().min(1),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('closing'),
    attemptId: z.string().min(1),
    disposition: z.enum(['unknown']).optional(),
    terminalCause: z.string().min(1).nullable().optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('close'),
    attemptId: z.string().min(1),
    terminalCause: z.string().min(1).nullable().optional(),
    admissionStatus: z.enum(['admitted', 'denied', 'cancelled']).optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('close-cancelled-queued'),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    terminalCause: z.string().min(1).nullable().optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('close-unsubmitted-authority-denied'),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    queueEntryId: z.string().min(1),
    terminalCause: z.string().min(1).nullable().optional(),
    preserveReservationAsAdmitted: z.boolean().optional(),
  }),
]);
type UpdateAttemptInput = z.output<typeof UpdateAttemptInputSchema>;

/** Summary of one open or closing Scheduler execution attempt in `core.sqlite`. */
export interface OpenWorkerAttemptSummary {
  readonly attemptId: string;
  readonly queueEntryId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string | null;
  readonly inputRef: string | null;
  readonly bindingRef: string | null;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
  readonly operationId: string | null;
  readonly terminalCause: string | null;
  readonly requestId: string | null;
  readonly backendId: string;
  readonly requestedAgentId: string;
  readonly modelId: string | null;
  readonly workerStorageChoiceJson: string | null;
  readonly serverAdminTokenId: string | null;
  readonly credentialRefJson: string | null;
  readonly createdAt: string;
}

/** Which launch ran a Turn, with which package. */
export type EffectiveLaunch = Pick<StoredExecutionAttemptSelectionRow, 'launchId' | 'inputRef'>;

const EffectiveLaunchInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
});

const FindAdmissionForWorkerInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
});
type FindAdmissionForWorkerInput = z.output<typeof FindAdmissionForWorkerInputSchema>;

const SandboxLifecycleInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('sandbox-ready'),
    sandboxRuntimeId: z.string().min(1),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    receiptStoreId: storeIdSchema,
    createRequestId: z.string().min(1),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('join-participant'),
    sandboxRuntimeId: z.string().min(1),
    sandboxBindingRef: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    attemptId: z.string().min(1),
    launchId: z.string().min(1),
    agentId: z.string().min(1),
    principalId: z.string().min(1),
    adapterId: z.string().min(1),
    adapterVersion: z.string().min(1),
    runtimeFamily: z.string().min(1),
    imageDigest: sha256Schema,
    storageRef: z.string().min(1),
    attachmentGeneration: z.number().int().positive(),
    workSlotRef: z.string().min(1),
    harnessInstanceId: z.string().min(1),
    harnessHandleId: z.string().min(1),
    participantId: z.string().min(1),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('begin-stop'),
    sandboxRuntimeId: z.string().min(1),
    stopRequestId: z.string().min(1),
    stopDeadlineAt: z.string().min(1),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('complete-stop'),
    sandboxRuntimeId: z.string().min(1),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    receiptStoreId: storeIdSchema,
    workspaceCleanupVerified: z.literal(true),
    workspaceCleanupProof: z
      .discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('no-participant-launched') }),
        z.strictObject({
          kind: z.literal('collection-committed'),
          collectionId: z.string().min(1),
          storageRef: z.string().min(1),
          workSlot: z.string().min(1),
        }),
      ])
      .optional(),
    stopProof: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('exact-stop'),
        stopRequestId: z.string().min(1),
      }),
      z.strictObject({
        kind: z.literal('never-admitted'),
      }),
    ]),
  }),
]);
type SandboxLifecycleInput = z.output<typeof SandboxLifecycleInputSchema>;

/** Summary of one non-Stopped Sandbox record in `nanohost.sqlite`. */
export interface OpenExecutionSandboxSummary {
  readonly sandboxRuntimeId: string;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly imageDigest: string;
  readonly lifecycleState: string;
  readonly stopRequestId: string | null;
  readonly storageRef: string | null;
  readonly storageState: string | null;
  readonly storageRevision: number | null;
  readonly attachmentGeneration: number | null;
  readonly workSlotRef: string | null;
  readonly scopeDigest: string | null;
  readonly attemptId: string | null;
  readonly backendSessionId: string | null;
  readonly packageSnapshotId: string | null;
  readonly backendState: string | null;
  readonly workspaceHandoffState: string | null;
  readonly turnId: string | null;
  readonly workspaceId: string | null;
  readonly threadId: string | null;
  readonly launchId: string | null;
  readonly participantCount: number;
  readonly activeParticipantCount: number;
  readonly attemptPhase: 'open' | 'closing' | 'closed' | null;
  readonly attemptDisposition: 'not_accepted' | 'accepted' | 'unknown' | null;
}

const ListUnfinishedWorkerTurnsInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
});
type ListUnfinishedWorkerTurnsInput = z.output<typeof ListUnfinishedWorkerTurnsInputSchema>;

/** Unfinished Worker Turn discovered during boot recovery in one Workspace. */
export interface UnfinishedWorkerTurnRow {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly status: 'Queued' | 'Running' | 'Cancelling';
  readonly agentId: string | null;
  readonly triggerActor: ActorRef;
  readonly createdAt: string;
}

interface SandboxRow {
  readonly sandboxRuntimeId: string;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly createRequestId: string | null;
  readonly stopRequestId: string | null;
  readonly lifecycleState: string;
  readonly membershipRevision: number;
}

function verifyDesiredSandboxExactStopProofInTx(
  tx: StorageReadTx,
  sandbox: SandboxRow,
  input: Extract<SandboxLifecycleInput, { readonly kind: 'complete-stop' }>
): void {
  const desired = tx.get<{
    readonly want: string;
    readonly originEpochId: string | null;
    readonly specJson: string;
    readonly lastStatusJson: string | null;
    readonly settlementMetaJson: string | null;
  }>(
    `SELECT want,
            origin_epoch_id AS originEpochId,
            spec_json AS specJson,
            last_status_json AS lastStatusJson,
            settlement_meta_json AS settlementMetaJson
     FROM host_desired_objects
     WHERE target_id = ? AND object_id = ? AND kind = 'sandbox'`,
    sandbox.runtimeTargetId,
    sandbox.sandboxRuntimeId
  );
  if (input.stopProof.kind === 'never-admitted') {
    if (desired !== undefined || sandbox.lifecycleState !== 'allocating') {
      refuseExecution(
        'worker_storage_fenced',
        'sandbox-complete-stop-admitted-requires-proof',
        'execute'
      );
    }
    return;
  }
  if (
    !desired ||
    (desired.want !== 'absent' && desired.want !== 'forget') ||
    desired.originEpochId !== sandbox.originPhysicalEpoch
  ) {
    refuseExecution(
      'worker_storage_fenced',
      'sandbox-complete-stop-missing-desired-stop',
      'execute'
    );
  }
  if (sandbox.stopRequestId !== null && sandbox.stopRequestId !== input.stopProof.stopRequestId) {
    refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-request-mismatch', 'execute');
  }
  try {
    const spec = JSON.parse(desired.specJson) as { readonly deleteRequestId?: unknown };
    if (
      typeof spec.deleteRequestId === 'string' &&
      spec.deleteRequestId !== input.stopProof.stopRequestId
    ) {
      refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-spec-mismatch', 'execute');
    }
  } catch {
    refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-spec-invalid', 'execute');
  }

  const matchesExactStopProof = (proof: unknown): boolean => {
    if (!proof || typeof proof !== 'object') return false;
    const p = proof as Record<string, unknown>;
    return (
      p.kind === 'exact_stop' &&
      p.originPhysicalEpoch === sandbox.originPhysicalEpoch &&
      p.observingPhysicalEpoch === input.physicalEpoch &&
      p.incarnationId === sandbox.sandboxRuntimeId &&
      p.sandboxId === sandbox.sandboxRuntimeId
    );
  };

  let proved = false;
  if (desired.lastStatusJson) {
    try {
      const status = JSON.parse(desired.lastStatusJson) as {
        readonly phase?: unknown;
        readonly proof?: unknown;
      };
      if (status.phase === 'absent' && matchesExactStopProof(status.proof)) {
        proved = true;
      }
    } catch {
      // Fall through to check retainedExactStopProof.
    }
  }
  if (!proved && desired.settlementMetaJson) {
    try {
      const meta = JSON.parse(desired.settlementMetaJson) as {
        readonly retainedExactStopProof?: unknown;
      };
      if (matchesExactStopProof(meta.retainedExactStopProof)) {
        proved = true;
      }
    } catch {
      // Remain unproved.
    }
  }
  if (!proved) {
    refuseExecution(
      'worker_storage_fenced',
      'sandbox-complete-stop-no-exact-stop-proof',
      'execute'
    );
  }
}

interface ParticipantRow {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly sandboxId: string;
  readonly sandboxIncarnation: string;
  readonly participantId: string;
  readonly state: 'claimed' | 'closing' | 'disposed';
  readonly harnessSequence: number;
}

interface VolumeAttachmentRow {
  readonly storageRef: string;
  readonly revision: number;
  readonly attachmentGeneration: number;
  readonly state: string;
  readonly currentWorkSlotRef: string | null;
  readonly currentSandboxBindingRef: string | null;
}

function readSandboxRow(tx: StorageReadTx, sandboxRuntimeId: string): SandboxRow | null {
  return (
    tx.get<SandboxRow>(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId,
              runtime_target_id AS runtimeTargetId,
              origin_physical_epoch AS originPhysicalEpoch,
              sandbox_binding_ref AS sandboxBindingRef,
              create_request_id AS createRequestId,
              stop_request_id AS stopRequestId,
              lifecycle_state AS lifecycleState,
              membership_revision AS membershipRevision
       FROM sandbox_runtime_records
       WHERE sandbox_runtime_id = ?`,
      sandboxRuntimeId
    ) ?? null
  );
}

function readOpenParticipantsForSandbox(
  tx: StorageReadTx,
  sandboxRuntimeId: string
): readonly ParticipantRow[] {
  return tx.all<ParticipantRow>(
    `SELECT workspace_id AS workspaceId,
            db_generation AS dbGeneration,
            sandbox_id AS sandboxId,
            sandbox_incarnation AS sandboxIncarnation,
            participant_id AS participantId,
            state,
            harness_sequence AS harnessSequence
     FROM sandbox_participants
     WHERE sandbox_incarnation = ? AND state <> 'disposed'
     ORDER BY participant_id ASC`,
    sandboxRuntimeId
  );
}

function participantSubjectKey(row: ParticipantRow): SandboxParticipantSubjectKey {
  return {
    workspaceId: row.workspaceId,
    dbGeneration: row.dbGeneration,
    sandboxId: row.sandboxId,
    sandboxIncarnation: row.sandboxIncarnation,
    participantId: row.participantId,
  };
}

function readAttachedVolumeForSandbox(
  tx: StorageReadTx,
  sandboxBindingRef: string
): VolumeAttachmentRow | null {
  return (
    tx.get<VolumeAttachmentRow>(
      `SELECT storage_ref AS storageRef,
              revision,
              attachment_generation AS attachmentGeneration,
              state,
              current_work_slot_ref AS currentWorkSlotRef,
              current_sandbox_binding_ref AS currentSandboxBindingRef
       FROM worker_storage_bindings
       WHERE current_sandbox_binding_ref = ?
       LIMIT 1`,
      sandboxBindingRef
    ) ?? null
  );
}

function readWorkspaceDbGeneration(coreTx: StorageReadTx | undefined, workspaceId: string): number {
  if (!coreTx) {
    refuseExecution('recovery_required', 'sandbox-join-core-view', 'load');
  }
  const row = coreTx.get<{ readonly generation: number }>(
    `SELECT active_db_generation AS generation
     FROM workspace_registry
     WHERE workspace_id = ?`,
    workspaceId
  );
  if (!row || !Number.isSafeInteger(row.generation) || row.generation < 1) {
    refuseExecution('recovery_required', 'sandbox-join-workspace-generation', 'load');
  }
  return row.generation;
}

/** Sealed Execution storage operations for Turn claims, Attempts, Sandbox lifecycle, and boot recovery. */
export const executionTurnStorageOperations = defineOwnerStorageOperations('Execution', {
  claimTurn: {
    kind: 'write',
    op: 'execution.turn.claim',
    families: ['core'],
    validateInput: (payload: unknown): ClaimTurnInput =>
      parseInput(ClaimTurnInputSchema, payload, 'execution.turn.claim'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): WorkerTurnClaimResult => value as WorkerTurnClaimResult,
    answer: {
      requested: (_ctx, input: ClaimTurnInput) => input.turnId,
      key: (_value: WorkerTurnClaimResult, input: ClaimTurnInput) => input.turnId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: ClaimTurnInput): WorkerTurnClaimResult => {
      const normalizedStorageChoice =
        input.workerStorageChoice && typeof input.workerStorageChoice === 'object'
          ? {
              goalId: null,
              taskId: null,
              ...(input.workerStorageChoice as Record<string, unknown>),
            }
          : null;
      const storageChoice = normalizedStorageChoice
        ? parseSchedulerWorkerStorageChoice(normalizedStorageChoice)
        : null;
      const inputHash = schedulerAdmissionInputHash({
        queueEntryId: input.queueEntryId,
        backendId: input.backendId,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turnId,
        requestId: input.requestId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
          inputId: input.inputId,
          digest: input.inputDigest,
        },
        requestedAgentId: input.requestedAgentId,
        profileRef: input.profileRef ?? null,
        modelId: input.modelId ?? null,
        ...(input.reasoningEffort != null ? { reasoningEffort: input.reasoningEffort } : {}),
        workerStorageChoice: storageChoice,
        triggerActor: input.triggerActor,
        serverAdminTokenId: input.serverAdminTokenId ?? null,
        credentialRef: input.credentialRef ?? null,
      });
      const existingAdmission = ctx.readTx.get<{
        readonly queueEntryId: string;
        readonly requestId: string | null;
        readonly inputHash: string;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly status: string;
      }>(
        `SELECT queue_entry_id AS queueEntryId,
                request_id AS requestId,
                input_hash AS inputHash,
                workspace_id AS workspaceId,
                thread_id AS threadId,
                status
         FROM scheduler_admission_entries
         WHERE turn_id = ?
         ORDER BY enqueued_at ASC, queue_entry_id ASC
         LIMIT 1`,
        input.turnId
      );
      if (existingAdmission) {
        if (
          existingAdmission.requestId !== input.requestId ||
          existingAdmission.inputHash !== inputHash ||
          existingAdmission.workspaceId !== input.workspaceId ||
          existingAdmission.threadId !== input.threadId ||
          (input.triggerActor.kind === 'automation' &&
            existingAdmission.queueEntryId !== input.queueEntryId)
        ) {
          refuseExecution('recovery_required', 'turn-claim-conflict', 'execute');
        }
        const selected = selectEffectiveAttemptForTurnInTx(ctx.readTx, {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
        });
        const existingAttempt = selected.effectiveAttempt;
        if (existingAttempt && existingAttempt.queueEntryId === existingAdmission.queueEntryId) {
          if (!existingAttempt.launchId || !existingAttempt.inputRef) {
            refuseExecution('recovery_required', 'turn-claim-attempt-missing', 'execute');
          }
          return {
            status: 'already-owned',
            queueEntryId: existingAdmission.queueEntryId,
            attemptId: existingAttempt.attemptId,
            launchId: existingAttempt.launchId,
            packageSnapshotId: existingAttempt.inputRef,
            phase: existingAttempt.phase,
            disposition: existingAttempt.disposition,
          };
        }
        if (input.triggerActor.kind === 'automation' && existingAdmission.status === 'queued') {
          const conflictingLive = ctx.readTx.get(
            `SELECT 1
             FROM scheduler_execution_attempts
             WHERE phase <> 'closed'
               AND (turn_id = ? OR (workspace_id = ? AND thread_id = ?))
             LIMIT 1`,
            input.turnId,
            input.workspaceId,
            input.threadId
          );
          if (conflictingLive !== undefined) {
            refuseExecution('recovery_required', 'turn-claim-live-attempt', 'execute');
          }
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'admitted'
             WHERE queue_entry_id = ? AND status = 'queued'`,
            existingAdmission.queueEntryId
          );
          ctx.tx.run(
            `INSERT INTO scheduler_execution_attempts (
               schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
               launch_id, input_ref, binding_ref, phase, disposition, operation_id,
               deadline, terminal_cause, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', 'not_accepted', NULL, NULL, NULL, ?)`,
            writeRetainedV1({}).schemaVersion,
            input.attemptId,
            existingAdmission.queueEntryId,
            input.workspaceId,
            input.threadId,
            input.turnId,
            input.launchId,
            input.packageSnapshotId,
            ctx.now
          );
          return {
            status: 'claimed',
            queueEntryId: existingAdmission.queueEntryId,
            attemptId: input.attemptId,
            launchId: input.launchId,
            packageSnapshotId: input.packageSnapshotId,
            phase: 'open',
            disposition: 'not_accepted',
          };
        }
        refuseExecution('recovery_required', 'turn-claim-attempt-missing', 'execute');
      }

      const conflictingLiveAttempt = ctx.readTx.get(
        `SELECT 1
         FROM scheduler_execution_attempts
         WHERE phase <> 'closed'
           AND (turn_id = ? OR (workspace_id = ? AND thread_id = ?))
         LIMIT 1`,
        input.turnId,
        input.workspaceId,
        input.threadId
      );
      if (conflictingLiveAttempt !== undefined) {
        refuseExecution('recovery_required', 'turn-claim-live-attempt', 'execute');
      }

      ctx.tx.run(
        `INSERT INTO scheduler_admission_entries (
           queue_entry_id, backend_id, input_hash, request_id, workspace_id, thread_id, turn_id,
           input_id, input_digest,
           worker_storage_choice_json, requested_agent_id, profile_ref, model_id, reasoning_effort,
           enqueued_at, status, denial_reason, trigger_actor_json,
           server_admin_token_id, credential_ref_json, workspace_cwd, workspace_roots_json, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admitted', NULL, ?, ?, ?, NULL, '[]', ?)`,
        input.queueEntryId,
        input.backendId,
        inputHash,
        input.requestId,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.inputId,
        input.inputDigest,
        storageChoice ? JSON.stringify(storageChoice) : null,
        input.requestedAgentId,
        input.profileRef ?? null,
        input.modelId ?? null,
        input.reasoningEffort ?? null,
        ctx.now,
        JSON.stringify(input.triggerActor),
        input.serverAdminTokenId ?? null,
        input.credentialRef ? JSON.stringify(input.credentialRef) : null,
        writeRetainedV1({}).schemaVersion
      );
      ctx.tx.run(
        `INSERT INTO scheduler_execution_attempts (
           schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
           launch_id, input_ref, binding_ref, phase, disposition, operation_id,
           deadline, terminal_cause, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', 'not_accepted', NULL, NULL, NULL, ?)`,
        writeRetainedV1({}).schemaVersion,
        input.attemptId,
        input.queueEntryId,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.launchId,
        input.packageSnapshotId,
        ctx.now
      );
      return {
        status: 'claimed',
        queueEntryId: input.queueEntryId,
        attemptId: input.attemptId,
        launchId: input.launchId,
        packageSnapshotId: input.packageSnapshotId,
        phase: 'open',
        disposition: 'not_accepted',
      };
    },
  },

  updateAttempt: {
    kind: 'write',
    op: 'execution.turn.attempt-update',
    families: ['core'],
    readsOwnerOf: (input: UpdateAttemptInput) =>
      input.kind === 'close-unsubmitted-authority-denied' ? ({ scope: 'nanohost' } as const) : null,
    validateInput: (payload: unknown): UpdateAttemptInput =>
      parseInput(UpdateAttemptInputSchema, payload, 'execution.turn.attempt-update'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) =>
      value as { readonly attemptId: string; readonly phase: string },
    answer: {
      requested: (_ctx, input: UpdateAttemptInput) =>
        input.kind === 'close-cancelled-queued' ||
        input.kind === 'close-unsubmitted-authority-denied'
          ? input.turnId
          : input.attemptId,
      key: (value: { readonly attemptId: string }) => value.attemptId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: UpdateAttemptInput) => {
      if (input.kind === 'close-unsubmitted-authority-denied') {
        const participantCount = ctx.ownerTx
          ? (ctx.ownerTx.get<{ readonly count: number }>(
              `SELECT COUNT(*) AS count
               FROM sandbox_participants
               WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`,
              input.workspaceId,
              input.threadId,
              input.turnId
            )?.count ?? 0)
          : 0;
        if (participantCount > 0) {
          return { attemptId: input.turnId, phase: 'effect-possible' };
        }
        const sessionCount = ctx.ownerTx
          ? (ctx.ownerTx.get<{ readonly count: number }>(
              `SELECT COUNT(*) AS count
               FROM worker_backend_sessions
               WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`,
              input.workspaceId,
              input.threadId,
              input.turnId
            )?.count ?? 0)
          : 0;
        if (sessionCount > 0) {
          return { attemptId: input.turnId, phase: 'effect-possible' };
        }
        const effectPossibleAttempt = ctx.readTx.get<{ readonly count: number }>(
          `SELECT COUNT(*) AS count
           FROM scheduler_execution_attempts
           WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
             AND (disposition <> 'not_accepted' OR phase = 'closing')`,
          input.workspaceId,
          input.threadId,
          input.turnId
        );
        if ((effectPossibleAttempt?.count ?? 0) > 0) {
          return { attemptId: input.turnId, phase: 'effect-possible' };
        }
        const selected = selectEffectiveAttemptForTurnInTx(ctx.readTx, {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
        });
        const attempt = selected.effectiveAttempt;
        if (attempt && attempt.phase === 'open' && attempt.disposition === 'not_accepted') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET phase = 'closed',
                 terminal_cause = COALESCE(terminal_cause, ?)
             WHERE attempt_id = ? AND phase = 'open' AND disposition = 'not_accepted'`,
            input.terminalCause ?? 'authority_denied',
            attempt.attemptId
          );
        }
        if (input.preserveReservationAsAdmitted) {
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'admitted', denial_reason = NULL
             WHERE queue_entry_id = ? AND workspace_id = ? AND status = 'queued'`,
            input.queueEntryId,
            input.workspaceId
          );
        } else {
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'cancelled', denial_reason = NULL
             WHERE queue_entry_id = ? AND workspace_id = ? AND status = 'queued'`,
            input.queueEntryId,
            input.workspaceId
          );
        }
        return { attemptId: input.turnId, phase: 'closed' };
      }
      if (input.kind === 'close-cancelled-queued') {
        const selected = selectEffectiveAttemptForTurnInTx(ctx.readTx, {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
        });
        const attempt = selected.effectiveAttempt;
        if (attempt && attempt.phase === 'open' && attempt.disposition === 'not_accepted') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET phase = 'closed',
                 terminal_cause = COALESCE(terminal_cause, ?)
             WHERE attempt_id = ? AND phase = 'open' AND disposition = 'not_accepted'`,
            input.terminalCause ?? 'cancelled_before_launch',
            attempt.attemptId
          );
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'cancelled'
             WHERE queue_entry_id = ? AND status IN ('queued', 'admitted')`,
            attempt.queueEntryId
          );
          return { attemptId: input.turnId, phase: 'closed' };
        }
        ctx.tx.run(
          `UPDATE scheduler_admission_entries
           SET status = 'cancelled'
           WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND status = 'queued'`,
          input.workspaceId,
          input.threadId,
          input.turnId
        );
        return { attemptId: input.turnId, phase: attempt?.phase ?? 'closed' };
      }
      const current = ctx.readTx.get<{
        readonly queueEntryId: string;
        readonly phase: string;
      }>(
        `SELECT queue_entry_id AS queueEntryId, phase
         FROM scheduler_execution_attempts
         WHERE attempt_id = ?`,
        input.attemptId
      );
      if (!current) {
        refuseExecution('not_found', 'attempt-missing', 'load');
      }
      if (input.kind === 'accept') {
        if (current.phase === 'open') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET disposition = 'accepted',
                 binding_ref = ?,
                 operation_id = ?,
                 deadline = ?
             WHERE attempt_id = ? AND phase = 'open'`,
            input.bindingRef,
            input.operationId,
            input.deadline,
            input.attemptId
          );
        }
        return { attemptId: input.attemptId, phase: current.phase };
      }
      if (input.kind === 'closing') {
        if (current.phase !== 'closed') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET phase = 'closing',
                 disposition = COALESCE(?, disposition),
                 terminal_cause = COALESCE(terminal_cause, ?)
             WHERE attempt_id = ? AND phase <> 'closed'`,
            input.disposition ?? null,
            input.terminalCause ?? null,
            input.attemptId
          );
          return { attemptId: input.attemptId, phase: 'closing' };
        }
        return { attemptId: input.attemptId, phase: 'closed' };
      }
      if (current.phase !== 'closed') {
        ctx.tx.run(
          `UPDATE scheduler_execution_attempts
           SET phase = 'closed',
               terminal_cause = COALESCE(terminal_cause, ?)
           WHERE attempt_id = ? AND phase <> 'closed'`,
          input.terminalCause ?? null,
          input.attemptId
        );
      }
      if (input.admissionStatus) {
        ctx.tx.run(
          `UPDATE scheduler_admission_entries
           SET status = ?
           WHERE queue_entry_id = ?`,
          input.admissionStatus,
          current.queueEntryId
        );
      }
      return { attemptId: input.attemptId, phase: 'closed' };
    },
  },

  listOpenAttempts: {
    kind: 'read',
    op: 'execution.turn.list-open-attempts',
    families: ['core'],
    validateInput: (payload: unknown): { readonly caller: StorageCaller } =>
      parseInput(
        z.strictObject({ caller: z.unknown().transform(parseStorageCaller) }),
        payload,
        'execution.turn.list-open-attempts'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly OpenWorkerAttemptSummary[],
    handler: (ctx): readonly OpenWorkerAttemptSummary[] =>
      ctx.tx.all<OpenWorkerAttemptSummary>(
        `SELECT a.attempt_id AS attemptId,
                a.queue_entry_id AS queueEntryId,
                a.workspace_id AS workspaceId,
                a.thread_id AS threadId,
                a.turn_id AS turnId,
                a.launch_id AS launchId,
                a.input_ref AS inputRef,
                a.binding_ref AS bindingRef,
                a.phase,
                a.disposition,
                a.operation_id AS operationId,
                a.terminal_cause AS terminalCause,
                e.request_id AS requestId,
                e.backend_id AS backendId,
                e.requested_agent_id AS requestedAgentId,
                e.model_id AS modelId,
                e.worker_storage_choice_json AS workerStorageChoiceJson,
                e.server_admin_token_id AS serverAdminTokenId,
                e.credential_ref_json AS credentialRefJson,
                a.created_at AS createdAt
         FROM scheduler_execution_attempts a
         JOIN scheduler_admission_entries e ON e.queue_entry_id = a.queue_entry_id
         WHERE a.phase <> 'closed'
         ORDER BY a.created_at ASC, a.attempt_id ASC`
      ),
  },

  /** The launch that ran a Turn, also after its cleanup closed the attempt. */
  effectiveLaunch: {
    kind: 'read',
    op: 'execution.turn.effective-launch',
    families: ['core'],
    validateInput: (payload: unknown) =>
      parseInput(EffectiveLaunchInputSchema, payload, 'execution.turn.effective-launch'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as EffectiveLaunch | null,
    handler: (ctx, turn: z.output<typeof EffectiveLaunchInputSchema>): EffectiveLaunch | null => {
      const { effectiveAttempt } = selectEffectiveAttemptForTurnInTx(ctx.tx, turn);
      if (!effectiveAttempt) return null;
      const { launchId, inputRef } = effectiveAttempt;
      return { launchId, inputRef };
    },
  },

  findAdmissionForWorker: {
    kind: 'read',
    op: 'execution.turn.find-admission-for-worker',
    families: ['core'],
    validateInput: (payload: unknown): FindAdmissionForWorkerInput =>
      parseInput(
        FindAdmissionForWorkerInputSchema,
        payload,
        'execution.turn.find-admission-for-worker'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as SchedulerAdmissionAuthorityRecord | null,
    handler: (
      ctx,
      input: FindAdmissionForWorkerInput
    ): SchedulerAdmissionAuthorityRecord | null => {
      const row = ctx.tx.get<{
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly triggerActorJson: string;
        readonly serverAdminTokenId: string | null;
        readonly credentialRefJson: string | null;
      }>(
        `SELECT e.workspace_id AS workspaceId,
                e.thread_id AS threadId,
                e.turn_id AS turnId,
                e.trigger_actor_json AS triggerActorJson,
                e.server_admin_token_id AS serverAdminTokenId,
                e.credential_ref_json AS credentialRefJson
         FROM scheduler_execution_attempts a
         JOIN scheduler_admission_entries e ON e.queue_entry_id = a.queue_entry_id
         WHERE a.workspace_id = ?
           AND a.thread_id = ?
           AND a.turn_id = ?
           AND a.launch_id = ?
           AND a.input_ref = ?
           AND a.phase = 'open'
           AND a.disposition = 'accepted'
         LIMIT 1`,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.launchId,
        input.packageSnapshotId
      );
      if (!row) return null;
      const triggerActor = ActorRefSchema.safeParse(JSON.parse(row.triggerActorJson));
      if (!triggerActor.success) return null;
      const credentialRef = row.credentialRefJson
        ? SchedulerCredentialRefSchema.parse(JSON.parse(row.credentialRefJson))
        : null;
      return {
        workspaceId: row.workspaceId,
        threadId: row.threadId,
        turnId: row.turnId,
        triggerActor: triggerActor.data,
        serverAdminTokenId: row.serverAdminTokenId,
        credentialRef,
      };
    },
  },

  sandboxLifecycle: {
    kind: 'write',
    op: 'execution.sandbox.lifecycle',
    families: ['nanohost'],
    readsCore: true,
    lifecycleObjects: ['Sandbox', 'SandboxParticipant', 'Volume'],
    validateInput: (payload: unknown): SandboxLifecycleInput =>
      parseInput(SandboxLifecycleInputSchema, payload, 'execution.sandbox.lifecycle'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    effects: (ctx, input: SandboxLifecycleInput): LifecycleEffect[] => {
      const sandbox = readSandboxRow(ctx.tx, input.sandboxRuntimeId);
      if (!sandbox) return [];
      if (input.kind === 'sandbox-ready') {
        if (sandbox.lifecycleState === 'open') {
          return [
            {
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: ['Ready', 'InUse'],
              optional: true,
            },
          ];
        }
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            endsIn: ['Ready'],
          },
        ];
      }
      if (input.kind === 'join-participant') {
        const dbGeneration = readWorkspaceDbGeneration(ctx.coreTx, input.workspaceId);
        const key: SandboxParticipantSubjectKey = {
          workspaceId: input.workspaceId,
          dbGeneration,
          sandboxId: input.sandboxRuntimeId,
          sandboxIncarnation: input.sandboxRuntimeId,
          participantId: input.participantId,
        };
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            endsIn: ['InUse'],
          },
          {
            object: 'SandboxParticipant',
            subjectKey: key,
            endsIn: ['Claimed'],
          },
        ];
      }
      if (input.kind === 'begin-stop') {
        if (sandbox.lifecycleState === 'stopped' || sandbox.lifecycleState === 'closing') {
          return [
            {
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: [sandbox.lifecycleState === 'stopped' ? 'Stopped' : 'Stopping'],
              optional: true,
            },
          ];
        }
        const participants = readOpenParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId);
        const effects: LifecycleEffect[] = participants
          .filter((p) => p.state === 'claimed')
          .map((p) => ({
            object: 'SandboxParticipant',
            subjectKey: participantSubjectKey(p),
            endsIn: ['Closing'],
          }));
        effects.push({
          object: 'Sandbox',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          endsIn: ['Stopping'],
        });
        return effects;
      }
      // complete-stop
      if (sandbox.lifecycleState === 'stopped') {
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            endsIn: ['Stopped'],
            optional: true,
          },
        ];
      }
      const participants = readOpenParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId);
      const effects: LifecycleEffect[] = participants.map((p) => ({
        object: 'SandboxParticipant',
        subjectKey: participantSubjectKey(p),
        endsIn: ['Disposed'],
      }));
      effects.push({
        object: 'Sandbox',
        subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
        endsIn: ['Stopped'],
      });
      const volume = readAttachedVolumeForSandbox(ctx.tx, sandbox.sandboxBindingRef);
      if (volume && volume.state === 'attached') {
        effects.push({
          object: 'Volume',
          subjectKey: { storageRef: volume.storageRef },
          endsIn: ['Ready'],
        });
      }
      return effects;
    },
    validateOutput: (value: unknown) =>
      value as { readonly sandboxRuntimeId: string; readonly lifecycleState: string },
    answer: {
      requested: (_ctx, input: SandboxLifecycleInput) => input.sandboxRuntimeId,
      key: (value: { readonly sandboxRuntimeId: string }) => value.sandboxRuntimeId,
      project: (tx, input: SandboxLifecycleInput) => {
        const row = readSandboxRow(tx, input.sandboxRuntimeId);
        return {
          sandboxRuntimeId: input.sandboxRuntimeId,
          lifecycleState: row?.lifecycleState ?? 'missing',
        };
      },
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: SandboxLifecycleInput): void => {
      const sandbox = readSandboxRow(ctx.readTx, input.sandboxRuntimeId);
      if (!sandbox) {
        refuseExecution('not_found', 'sandbox-missing', 'load');
      }
      if (input.kind === 'sandbox-ready') {
        if (sandbox.lifecycleState === 'open') return;
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId: 'S1',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: sandbox.membershipRevision,
          originalKey: `sbx-s1:${input.sandboxRuntimeId}:${input.createRequestId}`,
          evidence: {
            kind: 'sandbox-ready',
            sandboxRuntimeId: input.sandboxRuntimeId,
            physicalEpoch: input.physicalEpoch,
            receiptStoreId: input.receiptStoreId,
            createRequestId: input.createRequestId,
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { updatedAt: ctx.now },
          }),
        });
        return;
      }

      if (input.kind === 'join-participant') {
        const dbGeneration = readWorkspaceDbGeneration(ctx.coreTx, input.workspaceId);
        const key: SandboxParticipantSubjectKey = {
          workspaceId: input.workspaceId,
          dbGeneration,
          sandboxId: input.sandboxRuntimeId,
          sandboxIncarnation: input.sandboxRuntimeId,
          participantId: input.participantId,
        };
        const harnessCompatibilityKey = sha256CanonicalJson({
          adapterId: input.adapterId,
          adapterVersion: input.adapterVersion,
          runtimeFamily: input.runtimeFamily,
        });
        ctx.tx.run(
          `INSERT OR IGNORE INTO harness_instance_records (
             schema_version, harness_instance_id, sandbox_runtime_id, harness_binding_ref,
             harness_compatibility_key, runtime_family, adapter_id, adapter_version,
             protocol_version, capabilities_json, max_open_sessions, max_active_turns,
             open_session_count, active_turn_count, lifecycle_state, drain_state,
             next_sequence, operation_state, created_at, updated_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 1, '{}', 2, 1, 1, 1, 'ready', 'accepting', 1, 'idle', ?, ?)`,
          input.harnessInstanceId,
          input.sandboxRuntimeId,
          `hbind_${input.harnessInstanceId}`,
          harnessCompatibilityKey,
          input.runtimeFamily,
          input.adapterId,
          input.adapterVersion,
          ctx.now,
          ctx.now
        );
        ctx.tx.run(
          `INSERT OR IGNORE INTO harness_handles (
             schema_version, harness_handle_id, harness_instance_id, launch_id,
             workspace_id, thread_id, binding_compatibility_key, effective_setup_generation,
             native_handle_state, native_handle_digest, next_turn_sequence, cleanup_state,
             created_at, updated_at, image_digest
           ) VALUES (1, ?, ?, ?, ?, ?, ?, 1, 'pending', NULL, 1, 'clean', ?, ?, ?)`,
          input.harnessHandleId,
          input.harnessInstanceId,
          input.launchId,
          input.workspaceId,
          input.threadId,
          harnessCompatibilityKey,
          ctx.now,
          ctx.now,
          input.imageDigest
        );
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId: 'S4',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: sandbox.membershipRevision,
          originalKey: `sbx-s4:${input.sandboxRuntimeId}:${input.participantId}`,
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { updatedAt: ctx.now },
          }),
        });
        runObjectFactWrite(ctx.tx, {
          kind: 'create',
          object: 'SandboxParticipant',
          ownerModule: 'Execution',
          subjectKey: key,
          initialState: 'Claimed',
          originalKey: `sp-join:${input.sandboxRuntimeId}:${input.participantId}`,
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            data: {
              agentId: input.agentId,
              threadId: input.threadId,
              turnId: input.turnId,
              runOccurrenceId: input.attemptId,
              turnOccupied: true,
              taskId: null,
              goalId: null,
              principalId: input.principalId,
              role: 'worker',
              sharingGroup: `${input.workspaceId}:${input.threadId}`,
              exposureDigest: sha256CanonicalJson({ workspaceId: input.workspaceId }),
              exposureVersion: '1',
              physicalGroupId: input.storageRef,
              originalLaunchRef: input.launchId,
              launchSpecDigest: sha256CanonicalJson({
                launchId: input.launchId,
                turnId: input.turnId,
              }),
              originalPlacementRef: `worker_backend_sessions:${input.attemptId}`,
              attemptId: input.attemptId,
              volumeId: input.storageRef,
              volumeGeneration: input.attachmentGeneration,
              storageRef: input.storageRef,
              attachmentGeneration: input.attachmentGeneration,
              workSlotRef: input.workSlotRef,
              harnessHandleId: input.harnessHandleId,
              harnessInstanceId: input.harnessInstanceId,
              harnessSequence: 1,
            },
          }),
        });
        return;
      }

      if (input.kind === 'begin-stop') {
        if (sandbox.lifecycleState === 'stopped' || sandbox.lifecycleState === 'closing') return;
        const participants = readOpenParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId);
        for (const participant of participants) {
          if (participant.state !== 'claimed') continue;
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey: participantSubjectKey(participant),
            expectedVersion: participant.harnessSequence,
            originalKey: `sp-j1:${input.sandboxRuntimeId}:${participant.participantId}:${input.stopRequestId}`,
            evidence: {
              kind: 'participant-close',
              sandboxIncarnation: input.sandboxRuntimeId,
              participantId: participant.participantId,
              closeRef: input.stopRequestId,
            },
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: participant.harnessSequence + 1 },
            }),
          });
        }
        const edgeId =
          sandbox.lifecycleState === 'allocating' ? 'S2' : participants.length > 0 ? 'S7' : 'S6';
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId,
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: sandbox.membershipRevision,
          originalKey: `sbx-${edgeId.toLowerCase()}:${input.sandboxRuntimeId}:${input.stopRequestId}`,
          ...(edgeId === 'S2'
            ? {
                evidence: {
                  kind: 'sandbox-stop-intent' as const,
                  sandboxRuntimeId: input.sandboxRuntimeId,
                  physicalEpoch: sandbox.originPhysicalEpoch,
                },
              }
            : {}),
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: {
              stopRequestId: input.stopRequestId,
              stopDeadlineAt: input.stopDeadlineAt,
              ...(edgeId === 'S7' ? { wholeRetirementPinned: 1 as const } : {}),
              updatedAt: ctx.now,
            },
          }),
        });
        return;
      }

      // complete-stop: verify authentic physical stop proof in host_desired_objects + workspaceCleanupVerified
      // before atomically committing J2 (any open participants) -> S12/S13 (Sandbox Stopped) -> V2 (Volume Ready).
      if (sandbox.lifecycleState === 'stopped') return;
      const host = onlineHostSubject(ctx.readTx, sandbox.runtimeTargetId);
      if (
        !host ||
        host.physicalEpoch !== input.physicalEpoch ||
        host.receiptStoreId !== input.receiptStoreId
      ) {
        refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-host', 'execute');
      }
      const participants = readOpenParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId);
      if (input.stopProof.kind === 'never-admitted' && participants.length > 0) {
        refuseExecution(
          'worker_storage_fenced',
          'sandbox-complete-stop-has-participants',
          'execute'
        );
      }
      if (!ctx.coreTx) {
        refuseExecution('recovery_required', 'sandbox-complete-stop-core-view', 'load');
      }
      // Physical stop and Workspace data return are separate facts (A-STO-44, S12/S13/V2):
      // once a participant joined or an attempt was accepted/unknown, never release the Sandbox
      // or attached Volume without explicit committed Workspace collection proof.
      const totalParticipants =
        ctx.readTx.get<{ readonly count: number }>(
          `SELECT COUNT(*) AS count
           FROM sandbox_participants
           WHERE sandbox_incarnation = ?`,
          input.sandboxRuntimeId
        )?.count ?? 0;
      const backendRow = ctx.readTx.get<{ readonly attemptId: string }>(
        `SELECT attempt_id AS attemptId
         FROM worker_backend_sessions
         WHERE sandbox_binding_ref = ?
         LIMIT 1`,
        sandbox.sandboxBindingRef
      );
      const attemptRow = backendRow
        ? ctx.coreTx.get<{ readonly disposition: string }>(
            `SELECT disposition
             FROM scheduler_execution_attempts
             WHERE attempt_id = ?`,
            backendRow.attemptId
          )
        : undefined;
      const workerMayHaveRun =
        totalParticipants > 0 ||
        attemptRow?.disposition === 'accepted' ||
        attemptRow?.disposition === 'unknown';
      const attachedVolume = readAttachedVolumeForSandbox(ctx.readTx, sandbox.sandboxBindingRef);
      if (workerMayHaveRun) {
        const proof = input.workspaceCleanupProof;
        if (
          !proof ||
          proof.kind !== 'collection-committed' ||
          (attachedVolume &&
            (proof.storageRef !== attachedVolume.storageRef ||
              (attachedVolume.currentWorkSlotRef !== null &&
                proof.workSlot !== attachedVolume.currentWorkSlotRef)))
        ) {
          refuseExecution(
            'recovery_required',
            'sandbox-complete-stop-workspace-collection-unproved',
            'execute'
          );
        }
      }
      verifyDesiredSandboxExactStopProofInTx(ctx.coreTx, sandbox, input);
      for (const participant of participants) {
        let seq = participant.harnessSequence;
        if (participant.state === 'claimed') {
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey: participantSubjectKey(participant),
            expectedVersion: seq,
            originalKey: `sp-j1-stop:${input.sandboxRuntimeId}:${participant.participantId}`,
            evidence: {
              kind: 'participant-close',
              sandboxIncarnation: input.sandboxRuntimeId,
              participantId: participant.participantId,
              closeRef: `stop:${input.sandboxRuntimeId}`,
            },
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: seq + 1 },
            }),
          });
          seq += 1;
        }
        runLifecycleTransition(ctx.tx, {
          object: 'SandboxParticipant',
          ownerModule: 'Execution',
          edgeId: 'J2',
          subjectKey: participantSubjectKey(participant),
          expectedVersion: seq,
          originalKey: `sp-j2:${input.sandboxRuntimeId}:${participant.participantId}`,
          evidence: {
            kind: 'participant-dispose',
            sandboxIncarnation: input.sandboxRuntimeId,
            participantId: participant.participantId,
            workspaceCleanupVerified: input.workspaceCleanupVerified,
            proof: {
              kind: 'member-stopped',
              physicalEpoch: input.physicalEpoch,
              receiptStoreId: input.receiptStoreId,
            },
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { turnOccupied: false, harnessSequence: seq + 1 },
          }),
        });
      }
      const currentSandbox = readSandboxRow(ctx.readTx, input.sandboxRuntimeId)!;
      if (currentSandbox.lifecycleState === 'lost') {
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId: 'S13',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: currentSandbox.membershipRevision,
          originalKey: `sbx-s13:${input.sandboxRuntimeId}:${input.physicalEpoch}`,
          evidence: {
            kind: 'sandbox-lost-stopped',
            sandboxRuntimeId: input.sandboxRuntimeId,
            workspaceCleanupVerified: input.workspaceCleanupVerified,
            proof: {
              kind: 'same-epoch-exact',
              physicalEpoch: input.physicalEpoch,
              receiptStoreId: input.receiptStoreId,
            },
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { updatedAt: ctx.now },
          }),
        });
      } else {
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId: 'S12',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: currentSandbox.membershipRevision,
          originalKey: `sbx-s12:${input.sandboxRuntimeId}:${input.physicalEpoch}`,
          evidence: {
            kind: 'sandbox-stopped',
            sandboxRuntimeId: input.sandboxRuntimeId,
            physicalEpoch: input.physicalEpoch,
            receiptStoreId: input.receiptStoreId,
            workspaceCleanupVerified: input.workspaceCleanupVerified,
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { updatedAt: ctx.now },
          }),
        });
      }
      const volume = readAttachedVolumeForSandbox(ctx.readTx, currentSandbox.sandboxBindingRef);
      if (volume && volume.state === 'attached') {
        runLifecycleTransition(ctx.tx, {
          object: 'Volume',
          ownerModule: 'Execution',
          edgeId: 'V2',
          subjectKey: { storageRef: volume.storageRef },
          expectedVersion: volume.revision,
          originalKey: `vol-v2:${volume.storageRef}:${volume.revision}:${volume.attachmentGeneration}`,
          evidence: {
            kind: 'volume-detach',
            storageRef: volume.storageRef,
            physicalEpoch: input.physicalEpoch,
            receiptStoreId: input.receiptStoreId,
            attachmentGeneration: volume.attachmentGeneration,
            sandboxBindingRef: currentSandbox.sandboxBindingRef,
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: {
              writerHold: 0,
              currentWorkSlotRef: null,
              currentSandboxBindingRef: null,
              updatedAt: ctx.now,
            },
          }),
        });
      }
    },
  },

  listOpenSandboxes: {
    kind: 'read',
    op: 'execution.sandbox.list-open',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown): { readonly caller: StorageCaller } =>
      parseInput(
        z.strictObject({ caller: z.unknown().transform(parseStorageCaller) }),
        payload,
        'execution.sandbox.list-open'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly OpenExecutionSandboxSummary[],
    handler: (ctx): readonly OpenExecutionSandboxSummary[] => {
      // Without this view no NanoHost store was ever created, so no Sandbox exists.
      if (!ctx.ownerTx) return [];
      const rows = ctx.ownerTx.all<
        Omit<OpenExecutionSandboxSummary, 'attemptPhase' | 'attemptDisposition'>
      >(
        `SELECT s.sandbox_runtime_id AS sandboxRuntimeId,
                s.runtime_target_id AS runtimeTargetId,
                s.origin_physical_epoch AS originPhysicalEpoch,
                s.sandbox_binding_ref AS sandboxBindingRef,
                s.sandbox_integration_binding_ref AS sandboxIntegrationBindingRef,
                s.image_digest AS imageDigest,
                s.lifecycle_state AS lifecycleState,
                s.stop_request_id AS stopRequestId,
                v.storage_ref AS storageRef,
                v.state AS storageState,
                v.revision AS storageRevision,
                v.attachment_generation AS attachmentGeneration,
                COALESCE(
                  v.current_work_slot_ref,
                  (SELECT p.work_slot_ref FROM sandbox_participants p
                   WHERE p.sandbox_incarnation = s.sandbox_runtime_id LIMIT 1)
                ) AS workSlotRef,
                v.scope_digest AS scopeDigest,
                b.attempt_id AS attemptId,
                b.backend_session_id AS backendSessionId,
                b.package_snapshot_id AS packageSnapshotId,
                b.state AS backendState,
                b.workspace_handoff_state AS workspaceHandoffState,
                b.turn_id AS turnId,
                b.workspace_id AS workspaceId,
                b.thread_id AS threadId,
                b.launch_id AS launchId,
                (SELECT COUNT(*) FROM sandbox_participants p
                 WHERE p.sandbox_incarnation = s.sandbox_runtime_id) AS participantCount,
                (SELECT COUNT(*) FROM sandbox_participants p
                 WHERE p.sandbox_incarnation = s.sandbox_runtime_id
                   AND p.state <> 'disposed') AS activeParticipantCount
         FROM sandbox_runtime_records s
         LEFT JOIN worker_storage_bindings v ON v.current_sandbox_binding_ref = s.sandbox_binding_ref
         LEFT JOIN worker_backend_sessions b ON b.sandbox_binding_ref = s.sandbox_binding_ref
         WHERE s.lifecycle_state <> 'stopped'
         ORDER BY s.created_at ASC, s.sandbox_runtime_id ASC`
      );
      return rows.map((row) => {
        const attempt = row.attemptId
          ? ctx.tx.get<{
              readonly phase: 'open' | 'closing' | 'closed';
              readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
            }>(
              `SELECT phase, disposition
               FROM scheduler_execution_attempts
               WHERE attempt_id = ?`,
              row.attemptId
            )
          : undefined;
        return {
          ...row,
          attemptPhase: attempt?.phase ?? null,
          attemptDisposition: attempt?.disposition ?? null,
        };
      });
    },
  },

  listUnfinishedWorkerTurns: {
    kind: 'read',
    op: 'execution.turn.list-unfinished-worker',
    families: ['workspace'],
    validateInput: (payload: unknown): ListUnfinishedWorkerTurnsInput =>
      parseInput(
        ListUnfinishedWorkerTurnsInputSchema,
        payload,
        'execution.turn.list-unfinished-worker'
      ),
    bindSubject: (input: ListUnfinishedWorkerTurnsInput) => `workspace:${input.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly UnfinishedWorkerTurnRow[],
    handler: (ctx, input: ListUnfinishedWorkerTurnsInput): readonly UnfinishedWorkerTurnRow[] => {
      const rows = ctx.tx.all<{
        readonly id: string;
        readonly threadId: string;
        readonly status: 'Queued' | 'Running' | 'Waiting' | 'Cancelling';
        readonly recordJson: string;
      }>(
        `SELECT id,
                thread_id AS threadId,
                status,
                record_json AS recordJson
         FROM control_turns
         WHERE status IN ('Queued', 'Running', 'Waiting', 'Cancelling')
         ORDER BY admission_order ASC, id ASC`
      );
      const result: UnfinishedWorkerTurnRow[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.recordJson) as {
            readonly agentId?: string | null;
            readonly triggerActor?: unknown;
            readonly createdAt?: string;
          };
          const actor = ActorRefSchema.safeParse(parsed.triggerActor);
          if (!actor.success) continue;
          const hasWorkerInput =
            actor.data.kind === 'automation' ||
            ctx.tx.get(
              `SELECT 1 FROM control_product_entries WHERE turn_id = ? AND id = ? LIMIT 1`,
              row.id,
              workerInputId(row.id)
            ) !== undefined ||
            carriesOutcomes(ctx.tx, row.id);
          if (!hasWorkerInput) continue;
          result.push({
            workspaceId: input.workspaceId,
            threadId: row.threadId,
            turnId: row.id,
            status: row.status === 'Waiting' ? 'Running' : row.status,
            agentId: typeof parsed.agentId === 'string' ? parsed.agentId : null,
            triggerActor: actor.data,
            createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
          });
        } catch {
          // Malformed rows are skipped during boot scan.
        }
      }
      return result;
    },
  },
});

const ops = executionTurnStorageOperations.ops;

/** Deterministic Scheduler queue entry id for one admitted Worker Turn. */
export function executionQueueEntryIdForTurn(turnId: string): string {
  return `qe_${sha256Hex(`worker-turn-claim:${turnId}`).slice(0, 32)}`;
}

/** Atomically claims ownership of an admitted Worker Turn in `core.sqlite`. */
export async function claimWorkerTurnOffMain(
  dataRoot: string,
  input: Omit<
    ClaimTurnInput,
    'caller' | 'queueEntryId' | 'attemptId' | 'launchId' | 'packageSnapshotId'
  > & {
    readonly queueEntryId?: string | undefined;
    readonly attemptId?: string | undefined;
    readonly launchId?: string | undefined;
    readonly packageSnapshotId?: string | undefined;
  },
  signal?: AbortSignal
): Promise<WorkerTurnClaimResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.claimTurn,
    {
      ...input,
      caller: CORE_CALLER,
      queueEntryId: input.queueEntryId ?? executionQueueEntryIdForTurn(input.turnId),
      attemptId: input.attemptId ?? allocateEntityId('attempt'),
      launchId: input.launchId ?? allocateEntityId('launch'),
      packageSnapshotId: input.packageSnapshotId ?? `aep_${randomUUID()}`,
    },
    { signal }
  );
  return value;
}

/** Updates one Scheduler execution attempt's lifecycle phase in `core.sqlite`. */
export async function updateWorkerAttemptOffMain(
  dataRoot: string,
  input:
    | {
        readonly kind: 'accept';
        readonly attemptId: string;
        readonly bindingRef: string;
        readonly operationId: string;
        readonly deadline: string;
      }
    | {
        readonly kind: 'closing';
        readonly attemptId: string;
        readonly disposition?: 'unknown' | undefined;
        readonly terminalCause?: string | null | undefined;
      }
    | {
        readonly kind: 'close';
        readonly attemptId: string;
        readonly terminalCause?: string | null | undefined;
        readonly admissionStatus?: 'admitted' | 'denied' | 'cancelled' | undefined;
      }
    | {
        readonly kind: 'close-cancelled-queued';
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly terminalCause?: string | null | undefined;
      }
    | {
        readonly kind: 'close-unsubmitted-authority-denied';
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly queueEntryId: string;
        readonly terminalCause?: string | null | undefined;
        readonly preserveReservationAsAdmitted?: boolean | undefined;
      },
  signal?: AbortSignal
): Promise<{ readonly attemptId: string; readonly phase: string }> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.updateAttempt,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

/** Lists all open or closing Scheduler execution attempts in `core.sqlite`. */
export async function listOpenWorkerAttemptsOffMain(
  dataRoot: string,
  signal?: AbortSignal
): Promise<readonly OpenWorkerAttemptSummary[]> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.listOpenAttempts,
    { caller: CORE_CALLER },
    { signal }
  );
}

/** Reads which launch ran one Turn, whether its attempt is closed or not. */
export async function readEffectiveLaunchOffMain(
  dataRoot: string,
  turn: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  signal?: AbortSignal
): Promise<EffectiveLaunch | null> {
  const { workspaceId, threadId, turnId } = turn;
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.effectiveLaunch,
    { caller: CORE_CALLER, workspaceId, threadId, turnId },
    { signal }
  );
}

/** Resolves current Scheduler admission authority for one live Worker inference request. */
export async function findWorkerAdmissionForInferenceOffMain(
  dataRoot: string,
  input: Omit<FindAdmissionForWorkerInput, 'caller'>,
  signal?: AbortSignal
): Promise<SchedulerAdmissionAuthorityRecord | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.findAdmissionForWorker,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** Drives coupled Sandbox, SandboxParticipant, and Volume lifecycle transitions in `nanohost.sqlite`. */
export async function mutateExecutionSandboxLifecycleOffMain(
  dataRoot: string,
  input:
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'sandbox-ready' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'join-participant' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'begin-stop' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'complete-stop' }>, 'caller'>,
  signal?: AbortSignal
): Promise<{ readonly sandboxRuntimeId: string; readonly lifecycleState: string }> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    ops.sandboxLifecycle,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

/** Lists all Sandboxes that are not stopped. A lost or held NanoHost store is refused. */
export async function listOpenExecutionSandboxesOffMain(
  dataRoot: string,
  signal?: AbortSignal
): Promise<readonly OpenExecutionSandboxSummary[]> {
  return withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      ops.listOpenSandboxes,
      { caller: CORE_CALLER },
      { signal }
    )
  );
}

/** Lists all unfinished Worker Turns (identified by their input) in one Workspace. */
export async function listUnfinishedWorkerTurnsOffMain(
  dataRoot: string,
  workspaceId: string,
  signal?: AbortSignal
): Promise<readonly UnfinishedWorkerTurnRow[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.listUnfinishedWorkerTurns,
    { caller: CORE_CALLER, workspaceId },
    { signal }
  );
}
