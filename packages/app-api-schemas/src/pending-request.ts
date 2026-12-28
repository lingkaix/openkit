import {
  GeneralConnectorConditionalWriteSchema,
  GeneralConnectorEndpointSchema,
} from '@openkit/config-schema/action-declaration';
import { ActorRefSchema, RequestIdSchema, TurnIdSchema, UserIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { ConnectorPinSchema } from './action-operations.js';

/** Only the authorized, complete pre-injection effect may supply these values. */
export const ConnectorApprovalSchema = ConnectorPinSchema.extend({
  requestId: RequestIdSchema,
  turnId: TurnIdSchema,
  actor: ActorRefSchema,
  representedPerson: UserIdSchema,
  requiredApprover: z.strictObject({
    kind: z.literal('responsible-person-or-admin'),
    responsibleUserId: UserIdSchema,
  }),
  effect: z.enum(['read', 'write']),
  accountId: z.string(),
  endpoint: GeneralConnectorEndpointSchema,
  url: z.string(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  targets: z.record(z.string(), z.json()),
  constants: z.array(
    z.strictObject({
      place: z.enum(['path', 'query', 'header', 'body']),
      name: z.string(),
      value: z.union([z.string(), z.number(), z.boolean()]),
    })
  ),
  arguments: z.record(z.string(), z.json()),
  conditionalWrite: GeneralConnectorConditionalWriteSchema.nullable(),
  consequence: z.string(),
});

/** Derived human disclosure; no preview state or argument copy is persisted. */
export const ApprovalEffectPreviewSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      summary: z.string(),
      detail: z.string(),
      action: ConnectorApprovalSchema.optional(),
    })
    .strip(),
  z.object({ status: z.literal('unavailable'), reason: z.string() }).strip(),
]);
export type ApprovalEffectPreview = z.infer<typeof ApprovalEffectPreviewSchema>;
