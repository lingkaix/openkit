import { artifactReviewStorageOperations } from '../artifact-review-storage-operations.js';
import { artifactStorageOperations } from '../artifact-storage-operations.js';
import { evaluationStorageOperations } from '../evaluation/evaluation-storage.js';
import { presentationWrites } from '../generative-ui/presentations.js';
import { actionApprovalOperations } from '../runtime/action-approval-operations.js';
import { agentOperations } from '../runtime/agent-storage.js';
import { approvedCommandOperations } from '../runtime/approved-commands.js';
import { assistantHandoffOperations } from '../runtime/assistant-handoff-operations.js';
import { conversationActivityOperations } from '../runtime/conversation-activity.js';
import { conversationTurnOperations } from '../runtime/conversation-turn-operations.js';
import { conversationWorkerTurnOperations } from '../runtime/conversation-worker-turn-operations.js';
import { evidenceBundleReadOperations } from '../runtime/evidence-bundle-reads.js';
import { gateStorageOperations } from '../runtime/gate.js';
import { gateDeliveryOperations } from '../runtime/gate-delivery-operations.js';
import { goalOperations } from '../runtime/goal-commands.js';
import { goalSettleOperations } from '../runtime/goal-settle-operations.js';
import { goalTaskOperations } from '../runtime/goal-task-operations.js';
import { goalWakeOperations } from '../runtime/goal-wake-operations.js';
import { historySearchOperations } from '../runtime/history-message-search.js';
import { historyReadOperations } from '../runtime/history-operations.js';
import { historyWriteOperations } from '../runtime/history-write-operations.js';
import { knowledgeLearningReadOperations } from '../runtime/knowledge-learning-read.js';
import { knowledgeWorkOperations } from '../runtime/knowledge-work-operations.js';
import { readableCountOperations } from '../runtime/readable-counts.js';
import { sourceLineageOperations } from '../runtime/source-lineage-read.js';
import { threadCommandOperations } from '../runtime/thread-command-operations.js';
import { threadDashboardOperations } from '../runtime/thread-dashboard-read.js';
import { threadMessageOperations } from '../runtime/thread-message-operations.js';
import { threadReceiptOperations } from '../runtime/thread-read-receipts.js';
import { threadTimelineOperations } from '../runtime/thread-timeline-read.js';
import { turnCommandOperations } from '../runtime/turn-command-operations.js';
import { turnObservationOperations } from '../runtime/turn-observations.js';
import { turnSteerOperations } from '../runtime/turn-steer-operations.js';
import { workLineageOperations } from '../runtime/work-lineage.js';
import { workerToolOperations } from '../runtime/worker-tool-operations.js';
import { workerTranscriptOperations } from '../runtime/worker-transcript-evidence.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { workerEnvironmentHistoryStorageOperations } from '../worker-environments/worker-environment-storage-ops.js';

/** Storage operation bundles that History registers in the storage worker. */
export const historyStorageBundles: readonly SealedStorageOperationBundle[] = [
  actionApprovalOperations,
  approvedCommandOperations,
  agentOperations,
  artifactReviewStorageOperations,
  artifactStorageOperations,
  assistantHandoffOperations,
  conversationActivityOperations,
  conversationTurnOperations,
  conversationWorkerTurnOperations,
  evaluationStorageOperations,
  evidenceBundleReadOperations,
  gateDeliveryOperations,
  gateStorageOperations,
  goalOperations,
  goalSettleOperations,
  goalTaskOperations,
  goalWakeOperations,
  historyReadOperations,
  historySearchOperations,
  historyWriteOperations,
  presentationWrites,
  knowledgeLearningReadOperations,
  knowledgeWorkOperations,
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
];
