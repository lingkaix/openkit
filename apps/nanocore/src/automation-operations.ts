import type {
  AUTOMATION_OPERATION_DEFINITIONS,
  AutomationHistoryResponse,
} from '@openkit/app-api-schemas';
import { verifyCurrentDeploymentAdminOffMain } from './auth/nanohost-transport-native.js';
import {
  AutomationMutationError,
  AutomationRecordNotFoundError,
  AutomationScheduleUnavailableError,
  type AutomationStore,
  scheduledHistoryPublicationIssue,
  type UserStorageCaller,
} from './lib/automation-store.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import type { OperationImplementations } from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import { getThread, workspaceHistory } from './runtime/work-history.js';
import type { CoreDb } from './storage/db.js';
import { matchesOccurrence, RECURRING_DEADLINE_MS } from './storage/recurring-records.js';
import { findSchedulerAdmissionForStartOffMain } from './storage/scheduler-storage-ops.js';
import { CORE_CALLER, type StorageCaller } from './storage/storage-caller.js';
import { workspaceTarget } from './storage/workspace-target.js';

/** Off-Main dependencies for Automation JSON operations. */
export interface AutomationOperationDependencies {
  readonly automationStore?: AutomationStore | undefined;
  readonly coreDb?: Pick<CoreDb, 'dataRoot'> | undefined;
  readonly dataRoot?: string | undefined;
}

/** Joins fixed-interval operations to the durable Workspace schedule owner. */
export function createAutomationOperationImplementations(
  dependencies: AutomationOperationDependencies
) {
  const store = dependencies.automationStore!;
  const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot ?? store.coreDb.dataRoot;
  const resolveCaller = async (
    context: Parameters<OperationImplementations['automation.list']>[1]
  ): Promise<StorageCaller> => {
    if (context.kind !== 'public') return CORE_CALLER;
    const isAdmin = (await verifyCurrentDeploymentAdminOffMain(dataRoot, context.actor))
      .isDeploymentAdministrator;
    return {
      kind: 'user',
      userId: context.actor.userId,
      isDeploymentAdministrator: isAdmin,
    };
  };
  const requirePersonCaller = async (
    context: Parameters<OperationImplementations['automation.create']>[1]
  ): Promise<UserStorageCaller> => {
    const caller = await resolveCaller(context);
    if (caller.kind !== 'user') {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    return caller;
  };
  return {
    'automation.list': async (_input, context) => {
      const workspaceIds =
        context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : [];
      // Authorization has already selected these Workspaces. Refuse a held fence
      // before metadata reads; the store repeats the lease check before OPEN.
      try {
        store.refuseFencedScheduleRead(workspaceIds);
        await requireWorkspaceRecords(workspaceIds);
        const caller = await resolveCaller(context);
        return {
          items: await store.listAuthorizedAutomations(workspaceIds, caller),
        };
      } catch (error) {
        if (error instanceof AutomationScheduleUnavailableError)
          throw new OperationError('unavailable', error.message, 503, { cause: error });
        throw error;
      }
    },
    'automation.history': async (input, context) => {
      await requireAdmittedSchedule(input.automationId, context);
      const caller = await resolveCaller(context);
      let history: Awaited<ReturnType<typeof store.listHistory>>;
      try {
        history = await store.listHistory(
          input.automationId,
          input.limit,
          input.before,
          context.resolvedLineage!.workspaceId,
          caller
        );
      } catch (error) {
        if (error instanceof AutomationScheduleUnavailableError)
          throw new OperationError('unavailable', error.message, 503, { cause: error });
        throw error;
      }
      const items: AutomationHistoryResponse['items'] = [];
      for (const entry of history.items) {
        if (entry.kind === 'expired-range') {
          items.push(entry);
          continue;
        }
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
            ? await findSchedulerAdmissionForStartOffMain(dataRoot, record)
            : null;
        const queued = original && matchesOccurrence(entry.record, original) ? original : null;

        const code =
          outcome?.kind === 'refused'
            ? outcome.reason === 'thread_busy'
              ? 'admission_failed'
              : outcome.reason
            : 'accepted';
        const publicationIssue =
          outcome?.kind !== 'refused' && !entry.turnPublished
            ? 'turn_missing'
            : original && !queued
              ? 'turn_contradictory'
              : queued
                ? await scheduledHistoryPublicationIssue(dataRoot, queued, caller)
                : null;
        items.push({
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
            publicationIssue,
            ...(!outcome ? { publicationUncertainSince: record.createdAt } : {}),
          },
        });
      }
      return { items, nextBefore: history.nextBefore };
    },
    'automation.create': async (input, context) => {
      const caller = await requirePersonCaller(context);
      await requireWorkspaceRecords([input.workspaceId]);
      await requireThread(input.workspaceId, input.threadId, caller);
      return await store.createAutomation(
        {
          caller,
          authentication: context.authentication,
          revalidate: async () => {
            await context.recheckAdmission?.();
            await requireWorkspaceRecords([input.workspaceId]);
            await requireThread(input.workspaceId, input.threadId, caller);
          },
        },
        input
      );
    },
    'automation.update': async (input, context) => {
      const caller = await requirePersonCaller(context);
      try {
        await requireAdmittedSchedule(input.automationId, context);
        const workspaceId = context.resolvedLineage!.workspaceId;
        if (input.threadId) await requireThread(workspaceId, input.threadId, caller);
        const { automationId, ...mutation } = input;
        return await store.updateAutomation(
          {
            caller,
            authentication: context.authentication,
            revalidate: async () => {
              await context.recheckAdmission?.();
              await requireAdmittedSchedule(automationId, context);
              if (input.threadId) await requireThread(workspaceId, input.threadId, caller);
            },
          },
          workspaceId,
          automationId,
          mutation
        );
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
      const caller = await requirePersonCaller(context);
      try {
        await requireAdmittedSchedule(input.automationId, context);
        const workspaceId = context.resolvedLineage!.workspaceId;
        await store.deleteAutomation(
          {
            caller,
            authentication: context.authentication,
            revalidate: async () => {
              await context.recheckAdmission?.();
              await requireAdmittedSchedule(input.automationId, context);
            },
          },
          workspaceId,
          input.automationId
        );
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
  /** A schedule targets an existing Thread visible to the acting caller in its admitted Workspace. */
  async function requireThread(
    workspaceId: string,
    threadId: string,
    caller: StorageCaller
  ): Promise<void> {
    try {
      await getThread(workspaceHistory(dataRoot, workspaceId, caller), threadId);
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
      for (const workspaceId of workspaceIds) {
        await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
      }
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
    await workspaceTarget(dataRoot, lineage.workspaceId, { access: 'read' });
  }
}

/** Reads only Automation ownership for the closed resolver before protected content admission. */
export function readAutomationOperationLineage(
  store: import('./lib/automation-store.js').AutomationStore | undefined,
  id: string
) {
  return store?.getAutomationLineage(id) ?? null;
}
