import {
  ActionIdSchema,
  ConnectorConditionalWriteSchema,
  ConnectorDigestSchema,
  ConnectorEndpointSchema,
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
  endpoint: ConnectorEndpointSchema,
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
  conditionalWrite: ConnectorConditionalWriteSchema.nullable(),
  consequence: z.string(),
});

/** Only the authorized, verified captured App definition may supply these values. */
export const AppApprovalSchema = z.strictObject({
  key: z.strictObject({
    origin: z.literal('app'),
    appId: z.string().min(1).max(128),
    actionId: ActionIdSchema,
  }),
  version: ConnectorDigestSchema,
  bindingRevision: z.int().nonnegative(),
  requestId: RequestIdSchema,
  turnId: TurnIdSchema,
  actor: ActorRefSchema,
  representedPerson: UserIdSchema,
  requiredApprover: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('responsible-person'),
      responsibleUserId: UserIdSchema,
    }),
    z.strictObject({
      kind: z.literal('responsible-person-or-admin'),
      responsibleUserId: UserIdSchema,
    }),
  ]),
  effect: z.enum(['read', 'write']),
  /** App title from the captured App definition version (the App's own words). */
  appTitle: z.string().min(1),
  /** Action purpose from the captured App definition version (the App's own words). */
  purpose: z.string().min(1),
  arguments: z.record(z.string(), z.json()),
  /** Core's consequence sentence for running this captured Action once. */
  consequence: z.string().min(1),
});

/** Structured Action approval payload shared across connector and Light App origins. */
export const ActionApprovalSchema = z.union([ConnectorApprovalSchema, AppApprovalSchema]);

/** Derived human disclosure; no preview state or argument copy is persisted. */
export const ApprovalEffectPreviewSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      summary: z.string(),
      detail: z.string(),
      action: ActionApprovalSchema.optional(),
    })
    .strip(),
  z.object({ status: z.literal('unavailable'), reason: z.string() }).strip(),
]);
export type AppApproval = z.infer<typeof AppApprovalSchema>;
export type ActionApproval = z.infer<typeof ActionApprovalSchema>;
export type ApprovalEffectPreview = z.infer<typeof ApprovalEffectPreviewSchema>;
