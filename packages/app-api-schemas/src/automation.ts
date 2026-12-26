import {
  AutomationIdSchema,
  RecurringExpiredRangeIdSchema,
  RecurringOccurrenceIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { MonthlyUtcScheduleSchema } from '@openkit/protocol/retained';
import { z } from 'zod';

const selections = {
  agentId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
};

const timing = {
  intervalSeconds: z.number().int().min(5).optional(),
  monthlyUtc: MonthlyUtcScheduleSchema.optional(),
};

function requireOneTiming(
  value: z.infer<z.ZodObject<typeof timing>>,
  context: z.RefinementCtx
): void {
  if ((value.intervalSeconds === undefined) === (value.monthlyUtc === undefined))
    context.addIssue({
      code: 'custom',
      message: 'Exactly one intervalSeconds or monthlyUtc timing rule is required.',
    });
}

const editable = {
  name: z.string().min(1),
  threadId: ThreadIdSchema,
  ...timing,
  prompt: z.string().min(1),
  ...selections,
};

/** Shared schedule metadata present on both full and limited-Thread hidden projections. */
const sharedRecordFields = {
  id: AutomationIdSchema,
  workspaceId: WorkspaceIdSchema,
  ...timing,
  responsibleUserId: UserIdSchema,
  runsForUserId: UserIdSchema.nullable(),
  status: z.enum(['paused', 'active', 'deleted']),
  revision: z.number().int().positive(),
  nextScheduledAt: z.iso.datetime().nullable(),
  greatestAccountedScheduledAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  deletedAt: z.iso.datetime().nullable(),
};

/** Full schedule projection fields before complete-cadence validation. */
const AutomationRecordFieldsSchema = z
  .object({
    ...sharedRecordFields,
    ...editable,
    actor: z.object({
      kind: z.literal('automation'),
      id: AutomationIdSchema,
      responsibleUserId: UserIdSchema,
    }),
    detailsHidden: z.literal(false).optional(),
  })
  .strict();

/** Minimal schedule projection fields when an administrator cannot read a limited shared Thread. */
const AutomationHiddenRecordFieldsSchema = z
  .object({
    ...sharedRecordFields,
    detailsHidden: z.literal(true),
  })
  .strict();

/** Full schedule projection returned when the caller may read the target Thread. */
export const AutomationFullRecordSchema =
  AutomationRecordFieldsSchema.superRefine(requireOneTiming);

/** Minimal schedule projection returned to an administrator for an unreadable limited shared Thread. */
export const AutomationHiddenRecordSchema =
  AutomationHiddenRecordFieldsSchema.superRefine(requireOneTiming);

/** Durable schedule projection; the author binding and one complete cadence are immutable history inputs. */
export const AutomationRecordSchema = z.union([
  AutomationFullRecordSchema,
  AutomationHiddenRecordSchema,
]);

/** Workspace-authorized schedule collection. */
export const ListAutomationsResponseSchema = z.object({ items: z.array(AutomationRecordSchema) });

/** Full schedule record returned when the caller may read its Thread. */
export type AutomationFullRecord = z.infer<typeof AutomationFullRecordSchema>;
/** Minimal schedule record returned to an administrator when its limited shared Thread is hidden. */
export type AutomationHiddenRecord = z.infer<typeof AutomationHiddenRecordSchema>;
/** Fixed-interval or monthly UTC schedule returned by NanoCore. */
export type AutomationRecord = z.infer<typeof AutomationRecordSchema>;
/** Workspace-authorized collection response. */
export type ListAutomationsResponse = z.infer<typeof ListAutomationsResponseSchema>;

/** Immutable authored request retained by occurrences and expired ranges. */
export const AutomationDefinitionSnapshotSchema = AutomationRecordFieldsSchema.pick({
  threadId: true,
  actor: true,
  prompt: true,
  agentId: true,
  profileId: true,
  modelId: true,
  monthlyUtc: true,
});

/** Closed admission outcomes; dependency exception text never becomes public history. */
export const AutomationAttemptCodeSchema = z.enum([
  'accepted',
  'authority_denied',
  'workspace_missing',
  'thread_missing',
  'identity_inactive',
  'selection_unavailable',
  'invalid_input',
  'preparation_failed',
  'scheduler_unavailable',
  'queue_backlog_full',
  'queue_full',
  'admission_failed',
]);

/** Individual trigger history, with public selections and a current scheduler-status join. */
export const AutomationOccurrenceSchema = z.object({
  source: z.enum(['slot', 'event']),
  id: RecurringOccurrenceIdSchema,
  scheduleId: AutomationIdSchema,
  workspaceId: WorkspaceIdSchema,
  definitionRevision: z.number().int().positive(),
  scheduledAt: z.iso.datetime(),
  deadline: z.iso.datetime(),
  snapshot: AutomationDefinitionSnapshotSchema,
  state: z.enum([
    'pending',
    'admission-accepted',
    'admission-failed',
    'expired',
    'cancelled',
    'recovery_required',
  ]),
  attempts: z
    .array(
      z.object({
        number: z.number().int().min(1).max(3),
        at: z.iso.datetime(),
        code: AutomationAttemptCodeSchema,
        summary: z.string().min(1),
      })
    )
    .max(3),
  requestId: z.string().uuid(),
  queueEntryId: z.string().min(1).nullable(),
  turnId: TurnIdSchema.nullable(),
  createdAt: z.iso.datetime(),
  terminalAt: z.iso.datetime().nullable(),
  resolvedSelection: z
    .object({
      agentId: z.string().min(1),
      profileId: z.string().nullable(),
      modelId: z.string().min(1),
    })
    .nullable(),
  schedulerStatus: z.enum(['queued', 'admitted', 'denied', 'cancelled', 'expired']).nullable(),
  publicationIssue: z.enum(['turn_missing', 'turn_contradictory']).nullable(),
  publicationUncertainSince: z.iso.datetime().optional(),
});

/** Exact missed nominal coverage; reads return a range without expanding its occurrences. */
export const AutomationExpiredRangeSchema = z
  .object({
    id: RecurringExpiredRangeIdSchema,
    scheduleId: AutomationIdSchema,
    workspaceId: WorkspaceIdSchema,
    definitionRevision: z.number().int().positive(),
    ...timing,
    firstScheduledAt: z.iso.datetime(),
    lastScheduledAt: z.iso.datetime(),
    count: z.number().int().positive(),
    snapshot: AutomationDefinitionSnapshotSchema,
    reason: z.literal('deadline_elapsed'),
    createdAt: z.iso.datetime(),
    terminalAt: z.iso.datetime(),
  })
  .superRefine(requireOneTiming);

/** Bounded newest-first history cursor uses the last returned nominal instant. */
export const AutomationHistoryRequestSchema = z.object({
  automationId: AutomationIdSchema,
  limit: z.number().int().min(1).max(128).optional(),
  before: z.iso.datetime().optional(),
  includePublicationDiagnostics: z.literal(true).optional(),
});

/** Joined occurrence history and inert exact ranges; no backend or host path is exposed. */
export const AutomationHistoryResponseSchema = z.object({
  items: z.array(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('occurrence'), record: AutomationOccurrenceSchema }),
      z.object({ kind: z.literal('expired-range'), record: AutomationExpiredRangeSchema }),
    ])
  ),
  nextBefore: z.iso.datetime().nullable(),
});

/** Public bounded history response. */
export type AutomationHistoryResponse = z.infer<typeof AutomationHistoryResponseSchema>;
/** Public occurrence with actual retained Turn availability, never a publication or retry grant. */
export type AutomationOccurrence = z.infer<typeof AutomationOccurrenceSchema>;
