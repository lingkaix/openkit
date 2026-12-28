// openkit-test-platform: posix
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AgentEnvironmentLlmModelParametersSchema,
  GATEWAY_PRESET_TIER_IDS,
} from '@openkit/config-schema';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
import { ensureConfigTemplateSurface } from '../storage/fs-layout.js';
import { createRuntimeConfigManager, loadRuntimeConfig } from './runtime-config.js';
import { RuntimeConfigFileService } from './runtime-config-files.js';

const roots: string[] = [];
const releasePlatforms = [
  { platform: 'linux/amd64', digest: `sha256:${'c'.repeat(64)}` },
  { platform: 'linux/arm64', digest: `sha256:${'d'.repeat(64)}` },
];

/** Copies the actual shipped templates into an isolated, credential-free Data Root. */
function freshDataRoot(releaseWorkerImage?: ReleaseWorkerImageResolution): string {
  const root = mkdtempSync(join(tmpdir(), 'openkit-shipped-tiers-'));
  roots.push(root);
  ensureConfigTemplateSurface(root, releaseWorkerImage ? { releaseWorkerImage } : undefined);
  return root;
}

/** Runs the Docker helper in seed-only mode against one disposable Data Root. */
function runAppSeedOnly(repoRoot: string, root: string): void {
  execFileSync('bash', [join(repoRoot, 'scripts', 'docker', 'run-app.sh')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      OPENKIT_APP_DATA_ROOT: root,
      OPENKIT_APP_SEED_ONLY: '1',
      OPENKIT_APP_PORT: '7089',
    },
    stdio: 'pipe',
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('shipped tier templates', () => {
  it('ships routes: "preset" tiers with zero unconnected warnings and coherent contracts per official provider', () => {
    const noKeys = createProviderCredentialConfigured({ fallback: () => null });
    const snapshot = loadRuntimeConfig(freshDataRoot(), { providerCredentialConfigured: noKeys });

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
    const root = freshDataRoot();
    const file = join(root, 'config', 'providers', 'openai-codex-subscription.provider.jsonc');
    const profile = parse(readFileSync(file + '.example', 'utf8'));
    profile.extensions.openkit.subscriptionAccount.accountSlotId = 'connected';
    writeFileSync(file, JSON.stringify(profile));
    const noKeys = createProviderCredentialConfigured({ fallback: () => null });
    const snapshot = loadRuntimeConfig(root, { providerCredentialConfigured: noKeys });
    expect(snapshot.diagnostics).toEqual([]);
    const presets = snapshot.modelPresets!;
    expect(presets).not.toBeNull();
    const catalog = resolveLogicalModelCatalog(
      snapshot.gatewayConfig,
      snapshot.providerRegistry,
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

    const root = freshDataRoot(bootIdentity1.workerImage);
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
          platforms: releasePlatforms,
        },
      })
    );
    ensureConfigTemplateSurface(root, {
      releaseWorkerImage: readBootReleaseIdentity(identityPath).workerImage,
    });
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

  it('uses the configured Gateway default model when creating a blank Agent file on a smart-only server', async () => {
    const root = freshDataRoot();
    writeFileSync(
      join(root, 'config', 'providers', 'local.provider.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'local-stub',
        displayName: 'Local Stub',
        kind: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        models: ['local-model'],
        modelMetadata: {
          'local-model': { limit: { context: 32_000, output: 4_096 }, tool_call: true },
        },
        readiness: { status: 'ready' },
      })
    );
    writeFileSync(
      join(root, 'config', 'gateway.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'smart',
        requiredFeatures: ['gateway.routing.v1'],
        logicalModels: [
          {
            id: 'smart',
            displayName: 'Legacy Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              { id: 'local', providerProfileId: 'local-stub', providerModel: 'local-model' },
            ],
          },
        ],
      })
    );
    const runtimeConfigManager = createRuntimeConfigManager({ dataRoot: root });
    const files = new RuntimeConfigFileService({
      dataRoot: root,
      userId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceIds: [],
      runtimeConfigManager,
      readRuntimeConfigStatus: () => runtimeConfigManager.status(),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    await files.createFile({ id: 'agents/custom.agent.jsonc', kind: 'agent' });
    const snapshot = loadRuntimeConfig(root);
    const created = snapshot.agentManifests.find((agent) => agent.id === 'custom')!;
    expect(created.models.preferredLogicalModelId).toBe('smart');
    const setup = resolveAgentSetup(created, {
      gatewayConfig: snapshot.gatewayConfig,
      providerRegistry: snapshot.providerRegistry,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    expect(setup.diagnostics).toEqual([]);
    expect(setup.setup?.logicalModels.preferredLogicalModelId).toBe('smart');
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
      const badRoot = freshDataRoot(badWorker);
      const badSnapshot = loadRuntimeConfig(badRoot);
      const badPi = badSnapshot.agentManifests.find((agent) => agent.id === 'agent_pi')!;
      expect(badPi.runtime.image).toMatchObject({
        kind: 'reference',
        ref: 'openkit/worker-runtimes:dev',
      });
    }

    // Boot 1 on broken tagged release (missing workerImage): Assistant works, shipped :dev Agent is blocked.
    const root = freshDataRoot(missingWorker);
    const snapshot = loadRuntimeConfig(root);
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

    // Boot 2 on the SAME root after restarting with a repaired valid tagged release:
    // copy-on-init preserves saved Agent files (does not rewrite them), and resolveAgentSetup
    // keeps the leftover :dev placeholder blocked with an actionable message naming the pinned ref.
    const piPath = join(root, 'config', 'agents', 'pi.agent.jsonc');
    const savedPiBytesBeforeRestart = readFileSync(piPath, 'utf8');
    ensureConfigTemplateSurface(root, { releaseWorkerImage: repairedWorker });
    expect(readFileSync(piPath, 'utf8')).toBe(savedPiBytesBeforeRestart);
    const afterRestartSnapshot = loadRuntimeConfig(root);
    const piAfterRestart = afterRestartSnapshot.agentManifests.find(
      (agent) => agent.id === 'agent_pi'
    )!;
    const stillBlocked = resolveAgentSetup(piAfterRestart, {
      gatewayConfig: afterRestartSnapshot.gatewayConfig,
      providerRegistry: afterRestartSnapshot.providerRegistry,
      providerCredentialConfigured: oneConnected,
      releaseWorkerImage: repairedWorker,
    });
    expect(stillBlocked.setup).toBeNull();
    expect(stillBlocked.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'agent_setup.release_worker_image_missing',
        message: expect.stringContaining(repairedPinRef),
      })
    );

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

    // Creating a blank Agent file on a tagged release with missing or invalid Worker image refuses explicitly.
    const runtimeConfigManager = createRuntimeConfigManager({ dataRoot: root });
    for (const badWorker of [missingWorker, taggedDigestWorker, schemeDigestWorker]) {
      const files = new RuntimeConfigFileService({
        dataRoot: root,
        userId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceIds: [],
        runtimeConfigManager,
        readRuntimeConfigStatus: () => runtimeConfigManager.status(),
        releaseWorkerImage: badWorker,
      });
      await expect(
        files.createFile({ id: 'agents/blank.agent.jsonc', kind: 'agent' })
      ).rejects.toMatchObject({
        code: 'release_worker_image_missing',
        status: 422,
      });
    }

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
      const diag = createSetupDiagnostics({
        dataRoot: root,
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

  it('lets scripts/docker/run-app.sh seed only config/boot.jsonc and preserve existing Boot bytes', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    const root = mkdtempSync(join(tmpdir(), 'openkit-run-app-seed-'));
    roots.push(root);

    runAppSeedOnly(repoRoot, root);

    // First start writes only the fresh Boot seed. No server.jsonc and no legacy template.
    // Deleted :750 server.jsonc exists: current owner
    // storage/fresh-core-defaults.contract.test.ts (S2 join only; not on origin/dev).
    // Deleted legacy template setup (ensureConfigTemplateSurface / loadRuntimeConfig defaults):
    // current owner storage/fresh-core-defaults.contract.test.ts (S2 join only).
    // Deleted :762 publicBaseUrl in a file: origin proof belongs to 9032 and is not asserted here.
    // Current owner for published publicBaseUrl: storage/s2-server-runtime-projection.contract.test.ts
    // (S2 join only; not on origin/dev).
    expect(readdirSync(join(root, 'config')).sort()).toEqual(['boot.jsonc']);
    expect(existsSync(join(root, 'config', 'server.jsonc'))).toBe(false);
    expect(existsSync(join(root, 'config', 'gateway.jsonc'))).toBe(false);
    expect(existsSync(join(root, 'config', 'internal-role-profiles.jsonc'))).toBe(false);
    expect(existsSync(join(root, 'config', 'providers'))).toBe(false);
    expect(existsSync(join(root, 'config', 'agents'))).toBe(false);
    expect(parse(readFileSync(join(root, 'config', 'boot.jsonc'), 'utf8'))).toEqual({
      schemaVersion: 1,
      mode: 'server',
    });

    const bootPath = join(root, 'config', 'boot.jsonc');
    const operatorBoot = `${JSON.stringify(
      {
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '127.0.0.1', port: 7099 } },
        vault: { encryptedFile: { keyFilePath: join(root, 'vault', 'master.key') } },
        nanohost: {
          bind: { host: '127.0.0.1', port: 7443 },
          credentialRef: 'nanohost-operator',
          credentialSlots: {
            A: {
              secretPath: join(root, 'nanohost', 'a.secret'),
              companionPath: join(root, 'nanohost', 'a.companion'),
            },
            B: {
              secretPath: join(root, 'nanohost', 'b.secret'),
              companionPath: join(root, 'nanohost', 'b.companion'),
            },
          },
          identityId: 'nanohost-operator',
          rendezvousUrl: 'https://nanohost.example.test',
        },
      },
      null,
      2
    )}\n`;
    writeFileSync(bootPath, operatorBoot);
    runAppSeedOnly(repoRoot, root);
    expect(readFileSync(bootPath, 'utf8')).toBe(operatorBoot);
    expect(existsSync(join(root, 'config', 'server.jsonc'))).toBe(false);
  });

  it('refuses an earlier-release root with server.jsonc alone or with a marker before any write', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

    for (const withMarker of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), 'openkit-run-app-earlier-'));
      roots.push(root);
      mkdirSync(join(root, 'config'), { recursive: true });
      const serverPath = join(root, 'config', 'server.jsonc');
      const serverBytes = `${JSON.stringify({ schemaVersion: 1, mode: 'server' }, null, 2)}\n`;
      writeFileSync(serverPath, serverBytes);
      let markerBytes: string | undefined;
      if (withMarker) {
        mkdirSync(join(root, 'server'), { recursive: true });
        markerBytes = `${JSON.stringify(
          {
            schemaVersion: 1,
            layoutVersion: 1,
            deploymentId: 'dep_00000000-0000-7000-8000-000000000071',
          },
          null,
          2
        )}\n`;
        writeFileSync(join(root, 'server', 'layout.json'), markerBytes);
      }

      const refused = spawnSync('bash', [join(repoRoot, 'scripts', 'docker', 'run-app.sh')], {
        cwd: repoRoot,
        env: {
          ...process.env,
          OPENKIT_APP_DATA_ROOT: root,
          OPENKIT_APP_SEED_ONLY: '1',
          OPENKIT_APP_PORT: '7089',
        },
        encoding: 'utf8',
      });
      expect(refused.status).not.toBe(0);
      expect(`${refused.stderr}${refused.stdout}`).toMatch(/earlier-release/);
      expect(readFileSync(serverPath, 'utf8')).toBe(serverBytes);
      expect(existsSync(join(root, 'config', 'boot.jsonc'))).toBe(false);
      if (markerBytes !== undefined) {
        expect(readFileSync(join(root, 'server', 'layout.json'), 'utf8')).toBe(markerBytes);
      }
    }
  });

  it('refuses a linked config directory before seeding Boot outside the Data Root', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    const root = mkdtempSync(join(tmpdir(), 'openkit-run-app-linked-config-'));
    const outside = mkdtempSync(join(tmpdir(), 'openkit-run-app-outside-config-'));
    roots.push(root, outside);
    const sentinelPath = join(outside, 'sentinel.txt');
    writeFileSync(sentinelPath, 'outside-sentinel\n');
    symlinkSync(outside, join(root, 'config'));

    const refused = spawnSync('bash', [join(repoRoot, 'scripts', 'docker', 'run-app.sh')], {
      cwd: repoRoot,
      env: {
        ...process.env,
        OPENKIT_APP_DATA_ROOT: root,
        OPENKIT_APP_SEED_ONLY: '1',
        OPENKIT_APP_PORT: '7089',
      },
      encoding: 'utf8',
    });
    expect(refused.status).not.toBe(0);
    expect(`${refused.stderr}${refused.stdout}`).toMatch(/ambiguous configuration directory/);
    expect(readFileSync(sentinelPath, 'utf8')).toBe('outside-sentinel\n');
    expect(existsSync(join(outside, 'boot.jsonc'))).toBe(false);
    expect(existsSync(join(root, 'config', 'boot.jsonc'))).toBe(false);
  });

  it('preserves operator gateway.jsonc and server.jsonc bytes when seeding into an empty agents folder and names missing core once without does-not-allow', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-custom-gateway-no-core-'));
    roots.push(root);
    mkdirSync(join(root, 'config', 'providers'), { recursive: true });
    mkdirSync(join(root, 'config', 'agents'), { recursive: true });
    const operatorServer = `${JSON.stringify({ schemaVersion: 1, mode: 'local' }, null, 2)}\n`;
    const operatorGateway = `${JSON.stringify(
      {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'smart',
        requiredFeatures: ['gateway.routing.v1'],
        logicalModels: [
          {
            id: 'smart',
            displayName: 'Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [{ id: 'primary', providerProfileId: 'custom', providerModel: 'm1' }],
          },
        ],
      },
      null,
      2
    )}\n`;
    const serverPath = join(root, 'config', 'server.jsonc');
    const gatewayPath = join(root, 'config', 'gateway.jsonc');
    writeFileSync(serverPath, operatorServer);
    writeFileSync(gatewayPath, operatorGateway);
    writeFileSync(
      join(root, 'config', 'providers', 'custom.provider.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'custom',
        displayName: 'Custom',
        kind: 'custom',
        baseUrl: 'https://example.test/v1',
        models: ['m1'],
        modelMetadata: { m1: { limit: { context: 128_000 } } },
        readiness: { status: 'ready' },
      })
    );

    ensureConfigTemplateSurface(root);
    expect(readFileSync(serverPath, 'utf8')).toBe(operatorServer);
    expect(readFileSync(gatewayPath, 'utf8')).toBe(operatorGateway);

    const snapshot = loadRuntimeConfig(root);
    expect(snapshot.agentManifests.length).toBeGreaterThan(0);
    for (const manifest of snapshot.agentManifests) {
      const result = resolveAgentSetup(manifest, {
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      expect(result.setup).toBeNull();
      expect(result.preferredLogicalModelId).toBe('core');
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe('agent_setup.logical_model_not_found');
      expect(result.diagnostics[0]?.message).toContain('core');
      expect(result.diagnostics[0]?.message).not.toContain('does not allow');
    }
  });
});
