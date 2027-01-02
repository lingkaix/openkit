import type { GatewayConfig } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';

import { ProviderRegistry } from '../providers/registry.js';
import {
  inspectInternalRoleModel,
  resolveInternalRoleProfile,
  SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES,
} from './profile-resolver.js';

const providers = new ProviderRegistry([
  {
    id: 'openai',
    vendor: 'openai',
    displayName: 'OpenAI',
    kind: 'direct',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-5.2'],
  },
]);
const gatewayConfig = {
  schemaVersion: 1 as const,
  enabled: true,
  defaultLogicalModelId: 'reasoning',
  requiredFeatures: [],
  logicalModels: [
    {
      id: 'reasoning',
      displayName: 'Reasoning',
      contextManagement: [{ type: 'compaction' as const, compactThreshold: 8_000 }],
      routes: [{ id: 'primary', providerProfileId: 'openai', providerModel: 'gpt-5.2' }],
    },
  ],
};

describe('internal role profile resolution', () => {
  it('applies explicit, User, Workspace, Server profile, and Gateway preferences in order', () => {
    const modelIds = [
      'explicit-model',
      'user-model',
      'workspace-model',
      'profile-model',
      'server-default',
      'gateway-default',
    ] as const;
    const orderedGateway = {
      ...gatewayConfig,
      defaultLogicalModelId: 'gateway-default',
      logicalModels: modelIds.map((id) => ({
        ...gatewayConfig.logicalModels[0]!,
        id,
        displayName: id,
      })),
    };
    const wsId = 'ws_00000000-0000-7000-8000-000000000001';
    const baseProfile = {
      id: 'assistant-default',
      roleId: 'assistant' as const,
      compatibleLogicalModelIds: [...modelIds],
      requiredLogicalModelCapabilities: ['chat-completions'],
      limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 120_000 },
    };
    const workspaceWith = (preferredLogicalModelId?: string) => ({
      schemaVersion: 1 as const,
      workspace: {
        name: 'Demo',
        defaultAgentId: null,
        agents: [],
        internalRoles: [
          {
            roleId: 'assistant',
            profileId: 'assistant-default',
            ...(preferredLogicalModelId ? { preferredLogicalModelId } : {}),
          },
        ],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
    });
    const userWith = (logicalModelId?: string) => ({
      schemaVersion: 1 as const,
      workspaces: [
        {
          workspaceId: wsId,
          internalRoles: [
            {
              roleId: 'assistant',
              ...(logicalModelId ? { logicalModelId } : {}),
            },
          ],
        },
      ],
    });
    const resolve = (overrides: {
      requestedLogicalModelId?: string;
      userModel?: string;
      workspaceModel?: string;
      profileModel?: string;
      serverDefault?: string;
    }) =>
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: wsId,
        gatewayConfig: orderedGateway,
        providerRegistry: providers,
        ...(overrides.requestedLogicalModelId
          ? { requestedLogicalModelId: overrides.requestedLogicalModelId }
          : {}),
        profilesConfig: {
          schemaVersion: 1,
          ...(overrides.serverDefault ? { defaultLogicalModelId: overrides.serverDefault } : {}),
          profiles: [
            {
              ...baseProfile,
              ...(overrides.profileModel
                ? { preferredLogicalModelId: overrides.profileModel }
                : {}),
            },
          ],
        },
        workspaceConfig: workspaceWith(overrides.workspaceModel),
        userConfig: userWith(overrides.userModel),
      });

    expect(
      resolve({
        requestedLogicalModelId: 'explicit-model',
        userModel: 'user-model',
        workspaceModel: 'workspace-model',
        profileModel: 'profile-model',
        serverDefault: 'server-default',
      })
    ).toMatchObject({
      profile: { id: 'assistant-default' },
      logicalModel: { id: 'explicit-model' },
    });
    expect(
      resolve({
        userModel: 'user-model',
        workspaceModel: 'workspace-model',
        profileModel: 'profile-model',
        serverDefault: 'server-default',
      })?.logicalModel.id
    ).toBe('user-model');
    expect(
      resolve({
        workspaceModel: 'workspace-model',
        profileModel: 'profile-model',
        serverDefault: 'server-default',
      })?.logicalModel.id
    ).toBe('workspace-model');
    expect(
      resolve({
        profileModel: 'profile-model',
        serverDefault: 'server-default',
      })?.logicalModel.id
    ).toBe('profile-model');
    expect(
      resolve({
        serverDefault: 'server-default',
      })?.logicalModel.id
    ).toBe('server-default');
    expect(resolve({})?.logicalModel.id).toBe('gateway-default');
  });

  it('fails closed for a selected profile owned by another role', () => {
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        gatewayConfig,
        providerRegistry: providers,
        profilesConfig: {
          schemaVersion: 1,
          profiles: [
            {
              id: 'knowledge-default',
              roleId: 'knowledge-manager',
              compatibleLogicalModelIds: [],
              requiredLogicalModelCapabilities: [],
              limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 120_000 },
            },
          ],
        },
        userConfig: {
          schemaVersion: 1,
          workspaces: [
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              internalRoles: [{ roleId: 'assistant', profileId: 'knowledge-default' }],
            },
          ],
        },
      })
    ).toBeNull();
  });

  it('rejects an explicit logical model outside the selected profile allowlist', () => {
    const catalogGateway = {
      ...gatewayConfig,
      logicalModels: [
        gatewayConfig.logicalModels[0]!,
        { ...gatewayConfig.logicalModels[0]!, id: 'catalog-other', displayName: 'Catalog Other' },
      ],
    };
    const restrictedProfile = {
      id: 'assistant-default',
      roleId: 'assistant' as const,
      preferredLogicalModelId: 'reasoning',
      compatibleLogicalModelIds: [] as string[],
      requiredLogicalModelCapabilities: ['chat-completions'],
      limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 120_000 },
    };
    const baseInput = {
      roleId: 'assistant',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      gatewayConfig: catalogGateway,
      providerRegistry: providers,
    };
    // Confirm the extra catalog model is valid and selectable when admitted by the profile.
    expect(
      resolveInternalRoleProfile({
        ...baseInput,
        requestedLogicalModelId: 'catalog-other',
        profilesConfig: {
          schemaVersion: 1,
          profiles: [{ ...restrictedProfile, compatibleLogicalModelIds: ['catalog-other'] }],
        },
      })?.logicalModel.id
    ).toBe('catalog-other');
    // Without allowlist admission, the live catalog model is rejected.
    expect(
      resolveInternalRoleProfile({
        ...baseInput,
        requestedLogicalModelId: 'catalog-other',
        profilesConfig: { schemaVersion: 1, profiles: [restrictedProfile] },
      })
    ).toBeNull();
    expect(
      resolveInternalRoleProfile({
        ...baseInput,
        requestedLogicalModelId: 'unlisted',
        profilesConfig: { schemaVersion: 1, profiles: [restrictedProfile] },
      })
    ).toBeNull();
  });

  it('falls back to core for an unset role whose own preset is empty, while keeping explicit calls refused', () => {
    const coreOnlyProviders = new ProviderRegistry([
      {
        id: 'openai',
        vendor: 'openai',
        displayName: 'OpenAI',
        kind: 'direct',
        baseUrl: 'https://api.openai.com/v1',
        models: ['gpt-6.2-sol'],
        secretRef: 'vault://vault_openai',
      },
    ]);
    const presetConfig = {
      schemaVersion: 1 as const,
      tiers: {
        pro: [{ provider: 'openai', model: 'gpt-6.3-astra' }],
        core: [{ provider: 'openai', model: 'gpt-6.2-sol' }],
        flash: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
        lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
      },
    };
    const presetGateway = {
      schemaVersion: 1 as const,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
        {
          id: 'flash',
          displayName: 'Flash',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
        {
          id: 'pro',
          displayName: 'Pro',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
      ],
    };
    const profilesConfig = {
      schemaVersion: 1 as const,
      defaultLogicalModelId: 'core',
      profiles: [...SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES],
    };
    const wsId = 'ws_00000000-0000-7000-8000-000000000001';
    const connected = (ref: string | undefined) => ref === 'vault://vault_openai';

    // Untouched shipped Knowledge Manager default prefers flash (empty preset tier) -> falls back to core.
    const kmFallback = resolveInternalRoleProfile({
      roleId: 'knowledge-manager',
      workspaceId: wsId,
      gatewayConfig: presetGateway,
      providerRegistry: coreOnlyProviders,
      providerCredentialConfigured: connected,
      modelPresets: presetConfig,
      profilesConfig,
    });
    expect(kmFallback?.logicalModel.id).toBe('core');

    // When model-presets.jsonc is missing (modelPresets: null), there is no fallback to core.
    const explicitCoreGateway = {
      ...presetGateway,
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: [
            { id: 'direct-core', providerProfileId: 'openai', providerModel: 'gpt-6.2-sol' },
          ],
        },
        {
          id: 'flash',
          displayName: 'Flash',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
      ],
    };
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: explicitCoreGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: null,
        profilesConfig,
      })
    ).toBeNull();

    const disconnected = {
      roleId: 'knowledge-manager',
      gatewayConfig: presetGateway,
      providerRegistry: coreOnlyProviders,
      providerCredentialConfigured: () => false,
      modelPresets: presetConfig,
      profilesConfig,
    };
    expect(inspectInternalRoleModel(disconnected)).toMatchObject({
      chosenModelId: 'core',
      unavailableReason: expect.stringContaining('"core" has no usable provider now'),
    });
    expect(
      inspectInternalRoleModel({ ...disconnected, requestedLogicalModelId: 'flash' })
    ).toMatchObject({
      chosenModelId: 'flash',
      unavailableReason: expect.stringContaining('"flash" has no usable provider now'),
    });

    // A server-authored defaultLogicalModelId ('flash') with no profile is an operator choice:
    // it stays on empty `flash` and never silently switches to `core`.
    const serverAuthoredDefault = resolveInternalRoleProfile({
      roleId: 'goal-orchestrator',
      workspaceId: wsId,
      gatewayConfig: presetGateway,
      providerRegistry: coreOnlyProviders,
      providerCredentialConfigured: connected,
      modelPresets: presetConfig,
      profilesConfig: { schemaVersion: 1, defaultLogicalModelId: 'flash', profiles: [] },
    });
    expect(serverAuthoredDefault?.logicalModel.id).toBe('flash');
    expect(serverAuthoredDefault?.logicalModel.routes).toEqual([]);

    // A server-authored sole Assistant profile (`operator-only`) preferring `flash` with `core` compatible
    // never silently switches to `core`.
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: wsId,
        gatewayConfig: presetGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig: {
          schemaVersion: 1,
          defaultLogicalModelId: 'core',
          profiles: [
            {
              id: 'operator-only',
              roleId: 'assistant',
              preferredLogicalModelId: 'flash',
              compatibleLogicalModelIds: ['core'],
              requiredLogicalModelCapabilities: ['chat-completions'],
              limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 600_000 },
            },
          ],
        },
      })
    ).toBeNull();

    // Editing a built-in profile (`assistant-default` -> prefer `pro`, or `knowledge-manager-default` -> prefer `pro`
    // or customized limits) makes it a server-authored preference -> never falls back to `core`.
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: wsId,
        gatewayConfig: presetGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig: {
          schemaVersion: 1,
          defaultLogicalModelId: 'core',
          profiles: [
            {
              id: 'assistant-default',
              roleId: 'assistant',
              preferredLogicalModelId: 'pro',
              compatibleLogicalModelIds: ['core', 'flash', 'lite'],
              requiredLogicalModelCapabilities: ['chat-completions'],
              limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 600_000 },
            },
          ],
        },
      })
    ).toBeNull();
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: presetGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig: {
          schemaVersion: 1,
          defaultLogicalModelId: 'core',
          profiles: [
            {
              id: 'knowledge-manager-default',
              roleId: 'knowledge-manager',
              preferredLogicalModelId: 'pro',
              compatibleLogicalModelIds: ['core'],
              requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
              limits: { maxModelTurns: 8, maxToolCalls: 24, deadlineMs: 300_000 },
            },
          ],
        },
      })
    ).toBeNull();

    // Explicit per-request call to an empty preset stays refused (never substitutes core).
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: wsId,
        requestedLogicalModelId: 'pro',
        gatewayConfig: presetGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig,
      })
    ).toBeNull();

    // Explicit Workspace override pinning a role to an empty preset stays refused (never falls back to core).
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: presetGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig,
        workspaceConfig: {
          schemaVersion: 1,
          workspace: {
            name: 'Demo',
            defaultAgentId: null,
            agents: [],
            internalRoles: [{ roleId: 'knowledge-manager', preferredLogicalModelId: 'flash' }],
            assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
            roots: [],
          },
        },
      })
    ).toBeNull();

    // Explicit User override pinning a role to an empty preset stays refused (never falls back to core).
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: presetGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig,
        userConfig: {
          schemaVersion: 1,
          workspaces: [
            {
              workspaceId: wsId,
              internalRoles: [{ roleId: 'knowledge-manager', logicalModelId: 'flash' }],
            },
          ],
        },
      })
    ).toBeNull();

    // Explicit Workspace profile selection never falls back to core even when core is compatible.
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: presetGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig,
        workspaceConfig: {
          schemaVersion: 1,
          workspace: {
            name: 'Demo',
            defaultAgentId: null,
            agents: [],
            internalRoles: [
              { roleId: 'knowledge-manager', profileId: 'knowledge-manager-default' },
            ],
            assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
            roots: [],
          },
        },
      })
    ).toBeNull();
  });

  it('never falls back to core for an authored empty list, private logical model, or missing capability', () => {
    const wsId = 'ws_00000000-0000-7000-8000-000000000001';
    const connected = (ref: string | undefined) => ref === 'vault://vault_openai';
    const richProviders = new ProviderRegistry([
      {
        id: 'openai',
        vendor: 'openai',
        displayName: 'OpenAI',
        kind: 'direct',
        baseUrl: 'https://api.openai.com/v1',
        models: ['gpt-6.2-sol', 'gpt-6-flash-lite'],
        modelMetadata: {
          'gpt-6.2-sol': {
            limit: { context: 200_000, output: 16_384 },
            tool_call: true,
            modalities: { input: ['text', 'image'], output: ['text'] },
          },
          'gpt-6-flash-lite': {
            limit: { context: 200_000, output: 16_384 },
            tool_call: false,
            modalities: { input: ['text'], output: ['text'] },
          },
        },
        secretRef: 'vault://vault_openai',
      },
    ]);

    // 1. Workspace selects profile `explicit-private` preferring `only-private` with `routes: []`
    // and compatible `['core']`: must stay null (never silently switch to `core`).
    const presetConfig = {
      schemaVersion: 1 as const,
      tiers: {
        pro: [{ provider: 'openai', model: 'gpt-6.3-astra' }],
        core: [{ provider: 'openai', model: 'gpt-6.2-sol' }],
        flash: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
        lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
      },
    };
    const privateGateway = {
      schemaVersion: 1 as const,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
        {
          id: 'only-private',
          displayName: 'Only Private',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: [],
        },
      ],
    };
    const privateProfiles = {
      schemaVersion: 1 as const,
      defaultLogicalModelId: 'core',
      profiles: [
        {
          id: 'explicit-private',
          roleId: 'assistant' as const,
          preferredLogicalModelId: 'only-private',
          compatibleLogicalModelIds: ['core'],
          requiredLogicalModelCapabilities: ['chat-completions'],
          limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 600_000 },
        },
      ],
    };
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: wsId,
        gatewayConfig: privateGateway,
        providerRegistry: richProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig: privateProfiles,
        workspaceConfig: {
          schemaVersion: 1,
          workspace: {
            name: 'Demo',
            defaultAgentId: null,
            agents: [],
            internalRoles: [{ roleId: 'assistant', profileId: 'explicit-private' }],
            assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
            roots: [],
          },
        },
      })
    ).toBeNull();
    // Even without a Workspace override, an authored `only-private` (`routes: []`) never switches to `core`.
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: wsId,
        gatewayConfig: privateGateway,
        providerRegistry: richProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig: privateProfiles,
      })
    ).toBeNull();

    // 2. An authored `flash` with `routes: []` (not `routes: 'preset'`) stays empty and never falls back to `core`.
    const authoredEmptyFlashGateway = {
      schemaVersion: 1 as const,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
        {
          id: 'flash',
          displayName: 'Flash (stopped by operator)',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: [],
        },
      ],
    };
    const kmProfiles = {
      schemaVersion: 1 as const,
      defaultLogicalModelId: 'core',
      profiles: [SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES[1]!],
    };
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: authoredEmptyFlashGateway,
        providerRegistry: richProviders,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig: kmProfiles,
      })
    ).toBeNull();

    // 3. A preset tier that HAS computed supply but lacks a required capability stays refused
    // instead of switching to `core`.
    const shippedWithNonToolFlash = new ProviderRegistry([
      {
        id: 'openai',
        vendor: 'openai',
        displayName: 'OpenAI',
        kind: 'direct',
        baseUrl: 'https://api.openai.com/v1',
        models: ['gpt-6.2-sol', 'gpt-6.1-terra'],
        modelMetadata: {
          'gpt-6.2-sol': {
            limit: { context: 200_000, output: 16_384 },
            tool_call: true,
            modalities: { input: ['text'], output: ['text'] },
          },
          'gpt-6.1-terra': {
            limit: { context: 200_000, output: 16_384 },
            tool_call: false,
            modalities: { input: ['text'], output: ['text'] },
          },
        },
        secretRef: 'vault://vault_openai',
      },
    ]);
    const presetBothGateway = {
      schemaVersion: 1 as const,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
        {
          id: 'flash',
          displayName: 'Flash',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'preset' as const,
        },
      ],
    };
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: presetBothGateway,
        providerRegistry: shippedWithNonToolFlash,
        providerCredentialConfigured: connected,
        modelPresets: presetConfig,
        profilesConfig: kmProfiles,
      })
    ).toBeNull();
  });

  it('keeps an exact choice beside a compatible model when supply changes (A-MED-21)', () => {
    const alpha = { ...gatewayConfig.logicalModels[0]!, id: 'alpha' };
    const exact = { ...alpha, id: 'alpha ' };
    const inspect = (models: typeof gatewayConfig.logicalModels) =>
      inspectInternalRoleModel({
        roleId: 'assistant',
        gatewayConfig: { ...gatewayConfig, defaultLogicalModelId: 'alpha ', logicalModels: models },
        providerRegistry: providers,
        profilesConfig: {
          schemaVersion: 1,
          profiles: [
            {
              ...SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES[0]!,
              preferredLogicalModelId: 'alpha ',
              compatibleLogicalModelIds: ['alpha'],
            },
          ],
        },
      });
    expect(inspect([alpha, exact])).toMatchObject({
      chosenModelId: 'alpha ',
      unavailableReason: null,
      selection: { logicalModel: { id: 'alpha ' } },
    });
    expect(inspect([alpha, { ...exact, routes: [] }])).toMatchObject({
      chosenModelId: 'alpha ',
      unavailableReason: expect.stringContaining('"alpha " has no usable provider now'),
    });
    expect(inspect([alpha]).unavailableReason).toBe('This server has no model named "alpha ".');
  });

  it('leaves the choice empty with a live catalog and no default', () => {
    const { defaultLogicalModelId: _, ...noDefault } = gatewayConfig;
    expect(
      inspectInternalRoleModel({
        roleId: 'assistant',
        gatewayConfig: noDefault,
        providerRegistry: providers,
        profilesConfig: { schemaVersion: 1, profiles: [] },
      })
    ).toMatchObject({
      chosenModelId: null,
      unavailableCode: 'model_not_ready',
      unavailableReason: 'No model is chosen.',
      selection: null,
    });
  });

  it('distinguishes away, not ready, and unreadable catalog for internal roles', () => {
    const subProviders = new ProviderRegistry([
      {
        id: 'xai-sub',
        displayName: 'xAI Subscription',
        kind: 'oauth',
        vendor: 'xai',
        models: ['grok-4.7'],
        modelMetadata: {
          'grok-4.7': {
            limit: { context: 128_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
        extensions: { openkit: { subscriptionAccount: { accountSlotId: 'team-xai' } } },
      },
    ]);
    const subGateway: GatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [{ id: 'r1', providerProfileId: 'xai-sub', providerModel: 'grok-4.7' }],
        },
      ],
    };
    const profiles = { schemaVersion: 1 as const, profiles: [] };

    const away = inspectInternalRoleModel({
      roleId: 'assistant',
      gatewayConfig: subGateway,
      providerRegistry: subProviders,
      providerSubscriptionAccountManager: {
        gatewayUnavailableReason: () => 'subscription_vault_unavailable',
      },
      profilesConfig: profiles,
    });
    expect(away).toMatchObject({
      chosenModelId: 'core',
      unavailableCode: 'model_away',
    });

    const notReady = inspectInternalRoleModel({
      roleId: 'assistant',
      gatewayConfig: subGateway,
      providerRegistry: subProviders,
      providerSubscriptionAccountManager: {
        gatewayUnavailableReason: () => 'subscription_account_logged_out',
      },
      profilesConfig: profiles,
    });
    expect(notReady).toMatchObject({
      chosenModelId: 'core',
      unavailableCode: 'model_not_ready',
    });
    expect(away.unavailableReason).not.toBe(notReady.unavailableReason);

    const brokenGateway: GatewayConfig = {
      ...subGateway,
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [{ id: 'broken', logicalModelId: 'missing-child' }],
        },
      ],
    };
    const unreadable = inspectInternalRoleModel({
      roleId: 'assistant',
      gatewayConfig: brokenGateway,
      providerRegistry: subProviders,
      profilesConfig: profiles,
    });
    expect(unreadable).toMatchObject({
      chosenModelId: 'core',
      unavailableCode: 'model_catalog_unreadable',
      selection: null,
    });
    expect(unreadable.unavailableReason).not.toBe(notReady.unavailableReason);
    expect(unreadable.unavailableReason).not.toContain('has no usable provider now');
  });
});
