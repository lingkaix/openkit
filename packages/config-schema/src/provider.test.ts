import { RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';

import {
  AuthoredAgentProviderSchema,
  AuthoredProviderProfileSchema,
  getConfigSchemaCatalog,
  OpenKitProviderInstanceSchema,
  ProviderProfileSchema,
} from './index.js';

describe('provider config schema', () => {
  it('admits authored Provider format v1 without adding storage fields to logical profiles', () => {
    const profile = {
      id: 'fixture-provider',
      displayName: 'Fixture Provider',
      kind: 'direct',
      models: ['fixture-model'],
    };
    expect(
      AuthoredProviderProfileSchema.parse({
        ...profile,
        schemaVersion: RETAINED_FORMAT_VERSION,
        futureNote: 'retained description',
      })
    ).toEqual({ ...profile, schemaVersion: RETAINED_FORMAT_VERSION });
    expect(ProviderProfileSchema.parse(profile)).toEqual(profile);
    expect(
      getConfigSchemaCatalog().find((entry) => entry.kind === 'provider')?.schema.required
    ).toContain('schemaVersion');
  });

  it('refuses missing or unknown authored Provider format versions', () => {
    const profile = {
      id: 'fixture-provider',
      displayName: 'Fixture Provider',
      kind: 'direct',
      models: ['fixture-model'],
    };
    expect(AuthoredProviderProfileSchema.safeParse(profile).success).toBe(false);
    expect(AuthoredProviderProfileSchema.safeParse({ ...profile, schemaVersion: 2 }).success).toBe(
      false
    );
  });

  it('keeps server provider validation aligned with the canonical profile fields', () => {
    const sharedProvider = {
      baseUrl: 'https://api.example.com',
      defaultModel: 'gpt-5',
      displayName: 'OpenAI',
      extensions: { vendorNamespace: { future: true } },
      id: 'openai',
      kind: 'direct' as const,
      models: ['gpt-5'],
      secretRef: 'secret://openai',
      vendor: 'openai',
    };

    const credentialBaseUrl = 'https://FAKE_user:FAKE_secret@api.example.com';
    for (const schema of [ProviderProfileSchema, OpenKitProviderInstanceSchema]) {
      expect(schema.parse(sharedProvider)).toEqual(sharedProvider);
      expect(schema.safeParse({ ...sharedProvider, baseUrl: credentialBaseUrl }).success).toBe(
        false
      );
      expect(schema.safeParse({ ...sharedProvider, models: [] }).success).toBe(false);
    }

    const provider = {
      displayName: 'OpenAI',
      id: 'openai',
      kind: 'direct' as const,
      models: ['gpt-5'],
    };

    expect(OpenKitProviderInstanceSchema.safeParse(provider).success).toBe(false);
    expect(
      OpenKitProviderInstanceSchema.safeParse({
        ...provider,
        category: 'inference',
        vendor: 'openai',
      }).success
    ).toBe(false);
    expect(
      OpenKitProviderInstanceSchema.safeParse({
        ...provider,
        readiness: { status: 'ready' },
        vendor: 'openai',
      }).success
    ).toBe(false);
  });

  it('accepts explicit subscription accounts for normalized supported OAuth families', () => {
    const extension = {
      openkit: {
        subscriptionAccount: {
          accountSlotId: 'work_chatgpt-1',
        },
      },
    };
    const profiles = [
      {
        displayName: 'OpenAI Codex Work',
        id: ' OPENAI-CODEX ',
        kind: 'oauth',
        models: ['openai-codex/gpt-5.1-codex'],
        vendor: 'catalog',
      },
      {
        displayName: 'xAI Work',
        id: 'grok-work',
        kind: 'oauth',
        models: ['xai/grok-4'],
        vendor: ' XAI ',
      },
    ] as const;

    for (const profile of profiles) {
      for (const schema of [ProviderProfileSchema, OpenKitProviderInstanceSchema]) {
        expect(schema.parse({ ...profile, extensions: extension }).extensions?.openkit).toEqual(
          extension.openkit
        );
      }
    }
  });

  it('rejects conflicting normalized subscription provider families', () => {
    const profile = {
      displayName: 'Conflicting Subscription Provider',
      extensions: {
        openkit: {
          subscriptionAccount: {
            accountSlotId: 'work',
          },
        },
      },
      id: ' XAI ',
      kind: 'oauth' as const,
      models: ['demo'],
      vendor: ' OpenAI-Codex ',
    };

    expect(ProviderProfileSchema.safeParse(profile).success).toBe(false);
    expect(OpenKitProviderInstanceSchema.safeParse(profile).success).toBe(false);
  });

  it('rejects invalid subscription-account profile combinations', () => {
    const extension = {
      openkit: {
        subscriptionAccount: {
          accountSlotId: 'work',
        },
      },
    };
    const codexProfile = {
      displayName: 'OpenAI Codex',
      id: 'openai_codex',
      kind: 'oauth' as const,
      models: ['openai-codex/gpt-5.1-codex'],
      vendor: 'openai_codex',
    };
    const xaiProfile = {
      displayName: 'xAI',
      id: 'xai',
      kind: 'oauth' as const,
      models: ['xai/grok-4'],
      vendor: 'xai',
    };

    for (const schema of [ProviderProfileSchema, OpenKitProviderInstanceSchema]) {
      for (const profile of [
        codexProfile,
        xaiProfile,
        { ...codexProfile, extensions: { openkit: { subscriptionAccount: {} } } },
        {
          ...codexProfile,
          extensions: extension,
          secretRef: 'vault://vault_00000000-0000-7703-9f17-f2bd9647ac04',
        },
        { ...xaiProfile, baseUrl: 'https://api.x.ai/v1', extensions: extension },
        {
          ...codexProfile,
          extensions: {
            openkit: {
              subscriptionAccount: {
                accountSlotId: 'work',
                subscriptionProviderId: 'openai-codex',
              },
            },
          },
        },
        {
          ...codexProfile,
          id: 'openai-codex-work',
          vendor: 'openai',
          extensions: extension,
        },
        { ...xaiProfile, kind: 'direct' as const, extensions: extension },
      ]) {
        expect(schema.safeParse(profile).success).toBe(false);
      }

      for (const accountSlotId of ['Work', '../work', '', 'a'.repeat(65)]) {
        expect(
          schema.safeParse({
            ...codexProfile,
            extensions: {
              openkit: {
                subscriptionAccount: {
                  accountSlotId,
                },
              },
            },
          }).success
        ).toBe(false);
      }
    }
  });

  it('keeps direct xAI profiles outside subscription-account rules', () => {
    const profile = {
      baseUrl: 'https://api.x.ai/v1',
      displayName: 'xAI API',
      id: 'xai',
      kind: 'direct' as const,
      models: ['xai/grok-4'],
      secretRef: 'vault://vault_00000000-0000-7230-9979-3ef301686c38',
      vendor: 'xai',
    };

    expect(ProviderProfileSchema.safeParse(profile).success).toBe(true);
    expect(OpenKitProviderInstanceSchema.safeParse(profile).success).toBe(true);
  });

  it('keeps vendor extensions open and the OpenKit namespace strict', () => {
    const parsed = ProviderProfileSchema.parse({
      id: 'custom',
      displayName: 'Custom',
      kind: 'custom',
      models: ['demo'],
      extensions: {
        vendorSpecific: {
          enabled: true,
        },
      },
    });
    const providerSchema = getConfigSchemaCatalog().find(
      (entry) => entry.kind === 'provider'
    )?.schema;

    expect(parsed.extensions?.vendorSpecific).toEqual({ enabled: true });
    for (const schema of [ProviderProfileSchema, OpenKitProviderInstanceSchema]) {
      for (const openkit of [
        {
          codexOAuth: {
            accountSlotId: 'work',
          },
        },
        {
          unknownOpenKitField: true,
        },
      ]) {
        expect(
          schema.safeParse({
            id: 'custom',
            displayName: 'Custom',
            kind: 'custom',
            models: ['demo'],
            vendor: 'custom',
            extensions: {
              openkit,
            },
          }).success
        ).toBe(false);
      }
    }
    expect(JSON.stringify(providerSchema)).not.toContain('codexOAuth');
    expect(JSON.stringify(providerSchema)).toContain('subscriptionAccount');
    expect(JSON.stringify(providerSchema)).toContain('accountSlotId');
  });

  it('excludes native request carriers from generated provider and server contracts', () => {
    const schemas = getConfigSchemaCatalog().filter(({ kind }) =>
      ['provider', 'server'].includes(kind)
    );

    expect(schemas).toHaveLength(2);

    for (const { kind, schema } of schemas) {
      const properties = schema.properties as Record<string, unknown>;
      for (const field of ['extraBody', 'extraHeaders']) {
        if (kind === 'provider') expect(properties[field]).toEqual({ not: {} });
        else expect(properties).not.toHaveProperty(field);
      }
    }
  });

  it('rejects raw inline provider secrets', () => {
    for (const field of ['apiKey', 'clientSecret', 'secret', 'token'] as const) {
      expect(() =>
        ProviderProfileSchema.parse({
          id: `direct-${field}`,
          displayName: 'Direct Provider',
          kind: 'direct',
          models: ['demo'],
          [field]: 'raw-secret',
        })
      ).toThrow();

      expect(() =>
        OpenKitProviderInstanceSchema.parse({
          id: `direct-${field}`,
          vendor: 'openai',
          displayName: 'Direct Provider',
          kind: 'direct',
          models: ['demo'],
          [field]: 'raw-secret',
        })
      ).toThrow();
    }
  });

  it('rejects provider credential aliases outside secretRef', () => {
    const profile = {
      id: 'direct',
      displayName: 'Direct Provider',
      kind: 'direct' as const,
      models: ['demo'],
    };

    for (const credentialAlias of [
      { baseUrl: 'https://user@example.com/v1' },
      { baseUrl: 'https://:password@example.com/v1' },
      { extraHeaders: { Authorization: 'Bearer raw-secret' } },
      { extraHeaders: { aUtHoRiZaTiOn: 'Bearer raw-secret' } },
      { extraHeaders: { 'Proxy-Authorization': 'Bearer raw-secret' } },
      { extraHeaders: { Cookie: 'session=raw-secret' } },
      { extraHeaders: { 'x-api-key': 'raw-secret' } },
      { extraBody: { apiKey: 'raw-secret' } },
      { extraBody: { access_token: 'raw-secret' } },
      { extraBody: { token: 'raw-secret' } },
      { extraBody: { secret: 'raw-secret' } },
      { extraBody: { clientSecret: 'raw-secret' } },
      { extraBody: { CLIENTSECRET: 'raw-secret' } },
      { extraBody: { password: 'raw-secret' } },
    ]) {
      expect(ProviderProfileSchema.safeParse({ ...profile, ...credentialAlias }).success).toBe(
        false
      );
      expect(
        OpenKitProviderInstanceSchema.safeParse({
          ...profile,
          vendor: 'openai',
          ...credentialAlias,
        }).success
      ).toBe(false);
    }
  });

  it('reports invalid provider URLs as schema failures', () => {
    expect(
      ProviderProfileSchema.safeParse({
        id: 'invalid-url',
        displayName: 'Invalid URL',
        kind: 'custom',
        models: ['demo'],
        baseUrl: 'not-a-url',
      }).success
    ).toBe(false);
  });

  it('strips descriptive provider fields and keeps native request carriers excluded', () => {
    const profile = {
      id: 'openai',
      displayName: 'OpenAI',
      kind: 'direct' as const,
      models: ['gpt-5'],
    };
    const serverProvider = { ...profile, vendor: 'openai' };

    for (const field of [
      { extraBody: { service_tier: 'auto' } },
      { extraHeaders: { 'x-provider-feature': 'enabled' } },
      { metadata: { region: 'us' } },
      { timeoutMs: 30_000 },
      { retry: { attempts: 3 } },
      { retry: { backoffMs: 100 } },
      { unknownProviderField: true },
    ]) {
      if ('extraBody' in field || 'extraHeaders' in field) {
        expect(() => ProviderProfileSchema.parse({ ...profile, ...field })).toThrow();
      } else {
        expect(ProviderProfileSchema.parse({ ...profile, ...field })).toEqual(profile);
      }
      expect(() => OpenKitProviderInstanceSchema.parse({ ...serverProvider, ...field })).toThrow();
    }
  });

  it('keeps explicitly owned provider fields', () => {
    const parsed = ProviderProfileSchema.parse({
      id: 'openai',
      displayName: 'OpenAI',
      kind: 'direct',
      models: ['gpt-5'],
      category: 'inference',
      vendor: 'openai',
      secretRef: 'vault://vault_00000000-0000-73c8-9c32-792694898d5d',
    });

    expect(parsed.vendor).toBe('openai');
    expect(parsed.category).toBe('inference');
    expect(parsed.secretRef).toBe('vault://vault_00000000-0000-73c8-9c32-792694898d5d');
  });

  it('rejects inline agent provider config', () => {
    expect(() =>
      AuthoredAgentProviderSchema.parse({
        inline: {
          id: 'direct',
          model: 'demo',
        },
      })
    ).toThrow();
  });

  it('accepts optional models.dev modelMetadata for listed native ids, including omitted context', () => {
    const parsed = ProviderProfileSchema.parse({
      displayName: 'Custom',
      id: 'custom',
      kind: 'custom',
      models: ['example/vision-model', 'example/bare-id'],
      modelMetadata: {
        'example/vision-model': {
          cost: { input: 1 },
          family: 'example',
          limit: { context: 131072, output: 8192 },
          modalities: { input: ['text', 'image'], output: ['text'] },
          reasoning: false,
          tool_call: true,
        },
      },
    });

    expect(parsed.modelMetadata?.['example/vision-model']).toEqual({
      cost: { input: 1 },
      family: 'example',
      limit: { context: 131072, output: 8192 },
      modalities: { input: ['text', 'image'], output: ['text'] },
      reasoning: false,
      tool_call: true,
    });
    expect(parsed.modelMetadata?.['example/bare-id']).toBeUndefined();
    expect(
      ProviderProfileSchema.safeParse({
        displayName: 'OpenRouter',
        id: 'openrouter',
        kind: 'llm-gateway',
        models: ['openai/gpt-5.1'],
        vendor: 'openrouter',
      }).success
    ).toBe(true);
  });

  it('rejects metadata keys outside the model list and invalid values, while stripping unknown leaves', () => {
    const base = {
      displayName: 'Custom',
      id: 'custom',
      kind: 'custom' as const,
      models: ['listed'],
    };

    expect(
      ProviderProfileSchema.safeParse({
        ...base,
        modelMetadata: { other: { limit: { context: 1024 } } },
      }).success
    ).toBe(false);
    expect(
      ProviderProfileSchema.safeParse({
        ...base,
        modelMetadata: { listed: { cacheRead: 1 } },
      }).success
    ).toBe(true);
    expect(
      ProviderProfileSchema.safeParse({
        ...base,
        modelMetadata: { listed: { extra: true } },
      }).success
    ).toBe(true);
    expect(
      ProviderProfileSchema.safeParse({
        ...base,
        modelMetadata: { listed: { limit: { context: 0 } } },
      }).success
    ).toBe(false);
  });
});

describe('reasoning options metadata', () => {
  it.each(
    [
      [],
      [{ type: 'toggle' }],
      [{ type: 'effort', values: ['high', 'low'] }],
      [{ type: 'toggle' }, { type: 'effort', values: [] }],
      [{ type: 'effort', values: ['default', 'high'] }],
    ].map((reasoning_options) => ({ reasoning_options }))
  )('admits models.dev option arrays without changing values: %j', ({ reasoning_options }) => {
    const provider = {
      id: 'test',
      displayName: 'Test',
      kind: 'custom',
      models: ['model'],
      modelMetadata: { model: { reasoning_options } },
    };
    expect(ProviderProfileSchema.parse(provider)).toEqual(provider);
  });

  it.each(
    [
      null,
      {},
      'high',
      [{ type: 'unknown' }],
      [{ type: 'effort' }],
      [{ type: 'effort', values: 'high' }],
      [{ type: 'effort', values: [1] }],
      [{ type: 'toggle', values: [] }],
      [{ type: 'effort', values: [], extra: true }],
      [{ type: 'budget_tokens', min: 0 }],
    ].map((reasoning_options) => ({ reasoning_options }))
  )('rejects malformed authored options: %j', ({ reasoning_options }) => {
    expect(
      ProviderProfileSchema.safeParse({
        id: 'test',
        displayName: 'Test',
        kind: 'custom',
        models: ['model'],
        modelMetadata: { model: { reasoning_options } },
      }).success
    ).toBe(false);
  });
});

/** Output projections remain exact even when authored metadata readers discard additions. */
it('keeps materialized Provider metadata strict and generated descriptive shapes closed', () => {
  const base = {
    id: 'custom',
    vendor: 'custom',
    displayName: 'Custom',
    kind: 'custom',
    models: ['model'],
  };
  for (const metadata of [
    { note: true },
    { limit: { context: 32000, note: true } },
    { cost: { input: 0, note: true } },
    { modalities: { input: ['text'], note: true } },
  ]) {
    expect(
      OpenKitProviderInstanceSchema.safeParse({ ...base, modelMetadata: { model: metadata } })
        .success
    ).toBe(false);
    const parsed = ProviderProfileSchema.parse({ ...base, modelMetadata: { model: metadata } });
    expect(JSON.stringify(parsed)).not.toContain('note');
  }
  const kinds = new Set(['provider', 'gateway', 'model-catalog', 'internal-role', 'agent']);
  for (const { schema } of getConfigSchemaCatalog().filter(({ kind }) => kinds.has(kind))) {
    expect(schema.additionalProperties).toBe(false);
  }
});

describe('Provider.kind vocabulary V5', () => {
  const profile = {
    id: 'gateway',
    displayName: 'gateway',
    baseUrl: 'https://gateway.example.invalid/v1',
    category: 'gateway',
    defaultModel: 'gateway',
    models: ['gateway'],
    vendor: 'gateway',
    extensions: { example: { kind: 'gateway', label: 'gateway' } },
  };

  // V5 ruling: new authored profiles use llm-gateway; the Provider class does not change.
  it('admits llm-gateway in authored, logical, and materialized Provider profiles', () => {
    const logical = { ...profile, kind: 'llm-gateway' };
    const authored = { ...logical, schemaVersion: 1 };
    const { category: _category, ...instance } = logical;

    for (const [schema, input] of [
      [AuthoredProviderProfileSchema, authored],
      [ProviderProfileSchema, logical],
      [OpenKitProviderInstanceSchema, instance],
    ] as const) {
      const result = schema.safeParse(input);
      expect(result.success).toBe(true);
      if (result.success) expect(result.data).toEqual(input);
    }
  });

  // V5 continuity: retained schemaVersion=1 maps only Provider.kind, not other gateway strings.
  it('projects only the historical authored kind to llm-gateway without mutating its input', () => {
    const retained = { ...profile, schemaVersion: 1, kind: 'gateway' };
    const before = JSON.stringify(retained);
    const result = AuthoredProviderProfileSchema.safeParse(retained);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ ...profile, schemaVersion: 1, kind: 'llm-gateway' });
    }
    expect(JSON.stringify(retained)).toBe(before);
  });

  // Contract Evolution: unknown core values fail closed; V5 preserves the other four kinds.
  it('preserves other Provider kinds and refuses unknown kinds and invalid retained versions', () => {
    for (const kind of ['direct', 'local', 'oauth', 'custom']) {
      const authored = { ...profile, schemaVersion: 1, kind };
      expect(AuthoredProviderProfileSchema.parse(authored)).toEqual(authored);
      expect(ProviderProfileSchema.parse({ ...profile, kind })).toEqual({ ...profile, kind });
    }
    for (const kind of ['unknown', 'mcp-gateway', '', null, 1, ['gateway']]) {
      expect(
        AuthoredProviderProfileSchema.safeParse({ ...profile, schemaVersion: 1, kind }).success
      ).toBe(false);
      expect(ProviderProfileSchema.safeParse({ ...profile, kind }).success).toBe(false);
    }
    for (const schemaVersion of [undefined, null, 0, 2, '1']) {
      expect(
        AuthoredProviderProfileSchema.safeParse({
          ...profile,
          schemaVersion,
          kind: 'gateway',
        }).success
      ).toBe(false);
    }
  });

  // V5 bounds the alias to retained authored files; it is not a new live-input alias.
  it('refuses gateway in current logical and materialized profiles', () => {
    expect(ProviderProfileSchema.safeParse({ ...profile, kind: 'gateway' }).success).toBe(false);
    const { category: _category, ...instance } = profile;
    expect(OpenKitProviderInstanceSchema.safeParse({ ...instance, kind: 'gateway' }).success).toBe(
      false
    );
  });
});
