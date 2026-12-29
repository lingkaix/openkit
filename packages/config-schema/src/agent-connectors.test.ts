import { expect, it } from 'vitest';
import { AuthoredAgentConfigSchema } from './agent.js';
import { getConfigSchemaCatalog, getStandingConfigSchemaCatalog } from './catalog.js';
import { CONFIG_KIND_IDS } from './config-identity.js';
import {
  AgentConfigV2Schema,
  GatewayConfigV1Schema,
  ServerRuntimeConfigV1Schema,
  UserPreferencesConfigV1Schema,
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from './config-kinds.js';
import { AuthoredConfigRequiredFeaturesSchema } from './schema-evolution.js';
import { WorkspaceDataSourceCatalogSchema } from './source-catalog.js';

const feature = 'openkit.agent-connectors.v1';
const agent = {
  schemaVersion: 1,
  id: 'orders',
  displayName: 'Orders',
  models: { preferredLogicalModelId: 'main', allowedLogicalModelIds: ['main'] },
  runtime: {
    kind: 'future',
    adapter: 'future',
    image: { kind: 'reference', ref: 'fixture:1', pullPolicy: 'if-not-present' },
    binaries: [{ id: 'node', path: '/usr/local/bin/node' }],
  },
};
const marked = { ...agent, requiredFeatures: [feature] };

it('A-EVO-17, A-SUP-4: only an explicit base selection supplies connector IDs', () => {
  for (const connectors of [[], ['orders'], ['orders', 'issues']]) {
    expect(AuthoredAgentConfigSchema.parse({ ...marked, connectors })).toMatchObject({
      requiredFeatures: [feature],
      connectors,
    });
  }
  expect(AuthoredAgentConfigSchema.parse(agent)).not.toHaveProperty('connectors');
  for (const connectors of [['orders'], null, {}, ['orders', 'orders']]) {
    const raw = { ...agent, connectors };
    expect(AuthoredAgentConfigSchema.parse(raw)).not.toHaveProperty('connectors');
    expect(raw.connectors).toBe(connectors);
  }
  expect(JSON.stringify(getConfigSchemaCatalog())).toContain('"connectors"');
});

it('A-EVO-13/17/70: marked selections are complete and reader-specific', () => {
  for (const update of [
    {},
    { connectors: null },
    { connectors: [''] },
    { connectors: ['orders', 'orders'] },
    { connectors: [{ id: 'orders', scope: 'workspace' }] },
    { connectors: [], profiles: [{ id: 'other', connectors: ['orders'] }] },
    { connectors: [], requiredFeatures: [feature, 'unknown.fixture.v1'] },
  ]) {
    expect(AuthoredAgentConfigSchema.safeParse({ ...marked, ...update }).success).toBe(false);
  }
  expect(AuthoredConfigRequiredFeaturesSchema.safeParse([feature]).success).toBe(false);
  expect(
    WorkspaceDataSourceCatalogSchema.safeParse({ schemaVersion: 1, requiredFeatures: [feature] })
      .success
  ).toBe(false);
});

it('A-EVO-13/17/70, A-SUP-4: AgentConfigV2 supports explicit base connector selection and standing schema discovery', () => {
  const agentV2 = {
    schemaVersion: 2 as const,
    id: 'orders',
    displayName: 'Orders',
    models: { preferredLogicalModelId: 'main', allowedLogicalModelIds: ['main'] },
    runtime: {
      kind: 'future',
      adapter: 'future',
      image: {
        kind: 'reference' as const,
        ref: 'fixture:1',
        pullPolicy: 'if-not-present' as const,
      },
      binaries: [{ id: 'node', path: '/usr/local/bin/node' }],
    },
  };
  const markedV2 = { ...agentV2, requiredFeatures: [feature] };

  // No opt-in keeps connectors undefined; explicitly empty and ordered distinct selections stay distinct.
  expect(AgentConfigV2Schema.parse(agentV2).connectors).toBeUndefined();
  for (const connectors of [[], ['orders'], ['issues', 'orders']]) {
    const parsed = AgentConfigV2Schema.parse({ ...markedV2, connectors });
    expect(parsed.requiredFeatures).toEqual([feature]);
    expect(parsed.connectors).toEqual(connectors);
  }

  // Unmarked connectors, missing connectors under marker, duplicates, invalid IDs, profile overrides,
  // and unregistered features are all refused on v2.
  for (const bad of [
    { ...agentV2, connectors: ['orders'] },
    { ...agentV2, connectors: [] },
    { ...markedV2 },
    { ...markedV2, connectors: null },
    { ...markedV2, connectors: [''] },
    { ...markedV2, connectors: ['orders', 'orders'] },
    { ...markedV2, connectors: [{ id: 'orders', scope: 'workspace' }] },
    { ...markedV2, connectors: [], profiles: [{ id: 'other', connectors: ['orders'] }] },
    { ...markedV2, connectors: [], requiredFeatures: [feature, 'unknown.fixture.v1'] },
  ]) {
    expect(AgentConfigV2Schema.safeParse(bad).success).toBe(false);
  }

  // Unrelated standing kinds never accept openkit.agent-connectors.v1.
  expect(
    ServerRuntimeConfigV1Schema.safeParse({ schemaVersion: 1, requiredFeatures: [feature] }).success
  ).toBe(false);
  expect(
    GatewayConfigV1Schema.safeParse({
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: ['gateway.routing.v1', feature],
      logicalModels: [],
    }).success
  ).toBe(false);
  expect(
    WorkspaceSettingsConfigV2Schema.safeParse({ schemaVersion: 2, requiredFeatures: [feature] })
      .success
  ).toBe(false);
  expect(
    WorkspaceDataSourcesConfigV2Schema.safeParse({
      schemaVersion: 2,
      requiredFeatures: [feature],
      sources: [],
    }).success
  ).toBe(false);
  expect(
    UserPreferencesConfigV1Schema.safeParse({
      schemaVersion: 1,
      requiredFeatures: [feature],
      workspaces: [],
    }).success
  ).toBe(false);

  // Standing schema catalog matches all registered standing kind IDs and exposes v2 Agent connectors.
  const standing = getStandingConfigSchemaCatalog();
  expect(standing.map((entry) => entry.kind)).toEqual([...CONFIG_KIND_IDS]);
  const standingAgent = standing.find((entry) => entry.kind === 'agent');
  expect(standingAgent).toBeDefined();
  expect(JSON.stringify(standingAgent!.schema)).toContain('"connectors"');
  expect(JSON.stringify(standingAgent!.schema)).toContain('"requiredFeatures"');
});
