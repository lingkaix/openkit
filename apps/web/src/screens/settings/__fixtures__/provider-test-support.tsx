import type { CoreClient } from '@openkit/core-client';
import { vi } from 'vitest';
import type { ConfigEntityKey, ConfigFieldHorizon } from '../config-draft';

export const TIMESTAMP = '2026-08-30T00:00:00.000Z';
export const REFRESHED_AT = '2026-08-30T01:00:00.000Z';
export const API_KEY = 'sk-FAKE_d537';
export const TARGET_GEN = 'sha256:0000000000000000000000000000000000000000000000000000000000000001';
export const REV_1 = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
export const REV_2 = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
export const REV_GATEWAY =
  'sha256:3333333333333333333333333333333333333333333333333333333333333333';
export const REV_PROVIDER =
  'sha256:4444444444444444444444444444444444444444444444444444444444444444';
export function baseSet(expectedRevision: string | null) {
  return { expectedRevision, targetGeneration: TARGET_GEN, dependencies: [] };
}

export function makeRevision(key: ConfigEntityKey, revisionId: string, removed = false) {
  const version = key.kind === 'provider' || key.kind === 'agent' ? 2 : 1;
  return {
    key,
    revisionId,
    predecessorId: null,
    documentDigest: revisionId,
    documentVersion: version,
    schemaVersion: version,
    origin: 'publication' as const,
    removed,
    publishedAt: TIMESTAMP,
    decisionId: 'dec_1',
    auditEventId: 'aud_1',
    reason: null,
  };
}

export function configRead(
  key: ConfigEntityKey,
  revisionId: string | null,
  document: Record<string, unknown> | null,
  extra?: {
    providerKeyBinding?:
      | { secretRef: string; state: 'active'; materialVersion: number }
      | { secretRef: string; state: 'revoked' | 'absent' };
  }
) {
  return {
    key,
    targetGeneration: TARGET_GEN,
    readSet: baseSet(revisionId),
    currentRevisionId: revisionId,
    selectedRevision: revisionId ? makeRevision(key, revisionId, false) : null,
    document,
    ...(extra?.providerKeyBinding ? { providerKeyBinding: extra.providerKeyBinding } : {}),
  };
}

export function configApplyResult(
  key: ConfigEntityKey,
  revisionId: string,
  extra?: {
    removed?: boolean;
    replayed?: boolean;
    horizons?: readonly ConfigFieldHorizon[];
    warnings?: readonly { path: string; key: string; message: string }[];
    externalErasure?: { status: 'confirmed' | 'failed' | 'unknown'; referenceId: string };
  }
) {
  return {
    outcome: 'active' as const,
    readSet: baseSet(revisionId),
    key,
    revisionId,
    predecessorId: REV_1,
    documentDigest: revisionId,
    removed: extra?.removed ?? false,
    decisionId: 'dec_2',
    auditEventId: 'aud_2',
    publishedAt: TIMESTAMP,
    horizons: extra?.horizons
      ? [...extra.horizons]
      : [{ fieldPath: 'logicalModels', horizon: 'turn-admission' as const }],
    warnings: extra?.warnings ? [...extra.warnings] : [],
    replayed: extra?.replayed ?? false,
    ...(extra?.externalErasure ? { externalErasure: extra.externalErasure } : {}),
  };
}
export const PROVIDERS = {
  providers: [
    {
      subscriptionProviderId: 'openai-codex' as const,
      displayName: 'OpenAI Codex' as const,
      loginModes: ['device_code'] as ['device_code'],
      quotaCapability: 'available' as const,
    },
    {
      subscriptionProviderId: 'xai' as const,
      displayName: 'xAI' as const,
      loginModes: ['device_code'] as ['device_code'],
      quotaCapability: 'available' as const,
    },
  ],
};
export const CODEX_ACCOUNT = {
  readSet: baseSet(REV_1),
  subscriptionProviderId: 'openai-codex' as const,
  accountSlotId: 'primary',
  displayName: 'Codex primary',
  boundProviderIds: ['provider_codex'],
  status: 'logged_out' as const,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
export const PENDING_ACCOUNT = {
  ...CODEX_ACCOUNT,
  status: 'pending' as const,
  interaction: {
    mode: 'device_code' as const,
    interactionId: 'interaction-pending',
    verificationUrl: 'https://example.com/device',
    userCode: 'ABCD-EFGH',
  },
};
export const LOGGED_IN_ACCOUNT = {
  ...CODEX_ACCOUNT,
  status: 'logged_in' as const,
};
export const CODEX_QUOTA = {
  subscriptionProviderId: 'openai-codex' as const,
  accountSlotId: 'primary',
  availability: 'available' as const,
  observedAt: TIMESTAMP,
  planType: 'plus',
  windows: [
    { id: 'primary', usedPercent: 40.4, remainingPercent: 59.6, resetsAt: TIMESTAMP },
    { id: 'secondary', usedPercent: 99.6, remainingPercent: 0.4 },
  ],
};
export const XAI_QUOTA = {
  subscriptionProviderId: 'xai' as const,
  accountSlotId: 'primary',
  availability: 'available' as const,
  observedAt: TIMESTAMP,
  windows: [{ id: 'included', usedPercent: 12.5, remainingPercent: 87.5, resetsAt: TIMESTAMP }],
};
export const DIAGNOSTICS = {
  service: 'nanocore',
  boot: {
    bootId: 'boot_1',
    acceptingProductWork: true,
    overall: 'ready',
    subsystems: {
      config: { state: 'ready', reasons: [] },
      storage: { state: 'ready', reasons: [] },
      policy: { state: 'ready', reasons: [] },
      vault: { state: 'ready', reasons: [] },
      scheduler: { state: 'ready', reasons: [] },
      llmGateway: { state: 'ready', reasons: [] },
      knowledgeIndex: { state: 'ready', reasons: [] },
    },
  },
  process: {
    observedAt: TIMESTAMP,
    nodeVersion: 'v24.0.0',
    uptimeSeconds: 1.5,
    memory: {
      rssBytes: 1,
      heapUsedBytes: 1,
      heapTotalBytes: 1,
    },
    telemetry: {
      enabled: false,
      exportConfigured: false,
    },
  },
  gateway: {
    status: 'ok',
    endpoints: ['/v1/chat/completions'],
    defaultModelId: 'default',
    titleModelId: null,
    models: [{ id: 'default', displayName: 'Default', capabilities: ['chat'] }],
  },
  providers: {
    diagnostics: [
      {
        code: 'ready',
        message: 'Provider is ready.',
        profileId: 'provider_demo',
        source: 'registry',
        status: 'ready',
      },
    ],
    registry: [
      {
        id: 'provider_demo',
        displayName: 'Demo provider',
        kind: 'custom',
        gatewayCapabilities: { chatCompletions: 'native', responses: 'unsupported' },
        models: ['gpt-demo', 'gpt-strong'],
        defaultModel: 'gpt-demo',
        readiness: { status: 'ready', message: null, checkedAt: TIMESTAMP },
      },
    ],
  },
  capabilities: [],
  runtimeConfig: {
    currentVersion: 3,
    loadedAt: TIMESTAMP,
    lastReload: null,
    lastFailedReload: null,
    pendingRestart: [],
    staleSessions: [],
  },
};

// The title picker reads gateway/default independently of other config entities on this page.
export function withGateway(read: (key: ConfigEntityKey) => Promise<unknown>) {
  return vi.fn(({ key }: { key: ConfigEntityKey }) =>
    key.kind === 'gateway'
      ? Promise.resolve(
          configRead(key, REV_GATEWAY, {
            schemaVersion: 1,
            requiredFeatures: ['openkit.gateway-routing.v1'],
            logicalModels: [],
          })
        )
      : read(key)
  );
}

export function defaultProviderRead(key: ConfigEntityKey) {
  if (key.instanceId === 'provider_demo' || key.instanceId === 'provider_second') {
    const secretRef = 'vault://vault_019f0000-0000-7000-8000-000000000001';
    return configRead(
      key,
      REV_PROVIDER,
      {
        schemaVersion: 2,
        id: key.instanceId,
        displayName: key.instanceId === 'provider_second' ? 'Second' : 'Demo provider',
        kind: 'custom',
        models: ['gpt-demo', 'gpt-strong'],
        defaultModel: 'gpt-demo',
        credentialSource: { kind: 'vault-key', secretRef },
      },
      { providerKeyBinding: { secretRef, state: 'active', materialVersion: 1 } }
    );
  }
  return configRead(key, null, null);
}

export function makeClient(
  overrides: {
    app?: Record<string, unknown>;
    operations?: Record<string, unknown>;
    listProviders?: CoreClient['operations']['provider-subscription.provider-list'];
  } = {}
): CoreClient {
  return {
    core: {
      meta: vi.fn().mockResolvedValue({}),
    },
    app: { ...overrides.app },
    operations: {
      'diagnostics.app': vi.fn().mockResolvedValue(DIAGNOSTICS),
      'config.read': withGateway(async (key) => {
        if (key.kind === 'provider') return defaultProviderRead(key);
        return configRead(key, null, null);
      }),
      'config.validate': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => ({
        valid: true,
        key,
        targetGeneration: TARGET_GEN,
        documentDigest: REV_2,
        warnings: [],
        horizons: [{ fieldPath: 'logicalModels', horizon: 'turn-admission' as const }],
        unavailableDependents: [],
        widening: false,
        nonLockoutOk: true,
        errors: [],
      })),
      'config.apply': vi
        .fn()
        .mockImplementation(async (input: { key: ConfigEntityKey; remove?: boolean }) =>
          configApplyResult(input.key, REV_2, { removed: Boolean(input.remove) })
        ),
      'config.bundle-apply': vi.fn().mockImplementation(
        async (input: {
          scopeKind: 'server' | 'workspace' | 'user';
          ownerId: string;
          manifest: {
            documents: Array<{ kind: ConfigEntityKey['kind']; instanceId: string; digest: string }>;
          };
        }) => ({
          dryRun: false,
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          missingBindings: [],
          results: input.manifest.documents.map((doc) => ({
            key: {
              scopeKind: input.scopeKind,
              ownerId: input.ownerId,
              kind: doc.kind,
              instanceId: doc.instanceId,
            },
            revisionId: REV_2,
            documentDigest: doc.digest,
            horizons: [{ fieldPath: 'logicalModels', horizon: 'turn-admission' as const }],
            warnings: [],
          })),
        })
      ),
      'provider-subscription.provider-list':
        overrides.listProviders ?? vi.fn().mockResolvedValue(PROVIDERS),
      'provider-subscription.account-list': vi
        .fn()
        .mockImplementation(
          ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
            Promise.resolve({
              accounts: providerId === 'openai-codex' ? [CODEX_ACCOUNT] : [],
            })
        ),
      'provider-subscription.account-create': vi.fn().mockResolvedValue({
        ...CODEX_ACCOUNT,
        accountSlotId: 'secondary',
        displayName: 'Codex secondary',
      }),
      'provider-subscription.account-update': vi.fn().mockResolvedValue({
        ...CODEX_ACCOUNT,
        displayName: 'Renamed Codex',
      }),
      'provider-subscription.account-delete': vi.fn().mockResolvedValue(null),
      'provider-subscription.account-status': vi
        .fn()
        .mockImplementation(
          ({
            subscriptionProviderId: provider,
            accountSlotId: slot,
          }: {
            subscriptionProviderId: string;
            accountSlotId: string;
          }) =>
            Promise.resolve({
              ...(provider === 'xai' ? CODEX_ACCOUNT : CODEX_ACCOUNT),
              subscriptionProviderId: provider,
              accountSlotId: slot,
            })
        ),
      'provider-subscription.login-start': vi.fn().mockResolvedValue(PENDING_ACCOUNT),
      'provider-subscription.login-cancel': vi.fn().mockResolvedValue(CODEX_ACCOUNT),
      'provider-subscription.account-logout': vi.fn().mockResolvedValue(CODEX_ACCOUNT),
      'provider-subscription.account-quota': vi
        .fn()
        .mockImplementation(
          ({
            subscriptionProviderId: providerId,
            accountSlotId,
          }: {
            subscriptionProviderId: string;
            accountSlotId: string;
          }) =>
            Promise.resolve(
              providerId === 'xai'
                ? { ...XAI_QUOTA, accountSlotId }
                : { ...CODEX_QUOTA, accountSlotId }
            )
        ),
      'vault.provider-api-key-set': vi
        .fn()
        .mockResolvedValue({ providerId: 'provider_demo', configured: true }),
      'provider-subscription.codex-settings': vi
        .fn()
        .mockImplementation(
          ({
            subscriptionProviderId,
            accountSlotId,
            settings,
          }: {
            subscriptionProviderId: string;
            accountSlotId: string;
            settings: Record<string, boolean>;
          }) =>
            Promise.resolve({
              ...LOGGED_IN_ACCOUNT,
              subscriptionProviderId,
              accountSlotId,
              ...settings,
            })
        ),
      'provider-subscription.account-use-reset': vi.fn().mockResolvedValue({
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
        redeemRequestId: '00000000-0000-4000-8000-000000000001',
        outcome: 'reset',
      }),
      'local-ai.status': vi.fn().mockResolvedValue({
        backends: [
          {
            backendId: 'sherpa-onnx-asr',
            enabled: false,
            selectedModelId: null,
            phase: 'disabled',
            bytesReceived: 0,
            bytesTotal: null,
            license: 'Apache-2.0. SenseVoice and punctuation models, plus the sherpa-onnx runtime.',
            downloadBytes: 240_544_786,
          },
        ],
      }),
      ...overrides.operations,
    },
  } as unknown as CoreClient;
}

export function makeConnectedClient(overrides: Parameters<typeof makeClient>[0] = {}): CoreClient {
  return makeClient({
    ...overrides,
    operations: {
      'provider-subscription.account-list': vi
        .fn()
        .mockImplementation(({ subscriptionProviderId }: { subscriptionProviderId: string }) =>
          Promise.resolve({
            accounts: subscriptionProviderId === 'openai-codex' ? [LOGGED_IN_ACCOUNT] : [],
          })
        ),
      'provider-subscription.account-status': vi
        .fn()
        .mockImplementation(
          ({
            subscriptionProviderId,
            accountSlotId,
          }: {
            subscriptionProviderId: string;
            accountSlotId: string;
          }) => Promise.resolve({ ...LOGGED_IN_ACCOUNT, subscriptionProviderId, accountSlotId })
        ),
      ...overrides.operations,
    },
  });
}
