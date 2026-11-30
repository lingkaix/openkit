import {
  ArtifactIdSchema,
  ItemIdSchema,
  ProductTurnSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { WorkerEnvironmentStorageChoiceSchema } from './worker-environment.js';

/** Closed request body for starting one bounded Task Mode worker delegation. */
export const StartTaskModeRequestSchema = z.strictObject({
  input: z.string().min(1),
  /** Narrows eligible workers to this exact Agent without substitution. */
  agentId: z.string().min(1).optional(),
  /** Exact logical model selected by the caller; omission adds no replay input. */
  logicalModelId: z.string().min(1).optional(),
  requestId: RequestIdSchema,
  workerStorageChoice: WorkerEnvironmentStorageChoiceSchema.optional(),
});

/** Product-visible Task Mode worker target. */
export const TaskModeWorkerTargetSchema = z
  .object({
    agentId: z.string().min(1),
    displayName: z.string().min(1),
  })
  .strict();

/** Task Mode attempt state projected from the accepted worker turn. */
export const TaskModeAttemptStateSchema = z.enum([
  'queued',
  'running',
  'completed',
  'cancelled',
  'awaiting-human',
  'blocked',
  'failed',
  'escalated-to-goal',
]);

/** Source context reference selected by Workflow Coordinator for a Task Mode worker. */
export const TaskModeContextRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), id: WorkspaceIdSchema }),
  z.object({ kind: z.literal('thread'), id: ThreadIdSchema }),
  z.object({ kind: z.literal('artifact'), id: ArtifactIdSchema }),
  z.object({ kind: z.literal('knowledge'), id: z.string().min(1) }),
  z.object({ kind: z.literal('item'), id: ItemIdSchema }),
]);

/** Workflow Coordinator decision used to launch one bounded worker attempt. */
export const TaskDelegationDecisionSchema = z.object({
  mode: z.enum(['task', 'goal']),
  sourceAgentId: z.literal('worker-coordinator'),
  worker: TaskModeWorkerTargetSchema,
  confidence: z.number().min(0).max(1),
  rationale: z.string().min(1),
  requiredApprovals: z.array(z.string().min(1)),
  expectedStopCondition: z.string().min(1),
  escalationRecommended: z.boolean(),
  contextRefs: z.array(TaskModeContextRefSchema).min(1).max(50),
});

/** Task Mode projection when a bounded request is promoted to Goal Mode. */
export const TaskModeGoalEscalationSchema = z.object({
  targetMode: z.literal('goal'),
  goalId: z.string().min(1),
  reason: z.string().min(1),
});

/** Final assistant item projected from a completed Task Mode worker attempt. */
export const TaskModeCompletionSchema = z.object({
  itemId: ItemIdSchema,
  text: z.string(),
});

/** Complete retained evidence references for one Task Mode attempt; cardinality follows its owners. */
export const TaskModeEvidenceSchema = z.object({
  itemIds: z.array(ItemIdSchema),
  artifactIds: z.array(ArtifactIdSchema),
  reviewIds: z.array(z.string().min(1)).default([]),
});

/** Response returned after Task Mode accepts one bounded worker attempt. */
export const StartTaskModeResponseSchema = z.object({
  turn: ProductTurnSchema,
  state: TaskModeAttemptStateSchema,
  completion: TaskModeCompletionSchema.nullable().optional(),
  evidence: TaskModeEvidenceSchema,
  escalation: TaskModeGoalEscalationSchema.nullable().optional(),
});

/** Request body for starting one bounded Task Mode worker delegation. */
export type StartTaskModeRequest = z.infer<typeof StartTaskModeRequestSchema>;
/** Response returned after Task Mode accepts one bounded worker attempt. */
export type StartTaskModeResponse = z.infer<typeof StartTaskModeResponseSchema>;
/** Workflow Coordinator decision used to launch one Task Mode worker attempt. */
export type TaskDelegationDecision = z.infer<typeof TaskDelegationDecisionSchema>;
/** Source context reference selected by Workflow Coordinator for a Task Mode worker. */
export type TaskModeContextRef = z.infer<typeof TaskModeContextRefSchema>;
/** Task Mode projection when a bounded request is promoted to Goal Mode. */
export type TaskModeGoalEscalation = z.infer<typeof TaskModeGoalEscalationSchema>;
/** Final assistant item projected from a completed Task Mode worker attempt. */
export type TaskModeCompletion = z.infer<typeof TaskModeCompletionSchema>;
/** Existing thread and artifact records that evidence a Task Mode attempt. */
export type TaskModeEvidence = z.infer<typeof TaskModeEvidenceSchema>;

/** Original UTF-8 text ceiling for the bounded private live-steer exchange. */
export const TASK_STEER_INPUT_MAX_BYTES = 16 * 1024;

/** Exact same-Turn text instruction; caller-controlled authority and configuration are excluded. */
export const SteerTaskRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    requestId: RequestIdSchema,
    input: z.string().refine(
      (value) => {
        const bytes = new TextEncoder().encode(value);
        return (
          value.trim().length > 0 &&
          bytes.byteLength <= TASK_STEER_INPUT_MAX_BYTES &&
          new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) === value
        );
      },
      { message: 'Steer input must contain text and fit within 16 KiB of UTF-8.' }
    ),
  })
  .strict();

/** Native acceptance during the addressed Turn; this does not claim model consumption. */
export const SteerTaskResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    inputItemId: ItemIdSchema,
    delivery: z.literal('accepted'),
  })
  .strict();

/** Exact public live-steer request. */
export type SteerTaskRequest = z.infer<typeof SteerTaskRequestSchema>;
/** Accepted native same-Turn delivery. */
export type SteerTaskResponse = z.infer<typeof SteerTaskResponseSchema>;
