import {
  AccessTokenIdSchema,
  AuthenticationSessionIdSchema,
  LaunchIdSchema,
  NanoHostTransportTokenIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { OpenKitAccessTokenRecordSchema } from './auth.js';
import { NanoHostTransportTokenRecordSchema } from './nanohost.js';

/** Names one issued key of an extension. It is not the key, and a later key has another name. */
const ExtensionKeyIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[0-9a-f]{32}$/u);

/** One redacted projection over the original inbound credential owners. */
export const InboundCredentialRecordSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('access-token'),
      id: AccessTokenIdSchema,
      record: OpenKitAccessTokenRecordSchema,
      integrationId: z.string().min(1).nullable(),
      operationsDelegation: z
        .strictObject({
          enabled: z.boolean(),
          canGrant: z.boolean(),
          canRevoke: z.boolean(),
        })
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('auth-session'),
      id: AuthenticationSessionIdSchema,
      issuedAt: z.string().datetime(),
      expiresAt: z.string().datetime(),
      status: z.enum(['active', 'expired']),
      current: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('worker-run'),
      id: TurnIdSchema,
      workspaceId: WorkspaceIdSchema,
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
      launchId: LaunchIdSchema,
      status: z.enum(['open', 'closing']),
      issuedAt: z.string().datetime(),
      expiresAt: z.string().datetime().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('nanohost-transport'),
      id: NanoHostTransportTokenIdSchema,
      record: NanoHostTransportTokenRecordSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('extension-key'),
      id: ExtensionKeyIdSchema,
      name: z.string().min(1),
      lastUsedAt: z
        .string()
        .datetime()
        .nullable()
        .describe(
          'Null if the key was not used since the server started or the connection changed.'
        ),
    })
    .strict(),
]);

/** A selector identifies one original owner; it never carries credential material. */
export const RevokeInboundCredentialRequestSchema = z
  .object({
    kind: z.enum([
      'access-token',
      'auth-session',
      'worker-run',
      'nanohost-transport',
      'extension-key',
    ]),
    id: z.string().min(1).max(256),
  })
  .strict()
  .superRefine((value, context) => {
    const schema = {
      'access-token': AccessTokenIdSchema,
      'auth-session': AuthenticationSessionIdSchema,
      'worker-run': TurnIdSchema,
      'nanohost-transport': NanoHostTransportTokenIdSchema,
      'extension-key': ExtensionKeyIdSchema,
    }[value.kind];
    if (!schema.safeParse(value.id).success)
      context.addIssue({
        code: 'custom',
        path: ['id'],
        message: 'Credential selector does not match its kind.',
      });
  });

/** Redacted inventory. Only keys of an extension can be missing, and the answer then says so. Run rows contain no sandbox route credential or hash. */
export const ListInboundCredentialsResponseSchema = z
  .object({
    items: z.array(InboundCredentialRecordSchema),
    canManageServerCredentials: z.boolean(),
    canManageOperationsDelegation: z.boolean().optional(),
    extensionKeysUnavailable: z
      .literal(true)
      .optional()
      .describe('The extension did not answer, so its keys are missing from this list.'),
  })
  .strict();

/** A run can truthfully remain in its existing cancellation and cleanup lifecycle. */
export const RevokeInboundCredentialResponseSchema = z
  .object({
    status: z.enum(['revoked', 'ending']),
  })
  .strict();

export type InboundCredentialRecord = z.infer<typeof InboundCredentialRecordSchema>;
