import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDiagnosticsResponseSchema } from '@openkit/app-api-schemas';
import {
  AgentEnvironmentPackageSchema,
  AuthoredAgentConfigSchema,
  type GatewayConfig,
  GatewayConfigV1Schema,
  type ModelPresetsConfig,
  ProviderConfigV2Schema,
  type UserConfig,
  type WorkspaceConfig,
} from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { computeBootReadinessSnapshot } from '../bootstrap/readiness.js';
import {
  parseModelPresetsFromText,
  readSuppliedModelPresetsTemplate,
} from '../config/model-presets.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import {
  listConversationTargets,
  NEW_TASK_TARGET_REF,
  resolveConversationTargetForSubmission,
} from '../conversation/targets.js';
import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { resolveInternalRoleProfile } from '../internal-agents/profile-resolver.js';
import { registerLocalSupplyProbe } from '../local-ai/supply.js';
import { ProviderRegistry } from '../providers/registry.js';
import { buildWorkerEnvironmentPackage } from '../runtime/worker-package.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import type { AuthoredAgentConfig } from './manifest.js';
import {
  type AgentSetupResolverDependencies,
  resolveAgentSetup as resolveAgentSetupRaw,
} from './setup-resolver.js';

const SUPPLIED_MODEL_PRESETS: ModelPresetsConfig = parseModelPresetsFromText(
  readSuppliedModelPresetsTemplate(),
  'data-templates/config/model-presets.jsonc'
)!;

function resolveAgentSetup(
  manifest: AuthoredAgentConfig,
  dependencies: Omit<AgentSetupResolverDependencies, 'releaseWorkerImage'> & {
    readonly releaseWorkerImage?: AgentSetupResolverDependencies['releaseWorkerImage'];
  }
) {
  return resolveAgentSetupRaw(manifest, {
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    ...dependencies,
  });
}

function agentConfig(overrides: Partial<AuthoredAgentConfig> = {}): AuthoredAgentConfig {
  return {
    schemaVersion: 1,
    id: 'agent_codex_host',
    displayName: 'Codex Agent',
    models: {
      preferredLogicalModelId: 'reasoning',
      allowedLogicalModelIds: ['reasoning'],
    },
    runtime: {
      kind: 'codex',
      adapter: 'codex-app-server',
      binaries: [
        { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'node', path: '/usr/local/bin/node' },
        { id: 'codex', path: '/usr/local/bin/codex' },
      ],
      image: {
        kind: 'reference',
        pullPolicy: 'if-not-present',
        ref: 'ghcr.io/openkit/worker-codex:test',
      },
      version: '0.130.0',
    },
    extensions: {},
    ...overrides,
  } as AuthoredAgentConfig;
}

function providerRegistry(): ProviderRegistry {
  return new ProviderRegistry([
    {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'openai/gpt-5.1',
      displayName: 'Agent OpenRouter',
      id: 'agent-openrouter',
      kind: 'llm-gateway',
      models: ['openai/gpt-5.1'],
      secretRef: 'env:AGENT_OPENROUTER_API_KEY',
      vendor: 'openrouter',
    },
  ]);
}

function gatewayConfig(): GatewayConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    defaultLogicalModelId: 'reasoning',
    logicalModels: [
      {
        id: 'reasoning',
        displayName: 'Reasoning',
        contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
        routes: [
          {
            id: 'primary',
            providerProfileId: 'agent-openrouter',
            providerModel: 'openai/gpt-5.1',
          },
        ],
      },
    ],
    requiredFeatures: ['gateway.routing.v1'],
  };
}

describe('resolveAgentSetup', () => {
  it('blocks unsupported resource limits without dropping authored intent or exposing it', () => {
    const manifest = agentConfig({ resources: { 'private-resource-fixture': { limit: 2 } } });
    const original = structuredClone(manifest);
    const dependencies = { gatewayConfig: gatewayConfig(), providerRegistry: providerRegistry() };
    const result = resolveAgentSetup(manifest, dependencies);

    expect(result.setup).toBeNull();
    expect(result.diagnostics).toEqual([
      {
        agentId: manifest.id,
        code: 'agent_setup.unsupported_resources',
        message: `Agent ${manifest.id} declares resource limits that the Worker cannot enforce; leave resources empty or absent.`,
        severity: 'error',
      },
    ]);
    expect(manifest).toEqual(original);
    expect(JSON.stringify(result.diagnostics)).not.toContain('private-resource-fixture');

    for (const resources of [undefined, {}]) {
      const corrected = resolveAgentSetup(agentConfig({ resources }), dependencies);
      expect(corrected.diagnostics).toEqual([]);
      expect(corrected.setup).not.toBeNull();
    }
    expect(result.setup).toBeNull();
    expect(manifest).toEqual(original);
  });

  it.each(['api-key', 'subscription'])(
    'rechecks live %s supply on restoration and revocation',
    (kind) => {
      const baseProvider = providerRegistry().list()[0]!;
      const providers =
        kind === 'api-key'
          ? providerRegistry()
          : new ProviderRegistry([
              {
                ...baseProvider,
                kind: 'oauth',
                vendor: 'openai-codex',
                baseUrl: undefined,
                secretRef: undefined,
                extensions: {
                  openkit: { subscriptionAccount: { accountSlotId: 'private-slot-fixture' } },
                },
              },
            ]);
      let available = false;
      const keyCheck = vi.fn(() => available);
      const accountCheck = vi.fn(() => (available ? null : 'subscription_account_logged_out'));
      const dependencies = {
        gatewayConfig: gatewayConfig(),
        providerRegistry: providers,
        providerCredentialConfigured: keyCheck,
        subscriptionAccounts: { gatewayUnavailableReason: accountCheck },
      };

      const unavailable = resolveAgentSetup(agentConfig(), dependencies);
      expect(unavailable.setup).toBeNull();
      expect(unavailable.diagnostics).toContainEqual(
        expect.objectContaining({ code: 'agent_setup.logical_model_not_allowed' })
      );
      expect(JSON.stringify(unavailable.diagnostics)).not.toContain('private-slot-fixture');
      expect(JSON.stringify(unavailable.diagnostics)).not.toContain(baseProvider.secretRef);
      expect(keyCheck).toHaveBeenCalledTimes(kind === 'api-key' ? 1 : 0);
      expect(accountCheck).toHaveBeenCalledTimes(kind === 'subscription' ? 1 : 0);

      available = true;
      const restored = resolveAgentSetup(agentConfig(), dependencies);
      expect(restored.diagnostics).toEqual([]);
      expect(restored.setup?.logicalModels.preferredLogicalModelId).toBe('reasoning');
      expect(restored.setup?.logicalModels.allowed[0]?.routes[0]?.available).toBe(true);

      available = false;
      const revoked = resolveAgentSetup(agentConfig(), dependencies);
      expect(revoked.setup).toBeNull();
      expect(keyCheck).toHaveBeenCalledTimes(kind === 'api-key' ? 3 : 0);
      expect(accountCheck).toHaveBeenCalledTimes(kind === 'subscription' ? 3 : 0);
      if (kind === 'api-key') expect(keyCheck).toHaveBeenLastCalledWith(baseProvider.secretRef);
      else
        expect(accountCheck).toHaveBeenLastCalledWith({
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'private-slot-fixture',
        });
      expect(restored.setup?.logicalModels.allowed[0]?.routes[0]?.available).toBe(true);

      const failInspection = () => {
        throw new Error('private-owner-failure-fixture');
      };
      keyCheck.mockImplementation(failInspection);
      accountCheck.mockImplementation(failInspection);
      const failed = resolveAgentSetup(agentConfig(), dependencies);
      expect(failed.setup).toBeNull();
      expect(failed.diagnostics).toContainEqual(
        expect.objectContaining({ code: 'agent_setup.logical_model_not_found' })
      );
      expect(JSON.stringify(failed.diagnostics)).not.toContain('private-owner-failure-fixture');
    }
  );

  it.each(['manual', 'order'] as const)(
    'applies strategy=%s after live credential checks',
    (strategy) => {
      const baseProvider = providerRegistry().list()[0]!;
      const providers = new ProviderRegistry([
        baseProvider,
        { ...baseProvider, id: 'keyless-backup', kind: 'custom', secretRef: undefined },
      ]);
      const gateway = gatewayConfig();
      const model = gateway.logicalModels[0]!;
      if (!Array.isArray(model.routes)) throw new Error('Expected authored routes array');
      const keyCheck = vi.fn(() => false);
      const result = resolveAgentSetup(agentConfig(), {
        gatewayConfig: {
          ...gateway,
          logicalModels: [
            {
              ...model,
              routing: { strategy },
              routes: [
                model.routes[0]!,
                {
                  id: 'backup',
                  providerProfileId: 'keyless-backup',
                  providerModel: 'openai/gpt-5.1',
                },
              ],
            },
          ],
        },
        providerRegistry: providers,
        providerCredentialConfigured: keyCheck,
      });

      expect(keyCheck).toHaveBeenCalledTimes(1);
      if (strategy === 'order') {
        expect(result.diagnostics).toEqual([]);
        expect(result.setup?.logicalModels.allowed[0]?.routes).toEqual([
          expect.objectContaining({
            available: false,
            unavailableReason: 'provider_api_key_missing',
          }),
          expect.objectContaining({ available: true, unavailableReason: null }),
        ]);
      } else expect(result.setup).toBeNull();
    }
  );

  it.each(['manual', 'order', undefined] as const)(
    'uses a backup for setup only when strategy is not manual: %s',
    (strategy) => {
      const gateway = gatewayConfig();
      const model = gateway.logicalModels[0]!;
      const configured: GatewayConfig = {
        ...gateway,
        logicalModels: [
          {
            ...model,
            ...(strategy !== undefined ? { routing: { strategy } } : {}),
            routes: [
              {
                id: 'primary',
                providerProfileId: 'missing-provider',
                providerModel: 'openai/gpt-5.1',
              },
              {
                id: 'backup',
                providerProfileId: 'agent-openrouter',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
      };
      const result = resolveAgentSetup(agentConfig(), {
        gatewayConfig: configured,
        providerRegistry: providerRegistry(),
      });

      if (strategy === 'manual') {
        expect(result.setup).toBeNull();
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({ code: 'agent_setup.logical_model_not_allowed' })
        );
      } else {
        expect(result.diagnostics).toEqual([]);
        expect(result.setup?.logicalModels.preferredLogicalModelId).toBe('reasoning');
        expect(result.setup?.logicalModels.allowed[0]?.routes).toEqual([
          expect.objectContaining({ id: 'primary', available: false }),
          expect.objectContaining({ id: 'backup', available: true }),
        ]);
      }
    }
  );

  it('excludes dormant-only supply from all and admits it when its primary returns', () => {
    const gateway = gatewayConfig();
    const model = gateway.logicalModels[0]!;
    const configured: GatewayConfig = {
      ...gateway,
      logicalModels: [
        model,
        {
          ...model,
          id: 'primary-only',
          routing: { strategy: 'manual' },
          routes: [
            {
              id: 'primary',
              providerProfileId: 'restored-provider',
              providerModel: 'openai/gpt-5.1',
            },
            {
              id: 'backup',
              providerProfileId: 'agent-openrouter',
              providerModel: 'openai/gpt-5.1',
            },
          ],
        },
      ],
    };
    const manifest = agentConfig({
      models: { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: 'all' },
    });
    const providers = providerRegistry();
    const before = resolveAgentSetup(manifest, {
      gatewayConfig: configured,
      providerRegistry: providers,
    });
    expect(before.diagnostics).toEqual([]);
    expect(before.setup?.logicalModels.allowed.map((entry) => entry.id)).toEqual(['reasoning']);

    const after = resolveAgentSetup(manifest, {
      gatewayConfig: configured,
      providerRegistry: new ProviderRegistry([
        ...providers.list(),
        { ...providers.list()[0]!, id: 'restored-provider' },
      ]),
    });
    expect(after.diagnostics).toEqual([]);
    expect(after.setup?.logicalModels.allowed.map((entry) => entry.id)).toEqual([
      'reasoning',
      'primary-only',
    ]);
    expect(before.setup?.logicalModels.allowed.map((entry) => entry.id)).toEqual(['reasoning']);
  });

  it.each(['/usr/local/bin/node', '/usr/local/bin/openkit-worker-shim'])(
    'blocks setup before AEP construction when control binary %s is absent',
    (path) => {
      const manifest = agentConfig();
      const result = resolveAgentSetup(
        {
          ...manifest,
          runtime: {
            ...manifest.runtime,
            binaries: manifest.runtime.binaries.filter((binary) => binary.path !== path),
          },
        },
        { gatewayConfig: gatewayConfig(), providerRegistry: providerRegistry() }
      );

      expect(result.setup).toBeNull();
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          agentId: manifest.id,
          code: 'agent_setup.missing_control_binary',
          severity: 'error',
        }),
      ]);
    }
  );

  it('does not accept a control binary id at a different path or expose that path', () => {
    const manifest = agentConfig();
    const untrustedPath = '/private/worker/custom-node';
    const result = resolveAgentSetup(
      {
        ...manifest,
        runtime: {
          ...manifest.runtime,
          binaries: manifest.runtime.binaries.map((binary) =>
            binary.id === 'node' ? { ...binary, path: untrustedPath } : binary
          ),
        },
      },
      { gatewayConfig: gatewayConfig(), providerRegistry: providerRegistry() }
    );

    expect(result.setup).toBeNull();
    expect(result.diagnostics).toEqual([
      {
        agentId: manifest.id,
        code: 'agent_setup.missing_control_binary',
        message: `Agent ${manifest.id} must declare the required Worker control binary: node.`,
        severity: 'error',
      },
    ]);
    expect(JSON.stringify(result.diagnostics)).not.toContain(untrustedPath);
  });

  it.each(['explicit', 'all'])(
    'refuses an unavailable preferred model with an %s allowlist',
    (kind) => {
      const result = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'reasoning',
            allowedLogicalModelIds: kind === 'all' ? 'all' : ['reasoning'],
          },
        }),
        { gatewayConfig: gatewayConfig(), providerRegistry: new ProviderRegistry([]) }
      );

      expect(result.setup).toBeNull();
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'agent_setup.logical_model_not_allowed',
          severity: 'error',
        })
      );
    }
  );

  it('fails with a typed diagnostic when a logical model is missing', () => {
    const result = resolveAgentSetup(
      agentConfig({
        models: {
          preferredLogicalModelId: 'missing-model',
          allowedLogicalModelIds: ['missing-model'],
        },
      }),
      { gatewayConfig: gatewayConfig(), providerRegistry: providerRegistry() }
    );

    expect(result.setup).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'agent_setup.logical_model_not_found',
        message: expect.stringContaining('missing-model'),
        severity: 'error',
        agentId: 'agent_codex_host',
      })
    );
  });

  it('hides an unsupplied declared fallback model in an explicit allowlist without logical_model_not_found', () => {
    const gateway = gatewayConfig();
    const model = gateway.logicalModels[0]!;
    const dependencies = {
      gatewayConfig: {
        ...gateway,
        logicalModels: [
          model,
          {
            ...model,
            id: 'fallback',
            displayName: 'Fallback',
            routes: [
              {
                id: 'fallback-route',
                providerProfileId: 'missing-provider',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
      },
      providerRegistry: providerRegistry(),
    };
    const manifest = agentConfig({
      models: {
        preferredLogicalModelId: 'reasoning',
        allowedLogicalModelIds: ['reasoning', 'fallback'],
      },
    });
    const result = resolveAgentSetup(manifest, dependencies);
    expect(result.diagnostics).toEqual([]);
    expect(result.setup?.logicalModels.allowed.map((entry) => entry.id)).toEqual(['reasoning']);

    const requestedFallback = resolveAgentSetup(manifest, {
      ...dependencies,
      requestedLogicalModelId: 'fallback',
    });
    expect(requestedFallback.setup).toBeNull();
    expect(requestedFallback.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'agent_setup.logical_model_not_found' })
    );
    expect(requestedFallback.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'agent_setup.logical_model_not_allowed',
        message: expect.stringContaining('fallback'),
      })
    );
  });

  it('reports a disabled Gateway instead of a missing or disallowed model', () => {
    const result = resolveAgentSetup(agentConfig(), {
      gatewayConfig: { ...gatewayConfig(), enabled: false },
      providerRegistry: providerRegistry(),
    });

    expect(result.setup).toBeNull();
    expect(result.diagnostics).toEqual([
      {
        agentId: 'agent_codex_host',
        code: 'agent_setup.gateway_disabled',
        message:
          'Model "reasoning" has no usable provider now. An administrator can connect or check one in Models and providers.',
        severity: 'error',
      },
    ]);
  });

  it('returns the composed manifest and worker-visible logical models only', () => {
    const manifest = agentConfig({
      requiredFeatures: ['workspace.mount.fuse'],
      runtime: {
        adapter: 'future-adapter',
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
          { id: 'future-runtime', path: '/opt/future/bin/runtime' },
        ],
        image: {
          kind: 'reference',
          pullPolicy: 'never',
          ref: 'registry.example.com/openkit/worker-future:1.0.0',
        },
        kind: 'future-runtime',
        version: '1.0.0',
      },
    });
    const expectedManifest = structuredClone(manifest);
    const result = resolveAgentSetup(manifest, {
      gatewayConfig: gatewayConfig(),
      providerRegistry: providerRegistry(),
      supportedRequiredFeatures: ['workspace.mount.fuse'],
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.setup).toEqual({
      manifest: expect.objectContaining(expectedManifest),
      profileId: null,
      logicalModels: {
        preferredLogicalModelId: 'reasoning',
        allowed: [expect.objectContaining({ id: 'reasoning', displayName: 'Reasoning' })],
      },
    });
    expect(manifest).toEqual(expectedManifest);
    expect(JSON.stringify(result.setup)).not.toContain('AGENT_OPENROUTER_API_KEY');
  });

  it('resolves request preference before user and workspace preferences', () => {
    const alternateGateway: GatewayConfig = {
      ...gatewayConfig(),
      logicalModels: [
        ...gatewayConfig().logicalModels,
        {
          id: 'fast',
          displayName: 'Fast',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'agent-openrouter',
              providerModel: 'openai/gpt-5.1',
            },
          ],
        },
        {
          id: 'balanced',
          displayName: 'Balanced',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'agent-openrouter',
              providerModel: 'openai/gpt-5.1',
            },
          ],
        },
      ],
    };
    const workspaceConfig = {
      schemaVersion: 1,
      workspace: {
        name: 'Test',
        agents: [
          {
            agentId: 'agent_codex_host',
            preferredLogicalModelId: 'balanced',
            allowedLogicalModelIds: 'all',
            credentialBindings: [],
            skills: [],
            mcp: [],
          },
        ],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
    } satisfies WorkspaceConfig;
    const userConfig = {
      schemaVersion: 1,
      workspaces: [
        {
          workspaceId: 'workspace_test',
          logicalModelId: 'reasoning',
          internalRoles: [],
        },
      ],
    } satisfies UserConfig;

    const agent = agentConfig({
      models: { preferredLogicalModelId: 'balanced', allowedLogicalModelIds: 'all' },
    });
    const withRequest = resolveAgentSetup(agent, {
      gatewayConfig: alternateGateway,
      providerRegistry: providerRegistry(),
      requestedLogicalModelId: 'fast',
      userConfig,
      workspaceConfig,
      workspaceId: 'workspace_test',
    });
    expect(withRequest.setup?.logicalModels.preferredLogicalModelId).toBe('fast');
    expect(withRequest.setup?.logicalModels.allowed.map((model) => model.id)).toEqual([
      'reasoning',
      'fast',
      'balanced',
    ]);

    const withoutRequest = resolveAgentSetup(agent, {
      gatewayConfig: alternateGateway,
      providerRegistry: providerRegistry(),
      userConfig,
      workspaceConfig,
      workspaceId: 'workspace_test',
    });
    expect(withoutRequest.setup?.logicalModels.preferredLogicalModelId).toBe('reasoning');

    const withoutUser = resolveAgentSetup(
      agentConfig({
        models: { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: 'all' },
      }),
      {
        gatewayConfig: alternateGateway,
        providerRegistry: providerRegistry(),
        workspaceConfig,
        workspaceId: 'workspace_test',
      }
    );
    expect(withoutUser.setup?.logicalModels.preferredLogicalModelId).toBe('balanced');
  });

  it('binds one reusable credential requirement to each Workspace grant', () => {
    const manifest = agentConfig({
      sandbox: {
        credentialDeclarations: [
          {
            id: 'github_token',
            purpose: 'Authenticate GitHub CLI.',
            required: true,
            requirementId: 'github-token',
            targetEnvVarName: 'GITHUB_TOKEN',
            visibility: 'runtime-env',
          },
        ],
        filesystem: [],
        network: [],
      },
    });
    const workspaceConfig = (workspaceId: string, vaultGrantId?: string): WorkspaceConfig => ({
      schemaVersion: 1,
      workspace: {
        name: workspaceId,
        agents: [
          {
            agentId: 'agent_codex_host',
            credentialBindings: vaultGrantId
              ? [{ requirementId: 'github-token', vaultGrantId }]
              : [],
            mcp: [],
            skills: [],
          },
        ],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
    });

    const workspaceA = resolveAgentSetup(manifest, {
      gatewayConfig: gatewayConfig(),
      providerRegistry: providerRegistry(),
      workspaceConfig: workspaceConfig('Workspace A', 'grant_00000000-0000-7f83-847d-ca64a2c18901'),
    });
    const workspaceB = resolveAgentSetup(manifest, {
      gatewayConfig: gatewayConfig(),
      providerRegistry: providerRegistry(),
      workspaceConfig: workspaceConfig('Workspace B', 'grant_00000000-0000-785c-bf3c-88f756ef3a75'),
    });
    const missing = resolveAgentSetup(manifest, {
      gatewayConfig: gatewayConfig(),
      providerRegistry: providerRegistry(),
      workspaceConfig: workspaceConfig('Workspace missing'),
    });

    expect(workspaceA.setup?.manifest.sandbox?.credentialDeclarations).toEqual([
      expect.objectContaining({
        requirementId: 'github-token',
        vaultGrantId: 'grant_00000000-0000-7f83-847d-ca64a2c18901',
      }),
    ]);
    expect(workspaceB.setup?.manifest.sandbox?.credentialDeclarations).toEqual([
      expect.objectContaining({
        requirementId: 'github-token',
        vaultGrantId: 'grant_00000000-0000-785c-bf3c-88f756ef3a75',
      }),
    ]);
    expect(missing.setup).toBeNull();
    expect(missing.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'agent_setup.missing_credential_binding' })
    );
  });

  it('refuses conflicting exact Skill versions in the composed setup', () => {
    const result = resolveAgentSetup(
      AuthoredAgentConfigSchema.parse(
        agentConfig({
          skills: [{ id: 'review-skill', digest: `sha256:${'a'.repeat(64)}` }],
          profiles: [
            {
              id: 'selected',
              skills: [{ id: 'review-skill', digest: `sha256:${'b'.repeat(64)}` }],
              mcp: [],
            },
          ],
        })
      ),
      {
        selectedProfileId: 'selected',
        gatewayConfig: gatewayConfig(),
        providerRegistry: providerRegistry(),
      }
    );
    expect(result.setup).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'agent_setup.conflicting_skill_versions' })
    );
  });

  it('fails closed for unsupported required features', () => {
    const result = resolveAgentSetup(agentConfig({ requiredFeatures: ['workspace.mount.fuse'] }), {
      gatewayConfig: gatewayConfig(),
      providerRegistry: providerRegistry(),
    });

    expect(result.setup).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'agent_setup.unsupported_required_feature',
        message: 'Agent agent_codex_host requires unsupported feature: workspace.mount.fuse.',
        severity: 'error',
        agentId: 'agent_codex_host',
      })
    );
  });

  it('rejects an explicit default profile id that is absent from the manifest', () => {
    const result = resolveAgentSetup(
      agentConfig({
        defaultProfileId: 'missing-profile',
        profiles: [{ id: 'available-profile', skills: [], mcp: [] }],
      }),
      { gatewayConfig: gatewayConfig(), providerRegistry: providerRegistry() }
    );

    expect(result.setup).toBeNull();
    expect(result.diagnostics).toContainEqual({
      agentId: 'agent_codex_host',
      code: 'agent_setup.invalid_default_profile',
      message: 'Agent agent_codex_host profile missing-profile is not declared in profiles.',
      severity: 'error',
    });
  });
});

it.each([
  { base: 'high', selected: 'none', expected: 'none' },
  { base: 'high', selected: undefined, expected: 'high' },
  { base: undefined, selected: 'max', expected: 'max' },
  { base: undefined, selected: undefined, expected: undefined },
] as const)(
  'composes profile effort over the Agent default: %j',
  ({ base, selected, expected }) => {
    const config = agentConfig();
    const authored = {
      ...config,
      models: { ...config.models, reasoningEffort: base },
      profiles: [{ id: 'selected', reasoningEffort: selected, skills: [], mcp: [] }],
    };
    const result = resolveAgentSetup(authored, {
      gatewayConfig: gatewayConfig(),
      providerRegistry: providerRegistry(),
      selectedProfileId: 'selected',
    });
    expect(result.diagnostics).toEqual([]);
    if (expected === undefined)
      expect(result.setup?.manifest.models).not.toHaveProperty('reasoningEffort');
    else expect(result.setup?.manifest.models).toHaveProperty('reasoningEffort', expected);
  }
);

it('refuses unknown Agent and selected-profile effort through setup diagnostics', () => {
  for (const source of ['base', 'profile']) {
    const config = agentConfig();
    const invalid = {
      ...config,
      models: { ...config.models, ...(source === 'base' ? { reasoningEffort: 'default' } : {}) },
      profiles: [
        {
          id: 'selected',
          skills: [],
          mcp: [],
          ...(source === 'profile' ? { reasoningEffort: 'default' } : {}),
        },
      ],
    };
    const result = resolveAgentSetup(invalid as never, {
      gatewayConfig: gatewayConfig(),
      providerRegistry: providerRegistry(),
      selectedProfileId: 'selected',
    });
    expect(result.setup).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'agent_setup.invalid_reasoning_effort' })
    );
  }
});

/** Authored intent only; setup composition neither creates nor authorizes this grant. */
function authoredCodexLogin(allowed: 'all' | string[] = ['reasoning']) {
  const base = agentConfig();
  const parsed = AuthoredAgentConfigSchema.safeParse({
    ...base,
    runtime: { ...base.runtime, adapter: 'codex', version: '0.166.0' },
    models: { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: allowed },
    sandbox: {
      credentialDeclarations: [
        {
          id: 'codex-subscription',
          requirementId: 'codex-subscription',
          purpose: 'Use the explicitly reviewed Workspace Codex Login.',
          required: true,
          visibility: 'runtime-token',
          consumer: 'codex-login',
        },
      ],
      filesystem: [],
      network: [],
    },
  });
  expect(parsed.success).toBe(true);
  if (!parsed.success) throw new Error('The explicit authored Codex Login form was refused.');
  return parsed.data;
}

/** Supplies public configuration references, without simulating a canonical grant or use authority. */
function codexLoginComposition() {
  const nativeModel = 'gpt-5.1-codex';
  const providers = new ProviderRegistry([
    {
      id: 'codex-native-metadata',
      displayName: 'Codex native metadata',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: [nativeModel, 'gpt-5.1-codex-mini'],
      modelMetadata: Object.fromEntries(
        [nativeModel, 'gpt-5.1-codex-mini'].map((model) => [
          model,
          {
            family: 'codex-metadata-fixture',
            limit: { context: 128_000, output: 16_000 },
            modalities: { input: ['text', 'image'], output: ['text'] },
            reasoning: true,
            tool_call: true,
          },
        ])
      ),
    },
  ]);
  const gateway: GatewayConfig = {
    ...gatewayConfig(),
    logicalModels: [
      {
        ...gatewayConfig().logicalModels[0]!,
        routes: [
          { id: 'native', providerProfileId: 'codex-native-metadata', providerModel: nativeModel },
        ],
      },
    ],
  };
  const workspace: WorkspaceConfig = {
    schemaVersion: 1,
    workspace: {
      name: 'Codex composition fixture',
      agents: [
        {
          agentId: 'agent_codex_host',
          credentialBindings: [
            {
              requirementId: 'codex-subscription',
              vaultGrantId: 'grant_00000000-0000-7f83-847d-ca64a2c18901',
            },
          ],
          skills: [],
          mcp: [],
        },
      ],
      internalRoles: [],
      roots: [],
      assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
    },
  };
  const accountCheck = vi.fn(() => {
    throw new Error('Server account readiness must not be consulted.');
  });
  const keyCheck = vi.fn(() => {
    throw new Error('Server key readiness must not be consulted.');
  });
  return {
    nativeModel,
    gateway,
    workspace,
    providers,
    accountCheck,
    keyCheck,
    dependencies: {
      gatewayConfig: gateway,
      providerRegistry: providers,
      workspaceConfig: workspace,
      subscriptionAccounts: { gatewayUnavailableReason: accountCheck },
      providerCredentialConfigured: keyCheck,
    },
  };
}

// Owners: Vault Harness Subscription Logins and coordinated current4 harness package form.
describe('explicit Codex Login setup metadata', () => {
  // Agent Manifest And AEP Resolution: unsupported composed requirements fail closed (440, 483).
  it.each(['absent', 'empty'] as const)(
    'refuses a Login without an authored feature marker when serving support is %s',
    (support) => {
      const f = codexLoginComposition();
      const manifest = authoredCodexLogin();
      expect(manifest.requiredFeatures ?? []).not.toContain('worker.harness-login.v1');
      const result = resolveAgentSetup(manifest, {
        ...f.dependencies,
        ...(support === 'empty' ? { supportedRequiredFeatures: [] } : {}),
      });
      expect(result.setup).toBeNull();
      expect(result.diagnostics).toContainEqual({
        agentId: manifest.id,
        code: 'agent_setup.unsupported_required_feature',
        message: `Agent ${manifest.id} requires unsupported feature: worker.harness-login.v1.`,
        severity: 'error',
      });
      expect(f.accountCheck).not.toHaveBeenCalled();
      expect(f.keyCheck).not.toHaveBeenCalled();
    }
  );

  it('composes exact native metadata without reading Server Gateway credentials', () => {
    const f = codexLoginComposition();
    const manifest = authoredCodexLogin();
    const original = structuredClone(manifest);
    const expectedGrantId = f.workspace.workspace.agents[0]!.credentialBindings[0]!.vaultGrantId;
    const result = resolveAgentSetup(manifest, {
      ...f.dependencies,
      supportedRequiredFeatures: ['worker.harness-login.v1'],
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.setup?.logicalModels.allowed).toEqual([
      expect.objectContaining({
        id: 'reasoning',
        modelParameters: {
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
        routes: [expect.objectContaining({ providerModel: f.nativeModel })],
      }),
    ]);
    expect(result.setup?.manifest.sandbox?.credentialDeclarations).toEqual([
      {
        id: 'codex-subscription',
        requirementId: 'codex-subscription',
        vaultGrantId: expectedGrantId,
        visibility: 'runtime-token',
        consumer: 'codex-login',
      },
    ]);
    expect(f.accountCheck).not.toHaveBeenCalled();
    expect(f.keyCheck).not.toHaveBeenCalled();
    expect(manifest).toEqual(original);
  });

  it('refuses ambiguous native identities rather than choosing the first route', () => {
    const f = codexLoginComposition();
    const firstRoutes = f.gateway.logicalModels[0]!.routes;
    if (!Array.isArray(firstRoutes)) throw new Error('Expected explicit route list.');
    firstRoutes.push({
      id: 'other',
      providerProfileId: 'codex-native-metadata',
      providerModel: 'gpt-5.1-codex-mini',
    });
    const result = resolveAgentSetup(authoredCodexLogin(), {
      ...f.dependencies,
      supportedRequiredFeatures: ['worker.harness-login.v1'],
    });
    expect(result.setup).toBeNull();
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: 'agent_setup.logical_model_not_found',
      }),
    ]);
    expect(f.accountCheck).not.toHaveBeenCalled();
    expect(f.keyCheck).not.toHaveBeenCalled();
  });

  it('skips non-representable models during all expansion for Codex while keeping valid Codex models', () => {
    const f = codexLoginComposition();
    f.gateway.logicalModels.push({
      ...gatewayConfig().logicalModels[0]!,
      id: 'foreign-model',
      routes: [
        { id: 'foreign', providerProfileId: 'foreign-provider', providerModel: 'foreign-native' },
      ],
    });
    const providers = new ProviderRegistry([
      ...f.providers.list(),
      {
        id: 'foreign-provider',
        displayName: 'Foreign metadata',
        kind: 'custom',
        models: ['foreign-native'],
      },
    ]);
    const result = resolveAgentSetup(authoredCodexLogin('all'), {
      ...f.dependencies,
      providerRegistry: providers,
      supportedRequiredFeatures: ['worker.harness-login.v1'],
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.setup?.logicalModels.allowed.map((model) => model.id)).toEqual(['reasoning']);
    expect(f.accountCheck).not.toHaveBeenCalled();
    expect(f.keyCheck).not.toHaveBeenCalled();
  });

  it('requires the existing Workspace credential binding before an executable setup', () => {
    const f = codexLoginComposition();
    f.workspace.workspace.agents[0]!.credentialBindings = [];
    const result = resolveAgentSetup(authoredCodexLogin(), f.dependencies);
    expect(result.setup).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'agent_setup.missing_credential_binding',
      })
    );
  });

  it.each(['all', 'explicit'] as const)(
    'reports only agent_setup.logical_model_not_found without does-not-allow when preferred model is missing (%s allowlist)',
    (allowlistKind) => {
      const result = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'core',
            allowedLogicalModelIds: allowlistKind === 'all' ? 'all' : ['core'],
          },
        }),
        { gatewayConfig: gatewayConfig(), providerRegistry: providerRegistry() }
      );
      expect(result.setup).toBeNull();
      expect(result.preferredLogicalModelId).toBe('core');
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toMatchObject({
        code: 'agent_setup.logical_model_not_found',
      });
      expect(result.diagnostics[0]?.message).toContain('core');
      expect(result.diagnostics[0]?.message).not.toContain('does not allow');
    }
  );

  it('checks the exact requested name before the Agent allowance, then checks supply', () => {
    const gateway = gatewayConfig();
    const alpha = { ...gateway.logicalModels[0]!, id: 'alpha' };
    const beta = { ...alpha, id: 'beta' };
    const manifest = agentConfig({
      models: { preferredLogicalModelId: 'alpha', allowedLogicalModelIds: ['alpha'] },
    });
    const setup = (models: GatewayConfig['logicalModels']) =>
      resolveAgentSetup(manifest, {
        requestedLogicalModelId: 'beta',
        gatewayConfig: { ...gateway, defaultLogicalModelId: 'alpha', logicalModels: models },
        providerRegistry: providerRegistry(),
      });
    expect(setup([alpha]).diagnostics).toEqual([
      expect.objectContaining({
        code: 'agent_setup.logical_model_not_found',
        message: 'This server has no model named "beta".',
      }),
    ]);
    expect(setup([alpha, beta]).diagnostics).toEqual([
      expect.objectContaining({
        code: 'agent_setup.logical_model_not_allowed',
        message: expect.stringContaining('"beta" is not allowed'),
      }),
    ]);

    const allowedWithoutSupply = resolveAgentSetup(
      agentConfig({
        models: { preferredLogicalModelId: 'alpha', allowedLogicalModelIds: ['alpha', 'beta'] },
      }),
      {
        requestedLogicalModelId: 'beta',
        gatewayConfig: { ...gateway, defaultLogicalModelId: 'alpha', logicalModels: [alpha, beta] },
        providerRegistry: providerRegistry(),
        providerCredentialConfigured: () => false,
      }
    );
    expect(allowedWithoutSupply.setup).toBeNull();
    expect(allowedWithoutSupply.diagnostics).toEqual([
      expect.objectContaining({
        code: 'agent_setup.logical_model_not_allowed',
        message: expect.stringContaining('Model "beta" has no usable provider now.'),
      }),
    ]);
  });

  it('starts a real Worker configuration for a single custom model without limit.output or modalities.input and reports informational setup diagnostics', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-worker-fields-'));
    try {
      const manager = await openRuntimeConfig({ dataRoot: root, mode: 'local', hydrate: false });
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'custom-local' },
        ProviderConfigV2Schema.parse({
          schemaVersion: 2,
          credentialSource: { kind: 'none' },
          id: 'custom-local',
          kind: 'custom',
          displayName: 'Custom Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: ['uncatalogued/context-only'],
          modelMetadata: {
            'uncatalogued/context-only': {
              limit: { context: 64_000 },
            },
          },
        }),
        false
      );
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
        GatewayConfigV1Schema.parse({
          schemaVersion: 1,
          enabled: true,
          requiredFeatures: ['gateway.routing.v1'],
          defaultLogicalModelId: 'custom-chat',
          logicalModels: [
            {
              id: 'custom-chat',
              displayName: 'Custom Chat',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'primary',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/context-only',
                },
              ],
            },
          ],
        }),
        false
      );

      // Save / load succeeds with informational notes (not warnings that block a Worker).
      const snapshot = manager.current();
      expect(snapshot.diagnostics.filter((entry) => entry.severity !== 'info')).toEqual([]);
      const outputInfo = snapshot.diagnostics.find(
        (entry) => entry.code === 'gateway.model_defaulted_output_limit'
      );
      expect(outputInfo).toMatchObject({ severity: 'info' });
      expect(outputInfo?.message).toContain('16000');
      expect(outputInfo?.message).toContain('the model catalog');
      const inputInfo = snapshot.diagnostics.find(
        (entry) => entry.code === 'gateway.model_defaulted_text_only_input'
      );
      expect(inputInfo).toMatchObject({ severity: 'info' });
      expect(inputInfo?.message).toContain('text-only (["text"])');
      expect(inputInfo?.message).toContain('the model catalog');

      // Assistant uses the model with the same bounded contract.
      const assistant = resolveInternalRoleProfile({
        roleId: 'assistant',
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        profilesConfig: snapshot.internalRoleProfiles,
      });
      expect(assistant).not.toBeNull();
      expect(assistant?.logicalModel.id).toBe('custom-chat');
      expect(assistant?.logicalModel.modelParameters).toEqual({
        contextWindow: 64_000,
        maxOutputTokens: 16_000,
        inputModalities: ['text'],
        reasoning: false,
      });

      // Worker setup and AEP succeed for the single custom model without limit.output.
      const workerResult = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'custom-chat',
            allowedLogicalModelIds: ['custom-chat'],
          },
          runtime: {
            kind: 'pi',
            adapter: 'pi',
            version: '1.0.0',
            image: {
              kind: 'reference',
              ref: 'ghcr.io/openkit/worker-pi:test',
              pullPolicy: 'never',
            },
            binaries: [
              { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
              { id: 'node', path: '/usr/local/bin/node' },
            ],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(workerResult.diagnostics).toEqual([]);
      expect(workerResult.setup).not.toBeNull();
      const turnId = allocateEntityId('tu');
      const now = '2026-12-27T05:00:00.000Z';
      const aep = buildWorkerEnvironmentPackage({
        snapshotId: 'snap_custom_unstated',
        launchId: allocateEntityId('launch'),
        requestId: 'req_custom_unstated',
        turn: {
          id: turnId,
          owner: { kind: 'workspace', workspaceId: allocateEntityId('ws') },
          threadId: allocateEntityId('th'),
          status: 'running',
          triggerActor: { kind: 'user', id: allocateEntityId('usr') },
          items: [],
          error: null,
          configVersion: 1,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        inputText: 'Run custom model without limit.output',
        setup: workerResult.setup!,
        supply: {
          environment: {
            imageDigest: `sha256:${'a'.repeat(64)}`,
            defaultsDigest: `sha256:${'b'.repeat(64)}`,
            values: {},
          },
          skills: { skills: [], files: [] },
          teamServers: [],
          secrets: {
            credentials: { declarations: [] },
            vault: { grants: [], references: [] },
          },
          secretFiles: [],
          policy: {
            rules: {
              filesystem: { default: 'deny', enforcement: 'openshell', rules: [] },
              network: { default: 'deny', enforcement: 'openshell', rules: [] },
            },
            intent: {
              additionalFilesystemGrants: [],
              additionalNetworkEndpoints: [],
            },
          },
          observability: {
            captureCoverage: { scope: 'server', value: 'off' },
            audit: { required: true, formats: { preferred: 'ocsf-json' } },
            evidence: { collectBackendLogs: true, collectSessionFiles: true },
          },
        },
        imageDigest: `sha256:${'a'.repeat(64)}`,
        workSlotRef: 'slot-1',
        source: null,
        context: {
          id: `context_${turnId}`,
          kind: 'generated',
          access: 'read-only',
          source: { kind: 'generated', pathRef: 'context/test' },
          target: '/workspace/context',
          materialization: {
            strategy: 'filesystem',
            slotId: 'context',
            contentDigest: `sha256:${'c'.repeat(64)}`,
          },
        },
        now,
      });
      const parsedAep = AgentEnvironmentPackageSchema.parse(aep);
      expect(parsedAep.llm.routes[0]?.modelParameters).toEqual({
        contextWindow: 64_000,
        maxOutputTokens: 16_000,
        inputModalities: ['text'],
        reasoning: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses Worker start when reachable members have no common input kind or lack text (naming members, kinds, and momentarily away state), while keeping Assistant usable and ignoring unreachable or settings-unavailable members', async () => {
    onTestFinished(() => registerLocalSupplyProbe(undefined));
    const root = mkdtempSync(join(tmpdir(), 'openkit-worker-modalities-'));
    try {
      const manager = await openRuntimeConfig({ dataRoot: root, mode: 'local', hydrate: false });
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'custom-local' },
        ProviderConfigV2Schema.parse({
          schemaVersion: 2,
          credentialSource: { kind: 'none' },
          id: 'custom-local',
          kind: 'custom',
          displayName: 'Custom Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [
            'uncatalogued/text-default',
            'uncatalogued/text-image',
            'uncatalogued/image-only',
            'uncatalogued/audio-only',
          ],
          modelMetadata: {
            'uncatalogued/text-default': {
              limit: { context: 64_000, output: 8_000 },
            },
            'uncatalogued/text-image': {
              limit: { context: 64_000, output: 8_000 },
              modalities: { input: ['text', 'image'] },
            },
            'uncatalogued/image-only': {
              limit: { context: 64_000, output: 8_000 },
              modalities: { input: ['image'] },
            },
            'uncatalogued/audio-only': {
              limit: { context: 64_000, output: 8_000 },
              modalities: { input: ['audio'] },
            },
          },
        }),
        false
      );
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'unkeyed-audio' },
        ProviderConfigV2Schema.parse({
          schemaVersion: 2,
          credentialSource: { kind: 'vault-key', secretRef: 'vault://missing' },
          id: 'unkeyed-audio',
          kind: 'direct',
          displayName: 'Unkeyed Audio',
          baseUrl: 'https://audio.example/v1',

          models: ['audio-only'],
          modelMetadata: {
            'audio-only': {
              limit: { context: 64_000, output: 8_000 },
              modalities: { input: ['audio'] },
            },
          },
        }),
        false
      );
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'away-audio' },
        ProviderConfigV2Schema.parse({
          schemaVersion: 2,
          credentialSource: { kind: 'local-backend', backendId: 'llama-cpp' },
          id: 'away-audio',
          kind: 'local',
          displayName: 'Away Audio',
          baseUrl: 'http://127.0.0.1:11435/v1',
          models: ['local-audio'],

          modelMetadata: {
            'local-audio': {
              limit: { context: 64_000, output: 8_000 },
              modalities: { input: ['audio'] },
            },
          },
        }),
        false
      );
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
        GatewayConfigV1Schema.parse({
          schemaVersion: 1,
          enabled: true,
          requiredFeatures: ['gateway.routing.v1'],
          defaultLogicalModelId: 'text-default',
          logicalModels: [
            {
              id: 'text-default',
              displayName: 'Text Default',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'primary',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/text-default',
                },
              ],
            },
            {
              id: 'image-only',
              displayName: 'Image Only',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'primary',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/image-only',
                },
              ],
            },
            {
              id: 'disjoint-usable',
              displayName: 'Disjoint Usable',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/text-image',
                },
                {
                  id: 'b',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/audio-only',
                },
              ],
            },
            {
              id: 'disjoint-away',
              displayName: 'Disjoint Away',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/text-image',
                },
                {
                  id: 'b',
                  providerProfileId: 'away-audio',
                  providerModel: 'local-audio',
                },
              ],
            },
            {
              id: 'disjoint-unkeyed',
              displayName: 'Disjoint Unkeyed',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/text-image',
                },
                {
                  id: 'b',
                  providerProfileId: 'unkeyed-audio',
                  providerModel: 'audio-only',
                },
              ],
            },
            {
              id: 'manual-picks-text',
              displayName: 'Manual Picks Text',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routing: { strategy: 'manual' },
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/text-image',
                },
                {
                  id: 'b',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/audio-only',
                },
              ],
            },
            {
              id: 'nested-disjoint',
              displayName: 'Nested Disjoint',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                { id: 'ok', logicalModelId: 'text-default' },
                { id: 'bad', logicalModelId: 'image-only' },
              ],
            },
          ],
        }),
        false
      );

      registerLocalSupplyProbe(() => ({
        available: false,
        reason: 'local_backend_unhealthy',
        baseUrl: null,
      }));
      const snapshot = manager.current();
      expect(snapshot.diagnostics.filter((entry) => entry.severity === 'error')).toEqual([]);
      expect(snapshot.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'gateway.model_defaulted_text_only_input',
          severity: 'info',
          message: expect.stringContaining('text-only (["text"])'),
        })
      );
      expect(snapshot.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'gateway.model_incompatible_worker_inputs',
          severity: 'warning',
          message: expect.stringContaining('image'),
        })
      );

      // Text-default model admits Worker with text-only modalities.
      const okWorker = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'text-default',
            allowedLogicalModelIds: ['text-default'],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(okWorker.diagnostics).toEqual([]);
      expect(okWorker.setup?.logicalModels.allowed[0]?.modelParameters).toEqual({
        contextWindow: 64_000,
        maxOutputTokens: 8_000,
        inputModalities: ['text'],
        reasoning: false,
      });

      // Single image-only model blocks Worker naming the member and its kind, while Assistant stays usable.
      const refusedImage = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'image-only',
            allowedLogicalModelIds: ['image-only'],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(refusedImage.setup).toBeNull();
      expect(refusedImage.diagnostics).toEqual([
        expect.objectContaining({
          code: 'agent_setup.model_incompatible_inputs',
          severity: 'error',
          message:
            'Model image-only cannot start a Worker because its reachable members do not accept text input: custom-local/uncatalogued/image-only (image).',
        }),
      ]);
      expect(refusedImage.productRefusal).toContain('image-only');
      expect(refusedImage.productRefusal).toContain('text input');
      expect(refusedImage.productRefusal).not.toContain('custom-local');
      expect(refusedImage.productRefusal).not.toContain('uncatalogued/image-only');

      // Disjoint usable members block Worker naming both members and their kinds, while Assistant stays usable.
      const assistantDisjoint = resolveInternalRoleProfile({
        roleId: 'assistant',
        gatewayConfig: { ...snapshot.gatewayConfig, defaultLogicalModelId: 'disjoint-usable' },
        providerRegistry: snapshot.providerRegistry,
        profilesConfig: snapshot.internalRoleProfiles,
      });
      expect(assistantDisjoint?.logicalModel.id).toBe('disjoint-usable');
      const refusedDisjoint = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'disjoint-usable',
            allowedLogicalModelIds: ['disjoint-usable'],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(refusedDisjoint.setup).toBeNull();
      expect(refusedDisjoint.diagnostics).toEqual([
        expect.objectContaining({
          code: 'agent_setup.model_incompatible_inputs',
          severity: 'error',
          message:
            'Model disjoint-usable cannot start a Worker because its reachable members have no input kinds in common: custom-local/uncatalogued/text-image (text, image), custom-local/uncatalogued/audio-only (audio).',
        }),
      ]);
      expect(refusedDisjoint.productRefusal).toContain('disjoint-usable');
      expect(refusedDisjoint.productRefusal).toContain('text input');
      expect(refusedDisjoint.productRefusal).not.toContain('custom-local');
      expect(refusedDisjoint.productRefusal).not.toContain('uncatalogued/');

      // Disjoint momentarily-away local member still blocks Worker naming it as momentarily away, while Assistant stays usable.
      const assistantAway = resolveInternalRoleProfile({
        roleId: 'assistant',
        gatewayConfig: { ...snapshot.gatewayConfig, defaultLogicalModelId: 'disjoint-away' },
        providerRegistry: snapshot.providerRegistry,
        profilesConfig: snapshot.internalRoleProfiles,
      });
      expect(assistantAway?.logicalModel.id).toBe('disjoint-away');
      const refusedAway = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'disjoint-away',
            allowedLogicalModelIds: ['disjoint-away'],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(refusedAway.setup).toBeNull();
      expect(refusedAway.diagnostics).toEqual([
        expect.objectContaining({
          code: 'agent_setup.model_incompatible_inputs',
          severity: 'error',
          message:
            'Model disjoint-away cannot start a Worker because its reachable members have no input kinds in common: custom-local/uncatalogued/text-image (text, image), away-audio/local-audio (audio, momentarily away).',
        }),
      ]);
      expect(refusedAway.productRefusal).toContain('disjoint-away');
      expect(refusedAway.productRefusal).toContain('text input');
      expect(refusedAway.productRefusal).not.toContain('custom-local');
      expect(refusedAway.productRefusal).not.toContain('away-audio');
      expect(refusedAway.productRefusal).not.toContain('local-audio');

      // Unkeyed audio backup, unselected manual audio backup, and disallowed nested image-only branch do NOT block Worker start.
      const admittedUnkeyed = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'disjoint-unkeyed',
            allowedLogicalModelIds: ['disjoint-unkeyed'],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
          providerCredentialConfigured: () => false,
        }
      );
      expect(admittedUnkeyed.diagnostics).toEqual([]);
      expect(
        admittedUnkeyed.setup?.logicalModels.allowed[0]?.modelParameters?.inputModalities
      ).toEqual(['text', 'image']);

      const admittedManual = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'manual-picks-text',
            allowedLogicalModelIds: ['manual-picks-text'],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(admittedManual.diagnostics).toEqual([]);
      expect(
        admittedManual.setup?.logicalModels.allowed[0]?.modelParameters?.inputModalities
      ).toEqual(['text', 'image']);

      const admittedDisallowedNested = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'nested-disjoint',
            allowedLogicalModelIds: ['nested-disjoint', 'text-default'],
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(admittedDisallowedNested.diagnostics).toEqual([]);
      expect(
        admittedDisallowedNested.setup?.logicalModels.allowed.find(
          (entry) => entry.id === 'nested-disjoint'
        )?.modelParameters?.inputModalities
      ).toEqual(['text']);

      // allowedLogicalModelIds: "all" excludes Assistant-only / disjoint-input models from the
      // Worker's admitted route set while still refusing an explicit override of image-only.
      const allAllowed = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'text-default',
            allowedLogicalModelIds: 'all',
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
        }
      );
      expect(allAllowed.diagnostics).toEqual([]);
      const allowedIds = allAllowed.setup?.logicalModels.allowed.map((entry) => entry.id) ?? [];
      expect(allowedIds).toContain('text-default');
      expect(allowedIds).not.toContain('image-only');
      expect(allowedIds).not.toContain('disjoint-usable');
      expect(allowedIds).not.toContain('disjoint-away');
      const overrideImage = resolveAgentSetup(
        agentConfig({
          models: {
            preferredLogicalModelId: 'text-default',
            allowedLogicalModelIds: 'all',
          },
        }),
        {
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
          requestedLogicalModelId: 'image-only',
        }
      );
      expect(overrideImage.setup).toBeNull();
      expect(overrideImage.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'agent_setup.model_incompatible_inputs',
          message: expect.stringContaining('custom-local/uncatalogued/image-only (image)'),
        })
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('admits Worker setup for multi-route, nested, and manual models with unstated limit.output using one bounded default rule', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-worker-multi-routes-'));
    try {
      const manager = await openRuntimeConfig({ dataRoot: root, mode: 'local', hydrate: false });
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'custom-local' },
        ProviderConfigV2Schema.parse({
          schemaVersion: 2,
          credentialSource: { kind: 'none' },
          id: 'custom-local',
          kind: 'custom',
          displayName: 'Custom Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [
            'uncatalogued/missing-a',
            'uncatalogued/missing-b',
            'uncatalogued/known-8k',
            'uncatalogued/known-4k',
          ],
          modelMetadata: {
            'uncatalogued/missing-a': { limit: { context: 64_000 } },
            'uncatalogued/missing-b': { limit: { context: 64_000 } },
            'uncatalogued/known-8k': { limit: { context: 64_000, output: 8_000 } },
            'uncatalogued/known-4k': { limit: { context: 64_000, output: 4_000 } },
          },
        }),
        false
      );
      manager.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
        GatewayConfigV1Schema.parse({
          schemaVersion: 1,
          enabled: true,
          requiredFeatures: ['gateway.routing.v1'],
          defaultLogicalModelId: 'two-missing',
          logicalModels: [
            {
              id: 'two-missing',
              displayName: 'Two Missing',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/missing-a',
                },
                {
                  id: 'b',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/missing-b',
                },
              ],
            },
            {
              id: 'mixed-output',
              displayName: 'Mixed Output',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/known-8k',
                },
                {
                  id: 'b',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/missing-b',
                },
              ],
            },
            {
              id: 'complete-pair',
              displayName: 'Complete Pair',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/known-8k',
                },
                {
                  id: 'b',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/known-4k',
                },
              ],
            },
            {
              id: 'manual-default-first',
              displayName: 'Manual Default First',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routing: { strategy: 'manual' },
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/known-8k',
                },
                {
                  id: 'b',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/known-4k',
                },
              ],
            },
            {
              id: 'manual-pick-second',
              displayName: 'Manual Pick Second',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routing: { strategy: 'manual', pick: 'b' },
              routes: [
                {
                  id: 'a',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/known-8k',
                },
                {
                  id: 'b',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/known-4k',
                },
              ],
            },
            {
              id: 'nested-bounded',
              displayName: 'Nested Bounded',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'direct-missing',
                  providerProfileId: 'custom-local',
                  providerModel: 'uncatalogued/missing-a',
                },
                {
                  id: 'nested-complete',
                  logicalModelId: 'complete-pair',
                },
              ],
            },
          ],
        }),
        false
      );

      const snapshot = manager.current();
      const checkWorker = (modelId: string, extraAllowed: readonly string[] = []) =>
        resolveAgentSetup(
          agentConfig({
            models: {
              preferredLogicalModelId: modelId,
              allowedLogicalModelIds: [modelId, ...extraAllowed],
            },
          }),
          {
            gatewayConfig: snapshot.gatewayConfig,
            providerRegistry: snapshot.providerRegistry,
          }
        );

      for (const [modelId, expectedOutput, extraAllowed] of [
        ['two-missing', 16_000, []],
        ['mixed-output', 8_000, []],
        ['complete-pair', 4_000, []],
        ['manual-default-first', 8_000, []],
        ['manual-pick-second', 4_000, []],
        ['nested-bounded', 4_000, ['complete-pair']],
      ] as const) {
        const admitted = checkWorker(modelId, extraAllowed);
        expect(admitted.diagnostics, `${modelId} should admit Worker`).toEqual([]);
        expect(admitted.setup?.logicalModels.allowed[0]?.modelParameters).toEqual({
          contextWindow: 64_000,
          maxOutputTokens: expectedOutput,
          inputModalities: ['text'],
          reasoning: false,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('caps Worker setup output at the unstated default in both orders alongside a larger explicit sibling and keeps transient shipped subscription bounds', () => {
    const providers = new ProviderRegistry([
      {
        id: 'custom-256k',
        displayName: 'Custom 256k',
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v1',
        models: ['unstated-256k', 'explicit-48k'],
        modelMetadata: {
          'unstated-256k': { limit: { context: 256_000 }, modalities: { input: ['text'] } },
          'explicit-48k': {
            limit: { context: 256_000, output: 48_000 },
            modalities: { input: ['text'] },
          },
        },
      },
      {
        id: 'openai-official',
        displayName: 'OpenAI Official',
        kind: 'direct',
        vendor: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        secretRef: 'vault_openai',
        models: ['gpt-6.2-sol'],
        modelMetadata: {
          'gpt-6.2-sol': {
            limit: { context: 128_000, output: 4_096 },
            modalities: { input: ['text', 'image'], output: ['text'] },
          },
        },
      },
      {
        id: 'codex-official',
        displayName: 'Codex Official',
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
      },
    ]);

    const gateway: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: ['gateway.routing.v1'],
      defaultLogicalModelId: 'order-u-e',
      logicalModels: [
        {
          id: 'order-u-e',
          displayName: 'Unstated First',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'u', providerProfileId: 'custom-256k', providerModel: 'unstated-256k' },
            { id: 'e', providerProfileId: 'custom-256k', providerModel: 'explicit-48k' },
          ],
        },
        {
          id: 'order-e-u',
          displayName: 'Explicit First',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'e', providerProfileId: 'custom-256k', providerModel: 'explicit-48k' },
            { id: 'u', providerProfileId: 'custom-256k', providerModel: 'unstated-256k' },
          ],
        },
        {
          id: 'manual-u',
          displayName: 'Manual Unstated',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routing: { strategy: 'manual', pick: 'u' },
          routes: [
            { id: 'e', providerProfileId: 'custom-256k', providerModel: 'explicit-48k' },
            { id: 'u', providerProfileId: 'custom-256k', providerModel: 'unstated-256k' },
          ],
        },
        {
          id: 'manual-e',
          displayName: 'Manual Explicit',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routing: { strategy: 'manual', pick: 'e' },
          routes: [
            { id: 'u', providerProfileId: 'custom-256k', providerModel: 'unstated-256k' },
            { id: 'e', providerProfileId: 'custom-256k', providerModel: 'explicit-48k' },
          ],
        },
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
          routes: 'preset',
        },
      ],
    };

    for (const [modelId, expectedOutput] of [
      ['order-u-e', 32_000],
      ['order-e-u', 32_000],
      ['manual-u', 32_000],
      ['manual-e', 48_000],
    ] as const) {
      const result = resolveAgentSetup(
        agentConfig({
          models: { preferredLogicalModelId: modelId, allowedLogicalModelIds: [modelId] },
        }),
        { gatewayConfig: gateway, providerRegistry: providers }
      );
      expect(result.diagnostics, modelId).toEqual([]);
      expect(result.setup?.logicalModels.allowed[0]?.modelParameters).toEqual({
        contextWindow: 256_000,
        maxOutputTokens: expectedOutput,
        inputModalities: ['text'],
        reasoning: false,
      });
    }

    const coreAgent = agentConfig({
      models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
    });
    const transientCore = resolveAgentSetup(coreAgent, {
      gatewayConfig: gateway,
      providerRegistry: providers,
      modelPresets: SUPPLIED_MODEL_PRESETS,
      subscriptionAccounts: { gatewayUnavailableReason: () => 'subscription_vault_unavailable' },
      providerCredentialConfigured: () => true,
    });
    expect(transientCore.diagnostics).toEqual([]);
    expect(transientCore.setup?.logicalModels.allowed[0]?.modelParameters).toEqual({
      contextWindow: 64_000,
      maxOutputTokens: 2_048,
      inputModalities: ['text'],
      reasoning: true,
    });

    const recoveredCore = resolveAgentSetup(coreAgent, {
      gatewayConfig: gateway,
      providerRegistry: providers,
      modelPresets: SUPPLIED_MODEL_PRESETS,
      subscriptionAccounts: { gatewayUnavailableReason: () => null },
      providerCredentialConfigured: () => true,
    });
    expect(recoveredCore.diagnostics).toEqual([]);
    expect(recoveredCore.setup?.logicalModels.allowed[0]?.modelParameters).toEqual(
      transientCore.setup?.logicalModels.allowed[0]?.modelParameters
    );

    const loggedOutCore = resolveAgentSetup(coreAgent, {
      gatewayConfig: gateway,
      providerRegistry: providers,
      modelPresets: SUPPLIED_MODEL_PRESETS,
      subscriptionAccounts: { gatewayUnavailableReason: () => 'subscription_account_logged_out' },
      providerCredentialConfigured: () => true,
    });
    expect(loggedOutCore.diagnostics).toEqual([]);
    expect(loggedOutCore.setup?.logicalModels.allowed[0]?.modelParameters).toEqual({
      contextWindow: 128_000,
      maxOutputTokens: 4_096,
      inputModalities: ['text', 'image'],
      reasoning: true,
    });

    const onlyCodexProviders = new ProviderRegistry([providers.get('codex-official')!]);
    const blockedCore = resolveAgentSetup(coreAgent, {
      gatewayConfig: gateway,
      providerRegistry: onlyCodexProviders,
      modelPresets: SUPPLIED_MODEL_PRESETS,
      subscriptionAccounts: { gatewayUnavailableReason: () => 'subscription_vault_unavailable' },
      providerCredentialConfigured: () => true,
    });
    expect(blockedCore.setup).toBeNull();
    expect(blockedCore.unavailableCode).toBe('model_away');
    expect(blockedCore.productRefusal).not.toContain('has no usable provider now');
    expect(blockedCore.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'agent_setup.logical_model_not_allowed',
        message: blockedCore.productRefusal,
      })
    );
  });

  it('distinguishes away, not ready, unreadable catalog, and non-text models without leaking routes', () => {
    const registry = new ProviderRegistry([
      {
        id: 'local-private-profile',
        displayName: 'Local Private',
        kind: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        models: ['local/chat', 'local/image-only'],
        modelMetadata: {
          'local/chat': {
            limit: { context: 64_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
          'local/image-only': {
            limit: { context: 64_000, output: 8_192 },
            modalities: { input: ['image'], output: ['text'] },
          },
        },
        extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
      },
    ]);
    const agent = agentConfig({
      models: { preferredLogicalModelId: 'local-chat', allowedLogicalModelIds: 'all' },
    });
    const baseGateway: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'local-chat',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'local-chat',
          displayName: 'Local Chat',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'r1', providerProfileId: 'local-private-profile', providerModel: 'local/chat' },
          ],
        },
        {
          id: 'image-only',
          displayName: 'Image Only',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'r1',
              providerProfileId: 'local-private-profile',
              providerModel: 'local/image-only',
            },
          ],
        },
      ],
    };

    const probeState: {
      available: boolean;
      reason: 'local_backend_starting' | 'local_model_not_downloaded' | null;
    } = { available: false, reason: 'local_backend_starting' };
    onTestFinished(() => registerLocalSupplyProbe(undefined));
    registerLocalSupplyProbe(() =>
      probeState.available
        ? { available: true, reason: null, baseUrl: 'http://127.0.0.1:11434/v1' }
        : { available: false, reason: probeState.reason!, baseUrl: null }
    );

    const away = resolveAgentSetup(agent, {
      gatewayConfig: baseGateway,
      providerRegistry: registry,
    });
    expect(away.setup).toBeNull();
    expect(away.unavailableCode).toBe('model_away');
    expect(away.productRefusal).not.toContain('local-private-profile');
    expect(away.productRefusal).not.toContain('local/chat');

    probeState.reason = 'local_model_not_downloaded';
    const notReady = resolveAgentSetup(agent, {
      gatewayConfig: baseGateway,
      providerRegistry: registry,
    });
    expect(notReady.setup).toBeNull();
    expect(notReady.unavailableCode).toBe('model_not_ready');
    expect(notReady.productRefusal).not.toBe(away.productRefusal);

    const unreadableGateway: GatewayConfig = {
      ...baseGateway,
      logicalModels: [
        {
          id: 'local-chat',
          displayName: 'Local Chat',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [{ id: 'broken', logicalModelId: 'missing-nested' }],
        },
      ],
    };
    const unreadable = resolveAgentSetup(agent, {
      gatewayConfig: unreadableGateway,
      providerRegistry: registry,
    });
    expect(unreadable.setup).toBeNull();
    expect(unreadable.unavailableCode).toBe('model_catalog_unreadable');
    expect(unreadable.productRefusal).not.toBe(notReady.productRefusal);
    expect(unreadable.productRefusal).not.toContain('has no usable provider now');

    probeState.available = true;
    probeState.reason = null;
    const noText = resolveAgentSetup(
      agentConfig({
        models: { preferredLogicalModelId: 'image-only', allowedLogicalModelIds: 'all' },
      }),
      {
        gatewayConfig: baseGateway,
        providerRegistry: registry,
      }
    );
    expect(noText.setup).toBeNull();
    expect(noText.unavailableCode).toBe('model_no_text_input');
    expect(noText.productRefusal).not.toContain('local-private-profile');
    expect(noText.productRefusal).not.toContain('local/image-only');
  });

  it('evaluates an explicitly chosen starting Worker model separately from disallowed models and allows a ready alternative', () => {
    const registry = new ProviderRegistry([
      {
        id: 'local-private-profile',
        displayName: 'Local Private',
        kind: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        models: ['local/a', 'local/b', 'local/c'],
        modelMetadata: {
          'local/a': {
            limit: { context: 64_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
          'local/b': {
            limit: { context: 64_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
          'local/c': {
            limit: { context: 64_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
        extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
      },
    ]);
    const manifest = agentConfig({
      models: { preferredLogicalModelId: 'modelA', allowedLogicalModelIds: ['modelA', 'modelB'] },
    });
    const gatewayConfig: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'modelA',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'modelA',
          displayName: 'Model A',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'ra', providerProfileId: 'local-private-profile', providerModel: 'local/a' },
          ],
        },
        {
          id: 'modelB',
          displayName: 'Model B',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'rb', providerProfileId: 'local-private-profile', providerModel: 'local/b' },
          ],
        },
        {
          id: 'modelC',
          displayName: 'Model C',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'rc', providerProfileId: 'local-private-profile', providerModel: 'local/c' },
          ],
        },
      ],
    };
    const snapshot = {
      gatewayConfig,
      modelPresets: null,
      providerRegistry: registry,
      agentManifests: [manifest],
      workspaceConfigs: [],
      userConfigs: [],
      internalRoleProfiles: { schemaVersion: 1, defaultLogicalModelId: 'modelA', profiles: [] },
      openKitConfig: { schemaVersion: 1, defaults: { defaultAgentId: manifest.id } },
    } as unknown as RuntimeConfigSnapshot;
    const services = {
      runtimeConfig: { current: () => snapshot },
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    } as never;
    const gateway = {
      providerCredentialConfigured: () => true,
      providerSubscriptionAccountManager: { gatewayUnavailableReason: () => null },
    } as never;
    const execution = { supportedFeatures: [] } as never;
    const baseRequest = {
      workspaceId: 'ws_test',
      userId: 'usr_test',
      place: null,
      may: () => true,
    };

    let startingModel: string | null = null;
    onTestFinished(() => registerLocalSupplyProbe(undefined));
    registerLocalSupplyProbe((_backendId, modelId) =>
      modelId === startingModel
        ? { available: false, reason: 'local_backend_starting', baseUrl: null }
        : { available: true, reason: null, baseUrl: 'http://127.0.0.1:11434/v1' }
    );

    const bothReady = listConversationTargets(
      services,
      gateway,
      execution,
      baseRequest
    ).targets.find(({ targetRef }) => targetRef === NEW_TASK_TARGET_REF);
    expect(bothReady?.availability).toBe('available');
    expect(bothReady?.logicalModels.map(({ id }) => id)).toEqual(['modelA', 'modelB']);

    // B alone is starting while preferred A is ready: explicit B gets wait, unknown/unpermitted get model_not_allowed.
    startingModel = 'local/b';
    const bStartingList = listConversationTargets(
      services,
      gateway,
      execution,
      baseRequest
    ).targets.find(({ targetRef }) => targetRef === NEW_TASK_TARGET_REF);
    expect(bStartingList?.availability).toBe('available');
    expect(bStartingList?.logicalModels.map(({ id }) => id)).toEqual(['modelA']);

    const explicitB = resolveConversationTargetForSubmission(services, gateway, execution, {
      ...baseRequest,
      targetRef: NEW_TASK_TARGET_REF,
      logicalModelId: 'modelB',
    });
    expect(explicitB.modelNotAllowed).toBe(false);
    expect(explicitB.target).toMatchObject({
      availability: 'unavailable',
      unavailableCode: 'model_away',
    });
    expect(explicitB.target?.unavailableReason).toMatch(/wait a moment/i);
    expect(explicitB.target?.unavailableReason).not.toContain('local-private-profile');
    expect(explicitB.target?.unavailableReason).not.toContain('local/b');

    for (const disallowedId of ['unknown-model', 'modelC']) {
      const denied = resolveConversationTargetForSubmission(services, gateway, execution, {
        ...baseRequest,
        targetRef: NEW_TASK_TARGET_REF,
        logicalModelId: disallowedId,
      });
      expect(denied.modelNotAllowed).toBe(true);
    }

    // Conversely, when preferred A is starting while B is ready: explicit B is admitted, A waits, unknown is disallowed.
    startingModel = 'local/a';
    const aStartingList = listConversationTargets(
      services,
      gateway,
      execution,
      baseRequest
    ).targets.find(({ targetRef }) => targetRef === NEW_TASK_TARGET_REF);
    expect(aStartingList).toMatchObject({
      availability: 'unavailable',
      unavailableCode: 'model_away',
      logicalModels: [],
    });

    const explicitReadyB = resolveConversationTargetForSubmission(services, gateway, execution, {
      ...baseRequest,
      targetRef: NEW_TASK_TARGET_REF,
      logicalModelId: 'modelB',
    });
    expect(explicitReadyB.modelNotAllowed).toBe(false);
    expect(explicitReadyB.target?.availability).toBe('available');
    expect(explicitReadyB.target?.logicalModels.map(({ id }) => id)).toContain('modelB');

    const explicitStartingA = resolveConversationTargetForSubmission(services, gateway, execution, {
      ...baseRequest,
      targetRef: NEW_TASK_TARGET_REF,
      logicalModelId: 'modelA',
    });
    expect(explicitStartingA.modelNotAllowed).toBe(false);
    expect(explicitStartingA.target).toMatchObject({
      availability: 'unavailable',
      unavailableCode: 'model_away',
    });

    for (const disallowedId of ['unknown-model', 'modelC']) {
      const denied = resolveConversationTargetForSubmission(services, gateway, execution, {
        ...baseRequest,
        targetRef: NEW_TASK_TARGET_REF,
        logicalModelId: disallowedId,
      });
      expect(denied.modelNotAllowed).toBe(true);
    }
  });

  it('keeps diagnostics modelNotice tied to the default model across unrelated missing presets and catalog resolution failures', async () => {
    const registry = new ProviderRegistry([
      {
        id: 'local-private-profile',
        displayName: 'Local Private',
        kind: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
        models: ['local/a', 'local/b'],
        modelMetadata: {
          'local/a': {
            limit: { context: 64_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
          'local/b': {
            limit: { context: 64_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
        extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
      },
    ]);
    const manifest = agentConfig({
      models: { preferredLogicalModelId: 'modelA', allowedLogicalModelIds: ['modelA', 'modelB'] },
    });
    const makeSnapshot = (gatewayConfig: GatewayConfig) =>
      ({
        gatewayConfig,
        modelPresets: null,
        providerRegistry: registry,
        providerDiagnostics: { summaries: [] },
        agentManifests: [manifest],
        workspaceConfigs: [],
        userConfigs: [],
        internalRoleProfiles: {
          schemaVersion: 1,
          defaultLogicalModelId: gatewayConfig.defaultLogicalModelId,
          profiles: [],
        },
        openKitConfig: { schemaVersion: 1, defaults: { defaultAgentId: manifest.id } },
      }) as unknown as RuntimeConfigSnapshot;

    const inspect = async (snapshot: RuntimeConfigSnapshot) => {
      const services = {
        runtimeConfig: { current: () => snapshot },
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      } as never;
      const gateway = {
        providerCredentialConfigured: () => true,
        providerSubscriptionAccountManager: { gatewayUnavailableReason: () => null },
      } as never;
      const target = listConversationTargets(
        services,
        gateway,
        { supportedFeatures: [] } as never,
        {
          workspaceId: 'ws_test',
          userId: 'usr_test',
          place: null,
          may: () => true,
        }
      ).targets.find(({ targetRef }) => targetRef === NEW_TASK_TARGET_REF);

      const impl = createDiagnosticsOperationImplementations({
        dataRoot: null,
        mode: 'local',
        releaseIdentity: { releaseTag: null, sourceCommit: null },
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig: () => snapshot,
        runtimeConfigManager: {
          status: () => ({
            currentVersion: 1,
            loadedAt: new Date().toISOString(),
            lastReload: null,
            lastFailedReload: null,
            pendingRestart: [],
          }),
        },
        getBootReadiness: () => computeBootReadinessSnapshot({ bootId: 'boot_test' }),
        gatewayUsageTracker: { snapshot: () => ({ summaries: [] }) },
        observeSupply: async () => ({
          modelsAvailable: true,
          providerCredentialConfigured: () => true,
          subscriptionAccounts: { gatewayUnavailableReason: () => null },
        }),
        readinessPorts: () => ({
          dataRoot: null,
          mode: 'server',
          updateState: 'unconfigured',
          isIdle: () => true,
          hasOpenMaintenanceWork: () => false,
          readExecutionHost: async () => ({
            state: 'unconfigured',
            observedAt: null,
            observationAgeMs: null,
            liveProbe: false,
            freshEmpty: null,
          }),
        }),
        securityPosturePorts: () => ({}) as never,
      });
      const diagnostics = AppDiagnosticsResponseSchema.parse(
        await impl['diagnostics.app']({}, {
          caller: CORE_CALLER,
          signal: new AbortController().signal,
        } as never)
      );
      return { target, diagnostics };
    };

    let probeMode: 'a-starting' | 'throw' = 'a-starting';
    onTestFinished(() => registerLocalSupplyProbe(undefined));
    registerLocalSupplyProbe((_backendId, modelId) => {
      if (probeMode === 'throw') throw new Error('private-injected-observation-failure-7741');
      return modelId === 'local/a'
        ? { available: false, reason: 'local_backend_starting', baseUrl: null }
        : { available: true, reason: null, baseUrl: 'http://127.0.0.1:11434/v1' };
    });

    // Unrelated flash tier with missing preset must not hide default modelA's wait advice.
    const withUnrelatedPreset = makeSnapshot({
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'modelA',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'modelA',
          displayName: 'Model A',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'ra', providerProfileId: 'local-private-profile', providerModel: 'local/a' },
          ],
        },
        {
          id: 'modelB',
          displayName: 'Model B',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'rb', providerProfileId: 'local-private-profile', providerModel: 'local/b' },
          ],
        },
        {
          id: 'flash',
          displayName: 'Flash',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: 'preset',
        },
      ],
    });
    const awayWithPreset = await inspect(withUnrelatedPreset);
    expect(awayWithPreset.target).toMatchObject({
      availability: 'unavailable',
      unavailableCode: 'model_away',
    });
    expect(awayWithPreset.diagnostics.gateway.modelNotice).toBe(
      awayWithPreset.target?.unavailableReason
    );
    expect(awayWithPreset.diagnostics.gateway.modelNotice).toMatch(/wait a moment/i);

    // When the default model itself relies on a missing preset, preset guidance stays intact.
    const defaultMissingPreset = makeSnapshot({
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'flash',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'flash',
          displayName: 'Flash',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: 'preset',
        },
      ],
    });
    const presetMissing = await inspect(defaultMissingPreset);
    expect(presetMissing.diagnostics.gateway.modelNotice).toBe(
      'Configure model presets in Models and providers or author explicit Gateway routes.'
    );

    // When catalog resolution throws, diagnostics classifies unreadable catalog safely without throwing or leaking text.
    probeMode = 'throw';
    const unreadable = await inspect(withUnrelatedPreset);
    expect(unreadable.target).toMatchObject({
      availability: 'unavailable',
      unavailableCode: 'model_catalog_unreadable',
    });
    expect(unreadable.diagnostics.gateway.modelNotice).toBe(unreadable.target?.unavailableReason);
    expect(unreadable.diagnostics.gateway.modelNotice).not.toContain(
      'private-injected-observation-failure-7741'
    );
    expect(unreadable.diagnostics.gateway.modelNotice).not.toContain(
      'No model has a usable provider now'
    );
  });
});
