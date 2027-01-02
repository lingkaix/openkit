import { resolveWorkspaceAuthoritySnapshot } from '../auth/workspace-membership-context.js';
import type { AttentionSource } from '../entry/attention.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { createDailyKnowledgeMaintenance } from '../knowledge/daily-maintenance.js';
import {
  createKnowledgeMaintenanceOperations,
  createNotebookMaintenance,
  recoverKnowledgeMaintenance,
} from '../knowledge/knowledge-maintenance.js';
import { registerKnowledgePackageRoutesOffMain } from '../knowledge/knowledge-package-service.js';
import { createKnowledgeQuestionOperations } from '../knowledge/knowledge-questions.js';
import { createKnowledgeRetrievalOperations } from '../knowledge/knowledge-retrieval.js';
import { searchWorkspaceKnowledge } from '../knowledge/knowledge-search.js';
import { createKnowledgeUpkeepOperations } from '../knowledge/knowledge-upkeep.js';
import { createMemoryMaintenanceOperations } from '../knowledge/memory-maintenance.js';
import { closeRetrievalServices } from '../knowledge/retrieval-service.js';
import {
  createServerKnowledgeOperations,
  createServerKnowledgeOperationsFindingSubmitter,
  type SubmitServerKnowledgeFinding,
} from '../knowledge/server-knowledge.js';
import { listServerKnowledgeAttentionRowsAsync } from '../knowledge/server-knowledge-service.js';
import {
  createUserMemoryOperationImplementations,
  listUserMemoryAttentionRowsAsync,
} from '../knowledge/user-memory-service.js';
import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
  reviewRequiredPagesIn,
} from '../knowledge/workspace-knowledge-service.js';
import { callableOperations } from '../operation-admission.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Knowledge: Workspace Notebook, Sources, Proposals, packages, search, retrieval, care for the notebook, Server Knowledge, review attention, and self User Memory. */
export function createKnowledgeModule(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  bindKnowledgeScan: (scan: (() => void) | null) => void,
  bindOperationsFinding?: (submit: SubmitServerKnowledgeFinding | null) => void
): CoreModule {
  const notebook = createKnowledgeOperationImplementations({
    dataRoot: services.dataRoot,
    reviewRequiredPageIds: reviewRequiredPagesIn(services.runtimeConfig),
  });
  const memory = createUserMemoryOperationImplementations({
    dataRoot: services.dataRoot,
    runtimeConfig: services.runtimeConfig,
  });
  turns.bindMaintenanceRecovery((turn) => recoverKnowledgeMaintenance(services.dataRoot, turn));
  const maintain = createNotebookMaintenance(services, gateway, turns);
  const submitOperationsFinding = createServerKnowledgeOperationsFindingSubmitter(
    services,
    maintain
  );
  const daily = createDailyKnowledgeMaintenance(services, gateway);
  const workspaceAttention = createKnowledgeReviewAttentionSource(services.dataRoot);
  const attention: AttentionSource = async (request) => {
    const { workspaceId, context, threadIds } = request;
    const workspaceRows = await workspaceAttention(request);
    if (threadIds !== undefined || context.kind !== 'public' || context.caller.kind !== 'user') {
      return workspaceRows;
    }
    const personalWorkspaceId = resolveWorkspaceAuthoritySnapshot(services.dataRoot)?.users[
      context.caller.userId
    ]?.personalWorkspaceId;
    if (personalWorkspaceId !== workspaceId) return workspaceRows;
    const readable = await callableOperations(services.admission, context, [
      'memory.proposal.read',
      'knowledge.server.proposal.read',
    ]);
    const [memoryRows, serverRows] = await Promise.all([
      readable.has('memory.proposal.read')
        ? listUserMemoryAttentionRowsAsync(services.dataRoot, workspaceId, context)
        : Promise.resolve([]),
      readable.has('knowledge.server.proposal.read')
        ? listServerKnowledgeAttentionRowsAsync(services.dataRoot, workspaceId, context)
        : Promise.resolve([]),
    ]);
    return [...workspaceRows, ...memoryRows, ...serverRows];
  };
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
    attention,
    search: searchWorkspaceKnowledge(services.dataRoot),
    recover: daily.recover,
    start: () => {
      bindKnowledgeScan(daily.scan);
      bindOperationsFinding?.(submitOperationsFinding);
      daily.scan();
    },
    stop: async () => {
      bindKnowledgeScan(null);
      bindOperationsFinding?.(null);
      await daily.stop();
      await closeRetrievalServices();
    },
  };
}
