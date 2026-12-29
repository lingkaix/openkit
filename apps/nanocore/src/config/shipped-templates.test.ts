import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  AgentEnvironmentLlmModelParametersSchema,
  GATEWAY_PRESET_TIER_IDS,
  type GatewayConfig,
  type InternalRoleProfilesConfig,
  type ModelPresetsConfig,
  type OpenKitConfig,
  type ProviderConfigV2,
} from '@openkit/config-schema';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentManifest } from '../agents/manifest.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import {
  type ReleaseWorkerImageResolution,
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { createSetupDiagnostics } from '../diagnostics/setup.js';
import {
  resolveInternalRoleProfile,
  SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES,
} from '../internal-agents/profile-resolver.js';
import {
  isResolvedLogicalModelConcreteRoute,
  resolveEffectiveModelMetadata,
  resolveLogicalModelCatalog,
} from '../llm/logical-models.js';
import { modelOutputReserveTokens } from '../llm/model-request-admission.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createProviderCredentialConfigured } from '../providers/vault-credential-resolver.js';
import { findConfigTemplateFile } from '../storage/fs-layout.js';
import { loadVerifiedShippedCoreDefaults } from './fresh-core-defaults.js';
import type { ProviderProfile } from './providers-loader.js';

const roots: string[] = [];
const releasePlatforms = [
  { platform: 'linux/amd64', digest: `sha256:${'c'.repeat(64)}` },
  { platform: 'linux/arm64', digest: `sha256:${'d'.repeat(64)}` },
];

function providerProfileFromV2(document: ProviderConfigV2): ProviderProfile {
  return {
    id: document.id,
    kind: document.kind,
    vendor: document.vendor,
    displayName: document.displayName,
    ...(document.baseUrl !== undefined ? { baseUrl: document.baseUrl } : {}),
    models: document.models,
    ...(document.modelMetadata !== undefined ? { modelMetadata: document.modelMetadata } : {}),
    ...(document.credentialSource.kind === 'vault-key'
      ? { secretRef: document.credentialSource.secretRef }
      : {}),
    ...(document.credentialSource.kind === 'subscription'
      ? {
          subscriptionAccount: {
            subscriptionProviderId: document.credentialSource.subscriptionProviderId,
            accountSlotId: document.credentialSource.accountSlotId,
          },
        }
      : {}),
  };
}

/** Reads the committed source templates that fresh Core initialization uses. */
function shippedSnapshot(releaseWorkerImage?: ReleaseWorkerImageResolution): {
  readonly openKitConfig: OpenKitConfig;
  readonly gatewayConfig: GatewayConfig;
  readonly modelPresets: ModelPresetsConfig;
  readonly providerRegistry: ProviderRegistry;
  readonly agentManifests: AgentManifest[];
  readonly internalRoleProfiles: InternalRoleProfilesConfig;
  readonly diagnostics: readonly unknown[];
} {
  const defaults = loadVerifiedShippedCoreDefaults(releaseWorkerImage);
  const byKind = (kind: string) => defaults.filter((entry) => entry.key.kind === kind);
  const serverRuntime = byKind('server.runtime')[0]?.document as OpenKitConfig;
  const gatewayConfig = byKind('gateway')[0]?.document as GatewayConfig;
  const modelPresets = byKind('model-presets')[0]?.document as ModelPresetsConfig;
  const internalRoleProfiles = byKind('internal-roles')[0]?.document as InternalRoleProfilesConfig;
  const providerRegistry = new ProviderRegistry(
    byKind('provider').map((entry) => providerProfileFromV2(entry.document as ProviderConfigV2))
  );
  const agentManifests = byKind('agent').map((entry) => {
    const document = entry.document as Record<string, unknown>;
    return { ...document, schemaVersion: 1 } as unknown as AgentManifest;
  });
  return {
    openKitConfig: serverRuntime,
    gatewayConfig,
    modelPresets,
    providerRegistry,
    agentManifests,
    internalRoleProfiles,
    diagnostics: [],
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('shipped tier templates', () => {
  it('ships routes: "preset" tiers with zero unconnected warnings and coherent contracts per official provider', () => {
    const noKeys = createProviderCredentialConfigured({ fallback: () => null });
    const snapshot = shippedSnapshot();

    expect(snapshot.diagnostics).toEqual([]);
    expect(snapshot.openKitConfig.defaults?.defaultAgentId).toBe('agent_pi');
    expect(snapshot.openKitConfig.knowledgeMaintenance).toBeUndefined();
    expect(snapshot.gatewayConfig.defaultLogicalModelId).toBe('core');
    expect(snapshot.gatewayConfig.titleLogicalModelId).toBe('lite');
    expect(snapshot.gatewayConfig.requiredFeatures).toContain('gateway.routing.v1');
    expect(snapshot.gatewayConfig.logicalModels.map((model) => model.id)).toEqual([
      ...GATEWAY_PRESET_TIER_IDS,
    ]);
    expect(snapshot.gatewayConfig.logicalModels.every((model) => model.routes === 'preset')).toBe(
      true
    );
    const presets = snapshot.modelPresets!;
    expect(presets).not.toBeNull();

    const emptyCatalog = resolveLogicalModelCatalog(
      snapshot.gatewayConfig,
      snapshot.providerRegistry,
      undefined,
      noKeys,
      presets
    );
    expect(emptyCatalog.every((model) => model.routes.length === 0)).toBe(true);
    expect(emptyCatalog.every((model) => Boolean(model.preset?.emptyReason))).toBe(true);

    // Connecting any single shipped official provider fills every tier from model-presets.jsonc
    // with zero warnings or unavailable entries from the remaining unconnected starter profiles.
    for (const providerId of ['openai', 'anthropic', 'google', 'xai', 'openrouter'] as const) {
      const profile = snapshot.providerRegistry.get(providerId)!;
      const singleConnected = (secretRef: string | undefined) =>
        secretRef !== undefined && secretRef === profile.secretRef;
      const catalog = resolveLogicalModelCatalog(
        snapshot.gatewayConfig,
        snapshot.providerRegistry,
        undefined,
        singleConnected,
        presets
      );
      for (const tier of GATEWAY_PRESET_TIER_IDS) {
        const model = catalog.find((entry) => entry.id === tier)!;
        const expectedModels = presets.tiers[tier]
          .filter((entry) => entry.provider === providerId)
          .map((entry) => entry.model);
        expect(expectedModels.length, `${providerId}/${tier}`).toBeGreaterThan(0);
        expect(
          model.routes.map((route) => {
            if (!isResolvedLogicalModelConcreteRoute(route)) {
              throw new Error(`Expected concrete preset route on ${model.id}`);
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

    // Disabling a connected provider removes it cleanly from computed preset tiers.
    const disabled = new ProviderRegistry(
      snapshot.providerRegistry.list().map((profile) => ({
        ...profile,
        readiness: { status: 'disabled' as const },
      }))
    );
    const unavailable = resolveLogicalModelCatalog(
      snapshot.gatewayConfig,
      disabled,
      undefined,
      undefined,
      presets
    );
    expect(unavailable.every((model) => model.routes.length === 0)).toBe(true);
  });

  it('fills every preset tier with only the supplied ChatGPT subscription example', () => {
    const snapshot = shippedSnapshot();
    const templateRoot = dirname(findConfigTemplateFile('server.jsonc')!);
    const profile = parse(
      readFileSync(
        join(templateRoot, 'providers', 'openai-codex-subscription.provider.jsonc'),
        'utf8'
      )
    ) as ProviderProfile;
    profile.extensions = {
      openkit: { subscriptionAccount: { accountSlotId: 'connected' } },
    };
    const noKeys = createProviderCredentialConfigured({ fallback: () => null });
    const registry = new ProviderRegistry([...snapshot.providerRegistry.list(), profile]);
    expect(snapshot.diagnostics).toEqual([]);
    const presets = snapshot.modelPresets!;
    expect(presets).not.toBeNull();
    const catalog = resolveLogicalModelCatalog(
      snapshot.gatewayConfig,
      registry,
      {
        gatewayUnavailableReason: ({ subscriptionProviderId, accountSlotId }) =>
          subscriptionProviderId === 'openai-codex' && accountSlotId === 'connected'
            ? null
            : 'subscription_account_absent',
      },
      noKeys,
      presets
    );
    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      const model = catalog.find((entry) => entry.id === tier)!;
      const expected = presets.tiers[tier].filter((entry) => entry.provider === 'openai-codex');
      expect(expected.length).toBeGreaterThan(0);
      expect.soft(model.modelParameters?.contextWindow, tier).toBe(256_000);
      expect.soft(model.modelParameters?.maxOutputTokens, tier).toBe(128_000);
      expect.soft(model.routes, tier).toMatchObject(
        expected.map(({ model: id }) => ({
          providerProfileId: 'openai_codex',
          providerModel: 'openai-codex/' + id,
          available: true,
        }))
      );
    }
  });

  it('resolves every shipped Agent and internal-role profile against the preset tiers', () => {
    const snapshot = shippedSnapshot();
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
        modelPresets: snapshot.modelPresets,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      expect(result.diagnostics).toEqual([]);
      expect(result.setup?.logicalModels.preferredLogicalModelId).toBe('core');
      expect(result.setup?.logicalModels.allowed.map((model) => model.id)).toEqual([
        ...GATEWAY_PRESET_TIER_IDS,
      ]);
      for (const model of result.setup!.logicalModels.allowed) {
        expect(model.modelParameters?.inputModalities).toContain('text');
      }
    }

    expect(snapshot.internalRoleProfiles.defaultLogicalModelId).toBe('core');
    expect(snapshot.internalRoleProfiles.profiles).toEqual(SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES);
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
      modelPresets: snapshot.modelPresets,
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
      modelPresets: snapshot.modelPresets,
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
          platforms: releasePlatforms,
        },
      })
    );

    const bootIdentity1 = readBootReleaseIdentity(identityPath);
    expect(bootIdentity1.build).toEqual({
      releaseTag: 'v0.2.0-rc.8',
      sourceCommit: 'b'.repeat(40),
    });
    expect(bootIdentity1.workerImage).toEqual({
      status: 'pinned',
      reference: releaseRef,
      platforms: releasePlatforms,
      releaseTag: 'v0.2.0-rc.8',
    });

    const snapshot = shippedSnapshot(bootIdentity1.workerImage);
    expect(snapshot.agentManifests.length).toBe(4);
    for (const manifest of snapshot.agentManifests) {
      expect(manifest.runtime.image).toMatchObject({ kind: 'reference', ref: releaseRef });
    }
  });

  it('blocks dev-image Agents with a plain reason when a tagged release omits or corrupts workerImage, while keeping source builds and operator-pinned Agents usable', async () => {
    const identityRoot = mkdtempSync(join(tmpdir(), 'openkit-missing-release-worker-'));
    roots.push(identityRoot);
    const missingIdentityPath = join(identityRoot, 'missing-worker-release-identity.json');
    writeFileSync(
      missingIdentityPath,
      JSON.stringify({ releaseTag: 'v0.2.0-rc.8', sourceCommit: 'a'.repeat(40) })
    );
    const corruptIdentityPath = join(identityRoot, 'corrupt-worker-release-identity.json');
    writeFileSync(
      corruptIdentityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.8',
        sourceCommit: 'a'.repeat(40),
        workerImage: { reference: 'not-a-digest-ref' },
      })
    );
    const taggedDigestIdentityPath = join(identityRoot, 'tagged-digest-release-identity.json');
    writeFileSync(
      taggedDigestIdentityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.8',
        sourceCommit: 'a'.repeat(40),
        workerImage: {
          reference: `ghcr.io/lingkaix/openkit-worker-runtimes:latest@sha256:${'a'.repeat(64)}`,
        },
      })
    );
    const schemeDigestIdentityPath = join(identityRoot, 'scheme-digest-release-identity.json');
    writeFileSync(
      schemeDigestIdentityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.8',
        sourceCommit: 'a'.repeat(40),
        workerImage: {
          reference: `https://ghcr.io/lingkaix/openkit-worker-runtimes@sha256:${'a'.repeat(64)}`,
        },
      })
    );
    const wrongRepoDigestIdentityPath = join(identityRoot, 'wrong-repo-release-identity.json');
    writeFileSync(
      wrongRepoDigestIdentityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.8',
        sourceCommit: 'a'.repeat(40),
        workerImage: {
          reference: `ghcr.io/lingkaix/other-image@sha256:${'a'.repeat(64)}`,
        },
      })
    );
    const repairedPinRef = `ghcr.io/lingkaix/openkit-worker-runtimes@sha256:${'e'.repeat(64)}`;
    const repairedIdentityPath = join(identityRoot, 'repaired-release-identity.json');
    writeFileSync(
      repairedIdentityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.8',
        sourceCommit: 'a'.repeat(40),
        workerImage: {
          reference: repairedPinRef,
          platforms: releasePlatforms,
        },
      })
    );
    const sourceIdentityPath = join(identityRoot, 'source-build-identity.json');
    writeFileSync(
      sourceIdentityPath,
      JSON.stringify({ releaseTag: null, sourceCommit: 'a'.repeat(40) })
    );

    const missingWorker = readBootReleaseIdentity(missingIdentityPath).workerImage;
    const corruptWorker = readBootReleaseIdentity(corruptIdentityPath).workerImage;
    const taggedDigestWorker = readBootReleaseIdentity(taggedDigestIdentityPath).workerImage;
    const schemeDigestWorker = readBootReleaseIdentity(schemeDigestIdentityPath).workerImage;
    const wrongRepoWorker = readBootReleaseIdentity(wrongRepoDigestIdentityPath).workerImage;
    const repairedWorker = readBootReleaseIdentity(repairedIdentityPath).workerImage;
    const sourceWorker = readBootReleaseIdentity(sourceIdentityPath).workerImage;

    // Invalid repository/tag/scheme text with a valid digest is never seeded into fresh Agent files.
    for (const badWorker of [taggedDigestWorker, schemeDigestWorker, wrongRepoWorker]) {
      const badSnapshot = shippedSnapshot(badWorker);
      const badPi = badSnapshot.agentManifests.find((agent) => agent.id === 'agent_pi')!;
      expect(badPi.runtime.image).toMatchObject({
        kind: 'reference',
        ref: 'openkit/worker-runtimes:dev',
      });
    }

    // Boot 1 on broken tagged release (missing workerImage): Assistant works, shipped :dev Agent is blocked.
    const snapshot = shippedSnapshot(missingWorker);
    const openaiSecretRef = snapshot.providerRegistry.get('openai')!.secretRef;
    const oneConnected = (secretRef: string | undefined) =>
      secretRef !== undefined && secretRef === openaiSecretRef;

    // Assistant and internal roles still resolve even when the release Worker image record is missing.
    const assistant = resolveInternalRoleProfile({
      roleId: 'assistant',
      workspaceId: 'release-missing-worker',
      profilesConfig: snapshot.internalRoleProfiles,
      gatewayConfig: snapshot.gatewayConfig,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured: oneConnected,
      modelPresets: snapshot.modelPresets,
    });
    expect(assistant?.logicalModel.id).toBe('core');

    // A shipped Agent still pointing at :dev reports the missing/invalid release Worker image explicitly
    // using the startup fact alone, without reading release-identity.json again.
    const pi = snapshot.agentManifests.find((agent) => agent.id === 'agent_pi')!;
    for (const badWorker of [
      missingWorker,
      corruptWorker,
      taggedDigestWorker,
      schemeDigestWorker,
      wrongRepoWorker,
    ]) {
      const blocked = resolveAgentSetup(pi, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
        releaseWorkerImage: badWorker,
      });
      expect(blocked.setup).toBeNull();
      expect(blocked.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'agent_setup.release_worker_image_missing',
          message: expect.stringContaining('v0.2.0-rc.8'),
        })
      );
    }

    // Changing release-identity.json on disk after boot does not alter the captured startup fact
    // until a restart reads it again.
    writeFileSync(
      missingIdentityPath,
      JSON.stringify({
        releaseTag: 'v0.2.0-rc.8',
        sourceCommit: 'a'.repeat(40),
        workerImage: { reference: repairedPinRef, platforms: releasePlatforms },
      })
    );
    expect(
      resolveAgentSetup(pi, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
        releaseWorkerImage: missingWorker,
      }).diagnostics
    ).toContainEqual(
      expect.objectContaining({
        code: 'agent_setup.release_worker_image_missing',
        message: expect.stringContaining('does not include a pinned Worker image reference'),
      })
    );

    // An operator-pinned image stays ready on both broken and repaired releases, and a source build stays usable with :dev.
    const pinnedAgent = {
      ...pi,
      runtime: {
        ...pi.runtime,
        image: {
          kind: 'reference' as const,
          ref: repairedPinRef,
          pullPolicy: 'if-not-present' as const,
        },
      },
    };
    expect(
      resolveAgentSetup(pinnedAgent, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
        modelPresets: snapshot.modelPresets,
        releaseWorkerImage: missingWorker,
      }).diagnostics
    ).toEqual([]);
    expect(
      resolveAgentSetup(pinnedAgent, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
        modelPresets: snapshot.modelPresets,
        releaseWorkerImage: repairedWorker,
      }).diagnostics
    ).toEqual([]);
    expect(
      resolveAgentSetup(pi, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
        modelPresets: snapshot.modelPresets,
        releaseWorkerImage: sourceWorker,
      }).diagnostics
    ).toEqual([]);

    // Neither resolveAgentSetup nor createSetupDiagnostics reads release-identity.json on Main.
    const cjsRequire = createRequire(import.meta.url);
    const cjsFs = cjsRequire('node:fs') as typeof import('node:fs');
    const readSpy = vi.spyOn(cjsFs, 'readFileSync');
    const statSpy = vi.spyOn(cjsFs, 'statSync');
    const existsSpy = vi.spyOn(cjsFs, 'existsSync');
    syncBuiltinESMExports();
    try {
      const setupBlocked = resolveAgentSetup(pi, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
        modelPresets: snapshot.modelPresets,
        releaseWorkerImage: missingWorker,
      });
      expect(setupBlocked.setup).toBeNull();
      const diagRoot = mkdtempSync(join(tmpdir(), 'openkit-setup-diag-'));
      roots.push(diagRoot);
      const diag = createSetupDiagnostics({
        dataRoot: diagRoot,
        mode: 'server',
        openKitConfig: snapshot.openKitConfig,
        gatewayConfig: snapshot.gatewayConfig,
        modelPresets: snapshot.modelPresets,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: oneConnected,
        agentManifests: snapshot.agentManifests,
        runtimeConfig: {
          currentVersion: 1,
          loadedAt: '2026-12-26T00:00:00.000Z',
          lastReload: null,
          lastFailedReload: null,
          pendingRestart: [],
        },
        releaseWorkerImage: missingWorker,
      });
      expect(diag.agents.find((a) => a.id === 'agent_pi')?.readiness.status).toBe('blocked');
      expect(readSpy).not.toHaveBeenCalled();
      expect(statSpy).not.toHaveBeenCalled();
      expect(existsSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
      statSpy.mockRestore();
      existsSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });
});
