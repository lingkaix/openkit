import type { CALLER_OPERATION_DEFINITIONS, ReadCallerResponse } from '@openkit/app-api-schemas';
import type { Actor } from './auth/identity.js';
import { isCurrentDeploymentAdministrator } from './auth/operation-authorizer.js';
import { type FamilyImplementations, publicOperationActor } from './operation-contract.js';
import { OperationError } from './operation-error.js';
import type { CoreDb } from './storage/db.js';
import { getWorkspaceRegistryFact } from './workspace-sharing.js';
import { readAuthorizedWorkspaceRelation } from './workspace-sharing-operations.js';

/** Optional async Workspace retained-work counter supplied by History/Files once migrated. */
export type ReadCallerWorkspaceCounts = (input: {
  readonly workspaceId: string;
  readonly actor: Actor;
  readonly administratorEligible: boolean;
  readonly recheckOwnership: () => void;
}) => Promise<NonNullable<ReadCallerResponse['workspace']>['counts']>;

/** Dependencies needed by `caller.read`. */
export interface CallerOperationDependencies {
  readonly coreDb?: CoreDb | undefined;
  readonly readWorkspaceCounts?: ReadCallerWorkspaceCounts | undefined;
}

/** Joins current caller facts to existing identity, membership and source-audience owners without retaining a summary. */
export function createCallerOperationImplementations(dependencies: CallerOperationDependencies) {
  return {
    'caller.read': async (input, context) => {
      const actor = publicOperationActor(context);
      const identity: ReadCallerResponse = {
        userId: actor.userId,
        credential:
          actor.kind === 'token'
            ? { kind: 'token', scope: actor.tokenScope! }
            : { kind: actor.kind, scope: null },
      };
      if (input.workspaceId === undefined) return identity;
      const workspaceId = input.workspaceId;

      const coreDb = dependencies.coreDb;
      if (!coreDb) {
        throw new OperationError(
          'caller_observation_unavailable',
          'Current retained-work observation is unavailable.',
          503
        );
      }
      readOwnedCallerWorkspace(coreDb, actor, workspaceId);
      const administratorEligible = isCurrentDeploymentAdministrator(coreDb, actor);
      if (!dependencies.readWorkspaceCounts) {
        throw new OperationError(
          'caller_observation_unavailable',
          'Current retained-work observation is unavailable.',
          503
        );
      }
      let counts: NonNullable<ReadCallerResponse['workspace']>['counts'];
      try {
        counts = await dependencies.readWorkspaceCounts({
          workspaceId,
          actor,
          administratorEligible,
          recheckOwnership: () => {
            readOwnedCallerWorkspace(coreDb, actor, workspaceId, administratorEligible);
          },
        });
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw new OperationError(
          'caller_observation_unavailable',
          'Current retained-work observation is unavailable.',
          503,
          { cause: error }
        );
      }
      // Source acquisition can observe a concurrent credential, membership or lifecycle change.
      // Publish only under current ownership and access; prior admission is not retained authority.
      const relation = readOwnedCallerWorkspace(coreDb, actor, workspaceId, administratorEligible);
      return {
        ...identity,
        workspace: {
          workspaceId,
          ownerUserId: relation.ownerUserId,
          membershipStatus: relation.membershipStatus,
          accessCause: relation.accessCause,
          observedAt: new Date().toISOString(),
          counts,
        },
      };
    },
  } satisfies FamilyImplementations<typeof CALLER_OPERATION_DEFINITIONS>;
}

/** Requires current ownership and ordinary source admission without provisioning or enumerating. */
function readOwnedCallerWorkspace(
  coreDb: CoreDb,
  actor: Actor,
  workspaceId: string,
  admittedAdministrator = false
) {
  const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
  if (
    !registry ||
    registry.ownerUserId !== actor.userId ||
    (admittedAdministrator && !isCurrentDeploymentAdministrator(coreDb, actor))
  ) {
    throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
  }
  return readAuthorizedWorkspaceRelation(coreDb, actor, workspaceId);
}
