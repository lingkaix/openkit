import { parentPort, workerData } from 'node:worker_threads';
import { operationsWorkOperations } from './administration/operations-work-operations.js';
import { appUpdateStorageOperations } from './app-update/app-update-storage.js';
import { auditStorageOperations } from './audit-events.js';
import { identityStorageOperations } from './auth/identity-storage.js';
import { gatewayStorageOperations } from './capability/gateway-storage.js';
import { supplyStorageOperations } from './catalog/supply-storage.js';
import { channelMessageSourceOperations } from './channels/channel-message-sources.js';
import { configStorageOperations } from './config/config-storage-operations.js';
import { evaluationStorageOperations } from './evaluation/evaluation-storage.js';
import { filesStorageBundles } from './files/files-storage-operations.js';
import { appInventoryOperations, kernelOperations } from './generative-kernel/app-operations.js';
import { definitionOperations } from './generative-kernel/light-app-operations.js';
import { actionWrites } from './generative-ui/action.js';
import { presentationReads, presentationWrites } from './generative-ui/presentations.js';
import { goalOperations } from './goals/goal-commands.js';
import { goalReaderOperations } from './goals/goal-reader.js';
import { goalSettleOperations } from './goals/goal-settle-operations.js';
import { goalTaskOperations } from './goals/goal-task-operations.js';
import { goalWakeOperations } from './goals/goal-wake-operations.js';
import { actionApprovalOperations } from './history/action-approval-operations.js';
import { administrationInvocationOperations } from './history/administration-invocation.js';
import { agentOperations } from './history/agent-storage.js';
import { approvedCommandOperations } from './history/approved-commands.js';
import { artifactReviewStorageOperations } from './history/artifact-review-storage-operations.js';
import { artifactStorageOperations } from './history/artifact-storage-operations.js';
import { assistantHandoffOperations } from './history/assistant-handoff-operations.js';
import { conversationActivityOperations } from './history/conversation-activity.js';
import { conversationTurnOperations } from './history/conversation-turn-operations.js';
import { conversationWorkerTurnOperations } from './history/conversation-worker-turn-operations.js';
import { evidenceBundleReadOperations } from './history/evidence-bundle-reads.js';
import { gateStorageOperations } from './history/gate.js';
import { gateDeliveryOperations } from './history/gate-delivery-operations.js';
import { historySearchOperations } from './history/history-message-search.js';
import { historyReadOperations } from './history/history-operations.js';
import { historyWriteOperations } from './history/history-write-operations.js';
import { readAcceptedPolicyProposalInTx } from './history/policy-proposal-proof.js';
import { readableCountOperations } from './history/readable-counts.js';
import { sourceLineageOperations } from './history/source-lineage-read.js';
import { threadCommandOperations } from './history/thread-command-operations.js';
import { threadDashboardOperations } from './history/thread-dashboard-read.js';
import { threadMessageOperations } from './history/thread-message-operations.js';
import { threadReceiptOperations } from './history/thread-read-receipts.js';
import { threadTimelineOperations } from './history/thread-timeline-read.js';
import { turnCommandOperations } from './history/turn-command-operations.js';
import { turnObservationOperations } from './history/turn-observations.js';
import { workLineageOperations } from './history/work-lineage.js';
import { hostFenceStorageOperations } from './hosts/host-fence-storage.js';
import { hostsDesiredObjectsStorageOperations } from './hosts/nanohost-desired-objects-storage-ops.js';
import { hostsRuntimeTargetStorageOperations } from './hosts/nanohost-lifecycle.js';
import { hostsTransportStorageOperations } from './hosts/nanohost-transport-storage-ops.js';
import { knowledgeLearningReadOperations } from './knowledge/knowledge-learning-read.js';
import { knowledgeStorageBundles } from './knowledge/knowledge-storage-operations.js';
import { knowledgeWorkOperations } from './knowledge/knowledge-work-operations.js';
import { providerSubscriptionStorageOperations } from './llm/provider-subscription-sql.js';
import { createPolicyRevisionStorageOperations } from './policy/policy-revision-kind.js';
import { policyStorageOperations } from './policy/policy-storage.js';
import { automationStorageOperations } from './runtime/automation-storage-ops.js';
import { executionTurnStorageOperations } from './runtime/execution-turn-storage-ops.js';
import { schedulerStorageOperations } from './runtime/scheduler-storage-ops.js';
import { stoppedWorkStorageOperations } from './runtime/stopped-work-storage.js';
import { instructionObligationOperations } from './runtime/turn-steer-obligation-operations.js';
import { workerBackendSessionStorageOperations } from './runtime/worker-backend-session-storage-ops.js';
import { workerCheckpointStorageOperations } from './runtime/worker-checkpoint-storage-ops.js';
import { workerControlStorageOperations } from './runtime/worker-control-storage-ops.js';
import { workerStorageBindingStorageOperations } from './runtime/worker-storage-binding-storage-ops.js';
import { workerToolOperations } from './runtime/worker-tool-operations.js';
import { workerTranscriptOperations } from './runtime/worker-transcript-evidence.js';
import { workerPlaceStorageOperations } from './runtime/worker-work-place.js';
import { workspaceWorkInputsStorageOperations } from './runtime/workspace-work-inputs-storage-ops.js';
import { createStorageOperationRegistry } from './storage/core-write-operation-table.js';
import { wireStorageWorker } from './storage/storage-worker.js';
import { agentDeliveryOperations } from './turns/agent-delivery-operations.js';
import { turnSteerOperations } from './turns/turn-steer-operations.js';
import { vaultStorageOperations } from './vault/vault-storage.js';
import { workerEnvironmentHistoryStorageOperations } from './worker-environments/worker-environment-storage-ops.js';
import { workspaceStorageBundles } from './workspace/workspace-storage-operations.js';

/**
 * Single Entry-owned worker composition point (CLEAN-BASE-1222 one shape, Q-3).
 *
 * Names the storage operation bundles of every owner file and joins them into ONE sealed registry and binds it to the generic Database worker dispatcher (`wireStorageWorker`)
 * scoped to the canonical installation `dataRoot` supplied via `workerData`.
 * Database never imports domain modules; owners never register side effects on import.
 */
export const storageOperationRegistry = createStorageOperationRegistry([
  ...filesStorageBundles,
  identityStorageOperations,
  policyStorageOperations,
  createPolicyRevisionStorageOperations(readAcceptedPolicyProposalInTx),
  actionApprovalOperations,
  agentDeliveryOperations,
  approvedCommandOperations,
  agentOperations,
  artifactReviewStorageOperations,
  artifactStorageOperations,
  administrationInvocationOperations,
  assistantHandoffOperations,
  conversationActivityOperations,
  conversationTurnOperations,
  conversationWorkerTurnOperations,
  evaluationStorageOperations,
  evidenceBundleReadOperations,
  gateDeliveryOperations,
  gateStorageOperations,
  goalOperations,
  goalReaderOperations,
  goalSettleOperations,
  goalTaskOperations,
  goalWakeOperations,
  historyReadOperations,
  historySearchOperations,
  historyWriteOperations,
  presentationWrites,
  knowledgeLearningReadOperations,
  knowledgeWorkOperations,
  operationsWorkOperations,
  readableCountOperations,
  sourceLineageOperations,
  threadCommandOperations,
  threadMessageOperations,
  threadDashboardOperations,
  threadReceiptOperations,
  threadTimelineOperations,
  turnCommandOperations,
  turnObservationOperations,
  turnSteerOperations,
  workerEnvironmentHistoryStorageOperations,
  workerToolOperations,
  workerTranscriptOperations,
  workLineageOperations,
  hostsTransportStorageOperations,
  hostsRuntimeTargetStorageOperations,
  hostFenceStorageOperations,
  hostsDesiredObjectsStorageOperations,
  automationStorageOperations,
  executionTurnStorageOperations,
  instructionObligationOperations,
  schedulerStorageOperations,
  stoppedWorkStorageOperations,
  workerBackendSessionStorageOperations,
  workerCheckpointStorageOperations,
  workerControlStorageOperations,
  workerPlaceStorageOperations,
  workerStorageBindingStorageOperations,
  workspaceWorkInputsStorageOperations,
  ...workspaceStorageBundles,
  vaultStorageOperations,
  gatewayStorageOperations,
  providerSubscriptionStorageOperations,
  supplyStorageOperations,
  ...knowledgeStorageBundles,
  actionWrites,
  definitionOperations,
  appInventoryOperations,
  kernelOperations,
  presentationReads,
  channelMessageSourceOperations,
  auditStorageOperations,
  appUpdateStorageOperations,
  configStorageOperations,
]);

const dataRoot =
  workerData !== null &&
  typeof workerData === 'object' &&
  typeof (workerData as { dataRoot?: unknown }).dataRoot === 'string'
    ? (workerData as { dataRoot: string }).dataRoot
    : undefined;

if (parentPort !== null) {
  wireStorageWorker(parentPort, storageOperationRegistry, { dataRoot });
}
