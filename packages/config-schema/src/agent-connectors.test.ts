import { expect, it } from 'vitest';
import { AuthoredAgentConfigSchema } from './agent.js';
import { getConfigSchemaCatalog } from './catalog.js';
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
