import type {
  AUTOMATION_OPERATION_DEFINITIONS,
  AutomationHistoryResponse,
} from '@openkit/app-api-schemas';
import { verifyCurrentDeploymentAdminOffMain } from './auth/nanohost-transport-native.js';
import { isThreadIdVisible } from './auth/thread-visibility.js';
import {
  AutomationMutationError,
  AutomationRecordNotFoundError,
  AutomationScheduleUnavailableError,
} from './lib/automation-store.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import { type OperationImplementations, publicOperationActor } from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { scheduledHistoryPublicationIssue } from './runtime/recurring-schedule-service.js';
import { getThread, workspaceHistory } from './runtime/work-history.js';
import { findSchedulerAdmissionForStart } from './scheduler-records.js';
import { matchesOccurrence, RECURRING_DEADLINE_MS } from './storage/recurring-records.js';
import { workspaceTarget } from './storage/workspace-target.js';
/** Joins fixed-interval operations to the durable Workspace schedule owner. */
export function createAutomationOperationImplementations(
  dependencies: Pick<OperationInvocationDependencies, 'automationStore' | 'coreDb' | 'store'>
) {
  const store = dependencies.automationStore!;
  return {
    'automation.list': async (_input, context) => {
      const workspaceIds =
        context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : [];
      // Authorization has already selected these Workspaces. Refuse a held fence
      // before metadata reads; the store repeats the lease check before OPEN.
      try {
        store.refuseFencedScheduleRead(workspaceIds);
        await requireWorkspaceRecords(workspaceIds);
        return {
          items: await store.listAuthorizedAutomations(workspaceIds),
        };
      } catch (error) {
        if (error instanceof AutomationScheduleUnavailableError)
          throw new OperationError('unavailable', error.message, 503, { cause: error });
        throw error;
      }
    },
    'automation.history': async (input, context) => {
      await requireAdmittedSchedule(input.automationId, context);
      let history: Awaited<ReturnType<typeof store.listHistory>>;
      try {
        history = await store.listHistory(
          input.automationId,
          input.limit,
          input.before,
          context.resolvedLineage!.workspaceId
        );
      } catch (error) {
        if (error instanceof AutomationScheduleUnavailableError)
          throw new OperationError('unavailable', error.message, 503, { cause: error });
        throw error;
      }
      const items: AutomationHistoryResponse['items'] = history.items.map((entry) => {
        if (entry.kind === 'expired-range') return entry;
        const {
          outcome,
          initiatedBy: _initiator,
          source: _source,
          generation: _generation,
          inputDigest: _digest,
          ...record
        } = entry.record;
        const accepted = outcome?.kind === 'accepted';
        const original =
          outcome?.kind !== 'refused'
            ? findSchedulerAdmissionForStart(dependencies.coreDb!, record)
            : null;
        const queued = original && matchesOccurrence(entry.record, original) ? original : null;

        const code =
          outcome?.kind === 'refused'
            ? outcome.reason === 'thread_busy'
              ? 'admission_failed'
              : outcome.reason
            : 'accepted';
        return {
          kind: 'occurrence',
          record: {
            ...record,
            deadline: new Date(
              Date.parse(record.scheduledAt) + RECURRING_DEADLINE_MS
            ).toISOString(),
            state: accepted ? 'admission-accepted' : outcome ? 'admission-failed' : 'pending',
            attempts: outcome
              ? [
                  {
                    number: 1,
                    at: outcome.at,
                    code,
                    summary: outcome.kind === 'refused' ? outcome.reason : code,
                  },
                ]
              : [],
            terminalAt: outcome?.at ?? null,
            turnId: accepted ? record.turnId : null,
            queueEntryId: accepted ? record.queueEntryId : null,
            resolvedSelection: queued?.modelId
              ? {
                  agentId: queued.requestedAgentId,
                  profileId: queued.profileRef,
                  modelId: queued.modelId,
                }
              : null,
            schedulerStatus: queued?.status ?? null,
            publicationIssue:
              outcome?.kind !== 'refused' && !entry.turnPublished
                ? 'turn_missing'
                : original && !queued
                  ? 'turn_contradictory'
                  : queued
                    ? scheduledHistoryPublicationIssue(dependencies.store!, queued)
                    : null,
            ...(!outcome ? { publicationUncertainSince: record.createdAt } : {}),
          },
        };
      });
      return { items, nextBefore: history.nextBefore };
    },
    'automation.create': async (input, context) => {
      const actor = publicOperationActor(context);
      await requireWorkspaceRecords([input.workspaceId]);
      await requireThread(input.workspaceId, input.threadId, actor.userId, context);
      return await store.createAutomation(actor.userId, input, {
        actor,
        authentication: context.authentication,
        revalidate: async () => {
          await context.recheckAdmission?.();
          await requireWorkspaceRecords([input.workspaceId]);
          await requireThread(input.workspaceId, input.threadId, actor.userId, context);
        },
      });
    },
    'automation.update': async (input, context) => {
      const actor = publicOperationActor(context);
      try {
        await requireAdmittedSchedule(input.automationId, context);
        if (input.threadId)
          await requireThread(
            context.resolvedLineage!.workspaceId,
            input.threadId,
            actor.userId,
            context
          );
        const { automationId, ...mutation } = input;
        return await store.updateAutomation(actor.userId, automationId, mutation, {
          actor,
          authentication: context.authentication,
          revalidate: async () => {
            await context.recheckAdmission?.();
            await requireAdmittedSchedule(automationId, context);
            if (input.threadId)
              await requireThread(
                context.resolvedLineage!.workspaceId,
                input.threadId,
                actor.userId,
                context
              );
          },
        });
      } catch (error) {
        if (error instanceof AutomationMutationError)
          throw new OperationError('automation_conflict', error.message, 409, { cause: error });
        if (
          error instanceof AutomationRecordNotFoundError ||
          error instanceof StoreRecordNotFoundError
        )
          throw new OperationError('automation_update_failed', error.message, 404, {
            cause: error,
          });
        throw error;
      }
    },
    'automation.delete': async (input, context) => {
      const actor = publicOperationActor(context);
      try {
        await requireAdmittedSchedule(input.automationId, context);
        await store.deleteAutomation(actor.userId, input.automationId, {
          actor,
          authentication: context.authentication,
          revalidate: async () => {
            await context.recheckAdmission?.();
            await requireAdmittedSchedule(input.automationId, context);
          },
        });
        return null;
      } catch (error) {
        if (error instanceof AutomationMutationError)
          throw new OperationError('automation_conflict', error.message, 409, { cause: error });
        if (
          error instanceof AutomationRecordNotFoundError ||
          error instanceof StoreRecordNotFoundError
        )
          throw new OperationError('automation_delete_failed', error.message, 404, {
            cause: error,
          });
        throw error;
      }
    },
  } satisfies Pick<OperationImplementations, keyof typeof AUTOMATION_OPERATION_DEFINITIONS>;
  /** A schedule targets an existing Thread in its admitted Workspace. */
  async function requireThread(
    workspaceId: string,
    threadId: string,
    userId: string,
    context: Parameters<OperationImplementations['automation.delete']>[1]
  ): Promise<void> {
    try {
      const isAdmin =
        context.kind === 'public' && dependencies.coreDb !== undefined
          ? (await verifyCurrentDeploymentAdminOffMain(dependencies.coreDb.dataRoot, context.actor))
              .isDeploymentAdministrator
          : false;
      if (dependencies.coreDb) {
        await getThread(
          workspaceHistory(dependencies.coreDb.dataRoot, workspaceId, {
            kind: 'user',
            userId,
            isDeploymentAdministrator: isAdmin,
          }),
          threadId
        );
        return;
      }
      dependencies.store!.getThread(workspaceId, threadId);
      if (!isThreadIdVisible(dependencies.store!, workspaceId, threadId, userId, isAdmin))
        throw new OperationError(
          'automation_target_not_found',
          'Schedule target Thread not found.',
          404
        );
    } catch (error) {
      if (!(error instanceof StoreRecordNotFoundError)) throw error;
      throw new OperationError(
        'automation_target_not_found',
        'Schedule target Thread not found.',
        404,
        { cause: error }
      );
    }
  }
  /** Collection and creation retain the former uncaught Workspace-record failure. */
  async function requireWorkspaceRecords(workspaceIds: readonly string[]): Promise<void> {
    try {
      if (dependencies.coreDb) {
        for (const workspaceId of workspaceIds) {
          await workspaceTarget(dependencies.coreDb.dataRoot, workspaceId, { access: 'read' });
        }
        return;
      }
      for (const workspaceId of workspaceIds) dependencies.store!.getWorkspace(workspaceId);
    } catch (error) {
      if (!(error instanceof StoreRecordNotFoundError)) throw error;
      throw new OperationError('internal_error', 'Internal Server Error', 500, { cause: error });
    }
  }
  /** Reuses the same minimum record selector after invocation has admitted its Workspace. */
  async function requireAdmittedSchedule(
    id: string,
    context: Parameters<OperationImplementations['automation.delete']>[1]
  ): Promise<void> {
    const lineage = await store.getAutomationLineage(id);
    const admitted = context.resolvedLineage;
    if (!admitted) throw new Error('Automation execution requires admitted lineage.');
    if (
      !lineage ||
      lineage.workspaceId !== admitted.workspaceId ||
      lineage.ownerUserId !== admitted.ownerUserId
    )
      throw new AutomationRecordNotFoundError(`Automation not found: ${id}`);
    if (dependencies.coreDb) {
      await workspaceTarget(dependencies.coreDb.dataRoot, lineage.workspaceId, { access: 'read' });
    } else {
      dependencies.store!.getWorkspace(lineage.workspaceId);
    }
  }
}

/** Reads only Automation ownership for the closed resolver before protected content admission. */
export function readAutomationOperationLineage(
  store: import('./lib/automation-store.js').AutomationStore | undefined,
  id: string
) {
  return store?.getAutomationLineage(id) ?? null;
}
