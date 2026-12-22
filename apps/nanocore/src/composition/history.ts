import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../auth/operation-authorizer.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { OperationError } from '../operation-error.js';
import { createPendingRequestOperationImplementations } from '../pending-request-operations.js';
import { isCommandIntentApproval, startGateExpirySweep } from '../runtime/gate.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import { createThreadOperations } from '../thread-operations.js';
import { registerTurnEventRoutes } from '../turn-event-routes.js';
import { createTurnOperations } from '../turn-operations.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** History: Threads, Turns, Items, their events, and the requests that wait for a person. */
export function createHistoryModule(services: CoreServices): CoreModule {
  const { admission, dataRoot, runtimeConfig } = services;
  const expiry = { stop: () => {} };
  return {
    owner: 'History',
    operations: {
      ...createThreadOperations(dataRoot),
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
        checkCommandIntent: (record) => {
          // The owner of the intended command re-checks it here; no owner is composed yet.
          if (isCommandIntentApproval(record))
            throw new OperationError(
              'pending_request_check_unavailable',
              'The command of this request cannot be checked now.',
              503
            );
        },
      }),
    },
    routes: (app) => registerTurnEventRoutes({ app, owner: admission }),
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
