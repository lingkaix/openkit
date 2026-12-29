import { createHash } from 'node:crypto';
import {
  AgentConfigV2Schema,
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
  GatewayConfigV1Schema,
  InternalRolesConfigV1WriteSchema,
  ModelCatalogConfigV1Schema,
  ModelPresetsConfigV1Schema,
  ProviderConfigV2Schema,
  ServerRuntimeConfigV1Schema,
  UserPreferencesConfigV1Schema,
} from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { modelCatalogKindDescriptor } from './config-kind-descriptors.js';

const descriptiveFixtures = {
  gateway: {
    schema: GatewayConfigV1Schema,
    value: {
      schemaVersion: 1,
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'tier',
          displayName: 'Tier',
          routing: { strategy: 'order' },
          contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
          routes: [{ id: 'route', providerProfileId: 'missing', providerModel: 'model' }],
        },
      ],
    },
    locations: [
      [],
      ['logicalModels', 0],
      ['logicalModels', 0, 'routing'],
      ['logicalModels', 0, 'contextManagement', 0],
      ['logicalModels', 0, 'routes', 0],
    ],
  },
  provider: {
    schema: ProviderConfigV2Schema,
    value: {
      schemaVersion: 2,
      credentialSource: { kind: 'none' },
      id: 'future',
      displayName: 'Future',
      kind: 'custom',
      models: ['native.model'],
      modelMetadata: {
        'native.model': {
          limit: { context: 32000, output: 1000 },
          cost: { input: 0 },
          modalities: { input: ['text'] },
        },
      },
    },
    locations: [
      [],
      ['readiness'],
      ['modelMetadata', 'native.model'],
      ['modelMetadata', 'native.model', 'limit'],
      ['modelMetadata', 'native.model', 'cost'],
      ['modelMetadata', 'native.model', 'modalities'],
    ],
  },
  'model-catalog': {
    schema: ModelCatalogConfigV1Schema,
    value: {
      schemaVersion: 1,
      providers: {
        vendor: {
          models: {
            'native.model': {
              limit: { context: 32000 },
              cost: { input: 0 },
              modalities: { input: ['text'] },
            },
          },
        },
      },
    },
    locations: [
      [],
      ['providers', 'vendor'],
      ['providers', 'vendor', 'models', 'native.model'],
      ['providers', 'vendor', 'models', 'native.model', 'limit'],
      ['providers', 'vendor', 'models', 'native.model', 'cost'],
      ['providers', 'vendor', 'models', 'native.model', 'modalities'],
    ],
  },
  'model-preset': {
    schema: ModelPresetsConfigV1Schema,
    value: {
      schemaVersion: 1,
      tiers: {
        pro: [{ provider: 'openai', model: 'gpt-6.3-astra' }],
        core: [{ provider: 'openai', model: 'gpt-6.2-sol' }],
        flash: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
        lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
      },
    },
    locations: [[]],
  },
  'internal-role': {
    schema: InternalRolesConfigV1WriteSchema,
    value: {
      schemaVersion: 1,
      profiles: [
        {
          id: 'assistant',
          roleId: 'assistant',
          limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 120000 },
        },
      ],
    },
    locations: [[], ['profiles', 0]],
  },
  agent: {
    schema: AgentConfigV2Schema,
    value: {
      schemaVersion: 2,
      id: 'agent_future',
      displayName: 'Future',
      models: { preferredLogicalModelId: 'tier', allowedLogicalModelIds: ['tier'] },
      runtime: {
        kind: 'future-runtime',
        adapter: 'future-adapter',
        image: { kind: 'reference', ref: 'test:image', pullPolicy: 'never' },
        binaries: [{ id: 'shim', path: '/usr/local/bin/shim' }],
      },
      profiles: [{ id: 'default', skills: [{ id: 'skill' }], mcp: [{ id: 'mcp' }] }],
      workspace: { root: '.' },
      sandbox: { network: [], backend: { preferred: 'openshell' } },
    },
    locations: [[], ['runtime'], ['runtime', 'image'], ['models'], ['profiles', 0], ['readiness']],
  },
};

/** Selects a fixture object without conflating map keys and path syntax. */
function atPath(value: unknown, path: readonly (string | number)[]): Record<string, unknown> {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== 'object') throw new Error(`Missing fixture path: ${path}`);
    current = (current as Record<string, unknown>)[String(key)];
  }
  if (!current || typeof current !== 'object' || Array.isArray(current))
    throw new Error(`Not a fixture object: ${path}`);
  return current as Record<string, unknown>;
}

describe('standing configuration keys', () => {
  it('reports an unknown Gateway routing member at its location without exposing its value', () => {
    const draft = structuredClone(descriptiveFixtures.gateway.value);
    atPath(draft, ['logicalModels', 0, 'routing']).futureStrategy = 'private-canary';
    const result = GatewayConfigV1Schema.safeParse(draft);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({
        path: ['logicalModels', 0, 'routing'],
        message: expect.stringContaining('futureStrategy'),
      })
    );
    expect(JSON.stringify(result.error)).not.toContain('private-canary');
  });

  it.each([
    'environmnt',
    'credentials',
    'credentialRef',
    'credentialDeclarations',
    'token',
    'process',
  ])(
    'refuses the runtime key %s while allowing an environment variable of the same name',
    (key) => {
      const draft = structuredClone(descriptiveFixtures.agent.value);
      const runtime = atPath(draft, ['runtime']);
      runtime.environment = { PUBLIC: '', [key]: 'legitimate variable name' };
      expect(AgentConfigV2Schema.parse(draft).runtime.environment).toEqual(runtime.environment);
      runtime[key] = { SETTING: 'canary-ignored-value' };
      const result = AgentConfigV2Schema.safeParse(draft);
      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ path: ['runtime'], message: expect.stringContaining(key) })
      );
      expect(JSON.stringify(result.error)).not.toContain('canary-ignored-value');
    }
  );

  it('loads an unknown optional Server key, reports its location, and preserves authored bytes on edit', () => {
    const key = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'model-catalog',
      instanceId: 'default',
    } as const;
    const extensions = { schemaVersion: 1, futureDisplayHint: '  private-canary  ' };
    const parsed = modelCatalogKindDescriptor.parseDocument(
      { ...descriptiveFixtures['model-catalog'].value, extensions },
      key
    );
    expect(parsed.warnings).toContainEqual(
      expect.objectContaining({
        path: 'extensions.futureDisplayHint',
        message: expect.stringContaining('futureDisplayHint'),
      })
    );
    expect(JSON.stringify(parsed.warnings)).not.toContain('private-canary');
    const edited = modelCatalogKindDescriptor.parseDocument(
      { ...parsed.document, providers: {} },
      key
    );
    const text = modelCatalogKindDescriptor.formatExportText(edited.document);
    expect(JSON.parse(text).extensions).toEqual(extensions);
  });

  it('keeps unknown authority keys and unsupported declared features blocking', () => {
    expect(() =>
      ServerRuntimeConfigV1Schema.parse({ schemaVersion: 1, auth: { futureSignupRule: true } })
    ).toThrow(/futureSignupRule/);
    expect(() =>
      ServerRuntimeConfigV1Schema.parse({
        schemaVersion: 1,
        requiredFeatures: ['future.config.rule'],
      })
    ).toThrow(/future\.config\.rule/);
  });
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  it('locates unknown personal preference keys without exposing their values', () => {
    const result = UserPreferencesConfigV1Schema.safeParse({
      schemaVersion: 1,
      workspaces: [
        {
          workspaceId,
          futurePreference: 'quiet',
          internalRoles: [{ roleId: 'assistant', futureRolePreference: 'quiet' }],
        },
      ],
    });
    expect(result.error?.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        ['workspaces', 0],
        ['workspaces', 0, 'internalRoles', 0],
      ])
    );
    expect(JSON.stringify(result.error)).not.toContain('quiet');
  });
  it('rejects a new unsupported preference on an existing Workspace', () => {
    const current = UserPreferencesConfigV1Schema.parse({
      schemaVersion: 1,
      workspaces: [{ workspaceId }],
    });
    expect(() =>
      UserPreferencesConfigV1Schema.parse({
        ...current,
        workspaces: [{ ...current.workspaces[0], futurePreference: true }],
      })
    ).toThrow(/futurePreference/);
  });
  it('rejects unsupported required features in a User config', () => {
    expect(() =>
      UserPreferencesConfigV1Schema.parse({
        schemaVersion: 1,
        requiredFeatures: ['future.config.rule'],
      })
    ).toThrow(/future\.config\.rule/);
  });

  const descriptiveCases = Object.entries(descriptiveFixtures).flatMap(([kind, fixture]) =>
    fixture.locations.map((location) => ({
      kind,
      schema: fixture.schema,
      value: fixture.value,
      location,
    }))
  );

  it.each(descriptiveCases)(
    'refuses unknown closed members without echoing values in $kind at $location',
    ({ schema, value, location }) => {
      expect(schema.safeParse(value).success).toBe(true);
      const draft = structuredClone(value);
      if (location[0] === 'readiness') atPath(draft, []).readiness = { status: 'ready' };
      atPath(draft, location)['future.note'] = 'ignored-private-canary';
      const result = schema.safeParse(draft);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error)).not.toContain('ignored-private-canary');
    }
  );

  it('keeps exact build inputs and rejects unknown build controls', () => {
    const draft = structuredClone(descriptiveFixtures.agent.value);
    const content = 'FROM scratch';
    atPath(draft, ['runtime']).image = {
      kind: 'build',
      contextRef: EMPTY_BUILD_CONTEXT_REF,
      contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
      input: {
        kind: 'dockerfile',
        content,
        digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
      },
      egress: [{ host: 'example.com', port: 443 }],
      layerLimit: 1,
      outputLimitBytes: 1024,
      timeLimitSeconds: 30,
    };
    const image = atPath(draft, ['runtime', 'image']);
    expect(AgentConfigV2Schema.parse(draft).runtime.image).toMatchObject(image);
    image.futureNote = 'ignored-private-canary';
    const result = AgentConfigV2Schema.safeParse(draft);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error)).not.toContain('ignored-private-canary');
  });
  it.each([
    { kind: 'provider', location: ['extensions', 'openkit'], field: 'futureRule', value: true },
    { kind: 'agent', location: [], field: 'vault', value: { futureRule: true } },
    { kind: 'agent', location: [], field: 'policy', value: { futureRule: true } },
    { kind: 'agent', location: [], field: 'providers', value: { futureRule: true } },
    { kind: 'agent', location: [], field: 'tools', value: { futureRule: true } },
    { kind: 'agent', location: [], field: 'scale', value: { futureRule: true } },
    {
      kind: 'agent',
      location: ['runtime'],
      field: 'image',
      value: {
        arguments: {},
        contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
        contextRef: EMPTY_BUILD_CONTEXT_REF,
        egress: [{ host: 'example.com', port: 443 }],
        input: {
          kind: 'dockerfile',
          content: 'FROM scratch',
          digest: `sha256:${createHash('sha256').update('FROM scratch').digest('hex')}`,
        },
        layerLimit: 1,
        outputLimitBytes: 1024,
        timeLimitSeconds: 30,
        kind: 'reference',
        ref: 'test:image',
        pullPolicy: 'never',
      },
    },
    { kind: 'agent', location: ['sandbox'], field: 'futureRule', value: true },
    { kind: 'agent', location: ['sandbox', 'backend'], field: 'futureRule', value: true },
    { kind: 'agent', location: ['workspace'], field: 'futureRule', value: true },
    {
      kind: 'agent',
      location: ['profiles', 0],
      field: 'runtime',
      value: { adapter: 'other-runtime' },
    },
    {
      kind: 'agent',
      location: ['profiles', 0],
      field: 'sandbox',
      value: { network: [] },
    },
    { kind: 'agent', location: ['profiles', 0, 'mcp', 0], field: 'futureRule', value: true },
    { kind: 'agent', location: ['profiles', 0, 'skills', 0], field: 'futureRule', value: true },
    {
      kind: 'internal-role',
      location: ['profiles', 0, 'limits'],
      field: 'futureRule',
      value: true,
    },
    {
      kind: 'gateway',
      location: ['logicalModels', 0, 'contextManagement', 0],
      field: 'type',
      value: 'future',
    },
    { kind: 'provider', location: [], field: 'kind', value: 'future' },
    {
      kind: 'provider',
      location: ['modelMetadata', 'native.model', 'limit'],
      field: 'context',
      value: 0,
    },
    { kind: 'model-catalog', location: [], field: 'schemaVersion', value: 2 },
    { kind: 'model-preset', location: [], field: 'schemaVersion', value: 2 },
    {
      kind: 'model-preset',
      location: [],
      field: 'requiredFeatures',
      value: ['preset.future.v99'],
    },
    { kind: 'model-preset', location: ['tiers'], field: 'ultra', value: [] },
    { kind: 'model-preset', location: ['tiers', 'core', 0], field: 'baseUrl', value: 'https://x' },
    { kind: 'agent', location: ['models'], field: 'reasoningEffort', value: 'future' },
    { kind: 'agent', location: ['runtime', 'image'], field: 'pullPolicy', value: 'future' },
    { kind: 'agent', location: ['readiness'], field: 'status', value: 'future' },
    { kind: 'internal-role', location: ['profiles', 0, 'limits'], field: 'deadlineMs', value: -1 },
  ])(
    'refuses authority additions and invalid values in $kind at $location for $field',
    ({ kind, location, field, value }) => {
      const fixture = descriptiveFixtures[kind as keyof typeof descriptiveFixtures];
      expect(fixture.schema.safeParse(fixture.value).success).toBe(true);
      const draft = structuredClone(fixture.value);
      if (kind === 'provider' && field === 'futureRule')
        atPath(draft, []).extensions = { schemaVersion: 1, openkit: {} };
      if (location[0] === 'readiness') atPath(draft, []).readiness = {};
      atPath(draft, location)[field] = value;
      expect(fixture.schema.safeParse(draft).success).toBe(false);
    }
  );
});
