import { VaultGrantIdSchema } from '@openkit/protocol';
import { z } from 'zod';

const MCP_SLOT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SDK_MANAGED_HTTP_HEADERS = new Set(['accept', 'content-type']);

/** Canonical MCP tool name selected by Workspace policy. */
export const WorkspaceMcpToolNameSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value === value.trim(), 'MCP tool names must not have outer whitespace.');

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
    slot: z.string().regex(MCP_SLOT_ID),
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
