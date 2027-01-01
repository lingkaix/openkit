import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { ConfigurationScreen } from './ConfigurationScreen';
import { type ConfigEntityKey, serverConfigKey } from './config-draft';

export const TIMESTAMP = '2026-12-28T00:00:00.000Z';
export const TARGET_GEN = 'sha256:0000000000000000000000000000000000000000000000000000000000000001';
export const REV_1 = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
export const REV_2 = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
export const REV_PROVIDER_1 =
  'sha256:3333333333333333333333333333333333333333333333333333333333333333';
export const REV_OTHER = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
export const REV_ACK = 'sha256:5555555555555555555555555555555555555555555555555555555555555555';

export const SERVER_KEY = serverConfigKey('server.runtime');
export const PROVIDER_KEY = serverConfigKey('provider', 'openai');

export function summaryFor(key: ConfigEntityKey, revisionId: string, removed = false) {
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

export function readResponse(
  key: ConfigEntityKey,
  revisionId: string | null,
  document: Record<string, unknown> | null,
  targetGeneration = TARGET_GEN
) {
  return {
    key,
    targetGeneration,
    currentRevisionId: revisionId,
    readSet: { expectedRevision: revisionId, targetGeneration, dependencies: [] },
    selectedRevision: revisionId ? summaryFor(key, revisionId, false) : null,
    document,
  };
}

export function applyResponse(
  key: ConfigEntityKey,
  revisionId: string,
  extra?: {
    horizons?: Array<{
      fieldPath: string;
      horizon: 'immediate' | 'turn-admission' | 'sandbox-quiescence' | 'process-restart';
    }>;
    warnings?: Array<{ path: string; key: string; message: string }>;
  }
) {
  return {
    outcome: 'active' as const,
    key,
    revisionId,
    predecessorId: REV_1,
    documentDigest: revisionId,
    readSet: { expectedRevision: revisionId, targetGeneration: TARGET_GEN, dependencies: [] },
    removed: false,
    decisionId: 'dec_2',
    auditEventId: 'aud_2',
    publishedAt: TIMESTAMP,
    horizons: extra?.horizons ?? [{ fieldPath: 'defaults', horizon: 'immediate' as const }],
    warnings: extra?.warnings ?? [],
    replayed: false,
  };
}

export const DEFAULT_LIST = {
  targetGeneration: TARGET_GEN,
  items: [summaryFor(SERVER_KEY, REV_1), summaryFor(PROVIDER_KEY, REV_PROVIDER_1)],
};

export const DEFAULT_SERVER_DOC = {
  schemaVersion: 1,
  defaults: { defaultAgentId: 'pi' },
};

export const DEFAULT_PROVIDER_DOC = {
  schemaVersion: 2,
  id: 'openai',
  displayName: 'OpenAI',
  kind: 'direct',
  models: ['gpt-5'],
  credentialSource: { kind: 'vault-key', secretRef: 'vault://vault_1' },
};

export function makeClient(
  listConfigs: CoreClient['operations']['config.list'] = vi.fn().mockResolvedValue(DEFAULT_LIST)
): CoreClient {
  return {
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({ items: [] }),
      'config.list': listConfigs,
      'config.read': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => {
        if (key.kind === 'provider') {
          return readResponse(key, REV_PROVIDER_1, DEFAULT_PROVIDER_DOC);
        }
        return readResponse(key, REV_1, DEFAULT_SERVER_DOC);
      }),
      'config.validate': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => ({
        valid: true,
        key,
        targetGeneration: TARGET_GEN,
        documentDigest: REV_2,
        warnings: [],
        horizons: [{ fieldPath: 'defaults', horizon: 'immediate' as const }],
        unavailableDependents: [],
        widening: false,
        nonLockoutOk: true,
        errors: [],
      })),
      'config.apply': vi
        .fn()
        .mockImplementation(async ({ key }: { key: ConfigEntityKey }) => applyResponse(key, REV_2)),
      'runtime.schemas': vi.fn().mockResolvedValue({
        schemas: [
          {
            kind: 'server.runtime',
            title: 'Server runtime configuration',
            schema: { type: 'object', properties: { defaults: { type: 'object' } } },
          },
          {
            kind: 'provider',
            title: 'Provider profile configuration',
            schema: { type: 'object', properties: { kind: { type: 'string' } } },
          },
        ],
      }),
    },
  } as unknown as CoreClient;
}

export function renderScreen(client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <ConfigurationScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...rendered, queryClient };
}
