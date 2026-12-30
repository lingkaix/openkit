import {
  ActionIdSchema,
  ActionObjectSchema,
  CatalogScopeSchema,
  ConnectorAuthSchema,
  ConnectorConnectionSchema,
  ConnectorDeclarationSchema,
  ConnectorDigestSchema,
  ConnectorEndpointSchema,
  ConnectorIdSchema,
} from '@openkit/config-schema/action-declaration';
import { ConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import {
  WorkspaceMcpServerIdSchema,
  WorkspaceMcpToolNameSchema,
} from '@openkit/config-schema/mcp-credentials';
import { RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

export const DestinationObservationSchema = z.literal('http-202-accepted');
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
export const ConnectorPinSchema = pin.extend({ key: connectorKey });
const summary = pin.extend({
  purpose: z.string().max(512),
  effect: z.enum(['read', 'write']),
  inputSummary: z.array(z.string().max(128)).max(128),
  externallyInfluenced: z.literal(true).optional(),
});
const authority = z
  .strictObject({
    operation: z.enum(['discover', 'describe', 'read', 'write']),
    decision: z.enum(['allow', 'ask', 'deny', 'unknown']),
    reasons: z.array(
      z.strictObject({ code: z.string(), message: z.string(), statementId: z.string().optional() })
    ),
    requiredApprover: z
      .strictObject({
        kind: z.literal('responsible-person-or-admin'),
        responsibleUserId: z.string(),
      })
      .nullable(),
    policyRevision: z.string().nullable(),
    policyWrites: z.int().nonnegative().nullable(),
    matchedExceptionStatementId: z.string().nullable(),
    matchedConditionIds: z.array(z.string()),
    exceptionApplied: z.boolean(),
    defaultOutsideWrite: z.boolean(),
    unknownReason: z.string().nullable(),
    invalidatingFacts: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      actionOrigin: z.enum(['light-app', 'mcp', 'connector']),
      connectionId: z.string(),
      connectionRevision: z.int().nonnegative(),
      actionId: z.string(),
      actionVersion: z.string(),
      effect: z.enum(['read', 'write']),
      operation: z.enum(['action.discover', 'action.describe', 'action.read', 'action.execute']),
      policyRevision: z.string().nullable(),
      policyWrites: z.int().nonnegative().nullable(),
      responsibleUserId: z.string().nullable(),
      actualActorId: z.string(),
      accountId: z.string().nullable(),
      credentialVersion: z.int().nonnegative().nullable(),
    }),
  })
  .optional();
const loginRequired = z.strictObject({ renewer: z.string().trim().min(1).nullable() }).optional();
const mcpDescribeInputSchema = z.record(z.string(), z.json());
const mcpDescribeOutputSchema = z.strictObject({ kind: z.literal('mcp-content') });
const connectorOutputSchema = z.union([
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
      'Compile and check one HTTP-OpenAPI connector proposal without storing, contacting the external system, or granting access.',
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      entryId: ConnectorIdSchema,
      endpoint: ConnectorEndpointSchema,
      declaration: ConnectorDeclarationSchema,
      connection: ConnectorConnectionSchema.optional(),
    }),
    outputSchema: z.strictObject({
      proposalDigest: ConnectorDigestSchema,
      declarationDigest: ConnectorDigestSchema,
      entryId: ConnectorIdSchema,
      endpoint: ConnectorEndpointSchema,
      authentication: ConnectorAuthSchema,
      catalogRevision: z.int().nonnegative().nullable(),
      readSet: ConfigReadSetSchema.nullable(),
      policyWrites: z.int().nonnegative().nullable(),
      summary: z.string(),
      actions: z.array(z.record(z.string(), z.json())),
      versionHeadersToConfirm: z.array(
        z.strictObject({
          actionId: ActionIdSchema,
          name: z.string(),
          value: z.string(),
          endpoint: ConnectorEndpointSchema,
        })
      ),
      currentSelection: z
        .strictObject({
          versionDigest: ConnectorDigestSchema,
          bindingRevision: z.int().nonnegative(),
          endpoint: ConnectorEndpointSchema,
          accountId: ConnectorConnectionSchema.shape.accountId,
          audiences: ConnectorConnectionSchema.shape.audiences,
        })
        .nullable(),
      diff: z.array(z.record(z.string(), z.json())),
      affectedRestrictions: z.array(z.record(z.string(), z.json())),
      selectionHeld: z.boolean(),
      usableGrants: z.array(
        z.strictObject({
          audience: z.enum(['people', 'workers']),
          usable: z.boolean(),
          reason: z.string(),
          field: z.string(),
          grantId: z.string().nullable(),
          referenceId: z.string().nullable(),
          secretVersion: z.int().nonnegative().nullable(),
        })
      ),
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
        authority,
        requiresApproval: z.boolean().optional(),
        key: appKey,
        input: ActionObjectSchema,
        output: ActionObjectSchema,
      }),
      summary.extend({
        authority,
        key: connectorKey,
        input: mcpDescribeInputSchema,
        output: connectorOutputSchema,
        externallyInfluenced: z.literal(true),
        loginRequired,
        requiresApproval: z.boolean().optional(),
      }),
      summary.extend({
        authority,
        requiresApproval: z.boolean().optional(),
        key: mcpKey,
        effect: z.literal('read'),
        input: mcpDescribeInputSchema,
        output: mcpDescribeOutputSchema,
        externallyInfluenced: z.literal(true),
        loginRequired,
      }),
      summary.extend({
        authority,
        key: mcpKey,
        effect: z.literal('write'),
        input: mcpDescribeInputSchema,
        output: mcpDescribeOutputSchema,
        externallyInfluenced: z.literal(true),
        loginRequired,
        requiresApproval: z.boolean(),
      }),
    ]),
  },
  'action.read': {
    ...read,
    policyOperation: 'action.read',
    description: 'Run one pinned read-only Action.',
    inputSchema: invocation.extend({ requestId: RequestIdSchema.optional() }),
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
        destinationObservation: DestinationObservationSchema.optional(),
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
