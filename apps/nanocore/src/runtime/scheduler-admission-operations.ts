import type { SCHEDULER_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { ListSchedulerAdmissionsResponseSchema } from '@openkit/app-api-schemas';
import { type ActorRef, isSealedTurnTerminal, type ReasoningEffort } from '@openkit/protocol';
import type { MaterializedWorkspaceRoot } from '@openkit/protocol/retained';
import { z } from 'zod';
import { publishedErrorMessage } from '../api-errors.js';
import { recordWorkspaceAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { scheduledHistoryPublicationIssue } from '../lib/automation-store.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import {
  type OperationImplementations,
  type OperationInvocationContext,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, TurnStartValidationError } from '../operation-error.js';
import {
  type CoreSchedulerQueueEntry,
  type CreateSchedulerAdmissionEntryInput,
  SchedulerAdmissionTransitionError,
  type SchedulerCredentialRefSchema,
  type SchedulerWorkerStorageChoice,
} from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import {
  cancelSchedulerAdmissionOffMain,
  denySchedulerAdmissionOffMain,
  enqueueSchedulerAdmissionOffMain,
  findSchedulerAdmissionForStartOffMain,
  listQueuedSchedulerAdmissionsOffMain,
  listWorkspaceSchedulerAdmissionsOffMain,
  retryDeniedSchedulerAdmissionOffMain,
} from '../storage/scheduler-storage-ops.js';
import type { SchedulerAdmissionDenialReason } from '../storage/schema/index.js';

type SchedulerCredentialRef = z.infer<typeof SchedulerCredentialRefSchema>;

import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import type { WorkInputRef } from '../storage/workspace-work-inputs-storage-ops.js';
import { mayUseThread, requireThreadAccess, type ThreadAccessEntry } from './thread-access.js';
import type { TurnExecution } from './turn-execution.js';
import { getThreadAudience, getTurnMetadata, workspaceHistory } from './work-history.js';
import { endTurn } from './work-history-writes.js';

/** External trigger attribution carried on a scheduled admission. */
export interface CoreSchedulerExternalSource {
  readonly kind: string;
  readonly sourceId?: string | undefined;
  readonly eventKey?: string | undefined;
}

/** Closed Core scheduler command accepted by `admitCoreScheduler`. */
export type CoreSchedulerDraft =
  | {
      readonly mode: 'create';
      readonly caller: StorageCaller;
      readonly entry: {
        readonly backendId: string;
        readonly modelId: string | null;
        readonly reasoningEffort?: ReasoningEffort | undefined;
        readonly profileRef: string | null;
        readonly queueEntryId: string;
        readonly requestId: string | null;
        readonly requestedAgentId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly inputRef: WorkInputRef;
        readonly workerStorageChoice?: SchedulerWorkerStorageChoice | undefined;
        readonly triggerActor: ActorRef;
        readonly serverAdminTokenId: string | null;
        readonly credentialRef?: SchedulerCredentialRef | null | undefined;
        readonly workspaceCwd: string | null;
        readonly workspaceId: string;
        readonly workspaceRoots: MaterializedWorkspaceRoot[];
        readonly timestamp?: string | undefined;
      };
      readonly external?: CoreSchedulerExternalSource | undefined;
    }
  | {
      readonly mode: 'retry';
      readonly queueEntryId: string;
      readonly workspaceId: string;
      readonly othersWaiting: number;
      readonly actor?: Actor | undefined;
    }
  | {
      readonly mode: 'cancel';
      readonly queueEntryId: string;
      readonly workspaceId: string;
      readonly actor?: Actor | undefined;
    }
  | {
      readonly mode: 'deny';
      readonly queueEntryId: string;
      readonly denialReason: SchedulerAdmissionDenialReason;
    };

export type CoreSchedulerInput = CoreSchedulerDraft;

export type CoreSchedulerResult = {
  readonly kind: 'queue';
  readonly entry: CoreSchedulerQueueEntry;
};

/** Executes one durable Core scheduler admission mutation off-Main through the shared storage worker. */
export async function admitCoreScheduler<I extends CoreSchedulerDraft>(
  db: Pick<CoreDb, 'dataRoot'>,
  input: I,
  prepare?: (input: I) => I | CoreSchedulerInput | Promise<I | CoreSchedulerInput>,
  _publicationGuard?: unknown
): Promise<CoreSchedulerResult> {
  const snapshot = structuredClone(input);
  const prepared = prepare ? await prepare(snapshot) : snapshot;
  try {
    if (prepared.mode === 'create') {
      const { timestamp, reasoningEffort, workerStorageChoice, credentialRef, ...entry } =
        prepared.entry;
      const createInput: CreateSchedulerAdmissionEntryInput = {
        ...entry,
        ...(reasoningEffort !== undefined ? { reasoningEffort } : null),
        ...(workerStorageChoice !== undefined ? { workerStorageChoice } : null),
        ...(credentialRef !== undefined ? { credentialRef } : null),
        ...(timestamp ? { now: () => timestamp } : null),
      };
      const created = await enqueueSchedulerAdmissionOffMain(
        db.dataRoot,
        createInput,
        prepared.caller
      );
      return { kind: 'queue', entry: created };
    }
    if (prepared.mode === 'retry') {
      const retried = await retryDeniedSchedulerAdmissionOffMain(db.dataRoot, {
        queueEntryId: prepared.queueEntryId,
        workspaceId: prepared.workspaceId,
        othersWaiting: prepared.othersWaiting,
      });
      return { kind: 'queue', entry: retried };
    }
    if (prepared.mode === 'cancel') {
      const cancelled = await cancelSchedulerAdmissionOffMain(db.dataRoot, {
        queueEntryId: prepared.queueEntryId,
        workspaceId: prepared.workspaceId,
      });
      return { kind: 'queue', entry: cancelled };
    }
    const denied = await denySchedulerAdmissionOffMain(db.dataRoot, {
      queueEntryId: prepared.queueEntryId,
      denialReason: prepared.denialReason,
    });
    return { kind: 'queue', entry: denied };
  } catch (error) {
    if (input.mode === 'create' && error instanceof OperationError) {
      throw new TurnStartValidationError(error.code, error.message, error.status);
    }
    throw error;
  }
}

/** Off-Main dependencies for Scheduler JSON operations (`scheduler.list`, `scheduler.retry`, `scheduler.cancel`). */
export interface SchedulerAdmissionOperationDependencies {
  readonly dataRoot?: string | undefined;
  readonly coreDb?: Pick<CoreDb, 'dataRoot'> | undefined;
  readonly runtimeConfig?: Pick<RuntimeConfigManager, 'current'> | undefined;
  /** Counts a retried entry among the Turns that wait. */
  readonly whileAdmitting: TurnExecution['whileAdmitting'];
}

function asThreadAccessEntry(context: OperationInvocationContext): ThreadAccessEntry {
  if (context.kind === 'bootstrap') {
    throw new OperationError('not_found', 'Thread not found.', 404);
  }
  return context;
}

/** Joins scheduler views and mutations strictly off-Main through shared storage, History, and Audit owners. */
export function createSchedulerAdmissionOperationImplementations(
  dependencies: SchedulerAdmissionOperationDependencies
) {
  const resolveDataRoot = (): string => {
    const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
    if (!dataRoot) {
      throw new OperationError(
        'operation_storage_unavailable',
        'Core scheduler storage is unavailable.',
        503
      );
    }
    return dataRoot;
  };

  const resolveThreadOwner = (dataRoot: string) => {
    if (!dependencies.runtimeConfig) {
      throw new OperationError(
        'operation_storage_unavailable',
        'Scheduler thread policy configuration is unavailable.',
        503
      );
    }
    return { dataRoot, runtimeConfig: dependencies.runtimeConfig };
  };

  const requireVisibleEntry = async (
    dataRoot: string,
    workspaceId: string,
    queueEntryId: string,
    context: OperationInvocationContext
  ): Promise<CoreSchedulerQueueEntry> => {
    const entry = await findSchedulerAdmissionForStartOffMain(dataRoot, {
      queueEntryId,
      turnId: queueEntryId,
    });
    if (!entry || entry.queueEntryId !== queueEntryId || entry.workspaceId !== workspaceId) {
      throw new OperationError('not_found', 'Thread not found.', 404);
    }
    await requireThreadAccess(
      resolveThreadOwner(dataRoot),
      asThreadAccessEntry(context),
      workspaceId,
      entry.threadId,
      'thread.read'
    );
    return entry;
  };

  return {
    'scheduler.list': async (input, context) => {
      try {
        const dataRoot = resolveDataRoot();
        const owner = resolveThreadOwner(dataRoot);
        const entryContext = asThreadAccessEntry(context);
        const workspaceId = input.workspaceId;

        const [queuedEntries, workspaceEntries] = await Promise.all([
          listQueuedSchedulerAdmissionsOffMain(dataRoot),
          listWorkspaceSchedulerAdmissionsOffMain(dataRoot, {
            workspaceId,
            statuses: ['queued', 'denied'],
          }),
        ]);
        const queuedPositions = new Map(
          queuedEntries.map((entry, index) => [entry.queueEntryId, index + 1])
        );

        const visibilityByThread = new Map<string, boolean>();
        const visibleEntries: CoreSchedulerQueueEntry[] = [];
        for (const entry of workspaceEntries) {
          let visible = visibilityByThread.get(entry.threadId);
          if (visible === undefined) {
            const audience = await getThreadAudience(
              workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
              entry.threadId
            );
            visible =
              audience !== null &&
              mayUseThread(owner, entryContext, workspaceId, audience, 'thread.read');
            visibilityByThread.set(entry.threadId, visible);
          }
          if (visible) visibleEntries.push(entry);
        }

        const items = visibleEntries.map((entry) => ({
          queueEntryId: entry.queueEntryId,
          requestId: entry.requestId,
          workspaceId: entry.workspaceId,
          threadId: entry.threadId,
          turnId: entry.turnId,
          requestedAgentId: entry.requestedAgentId,
          profileRef: entry.profileRef,
          modelId: entry.modelId,
          enqueuedAt: entry.enqueuedAt,
          status: entry.status,
          denialReason: entry.denialReason,
          queuePosition:
            entry.status === 'queued' ? (queuedPositions.get(entry.queueEntryId) ?? null) : null,
        }));

        return ListSchedulerAdmissionsResponseSchema.parse({ items });
      } catch (error) {
        if (error instanceof OperationError) throw error;
        if (
          error instanceof SchedulerAdmissionTransitionError ||
          error instanceof StoreRecordNotFoundError ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError
        ) {
          throw new OperationError(
            'scheduler_admissions_failed',
            publishedErrorMessage(error),
            400,
            { cause: error }
          );
        }
        throw error;
      }
    },

    'scheduler.retry': async (input, context) => {
      try {
        const dataRoot = resolveDataRoot();
        const { workspaceId, queueEntryId } = input;
        const actingActor = publicOperationActor(context);
        const auditRequestId =
          context.publicRequestId ?? ('requestId' in context ? context.requestId : null);
        const { turnId } = await requireVisibleEntry(dataRoot, workspaceId, queueEntryId, context);
        // A refused start ends its Turn, and an ended Turn never runs again. The entry would wait for good.
        const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
        if (isSealedTurnTerminal((await getTurnMetadata(history, turnId)).status))
          throw new OperationError(
            'scheduler_admission_retry_failed',
            'The Turn of this entry has ended. Send the work again to start a new one.',
            409
          );
        const published = await dependencies.whileAdmitting((othersWaiting) =>
          admitCoreScheduler(
            { dataRoot },
            { mode: 'retry', queueEntryId, workspaceId, othersWaiting },
            async (request) => {
              await requireVisibleEntry(dataRoot, workspaceId, queueEntryId, context);
              return request;
            }
          )
        );
        const retried = published.entry;
        await recordWorkspaceAuditEvent(dataRoot, {
          workspaceId,
          threadId: retried.threadId,
          turnId: retried.turnId,
          actor: { kind: 'user', id: actingActor.userId },
          ...(context.authentication ? { authentication: context.authentication } : {}),
          requestId: auditRequestId,
          action: 'scheduler.admission.retry',
          resource: `scheduler-admission:${retried.queueEntryId}`,
          outcome: 'succeeded',
          summary: 'Scheduler admission retried.',
        });
        return { retried: true };
      } catch (error) {
        if (error instanceof OperationError) throw error;
        if (
          error instanceof SchedulerAdmissionTransitionError ||
          error instanceof StoreRecordNotFoundError ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError
        ) {
          throw new OperationError(
            'scheduler_admission_retry_failed',
            publishedErrorMessage(error),
            400,
            { cause: error }
          );
        }
        throw error;
      }
    },

    'scheduler.cancel': async (input, context) => {
      try {
        const dataRoot = resolveDataRoot();
        const { workspaceId, queueEntryId } = input;
        const actingActor = publicOperationActor(context);
        const auditRequestId =
          context.publicRequestId ?? ('requestId' in context ? context.requestId : null);
        const entry = await requireVisibleEntry(dataRoot, workspaceId, queueEntryId, context);
        const publicationIssue =
          entry.triggerActor.kind === 'automation' &&
          (await scheduledHistoryPublicationIssue(dataRoot, entry));
        const published = await admitCoreScheduler(
          { dataRoot },
          { mode: 'cancel', queueEntryId, workspaceId },
          async (request) => {
            await requireVisibleEntry(dataRoot, workspaceId, queueEntryId, context);
            return request;
          }
        );
        const cancelled = published.entry;
        if (!publicationIssue) {
          try {
            await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), cancelled.turnId, {
              outcome: 'cancelled',
              error: {
                code: 'turn_cancelled',
                message: 'Queued Turn was cancelled before preparation.',
              },
              completedAt: new Date().toISOString(),
              items: [],
              requestId: cancelled.requestId,
            });
          } catch (error) {
            // If no product Turn was created yet (pre-anchor cancel), cancelling the queue entry suffices.
            if (
              !(error instanceof StoreRecordNotFoundError) &&
              !(error instanceof OperationError && error.code === 'not_found')
            ) {
              throw error;
            }
          }
        }
        await recordWorkspaceAuditEvent(dataRoot, {
          workspaceId,
          threadId: cancelled.threadId,
          turnId: publicationIssue ? null : cancelled.turnId,
          actor: { kind: 'user', id: actingActor.userId },
          ...(context.authentication ? { authentication: context.authentication } : {}),
          requestId: auditRequestId,
          action: 'scheduler.admission.cancel',
          resource: `scheduler-admission:${cancelled.queueEntryId}`,
          outcome: 'cancelled',
          summary: 'Scheduler admission cancelled.',
        });
        return { cancelled: true };
      } catch (error) {
        if (error instanceof OperationError) throw error;
        if (
          error instanceof SchedulerAdmissionTransitionError ||
          error instanceof StoreRecordNotFoundError ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError
        ) {
          throw new OperationError(
            'scheduler_admission_cancel_failed',
            publishedErrorMessage(error),
            400,
            { cause: error }
          );
        }
        throw error;
      }
    },
  } satisfies Pick<OperationImplementations, keyof typeof SCHEDULER_OPERATION_DEFINITIONS>;
}
