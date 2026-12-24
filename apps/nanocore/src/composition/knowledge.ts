import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { createDailyKnowledgeMaintenance } from '../knowledge/daily-maintenance.js';
import {
  createKnowledgeMaintenanceOperations,
  createNotebookMaintenance,
} from '../knowledge/knowledge-maintenance.js';
import { registerKnowledgePackageRoutesOffMain } from '../knowledge/knowledge-package-service.js';
import { createKnowledgeQuestionOperations } from '../knowledge/knowledge-questions.js';
import { createKnowledgeRetrievalOperations } from '../knowledge/knowledge-retrieval.js';
import { searchWorkspaceKnowledge } from '../knowledge/knowledge-search.js';
import { createKnowledgeUpkeepOperations } from '../knowledge/knowledge-upkeep.js';
import { createMemoryMaintenanceOperations } from '../knowledge/memory-maintenance.js';
import { createServerKnowledgeOperations } from '../knowledge/server-knowledge.js';
import {
  checkMemoryForgetCommandIntent,
  createUserMemoryOperationImplementations,
} from '../knowledge/user-memory-service.js';
import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
  reviewRequiredPagesIn,
} from '../knowledge/workspace-knowledge-service.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Knowledge: Workspace Notebook, Sources, Proposals, packages, search, retrieval, care for the notebook, Server Knowledge, review attention, and self User Memory. */
export function createKnowledgeModule(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  bindKnowledgeScan: (scan: (() => void) | null) => void
): CoreModule {
  const notebook = createKnowledgeOperationImplementations({
    dataRoot: services.dataRoot,
    reviewRequiredPageIds: reviewRequiredPagesIn(services.runtimeConfig),
  });
  const memory = createUserMemoryOperationImplementations({
    dataRoot: services.dataRoot,
    runtimeConfig: services.runtimeConfig,
  });
  const maintain = createNotebookMaintenance(services, gateway, turns);
  const daily = createDailyKnowledgeMaintenance(services, gateway);
  return {
    owner: 'Knowledge',
    operations: {
      ...notebook,
      ...memory,
      ...createKnowledgeQuestionOperations(services, gateway, turns),
      ...createKnowledgeMaintenanceOperations(
        services,
        maintain,
        notebook['knowledge.source.register']
      ),
      ...createMemoryMaintenanceOperations(services, maintain, memory['memory.source.register']),
      ...createServerKnowledgeOperations(services, turns, maintain),
      ...createKnowledgeRetrievalOperations({
        dataRoot: services.dataRoot,
        serverId: services.deploymentId,
      }),
      ...createKnowledgeUpkeepOperations({
        dataRoot: services.dataRoot,
        serverId: services.deploymentId,
      }),
    },
    routes: (app) => registerKnowledgePackageRoutesOffMain(app, services),
    commandIntentChecks: {
      'memory.forget': checkMemoryForgetCommandIntent({
        dataRoot: services.dataRoot,
        runtimeConfig: services.runtimeConfig,
      }),
    },
    attention: createKnowledgeReviewAttentionSource(services.dataRoot),
    search: searchWorkspaceKnowledge(services.dataRoot),
    start: () => {
      bindKnowledgeScan(daily.scan);
      daily.scan();
    },
    stop: async () => {
      bindKnowledgeScan(null);
      await daily.stop();
      await closeRetrievalServices();
    },
  };
}
