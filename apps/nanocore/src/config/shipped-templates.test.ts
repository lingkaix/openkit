import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AgentEnvironmentLlmModelParametersSchema,
  GATEWAY_SHIPPED_TIER_IDS,
} from '@openkit/config-schema';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { modelOutputReserveTokens } from '../context/model-request-admission.js';
import { resolveInternalRoleProfile } from '../internal-agents/profile-resolver.js';
import {
  isResolvedLogicalModelConcreteRoute,
  resolveEffectiveModelMetadata,
  resolveLogicalModelCatalog,
} from '../llm/logical-models.js';
import { SHIPPED_MODEL_TIERS } from '../llm/shipped-model-tiers.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createProviderCredentialConfigured } from '../providers/vault-credential-resolver.js';
import { ensureConfigTemplateSurface } from '../storage/fs-layout.js';
import { loadRuntimeConfig } from './runtime-config.js';

const roots: string[] = [];

/** Copies the actual shipped templates into an isolated, credential-free Data Root. */
function freshDataRoot(releaseIdentityPath?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'openkit-shipped-tiers-'));
  roots.push(root);
  ensureConfigTemplateSurface(root, releaseIdentityPath ? { releaseIdentityPath } : undefined);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('shipped tier templates', () => {
  it('ships routes: "shipped" tiers with zero unconnected warnings and coherent contracts per official provider', () => {
    const noKeys = createProviderCredentialConfigured({ fallback: () => null });
    const snapshot = loadRuntimeConfig(freshDataRoot(), { providerCredentialConfigured: noKeys });

    expect(snapshot.diagnostics).toEqual([]);
    expect(snapshot.openKitConfig.defaults?.defaultAgentId).toBe('agent_pi');
    expect(snapshot.openKitConfig.knowledgeMaintenance).toBeUndefined();
    expect(snapshot.gatewayConfig.defaultLogicalModelId).toBe('core');
    expect(snapshot.gatewayConfig.titleLogicalModelId).toBe('lite');
    expect(snapshot.gatewayConfig.requiredFeatures).toContain('gateway.routing.v1');
    expect(snapshot.gatewayConfig.logicalModels.map((model) => model.id)).toEqual([
      ...GATEWAY_SHIPPED_TIER_IDS,
    ]);
    expect(snapshot.gatewayConfig.logicalModels.every((model) => model.routes === 'shipped')).toBe(
      true
    );

    const emptyCatalog = resolveLogicalModelCatalog(
      snapshot.gatewayConfig,
      snapshot.providerRegistry,
      undefined,
      noKeys
    );
    expect(emptyCatalog.every((model) => model.routes.length === 0)).toBe(true);
    expect(emptyCatalog.every((model) => Boolean(model.shipped?.emptyReason))).toBe(true);

    // Connecting any single shipped official provider fills every tier from SHIPPED_MODEL_TIERS
    // with zero warnings or unavailable entries from the remaining unconnected starter profiles.
    for (const providerId of ['openai', 'anthropic', 'google', 'xai', 'openrouter'] as const) {
      const profile = snapshot.providerRegistry.get(providerId)!;
      const singleConnected = (secretRef: string | undefined) =>
        secretRef !== undefined && secretRef === profile.secretRef;
      const catalog = resolveLogicalModelCatalog(
        snapshot.gatewayConfig,
        snapshot.providerRegistry,
        undefined,
        singleConnected
      );
      for (const tier of GATEWAY_SHIPPED_TIER_IDS) {
        const model = catalog.find((entry) => entry.id === tier)!;
        const expectedModels = SHIPPED_MODEL_TIERS[tier]
          .filter((entry) => entry.provider === providerId)
          .map((entry) => entry.model);
        expect(expectedModels.length, `${providerId}/${tier}`).toBeGreaterThan(0);
        expect(
          model.routes.map((route) => {
            if (!isResolvedLogicalModelConcreteRoute(route)) {
              throw new Error(`Expected concrete shipped route on ${model.id}`);
            }
            expect(route.providerProfileId).toBe(providerId);
            expect(route.available).toBe(true);
            expect(route.unavailableReason).toBeNull();
            return route.providerModel;
          })
        ).toEqual(expectedModels);
        expect(
          AgentEnvironmentLlmModelParametersSchema.safeParse(model.modelParameters).success
        ).toBe(true);
        expect(model.capabilities).toEqual(
          expect.arrayContaining(['chat-completions', 'responses', 'tool-calling'])
        );
        expect(model.routing).toEqual({ strategy: 'order' });
        for (const providerModel of expectedModels) {
          expect(profile.models).toContain(providerModel);
          const metadata = resolveEffectiveModelMetadata(profile, providerModel);
          expect(metadata.limit?.context).toBeGreaterThan(0);
          expect(metadata.limit?.output).toBeGreaterThan(0);
          const reserve =
            modelOutputReserveTokens(metadata.limit!.context!, metadata.limit!.output) ?? 0;
          expect(model.contextManagement.compactThreshold + reserve).toBeLessThanOrEqual(
            metadata.limit!.context!
          );
        }
      }
    }

    // Disabling a connected provider removes it cleanly from computed shipped tiers.
    const disabled = new ProviderRegistry(
      snapshot.providerRegistry.list().map((profile) => ({
        ...profile,
        readiness: { status: 'disabled' as const },
      }))
    );
    const unavailable = resolveLogicalModelCatalog(snapshot.gatewayConfig, disabled);
    expect(unavailable.every((model) => model.routes.length === 0)).toBe(true);
  });

  it('resolves every shipped Agent and internal-role profile against the shipped tiers', () => {
    const snapshot = loadRuntimeConfig(freshDataRoot());
    const openaiSecretRef = snapshot.providerRegistry.get('openai')!.secretRef;
    const oneConnected = (secretRef: string | undefined) =>
      secretRef !== undefined && secretRef === openaiSecretRef;

    expect(snapshot.agentManifests.map((manifest) => manifest.runtime.adapter).sort()).toEqual([
      'codex',
      'deepseek',
      'opencode',
      'pi',
    ]);
    for (const manifest of snapshot.agentManifests) {
      expect(manifest.models).toEqual({
        preferredLogicalModelId: 'core',
        allowedLogicalModelIds: 'all',
      });
      const result = resolveAgentSetup(manifest, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
      });
      expect(result.diagnostics).toEqual([]);
      expect(result.setup?.logicalModels.preferredLogicalModelId).toBe('core');
      expect(result.setup?.logicalModels.allowed.map((model) => model.id)).toEqual([
        ...GATEWAY_SHIPPED_TIER_IDS,
      ]);
      for (const model of result.setup!.logicalModels.allowed) {
        expect(model.modelParameters?.inputModalities).toContain('text');
      }
    }

    expect(snapshot.internalRoleProfiles.defaultLogicalModelId).toBe('core');
    expect(
      snapshot.internalRoleProfiles.profiles.map((profile) => ({
        id: profile.id,
        roleId: profile.roleId,
        preferred: profile.preferredLogicalModelId,
      }))
    ).toEqual([
      { id: 'assistant-default', roleId: 'assistant', preferred: 'core' },
      { id: 'knowledge-manager-default', roleId: 'knowledge-manager', preferred: 'flash' },
    ]);

    const assistant = resolveInternalRoleProfile({
      roleId: 'assistant',
      workspaceId: 'template-proof',
      profilesConfig: snapshot.internalRoleProfiles,
      gatewayConfig: snapshot.gatewayConfig,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured: oneConnected,
    });
    expect(assistant?.profile?.id).toBe('assistant-default');
    expect(assistant?.logicalModel.id).toBe('core');
    expect(assistant?.logicalModels.map((model) => model.id)).toEqual([
      'core',
      'pro',
      'flash',
      'lite',
    ]);

    const knowledge = resolveInternalRoleProfile({
      roleId: 'knowledge-manager',
      workspaceId: 'template-proof',
      profilesConfig: snapshot.internalRoleProfiles,
      gatewayConfig: snapshot.gatewayConfig,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured: oneConnected,
    });
    expect(knowledge?.profile?.id).toBe('knowledge-manager-default');
    expect(knowledge?.logicalModel.id).toBe('flash');
    expect(knowledge?.logicalModels.map((model) => model.id)).toEqual(['flash', 'core']);
  });

  it('seeds the release Worker image digest into fresh Agent templates without rewriting existing files', () => {
    const identityRoot = mkdtempSync(join(tmpdir(), 'openkit-release-worker-image-'));
    roots.push(identityRoot);
    const identityPath = join(identityRoot, 'release-identity.json');
    const releaseRef = `ghcr.io/lingkaix/openkit-worker-runtimes@sha256:${'a'.repeat(64)}`;
    writeFileSync(
      identityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.8',
        sourceCommit: 'b'.repeat(40),
        workerImage: {
          reference: releaseRef,
          platforms: [{ platform: 'linux/amd64', digest: `sha256:${'c'.repeat(64)}` }],
        },
      })
    );

    const root = freshDataRoot(identityPath);
    const snapshot = loadRuntimeConfig(root);
    expect(snapshot.agentManifests.length).toBe(4);
    for (const manifest of snapshot.agentManifests) {
      expect(manifest.runtime.image).toMatchObject({ kind: 'reference', ref: releaseRef });
    }

    // Re-running copy-on-init with a different release identity never rewrites an operator's Agent file.
    const piPath = join(root, 'config', 'agents', 'pi.agent.jsonc');
    const authoredPi = readFileSync(piPath, 'utf8').replace(releaseRef, 'custom/worker:pinned');
    writeFileSync(piPath, authoredPi);
    writeFileSync(
      identityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.9',
        sourceCommit: 'd'.repeat(40),
        workerImage: {
          reference: `ghcr.io/lingkaix/openkit-worker-runtimes@sha256:${'e'.repeat(64)}`,
          platforms: [],
        },
      })
    );
    ensureConfigTemplateSurface(root, { releaseIdentityPath: identityPath });
    expect(readFileSync(piPath, 'utf8')).toBe(authoredPi);
  });

  it('keeps the models of an earlier release usable when the present catalog does not list them', () => {
    // DA-1: these names stand in the configuration of installations, some from an earlier template.
    const root = freshDataRoot();
    const kept: Readonly<Record<string, readonly string[]>> = {
      'openrouter-default': ['poolside/laguna-s-2.1:free', 'cohere/north-mini-code:free'],
      'anthropic-worker-direct': ['claude-sonnet-4-5'],
      'openai-default': ['gpt-5-mini', 'o3'],
    };
    for (const [file, models] of Object.entries(kept)) {
      const path = join(root, 'config', 'providers', `${file}.provider.jsonc`);
      const authored = parse(readFileSync(path, 'utf8'));
      const { defaultModel: _default, ...profile } = authored;
      writeFileSync(path, JSON.stringify({ ...profile, models }));
    }
    const { diagnostics, providerRegistry } = loadRuntimeConfig(root);
    expect(diagnostics.filter(({ code }) => code === 'provider.unknown_model_context')).toEqual([]);
    for (const [id, model] of [
      ['openrouter', 'poolside/laguna-s-2.1:free'],
      ['anthropic', 'claude-sonnet-4-5'],
      ['openai', 'o3'],
    ] as const) {
      const metadata = resolveEffectiveModelMetadata(providerRegistry.get(id)!, model);
      expect(metadata.limit?.context, model).toBeGreaterThan(0);
      expect(metadata.tool_call, model).toBe(true);
    }
  });

  it('leaves all existing authored config, Provider and Agent bytes unchanged on copy-on-init', () => {
    const root = freshDataRoot();
    const config = join(root, 'config');
    const files = [
      'server.jsonc',
      'gateway.jsonc',
      'internal-role-profiles.jsonc',
      'model-catalog.jsonc',
      ...['providers', 'agents'].flatMap((directory) =>
        readdirSync(join(config, directory))
          .filter((file) => file.endsWith('.jsonc'))
          .map((file) => join(directory, file))
      ),
    ];
    const authored = files.map(
      (file) =>
        [file, `// Operator-authored ${file}\n${readFileSync(join(config, file), 'utf8')}`] as const
    );
    for (const [file, bytes] of authored) writeFileSync(join(config, file), bytes);
    ensureConfigTemplateSurface(root);
    for (const [file, bytes] of authored)
      expect(readFileSync(join(config, file), 'utf8')).toBe(bytes);
  });
});
