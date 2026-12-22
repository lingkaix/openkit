import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
} from '../knowledge/workspace-knowledge-service.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Knowledge: Workspace Notebook, Sources, Proposals, and review attention. */
export function createKnowledgeModule(services: CoreServices): CoreModule {
  return {
    owner: 'Knowledge',
    operations: createKnowledgeOperationImplementations({ dataRoot: services.dataRoot }),
    attention: createKnowledgeReviewAttentionSource(services.dataRoot),
  };
}
