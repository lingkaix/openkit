import {
  ActorRefSchema,
  ReasoningEffortSchema,
  responsibleUserIdForActor,
  writeRetainedV1,
} from '@openkit/protocol';
import { z } from 'zod';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type CancelSchedulerAdmissionEntryInput,
  type CoreSchedulerQueueEntry,
  type CreateSchedulerAdmissionEntryInput,
  type DenySchedulerAdmissionEntryInput,
  type ListSchedulerAdmissionEntriesForWorkspaceInput,
  mapSchedulerAdmissionEntryRow,
  parseSchedulerWorkerStorageChoice,
  type RetryDeniedSchedulerAdmissionEntryInput,
  type SchedulerAdmissionEntryRow,
  SchedulerCredentialRefSchema,
  schedulerAdmissionInputHash,
  schedulerAdmissionSelectSql,
} from '../scheduler-records.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
} from './core-write-operation-table.js';
import type { SchedulerAdmissionStatus } from './schema/index.js';
import { CORE_CALLER, parseStorageCaller, type StorageCaller } from './storage-caller.js';
import { coreTarget } from './workspace-target.js';

interface FindForStartPayload {
  readonly queueEntryId?: string | undefined;
  readonly turnId: string;
}

interface FindForTurnPayload {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

interface ListForWorkspacePayload {
  readonly workspaceId: string;
  readonly statuses: readonly SchedulerAdmissionStatus[];
}

interface EnqueueAdmissionPayload {
  readonly caller: StorageCaller;
  readonly input: Omit<CreateSchedulerAdmissionEntryInput, 'now'>;
  readonly othersWaiting: number;
  readonly timestamp: string;
}

const ENQUEUE_ENVELOPE_KEYS = new Set(['caller', 'input', 'othersWaiting', 'timestamp']);

/** How many Turns can wait for a Worker in the whole server. */
export const WAITING_TURN_LIMIT = 20;

/**
 * Whether no more Turn can wait. An occurrence of an Automation waits as a queued entry until Execution
 * takes it, and every other Turn waits in Execution, so both are counted together.
 *
 * @param othersWaiting How many Turns wait in Execution without the one that asks.
 */
export function isWaitingFull(tx: StorageReadTx, othersWaiting: number): boolean {
  const queued = tx.get<{ readonly count: number }>(
    `SELECT count(*) AS count FROM scheduler_admission_entries WHERE status = 'queued'`
  );
  return (queued?.count ?? 0) + othersWaiting >= WAITING_TURN_LIMIT;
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

const VALID_STATUSES = new Set<SchedulerAdmissionStatus>([
  'queued',
  'admitted',
  'denied',
  'cancelled',
  'expired',
]);

/** Reads one scheduler admission entry by queue key inside a Core read transaction. */
export function readSchedulerAdmissionByIdInTx(
  tx: StorageReadTx,
  queueEntryId: string,
  workspaceId?: string
): CoreSchedulerQueueEntry | null {
  const row = tx.get<SchedulerAdmissionEntryRow>(
    `${schedulerAdmissionSelectSql()} WHERE queue_entry_id = ?`,
    queueEntryId
  );
  if (!row) return null;
  if (workspaceId !== undefined && row.workspace_id !== workspaceId) return null;
  return mapSchedulerAdmissionEntryRow(row);
}

const readEntryByIdInTx = readSchedulerAdmissionByIdInTx;

/** Outcome of looking up scheduler admission claimants for one occurrence's queue key and Turn ID. */
export type OccurrenceReservationLookup =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly entry: CoreSchedulerQueueEntry }
  | { readonly kind: 'ambiguous' };

/**
 * Reads scheduler admission rows claiming either `queueEntryId` or `turnId` across all Workspaces.
 * Returns `ambiguous` when more than one distinct row claims those coordinates.
 */
export function readSchedulerAdmissionForOccurrenceInTx(
  tx: StorageReadTx,
  input: { readonly queueEntryId: string; readonly turnId: string }
): OccurrenceReservationLookup {
  const rows = tx.all<SchedulerAdmissionEntryRow>(
    `${schedulerAdmissionSelectSql()}
     WHERE queue_entry_id = ? OR turn_id = ?
     ORDER BY rowid LIMIT 2`,
    input.queueEntryId,
    input.turnId
  );
  if (rows.length === 0) return { kind: 'none' };
  if (rows.length > 1) return { kind: 'ambiguous' };
  return { kind: 'one', entry: mapSchedulerAdmissionEntryRow(rows[0]!) };
}

function readEntryForStartInTx(
  tx: StorageReadTx,
  input: FindForStartPayload
): CoreSchedulerQueueEntry | null {
  const row = tx.get<SchedulerAdmissionEntryRow>(
    `${schedulerAdmissionSelectSql()}
     WHERE queue_entry_id = ? OR turn_id = ?
     ORDER BY rowid LIMIT 1`,
    input.queueEntryId ?? null,
    input.turnId
  );
  return row ? mapSchedulerAdmissionEntryRow(row) : null;
}

/** Sealed Execution operations for scheduler admission entries on `core.sqlite`. */
export const schedulerStorageOperations = defineOwnerStorageOperations('Execution', {
  findForStart: {
    kind: 'read',
    op: 'execution.scheduler-admission.find-for-start',
    families: ['core'],
    validateInput: (payload: unknown): FindForStartPayload => {
      const obj = assertObject(payload, 'execution.scheduler-admission.find-for-start');
      return {
        ...(typeof obj.queueEntryId === 'string' && obj.queueEntryId.length > 0
          ? { queueEntryId: obj.queueEntryId }
          : {}),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry | null =>
      value as CoreSchedulerQueueEntry | null,
    handler: (ctx, p: FindForStartPayload): CoreSchedulerQueueEntry | null =>
      readEntryForStartInTx(ctx.tx, p),
  },

  findForOccurrence: {
    kind: 'read',
    op: 'execution.scheduler-admission.find-for-occurrence',
    families: ['core'],
    validateInput: (
      payload: unknown
    ): { readonly queueEntryId: string; readonly turnId: string } => {
      const obj = assertObject(payload, 'execution.scheduler-admission.find-for-occurrence');
      return {
        queueEntryId: assertNonEmptyString(obj.queueEntryId, 'queueEntryId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): OccurrenceReservationLookup =>
      value as OccurrenceReservationLookup,
    handler: (
      ctx,
      p: { readonly queueEntryId: string; readonly turnId: string }
    ): OccurrenceReservationLookup => readSchedulerAdmissionForOccurrenceInTx(ctx.tx, p),
  },

  findForTurn: {
    kind: 'read',
    op: 'execution.scheduler-admission.find-for-turn',
    families: ['core'],
    validateInput: (payload: unknown): FindForTurnPayload => {
      const obj = assertObject(payload, 'execution.scheduler-admission.find-for-turn');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry | null =>
      value as CoreSchedulerQueueEntry | null,
    handler: (ctx, p: FindForTurnPayload): CoreSchedulerQueueEntry | null => {
      const row = ctx.tx.get<SchedulerAdmissionEntryRow>(
        `${schedulerAdmissionSelectSql()}
         WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
           AND status IN ('queued', 'admitted')`,
        p.workspaceId,
        p.threadId,
        p.turnId
      );
      return row ? mapSchedulerAdmissionEntryRow(row) : null;
    },
  },

  listForTurn: {
    kind: 'read',
    op: 'execution.scheduler-admission.list-for-turn',
    families: ['core'],
    validateInput: (payload: unknown): FindForTurnPayload => {
      const obj = assertObject(payload, 'execution.scheduler-admission.list-for-turn');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry[] =>
      value as CoreSchedulerQueueEntry[],
    handler: (ctx, p: FindForTurnPayload): CoreSchedulerQueueEntry[] =>
      ctx.tx
        .all<SchedulerAdmissionEntryRow>(
          `${schedulerAdmissionSelectSql()}
           WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
           ORDER BY enqueued_at ASC, queue_entry_id ASC`,
          p.workspaceId,
          p.threadId,
          p.turnId
        )
        .map(mapSchedulerAdmissionEntryRow),
  },

  listQueued: {
    kind: 'read',
    op: 'execution.scheduler-admission.list-queued',
    families: ['core'],
    validateInput: (payload: unknown): { readonly scope: 'core' } => {
      assertObject(payload, 'execution.scheduler-admission.list-queued');
      return { scope: 'core' };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry[] =>
      value as CoreSchedulerQueueEntry[],
    handler: (ctx): CoreSchedulerQueueEntry[] =>
      ctx.tx
        .all<SchedulerAdmissionEntryRow>(
          `${schedulerAdmissionSelectSql()} WHERE status = 'queued' ORDER BY rowid ASC`
        )
        .map(mapSchedulerAdmissionEntryRow),
  },

  listForWorkspace: {
    kind: 'read',
    op: 'execution.scheduler-admission.list-for-workspace',
    families: ['core'],
    validateInput: (payload: unknown): ListForWorkspacePayload => {
      const obj = assertObject(payload, 'execution.scheduler-admission.list-for-workspace');
      const workspaceId = assertNonEmptyString(obj.workspaceId, 'workspaceId');
      if (!Array.isArray(obj.statuses)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'statuses',
          stage: 'validate',
        });
      }
      const statuses: SchedulerAdmissionStatus[] = [];
      for (const s of obj.statuses) {
        if (typeof s !== 'string' || !VALID_STATUSES.has(s as SchedulerAdmissionStatus)) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'statuses.item',
            stage: 'validate',
          });
        }
        statuses.push(s as SchedulerAdmissionStatus);
      }
      return { workspaceId, statuses };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry[] =>
      value as CoreSchedulerQueueEntry[],
    handler: (ctx, p: ListForWorkspacePayload): CoreSchedulerQueueEntry[] => {
      if (p.statuses.length === 0) return [];
      const placeholders = p.statuses.map(() => '?').join(', ');
      return ctx.tx
        .all<SchedulerAdmissionEntryRow>(
          `${schedulerAdmissionSelectSql()}
           WHERE workspace_id = ? AND status IN (${placeholders})
           ORDER BY enqueued_at ASC, queue_entry_id ASC`,
          p.workspaceId,
          ...p.statuses
        )
        .map(mapSchedulerAdmissionEntryRow);
    },
  },

  enqueue: {
    kind: 'write',
    op: 'execution.scheduler-admission.enqueue',
    families: ['core'],
    validateInput: (payload: unknown): EnqueueAdmissionPayload => {
      const obj = assertObject(payload, 'execution.scheduler-admission.enqueue');
      for (const key of Reflect.ownKeys(obj)) {
        if (typeof key !== 'string' || !ENQUEUE_ENVELOPE_KEYS.has(key)) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'enqueue-envelope-keys',
            stage: 'validate',
          });
        }
      }
      const caller = parseStorageCaller(obj.caller);
      const inputObj = assertObject(obj.input, 'input') as unknown as Omit<
        CreateSchedulerAdmissionEntryInput,
        'now'
      >;
      assertNonEmptyString(inputObj.queueEntryId, 'input.queueEntryId');
      assertNonEmptyString(inputObj.backendId, 'input.backendId');
      assertNonEmptyString(inputObj.workspaceId, 'input.workspaceId');
      assertNonEmptyString(inputObj.threadId, 'input.threadId');
      assertNonEmptyString(inputObj.turnId, 'input.turnId');
      const parsedActor = ActorRefSchema.safeParse(inputObj.triggerActor);
      if (!parsedActor.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'input.triggerActor',
          stage: 'validate',
        });
      }
      return {
        caller,
        input: { ...inputObj, triggerActor: parsedActor.data },
        othersWaiting: z.number().int().nonnegative().parse(obj.othersWaiting),
        timestamp: assertNonEmptyString(obj.timestamp, 'timestamp'),
      };
    },
    bindSubject: () => 'core',
    authorize: (ctx, p: EnqueueAdmissionPayload): StorageAuthorityDecision<StorageCaller> => {
      const { triggerActor } = p.input;
      if (triggerActor.kind === 'user') {
        if (p.caller.kind !== 'user' || p.caller.userId !== triggerActor.id) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (!isCanonicalUserActiveInTx(ctx.tx, triggerActor.id)) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return { allowed: true, grant: p.caller };
      }
      if (p.caller.kind !== 'core') {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const responsibleUserId = responsibleUserIdForActor(triggerActor);
      if (responsibleUserId && !isCanonicalUserActiveInTx(ctx.tx, responsibleUserId)) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true, grant: CORE_CALLER };
    },
    validateOutput: (value: unknown): CoreSchedulerQueueEntry => value as CoreSchedulerQueueEntry,
    answer: {
      requested: (_ctx, p: EnqueueAdmissionPayload) => p.input.queueEntryId,
      key: (entry: CoreSchedulerQueueEntry) => entry.queueEntryId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: EnqueueAdmissionPayload): CoreSchedulerQueueEntry => {
      const { input, timestamp } = p;
      const triggerActor = ActorRefSchema.parse(input.triggerActor);
      const storageChoice = input.workerStorageChoice
        ? parseSchedulerWorkerStorageChoice(input.workerStorageChoice)
        : null;
      const inputHash = schedulerAdmissionInputHash({
        ...input,
        // The first request pins the source. A repeat may read another one by then and changes nothing.
        workspaceRoots: [],
        triggerActor,
        workerStorageChoice: storageChoice,
      });
      const existing = readEntryForStartInTx(ctx.readTx, {
        queueEntryId: input.queueEntryId,
        turnId: input.turnId,
      });
      if (existing) {
        if (existing.queueEntryId !== input.queueEntryId || existing.inputHash !== inputHash) {
          throw new StorageOperationRefusalError('scheduler_admission_conflict', {
            owner: 'Execution',
            check: 'enqueue-conflict',
            stage: 'execute',
          });
        }
        return existing;
      }
      if (isWaitingFull(ctx.readTx, p.othersWaiting)) {
        throw new StorageOperationRefusalError('scheduler_queue_full', {
          owner: 'Execution',
          check: 'queue-bound',
          stage: 'execute',
        });
      }
      ctx.tx.run(
        `INSERT INTO scheduler_admission_entries (
           queue_entry_id, backend_id, input_hash, request_id, workspace_id, thread_id, turn_id,
           input_id, input_digest,
           worker_storage_choice_json, requested_agent_id, profile_ref, model_id, reasoning_effort,
           enqueued_at, status, denial_reason, trigger_actor_json,
           server_admin_token_id, credential_ref_json, workspace_cwd, workspace_roots_json, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, ?, ?)`,
        input.queueEntryId,
        input.backendId,
        inputHash,
        input.requestId ?? null,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.inputRef.inputId,
        input.inputRef.digest,
        storageChoice ? JSON.stringify(storageChoice) : null,
        input.requestedAgentId,
        input.profileRef ?? null,
        input.modelId ?? null,
        input.reasoningEffort !== undefined
          ? ReasoningEffortSchema.parse(input.reasoningEffort)
          : null,
        timestamp,
        JSON.stringify(triggerActor),
        input.serverAdminTokenId ?? null,
        input.credentialRef
          ? JSON.stringify(SchedulerCredentialRefSchema.parse(input.credentialRef))
          : null,
        input.workspaceCwd ?? null,
        JSON.stringify(input.workspaceRoots ?? []),
        writeRetainedV1({}).schemaVersion
      );
      const inserted = readEntryByIdInTx(ctx.readTx, input.queueEntryId);
      if (!inserted) {
        throw new StorageOperationRefusalError('scheduler_admission_not_found', {
          owner: 'Execution',
          check: 'enqueue-readback',
          stage: 'execute',
        });
      }
      return inserted;
    },
  },

  retry: {
    kind: 'write',
    op: 'execution.scheduler-admission.retry',
    families: ['core'],
    validateInput: (payload: unknown): RetryDeniedSchedulerAdmissionEntryInput => {
      const obj = assertObject(payload, 'execution.scheduler-admission.retry');
      return {
        queueEntryId: assertNonEmptyString(obj.queueEntryId, 'queueEntryId'),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        othersWaiting: z.number().int().nonnegative().parse(obj.othersWaiting),
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry => value as CoreSchedulerQueueEntry,
    answer: {
      requested: (_ctx, p: RetryDeniedSchedulerAdmissionEntryInput) => p.queueEntryId,
      key: (entry: CoreSchedulerQueueEntry) => entry.queueEntryId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: RetryDeniedSchedulerAdmissionEntryInput): CoreSchedulerQueueEntry => {
      const entry = readEntryByIdInTx(ctx.readTx, p.queueEntryId, p.workspaceId);
      if (!entry) {
        throw new StorageOperationRefusalError('scheduler_admission_not_found', {
          owner: 'Execution',
          check: 'retry-present',
          stage: 'execute',
        });
      }
      if (entry.status !== 'denied') {
        throw new StorageOperationRefusalError('scheduler_admission_conflict', {
          owner: 'Execution',
          check: 'retry-status',
          stage: 'execute',
        });
      }
      if (isWaitingFull(ctx.readTx, p.othersWaiting)) {
        throw new StorageOperationRefusalError('scheduler_queue_full', {
          owner: 'Execution',
          check: 'retry-queue-bound',
          stage: 'execute',
        });
      }
      const updated = ctx.tx.run(
        `UPDATE scheduler_admission_entries
         SET status = 'queued', denial_reason = NULL
         WHERE queue_entry_id = ? AND workspace_id = ? AND status = 'denied'`,
        p.queueEntryId,
        p.workspaceId
      );
      if (updated.changes !== 1) {
        throw new StorageOperationRefusalError('scheduler_admission_conflict', {
          owner: 'Execution',
          check: 'retry-update',
          stage: 'execute',
        });
      }
      return readEntryByIdInTx(ctx.readTx, p.queueEntryId, p.workspaceId)!;
    },
  },

  cancel: {
    kind: 'write',
    op: 'execution.scheduler-admission.cancel',
    families: ['core'],
    validateInput: (payload: unknown): CancelSchedulerAdmissionEntryInput => {
      const obj = assertObject(payload, 'execution.scheduler-admission.cancel');
      return {
        queueEntryId: assertNonEmptyString(obj.queueEntryId, 'queueEntryId'),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry => value as CoreSchedulerQueueEntry,
    answer: {
      requested: (_ctx, p: CancelSchedulerAdmissionEntryInput) => p.queueEntryId,
      key: (entry: CoreSchedulerQueueEntry) => entry.queueEntryId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: CancelSchedulerAdmissionEntryInput): CoreSchedulerQueueEntry => {
      const entry = readEntryByIdInTx(ctx.readTx, p.queueEntryId, p.workspaceId);
      if (!entry) {
        throw new StorageOperationRefusalError('scheduler_admission_not_found', {
          owner: 'Execution',
          check: 'cancel-present',
          stage: 'execute',
        });
      }
      if (entry.status !== 'queued' && entry.status !== 'denied') {
        throw new StorageOperationRefusalError('scheduler_admission_conflict', {
          owner: 'Execution',
          check: 'cancel-status',
          stage: 'execute',
        });
      }
      const updated = ctx.tx.run(
        `UPDATE scheduler_admission_entries
         SET status = 'cancelled', denial_reason = NULL
         WHERE queue_entry_id = ? AND workspace_id = ? AND status = ?`,
        p.queueEntryId,
        p.workspaceId,
        entry.status
      );
      if (updated.changes !== 1) {
        throw new StorageOperationRefusalError('scheduler_admission_conflict', {
          owner: 'Execution',
          check: 'cancel-update',
          stage: 'execute',
        });
      }
      return readEntryByIdInTx(ctx.readTx, p.queueEntryId, p.workspaceId)!;
    },
  },

  deny: {
    kind: 'write',
    op: 'execution.scheduler-admission.deny',
    families: ['core'],
    validateInput: (payload: unknown): DenySchedulerAdmissionEntryInput => {
      const obj = assertObject(payload, 'execution.scheduler-admission.deny');
      return {
        queueEntryId: assertNonEmptyString(obj.queueEntryId, 'queueEntryId'),
        denialReason: assertNonEmptyString(
          obj.denialReason,
          'denialReason'
        ) as DenySchedulerAdmissionEntryInput['denialReason'],
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): CoreSchedulerQueueEntry => value as CoreSchedulerQueueEntry,
    answer: {
      requested: (_ctx, p: DenySchedulerAdmissionEntryInput) => p.queueEntryId,
      key: (entry: CoreSchedulerQueueEntry) => entry.queueEntryId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: DenySchedulerAdmissionEntryInput): CoreSchedulerQueueEntry => {
      const entry = readEntryByIdInTx(ctx.readTx, p.queueEntryId);
      if (!entry) {
        throw new StorageOperationRefusalError('scheduler_admission_not_found', {
          owner: 'Execution',
          check: 'deny-present',
          stage: 'execute',
        });
      }
      if (entry.status !== 'queued') {
        throw new StorageOperationRefusalError('scheduler_admission_conflict', {
          owner: 'Execution',
          check: 'deny-status',
          stage: 'execute',
        });
      }
      ctx.tx.run(
        `UPDATE scheduler_admission_entries
         SET status = 'denied', denial_reason = ?
         WHERE queue_entry_id = ? AND status = 'queued'`,
        p.denialReason,
        p.queueEntryId
      );
      return readEntryByIdInTx(ctx.readTx, p.queueEntryId)!;
    },
  },
});

/** Sealed operation tokens for scheduler admission storage. */
export const schedulerStorageOps = schedulerStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Reads the existing scheduler admission by `queueEntryId` or `turnId` off-Main. */
export async function findSchedulerAdmissionForStartOffMain(
  dataRoot: string,
  input: { readonly queueEntryId?: string | undefined; readonly turnId: string }
): Promise<CoreSchedulerQueueEntry | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    schedulerStorageOps.findForStart,
    input
  );
}

/** Reads scheduler admission claimants for one occurrence off-Main, distinguishing ambiguous claimants. */
export async function findSchedulerAdmissionForOccurrenceOffMain(
  dataRoot: string,
  input: { readonly queueEntryId: string; readonly turnId: string }
): Promise<OccurrenceReservationLookup> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    schedulerStorageOps.findForOccurrence,
    input
  );
}

/** Reads the active (`queued` | `admitted`) scheduler admission for a Turn off-Main. */
export async function findSchedulerAdmissionForTurnOffMain(
  dataRoot: string,
  lineage: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
): Promise<CoreSchedulerQueueEntry | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    schedulerStorageOps.findForTurn,
    lineage
  );
}

/** Lists all queued scheduler admission entries in FIFO order off-Main. */
export async function listQueuedSchedulerAdmissionsOffMain(
  dataRoot: string
): Promise<CoreSchedulerQueueEntry[]> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), schedulerStorageOps.listQueued, {
    scope: 'core',
  });
}

/** Lists scheduler admission entries for one Workspace off-Main. */
export async function listWorkspaceSchedulerAdmissionsOffMain(
  dataRoot: string,
  input: ListSchedulerAdmissionEntriesForWorkspaceInput
): Promise<CoreSchedulerQueueEntry[]> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    schedulerStorageOps.listForWorkspace,
    input
  );
}

/** Enqueues one scheduler admission entry off-Main inside the storage worker with explicit caller authority. */
export async function enqueueSchedulerAdmissionOffMain(
  dataRoot: string,
  input: CreateSchedulerAdmissionEntryInput,
  caller: StorageCaller,
  othersWaiting = 0
): Promise<CoreSchedulerQueueEntry> {
  const { now, ...rest } = input;
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    schedulerStorageOps.enqueue,
    { caller, input: rest, othersWaiting, timestamp: now?.() ?? new Date().toISOString() }
  );
  return value;
}

/** Requeues one denied scheduler admission entry off-Main inside the storage worker. */
export async function retryDeniedSchedulerAdmissionOffMain(
  dataRoot: string,
  input: RetryDeniedSchedulerAdmissionEntryInput
): Promise<CoreSchedulerQueueEntry> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    schedulerStorageOps.retry,
    input
  );
  return value;
}

/** Cancels one queued or denied scheduler admission entry off-Main inside the storage worker. */
export async function cancelSchedulerAdmissionOffMain(
  dataRoot: string,
  input: CancelSchedulerAdmissionEntryInput
): Promise<CoreSchedulerQueueEntry> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    schedulerStorageOps.cancel,
    input
  );
  return value;
}

/** Denies one queued scheduler admission entry off-Main inside the storage worker. */
export async function denySchedulerAdmissionOffMain(
  dataRoot: string,
  input: DenySchedulerAdmissionEntryInput
): Promise<CoreSchedulerQueueEntry> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    schedulerStorageOps.deny,
    input
  );
  return value;
}
