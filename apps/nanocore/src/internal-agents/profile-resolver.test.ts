import { describe, expect, it } from 'vitest';

import { ProviderRegistry } from '../providers/registry.js';
import { resolveInternalRoleProfile } from './profile-resolver.js';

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
    const resolved = resolveInternalRoleProfile({
      roleId: 'assistant',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      gatewayConfig,
      providerRegistry: providers,
      profilesConfig: {
        schemaVersion: 1,
        defaultLogicalModelId: 'reasoning',
        profiles: [
          {
            id: 'assistant-default',
            roleId: 'assistant',
            preferredLogicalModelId: 'reasoning',
            compatibleLogicalModelIds: [],
            requiredLogicalModelCapabilities: ['chat-completions'],
            limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 120_000 },
          },
        ],
      },
      workspaceConfig: {
        schemaVersion: 1,
        workspace: {
          name: 'Demo',
          defaultAgentId: null,
          agents: [],
          internalRoles: [{ roleId: 'assistant', profileId: 'assistant-default' }],
          assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
          roots: [],
        },
      },
    });

    expect(resolved).toMatchObject({
      profile: { id: 'assistant-default' },
      logicalModel: { id: 'reasoning' },
      logicalModels: [{ id: 'reasoning' }],
    });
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
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        requestedLogicalModelId: 'unlisted',
        gatewayConfig,
        providerRegistry: providers,
        profilesConfig: { schemaVersion: 1, profiles: [], defaultLogicalModelId: 'reasoning' },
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
    const shippedGateway = {
      schemaVersion: 1 as const,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'shipped' as const,
        },
        {
          id: 'flash',
          displayName: 'Flash',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'shipped' as const,
        },
        {
          id: 'pro',
          displayName: 'Pro',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'shipped' as const,
        },
      ],
    };
    const profilesConfig = {
      schemaVersion: 1 as const,
      defaultLogicalModelId: 'core',
      profiles: [
        {
          id: 'assistant-default',
          roleId: 'assistant' as const,
          preferredLogicalModelId: 'core',
          compatibleLogicalModelIds: ['pro', 'flash'],
          requiredLogicalModelCapabilities: ['chat-completions'],
          limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 600_000 },
        },
        {
          id: 'knowledge-manager-default',
          roleId: 'knowledge-manager' as const,
          preferredLogicalModelId: 'flash',
          compatibleLogicalModelIds: ['core'],
          requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
          limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 300_000 },
        },
      ],
    };
    const wsId = 'ws_00000000-0000-7000-8000-000000000001';
    const connected = (ref: string | undefined) => ref === 'vault://vault_openai';

    // Knowledge Manager prefers flash (empty), nobody set an override -> falls back to core.
    const kmFallback = resolveInternalRoleProfile({
      roleId: 'knowledge-manager',
      workspaceId: wsId,
      gatewayConfig: shippedGateway,
      providerRegistry: coreOnlyProviders,
      providerCredentialConfigured: connected,
      profilesConfig,
    });
    expect(kmFallback?.logicalModel.id).toBe('core');

    // Unset role with no profile whose defaultLogicalModelId is empty -> falls back to core.
    const unsetFallback = resolveInternalRoleProfile({
      roleId: 'goal-orchestrator',
      workspaceId: wsId,
      gatewayConfig: shippedGateway,
      providerRegistry: coreOnlyProviders,
      providerCredentialConfigured: connected,
      profilesConfig: { schemaVersion: 1, defaultLogicalModelId: 'flash', profiles: [] },
    });
    expect(unsetFallback?.logicalModel.id).toBe('core');

    // Explicit per-request call to an empty preset stays refused (never substitutes core).
    expect(
      resolveInternalRoleProfile({
        roleId: 'assistant',
        workspaceId: wsId,
        requestedLogicalModelId: 'pro',
        gatewayConfig: shippedGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
        profilesConfig,
      })
    ).toBeNull();

    // Explicit Workspace override pinning a role to an empty preset stays refused (never falls back to core).
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: shippedGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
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
        gatewayConfig: shippedGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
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
        gatewayConfig: shippedGateway,
        providerRegistry: coreOnlyProviders,
        providerCredentialConfigured: connected,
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
          routes: 'shipped' as const,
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
        profilesConfig: privateProfiles,
      })
    ).toBeNull();

    // 2. An authored `flash` with `routes: []` (not `routes: 'shipped'`) stays empty and never falls back to `core`.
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
          routes: 'shipped' as const,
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
      profiles: [
        {
          id: 'knowledge-manager-default',
          roleId: 'knowledge-manager' as const,
          preferredLogicalModelId: 'flash',
          compatibleLogicalModelIds: ['core'],
          requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
          limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 300_000 },
        },
      ],
    };
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: authoredEmptyFlashGateway,
        providerRegistry: richProviders,
        providerCredentialConfigured: connected,
        profilesConfig: kmProfiles,
      })
    ).toBeNull();

    // 3. A shipped tier that HAS computed supply but lacks a required capability stays refused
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
    const shippedBothGateway = {
      schemaVersion: 1 as const,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'shipped' as const,
        },
        {
          id: 'flash',
          displayName: 'Flash',
          contextManagement: [{ type: 'compaction' as const, compactThreshold: 128_000 }],
          routes: 'shipped' as const,
        },
      ],
    };
    expect(
      resolveInternalRoleProfile({
        roleId: 'knowledge-manager',
        workspaceId: wsId,
        gatewayConfig: shippedBothGateway,
        providerRegistry: shippedWithNonToolFlash,
        providerCredentialConfigured: connected,
        profilesConfig: kmProfiles,
      })
    ).toBeNull();
  });
});
