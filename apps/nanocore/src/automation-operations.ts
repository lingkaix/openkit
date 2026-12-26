import type {
  AUTOMATION_OPERATION_DEFINITIONS,
  AutomationHistoryResponse,
  AutomationRecord,
} from '@openkit/app-api-schemas';
import { isCanonicalUserActiveOffMain } from './auth/identity-port.js';
import {
  AutomationMutationError,
  AutomationRecordNotFoundError,
  AutomationScheduleUnavailableError,
  type AutomationStore,
  type UserStorageCaller,
  type VisibleSchedule,
} from './lib/automation-store.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import {
  type OperationImplementations,
  publicOperationActor,
  stillReadableWorkspaces,
} from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import { evaluateTurnStartAuthority, type ThreadAccessOwner } from './runtime/thread-access.js';
import { getThread, getThreadAudience, workspaceHistory } from './runtime/work-history.js';
import type { CoreDb } from './storage/db.js';
import { RECURRING_DEADLINE_MS } from './storage/recurring-records.js';
import type { StorageCaller } from './storage/storage-caller.js';
import { APPROVED_STORAGE_REFUSALS } from './storage/storage-refusals.js';
import { workspaceTarget } from './storage/workspace-target.js';

/** Entries on one page of the history, when the caller names no number. */
const HISTORY_PAGE = 50;

/** Off-Main dependencies for Automation JSON operations. */
export interface AutomationOperationDependencies {
  readonly automationStore?: AutomationStore | undefined;
  readonly access?: ThreadAccessOwner;
  readonly coreDb?: Pick<CoreDb, 'dataRoot'> | undefined;
  readonly dataRoot?: string | undefined;
}

/** Joins fixed-interval operations to the durable Workspace schedule owner. */
export function createAutomationOperationImplementations(
  dependencies: AutomationOperationDependencies
) {
  const store = dependencies.automationStore!;
  const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot ?? store.coreDb.dataRoot;
  const personAuth = async (
    context: Parameters<OperationImplementations['automation.create']>[1],
    checkTarget: (caller: UserStorageCaller) => Promise<void>
  ) => {
    const { selfMemoryAccess: _memory, ...actor } = publicOperationActor(context);
    if (!(await isCanonicalUserActiveOffMain(dataRoot, actor.userId))) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    const caller = () => {
      if (context.caller.kind !== 'user')
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.message,
          403
        );
      return context.caller;
    };
    return {
      actor,
      authentication: context.authentication,
      // Read the caller again after admission refreshes the person's Thread restrictions.
      get caller() {
        return caller();
      },
      revalidate: async () => {
        await context.recheckAdmission?.();
        await checkTarget(caller());
      },
    };
  };
  const toPublicRecord = (record: VisibleSchedule): AutomationRecord => {
    if (record.detailsHidden === true) return record;
    const { authorization: _authorization, detailsHidden: _hidden, ...publicRecord } = record;
    return publicRecord;
  };
  return {
    'automation.list': async (_input, context) => {
      const workspaceIds =
        context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : [];
      try {
        await requireWorkspaceRecords(workspaceIds);
        const caller = context.caller;
        const found = await store.listAuthorizedAutomations(workspaceIds, caller);
        const readable = await stillReadableWorkspaces(context);
        return {
          items: found
            .filter(({ workspaceId }) => readable.has(workspaceId))
            .map((record) => toPublicRecord(record)),
        };
      } catch (error) {
        if (error instanceof AutomationScheduleUnavailableError)
          throw new OperationError('unavailable', error.message, 503, { cause: error });
        throw error;
      }
    },
    'automation.history': async (input, context) => {
      await requireAdmittedSchedule(input.automationId, context);
      const caller = context.caller;
      let history: Awaited<ReturnType<typeof store.listHistory>>;
      try {
        history = await store.listHistory(
          input.automationId,
          input.limit ?? HISTORY_PAGE,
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
          source,
          generation: _generation,
          inputDigest: _digest,
          ...record
        } = entry.record;
        const { decision, reservation } = entry;
        const code =
          outcome?.kind === 'refused'
            ? outcome.reason === 'thread_busy'
              ? 'admission_failed'
              : outcome.reason
            : 'accepted';
        const state: AutomationHistoryResponse['items'][number] extends infer Item
          ? Item extends { kind: 'occurrence'; record: { state: infer S } }
            ? S
            : never
          : never =
          decision.kind === 'accepted'
            ? decision.disposition === 'cancelled'
              ? 'cancelled'
              : decision.disposition === 'expired'
                ? 'expired'
                : 'admission-accepted'
            : decision.kind === 'refused'
              ? decision.disposition === 'cancelled'
                ? 'cancelled'
                : decision.disposition === 'expired'
                  ? 'expired'
                  : 'admission-failed'
              : decision.state === 'recovery_required' || decision.state === 'cancellation_pending'
                ? 'recovery_required'
                : 'pending';
        const publicationIssue =
          decision.kind === 'accepted'
            ? decision.publicationIssue
            : decision.kind === 'undecided'
              ? decision.publicationIssue
              : null;
        const linkAccepted = decision.kind === 'accepted';
        const showQueueKey =
          linkAccepted ||
          (decision.kind === 'refused' &&
            (decision.disposition === 'cancelled' || decision.disposition === 'expired') &&
            reservation !== null);
        items.push({
          kind: 'occurrence',
          record: {
            ...record,
            source: source.kind,
            deadline: new Date(
              Date.parse(record.scheduledAt) + RECURRING_DEADLINE_MS
            ).toISOString(),
            state,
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
            turnId: linkAccepted ? record.turnId : null,
            queueEntryId: showQueueKey ? record.queueEntryId : null,
            resolvedSelection: reservation?.modelId
              ? {
                  agentId: reservation.requestedAgentId,
                  profileId: reservation.profileRef,
                  modelId: reservation.modelId,
                }
              : null,
            schedulerStatus: reservation?.status ?? null,
            publicationIssue,
            ...(!outcome || decision.kind === 'undecided'
              ? { publicationUncertainSince: record.createdAt }
              : {}),
          },
        });
      }
      return { items, nextBefore: history.nextBefore };
    },
    'automation.create': async (input, context) => {
      const checkTarget = async (caller: UserStorageCaller) => {
        await requireWorkspaceRecords([input.workspaceId]);
        await requireThread(input.workspaceId, input.threadId, caller);
      };
      const auth = await personAuth(context, checkTarget);
      await checkTarget(auth.caller);
      return toPublicRecord(await store.createAutomation(auth, input));
    },
    'automation.update': async (input, context) => {
      try {
        const { automationId, ...mutation } = input;
        await requireAdmittedSchedule(automationId, context);
        const workspaceId = context.resolvedLineage!.workspaceId;
        const auth = await personAuth(context, async (caller) => {
          await requireAdmittedSchedule(automationId, context);
          if (!input.threadId && input.status !== 'active') return;
          // Check visibility before answering any question about a proposed target.
          const current = await store.getAutomation(automationId, workspaceId, caller);
          if (current.detailsHidden) return; // Storage refuses changes to hidden details.
          if (input.threadId) await requireThread(workspaceId, input.threadId, caller);
          const movesActiveSchedule =
            input.status === undefined &&
            input.threadId !== current.threadId &&
            current.runsForUserId === caller.userId;
          if (input.status === 'active' || movesActiveSchedule) {
            await requireStart(
              workspaceId,
              input.threadId ?? current.threadId,
              automationId,
              caller
            );
          }
        });
        return toPublicRecord(
          await store.updateAutomation(auth, workspaceId, automationId, mutation)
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
      try {
        const checkTarget = () => requireAdmittedSchedule(input.automationId, context);
        const auth = await personAuth(context, checkTarget);
        await checkTarget();
        await store.deleteAutomation(
          auth,
          context.resolvedLineage!.workspaceId,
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
  /** Starting uses the proposed starter's ordinary Turn authority, just like each later run. */
  async function requireStart(
    workspaceId: string,
    threadId: string,
    id: string,
    caller: UserStorageCaller
  ) {
    const audience = await getThreadAudience(
      workspaceHistory(dataRoot, workspaceId, caller),
      threadId
    );
    if (!audience)
      throw new OperationError(
        'automation_target_not_found',
        'Schedule target Thread not found.',
        404
      );
    if (audience.thread.visibility === 'private') return;
    const allowed = await evaluateTurnStartAuthority(
      dependencies.access!,
      {
        workspaceId,
        triggerActor: { kind: 'automation', id, responsibleUserId: caller.userId },
        credentialRef: null,
        serverAdminTokenId: null,
      },
      { kind: 'audience', audience }
    );
    if (!allowed)
      throw new OperationError(
        'forbidden',
        APPROVED_STORAGE_REFUSALS.automation_member_required_to_start.message,
        403
      );
  }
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
