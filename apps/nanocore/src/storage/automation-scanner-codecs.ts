import { AuditAuthenticationSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  AutomationDefinitionMutationSchema,
  automationActorSchema,
} from './control-store-admission-codecs.js';
import type { ExpiredOccurrenceRange, RecurringOccurrence, Schedule } from './recurring-records.js';
import { StoredRecurringOccurrenceV1Schema } from './recurring-retained-v1.js';

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const eventKey = id.max(1024);
export const ControlAutomationScannerSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('lineage'), id }),
  z.strictObject({ action: z.literal('get'), id }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    action: z.literal('history'),
    id,
    limit: z.number().int().min(1).max(128),
    before: timestamp.optional(),
  }),
  z.strictObject({
    action: z.literal('definition'),
    mutation: AutomationDefinitionMutationSchema,
    userId: id,
    actor: automationActorSchema.optional(),
    authentication: AuditAuthenticationSchema.optional(),
    timestamp,
  }),
  z.strictObject({ action: z.literal('wake') }),
  z.strictObject({
    action: z.literal('scan'),
    timestamp,
    after: z.strictObject({ at: z.number().int(), id }).optional(),
  }),
  z.strictObject({ action: z.literal('find'), queueEntryId: id }),
  z.strictObject({ action: z.literal('duplicate'), scheduleId: id, eventKey }),
  z.strictObject({
    action: z.literal('event'),
    scheduleId: id,
    eventKey,
    queueEntryId: id,
    sourceTurnId: id,
    threadId: id,
    prompt: id,
    timestamp,
  }),
  z.strictObject({
    action: z.literal('outcome'),
    queueEntryId: id,
    outcome: StoredRecurringOccurrenceV1Schema.shape.outcome.unwrap(),
  }),
]);
export type ControlAutomationScanner = z.infer<typeof ControlAutomationScannerSchema>;
export type ControlAutomationScannerResult =
  | { kind: 'lineage'; ownerUserId: string | null }
  | { kind: 'schedule'; record: Schedule | null }
  | { kind: 'list'; items: Schedule[] }
  | {
      kind: 'history';
      items: (
        | { kind: 'occurrence'; record: RecurringOccurrence; turnPublished: boolean }
        | { kind: 'expired-range'; record: ExpiredOccurrenceRange }
      )[];
      nextBefore: string | null;
    }
  | { kind: 'wake'; at: number | null }
  | { kind: 'scan'; occurrences: RecurringOccurrence[]; next: { at: number; id: string } | null }
  | { kind: 'occurrence'; record: RecurringOccurrence | null }
  | { kind: 'conflict' | 'missing' | 'denied'; message: string };
