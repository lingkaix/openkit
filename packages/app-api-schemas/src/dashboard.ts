import {
  ActorRefSchema,
  AgentHealthSchema,
  AgentIdSchema,
  ArtifactIdSchema,
  ArtifactSchema,
  ItemIdSchema,
  KnowledgeEntryCountSchema,
  ListThreadItemsResponseSchema,
  PendingRequestDispositionSchema,
  PendingRequestEndingSchema,
  PendingRequestResolutionSchema,
  PendingRequestStateSchema,
  ProductTurnSchema,
  StopReasonSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  TurnStatusSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  WorkspaceRecordSchema,
} from '@openkit/protocol';
import {
  THREAD_RUNTIME_ACTIVITY_MAX_ENTRIES,
  THREAD_RUNTIME_ACTIVITY_MAX_TEXT_CHARACTERS,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { type HumanAttentionRow, HumanAttentionRowSchema } from './action-center.js';
import { ApprovalEffectPreviewSchema } from './pending-request.js';
import { TaskModeContextRefSchema } from './task-mode.js';
import { ProductThreadSchema } from './thread-projection.js';
import { type TimelineItem, TimelineItemSchema } from './thread-timeline.js';

/** Current status for a thread workbench, including the idle no-turn state. */
export const ActiveTurnStatusSchema = z.union([TurnStatusSchema, z.literal('idle')]);

/** Compact artifact summary shown in product work status surfaces. */
export const DashboardArtifactSummarySchema = z.object({
  id: ArtifactIdSchema,
  title: z.string().min(1),
  status: ArtifactSchema.shape.status,
  summary: z.string().nullable(),
  updatedAt: z.string().min(1),
});

/** Active work row shown on the workspace home dashboard. */
export const WorkspaceActiveWorkSchema = z.object({
  threadId: ThreadIdSchema,
  title: z.string().min(1),
  status: TurnStatusSchema,
  agentId: z.string().min(1).nullable(),
  summary: z.string().nullable(),
  updatedAt: z.string().min(1),
});

/** Recent completed turn row shown on the workspace home dashboard. */
export const WorkspaceCompletionSchema = z.object({
  threadId: ThreadIdSchema,
  title: z.string().min(1),
  turnId: TurnIdSchema,
  completedAt: z.string().min(1),
  artifactCount: z.number().int().nonnegative(),
  summary: z.string().nullable(),
});

/** Attention row shown on the workspace home dashboard. */
export const WorkspaceAttentionSchema = z.object({
  threadId: ThreadIdSchema,
  title: z.string().min(1),
  turnId: TurnIdSchema,
  kind: z.enum(['approval', 'question', 'failed', 'interrupted', 'cancelled']),
  itemId: ItemIdSchema.nullable(),
  summary: z.string().min(1),
  updatedAt: z.string().min(1),
});

/** Derived initiating-request summary from one fully verified worker Context Package trace. */
export const ThreadTaskInputSchema = z
  .object({
    itemId: ItemIdSchema,
    objective: z.string().min(1),
  })
  .strict();

/** Thread-level product work status shown above the protocol item stream. */
export const ThreadWorkStatusSchema = z.object({
  selectedAgentId: z.string().min(1).nullable(),
  activeTurnStatus: ActiveTurnStatusSchema,
  pendingApprovalCount: z.number().int().nonnegative(),
  pendingQuestionCount: z.number().int().nonnegative(),
  latestArtifact: DashboardArtifactSummarySchema.nullable(),
});

/** Product-safe context assembly shared by ordinary Task recovery. */
export const WorkerCheckpointContextAssemblySchema = z.object({
  contextDigest: z.string().min(1),
  contextRefs: z.array(TaskModeContextRefSchema).min(1).max(50),
});

/** App-local worker checkpoint recovery stage surfaced by recovery diagnostics. */
export const WorkerRecoveryStageSchema = z.enum([
  'preparing',
  'running_worker',
  'completed',
  'failed',
  'aborted',
]);

/** Typed recovery choice surfaced for an interrupted worker state. */
export const InterruptedWorkerRecoveryChoiceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('inspect'),
    label: z.string().min(1),
    recommended: z.literal(true),
  }),
  z.object({
    kind: z.literal('retry'),
    label: z.string().min(1),
  }),
  z.object({
    kind: z.literal('request_human'),
    label: z.string().min(1),
  }),
]);

/** Materialized interrupted worker state row surfaced by recovery diagnostics. */
export const InterruptedWorkerStateSchema = z.object({
  kind: z.literal('interrupted_worker_state'),
  checkpointId: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  goalId: z.string().min(1).nullable(),
  taskId: z.string().min(1).nullable(),
  stage: WorkerRecoveryStageSchema,
  iteration: z.number().int().nonnegative(),
  workerSessionId: z.string().min(1).nullable(),
  contextDigest: z.string().min(1).nullable(),
  contextAssembly: WorkerCheckpointContextAssemblySchema.nullable(),
  stopReason: StopReasonSchema.nullable(),
  diagnosticsSummary: z.string().min(1).nullable(),
  replayInstruction: z.literal(false),
  choices: z.array(InterruptedWorkerRecoveryChoiceSchema).min(1).max(10),
  materializedAt: z.string().min(1),
  sourceUpdatedAt: z.string().min(1),
});

/** Response payload listing materialized interrupted worker states. */
export const ListInterruptedWorkerStatesResponseSchema = z.object({
  items: z.array(InterruptedWorkerStateSchema),
});

/** Request body for releasing one authoritatively interrupted worker attempt for later retry. */
export const RetryInterruptedWorkerCheckpointRequestSchema = z
  .object({
    requestId: z.string().min(1),
  })
  .strict();

/** Response payload returned after retrying one denied scheduler admission. */
export const RetrySchedulerAdmissionResponseSchema = z.object({
  retried: z.boolean(),
});

/** Response payload returned after cancelling one scheduler admission. */
export const CancelSchedulerAdmissionResponseSchema = z.object({
  cancelled: z.boolean(),
});

/** Product-safe scheduler admission status returned by App API read models. */
export const SchedulerAdmissionStatusSchema = z.enum(['queued', 'denied']);

/** Product-safe typed scheduler admission denial reason. */
export const SchedulerAdmissionDenialReasonSchema = z.enum([
  'queue-full',
  'authority-denied',
  'invalid-request',
]);

/** Workspace-filtered scheduler admission read model. */
export const SchedulerAdmissionReadModelSchema = z.object({
  queueEntryId: z.string().min(1),
  requestId: z.string().min(1).nullable(),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  requestedAgentId: z.string().min(1),
  profileRef: z.string().min(1).nullable(),
  modelId: z.string().min(1).nullable(),
  enqueuedAt: TimestampSchema,
  status: SchedulerAdmissionStatusSchema,
  denialReason: SchedulerAdmissionDenialReasonSchema.nullable(),
  queuePosition: z.number().int().positive().nullable(),
});

/** Response payload listing workspace-filtered scheduler admissions. */
export const ListSchedulerAdmissionsResponseSchema = z.object({
  items: z.array(SchedulerAdmissionReadModelSchema),
});

/** Viewer-authorized navigation over current or latest conversation activity. */
export const ConversationNavigationResponseSchema = z.object({
  items: z.array(
    z.object({
      thread: ProductThreadSchema,
      activity: z.enum(['chat', 'task', 'goal', 'unknown']),
      state: z.enum(['working', 'needs-you', 'idle']),
      lastActivityAt: TimestampSchema,
      /** Exact current eligible total proved within the fixed navigation allowance; null is unknown. */
      unreadCount: z.number().int().nonnegative().nullable(),
    })
  ),
  nextCursor: z.string().nullable().optional(),
});

/** Navigation activity and unread counts project current source records and User-owned receipts. */
export type ConversationNavigationResponse = z.infer<typeof ConversationNavigationResponseSchema>;

/** Workspace dashboard response payload. */
export const WorkspaceDashboardResponseSchema = z.object({
  workspace: WorkspaceRecordSchema,
  counts: z.object({
    threadCount: z.number().int().nonnegative(),
    artifactCount: z.number().int().nonnegative(),
    knowledgeEntryCount: KnowledgeEntryCountSchema,
    providerCount: z.number().int().nonnegative(),
  }),
  defaultContext: z.object({
    agentId: z.string().min(1).nullable(),
  }),
  agentHealth: z.array(AgentHealthSchema.extend({ agentId: AgentIdSchema })),
  recentThreads: z.array(ProductThreadSchema),
  activeWork: z.array(WorkspaceActiveWorkSchema).default([]),
  recentCompletions: z.array(WorkspaceCompletionSchema).default([]),
  attentionNeeded: z.array(WorkspaceAttentionSchema).default([]),
});

// Named output boundaries keep the operation registry declaration finite without changing either runtime reader.
const DashboardAttentionRowSchema: z.ZodType<HumanAttentionRow> = HumanAttentionRowSchema;
const DashboardPlanSchema: z.ZodType<TimelineItem> = TimelineItemSchema;

/** Most UTF-8 bytes of a Thread dashboard, as `threadDashboardBytes` counts them. */
export const THREAD_DASHBOARD_MAX_BYTES = 32_768;

/**
 * Counts a Thread dashboard without the effects of the requests that wait for a decision. A person may
 * grant only what they can see whole, so such an effect has the limit of `ApprovalEffectPreview` alone.
 */
export function threadDashboardBytes(dashboard: {
  readonly pendingRequests?:
    | readonly { readonly state: string; readonly approvalEffect?: unknown }[]
    | undefined;
}): number {
  const pendingRequests = dashboard.pendingRequests?.map((request) =>
    request.state === 'pending' ? { ...request, approvalEffect: undefined } : request
  );
  return new TextEncoder().encode(JSON.stringify({ ...dashboard, pendingRequests })).byteLength;
}

/** Thread dashboard response payload. */
export const ThreadDashboardResponseSchema = z
  .object({
    /** Server UTC sampled during this admitted read, not a retained event or a liveness claim. */
    serverTime: TimestampSchema.optional(),
    /** Bounded current source coverage; absence never proves that unread history is empty. */
    coverage: z
      .object({
        turns: z.literal('current-run'),
        participants: z.literal('current-run'),
        artifacts: z.enum(['referenced-window', 'restricted']),
        taskInputs: z.enum(['available', 'unavailable', 'restricted']),
        runtimeActivity: z.enum(['available', 'unavailable', 'restricted']),
      })
      .optional(),
    now: z
      .object({
        turnId: TurnIdSchema.nullable(),
        status: ActiveTurnStatusSchema,
        step: z
          .object({
            itemId: ItemIdSchema,
            kind: z.string(),
            title: z.string().nullable(),
            startedAt: TimestampSchema,
          })
          .nullable(),
        lastEventAt: TimestampSchema.nullable(),
        queuePosition: z.number().int().positive().nullable(),
        stepsReportedLive: z.boolean().nullable(),
      })
      .optional(),
    latestPlan: DashboardPlanSchema.nullable().optional(),
    attention: z
      .object({
        items: z.array(DashboardAttentionRowSchema).max(8),
        more: z.boolean(),
        restricted: z.boolean(),
      })
      .optional(),
    environment: z
      .object({
        visibility: z.enum(['available', 'restricted']),
        observationAvailability: z.enum(['available', 'unavailable', 'restricted']).optional(),
        observation: z
          .object({
            phase: z.string(),
            outcome: z.string(),
            placement: z.enum(['local', 'remote', 'unknown']),
            observedAt: TimestampSchema,
            ageSeconds: z.number().int().nonnegative(),
          })
          .nullable(),
        model: z
          .object({
            id: z.string(),
            source: z.enum(['turn-admission', 'scheduler-admission', 'package-preference']),
          })
          .nullable(),
      })
      .optional(),
    viewerUserId: UserIdSchema.nullable(),
    participants: z.array(
      z.union(
        ActorRefSchema.options.map((schema) =>
          z
            .object({
              kind: schema.shape.kind,
              id: schema.shape.id,
              displayName: z.string().min(1),
            })
            .strict()
        )
      )
    ),
    thread: ProductThreadSchema,
    turns: z.array(ProductTurnSchema),
    artifacts: z.array(DashboardArtifactSummarySchema),
    workStatus: ThreadWorkStatusSchema,
    composer: z.object({
      disabled: z.boolean(),
      defaultAgentId: z.string().min(1).nullable(),
    }),
    itemLog: z.object({
      href: z.string().min(1),
    }),
    taskInputs: z.array(ThreadTaskInputSchema),
    /** Authoritative request state; Items remain historical communication. */
    pendingRequests: z
      .array(
        z.object({
          requestId: z.string().min(1),
          approvalEffect: ApprovalEffectPreviewSchema.optional(),
          canRespond: z.boolean().optional(),
          state: z.enum([...PendingRequestStateSchema.options, 'inspect-only']),
          resolution: PendingRequestResolutionSchema.nullable(),
          ending: PendingRequestEndingSchema.nullable(),
          disposition: PendingRequestDispositionSchema.nullable(),
        })
      )
      .optional(),
    /** Lossy outward activity, never retained bodies, execution authority, or proof of completeness. */
    runtimeActivity: z
      .array(
        z
          .object({
            turnId: TurnIdSchema,
            contentCapture: z.enum(['off', 'on', 'unknown']),
            coverage: z.enum(['collecting', 'partial', 'unavailable']),
            entries: z
              .array(
                z
                  .object({
                    sequence: z.number().int().nonnegative(),
                    observedAt: z.iso.datetime(),
                    kind: z.enum(['child-started', 'progress', 'result', 'failure']),
                    label: z.string().min(1).max(80).optional(),
                    text: z.string().max(THREAD_RUNTIME_ACTIVITY_MAX_TEXT_CHARACTERS).optional(),
                    textTruncated: z.boolean(),
                  })
                  .strict()
              )
              .max(THREAD_RUNTIME_ACTIVITY_MAX_ENTRIES),
            omittedEntryCount: z.number().int().nonnegative(),
          })
          .strict()
      )
      .optional(),
  })
  .refine(
    (value) => threadDashboardBytes(value) <= THREAD_DASHBOARD_MAX_BYTES,
    'Dashboard exceeds its UTF-8 JSON byte budget.'
  )
  .refine(
    (value) => value.turns.every((turn) => turn.items.length === 0),
    'Dashboard run headers do not embed Items.'
  );

/** Agent health refresh response payload. */
export const AgentHealthRefreshResponseSchema = z.object({
  items: z.array(AgentHealthSchema.extend({ agentId: AgentIdSchema })),
});

export { ListThreadItemsResponseSchema };

/** Compact artifact summary shown in product work status surfaces. */
export type DashboardArtifactSummary = z.infer<typeof DashboardArtifactSummarySchema>;
/** Thread-level product work status shown above the protocol item stream. */
export type ThreadWorkStatus = z.infer<typeof ThreadWorkStatusSchema>;
/** App-local worker checkpoint recovery stage surfaced by recovery diagnostics. */
export type WorkerRecoveryStage = z.infer<typeof WorkerRecoveryStageSchema>;
/** Materialized interrupted worker state row surfaced by recovery diagnostics. */
export type InterruptedWorkerState = z.infer<typeof InterruptedWorkerStateSchema>;
/** Response payload listing materialized interrupted worker states. */
export type ListInterruptedWorkerStatesResponse = z.infer<
  typeof ListInterruptedWorkerStatesResponseSchema
>;
/** Request body for releasing one authoritatively interrupted worker attempt for later retry. */
export type RetryInterruptedWorkerCheckpointRequest = z.infer<
  typeof RetryInterruptedWorkerCheckpointRequestSchema
>;

/** Response payload returned after retrying one denied scheduler admission. */
export type RetrySchedulerAdmissionResponse = z.infer<typeof RetrySchedulerAdmissionResponseSchema>;

/** Response payload returned after cancelling one scheduler admission. */
export type CancelSchedulerAdmissionResponse = z.infer<
  typeof CancelSchedulerAdmissionResponseSchema
>;
/** Workspace-filtered scheduler admission read model. */
export type SchedulerAdmissionReadModel = z.infer<typeof SchedulerAdmissionReadModelSchema>;
/** Response payload listing workspace-filtered scheduler admissions. */
export type ListSchedulerAdmissionsResponse = z.infer<typeof ListSchedulerAdmissionsResponseSchema>;
/** Workspace dashboard response payload. */
export type WorkspaceDashboardResponse = z.infer<typeof WorkspaceDashboardResponseSchema>;
/** Thread dashboard response payload. */
export type ThreadDashboardResponse = z.infer<typeof ThreadDashboardResponseSchema>;
/** Derived initiating-request summary on the authorized Thread dashboard. */
export type ThreadTaskInput = z.infer<typeof ThreadTaskInputSchema>;
/** Agent health refresh response payload. */
export type AgentHealthRefreshResponse = z.infer<typeof AgentHealthRefreshResponseSchema>;
export type { ListThreadItemsResponse } from '@openkit/protocol';
