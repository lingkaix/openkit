import {
  ItemIdSchema,
  ItemSchema,
  ProductTurnSchema,
  ReasoningEffortSchema,
  ThreadIdSchema,
  TurnFileInputsSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { ConversationArtifactReferenceSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { RouteUnavailableReasonSchema } from './diagnostics.js';
import { WorkerEnvironmentStorageChoiceSchema } from './worker-environment.js';

/** Binary carriage of the same conversation.submit command, with ordered exact originals. */
export const CONVERSATION_FILE_MEDIA_TYPE = 'application/vnd.openkit.conversation-files';
/** Maximum strict UTF-8 operation metadata bytes before original file streaming begins. */
export const MAX_CONVERSATION_FILE_METADATA_BYTES = 1_048_576;

/** Product-safe logical model choice published for one conversation target. */
export const ConversationModelChoiceSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    capabilities: z.array(z.string().min(1)),
    /** Public resolver controls, including a declared empty options list. */
    reasoningEffortLevels: z.array(ReasoningEffortSchema).optional(),
  })
  .strict();

/** Typed cause when a conversation target cannot start because of its model. */
export const ConversationTargetUnavailableCodeSchema = z.enum([
  'model_away',
  'model_not_ready',
  'model_catalog_unreadable',
  'model_no_text_input',
]);
/** Typed cause when a conversation target cannot start because of its model. */
export type ConversationTargetUnavailableCode = z.infer<
  typeof ConversationTargetUnavailableCodeSchema
>;

/** Workspace-scoped conversation target projection. */
export const ConversationTargetSchema = z
  .object({
    targetRef: z.string().min(1),
    kind: z.enum([
      'assistant',
      'knowledge-manager',
      'goal-coordinator',
      'warm-worker',
      'running-worker',
      'new-task-worker',
    ]),
    label: z.string().min(1),
    description: z.string().min(1).nullable(),
    availability: z.enum(['available', 'busy', 'unavailable']),
    unavailableReason: z.string().min(1).nullable(),
    unavailableCode: ConversationTargetUnavailableCodeSchema.nullable().optional(),
    threadId: ThreadIdSchema.nullable(),
    profileId: z.string().min(1).nullable(),
    /** Exact current Task only; a capability projection never authorizes dispatch. */
    activeTurnId: TurnIdSchema.nullable().optional(),
    steerAvailability: z.enum(['available', 'busy', 'unsupported', 'unavailable']).optional(),
    steerUnavailableReason: z.string().min(1).max(512).nullable().optional(),
    logicalModels: z.array(ConversationModelChoiceSchema),
    defaultLogicalModelId: z.string().min(1).nullable(),
    /** This target discloses selected files and the exact brief into new shared Worker work. */
    requiresFileHandoffConfirmation: z.boolean().optional(),
  })
  .strict()
  .superRefine((target, context) => {
    if (
      target.steerAvailability === 'available' &&
      (target.kind !== 'running-worker' ||
        !target.activeTurnId ||
        target.steerUnavailableReason !== null)
    )
      context.addIssue({
        code: 'custom',
        message: 'Available live steer requires an exact Worker Turn and no refusal reason.',
      });
    if (
      target.steerAvailability &&
      target.steerAvailability !== 'available' &&
      target.steerUnavailableReason === null
    )
      context.addIssue({
        code: 'custom',
        message: 'Unavailable live steer requires its safe reason.',
      });
    if (target.unavailableCode && target.availability === 'available')
      context.addIssue({
        code: 'custom',
        message: 'An available target cannot carry an unavailability code.',
      });
    if (target.unavailableCode && target.unavailableReason === null)
      context.addIssue({
        code: 'custom',
        message: 'An unavailability code requires its prose reason.',
      });
  });

/** Context-sensitive target catalog returned to the shared Composer. */
export const ConversationTargetCatalogSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema.nullable(),
    targets: z.array(ConversationTargetSchema),
    defaultTargetRef: z.string().min(1),
    /** Present only when a transcription route member is configured. */
    transcription: z
      .object({
        available: z.boolean(),
        unavailableReason: RouteUnavailableReasonSchema.nullable(),
      })
      .strict()
      .refine(
        (route) => route.available === (route.unavailableReason === null),
        'Unavailable transcription routes require their supply reason.'
      )
      .optional(),
  })
  .strict();

/** Request body for one structured conversation submission. */
export const SubmitConversationRequestSchema = z
  .object({
    input: z.string(),
    targetRef: z.string().min(1),
    logicalModelId: z.string().min(1).optional(),
    /** Explicit immutable Turn preference and command identity input. */
    reasoningEffort: ReasoningEffortSchema.optional(),
    artifactRefs: z.array(ConversationArtifactReferenceSchema).default([]),
    /** Ordered exact input identity; the file-body binding supplies matching verified originals. */
    fileInputs: z
      .array(TurnFileInputsSchema.element.strict())
      .max(10_000)
      .pipe(TurnFileInputsSchema)
      .optional(),
    /** Confirmation is bound to the exact submitted payload by the existing command receipt. */
    fileHandoffConfirmed: z.literal(true).optional(),
    requestId: z.string().min(1),
    /** Explicit retained-storage choice forwarded only to new Task Worker starts. */
    workerStorageChoice: WorkerEnvironmentStorageChoiceSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.input.trim() && value.artifactRefs.length === 0 && !value.fileInputs?.length) {
      ctx.addIssue({ code: 'custom', message: 'Conversation input or an Artifact is required.' });
    }
    const refs = new Set<string>();
    for (const [index, artifact] of value.artifactRefs.entries()) {
      const key = `${artifact.artifactId}:${artifact.artifactVersion}`;
      if (refs.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Duplicate Artifact reference.',
          path: ['artifactRefs', index],
        });
      }
      refs.add(key);
    }
  });

/** Terminal routing outcome selected by Core Assistant. */
export const ChatModeOutcomeSchema = z.enum([
  'answered',
  'clarification-needed',
  'task-handoff',
  'goal-handoff',
  'accepted',
  'refused',
]);

/** App API projection for a Chat Mode handoff status item. */
export const ChatModeHandoffSchema = z.object({
  targetMode: z.enum(['task', 'goal']),
  reason: z.string().min(1),
  statusItemId: ItemIdSchema,
});

/** Response returned after Core Assistant records one Chat Mode outcome. */
export const SubmitConversationResponseSchema = z.object({
  outcome: ChatModeOutcomeSchema,
  explanation: z.string().min(1),
  turn: ProductTurnSchema,
  item: ItemSchema,
  handoff: ChatModeHandoffSchema.nullable(),
  originatingWorkspaceId: WorkspaceIdSchema,
  originatingThreadId: ThreadIdSchema,
  receivingWorkspaceId: WorkspaceIdSchema,
  receivingThreadId: ThreadIdSchema,
  targetRef: z.string().min(1),
  logicalModelId: z.string().min(1).nullable(),
});

/** Structured conversation submission. */
export type SubmitConversationRequest = z.infer<typeof SubmitConversationRequestSchema>;
/** Structured conversation response. */
export type SubmitConversationResponse = z.infer<typeof SubmitConversationResponseSchema>;
/** Workspace-scoped target catalog. */
export type ConversationTargetCatalog = z.infer<typeof ConversationTargetCatalogSchema>;
