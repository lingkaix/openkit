import type { GatewayConfig, ModelPresetsConfig, ProviderProfile } from '@openkit/config-schema';
import { describe, expect, it, onTestFinished } from 'vitest';

import {
  parseModelPresetsFromText,
  readSuppliedModelPresetsTemplate,
} from '../config/model-presets.js';
import { registerLocalSupplyProbe } from '../local-ai/supply.js';
import { ProviderRegistry } from '../providers/registry.js';
import { planLogicalModel } from './gateway-execution.js';
import {
  assertConfiguredModelsHaveKnownContext,
  collectEmptyPresetReasons,
  defaultUnstatedOutputLimit,
  hasSelectableAvailableLeaf,
  logicalModelRefusal,
  mergeAdapterCostRates,
  resolveEffectiveModelMetadata,
  resolveHarnessLogicalModelCatalog,
  resolveLogicalModel,
  resolveLogicalModelCatalog,
  summarizeGatewayModelSupply,
  workerModelInputRefusal,
  workerModelInputRefusalDetail,
} from './logical-models.js';

const SUPPLIED_MODEL_PRESETS: ModelPresetsConfig = parseModelPresetsFromText(
  readSuppliedModelPresetsTemplate(),
  'data-templates/config/model-presets.jsonc'
)!;

function profile(
  input: Partial<ProviderProfile> &
    Pick<ProviderProfile, 'id' | 'models'> & {
      readonly modelMetadata?: Readonly<Record<string, unknown>>;
      readonly omitContextMetadata?: boolean;
    }
): ProviderProfile {
  const { omitContextMetadata, ...profileInput } = input;
  return {
    displayName: input.displayName ?? input.id,
    kind: input.kind ?? 'custom',
    ...profileInput,
    modelMetadata:
      input.modelMetadata ??
      (omitContextMetadata
        ? undefined
        : Object.fromEntries(
            input.models.map((model) => [model, { limit: { context: 1_000_000 } }])
          )),
  } as ProviderProfile;
}

function gateway(input: {
  readonly contextManagement?: GatewayConfig['logicalModels'][number]['contextManagement'];
  readonly id?: string;
  readonly routes: GatewayConfig['logicalModels'][number]['routes'];
}): GatewayConfig {
  const id = input.id ?? 'local-free';
  return {
    schemaVersion: 1,
    enabled: true,
    defaultLogicalModelId: id,
    requiredFeatures: ['gateway.routing.v1'],
    logicalModels: [
      {
        id,
        displayName: id,
        contextManagement: input.contextManagement ?? [
          { type: 'compaction', compactThreshold: 8_000 },
        ],
        routes: input.routes,
      },
    ],
  };
}

describe('resolveLogicalModelCatalog', () => {
  it('keeps private decision capability out of nonempty public and admitted harness model projections', () => {
    const config = gateway({
      id: 'ordinary-model',
      routes: [
        { id: 'selected', providerProfileId: 'openai-profile', providerModel: 'gpt-6-luna' },
      ],
    });
    const providers = new ProviderRegistry([
      profile({ id: 'openai-profile', vendor: 'openai', models: ['gpt-6-luna'] }),
    ]);
    const publicModels = resolveLogicalModelCatalog(config, providers);
    // Harness inventory requires its own explicit Codex mapping, not Gateway API-key supply.
    const harnessConfig = gateway({
      id: 'ordinary-model',
      routes: [{ id: 'selected', providerProfileId: 'codex-profile', providerModel: 'gpt-5.4' }],
    });
    const harnessProviders = new ProviderRegistry([
      profile({
        id: 'codex-profile',
        kind: 'oauth',
        vendor: 'openai-codex',
        models: ['gpt-5.4'],
        modelMetadata: {
          'gpt-5.4': {
            limit: { context: 128_000, output: 16_000 },
            modalities: { input: ['text', 'image'], output: ['text'] },
            reasoning: true,
            tool_call: true,
          },
        },
      }),
    ]);
    const harnessModels = resolveHarnessLogicalModelCatalog(harnessConfig, harnessProviders, [
      'ordinary-model',
    ]);
    for (const projection of [publicModels, harnessModels]) {
      expect(projection).toHaveLength(1);
      expect(projection[0]?.id).toBe('ordinary-model');
      expect(projection[0]!.capabilities.length).toBeGreaterThan(0);
      expect(projection[0]!.capabilities).not.toContain('decision');
      expect(projection[0]!.capabilities).not.toContain('decisions');
      expect(projection[0]!.capabilities).not.toContain('llm.decision');
    }
    expect(publicModels[0]!.capabilities).toContain('responses');
    expect(resolveHarnessLogicalModelCatalog(config, providers, [])).toEqual([]);
  });
  it.each(['absent', 'delisted'])(
    'derives the complete contract without constraining a %s backup',
    (kind) => {
      const primary = profile({
        id: 'primary',
        models: ['primary-model'],
        modelMetadata: {
          'primary-model': {
            family: 'primary-family',
            limit: { context: 128_000, output: 16_000 },
            modalities: { input: ['text', 'image'], output: ['text'] },
            reasoning: true,
            tool_call: true,
          },
        },
      });
      const [model] = resolveLogicalModelCatalog(
        gateway({
          routes: [
            { id: 'primary', providerProfileId: 'primary', providerModel: 'primary-model' },
            { id: 'backup', providerProfileId: 'backup', providerModel: 'missing-model' },
          ],
        }),
        new ProviderRegistry([
          primary,
          ...(kind === 'absent' ? [] : [profile({ id: 'backup', models: ['different-model'] })]),
        ])
      );
      expect(model).toMatchObject({
        modelFamilyId: 'primary-family',
        modelParameters: {
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
        routes: [
          { available: true },
          {
            available: false,
            unavailableReason:
              kind === 'absent' ? 'provider_profile_absent' : 'provider_model_delisted',
          },
        ],
      });
      expect(model?.capabilities).toEqual([
        'chat-completions',
        'input:image',
        'input:text',
        'output:text',
        'reasoning',
        'responses',
        'tool-calling',
      ]);
    }
  );

  it('derives a coherent mixed-family contract over all authored members', () => {
    const [model] = resolveLogicalModelCatalog(
      gateway({
        routes: [
          { id: 'primary', providerProfileId: 'a', providerModel: 'a' },
          { id: 'backup', providerProfileId: 'b', providerModel: 'b' },
        ],
      }),
      new ProviderRegistry([
        profile({
          id: 'a',
          models: ['a'],
          modelMetadata: {
            a: {
              family: 'family-a',
              limit: { context: 128_000, output: 16_000 },
              modalities: { input: ['text', 'image'], output: ['text'] },
              reasoning: true,
              tool_call: true,
            },
          },
        }),
        profile({
          id: 'b',
          models: ['b'],
          modelMetadata: {
            b: {
              family: 'family-b',
              limit: { context: 64_000, output: 8_000 },
              modalities: { input: ['text', 'audio'], output: ['text'] },
              tool_call: false,
            },
          },
        }),
      ])
    );
    expect(model).toMatchObject({
      routing: { strategy: 'order' },
      modelFamilyId: null,
      modelParameters: {
        contextWindow: 64_000,
        maxOutputTokens: 8_000,
        inputModalities: ['text'],
        reasoning: false,
      },
    });
    expect(model?.capabilities).toEqual([
      'chat-completions',
      'input:text',
      'output:text',
      'responses',
    ]);
  });

  it('projects complete effective model parameters without filtering modalities or replacing false', () => {
    const metadata: NonNullable<ProviderProfile['modelMetadata']>[string] = {
      limit: { context: 128_000, output: 16_000 },
      modalities: { input: ['text', 'image', 'audio', 'video', 'pdf'] },
      reasoning: false,
    };
    const provider = profile({
      baseUrl: 'https://orca.example/v1',
      id: 'orca-custom',
      models: ['handwritten/local-flash'],
      modelMetadata: { 'handwritten/local-flash': metadata },
    });
    const [model] = resolveLogicalModelCatalog(
      gateway({
        routes: [
          { id: 'primary', providerProfileId: provider.id, providerModel: provider.models[0]! },
        ],
      }),
      new ProviderRegistry([provider])
    );

    expect(model).toHaveProperty('modelParameters', {
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      inputModalities: ['text', 'image', 'audio', 'video', 'pdf'],
      reasoning: false,
    });
    expect(metadata).toEqual({
      limit: { context: 128_000, output: 16_000 },
      modalities: { input: ['text', 'image', 'audio', 'video', 'pdf'] },
      reasoning: false,
    });
  });

  it.each([
    { label: 'matching', overlay: {}, projected: true },
    {
      label: 'conflicting context',
      overlay: { limit: { context: 256_000, output: 16_000 } },
      projected: true,
    },
    {
      label: 'conflicting output',
      overlay: { limit: { context: 128_000, output: 8_000 } },
      projected: true,
    },
    {
      label: 'conflicting modalities',
      overlay: { modalities: { input: ['text', 'image'] as Array<'text' | 'image'> } },
      projected: true,
    },
    { label: 'conflicting reasoning', overlay: { reasoning: true }, projected: true },
    { label: 'missing output', overlay: { limit: { context: 128_000 } }, projected: true },
    { label: 'missing modalities', overlay: { modalities: undefined }, projected: true },
    { label: 'missing reasoning', overlay: { reasoning: undefined }, projected: true },
  ])(
    'projects only coherent model parameters across authored routes: $label',
    ({ label, overlay, projected }) => {
      const metadata: NonNullable<ProviderProfile['modelMetadata']>[string] = {
        family: 'local-model',
        limit: { context: 128_000, output: 16_000 },
        modalities: { input: ['text'] },
        reasoning: false,
      };
      const [model] = resolveLogicalModelCatalog(
        gateway({
          routes: [
            {
              id: 'primary',
              providerProfileId: 'primary',
              providerModel: 'handwritten/local-flash',
            },
            {
              id: 'secondary',
              providerProfileId: 'secondary',
              providerModel: 'handwritten/local-flash',
            },
          ],
        }),
        new ProviderRegistry([
          profile({
            id: 'primary',
            baseUrl: 'https://primary.example/v1',
            models: ['handwritten/local-flash'],
            modelMetadata: { 'handwritten/local-flash': metadata },
          }),
          profile({
            id: 'secondary',
            baseUrl: 'https://secondary.example/v1',
            models: ['handwritten/local-flash'],
            modelMetadata: { 'handwritten/local-flash': { ...metadata, ...overlay } },
          }),
        ])
      );

      expect(model?.routes).toHaveLength(2);
      if (projected) {
        expect(model).toHaveProperty('modelParameters', {
          contextWindow: 128_000,
          maxOutputTokens: label === 'conflicting output' ? 8_000 : 16_000,
          inputModalities: ['text'],
          reasoning: false,
        });
      } else {
        expect(model).not.toHaveProperty('modelParameters');
      }
    }
  );

  it('admits a handwritten uncatalogued model on one authored route with null family', () => {
    const catalog = resolveLogicalModelCatalog(
      gateway({
        routes: [
          {
            id: 'primary',
            providerProfileId: 'orca-custom',
            providerModel: 'handwritten/local-flash',
          },
        ],
      }),
      new ProviderRegistry([
        profile({
          baseUrl: 'https://orca.example/v1',
          id: 'orca-custom',
          models: ['handwritten/local-flash'],
        }),
      ])
    );

    expect(catalog).toEqual([
      {
        routing: { strategy: 'order' },
        contract: { context: 1000000, output: 32000, inputModalities: null, reasoning: null },
        id: 'local-free',
        displayName: 'local-free',
        modelFamilyId: null,
        modelParameters: {
          contextWindow: 1_000_000,
          maxOutputTokens: 32_000,
          inputModalities: ['text'],
          reasoning: false,
        },
        contextManagement: { type: 'compaction', compactThreshold: 8_000 },
        capabilities: ['chat-completions', 'responses'],
        routes: [
          {
            available: true,
            unavailableReason: null,
            id: 'primary',
            providerProfileId: 'orca-custom',
            providerModel: 'handwritten/local-flash',
          },
        ],
      },
    ]);
  });

  it('keeps catalog capability metadata when a listed model has no family', () => {
    const catalog = resolveLogicalModelCatalog(
      gateway({
        id: 'openrouter-free',
        routes: [
          {
            id: 'primary',
            providerProfileId: 'openrouter-test',
            providerModel: 'openrouter/free',
          },
        ],
      }),
      new ProviderRegistry([
        profile({
          id: 'openrouter-test',
          kind: 'llm-gateway',
          models: ['openrouter/free'],
          vendor: 'openrouter',
        }),
      ])
    );

    expect(catalog).toEqual([
      {
        routing: { strategy: 'order' },
        contract: {
          context: 1000000,
          output: 8000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
        id: 'openrouter-free',
        displayName: 'openrouter-free',
        modelFamilyId: null,
        reasoningEffortLevels: [],
        modelParameters: {
          contextWindow: 1_000_000,
          maxOutputTokens: 8_000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
        contextManagement: { type: 'compaction', compactThreshold: 8_000 },
        capabilities: [
          'attachment',
          'chat-completions',
          'input:image',
          'input:text',
          'output:text',
          'reasoning',
          'responses',
          'temperature',
          'tool-calling',
        ],
        routes: [
          {
            available: true,
            unavailableReason: null,
            id: 'primary',
            providerProfileId: 'openrouter-test',
            providerModel: 'openrouter/free',
          },
        ],
      },
    ]);
  });

  it('keeps the usable sibling family when another authored sibling is blocked', () => {
    expect(
      resolveLogicalModelCatalog(
        gateway({
          id: 'mixed-admission',
          routes: [
            { id: 'ready', providerProfileId: 'ready', providerModel: 'gpt-5.1' },
            {
              id: 'blocked-unknown',
              providerProfileId: 'blocked-orca',
              providerModel: 'handwritten/local-flash',
            },
          ],
        }),
        new ProviderRegistry([
          profile({
            id: 'ready',
            kind: 'direct',
            models: ['gpt-5.1'],
            vendor: 'openai',
          }),
          profile({
            id: 'blocked-orca',
            models: ['handwritten/local-flash'],
            readiness: { message: 'Unavailable', status: 'blocked' },
          }),
        ])
      )
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'mixed-admission', modelFamilyId: 'gpt' }),
      ])
    );
  });

  it('retains the logical id when an authored sibling profile is undeployed', () => {
    expect(
      resolveLogicalModelCatalog(
        gateway({
          id: 'mixed-undeployed',
          routes: [
            { id: 'ready', providerProfileId: 'ready', providerModel: 'gpt-5.1' },
            {
              id: 'missing',
              providerProfileId: 'absent-orca',
              providerModel: 'handwritten/local-flash',
            },
          ],
        }),
        new ProviderRegistry([
          profile({
            id: 'ready',
            kind: 'direct',
            models: ['gpt-5.1'],
            vendor: 'openai',
          }),
        ])
      )
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'mixed-undeployed',
          modelFamilyId: 'gpt',
          routes: expect.arrayContaining([
            expect.objectContaining({
              id: 'missing',
              available: false,
              unavailableReason: 'provider_profile_absent',
            }),
          ]),
        }),
      ])
    );
  });

  it('retains a known-family logical model when a same-family authored sibling is blocked', () => {
    const catalog = resolveLogicalModelCatalog(
      gateway({
        id: 'reasoning',
        routes: [
          { id: 'blocked', providerProfileId: 'blocked', providerModel: 'gpt-5.1' },
          { id: 'ready', providerProfileId: 'ready', providerModel: 'gpt-5.1' },
        ],
      }),
      new ProviderRegistry([
        profile({
          id: 'blocked',
          kind: 'local',
          models: ['gpt-5.1'],
          readiness: { message: 'Unavailable', status: 'blocked' },
          vendor: 'openai',
        }),
        profile({
          id: 'ready',
          kind: 'local',
          models: ['gpt-5.1'],
          vendor: 'openai',
        }),
      ])
    );

    expect(catalog).toEqual([
      expect.objectContaining({
        id: 'reasoning',
        modelFamilyId: 'gpt',
        routes: [
          {
            id: 'blocked',
            providerProfileId: 'blocked',
            providerModel: 'gpt-5.1',
            available: false,
            unavailableReason: 'provider_not_dispatchable',
          },
          {
            id: 'ready',
            providerProfileId: 'ready',
            providerModel: 'gpt-5.1',
            available: true,
            unavailableReason: null,
          },
        ],
      }),
    ]);
  });

  it('admits multiple unknown-family authored routes', () => {
    expect(
      resolveLogicalModelCatalog(
        gateway({
          routes: [
            {
              id: 'primary',
              providerProfileId: 'orca-custom',
              providerModel: 'handwritten/local-flash',
            },
            {
              id: 'backup',
              providerProfileId: 'blocked-orca',
              providerModel: 'handwritten/local-flash',
            },
          ],
        }),
        new ProviderRegistry([
          profile({
            baseUrl: 'https://orca.example/v1',
            id: 'orca-custom',
            models: ['handwritten/local-flash'],
          }),
          profile({
            id: 'blocked-orca',
            models: ['handwritten/local-flash'],
            readiness: { message: 'Unavailable', status: 'blocked' },
          }),
        ])
      )
    ).toEqual([
      expect.objectContaining({
        id: 'local-free',
        modelFamilyId: null,
        routes: [
          {
            id: 'primary',
            providerProfileId: 'orca-custom',
            providerModel: 'handwritten/local-flash',
            available: true,
            unavailableReason: null,
          },
          {
            id: 'backup',
            providerProfileId: 'blocked-orca',
            providerModel: 'handwritten/local-flash',
            available: false,
            unavailableReason: 'provider_not_dispatchable',
          },
        ],
      }),
    ]);
  });

  it('admits distinct known catalog families with null logical family', () => {
    expect(
      resolveLogicalModelCatalog(
        gateway({
          id: 'mixed',
          routes: [
            { id: 'openai', providerProfileId: 'openai', providerModel: 'gpt-5.1' },
            {
              id: 'anthropic',
              providerProfileId: 'anthropic',
              providerModel: 'claude-sonnet-4-5',
            },
          ],
        }),
        new ProviderRegistry([
          profile({
            id: 'openai',
            kind: 'direct',
            models: ['gpt-5.1'],
            vendor: 'openai',
          }),
          profile({
            id: 'anthropic',
            kind: 'direct',
            models: ['claude-sonnet-4-5'],
            vendor: 'anthropic',
          }),
        ])
      )
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'mixed', modelFamilyId: null })])
    );
  });

  it('resolves the Gateway default logical model when no id is supplied', () => {
    const base = gateway({
      routes: [
        {
          id: 'primary',
          providerProfileId: 'orca-custom',
          providerModel: 'handwritten/local-flash',
        },
      ],
    });
    const config: GatewayConfig = {
      ...base,
      logicalModels: [
        {
          id: 'other-first',
          displayName: 'other-first',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'other-route',
              providerProfileId: 'orca-custom',
              providerModel: 'handwritten/local-flash',
            },
          ],
        },
        ...base.logicalModels,
      ],
    };
    const providers = new ProviderRegistry([
      profile({
        baseUrl: 'https://orca.example/v1',
        id: 'orca-custom',
        models: ['handwritten/local-flash'],
      }),
    ]);

    expect(resolveLogicalModel(config, providers)).toEqual({
      routing: { strategy: 'order' },
      contract: { context: 1000000, output: 32000, inputModalities: null, reasoning: null },
      id: 'local-free',
      displayName: 'local-free',
      modelFamilyId: null,
      modelParameters: {
        contextWindow: 1_000_000,
        maxOutputTokens: 32_000,
        inputModalities: ['text'],
        reasoning: false,
      },
      contextManagement: { type: 'compaction', compactThreshold: 8_000 },
      capabilities: ['chat-completions', 'responses'],
      routes: [
        {
          available: true,
          unavailableReason: null,
          id: 'primary',
          providerProfileId: 'orca-custom',
          providerModel: 'handwritten/local-flash',
        },
      ],
    });
  });

  it('retains a delisted member as unavailable without using catalog metadata', () => {
    const resolved = resolveLogicalModelCatalog(
      gateway({
        routes: [
          {
            id: 'primary',
            providerProfileId: 'openai-direct',
            providerModel: 'gpt-5.1',
          },
        ],
      }),
      new ProviderRegistry([
        profile({
          id: 'openai-direct',
          kind: 'direct',
          vendor: 'openai',
          models: ['other/model'],
          omitContextMetadata: true,
        }),
      ])
    );
    expect(resolved).toEqual([
      expect.objectContaining({
        id: 'local-free',
        modelFamilyId: null,
        contract: { context: null, output: null, inputModalities: null, reasoning: null },
        routes: [
          expect.objectContaining({
            id: 'primary',
            available: false,
            unavailableReason: 'provider_model_delisted',
          }),
        ],
      }),
    ]);
    expect(resolved[0]).not.toHaveProperty('modelParameters');
  });

  it.each([
    {
      label: 'a shared window beside a separate output limit',
      threshold: 16_384,
      limits: [
        { context: 32_768, output: 32_768 },
        { context: 65_536, output: 30_720 },
      ],
      contract: { context: 32_768, output: 8_192 },
    },
    {
      label: 'a shared window beside a separate output limit as large as that window',
      threshold: 16_384,
      limits: [
        { context: 32_768, output: 32_768 },
        { context: 65_536, output: 32_768 },
      ],
      contract: { context: 32_768, output: 8_192 },
    },
    {
      label: 'an unstated output limit beside a separate one larger than its window',
      threshold: 16_384,
      limits: [{ context: 32_768 }, { context: 65_536, output: 40_960 }],
      contract: { context: 32_768, output: 8_192 },
    },
    {
      label: 'an unstated output limit beside a separate one',
      threshold: 16_384,
      limits: [{ context: 32_768 }, { context: 65_536, output: 30_720 }],
      contract: { context: 32_768, output: 8_192 },
    },
    {
      label: 'a shared window beside an unstated output limit',
      threshold: 16_384,
      limits: [{ context: 32_768, output: 32_768 }, { context: 65_536 }],
      contract: { context: 32_768, output: 8_192 },
    },
    {
      label: 'two unstated output limits, one with a window below the default of the adapter',
      threshold: 16_384,
      limits: [{ context: 24_576 }, { context: 65_536 }],
      contract: { context: 24_576, output: 6_144 },
    },
    {
      label: 'a large shared window beside an unstated output limit',
      threshold: 8_000,
      limits: [{ context: 500_000, output: 500_000 }, { context: 1_000_000 }],
      contract: { context: 500_000, output: 32_000 },
    },
    {
      label: 'a threshold above three quarters of the shared window',
      threshold: 28_000,
      limits: [
        { context: 32_768, output: 32_768 },
        { context: 65_536, output: 30_720 },
      ],
      contract: { context: 32_768, output: 4_768 },
    },
    {
      label: 'a threshold as large as a window without a stated output limit',
      threshold: 32_768,
      limits: [{ context: 32_768 }, { context: 65_536, output: 30_720 }],
      contract: { context: 32_768, output: 4_096 },
    },
    {
      label: 'separate output limits, which stay as they are',
      threshold: 8_000,
      limits: [
        { context: 200_000, output: 100_000 },
        { context: 1_000_000, output: 64_000 },
      ],
      contract: { context: 200_000, output: 64_000 },
    },
    {
      label: 'shared windows, one too small for the answer room of the other',
      threshold: 4_000,
      limits: [
        { context: 8_192, output: 8_192 },
        { context: 65_536, output: 65_536 },
      ],
      contract: { context: 8_192, output: 2_048 },
    },
    {
      label: 'shared windows, which stay shared',
      threshold: 8_000,
      limits: [
        { context: 32_768, output: 32_768 },
        { context: 65_536, output: 65_536 },
      ],
      contract: { context: 32_768, output: 32_768 },
    },
  ])(
    'derives one usable contract in both orders from $label',
    ({ threshold, limits, contract }) => {
      const models = ['first', 'second'];
      const providers = new ProviderRegistry([
        profile({
          id: 'mixed',
          models,
          modelMetadata: Object.fromEntries(
            models.map((model, i) => [model, { limit: limits[i] }])
          ),
        }),
      ]);
      for (const order of [models, models.toReversed()]) {
        const [resolved] = resolveLogicalModelCatalog(
          gateway({
            contextManagement: [{ type: 'compaction', compactThreshold: threshold }],
            routes: order.map((model) => ({
              id: model,
              providerProfileId: 'mixed',
              providerModel: model,
            })),
          }),
          providers
        );
        expect(resolved!.contract).toMatchObject(contract);
      }
    }
  );

  it('reads an output limit of 0 in the catalog as unstated', () => {
    const catalogued = profile({
      id: 'poe',
      vendor: 'poe',
      models: ['novita/deepseek-v3.2'],
      omitContextMetadata: true,
    });
    const shared = profile({
      id: 'shared',
      models: ['shared'],
      modelMetadata: { shared: { limit: { context: 32_768, output: 32_768 } } },
    });
    const effective = resolveEffectiveModelMetadata(catalogued, 'novita/deepseek-v3.2');
    expect(effective.limit?.context).toBeGreaterThan(0);
    expect(effective.limit).not.toHaveProperty('output');
    const [resolved] = resolveLogicalModelCatalog(
      gateway({
        routes: [
          { id: 'poe', providerProfileId: 'poe', providerModel: 'novita/deepseek-v3.2' },
          { id: 'shared', providerProfileId: 'shared', providerModel: 'shared' },
        ],
      }),
      new ProviderRegistry([catalogued, shared])
    );
    expect(resolved!.contract).toMatchObject({ context: 32_768, output: 8_192 });
  });

  it('rejects an internal context policy that cannot fit every eligible route', () => {
    expect(() =>
      resolveLogicalModelCatalog(
        gateway({
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'orca-custom',
              providerModel: 'handwritten/local-flash',
            },
          ],
        }),
        new ProviderRegistry([
          profile({
            id: 'orca-custom',
            modelMetadata: {
              'handwritten/local-flash': { limit: { context: 8_100, output: 200 } },
            },
            models: ['handwritten/local-flash'],
          }),
        ])
      )
    ).toThrow('Logical model context management exceeds a route limit: local-free.');
  });

  it('ignores a disabled sibling for compaction fit while still enforcing compaction fit on a transiently down local sibling', () => {
    onTestFinished(() => registerLocalSupplyProbe(undefined));
    const providers = new ProviderRegistry([
      profile({
        id: 'primary-provider',
        modelMetadata: {
          'handwritten/local-flash': {
            family: 'local-flash',
            limit: { context: 20_000, output: 1_000 },
          },
        },
        models: ['handwritten/local-flash'],
      }),
      profile({
        id: 'disabled-provider',
        modelMetadata: {
          'handwritten/local-flash': {
            family: 'local-flash',
            limit: { context: 8_100, output: 200 },
          },
        },
        models: ['handwritten/local-flash'],
        readiness: { status: 'disabled', message: 'Unavailable for dispatch.' },
      }),
      profile({
        id: 'transient-local',
        kind: 'local',
        extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
        modelMetadata: {
          'handwritten/local-flash': {
            family: 'local-flash',
            limit: { context: 8_100, output: 200 },
          },
        },
        models: ['handwritten/local-flash'],
      }),
    ]);
    const [withDisabled] = resolveLogicalModelCatalog(
      gateway({
        contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
        routes: [
          {
            id: 'primary',
            providerProfileId: 'primary-provider',
            providerModel: 'handwritten/local-flash',
          },
          {
            id: 'disabled',
            providerProfileId: 'disabled-provider',
            providerModel: 'handwritten/local-flash',
          },
        ],
      }),
      providers
    );
    expect(withDisabled?.contract?.context).toBe(20_000);

    registerLocalSupplyProbe(() => ({
      available: false,
      reason: 'local_backend_unhealthy',
      baseUrl: null,
    }));
    expect(() =>
      resolveLogicalModelCatalog(
        gateway({
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'primary-provider',
              providerModel: 'handwritten/local-flash',
            },
            {
              id: 'transient',
              providerProfileId: 'transient-local',
              providerModel: 'handwritten/local-flash',
            },
          ],
        }),
        providers
      )
    ).toThrow('Logical model context management exceeds a route limit: local-free.');
  });

  it('inherits pinned catalog context and applies authored false, zero, and replacement leaves', () => {
    const effective = resolveEffectiveModelMetadata(
      profile({
        id: 'openrouter-test',
        kind: 'llm-gateway',
        modelMetadata: {
          'openai/gpt-5.1': {
            cost: { input: 0 },
            limit: { output: 16 },
            reasoning: false,
          },
        },
        models: ['openai/gpt-5.1'],
        vendor: 'openrouter',
      }),
      'openai/gpt-5.1'
    );

    expect(effective.limit?.context).toBeGreaterThan(0);
    expect(effective.limit?.output).toBe(16);
    expect(effective.reasoning).toBe(false);
    expect(effective.cost?.input).toBe(0);
  });

  it('treats authored empty modality arrays as replacements rather than catalog inherit', () => {
    const inherited = resolveEffectiveModelMetadata(
      profile({
        id: 'openrouter-test',
        kind: 'llm-gateway',
        models: ['openai/gpt-5.1'],
        vendor: 'openrouter',
      }),
      'openai/gpt-5.1'
    );
    expect((inherited.modalities?.input ?? []).length).toBeGreaterThan(0);
    expect((inherited.modalities?.output ?? []).length).toBeGreaterThan(0);

    const replaced = resolveEffectiveModelMetadata(
      profile({
        id: 'openrouter-test',
        kind: 'llm-gateway',
        modelMetadata: {
          'openai/gpt-5.1': {
            limit: { context: 8192 },
            modalities: { input: [], output: [] },
          },
        },
        models: ['openai/gpt-5.1'],
        vendor: 'openrouter',
      }),
      'openai/gpt-5.1'
    );

    expect(replaced.modalities?.input).toEqual([]);
    expect(replaced.modalities?.output).toEqual([]);
  });

  it('does not invent context for an uncatalogued model and requires authored or catalog context', () => {
    const unknown = profile({
      id: 'orca-custom',
      models: ['handwritten/local-flash'],
      omitContextMetadata: true,
    });

    expect(
      resolveEffectiveModelMetadata(unknown, 'handwritten/local-flash').limit?.context
    ).toBeUndefined();
    expect(() => assertConfiguredModelsHaveKnownContext(new ProviderRegistry([unknown]))).toThrow(
      /orca-custom.*handwritten\/local-flash.*known positive context/s
    );
    expect(() =>
      assertConfiguredModelsHaveKnownContext(
        new ProviderRegistry([
          profile({
            id: 'orca-custom',
            modelMetadata: { 'handwritten/local-flash': { limit: { context: 8192 } } },
            models: ['handwritten/local-flash'],
          }),
        ])
      )
    ).not.toThrow();
    expect(
      mergeAdapterCostRates(
        undefined,
        resolveEffectiveModelMetadata(
          profile({
            id: 'orca-custom',
            modelMetadata: {
              'handwritten/local-flash': { cost: { input: 1 }, limit: { context: 8192 } },
            },
            models: ['handwritten/local-flash'],
          }),
          'handwritten/local-flash'
        )
      ).complete
    ).toBe(false);
    expect(
      mergeAdapterCostRates(
        { cacheRead: 0.1, cacheWrite: 1.25, input: 9, output: 8 },
        resolveEffectiveModelMetadata(
          profile({
            id: 'orca-custom',
            modelMetadata: {
              'handwritten/local-flash': { cost: { input: 1 }, limit: { context: 8192 } },
            },
            models: ['handwritten/local-flash'],
          }),
          'handwritten/local-flash'
        )
      )
    ).toEqual({
      complete: true,
      rates: { cacheRead: 0.1, cacheWrite: 1.25, input: 1, output: 8 },
    });
    expect(
      mergeAdapterCostRates(
        undefined,
        resolveEffectiveModelMetadata(
          profile({
            id: 'orca-custom',
            modelMetadata: {
              'handwritten/local-flash': { cost: { input: 1 }, limit: { context: 8192 } },
            },
            models: ['handwritten/local-flash'],
          }),
          'handwritten/local-flash'
        )
      )
    ).toEqual({ complete: false, rates: { input: 1 } });
  });
});

describe('reasoning effort levels', () => {
  type ReasoningOptions = NonNullable<
    ProviderProfile['modelMetadata']
  >[string]['reasoning_options'];
  it.each<{
    label: string;
    reasoning: boolean | undefined;
    options: ReasoningOptions;
    levels: string[] | undefined;
  }>([
    { label: 'toggle', reasoning: true, options: [{ type: 'toggle' }], levels: ['none'] },
    {
      label: 'effort order and deduplication',
      reasoning: true,
      options: [
        {
          type: 'effort',
          values: ['max', 'high', 'low', 'high', 'minimal', 'medium', 'xhigh', 'none'],
        },
      ],
      levels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      label: 'toggle plus effort',
      reasoning: true,
      options: [{ type: 'effort', values: ['high'] }, { type: 'toggle' }],
      levels: ['none', 'high'],
    },
    { label: 'no options', reasoning: true, options: undefined, levels: [] },
    { label: 'empty options', reasoning: true, options: [], levels: [] },
    {
      label: 'empty effort',
      reasoning: true,
      options: [{ type: 'effort', values: [] }],
      levels: [],
    },
    {
      label: 'false reasoning',
      reasoning: false,
      options: [{ type: 'toggle' }],
      levels: undefined,
    },
    {
      label: 'unknown reasoning',
      reasoning: undefined,
      options: [{ type: 'effort', values: ['high'] }],
      levels: undefined,
    },
  ])('derives $label', ({ reasoning, options, levels }) => {
    const providers = new ProviderRegistry([
      profile({
        id: 'test',
        models: ['model'],
        modelMetadata: {
          model: {
            reasoning,
            reasoning_options: options,
            limit: { context: 100000 },
          },
        },
      }),
    ]);
    const [model] = resolveLogicalModelCatalog(
      gateway({ routes: [{ id: 'test', providerProfileId: 'test', providerModel: 'model' }] }),
      providers
    );
    if (levels === undefined) expect(model).not.toHaveProperty('reasoningEffortLevels');
    else expect(model).toHaveProperty('reasoningEffortLevels', levels);
  });

  it.each<{ options: ReasoningOptions; levels: string[] }>([
    { options: undefined, levels: [] },
    { options: [], levels: [] },
    { options: [{ type: 'effort', values: ['high', 'medium'] }], levels: ['medium', 'high'] },
    { options: [{ type: 'effort', values: ['max'] }], levels: [] },
  ])('intersects every available member, including missing options: %j', ({ options, levels }) => {
    const providers = new ProviderRegistry(
      ['a', 'b', 'blocked'].map((id) =>
        profile({
          id,
          models: ['model'],
          ...(id === 'blocked' ? { readiness: { status: 'disabled' as const } } : {}),
          modelMetadata: {
            model: {
              reasoning: true,
              limit: { context: 100000 },
              reasoning_options:
                id === 'a'
                  ? [{ type: 'effort', values: ['high', 'low', 'medium'] }]
                  : id === 'b'
                    ? options
                    : [],
            },
          },
        })
      )
    );
    const config = gateway({
      routes: ['a', 'b', 'blocked', 'missing'].map((id) => ({
        id,
        providerProfileId: id,
        providerModel: 'model',
      })),
    });
    expect(resolveLogicalModelCatalog(config, providers)[0]).toHaveProperty(
      'reasoningEffortLevels',
      levels
    );
  });

  it('ignores out-of-enum pinned catalog values', () => {
    const providers = new ProviderRegistry([
      profile({ id: 'groq', vendor: 'groq', models: ['qwen/qwen3.8-27b'] }),
    ]);
    const config = gateway({
      routes: [{ id: 'test', providerProfileId: 'groq', providerModel: 'qwen/qwen3.8-27b' }],
    });
    expect(
      resolveEffectiveModelMetadata(providers.get('groq')!, 'qwen/qwen3.8-27b')
    ).toHaveProperty('reasoning_options', [
      { type: 'effort', values: ['none', 'default', 'low', 'medium', 'high'] },
    ]);
    expect(resolveLogicalModelCatalog(config, providers)[0]).toHaveProperty(
      'reasoningEffortLevels',
      ['none', 'low', 'medium', 'high']
    );
  });

  it('offers the effort levels of the accounts that are logged in now', () => {
    const providers = new ProviderRegistry(
      ['a', 'b'].map((id) =>
        profile({
          id,
          vendor: 'openai-codex',
          kind: 'oauth',
          models: ['model'],
          extensions: { openkit: { subscriptionAccount: { accountSlotId: id } } },
          modelMetadata: {
            model: {
              reasoning: true,
              limit: { context: 100000 },
              reasoning_options: [
                { type: 'effort', values: id === 'a' ? ['high', 'low'] : ['low'] },
              ],
            },
          },
        })
      )
    );
    const config = gateway({
      routes: ['a', 'b'].map((id) => ({ id, providerProfileId: id, providerModel: 'model' })),
    });
    let unavailable = false;
    const accounts = {
      gatewayUnavailableReason: ({ accountSlotId }: { accountSlotId: string }) =>
        unavailable && accountSlotId === 'b' ? 'subscription_account_logged_out' : null,
    };
    expect(resolveLogicalModelCatalog(config, providers, accounts)[0]).toHaveProperty(
      'reasoningEffortLevels',
      ['low']
    );
    unavailable = true;
    expect(resolveLogicalModelCatalog(config, providers, accounts)[0]).toHaveProperty(
      'reasoningEffortLevels',
      ['low', 'high']
    );
    unavailable = false;
    expect(resolveLogicalModelCatalog(config, providers, accounts)[0]).toHaveProperty(
      'reasoningEffortLevels',
      ['low']
    );
  });
});

it('does not advertise a control when an available member lacks reasoning', () => {
  const providers = new ProviderRegistry(
    ['a', 'b'].map((id) =>
      profile({
        id,
        models: ['model'],
        modelMetadata: {
          model: {
            reasoning: id === 'a',
            limit: { context: 100000 },
            reasoning_options: [{ type: 'effort', values: ['high'] }],
          },
        },
      })
    )
  );
  const config = gateway({
    routes: ['a', 'b'].map((id) => ({ id, providerProfileId: id, providerModel: 'model' })),
  });
  expect(resolveLogicalModelCatalog(config, providers)[0]).not.toHaveProperty(
    'reasoningEffortLevels'
  );
});

it('ignores pinned token-budget options without inventing effort levels', () => {
  const providers = new ProviderRegistry([profile({ id: 'google', models: ['gemini-2.5-pro'] })]);
  const config = gateway({
    routes: [{ id: 'test', providerProfileId: 'google', providerModel: 'gemini-2.5-pro' }],
  });
  expect(resolveEffectiveModelMetadata(providers.get('google')!, 'gemini-2.5-pro')).toHaveProperty(
    'reasoning_options',
    []
  );
  expect(resolveLogicalModelCatalog(config, providers)[0]).toHaveProperty(
    'reasoningEffortLevels',
    []
  );
});

it('checks API-key presence after existing reasons and preserves keyless and subscription members', () => {
  const providers = new ProviderRegistry([
    profile({ id: 'delisted', kind: 'direct', models: ['other'] }),
    profile({
      id: 'disabled',
      kind: 'direct',
      models: ['model'],
      readiness: { status: 'disabled' },
    }),
    profile({ id: 'missing-key', kind: 'direct', models: ['model'] }),
    profile({ id: 'keyless', kind: 'custom', models: ['model'] }),
    profile({
      id: 'subscription',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['model'],
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'slot' } } },
    }),
  ]);
  const config = gateway({
    routes: ['absent', 'delisted', 'disabled', 'missing-key', 'keyless', 'subscription'].map(
      (id) => ({ id, providerProfileId: id, providerModel: 'model' })
    ),
  });
  const checked: (string | undefined)[] = [];
  const [model] = resolveLogicalModelCatalog(
    config,
    providers,
    { gatewayUnavailableReason: () => 'subscription_account_logged_out' },
    (ref) => {
      checked.push(ref);
      return false;
    }
  );
  expect(model?.routes.map((route) => route.unavailableReason)).toEqual([
    'provider_profile_absent',
    'provider_model_delisted',
    'provider_not_dispatchable',
    'provider_api_key_missing',
    null,
    'subscription_account_logged_out',
  ]);
  expect(checked).toEqual([undefined]);
  expect(
    resolveLogicalModel(config, providers, undefined, undefined, () => false)?.routes[3]
      ?.unavailableReason
  ).toBe('provider_api_key_missing');
  // Agent setup and pure configuration tests may omit live credential admission; production internal-role calls supply it.
  expect(resolveLogicalModelCatalog(config, providers)[0]?.routes[3]?.available).toBe(true);
});

describe('single reachable-members owner', () => {
  const richPrimary = profile({
    id: 'primary',
    models: ['rich'],
    modelMetadata: {
      rich: {
        family: 'fam-a',
        limit: { context: 200_000, output: 32_000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
        tool_call: true,
      },
    },
  });

  const tinyDisjoint = profile({
    id: 'tiny',
    models: ['tiny'],
    modelMetadata: {
      tiny: {
        family: 'fam-b',
        limit: { context: 10_000, output: 2_000 },
        modalities: { input: ['audio'], output: ['text'] },
        reasoning: false,
        tool_call: false,
      },
    },
  });

  const midText = profile({
    id: 'mid',
    models: ['mid'],
    modelMetadata: {
      mid: {
        family: 'fam-b',
        limit: { context: 64_000, output: 8_000 },
        modalities: { input: ['text'], output: ['text'] },
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low'] }],
        tool_call: false,
      },
    },
  });

  it('uses only the first member for manual without pick across every property and execution', () => {
    const config: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'manual-default',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'manual-default',
          displayName: 'Manual Default',
          contextManagement: [{ type: 'compaction', compactThreshold: 16_000 }],
          routing: { strategy: 'manual' },
          routes: [
            { id: 'first', providerProfileId: 'primary', providerModel: 'rich' },
            { id: 'second', providerProfileId: 'tiny', providerModel: 'tiny' },
          ],
        },
      ],
    };
    const providers = new ProviderRegistry([richPrimary, tinyDisjoint]);
    const [model] = resolveLogicalModelCatalog(config, providers);
    expect(model).toMatchObject({
      modelFamilyId: 'fam-a',
      reasoningEffortLevels: ['low', 'high'],
      modelParameters: {
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        inputModalities: ['text', 'image'],
        reasoning: true,
      },
      contract: {
        context: 200_000,
        output: 32_000,
        inputModalities: ['text', 'image'],
        reasoning: true,
      },
    });
    expect(model!.capabilities).toContain('tool-calling');
    expect(model!.capabilities).toContain('input:image');
    expect(hasSelectableAvailableLeaf(model!)).toBe(true);
    expect(workerModelInputRefusal(model!, providers)).toBeNull();
    expect(
      planLogicalModel(model!, [], () => true)
        .filter((s) => s.selected)
        .map((s) => s.route.providerModel)
    ).toEqual(['rich']);
  });

  it('uses only the explicit manual pick, also inside a picked Logical Model', () => {
    const config: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'outer',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'inner',
          displayName: 'Inner',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routing: { strategy: 'manual' },
          routes: [
            { id: 'inner-first', providerProfileId: 'primary', providerModel: 'rich' },
            { id: 'inner-second', providerProfileId: 'mid', providerModel: 'mid' },
          ],
        },
        {
          id: 'outer',
          displayName: 'Outer',
          contextManagement: [{ type: 'compaction', compactThreshold: 16_000 }],
          routing: { strategy: 'manual', pick: 'picked-inner' },
          routes: [
            { id: 'unpicked-tiny', providerProfileId: 'tiny', providerModel: 'tiny' },
            { id: 'picked-inner', logicalModelId: 'inner' },
          ],
        },
      ],
    };
    const providers = new ProviderRegistry([richPrimary, tinyDisjoint, midText]);
    const catalog = resolveLogicalModelCatalog(config, providers);
    const outer = catalog.find((m) => m.id === 'outer')!;
    expect(outer).toMatchObject({
      modelFamilyId: 'fam-a',
      reasoningEffortLevels: ['low', 'high'],
      modelParameters: {
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        inputModalities: ['text', 'image'],
        reasoning: true,
      },
    });
    expect(
      planLogicalModel(outer, [], () => true)
        .filter((s) => s.selected)
        .map((s) => s.route.providerModel)
    ).toEqual(['rich']);
  });

  it.each(['order', 'rotate', 'smart'] as const)(
    'intersects every reachable member under %s including nested manual layers without leaking unpicked leaves',
    (strategy) => {
      const config: GatewayConfig = {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'root',
        requiredFeatures: ['gateway.routing.v1'],
        logicalModels: [
          {
            id: 'inner-a',
            displayName: 'Inner A',
            contextManagement: [{ type: 'compaction', compactThreshold: 16_000 }],
            routing: { strategy: 'manual' },
            routes: [
              { id: 'a1', providerProfileId: 'primary', providerModel: 'rich' },
              { id: 'a2', providerProfileId: 'tiny', providerModel: 'tiny' },
            ],
          },
          {
            id: 'inner-b',
            displayName: 'Inner B',
            contextManagement: [{ type: 'compaction', compactThreshold: 16_000 }],
            routing: { strategy: 'manual', pick: 'b2' },
            routes: [
              { id: 'b1', providerProfileId: 'tiny', providerModel: 'tiny' },
              { id: 'b2', providerProfileId: 'mid', providerModel: 'mid' },
            ],
          },
          {
            id: 'root',
            displayName: 'Root',
            contextManagement: [{ type: 'compaction', compactThreshold: 16_000 }],
            routing: { strategy },
            routes: [
              { id: 'branch-a', logicalModelId: 'inner-a' },
              { id: 'branch-b', logicalModelId: 'inner-b' },
            ],
          },
        ],
      };
      const providers = new ProviderRegistry([richPrimary, tinyDisjoint, midText]);
      const root = resolveLogicalModelCatalog(config, providers).find((m) => m.id === 'root')!;
      expect(root).toMatchObject({
        modelFamilyId: null,
        reasoningEffortLevels: ['low'],
        modelParameters: {
          contextWindow: 64_000,
          maxOutputTokens: 8_000,
          inputModalities: ['text'],
          reasoning: true,
        },
      });
      expect(
        planLogicalModel(root, [], () => true)
          .filter((s) => s.selected)
          .map((s) => s.route.providerModel)
          .sort()
      ).toEqual(['mid', 'rich']);
    }
  );

  it.each([
    { label: 'provider_api_key_missing', kind: 'missing-key' as const },
    { label: 'subscription_account_logged_out', kind: 'logged-out' as const },
    { label: 'provider_not_dispatchable (disabled)', kind: 'disabled' as const },
    { label: 'provider_not_dispatchable (blocked)', kind: 'blocked' as const },
    { label: 'local_backend_disabled', kind: 'local-disabled' as const },
    { label: 'local_model_not_downloaded', kind: 'local-not-downloaded' as const },
  ])(
    'excludes settings-unavailable backup ($label) from contract, compaction fit, and Worker fields',
    ({ kind }) => {
      onTestFinished(() => registerLocalSupplyProbe(undefined));
      if (kind === 'local-disabled' || kind === 'local-not-downloaded') {
        registerLocalSupplyProbe(() => ({
          available: false,
          reason:
            kind === 'local-disabled' ? 'local_backend_disabled' : 'local_model_not_downloaded',
          baseUrl: null,
        }));
      }
      const unavailableProfile = profile({
        id: 'backup',
        models: ['tiny'],
        ...(kind === 'missing-key' ? { kind: 'direct' as const, secretRef: 'env:NONE' } : {}),
        ...(kind === 'logged-out'
          ? {
              kind: 'oauth' as const,
              vendor: 'openai-codex',
              extensions: { openkit: { subscriptionAccount: { accountSlotId: 'slot-1' } } },
            }
          : {}),
        ...(kind === 'disabled' ? { readiness: { status: 'disabled' as const } } : {}),
        ...(kind === 'blocked' ? { readiness: { status: 'blocked' as const } } : {}),
        ...(kind === 'local-disabled' || kind === 'local-not-downloaded'
          ? {
              kind: 'local' as const,
              extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
            }
          : {}),
        modelMetadata: {
          tiny: {
            family: 'fam-b',
            limit: { context: 10_000 },
            modalities: { input: ['audio'] },
            reasoning: false,
          },
        },
      });
      const providers = new ProviderRegistry([richPrimary, unavailableProfile]);
      const config = gateway({
        contextManagement: [{ type: 'compaction', compactThreshold: 16_000 }],
        routes: [
          { id: 'primary', providerProfileId: 'primary', providerModel: 'rich' },
          { id: 'backup', providerProfileId: 'backup', providerModel: 'tiny' },
        ],
      });
      const [model] = resolveLogicalModelCatalog(
        config,
        providers,
        { gatewayUnavailableReason: () => 'subscription_account_logged_out' },
        () => false
      );
      expect(model).toMatchObject({
        modelFamilyId: 'fam-a',
        reasoningEffortLevels: ['low', 'high'],
        modelParameters: {
          contextWindow: 200_000,
          maxOutputTokens: 32_000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
      });
      expect(hasSelectableAvailableLeaf(model!)).toBe(true);
      expect(workerModelInputRefusal(model!, providers)).toBeNull();
    }
  );

  it.each([
    { label: 'local_backend_starting', reason: 'local_backend_starting' as const },
    { label: 'local_backend_unhealthy', reason: 'local_backend_unhealthy' as const },
    { label: 'subscription_vault_unavailable', reason: 'subscription_vault_unavailable' as const },
  ])(
    'keeps transiently-away member ($label) in limits, input kinds, and effort levels while requiring a usable member to start',
    ({ reason }) => {
      onTestFinished(() => registerLocalSupplyProbe(undefined));
      const isLocal = reason === 'local_backend_starting' || reason === 'local_backend_unhealthy';
      if (isLocal) {
        registerLocalSupplyProbe(() => ({ available: false, reason, baseUrl: null }));
      }
      const transientProfile = profile({
        id: 'transient',
        models: ['mid'],
        ...(isLocal
          ? {
              kind: 'local' as const,
              extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
            }
          : {
              kind: 'oauth' as const,
              vendor: 'openai-codex',
              extensions: { openkit: { subscriptionAccount: { accountSlotId: 'slot-1' } } },
            }),
        modelMetadata: {
          mid: {
            family: 'fam-b',
            limit: { context: 64_000, output: 8_000 },
            modalities: { input: ['text'], output: ['text'] },
            reasoning: true,
            reasoning_options: [{ type: 'effort', values: ['low'] }],
          },
        },
      });
      const providers = new ProviderRegistry([richPrimary, transientProfile]);
      const accounts = isLocal ? undefined : { gatewayUnavailableReason: () => reason };

      const [paired] = resolveLogicalModelCatalog(
        gateway({
          routes: [
            { id: 'primary', providerProfileId: 'primary', providerModel: 'rich' },
            { id: 'transient', providerProfileId: 'transient', providerModel: 'mid' },
          ],
        }),
        providers,
        accounts
      );
      expect(hasSelectableAvailableLeaf(paired!)).toBe(true);
      expect(paired).toMatchObject({
        modelFamilyId: null,
        reasoningEffortLevels: ['low'],
        modelParameters: {
          contextWindow: 64_000,
          maxOutputTokens: 8_000,
          inputModalities: ['text'],
          reasoning: true,
        },
      });

      const [alone] = resolveLogicalModelCatalog(
        gateway({
          routes: [{ id: 'transient', providerProfileId: 'transient', providerModel: 'mid' }],
        }),
        providers,
        accounts
      );
      expect(hasSelectableAvailableLeaf(alone!)).toBe(false);
    }
  );

  it('never emits empty modelParameters.inputModalities for disjoint usable members while keeping the model selectable', () => {
    const audioOnly = profile({
      id: 'audio',
      models: ['audio'],
      modelMetadata: {
        audio: {
          limit: { context: 64_000, output: 8_000 },
          modalities: { input: ['audio'], output: ['text'] },
          reasoning: false,
        },
      },
    });
    const [model] = resolveLogicalModelCatalog(
      gateway({
        routes: [
          { id: 'a', providerProfileId: 'primary', providerModel: 'rich' },
          { id: 'b', providerProfileId: 'audio', providerModel: 'audio' },
        ],
      }),
      new ProviderRegistry([richPrimary, audioOnly])
    );
    expect(hasSelectableAvailableLeaf(model!)).toBe(true);
    expect(model?.contract?.inputModalities).toEqual([]);
    expect(model?.modelParameters).toBeUndefined();
    expect(workerModelInputRefusal(model!, new ProviderRegistry([richPrimary, audioOnly]))).toBe(
      'Model local-free cannot start a Worker because its reachable members have no input kinds in common: primary/rich (text, image), audio/audio (audio).'
    );
    const detail = workerModelInputRefusalDetail(
      model!,
      new ProviderRegistry([richPrimary, audioOnly])
    );
    expect(detail?.memberMessage).toContain('local-free');
    expect(detail?.memberMessage).toContain('text input');
    expect(detail?.memberMessage).not.toContain('primary');
    expect(detail?.memberMessage).not.toContain('rich');
    expect(detail?.memberMessage).not.toContain('audio');
  });

  it('names a momentarily away member in Worker input-kind refusals and applies one bounded unstated-output rule for a single member', () => {
    onTestFinished(() => registerLocalSupplyProbe(undefined));
    registerLocalSupplyProbe(() => ({
      available: false,
      reason: 'local_backend_unhealthy',
      baseUrl: null,
    }));
    const awayAudio = profile({
      id: 'local-audio',
      kind: 'local',
      extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
      models: ['audio-local'],
      modelMetadata: {
        'audio-local': {
          limit: { context: 64_000, output: 8_000 },
          modalities: { input: ['audio'], output: ['text'] },
        },
      },
    });
    const providers = new ProviderRegistry([richPrimary, awayAudio]);
    const [paired] = resolveLogicalModelCatalog(
      gateway({
        id: 'mixed-away',
        routes: [
          { id: 'primary', providerProfileId: 'primary', providerModel: 'rich' },
          { id: 'away', providerProfileId: 'local-audio', providerModel: 'audio-local' },
        ],
      }),
      providers
    );
    expect(hasSelectableAvailableLeaf(paired!)).toBe(true);
    expect(paired?.modelParameters).toBeUndefined();
    expect(workerModelInputRefusal(paired!, providers)).toBe(
      'Model mixed-away cannot start a Worker because its reachable members have no input kinds in common: primary/rich (text, image), local-audio/audio-local (audio, momentarily away).'
    );
    const awayDetail = workerModelInputRefusalDetail(paired!, providers);
    expect(awayDetail?.memberMessage).toContain('mixed-away');
    expect(awayDetail?.memberMessage).toContain('text input');
    expect(awayDetail?.memberMessage).not.toContain('primary');
    expect(awayDetail?.memberMessage).not.toContain('local-audio');
    expect(awayDetail?.memberMessage).not.toContain('audio-local');

    const customSmall = profile({
      id: 'custom-small',
      models: ['ctx-64k', 'ctx-24k'],
      modelMetadata: {
        'ctx-64k': { limit: { context: 64_000 } },
        'ctx-24k': { limit: { context: 24_576 } },
      },
    });
    const smallProviders = new ProviderRegistry([customSmall]);
    const [model64k] = resolveLogicalModelCatalog(
      gateway({
        id: 'single-64k',
        contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
        routes: [{ id: 'a', providerProfileId: 'custom-small', providerModel: 'ctx-64k' }],
      }),
      smallProviders
    );
    expect(defaultUnstatedOutputLimit(64_000, 8_000)).toBe(16_000);
    expect(model64k?.modelParameters).toEqual({
      contextWindow: 64_000,
      maxOutputTokens: 16_000,
      inputModalities: ['text'],
      reasoning: false,
    });
    const [model24k] = resolveLogicalModelCatalog(
      gateway({
        id: 'single-24k',
        contextManagement: [{ type: 'compaction', compactThreshold: 16_384 }],
        routes: [{ id: 'a', providerProfileId: 'custom-small', providerModel: 'ctx-24k' }],
      }),
      smallProviders
    );
    expect(model24k?.modelParameters).toEqual({
      contextWindow: 24_576,
      maxOutputTokens: 6_144,
      inputModalities: ['text'],
      reasoning: false,
    });

    const mixedUnstatedAndLarge = new ProviderRegistry([
      profile({
        id: 'unstated-256k',
        models: ['u256'],
        modelMetadata: { u256: { limit: { context: 256_000 }, modalities: { input: ['text'] } } },
      }),
      profile({
        id: 'explicit-48k',
        models: ['e48'],
        modelMetadata: {
          e48: { limit: { context: 256_000, output: 48_000 }, modalities: { input: ['text'] } },
        },
      }),
      profile({
        id: 'unstated-64k',
        models: ['u64'],
        modelMetadata: { u64: { limit: { context: 64_000 }, modalities: { input: ['text'] } } },
      }),
      profile({
        id: 'explicit-64k-48k',
        models: ['e64'],
        modelMetadata: {
          e64: { limit: { context: 64_000, output: 48_000 }, modalities: { input: ['text'] } },
        },
      }),
    ]);
    for (const pair of [
      [
        { id: 'u', providerProfileId: 'unstated-256k', providerModel: 'u256' },
        { id: 'e', providerProfileId: 'explicit-48k', providerModel: 'e48' },
      ],
      [
        { id: 'e', providerProfileId: 'explicit-48k', providerModel: 'e48' },
        { id: 'u', providerProfileId: 'unstated-256k', providerModel: 'u256' },
      ],
    ]) {
      const [resolved] = resolveLogicalModelCatalog(
        gateway({
          id: 'mixed-256k',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: pair,
        }),
        mixedUnstatedAndLarge
      );
      expect(resolved?.contract).toMatchObject({ context: 256_000, output: 32_000 });
      expect(resolved?.modelParameters).toMatchObject({
        contextWindow: 256_000,
        maxOutputTokens: 32_000,
      });
    }
    const [resolved64kMixed] = resolveLogicalModelCatalog(
      gateway({
        id: 'mixed-64k',
        contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
        routes: [
          { id: 'u', providerProfileId: 'unstated-64k', providerModel: 'u64' },
          { id: 'e', providerProfileId: 'explicit-64k-48k', providerModel: 'e64' },
        ],
      }),
      mixedUnstatedAndLarge
    );
    expect(resolved64kMixed?.modelParameters).toMatchObject({
      contextWindow: 64_000,
      maxOutputTokens: 16_000,
    });
  });

  it('keeps transiently unavailable shipped subscription bounds without selecting it, excludes signed-out, and blocks start when no ready member remains', () => {
    const directOfficial = profile({
      id: 'openai-official',
      kind: 'direct',
      vendor: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-6.2-sol'],
      modelMetadata: {
        'gpt-6.2-sol': {
          limit: { context: 128_000, output: 4_096 },
          modalities: { input: ['text', 'image'], output: ['text'] },
        },
      },
    });
    const codexOfficial = profile({
      id: 'codex-official',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['gpt-6.2-sol'],
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'slot-1' } } },
      modelMetadata: {
        'gpt-6.2-sol': {
          limit: { context: 64_000, output: 2_048 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
    });
    const presetCore: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
          routes: 'preset',
        },
      ],
    };
    const explicitControl: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'explicit',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'explicit',
          displayName: 'Explicit',
          contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
          routes: [
            { id: 'codex', providerProfileId: 'codex-official', providerModel: 'gpt-6.2-sol' },
            { id: 'direct', providerProfileId: 'openai-official', providerModel: 'gpt-6.2-sol' },
          ],
        },
      ],
    };
    const bothProviders = new ProviderRegistry([directOfficial, codexOfficial]);

    const presetEntry = (
      resolved:
        | {
            readonly preset?:
              | {
                  readonly presetEntries: readonly {
                    readonly provider: string;
                    readonly model: string;
                    readonly status: string;
                    readonly reason?: string | undefined;
                  }[];
                }
              | undefined;
          }
        | undefined,
      provider: string
    ) => resolved?.preset?.presetEntries.find((entry) => entry.provider === provider);

    for (const cfg of [presetCore, explicitControl]) {
      // Transient vault unavailability bounds limits to 64k/2048 without selecting Codex.
      const [transientModel] = resolveLogicalModelCatalog(
        cfg,
        bothProviders,
        { gatewayUnavailableReason: () => 'subscription_vault_unavailable' },
        () => true,
        SUPPLIED_MODEL_PRESETS
      );
      expect(hasSelectableAvailableLeaf(transientModel!)).toBe(true);
      expect(transientModel?.modelParameters).toMatchObject({
        contextWindow: 64_000,
        maxOutputTokens: 2_048,
        inputModalities: ['text'],
      });
      expect(
        planLogicalModel(transientModel!, [], () => true)
          .filter((s) => s.selected)
          .map((s) => s.route.providerProfileId)
      ).toEqual(['openai-official']);
      if (cfg === presetCore) {
        expect(presetEntry(transientModel, 'openai-codex')).toEqual({
          provider: 'openai-codex',
          model: 'gpt-6.2-sol',
          status: 'unused',
          reason: 'provider_temporarily_unavailable',
        });
        expect(presetEntry(transientModel, 'openai')).toEqual({
          provider: 'openai',
          model: 'gpt-6.2-sol',
          status: 'active',
        });
      }

      // Recovery keeps the exact same 64k/2048 bounds and makes Codex selectable first.
      const [recoveredModel] = resolveLogicalModelCatalog(
        cfg,
        bothProviders,
        { gatewayUnavailableReason: () => null },
        () => true,
        SUPPLIED_MODEL_PRESETS
      );
      expect(recoveredModel?.modelParameters).toMatchObject({
        contextWindow: 64_000,
        maxOutputTokens: 2_048,
        inputModalities: ['text'],
      });
      expect(
        planLogicalModel(recoveredModel!, [], () => true)
          .filter((s) => s.selected)
          .map((s) => s.route.providerProfileId)
      ).toEqual(['codex-official', 'openai-official']);
      if (cfg === presetCore) {
        expect(presetEntry(recoveredModel, 'openai-codex')).toEqual({
          provider: 'openai-codex',
          model: 'gpt-6.2-sol',
          status: 'active',
        });
      }

      // Signed-out subscription stays excluded so direct keeps 128k/4096/text+image.
      const [loggedOutModel] = resolveLogicalModelCatalog(
        cfg,
        bothProviders,
        { gatewayUnavailableReason: () => 'subscription_account_logged_out' },
        () => true,
        SUPPLIED_MODEL_PRESETS
      );
      expect(hasSelectableAvailableLeaf(loggedOutModel!)).toBe(true);
      expect(loggedOutModel?.modelParameters).toMatchObject({
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        inputModalities: ['text', 'image'],
      });
      if (cfg === presetCore) {
        expect(presetEntry(loggedOutModel, 'openai-codex')).toEqual({
          provider: 'openai-codex',
          model: 'gpt-6.2-sol',
          status: 'unused',
          reason: 'provider_not_connected',
        });
      }
    }

    // Preset tier with only a transiently unavailable subscription cannot start now and reports
    // the entry as unused (temporarily unavailable) rather than active or not connected.
    const onlyCodex = new ProviderRegistry([codexOfficial]);
    const [aloneModel] = resolveLogicalModelCatalog(
      presetCore,
      onlyCodex,
      { gatewayUnavailableReason: () => 'subscription_vault_unavailable' },
      () => true,
      SUPPLIED_MODEL_PRESETS
    );
    expect(hasSelectableAvailableLeaf(aloneModel!)).toBe(false);
    expect(aloneModel?.routes).toMatchObject([
      {
        providerProfileId: 'codex-official',
        available: false,
        unavailableReason: 'subscription_vault_unavailable',
      },
    ]);
    expect(presetEntry(aloneModel, 'openai-codex')).toEqual({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      status: 'unused',
      reason: 'provider_temporarily_unavailable',
    });
    expect(planLogicalModel(aloneModel!, [], () => true).filter((s) => s.selected)).toEqual([]);
    expect(
      summarizeGatewayModelSupply(
        {
          gatewayConfig: presetCore,
          providerRegistry: onlyCodex,
          modelPresets: SUPPLIED_MODEL_PRESETS,
        },
        { gatewayUnavailableReason: () => 'subscription_vault_unavailable' },
        () => true
      )
    ).toEqual({ available: false });

    // Mixed official Codex profiles for the same preset entry: one temporarily unavailable
    // (tighter 64k/2048 bounds) and one serving (128k/4096) keeps the entry active, retains
    // both routes and tighter transient bounds, and selects only the serving profile.
    const codexReady = profile({
      id: 'codex-ready',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['gpt-6.2-sol'],
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'slot-2' } } },
      modelMetadata: {
        'gpt-6.2-sol': {
          limit: { context: 128_000, output: 4_096 },
          modalities: { input: ['text', 'image'], output: ['text'] },
        },
      },
    });
    const mixedCodex = new ProviderRegistry([codexOfficial, codexReady]);
    const [mixedModel] = resolveLogicalModelCatalog(
      presetCore,
      mixedCodex,
      {
        gatewayUnavailableReason: ({ accountSlotId }) =>
          accountSlotId === 'slot-1' ? 'subscription_vault_unavailable' : null,
      },
      () => true,
      SUPPLIED_MODEL_PRESETS
    );
    expect(hasSelectableAvailableLeaf(mixedModel!)).toBe(true);
    expect(presetEntry(mixedModel, 'openai-codex')).toEqual({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      status: 'active',
    });
    expect(mixedModel?.routes).toMatchObject([
      {
        providerProfileId: 'codex-official',
        available: false,
        unavailableReason: 'subscription_vault_unavailable',
      },
      {
        providerProfileId: 'codex-ready',
        available: true,
        unavailableReason: null,
      },
    ]);
    expect(mixedModel?.modelParameters).toMatchObject({
      contextWindow: 64_000,
      maxOutputTokens: 2_048,
      inputModalities: ['text'],
    });
    expect(
      planLogicalModel(mixedModel!, [], () => true)
        .filter((s) => s.selected)
        .map((s) => s.route.providerProfileId)
    ).toEqual(['codex-ready']);
  });

  it('ignores unselected non-Codex concrete, nested, and ambiguous Codex siblings in harness manual mode', () => {
    const codexA = profile({
      id: 'codex-a',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['gpt-5.4'],
      modelMetadata: {
        'gpt-5.4': {
          limit: { context: 128_000, output: 16_000 },
          modalities: { input: ['text', 'image'], output: ['text'] },
          reasoning: true,
        },
      },
    });
    const codexB = profile({
      id: 'codex-b',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['gpt-5.3'],
      modelMetadata: {
        'gpt-5.3': {
          limit: { context: 128_000, output: 16_000 },
          modalities: { input: ['text'], output: ['text'] },
          reasoning: true,
        },
      },
    });
    const config: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'picked-codex',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'non-codex-group',
          displayName: 'Non Codex',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [{ id: 'other', providerProfileId: 'primary', providerModel: 'rich' }],
        },
        {
          id: 'picked-codex',
          displayName: 'Picked Codex',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routing: { strategy: 'manual', pick: 'codex-a' },
          routes: [
            { id: 'non-codex-concrete', providerProfileId: 'primary', providerModel: 'rich' },
            { id: 'non-codex-nested', logicalModelId: 'non-codex-group' },
            { id: 'other-codex', providerProfileId: 'codex-b', providerModel: 'gpt-5.3' },
            { id: 'codex-a', providerProfileId: 'codex-a', providerModel: 'gpt-5.4' },
          ],
        },
      ],
    };
    const providers = new ProviderRegistry([richPrimary, codexA, codexB]);
    const [resolved] = resolveHarnessLogicalModelCatalog(config, providers, ['picked-codex']);
    expect(resolved?.id).toBe('picked-codex');
    expect(resolved?.modelParameters).toEqual({
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      inputModalities: ['text', 'image'],
      reasoning: true,
    });
    expect(resolveHarnessLogicalModelCatalog(config, providers, 'all').map((m) => m.id)).toEqual([
      'picked-codex',
    ]);
  });

  it('ignores unpicked manual empty preset and smaller nested branches in empty reasons, supply summary, and contract', () => {
    const config: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'picked',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'pro',
          displayName: 'Pro',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: 'preset',
        },
        {
          id: 'smaller',
          displayName: 'Smaller',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [{ id: 'mid', providerProfileId: 'mid', providerModel: 'mid' }],
        },
        {
          id: 'picked',
          displayName: 'Picked',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routing: { strategy: 'manual' },
          routes: [
            { id: 'primary', providerProfileId: 'primary', providerModel: 'rich' },
            { id: 'unpicked-pro', logicalModelId: 'pro' },
            { id: 'unpicked-smaller', logicalModelId: 'smaller' },
          ],
        },
      ],
    };
    const providers = new ProviderRegistry([richPrimary, midText]);
    const catalog = resolveLogicalModelCatalog(
      config,
      providers,
      undefined,
      undefined,
      SUPPLIED_MODEL_PRESETS
    );
    const picked = catalog.find((m) => m.id === 'picked')!;
    expect(collectEmptyPresetReasons(picked)).toEqual([]);
    expect(picked.modelParameters).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      inputModalities: ['text', 'image'],
      reasoning: true,
    });
    expect(picked.reasoningEffortLevels).toEqual(['low', 'high']);
    expect(
      summarizeGatewayModelSupply({
        gatewayConfig: config,
        providerRegistry: providers,
        modelPresets: SUPPLIED_MODEL_PRESETS,
      })
    ).toEqual({ available: true });
  });

  it('does not silently skip a usable nested preset leaf that violates the parent compaction threshold', () => {
    const officialOpenAi = profile({
      id: 'openai-official',
      kind: 'direct',
      vendor: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-6.2-sol'],
      modelMetadata: {
        'gpt-6.2-sol': {
          limit: { context: 100_000, output: 16_000 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
    });
    const config: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'strict-parent',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 40_000 }],
          routes: 'preset',
        },
        {
          id: 'strict-parent',
          displayName: 'Strict Parent',
          contextManagement: [{ type: 'compaction', compactThreshold: 90_000 }],
          routes: [{ id: 'nested-core', logicalModelId: 'core' }],
        },
      ],
    };
    const providers = new ProviderRegistry([officialOpenAi]);
    expect(() =>
      resolveLogicalModelCatalog(config, providers, undefined, undefined, SUPPLIED_MODEL_PRESETS)
    ).toThrow('Logical model context management exceeds a route limit: strict-parent.');
  });

  it('classifies model unavailability into away, not ready, and unreadable catalog from one route table', () => {
    const localProfile = profile({
      id: 'local-ollama',
      kind: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: ['qwen3:8b'],
      extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
    });
    const config: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'local-chat',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'local-chat',
          displayName: 'Local Chat',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [{ id: 'r1', providerProfileId: 'local-ollama', providerModel: 'qwen3:8b' }],
        },
        {
          id: 'picked-settings',
          displayName: 'Picked Settings',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routing: { strategy: 'manual', pick: 'missing' },
          routes: [
            { id: 'missing', providerProfileId: 'missing-profile', providerModel: 'none' },
            { id: 'starting', providerProfileId: 'local-ollama', providerModel: 'qwen3:8b' },
          ],
        },
      ],
    };
    const providers = new ProviderRegistry([localProfile]);

    const probeState: { reason: 'local_backend_starting' | 'local_model_not_downloaded' } = {
      reason: 'local_backend_starting',
    };
    onTestFinished(() => registerLocalSupplyProbe(undefined));
    registerLocalSupplyProbe(() => ({
      available: false,
      reason: probeState.reason,
      baseUrl: null,
    }));

    const startingCatalog = resolveLogicalModelCatalog(config, providers);
    const startingModel = startingCatalog.find((m) => m.id === 'local-chat')!;
    const away = logicalModelRefusal(config, 'local-chat', 'all', false, { model: startingModel });
    expect(away).toMatchObject({ code: 'model_away' });
    expect(away?.message).not.toContain('local-ollama');
    expect(away?.message).not.toContain('qwen3:8b');

    // A transient route that manual pick excludes does not count as away.
    const pickedModel = startingCatalog.find((m) => m.id === 'picked-settings')!;
    const pickedRefusal = logicalModelRefusal(config, 'picked-settings', 'all', false, {
      model: pickedModel,
    });
    expect(pickedRefusal).toMatchObject({ code: 'model_not_ready' });

    probeState.reason = 'local_model_not_downloaded';
    const notDownloadedCatalog = resolveLogicalModelCatalog(config, providers);
    const notDownloadedModel = notDownloadedCatalog.find((m) => m.id === 'local-chat')!;
    const notReady = logicalModelRefusal(config, 'local-chat', 'all', false, {
      model: notDownloadedModel,
    });
    expect(notReady).toMatchObject({ code: 'model_not_ready' });
    expect(away?.message).not.toBe(notReady?.message);

    const unreadable = logicalModelRefusal(config, 'local-chat', 'all', false, {
      catalogFailed: true,
    });
    expect(unreadable).toMatchObject({ code: 'model_catalog_unreadable' });
    expect(unreadable?.message).not.toBe(notReady?.message);
    expect(unreadable?.message).not.toBe(away?.message);
    expect(unreadable?.message).not.toContain('has no usable provider now');
  });
});
