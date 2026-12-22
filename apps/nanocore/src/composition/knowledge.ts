import { registerKnowledgePackageRoutesOffMain } from '../knowledge/knowledge-package-service.js';
import { createKnowledgeRetrievalOperations } from '../knowledge/knowledge-retrieval.js';
import { searchWorkspaceKnowledge } from '../knowledge/knowledge-search.js';
import {
  checkMemoryForgetCommandIntent,
  createUserMemoryOperationImplementations,
} from '../knowledge/user-memory-service.js';
import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
} from '../knowledge/workspace-knowledge-service.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Knowledge: Workspace Notebook, Sources, Proposals, packages, search, retrieval, review attention, and self User Memory. */
export function createKnowledgeModule(services: CoreServices): CoreModule {
  const { deploymentId: serverId } = readDataRootLayoutMarker(services.dataRoot);
  return {
    owner: 'Knowledge',
    operations: {
      ...createKnowledgeOperationImplementations({ dataRoot: services.dataRoot }),
      ...createUserMemoryOperationImplementations({
        dataRoot: services.dataRoot,
        runtimeConfig: services.runtimeConfig,
      }),
      ...createKnowledgeRetrievalOperations({ dataRoot: services.dataRoot, serverId }),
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
      await closeRetrievalServices();
      await shutdownFileWorker();
    },
  };
}
