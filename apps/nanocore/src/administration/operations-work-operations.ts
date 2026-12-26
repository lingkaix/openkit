import {
  type ActorRef,
  ActorRefSchema,
  type DelegatedBy,
  DelegatedBySchema,
  deriveEntityId,
  type Item,
} from '@openkit/protocol';
import { z } from 'zod';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { operationsWorkItemId } from '../history/core-run-turns.js';
import { putItems } from '../history/history-items.js';
import { readThreadRow, readTurnRow, type TurnMetadata } from '../history/history-records.js';
import { createThread, createTurn, startTurn } from '../history/history-turns.js';
import { StoredCaptureCoverageV1Schema } from '../history/retained-work-metadata-v1.js';
import { DEFAULT_THREAD_SEGMENTATION } from '../history/thread-segmentation.js';
import {
  defineOwnerStorageOperations,
  onlyReceiptTells,
  type ReceiptDescriptor,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { ADMINISTRATION_AGENT_ID } from './conversation-identity.js';

/*
 * Server-owned autonomous administration Turns.
 *
 * All runs share one deterministic Server-owned `administration` Thread (`SERVER_ADMINISTRATION_THREAD_ID`),
 * found strictly by ID and never by display name. Each maintenance case derives its Turn ID and receipt
 * scope solely from `(agentId, targetDigest, reason)` without an administrator ID, so restarts, receipt
 * expiry, and administrator changes never start a second Turn for the same case.
 */

const SERVER_OWNER = { kind: 'server' } as const;
const MAX_FAILURE_HISTORY_SCAN = 256;
const MAX_RECENT_ATTEMPTS = 16;

/** Fixed ID of the one Server-owned administration Thread. Found strictly by ID, never display name. */
export const SERVER_ADMINISTRATION_THREAD_ID = deriveEntityId('th', [
  'server-administration-operations',
]);

/** Default display name when Core opens the Server-owned administration Thread. */
export const SERVER_ADMINISTRATION_THREAD_NAME = 'Server administration';

/** Maintenance reasons that can start one autonomous Worker-image administration Turn. */
export const OperationsWorkerImageReasonSchema = z.enum([
  'defaults_or_layout_changed',
  'apply_failed_audited',
]);
export type OperationsWorkerImageReason = z.infer<typeof OperationsWorkerImageReasonSchema>;

const sha256DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Exact case key that identifies one Worker-image administration Turn (never includes an administrator ID). */
export interface OperationsWorkerImageCaseKey {
  readonly agentId: string;
  readonly targetDigest: string;
  readonly reason: OperationsWorkerImageReason;
}

/** Deterministic Turn ID for one Worker-image maintenance case. Array input, no administrator ID. */
export function operationsWorkerImageTurnId({
  agentId,
  targetDigest,
  reason,
}: OperationsWorkerImageCaseKey): string {
  return deriveEntityId('tu', [
    'server-administration-worker-image',
    agentId,
    targetDigest,
    reason,
  ]);
}

/** Deterministic receipt request ID for one Worker-image maintenance case (no administrator ID). */
export function operationsWorkerImageRequestId({
  agentId,
  targetDigest,
  reason,
}: OperationsWorkerImageCaseKey): string {
  return uuidv5(
    JSON.stringify(['server-administration-worker-image', agentId, targetDigest, reason])
  );
}

/** Input for admitting one Server-owned autonomous Worker-image administration Turn. */
export interface StartOperationsWorkerImageTurnInput extends OperationsWorkerImageCaseKey {
  readonly contentRoot: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: DelegatedBy | undefined;
  readonly summary: string;
  readonly captureCoverage: z.output<typeof StoredCaptureCoverageV1Schema>;
}

/** One redacted historical `worker_environment.maintenance.applied` Audit record for an Agent. */
export interface AuditedWorkerImageAttempt {
  readonly auditEventId: string;
  readonly outcome: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly errorCode: string | null;
  readonly previousDigest: string | null;
  readonly targetDigest: string | null;
  readonly decisionEffect: string | null;
  readonly decisionReason: string | null;
  readonly statementId: string | null;
  readonly statementDigest: string | null;
}

/** Bounded read of `worker_environment.maintenance.applied` Audit history for one Agent and target image. */
export interface WorkerImageFailureHistory {
  readonly consecutiveFailuresForTarget: number;
  readonly auditedFailure: AuditedWorkerImageAttempt | null;
  readonly recentAttempts: readonly AuditedWorkerImageAttempt[];
}

export interface ReadWorkerImageFailureHistoryInput {
  readonly agentId: string;
  readonly targetDigest: string;
  readonly auditEventId?: string | null | undefined;
}

const startInputSchema = z.strictObject({
  agentId: z.string().min(1).max(256),
  targetDigest: sha256DigestSchema,
  reason: OperationsWorkerImageReasonSchema,
  contentRoot: z.string().min(1),
  actor: ActorRefSchema,
  delegatedBy: DelegatedBySchema.optional(),
  summary: z.string().min(1).max(4_096),
  captureCoverage: StoredCaptureCoverageV1Schema,
});

const failureHistoryInputSchema = z.strictObject({
  agentId: z.string().min(1).max(256),
  targetDigest: sha256DigestSchema,
  auditEventId: z.string().min(1).max(128).nullable().optional(),
});

function refuseOperations(
  code: 'invalid_request' | 'conflict' | 'recovery_required' | 'not_found',
  check: string
): never {
  throw new StorageOperationRefusalError(code, {
    owner: 'History',
    check,
    stage: 'apply',
  });
}

function authorizeCoreOnly(): StorageAuthorityDecision<StorageCaller> {
  return { allowed: true, grant: CORE_CALLER };
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

interface RawMaintenanceAuditRow {
  readonly auditEventId: string;
  readonly outcome: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly errorCode: string | null;
  readonly decisionEffect: string | null;
  readonly decisionReason: string | null;
  readonly resourceSummaryJson: string | null;
  readonly contextSummaryJson: string | null;
}

function toAuditedAttempt(row: RawMaintenanceAuditRow): AuditedWorkerImageAttempt {
  const resource = parseJsonRecord(row.resourceSummaryJson);
  const context = parseJsonRecord(row.contextSummaryJson);
  return {
    auditEventId: row.auditEventId,
    outcome: row.outcome,
    occurredAt: row.occurredAt,
    summary: row.summary,
    errorCode: row.errorCode,
    previousDigest: stringField(resource, 'previous'),
    targetDigest: stringField(resource, 'digest'),
    decisionEffect: row.decisionEffect,
    decisionReason: row.decisionReason,
    statementId: stringField(context, 'statementId'),
    statementDigest: stringField(context, 'statementDigest'),
  };
}

function readFailureHistoryInTx(
  tx: StorageReadTx,
  input: ReadWorkerImageFailureHistoryInput
): WorkerImageFailureHistory {
  const resource = `agent:${input.agentId}`;
  const rows = tx.all<RawMaintenanceAuditRow>(
    `SELECT
       a.audit_event_id AS auditEventId,
       a.outcome AS outcome,
       a.occurred_at AS occurredAt,
       a.summary AS summary,
       a.error_code AS errorCode,
       d.result AS decisionEffect,
       d.reason_code AS decisionReason,
       d.resource_summary_json AS resourceSummaryJson,
       d.context_summary_json AS contextSummaryJson
     FROM audit_events a
     LEFT JOIN permission_decisions d ON d.decision_id = a.permission_decision_id
     WHERE a.workspace_id IS NULL
       AND a.action = 'worker_environment.maintenance.applied'
       AND a.resource = ?
     ORDER BY a.created_at DESC, a.audit_event_id DESC
     LIMIT ?`,
    resource,
    MAX_FAILURE_HISTORY_SCAN
  );
  const attempts = rows.map(toAuditedAttempt);
  let consecutiveFailuresForTarget = 0;
  for (const attempt of attempts) {
    if (attempt.outcome === 'succeeded') break;
    if (attempt.outcome !== 'failed') continue;
    if (attempt.targetDigest !== input.targetDigest) break;
    consecutiveFailuresForTarget += 1;
  }
  let auditedFailure: AuditedWorkerImageAttempt | null = null;
  if (input.auditEventId) {
    auditedFailure = attempts.find((entry) => entry.auditEventId === input.auditEventId) ?? null;
    if (!auditedFailure) {
      const exact = tx.get<RawMaintenanceAuditRow>(
        `SELECT
           a.audit_event_id AS auditEventId,
           a.outcome AS outcome,
           a.occurred_at AS occurredAt,
           a.summary AS summary,
           a.error_code AS errorCode,
           d.result AS decisionEffect,
           d.reason_code AS decisionReason,
           d.resource_summary_json AS resourceSummaryJson,
           d.context_summary_json AS contextSummaryJson
         FROM audit_events a
         LEFT JOIN permission_decisions d ON d.decision_id = a.permission_decision_id
         WHERE a.audit_event_id = ?
           AND a.workspace_id IS NULL
           AND a.action = 'worker_environment.maintenance.applied'
           AND a.resource = ?`,
        input.auditEventId,
        resource
      );
      if (exact) auditedFailure = toAuditedAttempt(exact);
    }
    if (
      auditedFailure &&
      (auditedFailure.outcome !== 'failed' || auditedFailure.targetDigest !== input.targetDigest)
    ) {
      auditedFailure = null;
    }
  }
  return {
    consecutiveFailuresForTarget,
    auditedFailure,
    recentAttempts: attempts.slice(0, MAX_RECENT_ATTEMPTS),
  };
}

function startedOperationsWork(turnId: string): LifecycleEffect[] {
  return [
    { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Running'] },
    { object: 'Item', subjectKey: { id: operationsWorkItemId(turnId) }, endsIn: ['Complete'] },
  ];
}

/** Sealed History storage operations for Server-owned autonomous administration Turns. */
export const operationsWorkOperations = defineOwnerStorageOperations('History', {
  /**
   * Starts one autonomous administration Turn in the Server-owned `administration` Thread.
   *
   * A repeat for the same `(agentId, targetDigest, reason)` — even after receipt expiry or a change
   * of administrator — replays the existing Turn instead of starting a second one. A busy or archived
   * Thread refuses before committing anything so the case retries cleanly later.
   */
  startWorkerImageTurn: {
    kind: 'write',
    op: 'history.operations-work.start-worker-image',
    families: ['core'],
    lifecycleObjects: ['Turn', 'Item'],
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateInput: (payload: unknown): StartOperationsWorkerImageTurnInput => {
      const parsed = startInputSchema.safeParse(payload);
      if (!parsed.success) refuseOperations('invalid_request', 'operations-turn-input');
      if (
        parsed.data.actor.kind !== 'agent' ||
        parsed.data.actor.id !== ADMINISTRATION_AGENT_ID ||
        !parsed.data.actor.responsibleUserId
      ) {
        refuseOperations('invalid_request', 'operations-turn-actor');
      }
      return parsed.data;
    },
    validateOutput: (value: unknown) => value as TurnMetadata,
    effects: (_ctx: StorageReadContext, input: StartOperationsWorkerImageTurnInput) =>
      startedOperationsWork(operationsWorkerImageTurnId(input)),
    answer: {
      requested: (_ctx: StorageReadContext, input: StartOperationsWorkerImageTurnInput) =>
        operationsWorkerImageTurnId(input),
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, input: StartOperationsWorkerImageTurnInput) =>
        readTurnRow(tx, SERVER_OWNER, operationsWorkerImageTurnId(input))?.turn ??
        refuseOperations('not_found', 'operations-turn'),
    },
    receipt: {
      mode: 'required',
      commandName: 'server.administration.worker-image',
      keyFromInput: (input: StartOperationsWorkerImageTurnInput): ReceiptDescriptor => {
        const turnId = operationsWorkerImageTurnId(input);
        // Scope intentionally omits administrator identity so changing administrators never starts a second Turn.
        return {
          requestId: operationsWorkerImageRequestId(input),
          scope: {
            command: 'server.administration.worker-image',
            agentId: input.agentId,
            targetDigest: input.targetDigest,
            reason: input.reason,
          },
          semanticInput: {
            agentId: input.agentId,
            targetDigest: input.targetDigest,
            reason: input.reason,
          },
          responseKind: 'turn',
          responseId: turnId,
        };
      },
      authorizeReplay: authorizeCoreOnly,
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: StartOperationsWorkerImageTurnInput,
        expired
      ) => {
        const turnId = operationsWorkerImageTurnId(input);
        // After receipt expiry, an existing Turn proves this case already had its Turn (even if failed/stopped).
        if (readTurnRow(tx, SERVER_OWNER, turnId)) return { repeats: turnId };
        return onlyReceiptTells(expired);
      },
    },
    handler: (ctx: StorageWriteContext, input: StartOperationsWorkerImageTurnInput) => {
      const { tx, now, generation } = ctx;
      const writer = {
        tx,
        now,
        owner: SERVER_OWNER,
        contentRoot: input.contentRoot,
        requestId: null,
        generation,
      };
      const existingThread = readThreadRow(tx, SERVER_OWNER, SERVER_ADMINISTRATION_THREAD_ID);
      if (existingThread) {
        if (
          existingThread.thread.entryPath !== 'administration' ||
          existingThread.thread.visibility !== 'server'
        ) {
          refuseOperations('recovery_required', 'operations-thread-shape');
        }
        if (existingThread.thread.status !== 'active') {
          refuseOperations('conflict', 'operations-thread-not-active');
        }
      } else {
        createThread(writer, {
          id: SERVER_ADMINISTRATION_THREAD_ID,
          owner: SERVER_OWNER,
          name: SERVER_ADMINISTRATION_THREAD_NAME,
          preview: input.summary.slice(0, 120),
          status: 'active',
          entryPath: 'administration',
          threadSource: 'conversation',
          visibility: 'server',
          segment: 0,
          segmentation: DEFAULT_THREAD_SEGMENTATION,
          createdAt: now,
          updatedAt: now,
        });
      }
      const threadRow = readThreadRow(tx, SERVER_OWNER, SERVER_ADMINISTRATION_THREAD_ID);
      if (!threadRow) refuseOperations('recovery_required', 'operations-thread-missing');
      const turnId = operationsWorkerImageTurnId(input);
      createTurn(writer, threadRow, {
        turn: {
          id: turnId,
          owner: SERVER_OWNER,
          threadId: SERVER_ADMINISTRATION_THREAD_ID,
          triggerActor: input.actor,
          ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
          triggerSource: {
            kind: 'system-input',
            summary: input.summary,
          },
          agentId: ADMINISTRATION_AGENT_ID,
          agentProfileId: null,
          error: null,
          configVersion: null,
          // Worker image labels and error texts are untrusted external data.
          externallyInfluenced: true,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: input.summary.slice(0, 120),
        start: false,
        captureCoverage: input.captureCoverage,
      });
      const item: Item = {
        id: operationsWorkItemId(turnId),
        owner: SERVER_OWNER,
        threadId: SERVER_ADMINISTRATION_THREAD_ID,
        turnId,
        type: 'status',
        ingress: 'core',
        status: 'completed',
        level: 'info',
        title: 'Worker image maintenance review',
        summary: input.summary,
        createdAt: now,
        completedAt: now,
      };
      putItems(writer, turnId, [item]);
      startTurn(writer, turnId);
    },
  },

  /** Reads audited `worker_environment.maintenance.applied` attempts for one Agent and target image. */
  readWorkerImageFailureHistory: {
    kind: 'read',
    op: 'history.operations-work.worker-image-failures',
    families: ['core'],
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateInput: (payload: unknown): ReadWorkerImageFailureHistoryInput => {
      const parsed = failureHistoryInputSchema.safeParse(payload);
      if (!parsed.success) refuseOperations('invalid_request', 'operations-failure-history');
      return parsed.data;
    },
    validateOutput: (value: unknown) => value as WorkerImageFailureHistory,
    handler: (ctx: StorageReadContext, input: ReadWorkerImageFailureHistoryInput) =>
      readFailureHistoryInTx(ctx.tx, input),
  },
});
