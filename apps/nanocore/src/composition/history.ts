import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { registerArtifactFileRoutes } from '../artifact-file-routes.js';
import { createArtifactOperations } from '../artifact-operations.js';
import type { AttentionSource } from '../attention.js';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../auth/operation-authorizer.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { artifactReviewAttention, pendingRequestAttention } from '../history-attention.js';
import { publicOperationActor } from '../operation-contract.js';
import {
  createCommandIntentCheck,
  createPendingRequestOperationImplementations,
  type EvaluateGateActorAuthority,
  passesCommandIntentCheck,
} from '../pending-request-operations.js';
import { settleInterruptedCommands } from '../runtime/approved-commands.js';
import { startGateExpirySweep } from '../runtime/gate.js';
import { mayReadItem, workspaceHistory } from '../runtime/work-history.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import { createThreadOperations } from '../thread-operations.js';
import { type ReferenceAudience, registerTurnEventRoutes } from '../turn-event-routes.js';
import { createTurnOperations } from '../turn-operations.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** History: Threads, Turns, Items, their events, and the requests that wait for a person. */
export function createHistoryModule(services: CoreServices): CoreModule {
  const { admission, dataRoot, fileAdmission, runtimeConfig } = services;
  const mayReadReference: ReferenceAudience = (item, { workspaceId, caller }) =>
    mayReadItem(workspaceHistory(dataRoot, workspaceId, caller), item.id);
  // The operation engine loaded the authority facts that these checks read.
  const mayDecide = (
    actor: Actor,
    workspaceId: string,
    policyOperation: 'approval.respond' | 'review.apply'
  ) =>
    authorizeWorkspace(admission, actor, workspaceId, { mutating: true, policyOperation }) !== null;
  const authorityOf: EvaluateGateActorAuthority = ({ actor, workspaceId, policyOperation }) => ({
    isDeploymentAdministrator: isCurrentDeploymentAdministrator(admission, actor),
    policyPermits: mayDecide(actor, workspaceId, policyOperation),
    policyVersionId: policyVersion(runtimeConfig.current(), workspaceId),
  });
  const checkCommandIntent = createCommandIntentCheck(services.commandIntentChecks);
  const attention: AttentionSource = async (request) => {
    const { workspaceId } = request;
    const actor = publicOperationActor(request.context);
    const actorAuthority = await authorityOf({
      actor,
      workspaceId,
      policyOperation: 'approval.respond',
    });
    return [
      ...(actorAuthority.policyPermits
        ? await pendingRequestAttention(
            dataRoot,
            request,
            { actorId: actor.userId, actorAuthority },
            (gate) => passesCommandIntentCheck(() => checkCommandIntent(gate, actor))
          )
        : []),
      ...(mayDecide(actor, workspaceId, 'review.apply')
        ? await artifactReviewAttention(dataRoot, request)
        : []),
    ];
  };
  const expiry = { stop: () => {} };
  return {
    owner: 'History',
    operations: {
      ...createArtifactOperations(dataRoot, fileAdmission),
      ...createThreadOperations(dataRoot, {
        mayReadReference,
        attention,
        mayRead: (context, workspaceId, policyOperation) =>
          authorizeWorkspace(admission, publicOperationActor(context), workspaceId, {
            mutating: false,
            policyOperation,
          }) !== null,
      }),
      ...createTurnOperations(dataRoot),
      ...createPendingRequestOperationImplementations({
        dataRoot,
        resolveWorkspaceTarget: (workspaceId) => workspaceTarget(dataRoot, workspaceId),
        evaluateActorAuthority: authorityOf,
        checkCommandIntent,
      }),
    },
    attention,
    routes: (app) => {
      registerArtifactFileRoutes({ app, owner: admission, fileAdmission });
      registerTurnEventRoutes({ app, owner: admission, mayReadReference });
    },
    recover: () => settleInterruptedCommands(dataRoot),
    start: () => {
      expiry.stop = startGateExpirySweep({
        dataRoot,
        listWorkspaceTargets: () => activeWorkspaceTargets(dataRoot),
        onError: (error) => console.warn('Expired requests could not be closed.', error),
      }).stop;
    },
    stop: async () => expiry.stop(),
  };
}

/** Identifies the Policy that is in force for one Workspace. */
function policyVersion(
  config: ReturnType<CoreServices['runtimeConfig']['current']>,
  workspaceId: string
): string {
  return sha256CanonicalJson({
    server: config.openKitConfig.policy?.mediation ?? null,
    workspace: findWorkspaceConfig(config, workspaceId)?.config.workspace.policy?.mediation ?? null,
  });
}
