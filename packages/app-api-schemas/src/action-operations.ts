import {
  ActionIdSchema,
  ActionObjectSchema,
  CatalogScopeSchema,
  ConnectorDigestSchema,
  ConnectorIdSchema,
  GeneralConnectorAuthSchema,
  GeneralConnectorDeclarationSchema,
  GeneralConnectorEndpointSchema,
} from '@openkit/config-schema/action-declaration';
import {
  WorkspaceMcpServerIdSchema,
  WorkspaceMcpToolNameSchema,
} from '@openkit/config-schema/mcp-credentials';
import { RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const connectorKey = z.strictObject({
  origin: z.literal('connector'),
  scope: CatalogScopeSchema,
  entryId: ConnectorIdSchema,
  actionId: ActionIdSchema,
});
const appKey = z.strictObject({
  origin: z.literal('app'),
  appId: z.string().min(1).max(128),
  actionId: ActionIdSchema,
});
const mcpKey = z.strictObject({
  origin: z.literal('mcp'),
  scope: CatalogScopeSchema,
  serverId: WorkspaceMcpServerIdSchema,
  toolName: WorkspaceMcpToolNameSchema,
});
const key = z.discriminatedUnion('origin', [connectorKey, appKey, mcpKey]);
const pin = z.strictObject({
  key,
  version: ConnectorDigestSchema,
  bindingRevision: z.int().nonnegative(),
});
const summary = pin.extend({
  purpose: z.string().max(512),
  effect: z.enum(['read', 'write']),
  inputSummary: z.array(z.string().max(128)).max(128),
  externallyInfluenced: z.literal(true).optional(),
});
const mcpDescribeInputSchema = z.record(z.string(), z.json());
const mcpDescribeOutputSchema = z.strictObject({ kind: z.literal('mcp-content') });
const generalConnectorOutputSchema = z.union([
  z.record(z.string(), z.json()),
  z.strictObject({ kind: z.literal('empty') }),
]);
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
  'action.connector-check': {
    ...read,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    policyOperation: 'action.discover',
    description:
      'Compile and check one general HTTP-OpenAPI connector proposal without storing, contacting the external system, or granting access.',
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      entryId: ConnectorIdSchema,
      endpoint: GeneralConnectorEndpointSchema,
      declaration: GeneralConnectorDeclarationSchema,
    }),
    outputSchema: z.strictObject({
      proposalDigest: ConnectorDigestSchema,
      declarationDigest: ConnectorDigestSchema,
      entryId: ConnectorIdSchema,
      endpoint: GeneralConnectorEndpointSchema,
      authentication: GeneralConnectorAuthSchema,
      catalogRevision: z.int().nonnegative().nullable(),
      policyWrites: z.int().nonnegative().nullable(),
      summary: z.string(),
      actions: z.array(z.record(z.string(), z.json())),
      versionHeadersToConfirm: z.array(
        z.strictObject({
          actionId: ActionIdSchema,
          name: z.string(),
          value: z.string(),
          endpoint: GeneralConnectorEndpointSchema,
        })
      ),
      currentSelection: z.record(z.string(), z.json()).nullable(),
      diff: z.array(z.record(z.string(), z.json())),
      affectedRestrictions: z.array(z.record(z.string(), z.json())),
      selectionHeld: z.boolean(),
      usableGrants: z.array(z.record(z.string(), z.json())),
      activationSteps: z.array(z.record(z.string(), z.json())),
      reviewChecks: z.array(z.string()),
    }),
  },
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
    description:
      'Describe one exact visible Action. External MCP write Actions require human approval in OpenKit by default.',
    inputSchema: target,
    outputSchema: z.union([
      summary.extend({
        key: z.discriminatedUnion('origin', [connectorKey, appKey]),
        input: ActionObjectSchema,
        output: ActionObjectSchema,
      }),
      summary.extend({
        key: connectorKey,
        input: mcpDescribeInputSchema,
        output: generalConnectorOutputSchema,
        externallyInfluenced: z.literal(true),
        requiresApproval: z.boolean().optional(),
      }),
      summary.extend({
        key: mcpKey,
        effect: z.literal('read'),
        input: mcpDescribeInputSchema,
        output: mcpDescribeOutputSchema,
        externallyInfluenced: z.literal(true),
      }),
      summary.extend({
        key: mcpKey,
        effect: z.literal('write'),
        input: mcpDescribeInputSchema,
        output: mcpDescribeOutputSchema,
        externallyInfluenced: z.literal(true),
        requiresApproval: z
          .literal(true)
          .describe(
            'True for external MCP write Actions, which require a separate human confirmation in OpenKit by default under the shipped Policy. Its absence on an App or Connector Action does not promise that no approval is needed.'
          ),
      }),
    ]),
  },
  'action.read': {
    ...read,
    policyOperation: 'action.read',
    description: 'Run one pinned read-only Action.',
    inputSchema: invocation,
    outputSchema: z.strictObject({
      result: z.json(),
      externallyInfluenced: z.literal(true).optional(),
      incomplete: z.literal(true).optional(),
    }),
  },
  'action.call': {
    ...read,
    policyOperation: 'action.execute',
    description:
      'Request one exact mutating Action. External MCP writes require human approval in OpenKit by default.',
    mutating: true,
    inputSchema: invocation.extend({ requestId: RequestIdSchema }),
    outputSchema: z
      .strictObject({
        /** Action output, or `null` when `resultOmitted` is true. */
        result: z.json(),
        externallyInfluenced: z.literal(true).optional(),
        resultOmitted: z.literal(true).optional(),
        resultOmittedReason: z.literal('result_too_large').optional(),
      })
      .superRefine((output, context) => {
        if (output.resultOmitted === true) {
          if (output.result !== null) {
            context.addIssue({
              code: 'custom',
              path: ['result'],
              message: 'result must be null when resultOmitted is true.',
            });
          }
          if (output.resultOmittedReason !== 'result_too_large') {
            context.addIssue({
              code: 'custom',
              path: ['resultOmittedReason'],
              message: 'resultOmitted requires resultOmittedReason.',
            });
          }
        } else if (output.resultOmittedReason !== undefined) {
          context.addIssue({
            code: 'custom',
            path: ['resultOmittedReason'],
            message: 'resultOmittedReason requires resultOmitted.',
          });
        }
      }),
  },
} as const satisfies Record<string, OperationDefinition>;
