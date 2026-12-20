import { PRODUCT_OPERATION_ACCESS_RIGHTS } from '@openkit/config-schema';
import { type PolicyDelegationV1Schema, workspaceIdForOwner } from '@openkit/protocol';
import type { z } from 'zod';
import { isThreadIdVisible, type ThreadVisibilityReadPort } from './thread-visibility.js';

/** Minimal read surface needed to validate Goal-domain Thread and Turn container visibility. */
export type GoalDomainSupportReadPort = ThreadVisibilityReadPort & {
  getTurnById(turnId: string): {
    readonly owner: Parameters<typeof workspaceIdForOwner>[0];
    readonly threadId: string;
  };
};

/** Returns a safe repair instruction for unsupported native proposal semantics; grants no authority. */
export function goalDomainSupportError(input: {
  readonly statement: Pick<z.infer<typeof PolicyDelegationV1Schema>, 'scope' | 'lifetime'>;
  readonly workspaceId: string;
  readonly goalId: string;
  readonly store: GoalDomainSupportReadPort;
  readonly actor: { readonly userId: string };
  readonly administratorEligible: boolean;
}): string | null {
  const { statement, workspaceId, goalId, store, actor, administratorEligible } = input;
  const anchor = statement.lifetime.anchor;
  if (
    anchor.owner.kind !== 'workspace' ||
    anchor.owner.workspaceId !== workspaceId ||
    anchor.kind !== 'goal' ||
    anchor.id !== goalId
  )
    return 'goalDomain.lifetime.anchor must reference this exact Workspace and Goal.';
  if (
    statement.scope.actions.some(
      (action) => !Object.hasOwn(PRODUCT_OPERATION_ACCESS_RIGHTS, action)
    )
  )
    return 'goalDomain.scope.actions must use registered product operations, such as knowledge.read.';
  for (const resource of statement.scope.resources) {
    if (resource.kind === 'mcp-tool') {
      if (resource.workspaceId !== workspaceId)
        return 'goalDomain.scope.resources must reference this exact Workspace.';
      continue;
    }
    const container = resource.container;
    if (container.owner.kind !== 'workspace' || container.owner.workspaceId !== workspaceId)
      return 'goalDomain.scope.resources.container.owner must reference this exact Workspace.';
    let valid =
      (container.kind === 'goal' && container.id === goalId) ||
      (container.kind === 'workspace' && container.id === workspaceId);
    if (container.kind === 'thread')
      valid = isThreadIdVisible(
        store,
        workspaceId,
        container.id,
        actor.userId,
        administratorEligible
      );
    if (container.kind === 'turn') {
      try {
        const turn = store.getTurnById(container.id);
        valid =
          workspaceIdForOwner(turn.owner) === workspaceId &&
          isThreadIdVisible(store, workspaceId, turn.threadId, actor.userId, administratorEligible);
      } catch {
        valid = false;
      }
    }
    if (!valid)
      return 'goalDomain.scope.resources.container must reference this Goal, Workspace, or a currently visible Thread or Turn.';
  }
  return null;
}
