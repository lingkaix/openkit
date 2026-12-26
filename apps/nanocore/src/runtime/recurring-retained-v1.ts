import {
  AutomationIdSchema,
  RecurringExpiredRangeIdSchema,
  RecurringOccurrenceIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

// SQL owns the outer markers. These fixed payloads keep retained meaning separate from wire admission.
const StoredRecurringMonthlyUtcV1Schema = z.object({
  zone: z.literal('UTC'),
  dayOfMonth: z.number().int().min(1).max(28),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  second: z.number().int().min(0).max(59),
});
const storedTiming = {
  intervalSeconds: z.number().int().min(5).optional(),
  monthlyUtc: StoredRecurringMonthlyUtcV1Schema.optional(),
};
/** Fixed v1 cadence shared by retained record decoders and native nominal arithmetic. */
export const StoredAutomationCadenceV1Schema = z
  .object(storedTiming)
  .superRefine(requireOneStoredTiming);
const storedSelections = {
  agentId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
};
const StoredRecurringActorV1Schema = z.object({
  kind: z.literal('automation'),
  id: AutomationIdSchema,
  responsibleUserId: UserIdSchema,
});
/** Closed trigger outcome codes; summaries never contain dependency exception text. */
const refusedReason = z.enum([
  'thread_busy',
  'authority_denied',
  'selection_unavailable',
  'admission_failed',
]);
/** Immutable authored request shared by individual occurrences and expired ranges. */
const StoredRecurringDefinitionSnapshotV1Schema = z.object({
  threadId: ThreadIdSchema,
  actor: StoredRecurringActorV1Schema,
  prompt: z.string().min(1),
  ...storedSelections,
  monthlyUtc: StoredRecurringMonthlyUtcV1Schema.optional(),
});
/** Fixed schedule payload; identity and nominal cursor checks remain in the native reader. */
export const StoredRecurringScheduleV1Schema = z
  .object({
    id: AutomationIdSchema,
    workspaceId: WorkspaceIdSchema,
    name: z.string().min(1),
    threadId: ThreadIdSchema,
    ...storedTiming,
    prompt: z.string().min(1),
    ...storedSelections,
    responsibleUserId: UserIdSchema,
    actor: StoredRecurringActorV1Schema,
    status: z.enum(['paused', 'active', 'deleted']),
    revision: z.number().int().positive(),
    authorization: z
      .object({ userId: UserIdSchema, revision: z.number().int().positive() })
      .nullable(),
    nextScheduledAt: z.iso.datetime().nullable(),
    greatestAccountedScheduledAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    deletedAt: z.iso.datetime().nullable(),
    requiredFeatures: z.array(z.never()).optional(),
  })
  .superRefine(requireOneStoredTiming);
/** An absent outcome is an outstanding decision, including a lost Core ACK. */
export const StoredRecurringOccurrenceV1Schema = z.object({
  id: RecurringOccurrenceIdSchema,
  scheduleId: AutomationIdSchema,
  workspaceId: WorkspaceIdSchema,
  definitionRevision: z.number().int().positive(),
  generation: z.number().int().positive(),
  initiatedBy: UserIdSchema,
  scheduledAt: z.iso.datetime(),
  snapshot: StoredRecurringDefinitionSnapshotV1Schema,
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('slot') }),
    z.object({
      kind: z.literal('event'),
      eventKey: z.string().min(1).max(1024),
      sourceTurnId: TurnIdSchema,
    }),
  ]),
  requestId: z.string().uuid(),
  turnId: TurnIdSchema,
  queueEntryId: z.string().min(1),
  inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.iso.datetime(),
  outcome: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('accepted'), at: z.iso.datetime() }),
      z.object({ kind: z.literal('refused'), reason: refusedReason, at: z.iso.datetime() }),
    ])
    .nullable(),
  requiredFeatures: z.array(z.never()).optional(),
});
/** Fixed range payload; the native range decoder also checks exact cadence coverage and actor identity. */
export const StoredRecurringExpiredRangeV1Schema = z
  .object({
    id: RecurringExpiredRangeIdSchema,
    scheduleId: AutomationIdSchema,
    workspaceId: WorkspaceIdSchema,
    definitionRevision: z.number().int().positive(),
    ...storedTiming,
    firstScheduledAt: z.iso.datetime(),
    lastScheduledAt: z.iso.datetime(),
    count: z.number().int().positive(),
    snapshot: StoredRecurringDefinitionSnapshotV1Schema,
    reason: z.literal('deadline_elapsed'),
    createdAt: z.iso.datetime(),
    terminalAt: z.iso.datetime(),
    requiredFeatures: z.array(z.never()).optional(),
  })
  .superRefine(requireOneStoredTiming);

/** Requires exactly one of the two fixed v1 timing forms. */
function requireOneStoredTiming(
  value: { intervalSeconds?: number | undefined; monthlyUtc?: unknown },
  context: z.RefinementCtx
): void {
  if ((value.intervalSeconds === undefined) === (value.monthlyUtc === undefined))
    context.addIssue({
      code: 'custom',
      message: 'Exactly one intervalSeconds or monthlyUtc timing rule is required.',
    });
}
