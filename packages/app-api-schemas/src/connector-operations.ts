import {
  CatalogScopeSchema,
  ConnectorConnectionSchema,
  ConnectorDeclarationSchema,
  ConnectorDigestSchema,
  ConnectorEndpointSchema,
  ConnectorEntrySchema,
  ConnectorIdSchema,
  ConnectorVersionSchema,
} from '@openkit/config-schema/action-declaration';
import { ConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import { AgentIdSchema, RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const revision = z.int().nonnegative();
const target = z.strictObject({ catalogScope: CatalogScopeSchema, entryId: ConnectorIdSchema });
const command = target.extend({ requestId: RequestIdSchema, expectedReadSet: ConfigReadSetSchema });
const result = z.strictObject({ revision });
const workerSetup = z.strictObject({ workspaceId: WorkspaceIdSchema, agentId: AgentIdSchema });
const administration = {
  binding: 'json',
  stability: 'release-coupled',
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'deployment-administrator'],
  scope: { kind: 'server' },
  target: { kind: 'server', family: 'mcp' },
  policyOperation: 'api.call',
  mutating: true,
} as const;

export const CONNECTOR_OPERATION_DEFINITIONS = {
  'administration.connector-stage': {
    ...administration,
    description: 'Validate and retain an HTTP connector without changing the active version.',
    inputSchema: command.extend({
      declaration: ConnectorDeclarationSchema,
      expectedProposalDigest: ConnectorDigestSchema.optional(),
      proposedEndpoint: ConnectorEndpointSchema.optional(),
    }),
    outputSchema: result.extend({
      readSet: ConfigReadSetSchema,
      versionDigest: ConnectorDigestSchema,
    }),
  },
  'administration.connector-list': {
    ...administration,
    description:
      'List current Server connector entries and the catalog revision for administration.',
    mutating: false,
    inputSchema: z.strictObject({}),
    outputSchema: result.extend({
      readSet: ConfigReadSetSchema,
      entries: z.array(ConnectorEntrySchema),
    }),
  },
  'administration.connector-worker-check': {
    ...administration,
    description: 'Check the active Agent connector selections for Workers in one Workspace.',
    mutating: false,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.read',
    inputSchema: workerSetup,
    outputSchema: workerSetup.extend({
      selections: z.array(z.strictObject({ entryId: ConnectorIdSchema, usable: z.boolean() })),
    }),
  },
  'administration.connector-inspect': {
    ...administration,
    description:
      'Inspect selected and staged connector mappings, including retained versions after removal.',
    mutating: false,
    inputSchema: target,
    outputSchema: result.extend({
      readSet: ConfigReadSetSchema,
      entry: ConnectorEntrySchema,
      versions: z.array(ConnectorVersionSchema),
    }),
  },
  'administration.connector-select': {
    ...administration,
    description:
      'Select a reviewed version and its authorized Connection together. Requires current grant authority.',
    inputSchema: command.extend({
      versionDigest: ConnectorDigestSchema,
      connection: ConnectorConnectionSchema,
      expectedProposalDigest: ConnectorDigestSchema.optional(),
      confirmedVersionHeaders: z
        .array(z.strictObject({ name: z.string(), value: z.string() }))
        .optional(),
    }),
    outputSchema: result,
  },
  'administration.connector-disable': {
    ...administration,
    description: 'Disable an installed connector without discarding its binding.',
    inputSchema: command,
    outputSchema: result,
  },
  'administration.connector-remove': {
    ...administration,
    description: 'Withdraw a connector and retain its history.',
    inputSchema: command,
    outputSchema: result,
  },
} as const satisfies Record<string, OperationDefinition>;
