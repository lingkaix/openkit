import { describe, expect, it } from 'vitest';
import { ConnectorCatalogSchema, ConnectorConnectionSchema } from './action-declaration.js';
import { SupplyCatalogConfigV2Schema } from './config-kinds.js';
import { parseWorkspaceMcpServerCatalog, WorkspaceMcpServerCatalogSchema } from './mcp-catalog.js';
import {
  ActionMcpGrantTargetSchema,
  isKnownMcpPersonActionEffect,
  MCP_PERSON_ACTION_MAX_TOOLS,
  MCP_PERSON_ACTION_TOOLS_MAX_BYTES,
  McpPersonActionsSchema,
} from './mcp-credentials.js';
import {
  McpBindingRecordSchema,
  ResourceCatalogDocumentReaderSchema,
  ResourceCatalogDocumentViewSchema,
} from './resource-catalog.js';

const WORKSPACE_ID = 'ws_019af584-1234-7abc-8123-456789abcdef';
const GRANT_A = 'grant_019af584-1234-7abc-8123-456789abcde1';
const GRANT_B = 'grant_019af584-1234-7abc-8123-456789abcde2';

const sampleTool = (name = 'search_issues', effect: 'read' | 'write' = 'read') => ({
  name,
  effect,
  definition: {
    name,
    description: `Run ${name}`,
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
});

const baseCatalog = (bindingOverrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1 as const,
  scope: 'workspace' as const,
  revision: 1,
  skills: { entries: [], versions: [], pins: [], candidates: [] },
  plugins: { entries: [], versions: [], installations: [] },
  lightApps: { entries: [], versions: [], pins: [] },
  mcp: {
    entries: [
      {
        id: 'linear',
        displayName: 'Linear',
        availability: 'available' as const,
        currentVersionDigest: null,
      },
    ],
    versions: [],
    bindings: [
      {
        entryId: 'linear',
        packageDataKey: 'linear',
        enabled: true,
        allowedTools: ['search_issues'],
        credentialBindings: [],
        schemaPolicy: 'pinned' as const,
        pinnedSchemaSnapshotId: null,
        revision: 1,
        timeoutMs: 60_000,
        ...(bindingOverrides as { personActions?: unknown }),
      },
    ],
    disabledServerIds: [],
  },
});

describe('external Actions stored catalog formats', () => {
  it('requires explicit effect on every personActions tool with no default', () => {
    const missingEffect = {
      tools: [
        {
          name: 'search_issues',
          definition: { name: 'search_issues', inputSchema: { type: 'object' } },
        },
      ],
    };
    expect(McpPersonActionsSchema.safeParse(missingEffect).success).toBe(false);
    expect(
      McpPersonActionsSchema.safeParse({ tools: [sampleTool('search_issues', 'read')] }).success
    ).toBe(true);
    expect(
      McpPersonActionsSchema.safeParse({ tools: [sampleTool('search_issues', 'write')] }).success
    ).toBe(true);
  });

  it('enforces tool count, serialized byte limit, duplicate checks, and raw-secret refusal', () => {
    const tooMany = Array.from({ length: MCP_PERSON_ACTION_MAX_TOOLS + 1 }, (_, i) =>
      sampleTool(`tool_${i}`, 'read')
    );
    expect(McpPersonActionsSchema.safeParse({ tools: tooMany }).success).toBe(false);

    const exactLimit = Array.from({ length: MCP_PERSON_ACTION_MAX_TOOLS }, (_, i) =>
      sampleTool(`tool_${i}`, 'read')
    );
    expect(McpPersonActionsSchema.safeParse({ tools: exactLimit }).success).toBe(true);

    const oversized = {
      tools: [
        {
          name: 'big_tool',
          effect: 'read' as const,
          definition: {
            name: 'big_tool',
            description: 'x'.repeat(MCP_PERSON_ACTION_TOOLS_MAX_BYTES),
            inputSchema: { type: 'object' },
          },
        },
      ],
    };
    expect(McpPersonActionsSchema.safeParse(oversized).success).toBe(false);

    const duplicate = { tools: [sampleTool('dup', 'read'), sampleTool('dup', 'write')] };
    expect(McpPersonActionsSchema.safeParse(duplicate).success).toBe(false);

    const rawSecretCatalog = baseCatalog({
      personActions: {
        tools: [
          {
            name: 'search_issues',
            effect: 'read',
            definition: {
              name: 'search_issues',
              description: 'Uses ghp_canary',
              inputSchema: { type: 'object' },
            },
          },
        ],
      },
    });
    expect(ResourceCatalogDocumentReaderSchema.safeParse(rawSecretCatalog).success).toBe(false);
  });

  it('keeps stored catalogs readable when personActions references a tool no longer in allowedTools', () => {
    const driftedCatalog = baseCatalog({
      allowedTools: ['other_tool'],
      personActions: {
        tools: [sampleTool('search_issues', 'read')],
        credentialBindings: [
          {
            slot: 'api-token',
            vaultGrantId: GRANT_A,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
      },
    });
    const parsed = ResourceCatalogDocumentReaderSchema.parse(driftedCatalog);
    expect(parsed.mcp.bindings[0]?.personActions?.tools[0]?.name).toBe('search_issues');
  });

  it('keeps stored catalogs readable on unknown additive fields, oversized lists, duplicates, and unknown effects while write schemas stay strict', () => {
    const withAdditive = baseCatalog({
      personActions: {
        futureSection: 'kept-on-read',
        tools: [
          {
            ...sampleTool('search_issues', 'read'),
            futureToolNote: 'kept-tool-note',
            definition: {
              ...sampleTool('search_issues', 'read').definition,
              futureDefMeta: true,
            },
          },
        ],
        credentialBindings: [
          {
            slot: 'api-token',
            vaultGrantId: GRANT_A,
            sink: { kind: 'header', name: 'Authorization', futureSinkMeta: 1 },
            presentation: 'bearer',
            futureBindingMeta: 'kept-binding',
          },
        ],
      },
    });
    expect(McpBindingRecordSchema.safeParse(withAdditive.mcp.bindings[0]).success).toBe(false);
    const retainedAdditive = ResourceCatalogDocumentReaderSchema.parse(withAdditive);
    const retainedPersonActions = retainedAdditive.mcp.bindings[0]?.personActions as
      | Record<string, unknown>
      | undefined;
    expect(retainedPersonActions?.futureSection).toBe('kept-on-read');
    const retainedTool = retainedAdditive.mcp.bindings[0]?.personActions?.tools[0] as
      | Record<string, unknown>
      | undefined;
    expect(retainedTool?.futureToolNote).toBe('kept-tool-note');
    const retainedDef = retainedAdditive.mcp.bindings[0]?.personActions?.tools[0]?.definition as
      | Record<string, unknown>
      | undefined;
    expect(retainedDef?.futureDefMeta).toBe(true);
    const viewedAdditive = ResourceCatalogDocumentViewSchema.parse(retainedAdditive);
    expect(
      Object.hasOwn(viewedAdditive.mcp.bindings[0]?.personActions as object, 'futureSection')
    ).toBe(false);

    const oversizedAndDuplicate = baseCatalog({
      personActions: {
        tools: [
          ...Array.from({ length: MCP_PERSON_ACTION_MAX_TOOLS + 1 }, (_, i) =>
            sampleTool(`tool_${i}`, 'read')
          ),
          sampleTool('tool_0', 'write'),
          {
            name: 'big_tool',
            effect: 'read',
            definition: {
              name: 'big_tool',
              description: 'x'.repeat(MCP_PERSON_ACTION_TOOLS_MAX_BYTES),
              inputSchema: { type: 'object' },
            },
          },
        ],
      },
    });
    expect(
      McpPersonActionsSchema.safeParse(oversizedAndDuplicate.mcp.bindings[0]?.personActions).success
    ).toBe(false);
    const retainedOversized = ResourceCatalogDocumentReaderSchema.parse(oversizedAndDuplicate);
    expect(retainedOversized.mcp.bindings[0]?.personActions?.tools.length).toBe(
      MCP_PERSON_ACTION_MAX_TOOLS + 3
    );
    expect(ResourceCatalogDocumentViewSchema.safeParse(retainedOversized).success).toBe(true);

    const withUnknownEffect = baseCatalog({
      personActions: {
        tools: [
          sampleTool('search_issues', 'read'),
          {
            name: 'future_tool',
            effect: 'future_authority',
            definition: { name: 'future_tool', inputSchema: { type: 'object' } },
          },
        ],
      },
    });
    expect(
      McpPersonActionsSchema.safeParse(withUnknownEffect.mcp.bindings[0]?.personActions).success
    ).toBe(false);
    const retainedUnknown = ResourceCatalogDocumentReaderSchema.parse(withUnknownEffect);
    expect(ResourceCatalogDocumentViewSchema.safeParse(retainedUnknown).success).toBe(true);
    const tools = retainedUnknown.mcp.bindings[0]?.personActions?.tools ?? [];
    expect(tools.map((tool) => isKnownMcpPersonActionEffect(tool.effect))).toEqual([true, false]);

    // Exact name/definition mismatch still fails closed on read.
    const mismatchedDefinition = baseCatalog({
      personActions: {
        tools: [
          {
            name: 'search_issues',
            effect: 'read',
            definition: { name: 'other_name', inputSchema: { type: 'object' } },
          },
        ],
      },
    });
    expect(ResourceCatalogDocumentReaderSchema.safeParse(mismatchedDefinition).success).toBe(false);
  });

  it('documents older-reader behavior: binding reader passthrough preserves unknown members while view strips them', () => {
    const withUnknownFutureField = baseCatalog({ futureMetadata: { note: 'kept-by-reader' } });
    const retained = ResourceCatalogDocumentReaderSchema.parse(withUnknownFutureField);
    expect((retained.mcp.bindings[0] as Record<string, unknown>).futureMetadata).toEqual({
      note: 'kept-by-reader',
    });
    const projected = ResourceCatalogDocumentViewSchema.parse(retained);
    expect(Object.hasOwn(projected.mcp.bindings[0]!, 'futureMetadata')).toBe(false);
    expect(McpBindingRecordSchema.safeParse(withUnknownFutureField.mcp.bindings[0]).success).toBe(
      false
    );
  });

  it('validates http-openapi ConnectorConnectionSchema and refuses stored catalogs with the removed http kind by entry ID', () => {
    const validConnection = {
      kind: 'http-openapi' as const,
      connectionId: 'ledger-main',
      endpoint: 'https://ledger.example.invalid/api',
      accountId: 'acct-primary',
      connectionValues: {},
      workspaceIds: [WORKSPACE_ID],
      audiences: { people: true, workers: true },
      grants: { people: { secret: GRANT_A }, workers: { secret: GRANT_B } },
    };
    expect(ConnectorConnectionSchema.parse(validConnection).endpoint).toBe(
      'https://ledger.example.invalid/api'
    );
    expect(
      ConnectorConnectionSchema.safeParse({
        ...validConnection,
        grants: { people: { secret: GRANT_A }, workers: { secret: GRANT_A } },
      }).success
    ).toBe(false);

    const legacyCatalog = {
      entries: [
        {
          id: 'old-billing',
          removed: false,
          currentDigest: `sha256:${'a'.repeat(64)}`,
          binding: {
            revision: 1,
            enabled: true,
            connection: {
              connectionId: 'old-billing',
              workspaceIds: [WORKSPACE_ID],
            },
          },
        },
      ],
      versions: [
        {
          entryId: 'old-billing',
          digest: `sha256:${'a'.repeat(64)}`,
          createdAt: '2026-12-28T00:00:00.000Z',
          declaration: {
            kind: 'http',
            authentication: 'custom',
            actions: [],
          },
        },
      ],
    };
    const directResult = ConnectorCatalogSchema.safeParse(legacyCatalog);
    expect(directResult.success).toBe(false);
    if (!directResult.success) {
      expect(directResult.error.issues.some((issue) => issue.message.includes('old-billing'))).toBe(
        true
      );
      expect(
        directResult.error.issues.some((issue) => issue.message.includes('removed "http"'))
      ).toBe(true);
    }

    const readerResult = ResourceCatalogDocumentReaderSchema.safeParse({
      ...baseCatalog(),
      connectors: legacyCatalog,
    });
    expect(readerResult.success).toBe(false);
    if (!readerResult.success) {
      expect(readerResult.error.issues.some((issue) => issue.message.includes('old-billing'))).toBe(
        true
      );
    }
  });

  it('refuses retired local-process stdio MCP entries on read, write, and stopped upgrade naming the setting and removal step without disclosing command arguments', () => {
    const retiredCommand = 'node';
    const retiredArg = 'secret-local-server.js';
    const retiredStdioVersion = {
      createdAt: '2026-12-28T00:00:00.000Z',
      declaration: {
        kind: 'stdio',
        command: retiredCommand,
        args: [retiredArg, '--offline'],
      },
      digest: `sha256:${'b'.repeat(64)}`,
      digestFormat: 'openkit-mcp-config-v1' as const,
      entryId: 'retired-echo',
      packageRootDigest: null,
      pluginVersionDigest: null,
      provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
      publisherLabel: null,
    };

    for (const [label, result] of [
      [
        'catalog-reader',
        ResourceCatalogDocumentReaderSchema.safeParse({
          ...baseCatalog(),
          mcp: {
            ...baseCatalog().mcp,
            versions: [retiredStdioVersion],
          },
        }),
      ],
      [
        'supply-v2-upgrade',
        SupplyCatalogConfigV2Schema.safeParse({
          schemaVersion: 2,
          scope: 'workspace',
          skills: { entries: [], versions: [], pins: [] },
          mcp: {
            entries: [
              {
                availability: 'available',
                currentVersionDigest: retiredStdioVersion.digest,
                displayName: 'Retired Echo',
                id: 'retired-echo',
              },
            ],
            versions: [retiredStdioVersion],
            bindings: [],
            disabledServerIds: [],
          },
          plugins: { entries: [], versions: [], installations: [] },
          connectors: { entries: [], versions: [] },
          lightApps: { entries: [], versions: [], pins: [] },
        }),
      ],
      [
        'workspace-mcp-catalog',
        WorkspaceMcpServerCatalogSchema.safeParse({
          schemaVersion: 1,
          servers: [
            {
              id: 'retired-echo',
              enabled: false,
              allowedTools: ['echo'],
              schemaPolicy: 'tracking',
              transport: { kind: 'stdio', command: retiredCommand, args: [retiredArg] },
            },
          ],
        }),
      ],
    ] as const) {
      expect(result.success, label).toBe(false);
      if (!result.success) {
        const joined = result.error.issues.map((issue) => issue.message).join('\n');
        expect(joined, label).toContain('retired-echo');
        expect(joined, label).toContain('stdio');
        expect(joined, label).toMatch(/remove/i);
        expect(joined, label).not.toContain(retiredArg);
        expect(joined, label).not.toContain('--offline');
      }
    }

    expect(() =>
      parseWorkspaceMcpServerCatalog({
        schemaVersion: 1,
        servers: [
          {
            id: 'retired-echo',
            enabled: false,
            allowedTools: ['echo'],
            schemaPolicy: 'tracking',
            transport: { kind: 'stdio', command: retiredCommand, args: [retiredArg] },
          },
        ],
      })
    ).toThrow(/stdio.*retired-echo.*remove/i);
  });

  it('validates exact ActionMcpGrantTargetSchema destination fields', () => {
    expect(
      ActionMcpGrantTargetSchema.safeParse({
        serverId: 'linear',
        endpoint: 'https://mcp.example.com/v1',
        slot: 'api-token',
      }).success
    ).toBe(true);
    expect(
      ActionMcpGrantTargetSchema.safeParse({
        serverId: 'linear',
        endpoint: 'https://mcp.example.com/v1#frag',
        slot: 'api-token',
      }).success
    ).toBe(false);
  });
});
