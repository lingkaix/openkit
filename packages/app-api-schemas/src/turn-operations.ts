import {
  InterruptTurnRequestSchema,
  ProductTurnSchema,
  RequestIdSchema,
  StrictTurnReadProjectionSchema,
  SubmitTurnInputRequestSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { SubmitTurnFeedbackRequestSchema, TurnFeedbackResponseSchema } from './feedback.js';
import type { OperationDefinition } from './operation-contract.js';

import { WorkerEnvironmentPreparationViewSchema } from './worker-environment.js';

/** Closed live reason why an admitted pending Turn has not started on an execution Host yet. */
export const StartWaitReasonSchema = z.enum([
  'agent_work_paused',
  'no_host_connected',
  'host_places_in_use',
  'earlier_worker_ending',
]);
export type StartWaitReason = z.infer<typeof StartWaitReasonSchema>;

/**
 * Live wait state of an admitted pending Turn before it receives a Sandbox place; nothing is stored.
 * `since` is the start of the whole wait of this Turn and stays fixed when `reason` changes.
 */
export const TurnStartWaitSchema = z
  .object({
    reason: StartWaitReasonSchema,
    since: TimestampSchema,
  })
  .strict();
export type TurnStartWait = z.infer<typeof TurnStartWaitSchema>;

/**
 * Live draining notice while this Turn runs in a shared Sandbox that Core is closing; nothing is
 * stored. `cutoffAt` is derived from the recorded drain cutoff, or `null` when Core is draining
 * the Sandbox and has no recorded cutoff.
 */
export const TurnSandboxDrainSchema = z
  .object({
    state: z.literal('draining'),
    cutoffAt: TimestampSchema.nullable(),
  })
  .strict();
export type TurnSandboxDrain = z.infer<typeof TurnSandboxDrainSchema>;

/** Counts cover every observed child. A larger sum than the list length means the list was cut. */
const childCount = z.int().nonnegative();
const ChildActivitySchema = z.union([
  z.strictObject({ reporting: z.enum(['unsupported', 'unknown']) }),
  z.strictObject({
    reporting: z.enum(['complete', 'partial']),
    counts: z.strictObject({
      running: childCount,
      ended: childCount,
      failed: childCount,
      unknown: childCount,
    }),
    children: z
      .array(
        z.strictObject({
          state: z.enum(['running', 'ended', 'failed', 'unknown']),
          firstObservedAt: z.iso.datetime().optional(),
          lastObservedAt: z.iso.datetime().optional(),
        })
      )
      .max(32),
  }),
]);

/** Only the authorized App read can disclose a preparation result. */
export const AppTurnReadProjectionSchema = z.intersection(
  StrictTurnReadProjectionSchema.extend({
    preparation: WorkerEnvironmentPreparationViewSchema.optional(),
    childActivity: ChildActivitySchema.optional(),
    /** Live wait state while this Turn waits to start on an execution Host; nothing is stored. */
    startWait: TurnStartWaitSchema.optional(),
    /**
     * Live draining notice while this Turn is bound to a draining Sandbox; nothing is stored.
     * `cutoffAt` is `null` when Core is draining the Sandbox and has no recorded cutoff.
     */
    sandboxDrain: TurnSandboxDrainSchema.optional(),
    /** The Worker is done, and Core repeats the write of its result until the storage takes it. */
    resultStorage: z
      .object({ state: z.literal('waiting'), endedAt: z.string().datetime() })
      .strict()
      .optional(),
  }),
  ProductTurnSchema
);

/** Credentials already used by the public Workspace, Thread and Turn families. */
const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

const workspaceSelector = { workspaceId: WorkspaceIdSchema };

const threadSelector = { ...workspaceSelector, threadId: ThreadIdSchema };

/** Turn commands, feedback and detail retain the lifecycle, product projection and Context Package evidence owners. */
export const TURN_OPERATION_DEFINITIONS = {
  'turn.start': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    description:
      'Admit one worker Turn in its addressed Thread; return before completion and replay its current owner.',
    inputSchema: SubmitTurnInputRequestSchema.strict(),
    outputSchema: ProductTurnSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'turn.run',
    mutating: true,
    successStatus: 202,
  },
  'turn.interrupt': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Interrupt one exact Turn in its addressed Thread.',
    inputSchema: InterruptTurnRequestSchema.extend({ ...threadSelector, turnId: TurnIdSchema }),
    outputSchema: ProductTurnSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: {
      kind: 'addressed-turn',
      lineage: 'turn',
      threadField: 'threadId',
      turnField: 'turnId',
      missing: 'interrupt-failed',
    },
    policyOperation: 'turn.run',
    mutating: true,
  },
  'turn.feedback': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Update feedback for one opaque Turn under its current Workspace and Thread authority.',
    inputSchema: SubmitTurnFeedbackRequestSchema.extend({
      turnId: TurnIdSchema,
      requestId: RequestIdSchema,
    }).strict(),
    outputSchema: TurnFeedbackResponseSchema,
    invalidInputCode: 'invalid_feedback',
    credentials: publicCredentials,
    scope: { kind: 'opaque-child-workspace', childOwner: 'turn', childField: 'turnId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.write',
    mutating: true,
  },
  'turn.read': {
    remoteMcp: 'native',
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one Turn in its visible Thread.',
    inputSchema: z.object({ ...threadSelector, turnId: TurnIdSchema }).strict(),
    outputSchema: AppTurnReadProjectionSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: {
      kind: 'addressed-turn',
      lineage: 'turn',
      threadField: 'threadId',
      turnField: 'turnId',
      missing: 'not-found',
    },
    policyOperation: 'thread.read',
    mutating: false,
  },
} as const satisfies Record<string, OperationDefinition>;
