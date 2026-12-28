import { isDeepStrictEqual } from 'node:util';
import {
  allocateEntityId,
  isSealedTurnTerminal,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import type { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import type { ConfigurationRevisionService } from '../config/index.js';
import type { CoreMode } from '../config/mode.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  type AsyncRuntimeConfigFileService,
  RuntimeConfigFileServiceError,
} from '../config/runtime-config-files.js';
import {
  type GateReadCaller,
  getGate,
  type PendingRequestRecord,
  projectApprovalRequest,
} from '../history/gate.js';
import { PendingRequestCommandError } from '../history/pending-request-error.js';
import { getActiveTurn, getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { isCurrentDeploymentAdministrator } from './operation-authorizer.js';
import {
  applyResourcePolicyRequest,
  checkResourcePolicyCommandIntentAsync,
  isResourcePolicyRequest,
  ResourcePolicyChangeSchema,
  type ResourcePolicyRequestDependencies,
  ResourcePolicyRequestIntentSchema,
  raiseResourcePolicyRequest,
  readWorkspacePolicyHeadForResourceRequest,
  validateWorkspaceResourcePolicyGroups,
} from './resource-policy-requests.js';

/** Minimal dependencies for Workspace resource Policy request, review check, and confirmed apply. */
export interface ResourcePolicyOperationDependencies {
  readonly dataRoot?: string | undefined;
  readonly coreDb?: { readonly dataRoot: string } | undefined;
  readonly mode?: CoreMode | undefined;
  readonly revisions?: ConfigurationRevisionService | undefined;
  readonly runtimeConfigOperations?:
    | {
        readonly manager: RuntimeConfigManager;
        readonly filesForActor: (
          actor: Actor,
          workspaceId: string
        ) => Pick<AsyncRuntimeConfigFileService, 'readFile' | 'updateFile'>;
      }
    | undefined;
}

/** Existing config, revision, and Gate services without opening synchronous SQLite handles on Main. */
function resourcePolicyDependencies(
  dependencies: ResourcePolicyOperationDependencies,
  actor: Actor,
  workspaceId: string
): ResourcePolicyRequestDependencies {
  const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
  const services = dependencies.runtimeConfigOperations;
  if (!dataRoot || !services) {
    throw new PendingRequestCommandError(
      'resource_policy_unavailable',
      'Workspace resource Policy is unavailable.',
      503
    );
  }
  return {
    dataRoot,
    mode: dependencies.mode,
    revisions: dependencies.revisions,
    manager: services.manager,
    files: services.filesForActor(actor, workspaceId),
  };
}

/** Checks this governed intent asynchronously at human review; unrelated records are refused. */
export async function checkResourcePolicyOperationIntentAsync(
  dependencies: ResourcePolicyOperationDependencies,
  record: PendingRequestRecord,
  actor: Actor
): Promise<void> {
  if (!isResourcePolicyRequest(record)) {
    throw new PendingRequestCommandError(
      'invalid_request',
      'The pending request is not a Workspace resource Policy request.',
      400
    );
  }
  await checkResourcePolicyCommandIntentAsync(
    resourcePolicyDependencies(dependencies, actor, record.workspaceId),
    record,
    actor
  );
}

/** Presents only the canonical approval and its caller-captured terms; incomplete lineage stays inspect-only. */
function resourcePolicyRequestView(record: PendingRequestRecord) {
  const approval = projectApprovalRequest(record);
  if (!approval) {
    throw new PendingRequestCommandError(
      'recovery_required',
      'The resource Policy request is unavailable.',
      409
    );
  }
  return { ...approval, change: ResourcePolicyChangeSchema.parse(record.governedIntent?.change) };
}

function mapResourcePolicyError(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (
    error instanceof PendingRequestCommandError ||
    error instanceof StorageOperationRefusalError ||
    error instanceof RuntimeConfigFileServiceError
  ) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  throw error;
}

/** Prepares native request and confirmed application handlers; all storage reads/writes run off-Main. */
export function createResourcePolicyOperationImplementations(
  dependencies: ResourcePolicyOperationDependencies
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
        const actor: Actor = worker
          ? { kind: 'session', userId: responsibleUserId }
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
            prior.threadId !== input.threadId ||
            !prior.governedIntent
          ) {
            throw new PendingRequestCommandError(
              'idempotency_key_conflict',
              'This request has different captured terms.',
              409
            );
          }
          const captured = prior.governedIntent;
          const oldChange = ResourcePolicyChangeSchema.parse(captured.change);
          const { expectedRevision: _, ...oldTerms } = oldChange;
          if (
            !isDeepStrictEqual(oldTerms, input.change) ||
            !isDeepStrictEqual(captured.origin, origin)
          ) {
            throw new PendingRequestCommandError(
              'idempotency_key_conflict',
              'This request has different captured terms.',
              409
            );
          }
          return resourcePolicyRequestView(prior);
        }

        const requestDeps = resourcePolicyDependencies(dependencies, actor, input.workspaceId);
        const head = await readWorkspacePolicyHeadForResourceRequest(
          requestDeps,
          input.workspaceId
        );
        const change = ResourcePolicyChangeSchema.parse({
          ...input.change,
          expectedRevision: head.headRevisionId,
        });
        if (change.replacement?.groups?.length) {
          validateWorkspaceResourcePolicyGroups(head.document, change.replacement);
        }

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
            { dataRoot, gateCaller, revisions: requestDeps.revisions, current: head.document },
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
        mapResourcePolicyError(error);
      }
    },

    'workspace.resource-access-apply': async (
      input: {
        workspaceId: string;
        threadId: string;
        approvalRequestId: string;
        confirmation: string;
      },
      context: AdmittedOperationContext
    ) => {
      try {
        if (context.kind === 'worker') {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Workspace resource Policy application requires a person.',
            403
          );
        }
        const requestDeps = resourcePolicyDependencies(
          dependencies,
          context.actor,
          input.workspaceId
        );
        return await applyResourcePolicyRequest(requestDeps, {
          requestId: input.approvalRequestId,
          publicRequestId: context.publicRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          actor: context.actor,
          confirmation: input.confirmation,
          recheckAdmission: context.recheckAdmission,
        });
      } catch (error) {
        mapResourcePolicyError(error);
      }
    },
  };
}
