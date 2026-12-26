import { VaultGrantIdSchema } from '@openkit/protocol';
import { z } from 'zod';

const MCP_SERVER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MCP_SLOT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SDK_MANAGED_HTTP_HEADERS = new Set(['accept', 'content-type']);

/** Maximum tools opened to people on one MCP binding. */
export const MCP_PERSON_ACTION_MAX_TOOLS = 64;
/** Maximum total UTF-8 serialized bytes of accepted tool definitions on one MCP binding. */
export const MCP_PERSON_ACTION_TOOLS_MAX_BYTES = 64 * 1024;

/** Canonical Workspace or Server MCP server id. */
export const WorkspaceMcpServerIdSchema = z.string().regex(MCP_SERVER_ID);

/** Canonical MCP credential slot id. */
export const WorkspaceMcpSlotIdSchema = z.string().regex(MCP_SLOT_ID);

/** Canonical MCP tool name selected by Workspace policy. */
export const WorkspaceMcpToolNameSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value === value.trim(), 'MCP tool names must not have outer whitespace.');

/** Explicit authority-bearing effect class for an MCP tool opened to people. Never defaulted. */
export const McpPersonActionEffectSchema = z.enum(['read', 'write']);
export type McpPersonActionEffect = z.infer<typeof McpPersonActionEffectSchema>;

/** Returns whether a stored person-Action tool effect is one of the known authority-bearing effects. */
export function isKnownMcpPersonActionEffect(value: string): value is McpPersonActionEffect {
  return value === 'read' || value === 'write';
}

/** Shared live Tool projection for discovery, preview and retained snapshots. */
export const McpToolDefinitionSchema = z.object({
  name: WorkspaceMcpToolNameSchema,
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
});

/** A name must select exactly one Tool in a discovery result. */
export const McpDiscoveryToolsSchema = z
  .array(McpToolDefinitionSchema)
  .refine(
    (tools) => new Set(tools.map((tool) => tool.name)).size === tools.length,
    'Duplicate MCP tool names.'
  );

/** Bounds recursive JSON Schema traversal before validation or storage. */
function boundedJsonValue(value: unknown, depth = 0, budget = { nodes: 4096 }): boolean {
  if (depth > 24 || --budget.nodes < 0) return false;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every((item) => boundedJsonValue(item, depth + 1, budget));
  return Object.entries(value).every(
    ([key, item]) => key !== '__proto__' && boundedJsonValue(item, depth + 1, budget)
  );
}

/** Checks that a JSON Schema value stays within OpenKit's recursion depth and node budget. */
export function isBoundedMcpJsonSchema(value: unknown): boolean {
  return boundedJsonValue(value);
}

/** Canonical non-secret HTTP endpoint shared by declaration, transport and browser request validation. */
export const McpHttpEndpointSchema = z.url().refine((value) => {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    return false;
  }
  return (
    (endpoint.protocol === 'http:' || endpoint.protocol === 'https:') &&
    endpoint.username === '' &&
    endpoint.password === '' &&
    endpoint.hash === ''
  );
}, 'MCP endpoints must be credential-free HTTP URLs without hash.');

/** Credential destinations for Gateway connections. */
export const WorkspaceMcpHttpCredentialSinkSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('header'),
      name: z
        .string()
        .regex(HTTP_HEADER_NAME)
        .refine(
          (name) => !SDK_MANAGED_HTTP_HEADERS.has(name.toLowerCase()),
          'MCP SDK-owned HTTP headers cannot be credential sinks.'
        ),
    })
    .strict(),
  z.object({ kind: z.literal('query'), name: z.string().min(1).max(128) }).strict(),
]);

/** Retained bindings also describe the original stdio environment slots. */
export const WorkspaceMcpCredentialSinkSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('env'), name: z.string().regex(ENVIRONMENT_NAME) }).strict(),
  ...WorkspaceMcpHttpCredentialSinkSchema.options,
]);

/** One logical Vault grant binding for an MCP transport sink. */
export const WorkspaceMcpCredentialBindingSchema = z
  .object({
    slot: WorkspaceMcpSlotIdSchema,
    vaultGrantId: VaultGrantIdSchema,
    sink: WorkspaceMcpCredentialSinkSchema,
    // Omission preserves retained raw bytes and their effective digest.
    presentation: z.enum(['raw', 'bearer']).optional(),
  })
  .strict()
  .superRefine((binding, context) => {
    if (
      binding.presentation === 'bearer' &&
      (binding.sink.kind !== 'header' || binding.sink.name.toLowerCase() !== 'authorization')
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Bearer presentation requires an Authorization header sink.',
        path: ['presentation'],
      });
    }
  });

/** One HTTP Vault grant binding for a Gateway-connected MCP server. */
export const WorkspaceMcpHttpCredentialBindingSchema =
  WorkspaceMcpCredentialBindingSchema.safeExtend({
    sink: WorkspaceMcpHttpCredentialSinkSchema,
  });

const WorkspaceMcpHttpCredentialSinkReaderSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('header'),
      name: z
        .string()
        .regex(HTTP_HEADER_NAME)
        .refine(
          (name) => !SDK_MANAGED_HTTP_HEADERS.has(name.toLowerCase()),
          'MCP SDK-owned HTTP headers cannot be credential sinks.'
        ),
    })
    .passthrough(),
  z.object({ kind: z.literal('query'), name: z.string().min(1).max(128) }).passthrough(),
]);

const WorkspaceMcpHttpCredentialBindingReaderSchema = z
  .object({
    slot: WorkspaceMcpSlotIdSchema,
    vaultGrantId: VaultGrantIdSchema,
    sink: WorkspaceMcpHttpCredentialSinkReaderSchema,
    presentation: z.enum(['raw', 'bearer']).optional(),
  })
  .passthrough()
  .superRefine((binding, context) => {
    if (
      binding.presentation === 'bearer' &&
      (binding.sink.kind !== 'header' || binding.sink.name.toLowerCase() !== 'authorization')
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Bearer presentation requires an Authorization header sink.',
        path: ['presentation'],
      });
    }
  });

const WorkspaceMcpHttpCredentialSinkViewSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('header'),
      name: z
        .string()
        .regex(HTTP_HEADER_NAME)
        .refine(
          (name) => !SDK_MANAGED_HTTP_HEADERS.has(name.toLowerCase()),
          'MCP SDK-owned HTTP headers cannot be credential sinks.'
        ),
    })
    .strip(),
  z.object({ kind: z.literal('query'), name: z.string().min(1).max(128) }).strip(),
]);

const WorkspaceMcpHttpCredentialBindingViewSchema = z
  .object({
    slot: WorkspaceMcpSlotIdSchema,
    vaultGrantId: VaultGrantIdSchema,
    sink: WorkspaceMcpHttpCredentialSinkViewSchema,
    presentation: z.enum(['raw', 'bearer']).optional(),
  })
  .strip()
  .superRefine((binding, context) => {
    if (
      binding.presentation === 'bearer' &&
      (binding.sink.kind !== 'header' || binding.sink.name.toLowerCase() !== 'authorization')
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Bearer presentation requires an Authorization header sink.',
        path: ['presentation'],
      });
    }
  });

/** One exact MCP tool definition explicitly opened to people with an explicit read or write effect. */
export const McpPersonActionToolSchema = z
  .strictObject({
    name: WorkspaceMcpToolNameSchema,
    effect: McpPersonActionEffectSchema,
    definition: McpToolDefinitionSchema,
  })
  .refine(
    (entry) => entry.definition.name === entry.name,
    'Person action tool name must match its accepted definition name.'
  );
export type McpPersonActionTool = z.infer<typeof McpPersonActionToolSchema>;

/** Stored reader for one person-Action tool entry: preserves additive members and keeps unknown effects readable while runtime fails closed. */
export const McpPersonActionToolReaderSchema = z
  .object({
    name: WorkspaceMcpToolNameSchema,
    effect: z.string().min(1),
    definition: McpToolDefinitionSchema.passthrough(),
  })
  .passthrough()
  .refine(
    (entry) => entry.definition.name === entry.name,
    'Person action tool name must match its accepted definition name.'
  );
export type McpPersonActionToolReader = z.infer<typeof McpPersonActionToolReaderSchema>;

/** Stored view projection for one person-Action tool entry: strips additive members without failing on unknown future effects. */
export const McpPersonActionToolViewSchema = z
  .object({
    name: WorkspaceMcpToolNameSchema,
    effect: z.string().min(1),
    definition: McpToolDefinitionSchema.strip(),
  })
  .strip()
  .refine(
    (entry) => entry.definition.name === entry.name,
    'Person action tool name must match its accepted definition name.'
  );

/** Explicit administrator opening of HTTP MCP tools and separate grants to people through Actions. */
export const McpPersonActionsSchema = z
  .strictObject({
    tools: z.array(McpPersonActionToolSchema).min(1).max(MCP_PERSON_ACTION_MAX_TOOLS),
    credentialBindings: z.array(WorkspaceMcpHttpCredentialBindingSchema).max(16).default([]),
  })
  .superRefine((value, context) => {
    const names = new Set<string>();
    for (const [index, tool] of value.tools.entries()) {
      if (names.has(tool.name)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate person action tool: ${tool.name}.`,
          path: ['tools', index, 'name'],
        });
      }
      names.add(tool.name);
      if (!boundedJsonValue(tool.definition.inputSchema)) {
        context.addIssue({
          code: 'custom',
          message: 'Person action tool inputSchema exceeds nesting or size limits.',
          path: ['tools', index, 'definition', 'inputSchema'],
        });
      }
    }
    const toolsBytes = new TextEncoder().encode(JSON.stringify(value.tools)).byteLength;
    if (toolsBytes > MCP_PERSON_ACTION_TOOLS_MAX_BYTES) {
      context.addIssue({
        code: 'custom',
        message: `Person action tool definitions exceed the ${MCP_PERSON_ACTION_TOOLS_MAX_BYTES} byte limit.`,
        path: ['tools'],
      });
    }
    const slots = new Set<string>();
    const sinks = new Set<string>();
    for (const [index, binding] of value.credentialBindings.entries()) {
      if (slots.has(binding.slot)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate person action credential slot: ${binding.slot}.`,
          path: ['credentialBindings', index, 'slot'],
        });
      }
      slots.add(binding.slot);
      const sinkKey =
        binding.sink.kind === 'header'
          ? `header:${binding.sink.name.toLowerCase()}`
          : `${binding.sink.kind}:${binding.sink.name}`;
      if (sinks.has(sinkKey)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate person action credential sink: ${sinkKey}.`,
          path: ['credentialBindings', index, 'sink'],
        });
      }
      sinks.add(sinkKey);
    }
  });
export type McpPersonActions = z.infer<typeof McpPersonActionsSchema>;

/** Stored reader for `personActions`: preserves unknown additive members (DA-2) with no write-time count, byte, or duplicate limits. */
export const McpPersonActionsReaderSchema = z
  .object({
    tools: z.array(McpPersonActionToolReaderSchema),
    credentialBindings: z.array(WorkspaceMcpHttpCredentialBindingReaderSchema).default([]),
  })
  .passthrough();
export type McpPersonActionsReader = z.infer<typeof McpPersonActionsReaderSchema>;

/** Stored view projection for `personActions`: strips unknown additive members with no write-time count, byte, or duplicate limits. */
export const McpPersonActionsViewSchema = z
  .object({
    tools: z.array(McpPersonActionToolViewSchema),
    credentialBindings: z.array(WorkspaceMcpHttpCredentialBindingViewSchema).default([]),
  })
  .strip();

/** Exact destination target binding a Vault grant to one HTTP MCP server endpoint and slot for person Actions. */
export const ActionMcpGrantTargetSchema = z.strictObject({
  serverId: WorkspaceMcpServerIdSchema,
  endpoint: McpHttpEndpointSchema,
  slot: WorkspaceMcpSlotIdSchema,
});
export type ActionMcpGrantTarget = z.infer<typeof ActionMcpGrantTargetSchema>;
