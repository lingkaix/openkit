import { isDeepStrictEqual } from 'node:util';
import {
  allocateEntityId,
  isSealedTurnTerminal,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import type { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type PendingRequestRecord,
  preflightPendingRequest,
  projectApprovalRequest,
} from '../runtime/gate.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import { launchForTurn } from '../storage/turn-launch-records.js';
import {
  applyResourcePolicyRequest,
  checkResourcePolicyCommandIntent,
  isResourcePolicyRequest,
  ResourcePolicyChangeSchema,
  type ResourcePolicyRequestDependencies,
  ResourcePolicyRequestIntentSchema,
  raiseResourcePolicyRequest,
  readPendingRequestRowFromSqlite,
} from './resource-policy-requests.js';

/** Existing config and Gate services for one Workspace database lifetime. */
function resourcePolicyDependencies(
  dependencies: Pick<
    OperationInvocationDependencies,
    'coreDb' | 'store' | 'runtimeConfigOperations'
  >,
  workspaceDb: ResourcePolicyRequestDependencies['workspaceDb'],
  actor: Actor
): ResourcePolicyRequestDependencies {
  const services = dependencies.runtimeConfigOperations;
  if (!dependencies.coreDb || !dependencies.store || !services)
    throw new PendingRequestCommandError(
      'resource_policy_unavailable',
      'Workspace resource Policy is unavailable.',
      503
    );
  return {
    coreDb: dependencies.coreDb,
    store: dependencies.store,
    workspaceDb,
    manager: services.manager,
    files: services.filesForActor(actor),
  };
}

/** Checks this intent at the existing human review seam; all other requests keep their owners. */
export function checkResourcePolicyOperationIntent(
  dependencies: Parameters<typeof resourcePolicyDependencies>[0],
  sqlite: import('better-sqlite3').Database,
  record: PendingRequestRecord,
  actor: Actor
): void {
  if (!isResourcePolicyRequest(record)) return;
  checkResourcePolicyCommandIntent(
    resourcePolicyDependencies(dependencies, { sqlite }, actor),
    record,
    actor
  );
}

/** Presents only the canonical approval and its caller-captured terms; incomplete lineage stays inspect-only. */
function resourcePolicyRequestView(record: PendingRequestRecord) {
  const approval = projectApprovalRequest(record);
  if (!approval)
    throw new PendingRequestCommandError(
      'recovery_required',
      'The resource Policy request is unavailable.',
      409
    );
  return { ...approval, change: ResourcePolicyChangeSchema.parse(record.governedIntent?.change) };
}

/** Prepares native request and confirmed application handlers; public definitions supply their one admission. */
export function createResourcePolicyOperationImplementations(
  dependencies: OperationInvocationDependencies
) {
  const withDatabase = async <T>(
    workspaceId: string,
    run: (db: ResourcePolicyRequestDependencies['workspaceDb']) => T
  ): Promise<Awaited<T>> => {
    if (!dependencies.repositoryWorkspaceDb)
      throw new OperationError(
        'resource_policy_unavailable',
        'Workspace resource Policy is unavailable.',
        503
      );
    const db = dependencies.repositoryWorkspaceDb(workspaceId);
    try {
      return await run(db);
    } catch (error) {
      if (error instanceof PendingRequestCommandError)
        throw new OperationError(error.code, error.message, error.status, { cause: error });
      throw error;
    } finally {
      db.sqlite.close();
    }
  };
  return {
    'workspace.resource-access-request': (
      input: {
        workspaceId: string;
        threadId: string;
        requestId: string;
        change: Omit<z.input<typeof ResourcePolicyChangeSchema>, 'expectedRevision'>;
      },
      context: AdmittedOperationContext
    ) =>
      withDatabase(input.workspaceId, async (db) => {
        const worker = context.kind === 'worker';
        const responsibleUserId = worker
          ? responsibleUserIdForActor(context.actor)
          : context.actor.userId;
        if (!responsibleUserId)
          throw new OperationError(WORKSPACE_ACCESS_DENIED.code, 'Workspace access denied.', 403);
        const actor = worker
          ? { kind: 'session' as const, userId: responsibleUserId }
          : context.actor;
        const services = resourcePolicyDependencies(dependencies, db, actor);
        const origin = worker
          ? { kind: 'worker' as const, lineage: context.lineage }
          : {
              kind: 'public' as const,
              actor: {
                userId: actor.userId,
                kind: actor.kind,
                ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
                ...(actor.tokenId ? { tokenId: actor.tokenId } : {}),
                ...(actor.tokenScope ? { tokenScope: actor.tokenScope } : {}),
                ...(actor.tokenWorkspaceIds ? { tokenWorkspaceIds: actor.tokenWorkspaceIds } : {}),
                ...(actor.adminTokenId ? { adminTokenId: actor.adminTokenId } : {}),
              },
            };
        const prior = readPendingRequestRowFromSqlite(db.sqlite, input.requestId);
        if (prior) {
          if (
            !isResourcePolicyRequest(prior) ||
            prior.workspaceId !== input.workspaceId ||
            prior.threadId !== input.threadId
          )
            throw new PendingRequestCommandError(
              'idempotency_key_conflict',
              'This request has different captured terms.',
              409
            );
          const captured = prior.governedIntent;
          const oldChange = ResourcePolicyChangeSchema.parse(captured?.change);
          const { expectedRevision: _, ...oldTerms } = oldChange;
          if (
            !isDeepStrictEqual(oldTerms, input.change) ||
            !isDeepStrictEqual(captured?.origin, origin)
          )
            throw new PendingRequestCommandError(
              'idempotency_key_conflict',
              'This request has different captured terms.',
              409
            );
          return resourcePolicyRequestView(prior);
        }
        const file = services.files.readFile(`workspaces/${input.workspaceId}/workspace.jsonc`);
        const change = ResourcePolicyChangeSchema.parse({
          ...input.change,
          expectedRevision: file.file.revision,
        });
        const turn = worker ? services.store.getTurnById(context.lineage.turnId) : null;
        if (
          worker &&
          (!turn ||
            launchForTurn(db.sqlite, turn) !== context.lineage.launchId ||
            !turn.agentId ||
            isSealedTurnTerminal(turn.status))
        )
          throw new PendingRequestCommandError(
            WORKSPACE_ACCESS_DENIED.code,
            'Current Worker responsibility is unavailable.',
            403
          );
        if (
          !worker &&
          services.store
            .listThreadTurns(input.workspaceId, input.threadId)
            .some(
              (row: { readonly status: Parameters<typeof isSealedTurnTerminal>[0] }) =>
                !isSealedTurnTerminal(row.status)
            )
        )
          throw new PendingRequestCommandError(
            'thread_busy',
            'The request Thread has a Turn in flight.',
            409
          );
        if (!worker) {
          throw new PendingRequestCommandError(
            'resource_policy_unavailable',
            'Person-initiated resource Policy request requires History turn creation on the shared path.',
            503
          );
        }
        const now = new Date().toISOString();
        const raised = {
          requestId: input.requestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          raisingTurnId: turn!.id,
          requestItemId: allocateEntityId('it'),
          requesterKind: 'worker' as const,
          responsibleUserId,
          agentId: turn!.agentId ?? null,
          launchId: context.lineage.launchId,
          now,
        };
        ResourcePolicyRequestIntentSchema.parse({
          operation: 'workspace.resource-access-change',
          change,
          origin,
        });
        const existing = readPendingRequestRowFromSqlite(db.sqlite, raised.requestId);
        if (existing) {
          preflightPendingRequest({
            requestId: raised.requestId,
            workspaceId: raised.workspaceId,
            threadId: raised.threadId,
            kind: 'approval',
            responsibleUserId: raised.responsibleUserId,
          });
          return resourcePolicyRequestView(existing);
        }
        const record = await raiseResourcePolicyRequest(services, raised, change, origin);
        return resourcePolicyRequestView(record);
      }),
    'workspace.resource-access-apply': (
      input: {
        workspaceId: string;
        threadId: string;
        approvalRequestId: string;
        confirmation: string;
      },
      context: AdmittedOperationContext
    ) =>
      withDatabase(input.workspaceId, async (db) => {
        if (context.kind === 'worker')
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'A human with current workspace.configure authority must confirm the approved request.',
            403
          );
        const result = await applyResourcePolicyRequest(
          resourcePolicyDependencies(dependencies, db, context.actor),
          {
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            requestId: input.approvalRequestId,
            confirmation: input.confirmation,
            actor: context.actor,
          }
        );
        return {
          approvalRequestId: input.approvalRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          savedRevision: result.saved.file.revision,
          reloadStatus: result.reload.status,
        };
      }),
  };
}
