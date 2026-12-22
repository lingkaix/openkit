import { registerKnowledgePackageRoutesOffMain } from '../knowledge/knowledge-package-service.js';
import { searchWorkspaceKnowledge } from '../knowledge/knowledge-search.js';
import {
  checkMemoryForgetCommandIntent,
  createUserMemoryOperationImplementations,
} from '../knowledge/user-memory-service.js';
import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
} from '../knowledge/workspace-knowledge-service.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Knowledge: Workspace Notebook, Sources, Proposals, packages, search, review attention, and self User Memory. */
export function createKnowledgeModule(services: CoreServices): CoreModule {
  return {
    owner: 'Knowledge',
    operations: {
      ...createKnowledgeOperationImplementations({ dataRoot: services.dataRoot }),
      ...createUserMemoryOperationImplementations({
        dataRoot: services.dataRoot,
        runtimeConfig: services.runtimeConfig,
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
    stop: async () => {
      await shutdownFileWorker();
    },
  };
}
