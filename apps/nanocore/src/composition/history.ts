import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { registerArtifactFileRoutes } from '../artifact-file-routes.js';
import { createArtifactOperations } from '../artifact-operations.js';
import { mayReadArtifact } from '../artifacts.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../auth/operation-authorizer.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { OperationError } from '../operation-error.js';
import { createPendingRequestOperationImplementations } from '../pending-request-operations.js';
import { isCommandIntentApproval, startGateExpirySweep } from '../runtime/gate.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import { createThreadOperations } from '../thread-operations.js';
import { type ReferenceAudience, registerTurnEventRoutes } from '../turn-event-routes.js';
import { createTurnOperations } from '../turn-operations.js';
import {
  checkVaultGrantCommandIntentAsync,
  isVaultGrantRequest,
} from '../vault/vault-grant-requests.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** History: Threads, Turns, Items, their events, and the requests that wait for a person. */
export function createHistoryModule(services: CoreServices): CoreModule {
  const { admission, dataRoot, fileAdmission, runtimeConfig } = services;
  // Other kinds of references stay hidden until their owner can tell who may see them.
  const mayReadReference: ReferenceAudience = async (item, { workspaceId, caller }) =>
    item.type === 'artifact-reference' &&
    (await mayReadArtifact(workspaceHistory(dataRoot, workspaceId, caller), item.artifactId));
  const expiry = { stop: () => {} };
  return {
    owner: 'History',
    operations: {
      ...createArtifactOperations(dataRoot, fileAdmission),
      ...createThreadOperations(dataRoot, mayReadReference),
      ...createTurnOperations(dataRoot),
      ...createPendingRequestOperationImplementations({
        dataRoot,
        resolveWorkspaceTarget: (workspaceId) => workspaceTarget(dataRoot, workspaceId),
        // The operation engine loaded the authority facts that these checks read.
        evaluateActorAuthority: ({ actor, workspaceId, policyOperation }) => ({
          isDeploymentAdministrator: isCurrentDeploymentAdministrator(admission, actor),
          policyPermits:
            authorizeWorkspace(admission, actor, workspaceId, {
              mutating: true,
              policyOperation,
            }) !== null,
          policyVersionId: policyVersion(runtimeConfig.current(), workspaceId),
        }),
        checkCommandIntent: async (record, actor) => {
          if (isVaultGrantRequest(record)) {
            await checkVaultGrantCommandIntentAsync(
              {
                coreDb: { dataRoot },
                dataRoot,
                vaultUnlockState: services.vault,
                runtimeConfig,
              },
              record,
              actor
            );
            return;
          }
          // Other command-intent owners re-check here once composed.
          if (isCommandIntentApproval(record))
            throw new OperationError(
              'pending_request_check_unavailable',
              'The command of this request cannot be checked now.',
              503
            );
        },
      }),
    },
    routes: (app) => {
      registerArtifactFileRoutes({ app, owner: admission, fileAdmission });
      registerTurnEventRoutes({ app, owner: admission, mayReadReference });
    },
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
