import type { FsStore } from '../lib/store.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  authorizedWorkspaceSet,
  authorizeWorkspace,
  evaluateProductAuthorization,
  isCurrentDeploymentAdministrator,
  requireThreadAudience,
} from './operation-authorizer.js';
import { bindPolicyPort, type PolicyPort } from './policy-port.js';

/** Composition wiring binding `authorizeWorkspace` and current Policy Kernel evaluators to P05 `PolicyPort`. */
export function createProductionPolicyPort(deps: {
  readonly coreDb: CoreDb;
  readonly store?: FsStore;
}): PolicyPort {
  return bindPolicyPort({
    authorizeWorkspace: (actor, workspaceId, access) =>
      authorizeWorkspace(deps.coreDb, actor, workspaceId, access),
    evaluateTarget: ({ actor, target, operation, mutating, now }) =>
      evaluateProductAuthorization(deps.coreDb, actor, target, operation, mutating, now),
    checkThreadAudience({ actor, workspaceId, threadId, operation }) {
      if (!deps.store) return false;
      try {
        requireThreadAudience(
          deps.store,
          deps.coreDb,
          { kind: 'public', actor, transport: 'http' } as never,
          workspaceId,
          threadId,
          operation
        );
        return true;
      } catch {
        return false;
      }
    },
    isDeploymentAdministrator: (actor, now) =>
      isCurrentDeploymentAdministrator(deps.coreDb, actor, now),
    listAuthorizedWorkspaceIds: (actor, access) =>
      authorizedWorkspaceSet(deps.coreDb, actor, access, getControlStoreWorkerClient()),
  });
}
