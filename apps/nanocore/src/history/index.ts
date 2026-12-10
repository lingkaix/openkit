import { isCurrentDeploymentAdministrator } from '../auth/operation-authorizer.js';
import { isThreadVisible } from '../auth/thread-visibility.js';
import { type FsStore, StoreRecordNotFoundError } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { GoalCommandError } from '../runtime/goal-error.js';
import {
  executeGoalOperation,
  type GoalOwnerServices,
  readNativeGoalView,
} from '../runtime/goal-owner.js';
import {
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
} from '../runtime/idempotent-command.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import {
  answerPendingRequest,
  claimOrRefuseGrant,
  denyPendingRequest,
  finishPendingExecution,
  readPendingRequest,
  withdrawPendingRequest,
} from '../runtime/pending-requests.js';
import { publishSecurityAlarm, readSecurityAlarmPublication } from '../security/publication.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { SecurityTriggerRefusal } from '../storage/security-trigger-codecs.js';
import { createThreadOperationImplementations } from '../thread-operation-implementations.js';
import { createThread } from '../thread-routes.js';
import { bindHistoryPort, type HistoryPort, type HistoryRefusalCode } from './history-port.js';

export * from './history-port.js';

/** Composition wiring inputs for NanoCore's production P06 `HistoryPort`. */
export interface ProductionHistoryPortOptions {
  readonly store: FsStore;
  readonly coreDb: CoreDb;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  readonly runtimeConfigManager?: OperationInvocationDependencies['runtimeConfigManager'];
  readonly goalServices?: GoalOwnerServices;
}

function classifyHistoryError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: HistoryRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    if (error.commit === 'unknown') {
      return { status: 'unknown-after-post', code: 'recovery_required', message: error.message };
    }
    return { status: 'refused-before-post', code: 'recovery_required', message: error.message };
  }
  if (error instanceof SecurityTriggerRefusal) {
    return {
      status: 'refused-before-post',
      code: 'security_publication_forbidden',
      message: error.message,
    };
  }
  if (error instanceof IdempotencyKeyConflictError) {
    return { status: 'refused-before-post', code: 'idempotency_conflict', message: error.message };
  }
  if (error instanceof StoreRecordNotFoundError) {
    return { status: 'refused-before-post', code: 'not_found', message: error.message };
  }
  if (
    error instanceof GoalCommandError ||
    error instanceof PendingRequestCommandError ||
    error instanceof OperationError
  ) {
    const rawCode = error.code;
    if (rawCode === 'not_found') {
      return { status: 'refused-before-post', code: 'not_found', message: error.message };
    }
    if (rawCode === WORKSPACE_ACCESS_DENIED.code || error.status === 403) {
      return { status: 'refused-before-post', code: 'access_denied', message: error.message };
    }
    if (rawCode.includes('plan') || rawCode.includes('stale') || rawCode.includes('revision')) {
      return { status: 'refused-before-post', code: 'stale_plan_revision', message: error.message };
    }
    if (rawCode.includes('handoff')) {
      return { status: 'refused-before-post', code: 'handoff_mismatch', message: error.message };
    }
    if (rawCode === 'recovery_required') {
      return { status: 'refused-before-post', code: 'recovery_required', message: error.message };
    }
    return { status: 'refused-before-post', code: 'invalid_request', message: error.message };
  }
  return {
    status: 'refused-before-post',
    code: 'invalid_request',
    message: error instanceof Error ? error.message : 'History operation failed.',
  };
}

/** Creates the production P06 `HistoryPort` bound to NanoCore's Thread, PendingRequest, Goal, and Security owners. */
export function createProductionHistoryPort(options: ProductionHistoryPortOptions): HistoryPort {
  const threadOperations = createThreadOperationImplementations({
    store: options.store,
    inflightCommands: options.inflightCommands,
    coreDb: options.coreDb,
    repositoryWorkspaceDb: options.repositoryWorkspaceDb,
    ...(options.runtimeConfigManager !== undefined
      ? { runtimeConfigManager: options.runtimeConfigManager }
      : {}),
  });

  return bindHistoryPort({
    createThread: (request, actor) =>
      createThread(
        request,
        { store: options.store, inflightCommands: options.inflightCommands },
        actor.userId,
        {
          kind: 'public',
          actor,
          actorRef: { kind: 'user', id: actor.userId },
          scope: { kind: 'workspace', workspaceId: request.workspaceId },
        }
      ),
    readThread: async (owner, threadId, actor) => {
      if (owner.kind === 'server') {
        if (!isCurrentDeploymentAdministrator(options.coreDb, actor)) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Server Thread requires deployment administrator authority.',
            403
          );
        }
        return options.store.getServerThread(threadId);
      }
      const thread = options.store.getThread(owner.workspaceId, threadId);
      const visible = isThreadVisible(
        options.store,
        thread,
        actor.userId,
        isCurrentDeploymentAdministrator(options.coreDb, actor)
      );
      if (!visible) {
        throw new OperationError('not_found', 'Thread not found.', 404);
      }
      return thread;
    },
    readTimeline: (request, actor, recheckAdmission) =>
      threadOperations['thread.timeline'](request, {
        kind: 'public',
        actor,
        actorRef: { kind: 'user', id: actor.userId },
        scope: { kind: 'workspace', workspaceId: request.workspaceId },
        ...(recheckAdmission !== undefined ? { recheckAdmission } : {}),
      }),
    appendItem: (item) =>
      item.owner.kind === 'server'
        ? options.store.createServerItem(item)
        : options.store.createItem(item),
    decidePendingRequest: async (input) => {
      const workspaceDb = options.repositoryWorkspaceDb(input.workspaceId);
      const now = input.now ?? new Date().toISOString();
      if (input.kind === 'answer') {
        return answerPendingRequest(
          workspaceDb.sqlite,
          input.requestId,
          input.actor,
          input.answers,
          now,
          input.decisionContext
        );
      }
      if (input.kind === 'deny') {
        return denyPendingRequest(
          workspaceDb.sqlite,
          input.requestId,
          input.actor,
          now,
          input.decisionContext
        );
      }
      return withdrawPendingRequest(workspaceDb.sqlite, input.requestId, input.actor, now);
    },
    claimApprovalGrant: async (input) => {
      const workspaceDb = options.repositoryWorkspaceDb(input.workspaceId);
      const now = input.now ?? new Date().toISOString();
      if (input.stage === 'claim') {
        if (input.expectedCallDigest !== undefined) {
          const current = readPendingRequest(workspaceDb.sqlite, input.requestId);
          if (
            current &&
            current.argumentsDigest !== null &&
            current.argumentsDigest !== input.expectedCallDigest
          ) {
            throw new PendingRequestCommandError(
              'invalid_request',
              'Captured approval digest does not match.',
              409
            );
          }
        }
        return claimOrRefuseGrant(
          workspaceDb.sqlite,
          input.requestId,
          input.actor,
          now,
          input.evaluate,
          input.decisionContext
        );
      }
      return finishPendingExecution(
        workspaceDb.sqlite,
        input.requestId,
        input.disposition,
        input.reason,
        input.heldResult,
        now
      );
    },
    executeGoalCommand: (operation, value, context) => {
      const workspaceId = (value as { readonly workspaceId: string }).workspaceId;
      const workspaceDb = options.repositoryWorkspaceDb(workspaceId);
      return executeGoalOperation(operation, value, context, options.store, workspaceDb, {
        coreDb: options.coreDb,
        ...options.goalServices,
      });
    },
    readGoalView: async (workspaceId, goalId) => {
      const workspaceDb = options.repositoryWorkspaceDb(workspaceId);
      return readNativeGoalView(workspaceDb, goalId);
    },
    readSecurityFinding: (input) =>
      readSecurityAlarmPublication({
        coreDb: options.coreDb,
        store: options.store,
        ...input,
      }),
    publishSecurityFinding: (input) =>
      publishSecurityAlarm({
        coreDb: options.coreDb,
        store: options.store,
        requestId: input.requestId,
      }),
    classifyFailure: classifyHistoryError,
  });
}
