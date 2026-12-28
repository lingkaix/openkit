import { PolicyDocumentV1Schema } from '@openkit/protocol';
import { z } from 'zod';

import { AuthoredAgentConfigSchema } from './agent.js';
import type { ConfigKindId } from './config-identity.js';
import {
  AgentConfigV2Schema,
  GatewayConfigV1Schema,
  InternalRolesConfigV1WriteSchema,
  LocalAiBackendConfigV1Schema,
  ModelCatalogConfigV1Schema,
  ModelPresetsConfigV1Schema,
  ProviderConfigV2Schema,
  ServerRuntimeConfigV1Schema,
  SubscriptionAccountConfigV1Schema,
  SupplyCatalogConfigV2Schema,
  UserPreferencesConfigV1Schema,
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from './config-kinds.js';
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

/**
 * Standing S2 JSON Schema catalog entry keyed by registered `ConfigKindId`.
 */
export interface StandingConfigSchemaCatalogEntry {
  /** Registered standing configuration kind identifier. */
  kind: ConfigKindId;
  /** User-visible schema title. */
  title: string;
  /** JSON Schema document generated from the current S2 owner Zod schema. */
  schema: Record<string, unknown>;
}

/**
 * Returns JSON Schema catalog entries for every registered standing configuration kind.
 * Uses current S2 owner schemas with no legacy file kinds or secret values.
 */
export function getStandingConfigSchemaCatalog(): StandingConfigSchemaCatalogEntry[] {
  return [
    {
      kind: 'policy',
      title: 'OpenKit Policy document',
      schema: z.toJSONSchema(PolicyDocumentV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'server.runtime',
      title: 'OpenKit server runtime config',
      schema: z.toJSONSchema(ServerRuntimeConfigV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'gateway',
      title: 'OpenKit Gateway config',
      schema: z.toJSONSchema(GatewayConfigV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'model-presets',
      title: 'OpenKit default model presets',
      schema: z.toJSONSchema(ModelPresetsConfigV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'model-catalog',
      title: 'OpenKit model extension catalog',
      schema: z.toJSONSchema(ModelCatalogConfigV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'provider',
      title: 'OpenKit provider profile',
      schema: z.toJSONSchema(ProviderConfigV2Schema) as Record<string, unknown>,
    },
    {
      kind: 'subscription',
      title: 'OpenKit provider subscription account',
      schema: z.toJSONSchema(SubscriptionAccountConfigV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'local-ai',
      title: 'OpenKit local AI backend config',
      schema: z.toJSONSchema(LocalAiBackendConfigV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'agent',
      title: 'OpenKit agent config',
      schema: z.toJSONSchema(AgentConfigV2Schema) as Record<string, unknown>,
    },
    {
      kind: 'internal-roles',
      title: 'OpenKit internal-role profiles',
      schema: z.toJSONSchema(InternalRolesConfigV1WriteSchema) as Record<string, unknown>,
    },
    {
      kind: 'workspace.settings',
      title: 'OpenKit workspace settings',
      schema: z.toJSONSchema(WorkspaceSettingsConfigV2Schema) as Record<string, unknown>,
    },
    {
      kind: 'workspace.data-sources',
      title: 'OpenKit workspace data sources',
      schema: z.toJSONSchema(WorkspaceDataSourcesConfigV2Schema) as Record<string, unknown>,
    },
    {
      kind: 'user.preferences',
      title: 'OpenKit user preferences',
      schema: z.toJSONSchema(UserPreferencesConfigV1Schema) as Record<string, unknown>,
    },
    {
      kind: 'supply.catalog',
      title: 'OpenKit supply catalog',
      schema: z.toJSONSchema(SupplyCatalogConfigV2Schema) as Record<string, unknown>,
    },
  ];
}
