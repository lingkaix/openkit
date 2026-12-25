import {
  ActionIdSchema,
  ActionObjectSchema,
  CatalogScopeSchema,
  ConnectorDigestSchema,
  ConnectorIdSchema,
} from '@openkit/config-schema/action-declaration';
import { RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const key = z.discriminatedUnion('origin', [
  z.strictObject({
    origin: z.literal('connector'),
    scope: CatalogScopeSchema,
    entryId: ConnectorIdSchema,
    actionId: ActionIdSchema,
  }),
  z.strictObject({
    origin: z.literal('app'),
    appId: z.string().min(1).max(128),
    actionId: ActionIdSchema,
  }),
]);
const pin = z.strictObject({
  key,
  version: ConnectorDigestSchema,
  bindingRevision: z.int().positive(),
});
const summary = pin.extend({
  purpose: z.string().max(512),
  effect: z.enum(['read', 'write']),
  inputSummary: z.array(z.string().max(128)).max(128),
});
const target = pin.extend({ workspaceId: WorkspaceIdSchema });
const invocation = target.extend({ arguments: z.record(z.string(), z.json()) });
const read = {
  binding: 'json',
  stability: 'release-coupled',
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: [
    'local-user',
    'user-session',
    'user-bearer',
    'deployment-administrator',
    'worker-package',
  ],
  scope: { kind: 'body-workspace', field: 'workspaceId' },
  target: { kind: 'workspace' },
  mutating: false,
} as const;

export const ACTION_OPERATION_DEFINITIONS = {
  'action.search': {
    ...read,
    policyOperation: 'action.discover',
    description: 'Search visible Actions in one Workspace.',
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      query: z.string().max(256),
      limit: z.int().min(1).max(100).default(20),
    }),
    outputSchema: z.strictObject({ items: z.array(summary).max(100) }),
  },
  'action.describe': {
    ...read,
    policyOperation: 'action.discover',
    description: 'Describe one exact visible Action.',
    inputSchema: target,
    outputSchema: summary.extend({
      input: ActionObjectSchema,
      output: ActionObjectSchema,
    }),
  },
  'action.read': {
    ...read,
    policyOperation: 'action.read',
    description:
      'Reserved for pinned read-only Actions; this release has no read-only Action implementation.',
    inputSchema: invocation,
    outputSchema: z.strictObject({ result: z.json() }),
  },
  'action.call': {
    ...read,
    policyOperation: 'action.execute',
    description: 'Request one exact mutating Action.',
    mutating: true,
    inputSchema: invocation.extend({ requestId: RequestIdSchema }),
    outputSchema: z.strictObject({ result: z.json() }),
  },
} as const satisfies Record<string, OperationDefinition>;
