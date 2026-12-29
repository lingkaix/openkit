import { describe, expect, it } from 'vitest';
import { providerKindDescriptor } from '../config/config-kind-descriptors.js';
import { ProviderProfileSchema } from '../config/providers-loader.js';
import { createProviderDiagnostics } from './diagnostics.js';

describe('Provider diagnostics', () => {
  it('blocks raw provider secrets and unknown required sections without leaking secrets', () => {
    const key = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'raw',
    } as const;
    const provider = {
      schemaVersion: 2,
      displayName: 'Raw',
      id: 'raw',
      kind: 'custom',
      models: ['raw-model'],
      credentialSource: { kind: 'none' },
    };
    expect(providerKindDescriptor.parseDocument(provider, key).document).toMatchObject(provider);
    for (const addition of [{ apiKey: 'sk-FAKE_43d0' }, { requiredFeatures: ['vendorFeature'] }]) {
      const parse = () => providerKindDescriptor.parseDocument({ ...provider, ...addition }, key);
      expect(parse).toThrow();
      expect(parse).not.toThrow(/sk-FAKE_43d0/);
    }
  });

  it('redacts provider profile secret references and env values from diagnostics snapshots', () => {
    const previousKey = process.env.CORE_OPENROUTER_API_KEY;
    process.env.CORE_OPENROUTER_API_KEY = 'sk-FAKE_315f';

    try {
      const profile = ProviderProfileSchema.parse({
        schemaVersion: 1,
        baseUrl: 'https://openrouter.ai/api/v1',
        defaultModel: 'openai/gpt-5.1',
        displayName: 'Core OpenRouter',
        id: 'core-openrouter',
        kind: 'llm-gateway',
        models: ['openai/gpt-5.1'],
        secretRef: 'env:CORE_OPENROUTER_API_KEY',
        vendor: 'openrouter',
      });
      const diagnostics = createProviderDiagnostics({ profiles: [profile], diagnostics: [] });
      const serialized = JSON.stringify(diagnostics);

      // The inert built-in local profiles are always loaded; only authored profiles are asserted.
      expect(
        diagnostics.redactedSnapshot.filter((profile) => !profile.id.startsWith('openkit-local-'))
      ).toEqual([
        expect.objectContaining({
          baseUrl: 'https://openrouter.ai/api/v1',
          id: 'core-openrouter',
        }),
      ]);
      expect(serialized).not.toContain('CORE_OPENROUTER_API_KEY');
      expect(serialized).not.toContain('sk-FAKE_315f');
    } finally {
      if (previousKey === undefined) {
        delete process.env.CORE_OPENROUTER_API_KEY;
      } else {
        process.env.CORE_OPENROUTER_API_KEY = previousKey;
      }
    }
  });
});
