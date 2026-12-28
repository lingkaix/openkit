import { operationsWorkOperations } from '../administration/operations-work-operations.js';
import { evaluationStorageOperations } from '../evaluation/evaluation-storage.js';
import { presentationWrites } from '../generative-ui/presentations.js';
import { goalOperations } from '../goals/goal-commands.js';
import { goalReaderOperations } from '../goals/goal-reader.js';
import { goalSettleOperations } from '../goals/goal-settle-operations.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { actionApprovalOperations } from '../history/action-approval-operations.js';
import { administrationInvocationOperations } from '../history/administration-invocation.js';
import { agentOperations } from '../history/agent-storage.js';
import { approvedCommandOperations } from '../history/approved-commands.js';
import { artifactReviewStorageOperations } from '../history/artifact-review-storage-operations.js';
import { artifactStorageOperations } from '../history/artifact-storage-operations.js';
import { assistantHandoffOperations } from '../history/assistant-handoff-operations.js';
import { conversationActivityOperations } from '../history/conversation-activity.js';
import { conversationTurnOperations } from '../history/conversation-turn-operations.js';
import { conversationWorkerTurnOperations } from '../history/conversation-worker-turn-operations.js';
import { evidenceBundleReadOperations } from '../history/evidence-bundle-reads.js';
import { turnFeedbackOperations } from '../history/feedback.js';
import { gateStorageOperations } from '../history/gate.js';
import { gateDeliveryOperations } from '../history/gate-delivery-operations.js';
import { historySearchOperations } from '../history/history-message-search.js';
import { historyReadOperations } from '../history/history-operations.js';
import { historyWriteOperations } from '../history/history-write-operations.js';
import { readableCountOperations } from '../history/readable-counts.js';
import { sourceLineageOperations } from '../history/source-lineage-read.js';
import { threadCommandOperations } from '../history/thread-command-operations.js';
import { threadDashboardOperations } from '../history/thread-dashboard-read.js';
import { threadMessageOperations } from '../history/thread-message-operations.js';
import { threadReceiptOperations } from '../history/thread-read-receipts.js';
import { threadTimelineOperations } from '../history/thread-timeline-read.js';
import { turnCommandOperations } from '../history/turn-command-operations.js';
import { turnObservationOperations } from '../history/turn-observations.js';
import { workLineageOperations } from '../history/work-lineage.js';
import { knowledgeLearningReadOperations } from '../knowledge/knowledge-learning-read.js';
import { knowledgeWorkOperations } from '../knowledge/knowledge-work-operations.js';
import { workerToolOperations } from '../runtime/worker-tool-operations.js';
import { workerTranscriptOperations } from '../runtime/worker-transcript-evidence.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { agentDeliveryOperations } from '../turns/agent-delivery-operations.js';
import { turnSteerOperations } from '../turns/turn-steer-operations.js';
import { workerEnvironmentHistoryStorageOperations } from '../worker-environments/worker-environment-storage-ops.js';

/** Storage operation bundles that History registers in the storage worker. */
export const historyStorageBundles: readonly SealedStorageOperationBundle[] = [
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
  turnFeedbackOperations,
  turnObservationOperations,
  turnSteerOperations,
  workerEnvironmentHistoryStorageOperations,
  workerToolOperations,
  workerTranscriptOperations,
  workLineageOperations,
];
