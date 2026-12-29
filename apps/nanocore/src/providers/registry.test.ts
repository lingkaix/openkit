import { describe, expect, it } from 'vitest';

import type { ProviderProfile } from '../config/providers-loader.js';
import { resolveProviderProfileToLLMConfig } from './llm-config.js';
import { ProviderRegistry } from './registry.js';

// The cast admits the future spelling to unchanged typed consumers so RED is behavioral.
const llmGatewayKind = 'llm-gateway' as ProviderProfile['kind'];

describe('ProviderRegistry', () => {
  it('lists and gets loaded provider profiles', () => {
    const registry = new ProviderRegistry([
      {
        baseUrl: 'https://api.openai.com/v1',
        displayName: 'OpenAI',
        id: 'openai',
        kind: 'direct',
        models: ['gpt-5.1'],
        secretRef: 'env:OPENAI_API_KEY',
      },
    ]);

    expect(registry.list()).toEqual([
      expect.objectContaining({
        displayName: 'OpenAI',
        id: 'openai',
      }),
    ]);
    expect(registry.get('openai')).toEqual(
      expect.objectContaining({
        displayName: 'OpenAI',
        id: 'openai',
      })
    );
    expect(registry.get('missing')).toBeNull();
  });

  it('summarizes providers without secret refs or URL auth components', () => {
    const registry = new ProviderRegistry([
      {
        baseUrl: 'https://FAKE_user:FAKE_password@example.com/v1',
        defaultModel: 'gpt-5.1',
        displayName: 'Redacted Provider',
        id: 'redacted',
        kind: 'direct',
        models: ['gpt-5.1'],
        readiness: { status: 'ready' },
        secretRef: 'env:SECRET_VALUE',
      },
      {
        displayName: 'Codex Subscription',
        extensions: {
          openkit: { subscriptionAccount: { accountSlotId: 'default' } },
        },
        id: 'codex-work',
        kind: 'oauth',
        models: ['openai-codex/gpt-5.6-sol'],
        vendor: 'openai-codex',
      },
    ]);

    const summary = registry.summarize();

    expect(summary[1]?.subscriptionAccount).toEqual({
      subscriptionProviderId: 'openai-codex',
      accountSlotId: 'default',
    });
    expect(summary[0]?.metadataKey).toBe('redacted');
    expect
      .soft(
        summary.map(({ metadataKey, modelDetails, subscriptionAccount, ...existing }) => existing)
      )
      .toEqual([
        {
          baseUrl: 'https://example.com/v1',
          defaultModel: 'gpt-5.1',
          displayName: 'Redacted Provider',
          gatewayCapabilities: {
            chatCompletions: 'native',
            responses: 'bridged',
            decisions: 'bridged',
          },
          id: 'redacted',
          kind: 'direct',
          models: ['gpt-5.1'],
          readiness: { status: 'ready' },
        },
        {
          displayName: 'Codex Subscription',
          gatewayCapabilities: {
            chatCompletions: 'bridged',
            responses: 'native',
            decisions: 'bridged',
          },
          id: 'codex-work',
          kind: 'oauth',
          models: ['openai-codex/gpt-5.6-sol'],
        },
      ]);
    for (const provider of summary) {
      expect(provider).not.toHaveProperty('dispatchFamily');
    }
    expect(JSON.stringify(summary)).not.toContain('SECRET_VALUE');
    expect(JSON.stringify(summary)).not.toContain('FAKE_user:FAKE_password');
  });

  it('checks whether a provider has resolvable required credentials', async () => {
    const registry = new ProviderRegistry([
      {
        displayName: 'Hosted Missing',
        id: 'hosted-missing',
        kind: 'direct',
        models: ['gpt-5.1'],
        secretRef: 'env:MISSING_KEY',
      },
      {
        displayName: 'Hosted Ready',
        id: 'hosted-ready',
        kind: llmGatewayKind,
        models: ['model'],
        secretRef: 'env:READY_KEY',
      },
      {
        displayName: 'Hosted Without SecretRef',
        id: 'hosted-without-secret-ref',
        kind: 'direct',
        models: ['gpt-5.1'],
      },
      {
        displayName: 'Local',
        id: 'local',
        kind: 'local',
        models: ['llama3.2'],
      },
    ]);

    const resolveSecret = (secretRef: string): string | null =>
      secretRef === 'env:READY_KEY' ? 'sk-ready' : null;

    expect(await registry.hasResolvableCredentials('hosted-missing', resolveSecret)).toBe(false);
    expect(await registry.hasResolvableCredentials('hosted-ready', resolveSecret)).toBe(true);
    expect(
      await registry.hasResolvableCredentials('hosted-without-secret-ref', resolveSecret)
    ).toBe(false);
    expect(await registry.hasResolvableCredentials('local', resolveSecret)).toBe(true);
    expect(await registry.hasResolvableCredentials('unknown', resolveSecret)).toBeNull();
  });

  it('does not resolve env secret refs without an explicit credential resolver', async () => {
    process.env.READY_KEY = 'sk-ready';
    const registry = new ProviderRegistry([
      {
        displayName: 'Hosted Ready',
        id: 'hosted-ready',
        kind: llmGatewayKind,
        models: ['model'],
        secretRef: 'env:READY_KEY',
      },
    ]);

    try {
      expect(await registry.hasResolvableCredentials('hosted-ready')).toBe(false);
    } finally {
      delete process.env.READY_KEY;
    }
  });

  // V5 preserves the LLM-gateway class, including credentials, adapter, and endpoint capabilities.
  it('keeps llm-gateway credential requirements and LLM dispatch projection', async () => {
    const profile: ProviderProfile = {
      id: 'team-gateway',
      displayName: 'Team Gateway',
      kind: llmGatewayKind,
      baseUrl: 'https://gateway.example.invalid/v1',
      vendor: 'openrouter',
      models: ['fixture-model'],
    };
    const registry = new ProviderRegistry([profile]);

    expect(registry.get('team-gateway')).toEqual(profile);
    expect(registry.summarize()[0]?.kind).toBe('llm-gateway');
    expect(await registry.hasResolvableCredentials('team-gateway')).toBe(false);
    expect(await resolveProviderProfileToLLMConfig(profile)).toEqual({
      adapterId: 'openrouter',
      apiKey: null,
      baseUrl: 'https://gateway.example.invalid/v1',
      displayName: 'Team Gateway',
      gatewayCapabilities: {
        chatCompletions: 'native',
        responses: 'bridged',
        decisions: 'bridged',
      },
      id: 'team-gateway',
      models: ['fixture-model'],
      vendor: 'openrouter',
      requiresApiKey: true,
    });
  });
});
