import {
  ConnectorConnectionSchema,
  ConnectorDigestSchema,
  ConnectorIdSchema,
  GeneralConnectorAuthSchema,
  GeneralConnectorConnectionSchema,
} from '@openkit/config-schema/action-declaration';
import {
  ActionMcpGrantTargetSchema,
  McpDiscoveryToolsSchema,
  McpHttpEndpointSchema,
  WorkspaceMcpCredentialBindingSchema,
} from '@openkit/config-schema/mcp-credentials';
import {
  RequestIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition, OperationStability } from './operation-contract.js';
import { addRawSecretIssues } from './raw-secrets.js';
import {
  CatalogMutationResponseSchema,
  CreateMcpConfigRequestSchema,
  CreateMcpConfigResponseSchema,
  McpBindingMutationResponseSchema,
  McpCatalogEntrySchema,
  SelectMcpVersionRequestSchema,
  UpdateMcpBindingRequestSchema,
} from './resource-catalog.js';
import {
  CreateWorkspaceVaultGrantRequestSchema,
  NarrowWorkspaceVaultGrantRequestSchema,
  RotateWorkspaceVaultSecretRequestShape,
  refineSecretMaterialOrFields,
  VaultAdminWorkspaceReferenceSchema,
  VaultSecretLimitsInputShape,
} from './vault-admin.js';
import { WorkspaceVaultGrantSchema } from './vault-injection.js';

const mcpId = z.string().min(1);
const request = z.object({ requestId: RequestIdSchema }).strict();
const referenceRequest = request.safeExtend({ referenceId: VaultReferenceIdSchema });
const grantRequest = request.safeExtend({ grantId: VaultGrantIdSchema });
const stagedConnector = { entryId: ConnectorIdSchema, versionDigest: ConnectorDigestSchema };
const generalConnection = GeneralConnectorConnectionSchema.shape;
const materialVersion = z.number().int().positive();
const generalTarget = z.strictObject({
  ...stagedConnector,
  slot: z.literal('secret'),
  audience: z.enum(['people', 'workers']),
  authentication: GeneralConnectorAuthSchema.options[1],
  connection: z.strictObject({
    kind: generalConnection.kind,
    connectionId: generalConnection.connectionId,
    endpoint: generalConnection.endpoint,
    accountId: generalConnection.accountId,
    connectionValues: generalConnection.connectionValues,
    workspaceIds: generalConnection.workspaceIds,
  }),
});
const connectorTarget = z.discriminatedUnion('slot', [
  z.strictObject({
    ...stagedConnector,
    connection: ConnectorConnectionSchema.omit({ grants: true }),
    slot: ConnectorConnectionSchema.shape.grants.keyof(),
  }),
  generalTarget.extend({ expectedVersion: materialVersion }),
]);
const reference = z
  .object({
    ...VaultAdminWorkspaceReferenceSchema.shape,
    ownerScope: z.literal('server'),
    workspaceId: z.null(),
    secretKind: z.literal('mcp-credential'),
  })
  .strict()
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));
const { shareId: _workspaceConsent, ...serverGrantFields } = WorkspaceVaultGrantSchema.shape;
const grant = z
  .object({
    ...serverGrantFields,
    ownerScope: z.literal('server'),
    workspaceId: z.null(),
    lifetime: z.literal('server'),
  })
  .strict()
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));
const entries = z
  .object({ entries: z.array(McpCatalogEntrySchema), revision: z.number().int().nonnegative() })
  .strict();

/** Non-secret administrative view; canonical declaration validation remains with the catalog owner. */
const declaration = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('http'),
      endpoint: McpHttpEndpointSchema,
      headers: z.record(z.string(), z.string()),
    })
    .strict(),
  z
    .object({
      kind: z.literal('stdio'),
      command: z.string().min(1),
      args: z.array(z.string()),
      cwd: z.string().nullable(),
      environment: z.record(z.string(), z.string()),
      environmentSlots: z.record(
        z.string(),
        z.object({ credentialSlot: z.string().min(1) }).strict()
      ),
    })
    .strict(),
]);
const pinnedSchemaSnapshotId = z.string().min(1).nullable();

/** Fixed Server authority; handlers also recheck the current administrator before effects and replay. */
function serverOperation<const I extends z.ZodObject, const O extends z.ZodType>(
  description: string,
  inputSchema: I,
  outputSchema: O,
  mutating: boolean,
  sensitive = false,
  stability: OperationStability = 'release-coupled'
) {
  return {
    stability,
    description,
    inputSchema,
    outputSchema,
    mutating,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server', family: 'mcp' },
    policyOperation: 'api.call',
    ...(sensitive ? { inputSensitivity: 'secret stdin' as const } : {}),
  } as const satisfies OperationDefinition;
}

/** Server MCP administration extends the existing catalog, Vault and command owners. */
export const SERVER_MCP_OPERATION_DEFINITIONS = {
  'administration.mcp-discovery-preview': serverOperation(
    'Explicitly observe bounded live MCP tools without activation, binding publication or tool execution. A new invocation contacts upstream again.',
    z
      .object({
        catalogScope: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('server') }).strict(),
          z.object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }).strict(),
        ]),
        mcpId,
        versionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        expectedRevision: z.number().int().nonnegative(),
        expectedBindingRevision: z.number().int().positive().nullable(),
        credentialBindings: UpdateMcpBindingRequestSchema.shape.credentialBindings
          .unwrap()
          .max(16)
          .default([]),
        timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
      })
      .strict(),
    z
      .object({
        mcpId,
        versionDigest: z.string().min(1),
        observedAt: z.string().min(1),
        serverVersion: z.string().nullable(),
        tools: McpDiscoveryToolsSchema,
      })
      .strip(),
    false,
    false,
    'settled'
  ),
  'administration.server-mcp-list': serverOperation(
    'List redacted Server MCP supply.',
    z.object({}).strict(),
    entries,
    false,
    false,
    'settled'
  ),
  'administration.server-mcp-read': serverOperation(
    'Read one Server MCP binding and non-secret immutable configurations.',
    z.object({ mcpId }).strict(),
    z
      .object({
        entry: McpCatalogEntrySchema,
        revision: z.number().int().nonnegative(),
        credentialBindings: z.array(WorkspaceMcpCredentialBindingSchema),
        pinnedSchemaSnapshotId,
        versions: z.array(
          z
            .object({
              digest: z.string().min(1),
              createdAt: z.string().min(1),
              declaration,
              packageRootDigest: z.string().nullable(),
            })
            .strict()
        ),
      })
      .strict(),
    false,
    false,
    'settled'
  ),
  'administration.server-mcp-create': serverOperation(
    'Create disabled Server MCP supply.',
    CreateMcpConfigRequestSchema,
    CreateMcpConfigResponseSchema,
    true,
    false,
    'settled'
  ),
  'administration.server-mcp-stage-version': serverOperation(
    'Stage an immutable Server MCP version without selecting it.',
    CreateMcpConfigRequestSchema.safeExtend({ mcpId }),
    CreateMcpConfigResponseSchema,
    true
  ),
  'administration.server-mcp-select-version': serverOperation(
    'Select a retained Server MCP version.',
    SelectMcpVersionRequestSchema.omit({ expectedCurrentDigest: true }).safeExtend({ mcpId }),
    CatalogMutationResponseSchema,
    true
  ),
  'administration.server-mcp-update-binding': serverOperation(
    'Update the Server MCP binding and exact Vault grants.',
    UpdateMcpBindingRequestSchema.safeExtend({
      mcpId,
      pinnedSchemaSnapshotId: pinnedSchemaSnapshotId.optional(),
    }),
    McpBindingMutationResponseSchema,
    true,
    false,
    'settled'
  ),
  'administration.server-mcp-remove': serverOperation(
    'Remove Server MCP supply while retaining its history.',
    request.safeExtend({ mcpId, expectedRevision: z.number().int().nonnegative() }),
    CatalogMutationResponseSchema,
    true
  ),
  'vault.server-mcp-secret-create': serverOperation(
    'Create a Server MCP credential from request-only material.',
    z
      .object({
        requestId: RequestIdSchema,
        material: RotateWorkspaceVaultSecretRequestShape.material,
        fields: RotateWorkspaceVaultSecretRequestShape.fields,
        ...VaultSecretLimitsInputShape,
      })
      .strict()
      .superRefine(refineSecretMaterialOrFields),
    reference,
    true,
    true,
    'settled'
  ),
  'vault.server-mcp-secret-rotate': serverOperation(
    'Rotate a Server MCP credential.',
    z
      .object({
        requestId: RequestIdSchema,
        referenceId: VaultReferenceIdSchema,
        ...RotateWorkspaceVaultSecretRequestShape,
        expectedVersion: materialVersion,
        confirmedAccounts: z
          .array(z.strictObject({ grantId: VaultGrantIdSchema, connectorTarget: generalTarget }))
          .optional(),
      })
      .strict()
      .superRefine(refineSecretMaterialOrFields),
    reference.safeExtend({ endedConnectorGrantIds: z.array(VaultGrantIdSchema).nullable() }),
    true,
    true,
    'settled'
  ),
  'vault.server-mcp-secret-revoke': serverOperation(
    'Revoke a Server MCP credential.',
    referenceRequest,
    reference,
    true
  ),
  'vault.server-mcp-reference-list': serverOperation(
    'List Server MCP credential metadata.',
    z.object({}).strict(),
    z.object({ items: z.array(reference) }).strict(),
    false,
    false,
    'settled'
  ),
  'vault.server-mcp-grant-create': serverOperation(
    'Authorize Gateway-only use for Server MCP, person Actions on a Server MCP endpoint, or one credential slot of a staged Server connector version.',
    CreateWorkspaceVaultGrantRequestSchema.omit({ injectionPath: true, shareId: true })
      .safeExtend({
        requestId: RequestIdSchema,
        referenceId: VaultReferenceIdSchema,
        connectorTarget: connectorTarget.optional(),
        actionMcpTarget: ActionMcpGrantTargetSchema.optional(),
      })
      .refine(
        (input) =>
          !input.connectorTarget ||
          (!input.actionMcpTarget &&
            !input.destination &&
            !input.targetCapabilityId &&
            !input.targetAgentId &&
            !input.targetLaunchId),
        'A connector grant cannot include MCP, destination, person Action, or Worker targets.'
      )
      .refine(
        (input) =>
          !input.actionMcpTarget ||
          (!input.connectorTarget &&
            !input.targetCapabilityId &&
            !input.targetAgentId &&
            !input.targetLaunchId),
        'A person Action MCP grant cannot include connector, Worker, or legacy MCP targets.'
      ),
    grant,
    true,
    false,
    'settled'
  ),
  'vault.server-mcp-grant-list': serverOperation(
    'List Server MCP grants.',
    z.object({}).strict(),
    z.object({ items: z.array(grant) }).strict(),
    false
  ),
  'vault.server-mcp-grant-revoke': serverOperation(
    'Revoke a Server MCP grant.',
    grantRequest,
    grant,
    true
  ),
  'vault.server-mcp-grant-narrow': serverOperation(
    'Replace a Server MCP grant with strictly less authority.',
    grantRequest.safeExtend({
      constraints: NarrowWorkspaceVaultGrantRequestSchema.shape.constraints,
    }),
    z.object({ revokedGrant: grant, grant }).strict(),
    true,
    false,
    'settled'
  ),
  'catalog.shared-mcp-list': {
    stability: 'settled',
    description: 'List redacted shared MCP supply and local collisions.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: z
      .object({
        revision: z.number().int().nonnegative(),
        items: z.array(
          McpCatalogEntrySchema.safeExtend({ disabled: z.boolean(), shadowed: z.boolean() })
        ),
      })
      .strict(),
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.read',
    mutating: false,
  },
  'catalog.shared-mcp-set-disabled': {
    stability: 'settled',
    description: 'Disable or restore shared MCP supply in the selected Workspace.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: request.safeExtend({
      workspaceId: WorkspaceIdSchema,
      mcpId,
      disabled: z.boolean(),
      expectedRevision: z.number().int().nonnegative(),
    }),
    outputSchema: CatalogMutationResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.configure',
    mutating: true,
  },
} as const satisfies Record<string, OperationDefinition>;
