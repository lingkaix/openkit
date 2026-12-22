import { isDeepStrictEqual } from 'node:util';
import {
  allocateEntityId,
  isSealedTurnTerminal,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import type { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { isCurrentDeploymentAdministrator } from '../auth/operation-authorizer.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type GateReadCaller,
  getGate,
  type PendingRequestRecord,
  projectApprovalRequest,
} from '../runtime/gate.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import { getActiveTurn, getTurnMetadata, workspaceHistory } from '../runtime/work-history.js';
import { createTurn, endTurn } from '../runtime/work-history-writes.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  checkResourcePolicyCommandIntent,
  isResourcePolicyRequest,
  ResourcePolicyChangeSchema,
  type ResourcePolicyRequestDependencies,
  ResourcePolicyRequestIntentSchema,
  raiseResourcePolicyRequest,
} from './resource-policy-requests.js';

/** Existing config and Gate services without opening synchronous SQLite handles on Main. */
function resourcePolicyDependencies(
  dependencies: Pick<
    OperationInvocationDependencies,
    'coreDb' | 'store' | 'runtimeConfigOperations'
  >,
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
    manager: services.manager,
    files: services.filesForActor(actor),
  };
}

/** Checks this intent at the existing human review seam; all other requests keep their owners. */
export function checkResourcePolicyOperationIntent(
  dependencies: Parameters<typeof resourcePolicyDependencies>[0],
  _sqlite: unknown,
  record: PendingRequestRecord,
  actor: Actor
): void {
  if (!isResourcePolicyRequest(record)) return;
  checkResourcePolicyCommandIntent(resourcePolicyDependencies(dependencies, actor), record, actor);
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

/** Prepares native request and confirmed application handlers; all storage reads/writes run off-Main. */
export function createResourcePolicyOperationImplementations(
  dependencies: OperationInvocationDependencies
) {
  return {
    'workspace.resource-access-request': async (
      input: {
        workspaceId: string;
        threadId: string;
        requestId: string;
        change: Omit<z.input<typeof ResourcePolicyChangeSchema>, 'expectedRevision'>;
      },
      context: AdmittedOperationContext
    ) => {
      try {
        const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
        const configServices = dependencies.runtimeConfigOperations;
        if (!dataRoot || !configServices) {
          throw new OperationError(
            'resource_policy_unavailable',
            'Workspace resource Policy is unavailable.',
            503
          );
        }
        const worker = context.kind === 'worker';
        const responsibleUserId = worker
          ? responsibleUserIdForActor(context.actor)
          : context.actor.userId;
        if (!responsibleUserId) {
          throw new OperationError(WORKSPACE_ACCESS_DENIED.code, 'Workspace access denied.', 403);
        }
        const actor = worker
          ? { kind: 'session' as const, userId: responsibleUserId }
          : context.actor;
        const isAdmin = !worker && isCurrentDeploymentAdministrator({ dataRoot }, context.actor);
        const gateCaller: GateReadCaller = {
          actorId: responsibleUserId,
          actorAuthority: {
            isDeploymentAdministrator: isAdmin,
            policyPermits: true,
            policyVersionId: 'resource-policy',
          },
        };
        const historyCaller: StorageCaller = worker
          ? CORE_CALLER
          : {
              kind: 'user',
              userId: responsibleUserId,
              isDeploymentAdministrator: isAdmin,
            };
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

        const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
        const prior = await getGate(dataRoot, target, input.requestId, gateCaller);
        if (prior) {
          if (
            !isResourcePolicyRequest(prior) ||
            prior.workspaceId !== input.workspaceId ||
            prior.threadId !== input.threadId
          ) {
            throw new PendingRequestCommandError(
              'idempotency_key_conflict',
              'This request has different captured terms.',
              409
            );
          }
          const captured = prior.governedIntent;
          const oldChange = ResourcePolicyChangeSchema.parse(captured?.change);
          const { expectedRevision: _, ...oldTerms } = oldChange;
          if (
            !isDeepStrictEqual(oldTerms, input.change) ||
            !isDeepStrictEqual(captured?.origin, origin)
          ) {
            throw new PendingRequestCommandError(
              'idempotency_key_conflict',
              'This request has different captured terms.',
              409
            );
          }
          return resourcePolicyRequestView(prior);
        }

        const files = configServices.filesForActor(actor);
        const file = files.readFile(`workspaces/${input.workspaceId}/workspace.jsonc`);
        const change = ResourcePolicyChangeSchema.parse({
          ...input.change,
          expectedRevision: file.file.revision,
        });

        const historyScope = workspaceHistory(dataRoot, input.workspaceId, historyCaller);
        const now = new Date().toISOString();
        let raisingTurnId: string;
        let agentId: string | null = null;
        let createdPersonTurn = false;

        if (worker) {
          const turn = await getTurnMetadata(historyScope, context.lineage.turnId).catch(
            () => null
          );
          if (!turn || !turn.agentId || isSealedTurnTerminal(turn.status)) {
            throw new PendingRequestCommandError(
              WORKSPACE_ACCESS_DENIED.code,
              'Current Worker responsibility is unavailable.',
              403
            );
          }
          raisingTurnId = turn.id;
          agentId = turn.agentId;
        } else {
          const activeTurn = await getActiveTurn(historyScope, input.threadId);
          if (activeTurn) {
            throw new PendingRequestCommandError(
              'thread_busy',
              'The request Thread has a Turn in flight.',
              409
            );
          }
          raisingTurnId = allocateEntityId('tu');
          await createTurn(historyScope, {
            turn: {
              id: raisingTurnId,
              owner: { kind: 'workspace', workspaceId: input.workspaceId },
              threadId: input.threadId,
              triggerActor: { kind: 'user', id: responsibleUserId },
              error: null,
              configVersion: null,
              startedAt: null,
              completedAt: null,
              durationMs: null,
            },
            preview: 'Request resource access change',
            start: true,
          });
          createdPersonTurn = true;
        }

        const raised = {
          requestId: input.requestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          raisingTurnId,
          requestItemId: allocateEntityId('it'),
          requesterKind: worker ? ('worker' as const) : ('person' as const),
          responsibleUserId,
          agentId,
          launchId: worker ? context.lineage.launchId : null,
          now,
        };
        ResourcePolicyRequestIntentSchema.parse({
          operation: 'workspace.resource-access-change',
          change,
          origin,
        });

        try {
          const record = await raiseResourcePolicyRequest(
            { dataRoot, gateCaller },
            raised,
            change,
            origin
          );
          if (createdPersonTurn) {
            await endTurn(
              workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER),
              raisingTurnId,
              {
                outcome: 'completed',
              }
            );
          }
          return resourcePolicyRequestView(record);
        } catch (error) {
          if (createdPersonTurn) {
            await endTurn(
              workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER),
              raisingTurnId,
              {
                outcome: 'failed',
                error: {
                  code: 'resource_policy_request_failed',
                  message: 'Resource Policy request could not be recorded.',
                },
              }
            ).catch(() => {});
          }
          throw error;
        }
      } catch (error) {
        if (error instanceof PendingRequestCommandError) {
          throw new OperationError(error.code, error.message, error.status, { cause: error });
        }
        throw error;
      }
    },
    'workspace.resource-access-apply': async (
      _input: {
        workspaceId: string;
        threadId: string;
        approvalRequestId: string;
        confirmation: string;
      },
      context: AdmittedOperationContext
    ) => {
      if (context.kind === 'worker') {
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Workspace resource Policy application requires a person.',
          403
        );
      }
      // Fail closed BEFORE any storage read until Gate exposes protected claim/finish transitions.
      throw new OperationError(
        'resource_policy_unavailable',
        'Resource Policy approval claim/finish operation is not wired on Gate yet.',
        503
      );
    },
  };
}
