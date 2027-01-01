import { ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';

/** Cascading cancel, archive, or delete operations whose blast radius can be previewed. */
export const CascadeActionSchema = z.enum([
  'goal.cancel',
  'goal.card.cancel',
  'thread.archive',
  'workspace.archive',
  'workspace.delete',
]);

/** Affected Goal entry in a cascade blast-radius summary. */
export const CascadeAffectedGoalSchema = z
  .object({
    goalId: z.string().min(1),
    threadId: ThreadIdSchema,
    intent: z.string(),
    running: z.boolean(),
  })
  .strict();

/** Affected Goal card entry in a cascade blast-radius summary. */
export const CascadeAffectedCardSchema = z
  .object({
    cardId: z.string().min(1),
    goalId: z.string().min(1),
    description: z.string(),
    running: z.boolean(),
  })
  .strict();

/** Affected Task entry in a cascade blast-radius summary. */
export const CascadeAffectedTaskSchema = z
  .object({
    taskId: z.string().min(1),
    threadId: ThreadIdSchema,
    cardId: z.string().min(1).nullable(),
    name: z.string(),
    running: z.boolean(),
  })
  .strict();

/** Affected Thread entry in a cascade blast-radius summary. */
export const CascadeAffectedThreadSchema = z
  .object({
    threadId: ThreadIdSchema,
    name: z.string(),
    status: z.string().min(1),
    running: z.boolean(),
  })
  .strict();

/** Affected Turn entry in a cascade blast-radius summary. */
export const CascadeAffectedTurnSchema = z
  .object({
    turnId: TurnIdSchema,
    threadId: ThreadIdSchema,
    status: z.string().min(1),
    agentId: z.string().min(1).nullable(),
    running: z.boolean(),
  })
  .strict();

/** Affected active Coordinator or Worker entry in a cascade blast-radius summary. */
export const CascadeAffectedWorkerSchema = z
  .object({
    workerId: z.string().min(1),
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema.nullable(),
    role: z.enum(['coordinator', 'worker']),
    running: z.boolean(),
  })
  .strict();

/** Affected open Pending Request entry in a cascade blast-radius summary. */
export const CascadeAffectedPendingRequestSchema = z
  .object({
    requestId: z.string().min(1),
    threadId: ThreadIdSchema,
    kind: z.string().min(1),
    label: z.string(),
  })
  .strict();

/** Complete caller-visible blast radius of a cascading stop, cancel, archive, or delete. */
export const CascadeAffectedSummarySchema = z
  .object({
    goals: z.array(CascadeAffectedGoalSchema),
    cards: z.array(CascadeAffectedCardSchema),
    tasks: z.array(CascadeAffectedTaskSchema),
    threads: z.array(CascadeAffectedThreadSchema),
    turns: z.array(CascadeAffectedTurnSchema),
    workers: z.array(CascadeAffectedWorkerSchema),
    pendingRequests: z.array(CascadeAffectedPendingRequestSchema),
    totalAffectedCount: z.number().int().nonnegative(),
    runningCount: z.number().int().nonnegative(),
    hasRunningDescendants: z.boolean(),
    /** Count of enabled Automations in the Workspace (present for Workspace archive and delete). */
    enabledAutomationCount: z.number().int().nonnegative().optional(),
    /** Count of connected Channels in the Workspace (present for Workspace archive and delete). */
    connectedChannelCount: z.number().int().nonnegative().optional(),
    /** Plain notice present only when work the caller cannot view will also be stopped. */
    hiddenWorkNotice: z.string().min(1).optional(),
  })
  .strict();

/** Request payload for previewing the blast radius of one cascading action. */
export const CascadePreviewRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    action: CascadeActionSchema,
    threadId: ThreadIdSchema.optional(),
    goalId: z.string().min(1).max(160).optional(),
    cardId: z.string().min(1).max(160).optional(),
  })
  .strict();

/** SHA-256 digest binding a human cascade confirmation to the exact previewed targets. */
export const CascadeConfirmationDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Response payload for previewing the blast radius of one cascading action. */
export const CascadePreviewResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    action: CascadeActionSchema,
    affected: CascadeAffectedSummarySchema,
    confirmationRequired: z.boolean(),
    confirmationDigest: CascadeConfirmationDigestSchema,
  })
  .strict();

export type CascadeAction = z.infer<typeof CascadeActionSchema>;
export type CascadeAffectedSummary = z.infer<typeof CascadeAffectedSummarySchema>;
export type CascadePreviewRequest = z.infer<typeof CascadePreviewRequestSchema>;
export type CascadePreviewResponse = z.infer<typeof CascadePreviewResponseSchema>;
