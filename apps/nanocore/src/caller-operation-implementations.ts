import type { CALLER_OPERATION_DEFINITIONS, ReadCallerResponse } from '@openkit/app-api-schemas';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from './operation-contract.js';
import { OperationError } from './operation-error.js';

/**
 * Reads what one owner keeps in a Workspace. It refuses a caller who does not own the Workspace now.
 */
export type ReadOwnedWorkspace = (
  workspaceId: string,
  context: AdmittedOperationContext
) => Promise<NonNullable<ReadCallerResponse['workspace']>>;

/** Tells a caller who they are to this Core, and what they own in one Workspace. */
export function createCallerOperationImplementations(readOwnedWorkspace?: ReadOwnedWorkspace) {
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
      if (!readOwnedWorkspace)
        throw new OperationError(
          'caller_observation_unavailable',
          'Current retained-work observation is unavailable.',
          503
        );
      return { ...identity, workspace: await readOwnedWorkspace(input.workspaceId, context) };
    },
  } satisfies FamilyImplementations<typeof CALLER_OPERATION_DEFINITIONS>;
}
