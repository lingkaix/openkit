import { createHash } from 'node:crypto';
import { canonicalJsonText } from '@openkit/protocol';
import { z } from 'zod';
import { McpPluginMemberLineageSchema } from './agent-environment.js';
import {
  McpHttpEndpointSchema,
  WorkspaceMcpCredentialBindingSchema,
  WorkspaceMcpServerIdSchema,
  WorkspaceMcpToolNameSchema,
} from './mcp-credentials.js';

export {
  type ActionMcpGrantTarget,
  ActionMcpGrantTargetSchema,
  isBoundedMcpJsonSchema,
  isKnownMcpPersonActionEffect,
  MCP_PERSON_ACTION_MAX_TOOLS,
  MCP_PERSON_ACTION_TOOLS_MAX_BYTES,
  type McpPersonActionEffect,
  McpPersonActionEffectSchema,
  type McpPersonActions,
  type McpPersonActionsReader,
  McpPersonActionsReaderSchema,
  McpPersonActionsSchema,
  McpPersonActionsViewSchema,
  type McpPersonActionTool,
  type McpPersonActionToolReader,
  McpPersonActionToolReaderSchema,
  McpPersonActionToolSchema,
  McpPersonActionToolViewSchema,
  WorkspaceMcpCredentialBindingSchema,
  WorkspaceMcpCredentialSinkSchema,
  WorkspaceMcpHttpCredentialBindingSchema,
  WorkspaceMcpServerIdSchema,
  WorkspaceMcpSlotIdSchema,
  WorkspaceMcpToolNameSchema,
} from './mcp-credentials.js';

const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;
const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const RAW_SECRET =
  /(^|[^A-Za-z0-9_])(sk-[A-Za-z0-9_-]+|hf_[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_-]+|okt_[A-Za-z0-9_-]+)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Refuses retired local-process (stdio) MCP transport with a diagnostic naming the setting and removal step (A-SUP-22). */
const WorkspaceMcpHttpTransportBaseSchema = z
  .object({
    kind: z.literal('http'),
    endpoint: McpHttpEndpointSchema,
    headers: z.record(z.string().regex(HTTP_HEADER_NAME), z.string()).default({}),
  })
  .strict();

/** NanoCore-connected Streamable HTTP MCP transport. */
export const WorkspaceMcpHttpTransportSchema = z.preprocess((value, ctx) => {
  if (isRecord(value) && value.kind === 'stdio') {
    ctx.addIssue({
      code: 'custom',
      path: ['kind'],
      message:
        'Retired local-process (stdio) MCP server transport is no longer supported (A-SUP-22); remove this stdio entry and configure an HTTP MCP server instead.',
    });
    return z.NEVER;
  }
  return value;
}, WorkspaceMcpHttpTransportBaseSchema);

const WorkspaceMcpServerBaseSchema = z
  .object({
    id: WorkspaceMcpServerIdSchema,
    scope: z.literal('server').optional(),
    enabled: z.boolean(),
    transport: WorkspaceMcpHttpTransportSchema,
    credentialBindings: z.array(WorkspaceMcpCredentialBindingSchema).default([]),
    allowedTools: z.array(WorkspaceMcpToolNameSchema).min(1),
    timeoutMs: z.number().int().positive().max(2_147_483_647).default(60_000),
    schemaPolicy: z.enum(['pinned', 'tracking']),
    pinnedSchemaSnapshotId: z.string().min(1).nullable().default(null),
    packageRootDigest: z.string().regex(SHA256_DIGEST).nullable().default(null),
    componentVersionDigest: z.string().regex(SHA256_DIGEST).optional(),
    bindingRevision: z.number().int().nonnegative().optional(),
    lineage: McpPluginMemberLineageSchema.optional(),
  })
  .strict()
  .superRefine((server, context) => {
    if (
      server.credentialBindings.length > 0 &&
      new URL(server.transport.endpoint).protocol === 'http:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(new URL(server.transport.endpoint).hostname)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Credential-bearing remote MCP endpoints must use HTTPS.',
        path: ['transport', 'endpoint'],
      });
    }
    addDuplicateIssues(server.allowedTools, context, ['allowedTools']);
    addDuplicateIssues(
      server.credentialBindings.map((binding) => binding.slot),
      context,
      ['credentialBindings']
    );
    addDuplicateIssues(
      server.credentialBindings.map((binding) =>
        binding.sink.kind === 'header'
          ? `header:${binding.sink.name.toLowerCase()}`
          : `${binding.sink.kind}:${binding.sink.name}`
      ),
      context,
      ['credentialBindings']
    );

    if (containsRawSecret(server)) {
      context.addIssue({
        code: 'custom',
        message: 'Workspace MCP catalogs must not contain raw-secret-shaped strings.',
      });
    }
  });

/** Workspace-owned MCP server entry, including optional plugin package-root identity. */
export const WorkspaceMcpServerSchema = z.preprocess((value, ctx) => {
  if (isRecord(value) && isRecord(value.transport) && value.transport.kind === 'stdio') {
    const id = typeof value.id === 'string' && value.id.length > 0 ? value.id : 'unknown';
    ctx.addIssue({
      code: 'custom',
      path: ['transport', 'kind'],
      message: `Retired local-process (stdio) MCP server "${id}" is no longer supported (A-SUP-22); remove this stdio entry and configure an HTTP MCP server instead.`,
    });
    return z.NEVER;
  }
  return value;
}, WorkspaceMcpServerBaseSchema);

/** Workspace-owned MCP server catalog. */
export const WorkspaceMcpServerCatalogSchema = z
  .object({
    schemaVersion: z.literal(1),
    servers: z.array(WorkspaceMcpServerSchema).default([]),
  })
  .strict()
  .superRefine((catalog, context) => {
    addDuplicateIssues(
      catalog.servers.map((server) => server.id),
      context,
      ['servers']
    );
  });

/** Digest format for immutable MCP configuration versions. */
export const OPENKIT_MCP_CONFIG_DIGEST_FORMAT = 'openkit-mcp-config-v1' as const;

/**
 * Digests one validated MCP declaration plus optional package-root digest.
 *
 * @param declaration Non-secret validated transport declaration.
 * @param packageRootDigest Exact plugin root digest, or null.
 * @returns `sha256:` configuration digest.
 */
export function digestMcpConfig(declaration: unknown, packageRootDigest: string | null): string {
  return `sha256:${createHash('sha256')
    .update(Buffer.from(OPENKIT_MCP_CONFIG_DIGEST_FORMAT, 'ascii'))
    .update(Buffer.from([0]))
    .update(Buffer.from(canonicalJsonText({ declaration, packageRootDigest }), 'utf8'))
    .digest('hex')}`;
}

/** Parsed Workspace MCP server entry. */
export type WorkspaceMcpServer = z.infer<typeof WorkspaceMcpServerSchema>;
/** Parsed Workspace MCP server catalog. */
export type WorkspaceMcpServerCatalog = z.infer<typeof WorkspaceMcpServerCatalogSchema>;
/** Enabled catalog entry with its deterministic configuration digest. */
export type ResolvedWorkspaceMcpServer = WorkspaceMcpServer & { readonly catalogDigest: string };

/** Parses descriptive catalog framing while keeping complete effect-facing server entries exact. */
export function parseWorkspaceMcpServerCatalog(input: unknown): WorkspaceMcpServerCatalog {
  return WorkspaceMcpServerCatalogSchema.strip().parse(input);
}

/** Resolves one enabled MCP server and stamps its stable catalog-entry digest, including transport, binding, and package-root identity. */
export function resolveWorkspaceMcpServer(input: {
  readonly catalog: WorkspaceMcpServerCatalog;
  readonly serverId: string;
}): ResolvedWorkspaceMcpServer {
  const server = input.catalog.servers.find((candidate) => candidate.id === input.serverId);
  if (!server) throw new Error(`Workspace MCP server not found: ${input.serverId}`);
  if (!server.enabled) throw new Error(`Workspace MCP server disabled: ${input.serverId}`);
  const effective = { ...server };
  delete effective.componentVersionDigest;
  delete effective.bindingRevision;
  delete effective.lineage;
  return {
    ...server,
    catalogDigest: `sha256:${createHash('sha256').update(canonicalJsonText(effective)).digest('hex')}`,
  };
}

/** Adds one issue for every duplicate string after its first occurrence. */
function addDuplicateIssues(
  values: readonly string[],
  context: z.RefinementCtx,
  path: Array<string | number>
): void {
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (seen.has(value)) {
      context.addIssue({
        code: 'custom',
        message: `Duplicate value: ${value}.`,
        path: [...path, index],
      });
    }
    seen.add(value);
  }
}

/** Returns true when a catalog subtree contains a recognizable raw credential value. */
export function mcpCatalogContainsRawSecret(value: unknown): boolean {
  if (typeof value === 'string') return RAW_SECRET.test(value);
  if (Array.isArray(value)) return value.some(mcpCatalogContainsRawSecret);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value).some(mcpCatalogContainsRawSecret);
}

/** Returns true when a catalog subtree contains a recognizable raw credential value. */
function containsRawSecret(value: unknown): boolean {
  return mcpCatalogContainsRawSecret(value);
}
