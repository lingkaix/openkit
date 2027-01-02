import { describe, expect, it } from 'vitest';
import {
  AgentConfigV2Schema,
  ConfigEntityKeySchema,
  LocalAiBackendConfigV1Schema,
  ModelCatalogConfigV1Schema,
  ModelPresetsConfigV1Schema,
  ProviderConfigV2Schema,
  ServerRuntimeConfigV1Schema,
  StrictModelMetadataEntrySchema,
  SupplyCatalogConfigV2Schema,
  UserPreferencesConfigV1Schema,
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from './config-kinds.js';
import { ModelCatalogSchema } from './model-catalog.js';
import { ProviderProfileSchema } from './provider.js';
import {
  formatSubscriptionInstanceId,
  parseSubscriptionInstanceId,
} from './provider-subscription.js';

describe('S2 config kind schemas and keys', () => {
  it('enforces scope and singleton rules on ConfigEntityKeySchema', () => {
    expect(
      ConfigEntityKeySchema.parse({
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'server.runtime',
        instanceId: 'default',
      }).kind
    ).toBe('server.runtime');

    expect(
      ConfigEntityKeySchema.safeParse({
        scopeKind: 'workspace',
        ownerId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'server.runtime',
        instanceId: 'default',
      }).error?.issues
    ).toEqual([expect.objectContaining({ path: ['scopeKind'] })]);

    expect(() =>
      ConfigEntityKeySchema.parse({
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'gateway',
        instanceId: 'custom',
      })
    ).toThrow();
  });

  it('frames and parses subscription instance IDs without splitting on punctuation', () => {
    const framed = formatSubscriptionInstanceId('openai-codex', 'team-slot_1');
    expect(parseSubscriptionInstanceId(framed)).toEqual({
      subscriptionProviderId: 'openai-codex',
      accountSlotId: 'team-slot_1',
    });
    expect(() => parseSubscriptionInstanceId('openai-codex:slot1')).toThrow();
  });

  it('rejects boot fields, policy.mediation, and retired channels.discord in server.runtime', () => {
    const valid = ServerRuntimeConfigV1Schema.parse({
      schemaVersion: 1,
      nanohost: { maxSandboxes: 8, maxActiveTurnsPerSandbox: 2 },
      auth: { signup: { enabled: false }, trustedProxyHops: 1 },
    });
    expect(valid.nanohost?.maxSandboxes).toBe(8);

    expect(() => ServerRuntimeConfigV1Schema.parse({ schemaVersion: 1, mode: 'server' })).toThrow();
    expect(() =>
      ServerRuntimeConfigV1Schema.parse({ schemaVersion: 1, channels: { discord: {} } })
    ).toThrow();
    expect(() =>
      ServerRuntimeConfigV1Schema.parse({
        schemaVersion: 1,
        extensions: { schemaVersion: 1, unknownFlag: true },
      })
    ).toThrow();
  });

  it('preserves descriptive unknown extensions on model-presets and rejects nested bags', () => {
    const parsed = ModelPresetsConfigV1Schema.parse({
      schemaVersion: 1,
      tiers: { pro: [], core: [], flash: [], lite: [] },
      extensions: { schemaVersion: 1, teamLabel: 'alpha', nested: { note: 'kept' } },
    });
    expect(parsed.extensions?.teamLabel).toBe('alpha');

    expect(() =>
      ModelPresetsConfigV1Schema.parse({
        schemaVersion: 1,
        tiers: { pro: [], core: [], flash: [], lite: [] },
        extensions: { schemaVersion: 1, requiredFeatures: ['x'] },
      })
    ).toThrow();
  });

  it('lifts credentialSource into ProviderConfigV2 and forbids readiness or raw secrets', () => {
    const keyProvider = ProviderConfigV2Schema.parse({
      schemaVersion: 2,
      id: 'openai-main',
      kind: 'direct',
      vendor: 'openai',
      displayName: 'OpenAI',
      models: ['gpt-5'],
      defaultModel: 'gpt-5',
      credentialSource: { kind: 'vault-key', secretRef: 'sec_1' },
    });
    expect(keyProvider.credentialSource.kind).toBe('vault-key');

    expect(() =>
      ProviderConfigV2Schema.parse({
        schemaVersion: 2,
        id: 'openai-main',
        kind: 'direct',
        displayName: 'OpenAI',
        models: ['gpt-5'],
        credentialSource: { kind: 'none' },
        readiness: { status: 'ready' },
      })
    ).toThrow();
  });

  it('rejects Agent runtime.command and arbitrary control maps (R1 #6)', () => {
    const baseAgent = {
      schemaVersion: 2 as const,
      id: 'worker-codex',
      displayName: 'Codex Worker',
      models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: 'all' as const },
      runtime: {
        adapter: 'codex',
        kind: 'container',
        binaries: [{ id: 'codex', path: '/usr/local/bin/codex' }],
        image: {
          kind: 'reference' as const,
          pullPolicy: 'if-not-present' as const,
          ref: 'openkit/worker:1',
        },
      },
    };
    expect(AgentConfigV2Schema.parse(baseAgent).id).toBe('worker-codex');

    expect(() =>
      AgentConfigV2Schema.parse({
        ...baseAgent,
        runtime: { ...baseAgent.runtime, command: ['/bin/sh'] },
      })
    ).toThrow();

    expect(() =>
      AgentConfigV2Schema.parse({
        ...baseAgent,
        permissions: { allowAll: true },
      })
    ).toThrow();
  });

  it('enforces Workspace settings v2 separation and Data Sources required displayName (R1 #1/#6)', () => {
    expect(
      WorkspaceSettingsConfigV2Schema.parse({ schemaVersion: 2, channels: 'off' }).channels
    ).toBe('off');
    expect(() =>
      WorkspaceSettingsConfigV2Schema.parse({ schemaVersion: 2, name: 'Should fail' })
    ).toThrow();
    expect(() =>
      WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        policy: { mediation: { schemaVersion: 1, statements: [] } },
      })
    ).toThrow();

    const sources = WorkspaceDataSourcesConfigV2Schema.parse({
      schemaVersion: 2,
      sources: [
        {
          id: 'main-repo',
          kind: 'git',
          displayName: 'Primary Repository',
          locator: {
            kind: 'git',
            url: 'https://github.com/openkit/example.git',
            commit: 'a'.repeat(40),
          },
          access: 'read-only',
          sensitivity: 'internal',
          allowedSlotKinds: ['worktree'],
          status: 'active',
          repository: { role: 'primary', worktreeMode: 'public-readonly' },
        },
      ],
    });
    expect(sources.sources[0]?.displayName).toBe('Primary Repository');

    expect(() =>
      WorkspaceDataSourcesConfigV2Schema.parse({
        schemaVersion: 2,
        sources: [
          {
            id: 'main-repo',
            kind: 'git',
            displayName: '   ',
            locator: {
              kind: 'git',
              url: 'https://github.com/openkit/example.git',
              commit: 'a'.repeat(40),
            },
            access: 'read-only',
            sensitivity: 'internal',
            allowedSlotKinds: ['worktree'],
            status: 'active',
          },
        ],
      })
    ).toThrow();
  });

  it('requires licenseAcceptance modelId match on local-ai and forbids defaultKnowledgeBaseId on user.preferences', () => {
    expect(() =>
      LocalAiBackendConfigV1Schema.parse({
        schemaVersion: 1,
        backendId: 'llama-cpp',
        enabled: true,
        selectedModelId: 'qwen-7b',
        threads: 4,
        licenseAcceptance: { acceptedAt: '2026-12-28T00:00:00.000Z', modelId: 'other-model' },
      })
    ).toThrow();

    expect(() =>
      UserPreferencesConfigV1Schema.parse({
        schemaVersion: 1,
        defaultKnowledgeBaseId: 'kb_123',
      })
    ).toThrow();
  });

  it('rejects publicationAuditRefs and dangling selection digests in SupplyCatalogConfigV2', () => {
    expect(
      SupplyCatalogConfigV2Schema.parse({
        schemaVersion: 2,
        scope: 'workspace',
      }).scope
    ).toBe('workspace');

    expect(() =>
      SupplyCatalogConfigV2Schema.parse({
        schemaVersion: 2,
        scope: 'workspace',
        publicationAuditRefs: {},
      })
    ).toThrow();

    expect(() =>
      SupplyCatalogConfigV2Schema.parse({
        schemaVersion: 2,
        scope: 'workspace',
        skills: {
          entries: [
            {
              id: 'my-skill',
              displayName: 'My Skill',
              availability: 'available',
              currentDigest: `sha256:${'1'.repeat(64)}`,
            },
          ],
          versions: [],
          pins: [],
        },
      })
    ).toThrow(/unknown version digest/i);
  });

  it('validates complete cost.tiers with explicit zero across standing and runtime schemas and refuses incomplete or extra tier fields', () => {
    const completeTiers = [
      {
        inputTokensAbove: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
      {
        inputTokensAbove: 272_000,
        input: 4,
        output: 15,
        cacheRead: 0.2,
        cacheWrite: 5,
      },
    ];
    const metadataEntry = {
      limit: { context: 1_000_000, output: 128_000 },
      cost: {
        input: 2,
        output: 10,
        cache_read: 0.1,
        cache_write: 2.5,
        tiers: completeTiers,
      },
    };

    expect(StrictModelMetadataEntrySchema.parse(metadataEntry).cost).toEqual(metadataEntry.cost);
    expect(StrictModelMetadataEntrySchema.parse({ cost: { tiers: [] } }).cost).toEqual({
      tiers: [],
    });

    const standingCatalog = ModelCatalogConfigV1Schema.parse({
      schemaVersion: 1,
      providers: {
        openai: { models: { 'gpt-6.2-sol': metadataEntry } },
      },
    });
    expect(standingCatalog.providers.openai?.models['gpt-6.2-sol']?.cost).toEqual(
      metadataEntry.cost
    );

    const runtimeCatalog = ModelCatalogSchema.parse(standingCatalog);
    expect(runtimeCatalog.providers.openai?.models['gpt-6.2-sol']?.cost).toEqual(
      metadataEntry.cost
    );

    const standingProvider = ProviderConfigV2Schema.parse({
      schemaVersion: 2,
      id: 'openai',
      kind: 'direct',
      displayName: 'OpenAI',
      models: ['gpt-6.2-sol'],
      modelMetadata: { 'gpt-6.2-sol': metadataEntry },
      credentialSource: { kind: 'none' },
    });
    expect(standingProvider.modelMetadata?.['gpt-6.2-sol']?.cost).toEqual(metadataEntry.cost);

    const runtimeProfile = ProviderProfileSchema.parse({
      id: 'openai',
      kind: 'direct',
      displayName: 'OpenAI',
      models: ['gpt-6.2-sol'],
      modelMetadata: { 'gpt-6.2-sol': metadataEntry },
    });
    expect(runtimeProfile.modelMetadata?.['gpt-6.2-sol']?.cost).toEqual(metadataEntry.cost);

    for (const invalidTier of [
      { inputTokensAbove: 200_000, input: 4, output: 12, cacheRead: 1 },
      { inputTokensAbove: -1, input: 4, output: 12, cacheRead: 1, cacheWrite: 5 },
      { inputTokensAbove: 100.5, input: 4, output: 12, cacheRead: 1, cacheWrite: 5 },
      { inputTokensAbove: 200_000, input: -0.1, output: 12, cacheRead: 1, cacheWrite: 5 },
      {
        inputTokensAbove: 200_000,
        input: 4,
        output: 12,
        cacheRead: 1,
        cacheWrite: 5,
        extra: true,
      },
    ]) {
      expect(
        StrictModelMetadataEntrySchema.safeParse({ cost: { tiers: [invalidTier] } }).success
      ).toBe(false);
    }
  });
});
