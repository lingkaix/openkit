import type { AGENT_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { CoreServices } from '../composition/core-module.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { agentOperations } from '../runtime/agent-storage.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { projectAgentCatalogEntries } from './catalog-projection.js';

/** Only an admitted Workspace exposes the current server catalog. Pins do not filter the roster. */
export function createAgentOperationImplementations({ dataRoot, runtimeConfig }: CoreServices) {
  const catalog = () => projectAgentCatalogEntries(runtimeConfig.current().agentManifests);
  const visible = (context: AdmittedOperationContext) => {
    if (context.scope.kind !== 'authorized-workspace-set')
      throw new OperationError('forbidden', 'Workspace candidates required.', 403);
    return context.scope.workspaceIds.length ? catalog() : [];
  };
  return {
    'agent.start': async (input, context) => {
      if (context.kind !== 'public') {
        const { code, message, status } = WORKSPACE_ACCESS_DENIED;
        throw new OperationError(code, message, status);
      }
      const target = await workspaceTarget(dataRoot, input.workspaceId, {
        access: 'write',
        signal: context.signal,
      });
      await context.recheckAdmission?.();
      return (
        await getCoreStorageClient(dataRoot).write(
          target,
          agentOperations.ops.start,
          { ...input, caller: context.caller },
          { signal: context.signal }
        )
      ).value;
    },
    'agent.list': (_, context) => ({ items: visible(context) }),
    'agent.read': ({ agentId }, context) => {
      const agent = visible(context).find((entry) => entry.id === agentId);
      if (!agent) throw new OperationError('not_found', 'Agent not found.', 404);
      return agent;
    },
    // Refresh the admitted catalog snapshot, not the time of an unobserved health check.
    'agent.health-refresh': () => ({
      items: catalog().map(({ id, health }) => ({ ...health, agentId: id })),
    }),
  } satisfies FamilyImplementations<typeof AGENT_OPERATION_DEFINITIONS>;
}
