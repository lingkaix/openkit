import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadProviderProfiles } from '../config/providers-loader.js';
import { createProviderDiagnostics } from './diagnostics.js';

/**
 * Creates a temporary data root with a providers config directory.
 *
 * @returns Providers directory and data-root paths.
 */
function createProviderRoot(): { dataRoot: string; providersRoot: string } {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-provider-diagnostics-'));
  const providersRoot = join(dataRoot, 'config', 'providers');

  mkdirSync(providersRoot, { recursive: true });

  return { dataRoot, providersRoot };
}

describe('createProviderDiagnostics', () => {
  it('blocks raw provider secrets and unknown required sections without leaking secrets', () => {
    const { dataRoot, providersRoot } = createProviderRoot();
    writeFileSync(
      join(providersRoot, 'raw.provider.jsonc'),
      JSON.stringify({
        apiKey: 'sk-FAKE_43d0',
        displayName: 'Raw',
        id: 'raw',
        kind: 'direct',
        models: ['raw-model'],
      })
    );
    writeFileSync(
      join(providersRoot, 'required-extension.provider.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        displayName: 'Required Extension',
        extensions: {
          vendorFeature: { required: true },
        },
        id: 'required-extension',
        kind: 'custom',
        models: ['model'],
      })
    );

    const diagnostics = createProviderDiagnostics(loadProviderProfiles(dataRoot));

    expect(diagnostics.summaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'provider.invalid_profile',
          profileId: 'raw',
          status: 'blocked',
        }),
        expect.objectContaining({
          code: 'provider.unknown_required_extension',
          profileId: 'required-extension',
          status: 'blocked',
        }),
      ])
    );
    // The inert built-in local profiles are always loaded; only authored profiles are asserted.
    expect(
      diagnostics.redactedSnapshot
        .map((profile) => profile.id)
        .filter((id) => !id.startsWith('openkit-local-'))
    ).toEqual(['required-extension']);
    expect(JSON.stringify(diagnostics)).not.toContain('sk-FAKE_43d0');
  });

  it('redacts provider profile secret references and env values from diagnostics snapshots', () => {
    const previousKey = process.env.CORE_OPENROUTER_API_KEY;
    process.env.CORE_OPENROUTER_API_KEY = 'sk-FAKE_315f';

    try {
      const { dataRoot, providersRoot } = createProviderRoot();
      writeFileSync(
        join(providersRoot, 'core-openrouter.provider.jsonc'),
        JSON.stringify({
          schemaVersion: 1,
          baseUrl: 'https://openrouter.ai/api/v1',
          defaultModel: 'openai/gpt-5.1',
          displayName: 'Core OpenRouter',
          id: 'core-openrouter',
          kind: 'llm-gateway',
          models: ['openai/gpt-5.1'],
          secretRef: 'env:CORE_OPENROUTER_API_KEY',
          vendor: 'openrouter',
        })
      );
      const diagnostics = createProviderDiagnostics(loadProviderProfiles(dataRoot));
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
