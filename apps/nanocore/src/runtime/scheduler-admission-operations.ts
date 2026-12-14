import { join } from 'node:path';
import type { SCHEDULER_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { ListSchedulerAdmissionsResponseSchema } from '@openkit/app-api-schemas';
import { z } from 'zod';
import { publishedErrorMessage } from '../api-errors.js';
import { prepareWorkspaceAuditEvent } from '../audit-events.js';
import { isCurrentDeploymentAdministrator } from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import type { FsStore } from '../lib/store.js';
import { StoreRecordNotFoundError } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import type {
  OperationImplementations,
  OperationInvocationContext,
} from '../operation-contract.js';
import { OperationError, TurnStartValidationError } from '../operation-error.js';
import {
  listQueuedSchedulerAdmissionEntries,
  listSchedulerAdmissionEntriesForWorkspace,
  requireSchedulerAdmissionEntry,
  SchedulerAdmissionTransitionError,
} from '../scheduler-records.js';
import {
  type CoreSchedulerDraft,
  type CoreSchedulerInput,
  CoreSchedulerInputSchema,
  type CoreSchedulerResult,
} from '../storage/control-store-admission-codecs.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { recurringTurnPublicationIssue } from './recurring-turn-publication.js';
import { terminalizeGovernedWorkerTurn } from './worker-turn-failure.js';
/** Original complete Core scheduler business admission; preparation still follows native open. */
export async function admitCoreScheduler<I extends CoreSchedulerDraft>(
  db: CoreDb,
  input: I,
  prepare?: (input: I) => I | CoreSchedulerInput | Promise<I | CoreSchedulerInput>,
  publicationGuard?: Parameters<ReturnType<typeof getControlStoreWorkerClient>['products']>[2]
): Promise<CoreSchedulerResult> {
  const snapshot = structuredClone(input);
  const serverRoot = join(db.dataRoot, 'server');
  const scopePath = join(serverRoot, 'db', 'core.sqlite');
  const database = `core:${scopePath}`;
  const client = getControlStoreWorkerClient();
  await client.open({
    database,
    path: scopePath,
    dataRoot: db.dataRoot,
    create: false,
    initialize: 'core',
    productOwner: { kind: 'server' },
    contentMount: {
      root: join(serverRoot, 'evidence', 'backend'),
      mount: 'backend-evidence',
      knowledgeBaseId: null,
    },
  });
  const prepared = prepare ? await prepare(snapshot) : snapshot;
  const ready = CoreSchedulerInputSchema.parse(
    prepared.mode === 'create'
      ? {
          ...prepared,
          entry: {
            ...prepared.entry,
            timestamp: prepared.entry.timestamp ?? new Date().toISOString(),
          },
        }
      : prepared
  );
  try {
    return await client.transition(
      database,
      { kind: 'scheduler-work', input: ready },
      ...(publicationGuard ? ([publicationGuard] as const) : [])
    );
  } catch (error) {
    if (input.mode === 'create' && error instanceof OperationError)
      throw new TurnStartValidationError(error.code, error.message, error.status);
    throw error;
  }
}

/** Joins scheduler views and mutations without changing queue or audit ownership. */
export function createSchedulerAdmissionOperationImplementations(
  dependencies: Pick<OperationInvocationDependencies, 'coreDb' | 'store' | 'repositoryWorkspaceDb'>
) {
  const { repositoryWorkspaceDb } = dependencies;
  // Native invocation admits Core storage before entering this family.
  const coreDb = dependencies.coreDb!;
  /** Current administrator audience comes only from the credential owner. */
  function administratorEligible(context: OperationInvocationContext): boolean {
    return context.kind === 'public' && isCurrentDeploymentAdministrator(coreDb, context.actor);
  }
  return {
    'scheduler.list': (input, context) => {
      const actor = context.actorRef;
      try {
        const workspaceId = input.workspaceId;
        const store = dependencies.store!;

        store.getWorkspace(workspaceId);

        const queuedPositions = new Map(
          listQueuedSchedulerAdmissionEntries(coreDb).map((entry, index) => [
            entry.queueEntryId,
            index + 1,
          ])
        );
        const viewerUserId = actor.id;
        const items = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          workspaceId,
          statuses: ['queued', 'denied'],
        })
          .filter((entry) =>
            isThreadIdVisible(
              store,
              workspaceId,
              entry.threadId,
              viewerUserId,
              administratorEligible(context)
            )
          )
          .map((entry) => ({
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
        if (
          error instanceof SchedulerAdmissionTransitionError ||
          error instanceof StoreRecordNotFoundError ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError
        )
          throw new OperationError(
            'scheduler_admissions_failed',
            publishedErrorMessage(error),
            400,
            { cause: error }
          );
        throw error;
      }
    },
    'scheduler.retry': async (input, context) => {
      const actor = context.actorRef;
      try {
        const workspaceId = input.workspaceId;
        const queueEntryId = input.queueEntryId;
        const store = dependencies.store!;

        store.getWorkspace(workspaceId);

        requireVisibleSchedulerAdmissionEntry(
          coreDb,
          store,
          workspaceId,
          queueEntryId,
          actor.id,
          administratorEligible(context)
        );

        const published = await admitCoreScheduler(
          coreDb,
          { mode: 'retry', queueEntryId, workspaceId, actor: context.actor },
          (request) => {
            store.getWorkspace(workspaceId);
            requireVisibleSchedulerAdmissionEntry(
              coreDb,
              store,
              workspaceId,
              queueEntryId,
              actor.id,
              administratorEligible(context)
            );
            return request;
          }
        );
        if (published.kind !== 'queue')
          throw new Error('Scheduler publication returned another family.');
        const retried = published.entry;
        const workspaceDb = repositoryWorkspaceDb!(workspaceId);
        try {
          const event = prepareWorkspaceAuditEvent({
            workspaceDb,
            workspaceId,
            threadId: retried.threadId,
            turnId: retried.turnId,
            requestId: retried.requestId,
            action: 'scheduler.admission.retry',
            resource: `scheduler-admission:${retried.queueEntryId}`,
            outcome: 'succeeded',
            summary: 'Scheduler admission retried.',
          });
          await getControlStoreWorkerClient().standaloneAudit(workspaceDb, {
            workspaceId,
            stage: 'scheduler.admission.retry',
            event,
          });
        } finally {
          workspaceDb.sqlite.close();
        }

        return { retried: true };
      } catch (error) {
        if (error instanceof OperationError) {
          throw error;
        }
        if (
          error instanceof SchedulerAdmissionTransitionError ||
          error instanceof StoreRecordNotFoundError ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError
        )
          throw new OperationError(
            'scheduler_admission_retry_failed',
            publishedErrorMessage(error),
            400,
            { cause: error }
          );
        throw error;
      }
    },
    'scheduler.cancel': async (input, context) => {
      const actor = context.actorRef;

      try {
        const workspaceId = input.workspaceId;
        const queueEntryId = input.queueEntryId;
        const store = dependencies.store!;

        store.getWorkspace(workspaceId);

        requireVisibleSchedulerAdmissionEntry(
          coreDb,
          store,
          workspaceId,
          queueEntryId,
          actor.id,
          administratorEligible(context)
        );

        const entry = requireSchedulerAdmissionEntry(coreDb, queueEntryId);
        const publicationIssue =
          entry.triggerActor.kind === 'automation' &&
          recurringTurnPublicationIssue(coreDb, store, entry);
        const published = await admitCoreScheduler(
          coreDb,
          { mode: 'cancel', queueEntryId, workspaceId, actor: context.actor },
          (request) => {
            store.getWorkspace(workspaceId);
            requireVisibleSchedulerAdmissionEntry(
              coreDb,
              store,
              workspaceId,
              queueEntryId,
              actor.id,
              administratorEligible(context)
            );
            return request;
          }
        );
        if (published.kind !== 'queue')
          throw new Error('Scheduler publication returned another family.');
        const cancelled = published.entry;
        if (!publicationIssue)
          await terminalizeGovernedWorkerTurn({
            store,
            turnId: cancelled.turnId,
            launchId: null,
            requestId: cancelled.requestId,
            completedAt: new Date().toISOString(),
            outcome: 'cancelled',
            errorCode: 'turn_cancelled',
            message: 'Queued Turn was cancelled before preparation.',
          });
        const workspaceDb = repositoryWorkspaceDb!(workspaceId);
        try {
          const event = prepareWorkspaceAuditEvent({
            workspaceDb,
            workspaceId,
            threadId: cancelled.threadId,
            turnId: publicationIssue ? null : cancelled.turnId,
            requestId: cancelled.requestId,
            action: 'scheduler.admission.cancel',
            resource: `scheduler-admission:${cancelled.queueEntryId}`,
            outcome: 'cancelled',
            summary: 'Scheduler admission cancelled.',
          });
          await getControlStoreWorkerClient().standaloneAudit(workspaceDb, {
            workspaceId,
            stage: 'scheduler.admission.cancel',
            event,
          });
        } finally {
          workspaceDb.sqlite.close();
        }

        return { cancelled: true };
      } catch (error) {
        if (error instanceof OperationError) {
          throw error;
        }
        if (
          error instanceof SchedulerAdmissionTransitionError ||
          error instanceof StoreRecordNotFoundError ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError
        )
          throw new OperationError(
            'scheduler_admission_cancel_failed',
            publishedErrorMessage(error),
            400,
            { cause: error }
          );
        throw error;
      }
    },
  } satisfies Pick<OperationImplementations, keyof typeof SCHEDULER_OPERATION_DEFINITIONS>;
}

/**
 * Loads one same-Workspace admission and refuses missing, mismatched, or inaccessible ids
 * with a nondisclosing 404 before mutation.
 *
 * @param coreDb Open server-scope Core database handle.
 * @param store Request-scoped workspace store.
 * @param workspaceId Workspace that already authorized the request.
 * @param queueEntryId Queue entry id from the route.
 * @param userId Authenticated viewer.
 * @returns Admission entry visible to the viewer in this Workspace.
 * @throws OperationError when the entry is missing, mismatched, or not visible.
 */
function requireVisibleSchedulerAdmissionEntry(
  coreDb: CoreDb,
  store: FsStore,
  workspaceId: string,
  queueEntryId: string,
  userId: string | undefined,
  administratorEligible: boolean
): ReturnType<typeof requireSchedulerAdmissionEntry> {
  const lineage = coreDb.sqlite
    .prepare(
      'SELECT workspace_id, thread_id FROM scheduler_admission_entries WHERE queue_entry_id = ? AND workspace_id = ?'
    )
    .get(queueEntryId, workspaceId) as { workspace_id: string; thread_id: string } | undefined;
  if (
    !lineage ||
    !isThreadIdVisible(store, workspaceId, lineage.thread_id, userId, administratorEligible)
  ) {
    throw new OperationError('not_found', 'Thread not found.', 404);
  }
  return requireSchedulerAdmissionEntry(coreDb, queueEntryId, { workspaceId });
}
