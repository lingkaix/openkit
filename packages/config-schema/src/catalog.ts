import { z } from 'zod';

import { AuthoredAgentConfigSchema } from './agent.js';
import { GatewayConfigSchema } from './gateway.js';
import { InternalRoleProfilesConfigWriteSchema } from './internal-role.js';
import { WorkspaceMcpServerCatalogSchema } from './mcp-catalog.js';
import { ModelCatalogSchema } from './model-catalog.js';
import { ModelPresetsConfigSchema } from './model-presets.js';
import type { ConfigCatalogKind } from './policy.js';
import { AuthoredProviderProfileSchema } from './provider.js';
import { OpenKitConfigSchema } from './server.js';
import { WorkspaceDataSourceCatalogSchema } from './source-catalog.js';
import { UserConfigSchema } from './user.js';
import { WorkspaceConfigSchema } from './workspace.js';

/**
 * JSON Schema catalog entry.
 */
export interface ConfigSchemaCatalogEntry {
  /** Config kind represented by this entry. */
  kind: ConfigCatalogKind;
  /** User-visible schema title. */
  title: string;
  /** JSON Schema document generated from the package-owned Zod schema. */
  schema: Record<string, unknown>;
}

/**
 * Returns JSON Schema catalog entries for editor hints.
 *
 * @returns JSON Schema catalog entries.
 */
export function getConfigSchemaCatalog(): ConfigSchemaCatalogEntry[] {
  return [
    {
      kind: 'model-catalog',
      title: 'OpenKit model extension catalog',
      schema: z.toJSONSchema(ModelCatalogSchema) as Record<string, unknown>,
    },
    {
      kind: 'model-preset',
      title: 'OpenKit default model presets',
      schema: z.toJSONSchema(ModelPresetsConfigSchema) as Record<string, unknown>,
    },
    {
      kind: 'server',
      title: 'OpenKit server config',
      schema: z.toJSONSchema(OpenKitConfigSchema) as Record<string, unknown>,
    },
    {
      kind: 'provider',
      title: 'OpenKit provider profile',
      schema: z.toJSONSchema(AuthoredProviderProfileSchema) as Record<string, unknown>,
    },
    {
      kind: 'gateway',
      title: 'OpenKit Gateway config',
      schema: z.toJSONSchema(GatewayConfigSchema) as Record<string, unknown>,
    },
    {
      kind: 'internal-role',
      title: 'OpenKit internal-role profiles',
      schema: z.toJSONSchema(InternalRoleProfilesConfigWriteSchema) as Record<string, unknown>,
    },
    {
      kind: 'agent',
      title: 'OpenKit agent config',
      schema: z.toJSONSchema(AuthoredAgentConfigSchema) as Record<string, unknown>,
    },
    {
      kind: 'workspace',
      title: 'OpenKit workspace config',
      schema: z.toJSONSchema(WorkspaceConfigSchema) as Record<string, unknown>,
    },
    {
      kind: 'data-source',
      title: 'OpenKit workspace data source catalog',
      schema: z.toJSONSchema(WorkspaceDataSourceCatalogSchema) as Record<string, unknown>,
    },
    {
      kind: 'mcp-server',
      title: 'OpenKit workspace MCP server catalog',
      schema: z.toJSONSchema(WorkspaceMcpServerCatalogSchema) as Record<string, unknown>,
    },
    {
      kind: 'user',
      title: 'OpenKit User preference config',
      schema: z.toJSONSchema(UserConfigSchema) as Record<string, unknown>,
    },
  ];
}
