import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CapabilityUsageResponseSchema,
  GENERATIVE_UI_OPERATION_DEFINITIONS,
  KERNEL_REMAINING_OPERATION_DEFINITIONS,
  KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
  KNOWLEDGE_OPERATION_DEFINITIONS,
  OPERATION_DEFINITIONS,
  operationHttpPath,
  PROVIDER_SUBSCRIPTION_OPERATION_DEFINITIONS,
  RUNTIME_CONFIG_OPERATION_DEFINITIONS,
  SYNC_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  AgentIdSchema,
  ArtifactIdSchema,
  allocateEntityId,
  PROTOCOL_VERSION,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import Ajv2020 from 'ajv/dist/2020.js';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { PUBLIC_OPERATION_ACCESS } from './auth/operation-access.js';
import { FsStore } from './lib/store.js';
import {
  APP_OPENAPI_ROUTE_COVERAGE_EXCLUSIONS,
  APP_OPENAPI_ROUTE_METHODS,
  createAppOpenApiDocument,
  getRegisteredAppApiOperationIds,
  registerAppApiRoute,
} from './openapi.js';
import { validateAppOpenApiDocument } from './openapi-validation.js';
import { closeWorkspaceProductReadHandles } from './storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { createApp } from './test-support/app.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';
import { listActiveWorkspaceIds } from './workspace-sharing.js';

const OPENAPI_ROUTE_METHOD_SET = new Set<string>(
  APP_OPENAPI_ROUTE_METHODS.map((method) => method.toUpperCase())
);
const PROJECTED_APP_API_ROUTE_PATTERN = /^\/api\/(?:app|setup|admin)(?:\/|$)/;
const NON_APP_API_ROUTE_PATTERNS = [
  /^\/v1(?:\/|$)/,
  /^\/api\/worker-control(?:\/|$)/,
  /^\/api\/worker-inference(?:\/|$)/,
  /^\/api\/worker-capabilities(?:\/|$)/,
  /^\/api\/channels\/discord\/interactions$/,
  /^\/api\/nanohost\/transport\/session\/admit$/,
  /^\/api\/nanohost\/transport\/effects\/(?:sandbox\.(?:create|delete)|storage\.(?:inspect|purge)|bridge\.(?:open|close)|image\.(?:acquire|build|inspect)|file\.export|reference\.import|workspace\.collect)(?:\/result)?$/,
  /^\/api\/workspaces(?:\/|$)/,
  /^\/api\/approvals(?:\/|$)/,
  /^\/api\/user-input-requests(?:\/|$)/,
  /^\/api\/pending-requests(?:\/|$)/,
  /^\/(?:api\/)?health$/,
  /^\/api\/(?:meta|diagnostics|openapi\.json)$/,
  /^\/api\/turns$/,
];
const CANONICAL_PATH_PARAMETER_REFS: Record<string, string> = {
  agentId: '#/components/schemas/AgentId',
  agentSessionId: '#/components/schemas/AgentSessionId',
  artifactId: '#/components/schemas/ArtifactId',
  threadId: '#/components/schemas/ThreadId',
  turnId: '#/components/schemas/TurnId',
  workspaceId: '#/components/schemas/WorkspaceId',
};
const PRIVATE_NANOHOST_EFFECT_ROUTES = [
  'sandbox.create',
  'sandbox.delete',
  'bridge.open',
  'bridge.close',
  'image.acquire',
  'image.build',
  'image.inspect',
  'storage.inspect',
  'storage.purge',
  'file.export',
  'reference.import',
  'workspace.collect',
].flatMap((operation) => [
  `POST /api/nanohost/transport/effects/${operation}`,
  `POST /api/nanohost/transport/effects/${operation}/result`,
]);
const SESSION_COOKIE_ONLY_ROUTES = new Set([
  'POST /api/app/workspace-archives/import',
  'POST /api/app/workspace-archives/import-dry-run',
]);
const DIRECT_CORE_GATEWAY_OPERATION_KEYS = [
  'GET /api/workspaces/:workspaceId/threads/:threadId/events',
  'POST /v1/chat/completions',
  'POST /v1/responses',
] as const;
const PRODUCT_POLICY_OPERATIONS = new Set([
  'api.call',
  'workspace.read',
  'workspace.write',
  'thread.read',
  'turn.run',
  'artifact.read',
  'artifact.write',
  'review.apply',
  'approval.respond',
  'knowledge.read',
  'knowledge.write',
  'knowledge.propose',
  'audit.read',
  'workspace.configure',
  'workspace.export',
  'workspace.lifecycle',
  'membership.manage',
  'invitation.respond',
  'workspace.leave',
  'deployment.recover',
  'vault.use',
  'vault.admin',
  'tool.use',
  'tool.grant',
  'runtime.launch',
  'network.egress',
  'llm.gateway.use',
  'repo.push',
]);
const WORKSPACE_OPERATION_RESOLVERS = new Set([
  'actor-quick-chat-workspace',
  'authorized-workspace-set',
  'body-workspace',
  'opaque-child-workspace',
  'path-workspace',
  'workspace-child-lineage',
]);

function normalizeHonoRoutePath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/**
 * Checks whether one runtime route belongs to the projected public App API.
 *
 * @param path Hono route path.
 * @returns True when the route must have an OpenAPI operation.
 */
function isProjectedAppApiRoute(path: string): boolean {
  return PROJECTED_APP_API_ROUTE_PATTERN.test(path);
}

/** Lists explicit mounted routes outside the projection and its owned exclusions. */
function unclassifiedAppApiRoutes(routes: readonly { method: string; path: string }[]): string[] {
  return routes
    .filter(
      ({ method, path }) =>
        OPENAPI_ROUTE_METHOD_SET.has(method) &&
        !isProjectedAppApiRoute(path) &&
        !NON_APP_API_ROUTE_PATTERNS.some((pattern) => pattern.test(path))
    )
    .map(({ method, path }) => `${method} ${path}`);
}

describe('app api openapi projection', () => {
  it('projects workspace export and removes ordinary portable import', () => {
    const document = createAppOpenApiDocument();
    const exportOperation = document.paths[operationHttpPath('workspace.export')]!.post!;
    expect(exportOperation.operationId).toBe('workspace.export');
    expect(exportOperation.responses).toHaveProperty('200');
    expect(exportOperation.requestBody).toHaveProperty('required', true);
    // Decision 20261027: ordinary portable import and its engine are removed completely.
    for (const id of ['workspace.import-dry-run', 'workspace.import'] as const)
      expect(document.paths).not.toHaveProperty(operationHttpPath(id));
    for (const path of [
      '/api/app/workspaces/{workspaceId}/export',
      '/api/app/workspace-imports/dry-run',
      '/api/app/workspace-imports',
      '/api/app/workspace-archives/import-dry-run',
      '/api/app/workspace-archives/import',
    ])
      expect(document.paths).not.toHaveProperty(path);
    expect(document.components.schemas['workspace.export.input']).toMatchObject({
      required: ['workspaceId'],
      additionalProperties: false,
    });
  });

  it('keeps AgentSession continuity out of ordinary App API operations and schemas', () => {
    const document = createAppOpenApiDocument();
    const restartPath =
      '/api/app/workspaces/{workspaceId}/runtime-config/stale-sessions/{sessionId}/restart';

    expect(document.paths[restartPath]).toBeUndefined();
    expect(document.components.schemas['thread.dashboard.output']).not.toHaveProperty(
      'properties.activeSession'
    );
    expect(JSON.stringify(document.components.schemas['thread.dashboard.output'])).not.toContain(
      'agentSessionId'
    );
    expect(JSON.stringify(document.components.schemas['conversation.submit.output'])).not.toContain(
      'agentSessionId'
    );
    expect(JSON.stringify(document.components.schemas['task.start.output'])).not.toContain(
      'agentSessionId'
    );
    expect(JSON.stringify(document.components.schemas['evidence.runtime-list.output'])).toContain(
      'agentSessionId'
    );
    expect(JSON.stringify(document)).not.toContain('"staleSessions"');
    expect(JSON.stringify(document)).not.toContain('restartRuntimeConfigStaleSession');
  });

  it('keeps AgentSession identity out of ordinary agent health refresh OpenAPI', () => {
    const schema = createAppOpenApiDocument().components.schemas['agent.health-refresh.output'];

    expect(schema).not.toHaveProperty('properties.sessions');
    expect(JSON.stringify(schema)).not.toContain('AgentSession');
  });

  it('does not expose arbitrary worker terminal commands', () => {
    const document = createAppOpenApiDocument();
    const serialized = JSON.stringify(document);

    expect(
      document.paths[
        '/api/app/workspaces/{workspaceId}/threads/{threadId}/agent-sessions/{agentSessionId}/terminal-commands'
      ]
    ).toBeUndefined();
    expect(document.components.schemas).not.toHaveProperty(
      'QueueAgentSessionTerminalCommandRequest'
    );
    expect(document.components.schemas).not.toHaveProperty(
      'QueueAgentSessionTerminalCommandResponse'
    );
    expect(serialized).not.toContain('queueAgentSessionTerminalCommand');
    expect(serialized).not.toContain('terminalResultCount');
  });

  it('does not publish caller provider or model authority for Internal Core Role requests', () => {
    const schemas = createAppOpenApiDocument().components.schemas;

    for (const name of ['conversation.submit.input'] as const) {
      expect(schemas[name]).toMatchObject({ additionalProperties: false });
      expect(schemas[name]).not.toHaveProperty('properties.providerId');
      expect(schemas[name]).not.toHaveProperty('properties.model');
    }
  });

  it('projects encrypted-file as the only Vault backend kind', () => {
    const schemas = createAppOpenApiDocument().components.schemas;

    for (const name of [
      'vault.status.output',
      'vault.unlock.output',
      'vault.lock.output',
      'vault.reference-rebind.output',
    ] as const) {
      expect(schemas[name]).toMatchObject({
        properties: { backendKind: { enum: ['encrypted-file'] } },
      });
    }
    const acquisitionOutput = schemas['vault.bootstrap-codex-auth.output'];
    expect(acquisitionOutput).toMatchObject({ additionalProperties: false });
    expect(
      Object.keys((acquisitionOutput as { properties: Record<string, unknown> }).properties).sort()
    ).toEqual([
      'currentVersion',
      'observations',
      'provider',
      'quarantined',
      'referenceId',
      'status',
    ]);
    expect(schemas['vault.reference-list.output']).toMatchObject({
      properties: {
        items: {
          items: { properties: { backendKind: { enum: ['encrypted-file'] } } },
        },
      },
    });
    for (const name of ['vault.use-list.output', 'vault.server-use-list.output'] as const) {
      expect(schemas[name]).toMatchObject({
        properties: {
          vaultUseRecords: {
            items: { properties: { backendKind: { enum: ['encrypted-file'] } } },
          },
        },
      });
    }
  });

  it('projects all runtime and provider-subscription logical schemas and bodyless success dispositions', () => {
    const document = createAppOpenApiDocument();
    const definitions = {
      ...RUNTIME_CONFIG_OPERATION_DEFINITIONS,
      ...PROVIDER_SUBSCRIPTION_OPERATION_DEFINITIONS,
    };
    expect(Object.keys(definitions)).toHaveLength(23);
    for (const [id, definition] of Object.entries(definitions)) {
      const operation = jsonObject(document.paths[operationHttpPath(id)]?.post);
      expect(operation).toMatchObject({
        operationId: id,
        tags: [id.split('.')[0]],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: `#/components/schemas/${id}.input` } } },
        },
      });
      expect(operation?.parameters ?? []).toEqual([]);
      const input = z.toJSONSchema(definition.inputSchema);
      const output = z.toJSONSchema(definition.outputSchema);
      expect(document.components.schemas[`${id}.input`]).toEqual(input);
      expect(document.components.schemas[`${id}.output`]).toEqual(output);
      const responses = jsonObject(operation?.responses);
      if (definition.successStatus === 204) {
        expect(responses?.['204']).toEqual({ description: expect.any(String) });
        expect(responses).not.toHaveProperty('200');
      } else {
        expect(responses?.['200']).toMatchObject({
          content: {
            'application/json': { schema: { $ref: `#/components/schemas/${id}.output` } },
          },
        });
      }
    }
    expect(
      Object.keys(document.paths).filter(
        (path) =>
          path.startsWith('/api/admin/config') || path.startsWith('/api/app/provider-subscriptions')
      )
    ).toEqual([]);
  });

  it('projects the storage layout report route from shared schemas', () => {
    const document = createAppOpenApiDocument();

    expect(document.openapi).toBe('3.1.0');
    expect(document.info.version).toBe('0.1.0');
    expect((document as Record<string, unknown>)['x-openkit-protocol-version']).toBe(
      PROTOCOL_VERSION
    );
    expect(document.info.description).toContain('Generated projection from OpenKit Zod schemas');
    expect(document['x-openkit-source-digest']).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(document.components.schemas['storage.layout-report.output']).toMatchObject({
      type: 'object',
      required: ['dataRoot', 'serverDb', 'users', 'workspaces', 'quarantineEntries'],
    });
    expect(document.paths['/api/app/operations/storage.layout-report']?.post).toMatchObject({
      operationId: 'storage.layout-report',
      tags: ['storage'],
      security: [{ bearerAuth: [] }, { sessionCookie: [] }],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/storage.layout-report.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/diagnostics.app']?.post).toMatchObject({
      operationId: 'diagnostics.app',
      tags: ['diagnostics'],
      security: [{ bearerAuth: [] }, { sessionCookie: [] }],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/diagnostics.app.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/diagnostics.setup']?.post).toMatchObject({
      operationId: 'diagnostics.setup',
      tags: ['diagnostics'],
      security: [{ bearerAuth: [] }, { sessionCookie: [] }],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/diagnostics.setup.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/agent.health-refresh']?.post).toMatchObject({
      operationId: 'agent.health-refresh',
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/agent.health-refresh.output' },
            },
          },
        },
      },
    });
    expect(document.components.schemas['agent.list.output']).toMatchObject({
      type: 'object',
      required: ['items'],
    });
    expect(document.paths['/api/app/operations/agent.list']?.post).toMatchObject({
      operationId: 'agent.list',
      responses: {
        '200': {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/agent.list.output' } },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/agent.read']?.post).toMatchObject({
      operationId: 'agent.read',
      responses: {
        '200': {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/agent.read.output' } },
          },
        },
      },
    });
    expect(document.components.schemas['provider-subscription.provider-list.output']).toMatchObject(
      {
        type: 'object',
        required: ['providers'],
      }
    );
    expect(document.components.schemas['provider-subscription.account-list.output']).toMatchObject({
      type: 'object',
      required: ['accounts'],
    });
    for (const schemaName of [
      'CancelOpenAICodexOAuthRequest',
      'CodexOAuthAccountSummary',
      'CodexOAuthAccountsPayload',
      'CodexOAuthStatusPayload',
      'CreateOpenAICodexOAuthAccountRequest',
      'StartOpenAICodexOAuthRequest',
      'UpdateOpenAICodexOAuthAccountRequest',
    ]) {
      expect(document.components.schemas).not.toHaveProperty(schemaName);
    }
    expect(document.paths['/api/app/quick-chat']).toBeUndefined();
    expect(document.paths['/api/app/operations/chat.quick']).toBeUndefined();
    expect(document.paths['/api/app/operations/worker.list']?.post).toMatchObject({
      operationId: 'worker.list',
      responses: {
        '200': {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/worker.list.output' } },
          },
        },
      },
    });
    expect(document.components.schemas['app.search.input']).toMatchObject({
      type: 'object',
      properties: { query: { type: 'string', default: '' } },
      additionalProperties: false,
    });
    expect(OPERATION_DEFINITIONS['app.search'].inputSchema.parse({})).toEqual({ query: '' });
    expect(document.paths['/api/app/operations/app.search']?.post).toMatchObject({
      operationId: 'app.search',
      tags: ['app'],
      requestBody: {
        content: {
          'application/json': { schema: { $ref: '#/components/schemas/app.search.input' } },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/app.search.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/turns/{turnId}/feedback']).toBeUndefined();
    expect(document.paths['/api/app/operations/turn.feedback']?.post).toMatchObject({
      operationId: 'turn.feedback',
      tags: ['turn'],
      requestBody: {
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/turn.feedback.input',
            },
          },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/turn.feedback.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/conversation.submit']?.post).toMatchObject({
      operationId: 'conversation.submit',
      tags: ['conversation'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/conversation.submit.output' },
            },
          },
        },
        '202': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/conversation.submit.output' },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/task.start']?.post).toMatchObject({
      operationId: 'task.start',
      tags: ['task'],
      responses: {
        '202': {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/task.start.output' } },
          },
        },
      },
    });

    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/knowledge/claims/{claimId}/promotion'
    );

    for (const path of [
      '/api/app/workspaces/{workspaceId}/knowledge/manager/context/{contextPackageId}',
      '/api/app/workspaces/{workspaceId}/knowledge/manager/context/{contextPackageId}/materialization',
    ]) {
      expect(document.paths).not.toHaveProperty(path);
    }
    const serializedDocument = JSON.stringify(document);
    for (const operationId of [
      'readKnowledgeContextPackageTrace',
      'materializeKnowledgeContextPackage',
      'readKnowledgeContextPackageMaterialization',
    ]) {
      expect(serializedDocument).not.toContain(`"operationId":"${operationId}"`);
    }
    for (const schemaName of [
      'ReadKnowledgeManagerContextPackageTraceResponse',
      'MaterializeKnowledgeContextPackageResponse',
    ]) {
      expect(document.components.schemas).not.toHaveProperty(schemaName);
    }

    expect(document.paths['/api/app/workspaces/{workspaceId}/dashboard']).toBeUndefined();
    expect(document.paths['/api/app/operations/workspace.dashboard']?.post).toMatchObject({
      operationId: 'workspace.dashboard',
      tags: ['workspace'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/workspace.dashboard.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/thread.dashboard']?.post).toMatchObject({
      operationId: 'thread.dashboard',
      tags: ['thread'],
      requestBody: {
        content: {
          'application/json': { schema: { $ref: '#/components/schemas/thread.dashboard.input' } },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/thread.dashboard.output' },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/thread.items']?.post).toMatchObject({
      operationId: 'thread.items',
      tags: ['thread'],
      requestBody: {
        content: {
          'application/json': { schema: { $ref: '#/components/schemas/thread.items.input' } },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/thread.items.output' } },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/attention.list']?.post).toMatchObject({
      operationId: 'attention.list',
      tags: ['attention'],
      responses: {
        '200': {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/attention.list.output' } },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/usage.read']?.post).toMatchObject({
      operationId: 'usage.read',
      tags: ['usage'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/usage.read.output',
              },
            },
          },
        },
      },
    });
    expect(document.components.schemas['usage.read.output']).toEqual(
      z.toJSONSchema(CapabilityUsageResponseSchema)
    );
    const capabilityUsage = CapabilityUsageResponseSchema.parse({
      capabilityCalls: [
        {
          agentSessionId: null,
          capabilityId: 'llm.responses',
          completedAt: '2026-07-05T00:00:02.000Z',
          errorCode: null,
          family: 'llm',
          id: 'cap_00000000-0000-7afc-8ec6-deb0b2cc5976',
          operation: 'responses.create',
          redactionClass: 'metadata-only',
          startedAt: '2026-07-05T00:00:01.000Z',
          status: 'succeeded',
          summary: null,
          threadId: null,
          turnId: null,
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        },
      ],
      usageRecords: [],
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    ajv.addFormat('uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
    const validateCapabilityUsage = ajv.compile(document.components.schemas['usage.read.output']);
    expect(validateCapabilityUsage(capabilityUsage)).toBe(true);
    expect(
      validateCapabilityUsage({
        ...capabilityUsage,
        capabilityCalls: [{ ...capabilityUsage.capabilityCalls[0], completedAt: null }],
      })
    ).toBe(false);
    expect(document.paths['/api/app/operations/audit.workspace-list']?.post).toMatchObject({
      operationId: 'audit.workspace-list',
      tags: ['audit'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/audit.workspace-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/workspaces/{workspaceId}/evidence-bundles']).toBeUndefined();
    expect(document.components.schemas).not.toHaveProperty('CreateEvidenceBundleRequest');
    expect(document.components.schemas).not.toHaveProperty('CreateEvidenceBundleResponse');
    expect(document.paths['/api/app/operations/evidence.bundle-list']?.post).toMatchObject({
      operationId: 'evidence.bundle-list',
      tags: ['evidence'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/evidence.bundle-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/evidence.runtime-list']?.post).toMatchObject({
      operationId: 'evidence.runtime-list',
      tags: ['evidence'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/evidence.runtime-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/audit.server-list']?.post).toMatchObject({
      operationId: 'audit.server-list',
      tags: ['audit'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/audit.server-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/permission.workspace-list']?.post).toMatchObject({
      operationId: 'permission.workspace-list',
      tags: ['permission'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/permission.workspace-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/permission.server-list']?.post).toMatchObject({
      operationId: 'permission.server-list',
      tags: ['permission'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/permission.server-list.output',
              },
            },
          },
        },
      },
    });
    expect(
      document.paths['/api/app/workspaces/{workspaceId}/artifacts/{artifactId}/review']?.post
    ).toBeUndefined();
    expect(document.components.schemas['sync.review-list.output']).toMatchObject({
      type: 'object',
      required: ['items'],
    });
    for (const [id, definition] of Object.entries(SYNC_OPERATION_DEFINITIONS)) {
      expect(document.paths[operationHttpPath(id)]?.post).toMatchObject({
        operationId: id,
        tags: ['sync'],
        requestBody: {
          content: { 'application/json': { schema: { $ref: `#/components/schemas/${id}.input` } } },
        },
        responses: {
          '200': {
            content: {
              'application/json': { schema: { $ref: `#/components/schemas/${id}.output` } },
            },
          },
        },
      });
      expect(document.components.schemas[`${id}.input`]).toHaveProperty('properties.workspaceId');
      if (definition.mutating)
        expect(document.paths[operationHttpPath(id)]?.post?.parameters).toContainEqual(
          expect.objectContaining({ name: 'x-openkit-request-id', in: 'header' })
        );
    }
    expect(Object.keys(document.paths).filter((path) => path.includes('/workspace-sync/'))).toEqual(
      []
    );
    expect(
      document.paths['/api/app/workspaces/{workspaceId}/workspace-sync/evidence-bundles']
    ).toBeUndefined();
    expect(document.components.schemas).not.toHaveProperty(
      'ListWorkspaceSyncEvidenceBundlesResponse'
    );
    for (const route of [
      [
        '/api/app/operations/environment.snapshot-list',
        'environment.snapshot-list',
        'environment.snapshot-list.output',
      ],
      [
        '/api/app/operations/environment.snapshot-read',
        'environment.snapshot-read',
        'environment.snapshot-read.output',
      ],
    ] as const) {
      expect(document.paths[route[0]]?.post).toMatchObject({
        operationId: route[1],
        tags: ['environment'],
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  $ref: `#/components/schemas/${route[2]}`,
                },
              },
            },
          },
        },
      });
    }
    expect(document.paths['/api/app/operations/backup.create']?.post).toMatchObject({
      operationId: 'backup.create',
      tags: ['backup'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/backup.create.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/backup.verify']?.post).toMatchObject({
      operationId: 'backup.verify',
      tags: ['backup'],
      requestBody: {
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/backup.verify.input',
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/app-update.prepare']?.post).toMatchObject({
      operationId: 'app-update.prepare',
      tags: ['app-update'],
      requestBody: {
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/app-update.prepare.input' },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.status']?.post).toMatchObject({
      operationId: 'vault.status',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.status.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.unlock']?.post).toMatchObject({
      operationId: 'vault.unlock',
      tags: ['vault'],
      requestBody: {
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/vault.unlock.input',
            },
          },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.unlock.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.lock']?.post).toMatchObject({
      operationId: 'vault.lock',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.lock.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.bootstrap-codex-auth']?.post).toMatchObject({
      operationId: 'vault.bootstrap-codex-auth',
      tags: ['vault'],
      requestBody: {
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/vault.bootstrap-codex-auth.input',
            },
          },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.bootstrap-codex-auth.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.provider-api-key-set']?.post).toMatchObject({
      operationId: 'vault.provider-api-key-set',
      tags: ['vault'],
      requestBody: {
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/vault.provider-api-key-set.input' },
          },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/vault.provider-api-key-set.output' },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.reference-rebind']?.post).toMatchObject({
      operationId: 'vault.reference-rebind',
      tags: ['vault'],
      requestBody: {
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/vault.reference-rebind.input',
            },
          },
        },
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.reference-rebind.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.reference-list']?.post).toMatchObject({
      operationId: 'vault.reference-list',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.reference-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.use-list']?.post).toMatchObject({
      operationId: 'vault.use-list',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.use-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.grant-list']?.post).toMatchObject({
      operationId: 'vault.grant-list',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.grant-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.injection-plan-list']?.post).toMatchObject({
      operationId: 'vault.injection-plan-list',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.injection-plan-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.injection-receipt-list']?.post).toMatchObject({
      operationId: 'vault.injection-receipt-list',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.injection-receipt-list.output',
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/app/operations/vault.server-use-list']?.post).toMatchObject({
      operationId: 'vault.server-use-list',
      tags: ['vault'],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/vault.server-use-list.output',
              },
            },
          },
        },
      },
    });
    expect(
      document.paths['/api/app/operations/storage.layout-report']?.post.responses.default
    ).toMatchObject({
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/ApiError',
          },
        },
      },
    });
  });

  it('keeps system-prompt digest parity between live validation and the exported schema', () => {
    const document = createAppOpenApiDocument();
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    ajv.addFormat('uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
    const validateCapabilityUsage = ajv.compile(document.components.schemas['usage.read.output']);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const baseUsage = CapabilityUsageResponseSchema.parse({
      capabilityCalls: [
        {
          agentSessionId: null,
          capabilityId: 'llm.chat_completions',
          completedAt: '2026-07-05T00:00:02.000Z',
          errorCode: null,
          family: 'llm',
          id: 'cap_00000000-0000-7afc-8ec6-deb0b2cc5976',
          operation: 'chat_completions',
          redactionClass: 'metadata-only',
          startedAt: '2026-07-05T00:00:01.000Z',
          status: 'succeeded',
          summary: null,
          threadId: null,
          turnId: null,
          owner: { kind: 'workspace', workspaceId },
        },
      ],
      usageRecords: [],
      workspaceId,
    });
    const systemPromptDigest = `sha256:${'a'.repeat(64)}`;
    const baseCall = baseUsage.capabilityCalls[0]!;
    const usageWithCall = (capabilityCall: unknown) => ({
      ...baseUsage,
      capabilityCalls: [capabilityCall],
    });
    const samples: ReadonlyArray<{ input: unknown; name: string; valid: boolean }> = [
      {
        input: usageWithCall({
          ...baseCall,
          capabilityId: 'inference.local.quick_chat',
          operation: 'quick_chat',
        }),
        name: 'a non-gateway call without a digest',
        valid: true,
      },
      {
        input: usageWithCall({ ...baseCall, systemPromptDigest }),
        name: 'a chat-completions gateway digest',
        valid: true,
      },
      {
        input: usageWithCall({
          ...baseCall,
          capabilityId: 'llm.responses',
          operation: 'responses.create',
          systemPromptDigest,
        }),
        name: 'a responses gateway digest',
        valid: true,
      },
      {
        input: usageWithCall({
          ...baseCall,
          capabilityId: 'mcp.call-tool',
          family: 'mcp',
          operation: 'call_tool',
          systemPromptDigest,
        }),
        name: 'an mcp digest',
        valid: false,
      },
      {
        input: usageWithCall({
          ...baseCall,
          capabilityId: 'inference.local.quick_chat',
          operation: 'quick_chat',
          systemPromptDigest,
        }),
        name: 'a non-gateway family llm digest',
        valid: false,
      },
    ];

    for (const sample of samples) {
      expect(
        CapabilityUsageResponseSchema.safeParse(sample.input).success,
        `${sample.name} live`
      ).toBe(sample.valid);
      expect(validateCapabilityUsage(sample.input), `${sample.name} exported`).toBe(sample.valid);
    }
  });

  it('preserves the shared opaque import request identity in the OpenAPI header', () => {
    const upload = createAppOpenApiDocument().paths['/api/app/operations/artifact.import']!.post;
    const requestId = upload.parameters!.find(
      (parameter) => 'name' in parameter && parameter.name === 'x-openkit-request-id'
    );
    expect(requestId).toMatchObject({ schema: { type: 'string', minLength: 1 } });
    expect(requestId).not.toMatchObject({ schema: { format: 'uuid' } });
    expect(
      OPERATION_DEFINITIONS['artifact.import'].inputSchema.shape.requestId.safeParse(
        'raw-import-request'
      ).success
    ).toBe(true);
  });

  it('projects a binary next-version upload with JSON-encoded nullable summary metadata', () => {
    const upload =
      createAppOpenApiDocument().paths['/api/app/operations/artifact.version-file-commit']?.post;
    expect(upload).toMatchObject({
      operationId: 'artifact.version-file-commit',
      requestBody: {
        required: true,
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
      },
      responses: { '201': { content: { 'application/json': { schema: expect.any(Object) } } } },
    });
    expect(upload!.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'expectedArtifactVersion',
          schema: expect.objectContaining({ type: 'integer', exclusiveMinimum: 0 }),
        }),
        expect.objectContaining({
          name: 'x-openkit-request-id',
          in: 'header',
          schema: expect.objectContaining({ type: 'string', minLength: 1 }),
        }),
      ])
    );
    const summary = upload!.parameters!.find(
      (parameter) => 'name' in parameter && parameter.name === 'summary'
    );
    expect(summary).toMatchObject({
      name: 'summary',
      in: 'query',
      required: true,
      content: { 'application/json': { schema: expect.any(Object) } },
    });
    expect(summary).not.toHaveProperty('schema');
    const schema = jsonObject(
      jsonObject(jsonObject(summary)?.content)?.['application/json']
    )?.schema;
    if (!schema || typeof schema !== 'object') throw new Error('Summary JSON schema is missing.');
    const validate = new Ajv2020({ strict: false }).compile(schema);
    expect(validate(null)).toBe(true);
    expect(validate('Exact summary')).toBe(true);
    expect(validate({ summary: 'not a nullable string' })).toBe(false);
  });

  it('projects raw Artifact import metadata separately from its binary body and the exact download selector', () => {
    const document = createAppOpenApiDocument();
    const upload = document.paths['/api/app/operations/artifact.import']?.post;
    expect(upload).toMatchObject({
      operationId: 'artifact.import',
      requestBody: {
        required: true,
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
      },
      responses: {
        default: {
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
        },
      },
    });
    expect(Object.keys(upload!.requestBody!.content)).toEqual(['application/octet-stream']);
    expect(upload!.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'x-openkit-request-id', in: 'header', required: true }),
        ...['workspaceId', 'title', 'mediaType', 'contentDigest', 'byteLength'].map((name) =>
          expect.objectContaining({ name, in: 'query', required: true })
        ),
      ])
    );
    expect(upload!.parameters).toHaveLength(6);
    const length = upload!.parameters!.find(
      (parameter) => 'name' in parameter && parameter.name === 'byteLength'
    );
    expect(length).toMatchObject({
      schema: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
    });
    const result = upload!.responses['201']!.content!['application/json']!.schema;
    const ajv = new Ajv2020({ strict: false });
    const validateResult = ajv.compile(result);
    const artifactId = allocateEntityId('ar');
    expect(validateResult({ artifactId, artifactVersion: 1 })).toBe(true);
    expect(validateResult({ artifactId, artifactVersion: 2 })).toBe(false);
    expect(validateResult({ artifactId, artifactVersion: 1, content: 'inline' })).toBe(false);
    const download = document.paths['/api/app/operations/artifact.download']?.get;
    expect(download).toMatchObject({
      operationId: 'artifact.download',
      responses: {
        '200': {
          content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
        },
        default: {
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
        },
      },
    });
    expect(download).not.toHaveProperty('requestBody');
    expect(download!.parameters).toHaveLength(3);
    expect(download!.parameters).toEqual(
      expect.arrayContaining(
        ['workspaceId', 'artifactId', 'artifactVersion'].map((name) =>
          expect.objectContaining({ name, in: 'query', required: true })
        )
      )
    );
    expect(document.paths['/api/app/operations/artifact.download']).not.toHaveProperty('post');
    expect(upload!.security).toEqual(download!.security);
    expect(upload!.security).toEqual(
      expect.arrayContaining([{ bearerAuth: [] }, { sessionCookie: [] }])
    );
  });

  it('projects the Stage 2 Artifact and Material JSON operations from shared schemas', () => {
    const document = createAppOpenApiDocument();
    const operations = [
      [
        'post',
        '/api/app/operations/artifact.introduce',
        'artifact.introduce',
        'artifact.introduce.input',
        '201',
        'artifact.introduce.output',
      ],
      [
        'post',
        '/api/app/operations/material.list',
        'material.list',
        'material.list.input',
        '200',
        'material.list.output',
      ],
      [
        'post',
        '/api/app/operations/material.create',
        'material.create',
        'material.create.input',
        '201',
        'material.create.output',
      ],
      [
        'post',
        '/api/app/operations/material.read',
        'material.read',
        'material.read.input',
        '200',
        'material.read.output',
      ],
      [
        'post',
        '/api/app/operations/material.revision-list',
        'material.revision-list',
        'material.revision-list.input',
        '200',
        'material.revision-list.output',
      ],
      [
        'post',
        '/api/app/operations/material.revision-save',
        'material.revision-save',
        'material.revision-save.input',
        '201',
        'material.revision-save.output',
      ],
      [
        'post',
        '/api/app/operations/material.revision-read',
        'material.revision-read',
        'material.revision-read.input',
        '200',
        'material.revision-read.output',
      ],
      [
        'post',
        '/api/app/operations/material.thread-read',
        'material.thread-read',
        'material.thread-read.input',
        '200',
        'material.thread-read.output',
      ],
      [
        'post',
        '/api/app/operations/material.bind',
        'material.bind',
        'material.bind.input',
        '200',
        'material.bind.output',
      ],
      [
        'post',
        '/api/app/operations/material.unbind',
        'material.unbind',
        'material.unbind.input',
        '200',
        'material.unbind.output',
      ],
      [
        'post',
        '/api/app/operations/material.exclude',
        'material.exclude',
        'material.exclude.input',
        '200',
        'material.exclude.output',
      ],
      [
        'post',
        '/api/app/operations/material.restore',
        'material.restore',
        'material.restore.input',
        '200',
        'material.restore.output',
      ],
    ] as const;

    for (const [method, path, operationId, requestSchema, status, responseSchema] of operations) {
      const operation = document.paths[path]?.[method];

      expect(operation, `${method.toUpperCase()} ${path}`).toMatchObject({
        operationId,
        responses: {
          [status]: {
            content: {
              'application/json': {
                schema: { $ref: `#/components/schemas/${responseSchema}` },
              },
            },
          },
          default: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ApiError' },
              },
            },
          },
        },
      });

      if (requestSchema === null) {
        expect(operation).not.toHaveProperty('requestBody');
      } else {
        expect(operation).toMatchObject({
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: `#/components/schemas/${requestSchema}` },
              },
            },
          },
        });
      }
    }

    expect(document.components?.schemas?.['material.bind.input']).toMatchObject({
      properties: {
        expectedBindingState: { enum: ['not_bound'] },
      },
    });
  });

  it('projects Artifact Review inputs, outputs and header request identity from definitions', () => {
    const document = createAppOpenApiDocument();
    for (const [id, parameters] of [
      ['artifact.review-list', undefined],
      ['artifact.review.decide', [{ name: 'x-openkit-request-id', in: 'header', required: true }]],
    ] as const) {
      const operation = document.paths[`/api/app/operations/${id}`].post;
      expect(operation).toMatchObject({
        operationId: id,
        tags: ['artifact'],
        requestBody: {
          content: { 'application/json': { schema: { $ref: `#/components/schemas/${id}.input` } } },
        },
        responses: {
          '200': {
            content: {
              'application/json': { schema: { $ref: `#/components/schemas/${id}.output` } },
            },
          },
          default: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
          },
        },
      });
      if (parameters) expect(operation.parameters).toMatchObject(parameters);
      expect(document.components.schemas[`${id}.input`]).toBeDefined();
      expect(document.components.schemas[`${id}.output`]).toBeDefined();
    }
  });

  it('projects all remaining Kernel and Generative UI definitions and removes their former paths', () => {
    const document = createAppOpenApiDocument();
    for (const [id, definition] of Object.entries({
      ...KERNEL_REMAINING_OPERATION_DEFINITIONS,
      ...GENERATIVE_UI_OPERATION_DEFINITIONS,
    })) {
      const operation = document.paths[operationHttpPath(id)].post;
      const status = 'successStatus' in definition ? definition.successStatus : 200;
      expect(operation).toMatchObject({
        operationId: id,
        requestBody: {
          content: { 'application/json': { schema: { $ref: `#/components/schemas/${id}.input` } } },
        },
        responses: {
          [status]: {
            content: {
              'application/json': { schema: { $ref: `#/components/schemas/${id}.output` } },
            },
          },
        },
      });
      expect(document.components.schemas[`${id}.input`]).toBeDefined();
      expect(document.components.schemas[`${id}.output`]).toBeDefined();
      if (definition.mutating)
        expect(operation.parameters).toMatchObject([
          { name: 'x-openkit-request-id', in: 'header', required: true },
        ]);
    }
    expect(
      Object.keys(document.paths).filter(
        (path) => path.includes('/light-apps') || path.includes('/generative-presentations')
      )
    ).toEqual([]);
  });

  it('projects the closed Workspace sharing and lifecycle surface from shared schemas', () => {
    const document = createAppOpenApiDocument();
    const operations = [
      [
        'post',
        '/api/app/operations/workspace.list',
        'workspace.list',
        'workspace.list.input',
        'workspace.list.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.member-list',
        'workspace.member-list',
        'workspace.member-list.input',
        'workspace.member-list.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.invitation-list',
        'workspace.invitation-list',
        'workspace.invitation-list.input',
        'workspace.invitation-list.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.invitation-create',
        'workspace.invitation-create',
        'workspace.invitation-create.input',
        'workspace.invitation-create.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.my-invitation-list',
        'workspace.my-invitation-list',
        'workspace.my-invitation-list.input',
        'workspace.my-invitation-list.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.my-invitation-accept',
        'workspace.my-invitation-accept',
        'workspace.my-invitation-accept.input',
        'workspace.my-invitation-accept.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.my-invitation-decline',
        'workspace.my-invitation-decline',
        'workspace.my-invitation-decline.input',
        'workspace.my-invitation-decline.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.invitation-revoke',
        'workspace.invitation-revoke',
        'workspace.invitation-revoke.input',
        'workspace.invitation-revoke.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.member-remove',
        'workspace.member-remove',
        'workspace.member-remove.input',
        'workspace.member-remove.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.leave',
        'workspace.leave',
        'workspace.leave.input',
        'workspace.leave.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.ownership-transfer',
        'workspace.ownership-transfer',
        'workspace.ownership-transfer.input',
        'workspace.ownership-transfer.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.access-recovery-read',
        'workspace.access-recovery-read',
        'workspace.access-recovery-read.input',
        'workspace.access-recovery-read.output',
      ],
      [
        'post',
        '/api/app/operations/workspace.access-recover',
        'workspace.access-recover',
        'workspace.access-recover.input',
        'workspace.access-recover.output',
      ],
      [
        'post',
        '/api/app/operations/user.disable',
        'user.disable',
        'user.disable.input',
        'user.disable.output',
      ],
    ] as const;

    for (const [method, path, operationId, requestSchema, responseSchema] of operations) {
      const operation = document.paths[path]?.[method];

      expect(operation).toMatchObject({
        operationId,
        ...(requestSchema
          ? {
              requestBody: {
                content: {
                  'application/json': {
                    schema: { $ref: `#/components/schemas/${requestSchema}` },
                  },
                },
              },
            }
          : {}),
        responses: {
          [operationId === 'workspace.invitation-create' ? '201' : '200']: {
            content: {
              'application/json': {
                schema: { $ref: `#/components/schemas/${responseSchema}` },
              },
            },
          },
        },
      });
    }

    expect(
      Object.fromEntries(
        operations.map(([method, path, operationId]) => [
          operationId,
          document.paths[path]?.[method]?.security,
        ])
      )
    ).toMatchObject({
      'workspace.my-invitation-list': [{ bearerAuth: [] }, { sessionCookie: [] }],
      'workspace.my-invitation-accept': [{ bearerAuth: [] }, { sessionCookie: [] }],
      'workspace.my-invitation-decline': [{ bearerAuth: [] }, { sessionCookie: [] }],
      'workspace.leave': [{ bearerAuth: [] }, { sessionCookie: [] }],
      'workspace.access-recovery-read': [{ bearerAuth: [] }, { sessionCookie: [] }],
      'workspace.access-recover': [{ bearerAuth: [] }, { sessionCookie: [] }],
      'user.disable': [{ bearerAuth: [] }, { sessionCookie: [] }],
      'workspace.list': [{ bearerAuth: [] }, { sessionCookie: [] }],
    });
  });

  it('preserves preparation and recovery constraints in runtime JSON Schema and generated OpenAPI', () => {
    const document = createAppOpenApiDocument();
    const digest = `sha256:${'a'.repeat(64)}`;
    const common = {
      administrationThreadId: testEntityId('th', 'th_00000000-0000-79b7-9009-e76cfeceddee'),
    };
    const preparation = {
      ...common,
      configuration: { fileId: 'agents/codex.agent.jsonc', expectedRevision: digest },
      declaration: { kind: 'reference', pullPolicy: 'never', ref: digest },
      target: { kind: 'agent', agentId: 'codex' },
    };
    const recovery = {
      ...common,
      recoverFrom: {
        artifactId: testEntityId('ar', 'ar_00000000-0000-765f-9e4b-f410cda62de6'),
        artifactVersion: 1,
        contentDigest: digest,
      },
    };
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const [operation, body] of [
      ['worker-environment.prepare', preparation],
      ['worker-environment.recover', recovery],
    ] as const) {
      const definition = OPERATION_DEFINITIONS[operation];
      for (const schema of [
        z.toJSONSchema(definition.inputSchema),
        document.components.schemas[`${operation}.input`],
      ]) {
        const validate = ajv.compile(schema);
        const logical = { ...body, requestId: '11111111-1111-4111-8111-111111111111' };
        // OpenAPI binds command identity in the header; the complete Zod projection keeps it.
        const valid = schema === document.components.schemas[`${operation}.input`] ? body : logical;
        expect(validate(valid), operation).toBe(true);
        expect(validate({ ...valid, mode: 'prepare' }), operation).toBe(false);
        if (operation === 'worker-environment.prepare') {
          for (const field of ['configuration', 'declaration', 'target']) {
            const incomplete = { ...valid } as Record<string, unknown>;
            delete incomplete[field];
            expect(validate(incomplete), field).toBe(false);
          }
          expect(validate({ ...valid, recoverFrom: recovery.recoverFrom })).toBe(false);
        } else {
          for (const [field, value] of Object.entries({
            configuration: preparation.configuration,
            declaration: preparation.declaration,
            target: preparation.target,
            replaceNow: null,
          }))
            expect(validate({ ...valid, [field]: value }), field).toBe(false);
        }
      }
    }
    expect(document.components.schemas).not.toHaveProperty('PrepareWorkerEnvironmentRequest');
    expect(document.components.schemas).not.toHaveProperty('PrepareWorkerEnvironmentResponse');
  });

  it('projects the bounded Worker environment and private administration operations', () => {
    const document = createAppOpenApiDocument();
    const operations = [
      ['post', '/api/app/operations/worker-environment.list', 'worker-environment.list'],
      ['post', '/api/app/operations/worker-environment.select', 'worker-environment.select'],
      ['post', '/api/app/operations/worker-environment.prepare', 'worker-environment.prepare'],
      ['post', '/api/app/operations/worker-environment.recover', 'worker-environment.recover'],
      ['post', '/api/app/operations/worker-environment.activate', 'worker-environment.activate'],
      ['post', '/api/app/operations/worker-environment.status', 'worker-environment.status'],
      ['post', '/api/app/operations/worker-environment.purge', 'worker-environment.purge'],
      [
        'post',
        '/api/app/operations/administration.configuration-apply',
        'administration.configuration-apply',
      ],
      [
        'post',
        '/api/app/operations/administration.conversation-submit',
        'administration.conversation-submit',
      ],
    ] as const;

    for (const [method, path, operationId] of operations) {
      expect(document.paths[path]?.[method]).toMatchObject({ operationId });
    }
    const serialized = JSON.stringify(
      Object.fromEntries(
        Object.entries(document.components.schemas).filter(
          ([name]) =>
            name.includes('WorkerEnvironment') || name.includes('AdministrationConversation')
        )
      )
    );
    expect(serialized).not.toContain('adminToken');
    expect(serialized).not.toContain('hostPath');
  });

  it('reports unowned internal routes as missing coverage', () => {
    const app = new Hono();
    app.get('/internal/unregistered', (c) => c.json({ ok: true }));

    expect(unclassifiedAppApiRoutes(app.routes)).toEqual(['GET /internal/unregistered']);
  });

  it('keeps live public app api routes and openapi operations aligned', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-openapi-inventory-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = createTestStore({ dataRoot });
    const app = createApp({ store });
    const unsupportedMethodRoutes = app.routes
      .filter(
        ({ method, path }) =>
          (method === 'ALL' && isProjectedAppApiRoute(path)) ||
          (method !== 'ALL' && !OPENAPI_ROUTE_METHOD_SET.has(method))
      )
      .map(({ method, path }) => `${method} ${path}`);
    const explicitRoutes = app.routes.filter(({ method }) => OPENAPI_ROUTE_METHOD_SET.has(method));
    const unclassifiedRoutes = unclassifiedAppApiRoutes(explicitRoutes);
    const liveRoutes = explicitRoutes.filter(({ path }) => isProjectedAppApiRoute(path));
    const document = createAppOpenApiDocument();
    const unsupportedRoutes = liveRoutes
      .filter(
        ({ path }) => path.includes('?') || path.includes('*') || /:[A-Za-z0-9_]+\{/.test(path)
      )
      .map(({ method, path }) => `${method} ${path}`);
    const rawLiveOperations = liveRoutes.map(
      ({ method, path }) => `${method} ${normalizeHonoRoutePath(path)}`
    );
    const sortedRawLiveOperations = [...rawLiveOperations].sort();
    const duplicateLiveOperations = sortedRawLiveOperations.filter(
      (operation, index) => operation === sortedRawLiveOperations[index - 1]
    );
    const staleExclusions = APP_OPENAPI_ROUTE_COVERAGE_EXCLUSIONS.filter(
      (operation) => !rawLiveOperations.includes(operation)
    );
    const exclusions = new Set<string>(APP_OPENAPI_ROUTE_COVERAGE_EXCLUSIONS);
    const projectedLiveOperations = rawLiveOperations
      .filter((operation) => !exclusions.has(operation))
      .sort();
    const documentedOperations = Object.entries(document.paths)
      .flatMap(([path, pathItem]) =>
        APP_OPENAPI_ROUTE_METHODS.flatMap((method) =>
          method in pathItem ? [`${method.toUpperCase()} ${path}`] : []
        )
      )
      .sort();

    expect(unsupportedMethodRoutes).toEqual([]);
    expect(unclassifiedRoutes).toEqual([]);
    expect(unsupportedRoutes).toEqual([]);
    expect(duplicateLiveOperations).toEqual([]);
    expect(staleExclusions).toEqual([]);
    expect(projectedLiveOperations).toEqual(documentedOperations);
    // Hono records the body limit and handler separately for this signed ingress.
    expect([
      ...new Set(
        app.routes
          .filter(({ path }) => path === '/api/channels/discord/interactions')
          .map(({ method, path }) => `${method} ${path}`)
      ),
    ]).toEqual(['POST /api/channels/discord/interactions']);
    expect(document.paths).not.toHaveProperty('/api/channels/discord/interactions');
    expect(app.routes.map(({ method, path }) => `${method} ${path}`)).not.toContain(
      'POST /api/nanohost/transport/session/fence'
    );
    expect(
      app.routes
        .filter(({ path }) => path.startsWith('/api/nanohost/transport/effects/'))
        .map(({ method, path }) => `${method} ${path}`)
        .sort()
    ).toEqual([...PRIVATE_NANOHOST_EFFECT_ROUTES].sort());
  });

  it('keeps the direct Core and Gateway access inventory aligned with live routes', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-openapi-inventory-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = createTestStore({ dataRoot });
    const liveOperationKeys = createApp({ store })
      .routes.filter(
        ({ method, path }) =>
          OPENAPI_ROUTE_METHOD_SET.has(method) &&
          (path === '/api/workspaces' ||
            path.startsWith('/api/workspaces/') ||
            (method === 'POST' && path === '/api/approvals/:approvalRequestId/respond') ||
            (method === 'POST' && path === '/api/user-input-requests/:userInputRequestId/answer') ||
            (method === 'POST' && path === '/api/pending-requests/:pendingRequestId/withdraw') ||
            (method === 'POST' && path === '/api/turns') ||
            (method === 'POST' && path === '/v1/chat/completions') ||
            (method === 'POST' && path === '/v1/responses'))
      )
      .map(({ method, path }) => `${method} ${path}`)
      .sort();

    expect(liveOperationKeys).toEqual([...DIRECT_CORE_GATEWAY_OPERATION_KEYS].sort());
  });

  it('requires one canonical access classification for every public operation', () => {
    const document = createAppOpenApiDocument();
    const appOperationIds = Object.entries(document.paths).flatMap(([, pathItem]) =>
      APP_OPENAPI_ROUTE_METHODS.flatMap((method) => {
        const operation = (pathItem as Readonly<Record<string, unknown>>)[method];

        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
          return [];
        }

        const operationId = (operation as Readonly<Record<string, unknown>>).operationId;
        return typeof operationId === 'string' ? [operationId] : [];
      })
    );
    const operationKeys = [...appOperationIds, ...DIRECT_CORE_GATEWAY_OPERATION_KEYS];
    const knownKeys = new Set(operationKeys);
    const duplicateOperationKeys = operationKeys.filter(
      (operationKey, index) => operationKeys.indexOf(operationKey) !== index
    );
    const missingMetadata = operationKeys.filter(
      (operationKey) => !Object.hasOwn(PUBLIC_OPERATION_ACCESS, operationKey)
    );
    const staleMetadata = Object.keys(PUBLIC_OPERATION_ACCESS).filter(
      (operationKey) => !knownKeys.has(operationKey)
    );
    const invalidMetadata = Object.entries(PUBLIC_OPERATION_ACCESS).flatMap(
      ([operationKey, value]) => {
        const metadata = value as unknown as Readonly<Record<string, unknown>>;
        const scope = metadata.scope;
        const resolver = metadata.resolver;
        const workspaceResolver = metadata.workspaceResolver;
        const authentication = metadata.authentication;
        const scopeIsValid = scope === 'server' || scope === 'user' || scope === 'workspace';
        const resolverIsValid =
          scope === 'workspace'
            ? typeof resolver === 'string' && WORKSPACE_OPERATION_RESOLVERS.has(resolver)
            : !Object.hasOwn(metadata, 'resolver');
        const workspaceResolverIsValid =
          scope === 'user'
            ? !Object.hasOwn(metadata, 'workspaceResolver') ||
              workspaceResolver === 'gateway-metadata-workspace'
            : !Object.hasOwn(metadata, 'workspaceResolver');
        const authenticationIsValid =
          scope === 'server'
            ? authentication === 'bootstrap-secret' || authentication === 'deployment-admin'
            : scope === 'user'
              ? authentication === 'canonical-user' || authentication === 'gateway-actor'
              : !Object.hasOwn(metadata, 'authentication') || authentication === 'deployment-admin';
        const gatewayAuthenticationIsConsistent =
          authentication === 'gateway-actor'
            ? workspaceResolver === 'gateway-metadata-workspace'
            : !Object.hasOwn(metadata, 'workspaceResolver');

        return scopeIsValid &&
          resolverIsValid &&
          workspaceResolverIsValid &&
          authenticationIsValid &&
          gatewayAuthenticationIsConsistent &&
          typeof metadata.mutating === 'boolean' &&
          typeof metadata.policyOperation === 'string' &&
          PRODUCT_POLICY_OPERATIONS.has(metadata.policyOperation)
          ? []
          : [operationKey];
      }
    );

    expect({ duplicateOperationKeys, invalidMetadata, missingMetadata, staleMetadata }).toEqual({
      duplicateOperationKeys: [],
      invalidMetadata: [],
      missingMetadata: [],
      staleMetadata: [],
    });
  });

  it('pins one representative for every Workspace resolver and each non-Workspace exception', () => {
    expect(PUBLIC_OPERATION_ACCESS['administration.conversation-submit']).toMatchObject({
      mutating: true,
      policyOperation: 'turn.run',
      resolver: 'actor-quick-chat-workspace',
      scope: 'workspace',
    });
    expect(PUBLIC_OPERATION_ACCESS['workspace.list']).toMatchObject({
      mutating: false,
      policyOperation: 'workspace.read',
      resolver: 'authorized-workspace-set',
      scope: 'workspace',
    });
    expect(PUBLIC_OPERATION_ACCESS['turn.start']).toMatchObject({
      mutating: true,
      policyOperation: 'turn.run',
      resolver: 'body-workspace',
      scope: 'workspace',
    });
    for (const operationKey of ['POST /v1/chat/completions', 'POST /v1/responses'] as const) {
      expect(PUBLIC_OPERATION_ACCESS[operationKey]).toMatchObject({
        authentication: 'gateway-actor',
        mutating: true,
        policyOperation: 'llm.gateway.use',
        scope: 'user',
        workspaceResolver: 'gateway-metadata-workspace',
      });
    }
    expect(PUBLIC_OPERATION_ACCESS['approval.respond']).toMatchObject({
      mutating: true,
      policyOperation: 'approval.respond',
      resolver: 'opaque-child-workspace',
      scope: 'workspace',
    });
    expect(PUBLIC_OPERATION_ACCESS['workspace.read']).toMatchObject({
      mutating: false,
      policyOperation: 'workspace.read',
      resolver: 'body-workspace',
      scope: 'workspace',
    });
    expect(PUBLIC_OPERATION_ACCESS['thread.read']).toMatchObject({
      mutating: false,
      policyOperation: 'thread.read',
      resolver: 'body-workspace',
      scope: 'workspace',
    });
    expect(PUBLIC_OPERATION_ACCESS['workspace.create']).toMatchObject({
      authentication: 'canonical-user',
      mutating: true,
      policyOperation: 'workspace.write',
      scope: 'user',
    });
    expect(PUBLIC_OPERATION_ACCESS).not.toHaveProperty('workspace.import-dry-run');
    expect(PUBLIC_OPERATION_ACCESS).not.toHaveProperty('workspace.import');
    expect(PUBLIC_OPERATION_ACCESS['bootstrap.consume']).toMatchObject({
      authentication: 'bootstrap-secret',
      mutating: true,
      policyOperation: 'api.call',
      scope: 'server',
    });
    expect(PUBLIC_OPERATION_ACCESS['token.my-admin-list']).toMatchObject({
      authentication: 'canonical-user',
      mutating: false,
      policyOperation: 'api.call',
      scope: 'user',
    });
    expect(PUBLIC_OPERATION_ACCESS['token.my-admin-default']).toMatchObject({
      authentication: 'canonical-user',
      mutating: true,
      policyOperation: 'api.call',
      scope: 'user',
    });

    expect(PUBLIC_OPERATION_ACCESS['knowledge.retrieval']?.mutating).toBe(true);
    expect(PUBLIC_OPERATION_ACCESS['knowledge.context.prepare']).toMatchObject({
      mutating: true,
      policyOperation: 'knowledge.read',
      resolver: 'body-workspace',
      scope: 'workspace',
    });
    expect(PUBLIC_OPERATION_ACCESS['knowledge.proposal.reverse']).toMatchObject({
      mutating: true,
      policyOperation: 'knowledge.write',
      resolver: 'body-workspace',
      scope: 'workspace',
    });
    expect(PUBLIC_OPERATION_ACCESS['knowledge.answer']?.mutating).toBe(false);
    expect(PUBLIC_OPERATION_ACCESS['knowledge.repair.suggest']?.mutating).toBe(false);
    expect(PUBLIC_OPERATION_ACCESS['knowledge.health.check']?.mutating).toBe(false);
  });

  it('enforces semantic invariants for every documented operation', () => {
    const document = createAppOpenApiDocument();
    const operations: Array<{
      operation: Readonly<Record<string, unknown>>;
      route: string;
    }> = [];

    for (const [name, schema] of Object.entries({
      AgentId: AgentIdSchema,
      ArtifactId: ArtifactIdSchema,
      ThreadId: ThreadIdSchema,
      TurnId: TurnIdSchema,
      WorkspaceId: WorkspaceIdSchema,
    })) {
      expect(document.components.schemas[name]).toEqual(z.toJSONSchema(schema));
    }

    for (const [path, pathItem] of Object.entries(document.paths)) {
      for (const method of APP_OPENAPI_ROUTE_METHODS) {
        const operation = jsonObject((pathItem as Readonly<Record<string, unknown>>)[method]);
        if (operation) {
          operations.push({ operation, route: `${method.toUpperCase()} ${path}` });
        }
      }
    }

    const operationIds = operations.map(({ operation }) => operation.operationId);
    const invalidOperationIds = operations
      .filter(
        ({ operation }) =>
          typeof operation.operationId !== 'string' ||
          (!/^[a-z][A-Za-z0-9]*$/.test(operation.operationId) &&
            !Object.hasOwn(OPERATION_DEFINITIONS, operation.operationId))
      )
      .map(({ route }) => route);
    const duplicateOperationIds = operationIds.filter(
      (operationId, index) => operationIds.indexOf(operationId) !== index
    );
    const missingDefaultErrors = operations
      .filter(({ operation }) => {
        const responses = jsonObject(operation.responses);
        const fallback = jsonObject(responses?.default);
        const content = jsonObject(fallback?.content);
        const json = jsonObject(content?.['application/json']);
        const schema = jsonObject(json?.schema);
        return schema?.$ref !== '#/components/schemas/ApiError';
      })
      .map(({ route }) => route);
    const invalidSecurity = operations
      .filter(({ operation, route }) => {
        const expected =
          route === 'POST /api/app/operations/bootstrap.consume'
            ? []
            : SESSION_COOKIE_ONLY_ROUTES.has(route)
              ? [{ sessionCookie: [] }]
              : [{ bearerAuth: [] }, { sessionCookie: [] }];
        return JSON.stringify(operation.security) !== JSON.stringify(expected);
      })
      .map(({ route }) => route);
    const nonCanonicalPathParameters = operations.flatMap(({ operation, route }) => {
      const parameters = Array.isArray(operation.parameters) ? operation.parameters : [];

      return parameters.flatMap((value) => {
        const parameter = jsonObject(value);
        const name = typeof parameter?.name === 'string' ? parameter.name : '';
        const expectedRef = CANONICAL_PATH_PARAMETER_REFS[name];
        const schema = jsonObject(parameter?.schema);

        return parameter?.in === 'path' && expectedRef && schema?.$ref !== expectedRef
          ? [`${route} ${name}`]
          : [];
      });
    });
    const schemaNames = new Set(Object.keys(document.components.schemas));
    const unresolvedSchemaRefs = [
      ...JSON.stringify(document).matchAll(/"#\/components\/schemas\/([^"]+)"/g),
    ]
      .map((match) => match[1])
      .filter((schemaName) => !schemaNames.has(schemaName));

    expect({
      duplicateOperationIds,
      invalidOperationIds,
      invalidSecurity,
      missingDefaultErrors,
      nonCanonicalPathParameters,
      unresolvedSchemaRefs,
    }).toEqual({
      duplicateOperationIds: [],
      invalidOperationIds: [],
      invalidSecurity: [],
      missingDefaultErrors: [],
      nonCanonicalPathParameters: [],
      unresolvedSchemaRefs: [],
    });
  });

  it('registers runtime handlers from shared openapi route definitions', async () => {
    const app = new Hono();

    registerAppApiRoute(app, 'storage.layout-report', (c) => c.json({ ok: true }));

    expect(app.routes.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: 'POST', path: '/api/app/operations/storage.layout-report' },
    ]);
    expect(getRegisteredAppApiOperationIds(app)).toEqual(['storage.layout-report']);
    const response = await app.request('/api/app/operations/storage.layout-report', {
      method: 'POST',
    });
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(() =>
      registerAppApiRoute(app, 'storage.layout-report', (c) => c.json({ ok: true }))
    ).toThrow('App API operation is already registered: storage.layout-report');
    expect(() =>
      registerAppApiRoute(app, 'missingOperation' as never, (c) => c.json({ ok: true }))
    ).toThrow('Unknown App API operationId: missingOperation');
  });

  it('binds every registered handler to its documented operation route', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-openapi-inventory-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = createTestStore({ dataRoot });
    const app = createApp({ store });
    const document = createAppOpenApiDocument();
    const documentedRouteByOperationId = new Map<string, string>();

    for (const [path, pathItem] of Object.entries(document.paths)) {
      for (const method of APP_OPENAPI_ROUTE_METHODS) {
        const operation = (pathItem as Readonly<Record<string, unknown>>)[method];

        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
          continue;
        }

        const operationId = (operation as Readonly<Record<string, unknown>>).operationId;
        if (typeof operationId === 'string') {
          documentedRouteByOperationId.set(operationId, `${method.toUpperCase()} ${path}`);
        }
      }
    }

    const exclusions = new Set<string>(APP_OPENAPI_ROUTE_COVERAGE_EXCLUSIONS);
    const liveOperations = app.routes
      .filter(({ path }) => isProjectedAppApiRoute(path))
      .map(({ method, path }) => `${method} ${normalizeHonoRoutePath(path)}`)
      .filter((operation) => !exclusions.has(operation));
    const registeredOperations = getRegisteredAppApiOperationIds(app).map((operationId) =>
      documentedRouteByOperationId.get(operationId)
    );

    expect(registeredOperations).toEqual(liveOperations);
  });

  it('does not document generic pending-input recovery operations', () => {
    const document = createAppOpenApiDocument();
    const schemas = document.components.schemas as Readonly<Record<string, unknown>>;
    const operationIds = Object.values(document.paths).flatMap((pathItem) =>
      APP_OPENAPI_ROUTE_METHODS.flatMap((method) => {
        const operation = (pathItem as Readonly<Record<string, unknown>>)[method];
        const operationId =
          operation && typeof operation === 'object' && !Array.isArray(operation)
            ? (operation as Readonly<Record<string, unknown>>).operationId
            : null;
        return typeof operationId === 'string' ? [operationId] : [];
      })
    );

    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/pending-user-turns/{requestId}/edit'
    );
    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/pending-user-turns/{requestId}/interrupt'
    );
    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/pending-user-turns'
    );
    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/pending-user-turns/{requestId}/cancel'
    );
    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/pending-user-turns/{requestId}/follow-up'
    );
    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/interrupted-worker'
    );
    expect(document.paths).not.toHaveProperty(
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/interrupted-worker/{turnId}/terminal'
    );
    expect(operationIds).not.toContain('editRecoveryPendingUserTurn');
    expect(operationIds).not.toContain('promoteRecoveryPendingUserTurnToInterrupt');
    expect(operationIds).not.toContain('createInterruptedRecoveryState');
    expect(operationIds).not.toContain('listRecoveryPendingUserTurns');
    expect(operationIds).not.toContain('cancelRecoveryPendingUserTurn');
    expect(operationIds).not.toContain('convertRecoveryPendingUserTurnToFollowUp');
    expect(schemas).not.toHaveProperty('EditRecoveryPendingUserTurnRequest');
    expect(schemas).not.toHaveProperty('EditRecoveryPendingUserTurnResponse');
    expect(schemas).not.toHaveProperty('PromoteRecoveryPendingUserTurnToInterruptResponse');
    expect(schemas).not.toHaveProperty('RecoveryPendingUserTurn');
    expect(schemas).not.toHaveProperty('CreateInterruptedRecoveryStateResponse');
    expect(schemas).not.toHaveProperty('ListRecoveryPendingUserTurnsResponse');
    expect(schemas).not.toHaveProperty('CancelRecoveryPendingUserTurnResponse');
    expect(schemas).not.toHaveProperty('ConvertRecoveryPendingUserTurnToFollowUpResponse');
  });

  it('preserves the characterized handler registration order', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-openapi-inventory-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = createTestStore({ dataRoot });
    expect(getRegisteredAppApiOperationIds(createApp({ store }))).toEqual([
      'workspace.archive-download',
      'workspace.backup-download',
      'knowledge.package.export',
      'knowledge.package.import',
      'artifact.version-file-commit',
      'artifact.import',
      'artifact.download',
      ...Object.entries(OPERATION_DEFINITIONS)
        .filter(([, definition]) => definition.binding === 'json')
        .map(([id]) => id),
    ]);
  });

  it('projects the App Diagnostics process sample including nested process.telemetry', () => {
    const diagnostics = jsonObject(
      createAppOpenApiDocument().components.schemas['diagnostics.app.output']
    );
    const process = jsonObject(jsonObject(diagnostics?.properties)?.process);
    const processProperties = jsonObject(process?.properties);
    const memory = jsonObject(processProperties?.memory);
    const telemetry = jsonObject(processProperties?.telemetry);

    expect(diagnostics?.required).toEqual(
      expect.arrayContaining(['service', 'boot', 'process', 'build', 'gateway'])
    );
    const build = jsonObject(jsonObject(diagnostics?.properties)?.build);
    const alternatives = Array.isArray(build?.anyOf) ? build.anyOf : build?.oneOf;
    expect(Array.isArray(alternatives) ? alternatives : []).toHaveLength(2);
    for (const alternative of Array.isArray(alternatives) ? alternatives : []) {
      expect(alternative).toMatchObject({
        type: 'object',
        required: ['releaseTag', 'sourceCommit'],
        additionalProperties: false,
      });
    }
    const validateBuild = new Ajv2020({ strict: false, validateFormats: false }).compile(build);
    const sourceCommit = '0123456789abcdef0123456789abcdef01234567';
    expect(validateBuild({ releaseTag: null, sourceCommit: null })).toBe(true);
    expect(validateBuild({ releaseTag: 'v0.1.0-rc.5', sourceCommit })).toBe(true);
    expect(validateBuild({ releaseTag: 'v0.1.0-rc.5', sourceCommit: null })).toBe(false);
    expect(validateBuild({ releaseTag: null, sourceCommit })).toBe(true);
    expect(process).toMatchObject({
      type: 'object',
      required: ['observedAt', 'nodeVersion', 'uptimeSeconds', 'memory', 'telemetry'],
      additionalProperties: false,
    });
    expect(processProperties).not.toHaveProperty('hostHealthy');
    expect(processProperties).not.toHaveProperty('buildId');
    expect(memory).toMatchObject({
      type: 'object',
      required: ['rssBytes', 'heapUsedBytes', 'heapTotalBytes'],
      additionalProperties: false,
    });
    expect(telemetry).toMatchObject({
      type: 'object',
      required: ['enabled', 'exportConfigured'],
      additionalProperties: false,
    });
    expect(jsonObject(telemetry?.properties)).not.toHaveProperty('delivered');
  });

  it('keeps the committed openapi artifact in sync with the projection', () => {
    const artifact = JSON.parse(
      readFileSync(new URL('../openapi/app-api.openapi.json', import.meta.url), 'utf8')
    );

    expect(artifact).toEqual(createAppOpenApiDocument());
  });

  it('validates the openapi projection against the official OpenAPI 3.1 schema', async () => {
    const schema = JSON.parse(
      readFileSync(new URL('../openapi/oas-3.1-schema-2022-10-07.json', import.meta.url), 'utf8')
    );

    await expect(validateAppOpenApiDocument(createAppOpenApiDocument(), schema)).resolves.toEqual(
      []
    );
  });
});

/**
 * Narrows one unknown JSON value to a non-array object.
 *
 * @param value Candidate JSON value.
 * @returns Object value, or null for primitives, arrays, and null.
 */
function jsonObject(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

/** Knowledge bindings preserve exact schemas through definition derivation after legacy descriptors are removed. */
describe('Knowledge OpenAPI derivation', () => {
  it('projects every retained Knowledge input and output with no old operation descriptor', () => {
    const document = createAppOpenApiDocument();
    const definitions = {
      ...KNOWLEDGE_OPERATION_DEFINITIONS,
      ...KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
    };
    expect(Object.keys(definitions)).toHaveLength(25);
    for (const id of [
      'knowledge.observation.list',
      'knowledge.observation.record',
      'knowledge.claim.list',
      'knowledge.claim.record',
      'knowledge.conflict.list',
      'knowledge.conflict.record',
      'knowledge.conflict.resolve',
    ]) {
      expect(document.paths[operationHttpPath(id)]).toBeUndefined();
      expect(document.components.schemas[`${id}.input`]).toBeUndefined();
      expect(document.components.schemas[`${id}.output`]).toBeUndefined();
    }
    expect(Object.keys(definitions)).toEqual(
      expect.arrayContaining([
        'knowledge.ask',
        'knowledge.tell',
        'knowledge.maintain',
        'knowledge.proposal.read',
        'knowledge.schema.preview',
        'knowledge.schema.apply',
        'knowledge.notebook.history',
        'knowledge.notebook.diff',
        'knowledge.notebook.restore',
        'knowledge.notebook.update',
        'knowledge.notebook.list',
        'knowledge.notebook.create',
        'knowledge.notebook.delete',
      ])
    );
    for (const [id, definition] of Object.entries(definitions)) {
      const route = document.paths[operationHttpPath(id)] as unknown as {
        post: Record<string, unknown>;
      };
      expect(route.post).toMatchObject({
        operationId: id,
        tags: ['knowledge'],
        requestBody: {
          content: { 'application/json': { schema: { $ref: `#/components/schemas/${id}.input` } } },
        },
        responses: {
          '200': {
            content: {
              'application/json': { schema: { $ref: `#/components/schemas/${id}.output` } },
            },
          },
        },
      });
      const components = document.components.schemas as Record<string, unknown>;
      const expectedInput = z.toJSONSchema(definition.inputSchema);
      // Operation Definition's HTTP projection binds command identity only for mutations.
      if (definition.mutating && 'requestId' in definition.inputSchema.shape) {
        delete expectedInput.properties?.requestId;
        if (expectedInput.required) {
          expectedInput.required = expectedInput.required.filter((name) => name !== 'requestId');
        }
      }
      expect(components[`${id}.input`]).toEqual(expectedInput);
      expect(components[`${id}.output`]).toEqual(z.toJSONSchema(definition.outputSchema));
    }
    expect(Object.keys(document.paths).filter((path) => /\/knowledge(?:\/|$)/.test(path))).toEqual(
      []
    );
  });
});

describe('automation, scheduler and recovery OpenAPI projection', () => {
  it('derives nine exact contracts and bodyless deletion without former bindings', () => {
    const document = createAppOpenApiDocument();
    for (const [id, status] of [
      ['automation.list', '200'],
      ['automation.create', '201'],
      ['automation.update', '200'],
      ['automation.delete', '204'],
      ['recovery.worker-list', '200'],
      ['recovery.checkpoint-retry', '200'],
      ['scheduler.list', '200'],
      ['scheduler.retry', '200'],
      ['scheduler.cancel', '200'],
    ] as const) {
      const operation = document.paths[`/api/app/operations/${id}`].post;
      expect(operation.operationId).toBe(id);
      expect(operation.requestBody.content['application/json'].schema).toEqual({
        $ref: `#/components/schemas/${id}.input`,
      });
      const response = operation.responses[status];
      if (status === '204') expect(response).not.toHaveProperty('content');
      else
        expect(response).toMatchObject({
          content: {
            'application/json': { schema: { $ref: `#/components/schemas/${id}.output` } },
          },
        });
    }
    for (const path of [
      '/api/app/automations',
      '/api/app/automations/{automationId}',
      '/api/app/recovery/interrupted-workers',
      '/api/app/workspaces/{workspaceId}/scheduler/admissions',
      '/api/app/workspaces/{workspaceId}/scheduler/admissions/{queueEntryId}/retry',
      '/api/app/workspaces/{workspaceId}/scheduler/admissions/{queueEntryId}/cancel',
      '/api/app/workspaces/{workspaceId}/threads/{threadId}/recovery/interrupted-worker/{turnId}/retry',
    ])
      expect(document.paths).not.toHaveProperty(path);
  });
});

/** Accepts the existing unknown-operation or unregistered-route response. */
function retiredOrdinaryImport(
  status: number,
  body: string
): {
  readonly retired: boolean;
  readonly status: number;
  readonly body: string;
} {
  let code = '';
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    code = typeof parsed.code === 'string' ? parsed.code : '';
  } catch {
    code = '';
  }
  const unknownOperation =
    status === 400 && code === 'unsupported_operation' && body.includes('Unknown operation.');
  const notFound =
    (status === 404 && body === '404 Not Found') || (status === 404 && code === 'not_found');
  return { retired: unknownOperation || notFound, status, body: body.slice(0, 240) };
}

describe('ordinary portable import removal', () => {
  it('refuses JSON import and a valid archive import without creating a Workspace', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-import-removal-'));
    const coreDb = createTestCoreDb(dataRoot);
    const userId = ensureLocalUser(coreDb);
    try {
      const store = new FsStore({ dataRoot });
      const workspace = await store.createWorkspace('Private export for removed import');
      recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
      await store.createThread(workspace.id, 'Private history', undefined, 'conversation', {
        visibility: 'private',
        privateOwnerUserId: userId,
      });
      // Local mode's canonical user is the current deployment administrator.
      const app = createApp({ coreDb, dataRoot, store });
      const exported = await app.request('/api/app/operations/workspace.export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: workspace.id }),
      });
      expect(exported.status, await exported.clone().text()).toBe(200);
      const { exportId } = (await exported.json()) as { exportId: string };
      const downloaded = await app.request(
        `/api/app/workspaces/${workspace.id}/exports/${exportId}/archive`
      );
      expect(downloaded.status, await downloaded.clone().text()).toBe(200);
      const bytes = await downloaded.arrayBuffer();
      expect(bytes.byteLength).toBeGreaterThan(0);
      const beforeWorkspaces = store
        .listWorkspaces()
        .map((item) => item.id)
        .sort();
      const beforeRegistry = listActiveWorkspaceIds(coreDb);
      const json = await app.request('/api/app/operations/workspace.import', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-request-id': randomUUID(),
        },
        body: JSON.stringify({ sourceWorkspaceId: workspace.id, exportId }),
      });
      const jsonText = await json.text();
      const archived = await app.request('/api/app/workspace-archives/import', {
        method: 'POST',
        headers: {
          'content-type':
            downloaded.headers.get('content-type') ??
            'application/vnd.openkit.workspace-export+tar.zstd',
          'x-openkit-request-id': randomUUID(),
        },
        body: bytes,
      });
      const archiveText = await archived.text();
      expect({
        json: retiredOrdinaryImport(json.status, jsonText),
        archive: retiredOrdinaryImport(archived.status, archiveText),
        workspaceIds: store
          .listWorkspaces()
          .map((item) => item.id)
          .sort(),
        registryIds: listActiveWorkspaceIds(coreDb),
      }).toMatchObject({
        json: { retired: true },
        archive: { retired: true },
        workspaceIds: beforeWorkspaces,
        registryIds: beforeRegistry,
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});

it('omits support bindings and prevents parallel JSON archive operations', () => {
  const document = createAppOpenApiDocument();
  for (const path of [
    '/api/meta',
    '/health',
    '/api/health',
    '/api/diagnostics',
    '/api/openapi.json',
  ])
    expect(document.paths).not.toHaveProperty(path);
  for (const id of [
    'workspace.archive-download',
    'workspace.archive-import-dry-run',
    'workspace.archive-import',
  ])
    expect(document.paths).not.toHaveProperty(`/api/app/operations/${id}`);
});

// F5 adds metadata without exposing native operations as HTTP routes.
it('projects API and native stability without adding native routes', () => {
  const document = createAppOpenApiDocument();
  expect(document['x-openkit-operation-stability']['policy.write']).toBe('release-coupled');
  expect(document['x-openkit-operation-stability']['mcp.call-tool']).toBe('release-coupled');
  expect(
    document.paths['/api/app/operations/storage.layout-report'].post['x-openkit-stability']
  ).toBe('release-coupled');
  expect(document.paths).not.toHaveProperty('/api/app/operations/policy.write');
  expect(document.paths).not.toHaveProperty('/api/app/operations/mcp.call-tool');
});
