import type { AGENT_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { StoreRecordNotFoundError } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import type { FamilyImplementations } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { publishRetainedAgentStart } from '../storage/workspace-agent-publication.js';

/** Joins candidate-first Agent reads and health refresh to the existing live Workspace catalog owner. */
export function createAgentOperationImplementations({ store }: OperationInvocationDependencies) {
  const owner = store!;
  const resources = (workspaceId: string) => {
    try {
      return owner.getWorkspaceResources(workspaceId);
    } catch (error) {
      if (error instanceof StoreRecordNotFoundError)
        throw new OperationError('not_found', error.message, 404, { cause: error });
      throw error;
    }
  };
  return {
    'agent.start': async ({ workspaceId, scopeKey, requestId, expectedRevision }, context) => {
      if (context.kind !== 'public') {
        const { code, message, status } = WORKSPACE_ACCESS_DENIED;
        throw new OperationError(code, message, status);
      }
      const started = await publishRetainedAgentStart(
        owner,
        workspaceId,
        {
          scopeKey,
          requestId,
          expectedRevision,
          actorId: context.actor.userId,
          timestamp: new Date().toISOString(),
        },
        async () => {
          await context.recheckAdmission?.();
        }
      );
      if (!started)
        throw new OperationError(
          'agent_start_conflict',
          'Chat Agent cannot start at this revision.',
          409
        );
      return { scopeKey, state: 'Active' as const, revision: expectedRevision + 1 };
    },
    'agent.list': (_input, context) => {
      if (context.scope.kind !== 'authorized-workspace-set')
        throw new Error('Agent catalog requires admitted Workspace candidates.');
      const agents = new Map<
        string,
        ReturnType<typeof owner.getWorkspaceResources>['agents'][number]
      >();
      for (const workspaceId of context.scope.workspaceIds) {
        for (const agent of resources(workspaceId).agents) {
          if (!agents.has(agent.id)) agents.set(agent.id, agent);
        }
      }
      // The definition's product schema removes adapter-native configuration.
      return { items: [...agents.values()] };
    },
    'agent.read': ({ agentId }, context) => {
      if (context.scope.kind !== 'authorized-workspace-set')
        throw new Error('Agent catalog requires admitted Workspace candidates.');
      for (const workspaceId of context.scope.workspaceIds) {
        const agent = resources(workspaceId).agents.find((candidate) => candidate.id === agentId);
        if (agent) return agent;
      }
      throw new OperationError('not_found', `Agent not found: ${agentId}`, 404);
    },
    'agent.health-refresh': ({ workspaceId }) => {
      try {
        return { items: owner.refreshAgentHealth(workspaceId) };
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError)
          throw new OperationError('agent_health_refresh_failed', error.message, 404, {
            cause: error,
          });
        throw error;
      }
    },
  } satisfies FamilyImplementations<typeof AGENT_OPERATION_DEFINITIONS>;
}
