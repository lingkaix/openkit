import { createAgentOperationImplementations } from '../agents/agent-operations.js';
import { createWorkerListOperation } from '../agents/worker-list.js';
import type { CoreModule, CoreServices } from './core-module.js';

export function createAgentsModule(services: CoreServices): CoreModule {
  return {
    owner: 'Agents',
    operations: {
      ...createAgentOperationImplementations(services),
      ...createWorkerListOperation(services),
    },
  };
}
