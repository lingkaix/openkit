import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { createKnowledgeOperationImplementations } from '../knowledge-operations.js';
import type { FsStore } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import type { InflightIdempotentCommand } from '../runtime/idempotent-command.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { createKnowledgeAgentOperations } from './knowledge-agent-operations.js';
import {
  bindKnowledgePort,
  type KnowledgePort,
  type KnowledgeRefusalCode,
} from './knowledge-port.js';
import { NotebookError } from './notebook-error.js';
import { KnowledgePageValidationError } from './okf.js';
import { ScopedNotebookAccessError } from './scoped-notebook-owner.js';
import { publishScopedNotebook } from './scoped-notebook-publication.js';

export * from './knowledge-port.js';

/** Composition wiring inputs for NanoCore's production P14 `KnowledgePort`. */
export interface ProductionKnowledgePortOptions {
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  readonly runtimeConfigManager: RuntimeConfigManager;
  readonly knowledgeAgent?: OperationInvocationDependencies['knowledgeAgent'];
}

function classifyKnowledgeError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: KnowledgeRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'recovery_required',
      message: error.message,
    };
  }
  if (error instanceof ScopedNotebookAccessError) {
    return { status: 'refused-before-post', code: 'access_denied', message: error.message };
  }
  if (error instanceof KnowledgePageValidationError) {
    return { status: 'refused-before-post', code: 'invalid_request', message: error.message };
  }
  if (error instanceof NotebookError) {
    switch (error.code) {
      case 'conflict':
        return { status: 'refused-before-post', code: 'revision_conflict', message: error.message };
      case 'review_required':
        return { status: 'refused-before-post', code: 'review_required', message: error.message };
      case 'recovery_required':
        return { status: 'refused-before-post', code: 'recovery_required', message: error.message };
      case 'invalid_request':
        return { status: 'refused-before-post', code: 'invalid_request', message: error.message };
    }
  }
  if (error instanceof OperationError) {
    if (error.code === WORKSPACE_ACCESS_DENIED.code || error.status === 403) {
      return { status: 'refused-before-post', code: 'access_denied', message: error.message };
    }
    if (error.code === 'knowledge_unavailable') {
      return {
        status: 'refused-before-post',
        code: 'knowledge_unavailable',
        message: error.message,
      };
    }
    if (error.code === 'knowledge_query_failed') {
      return { status: 'refused-before-post', code: 'query_failed', message: error.message };
    }
    if (error.code === 'recovery_required') {
      return { status: 'refused-before-post', code: 'recovery_required', message: error.message };
    }
    if (error.status === 409) {
      return { status: 'refused-before-post', code: 'revision_conflict', message: error.message };
    }
    return { status: 'refused-before-post', code: 'invalid_request', message: error.message };
  }
  return {
    status: 'refused-before-post',
    code: 'invalid_request',
    message: error instanceof Error ? error.message : 'Knowledge operation failed.',
  };
}

/** Creates the production P14 `KnowledgePort` bound to `publishScopedNotebook`, workspace proposals, and KM retrieval. */
export function createProductionKnowledgePort(
  options: ProductionKnowledgePortOptions
): KnowledgePort {
  const knowledgeOps = createKnowledgeOperationImplementations({
    coreDb: options.coreDb,
    store: options.store,
    inflightCommands: options.inflightCommands,
    repositoryWorkspaceDb: options.repositoryWorkspaceDb,
    runtimeConfigManager: options.runtimeConfigManager,
    ...(options.knowledgeAgent !== undefined ? { knowledgeAgent: options.knowledgeAgent } : {}),
  });
  const agentOps = createKnowledgeAgentOperations({
    coreDb: options.coreDb,
    store: options.store,
    repositoryWorkspaceDb: options.repositoryWorkspaceDb,
    ...(options.knowledgeAgent !== undefined ? { knowledgeAgent: options.knowledgeAgent } : {}),
  });

  return bindKnowledgePort({
    publishScoped: (input) => {
      const targetPart =
        input.target.kind === 'user'
          ? { target: { kind: 'user' as const }, userDb: input.target.userDb }
          : { target: { kind: 'server' as const } };
      return publishScopedNotebook(
        {
          ...targetPart,
          coreDb: options.coreDb,
          actor: input.actor,
          store: options.store,
          runtimeConfigManager: options.runtimeConfigManager,
          inflightCommands: options.inflightCommands,
        },
        input.edit
      );
    },
    publishWorkspace: (request, context) =>
      knowledgeOps['knowledge.notebook.update'](request, context),
    draftProposal: (request, context) => knowledgeOps['knowledge.proposal.draft'](request, context),
    decideProposal: (request, context) =>
      knowledgeOps['knowledge.proposal.decide'](request, context),
    registerSource: (request, context) =>
      knowledgeOps['knowledge.source.register'](request, context),
    retrieve: (request, context) => knowledgeOps['knowledge.retrieval'](request, context),
    askAgent: (input, context) => agentOps['knowledge.ask'](input, context),
    classifyFailure: classifyKnowledgeError,
  });
}
