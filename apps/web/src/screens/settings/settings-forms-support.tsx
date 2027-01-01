import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { ServerVaultSecretsPanel } from './ServerVaultSecretsPanel';

export const REFERENCE_ID = allocateEntityId('vault');
export const GRANT_ID = allocateEntityId('grant');
export const CANARY = 'ghp_FAKE_f227';
/** Observe credential exposure of secret input and the existing Server administration commands. */
export function setup(rotation = false, other?: string) {
  const reference = {
    referenceId: REFERENCE_ID,
    status: 'active',
    currentVersion: rotation ? 7 : 1,
    secretKind: 'mcp-credential',
    material: CANARY,
  };
  const grant = {
    grantId: GRANT_ID,
    vaultReferenceId: REFERENCE_ID,
    status: 'active',
    targetAgentId: null,
    targetLaunchId: null,
    targetCapabilityId: null,
    allowedInjectionPaths: ['gateway-only'],
    lifetime: 'server',
    expiresAt: null,
    approvalId: null,
    policyDecisionId: null,
    material: CANARY,
  };
  const operations = {
    'administration.connector-list': vi.fn().mockResolvedValue({ revision: 4, entries: [] }),
    'administration.connector-inspect': vi.fn(),
    'agent.list': vi
      .fn()
      .mockResolvedValue({ items: [{ id: 'agent_review', name: 'Reviewer', status: 'enabled' }] }),
    'vault.server-use-list': vi.fn().mockResolvedValue({ vaultUseRecords: [] }),
    'vault.server-mcp-reference-list': vi.fn().mockResolvedValue({
      items: other
        ? [reference, { ...reference, referenceId: other, currentVersion: 8 }]
        : [reference],
    }),
    'vault.server-mcp-grant-list': vi.fn().mockResolvedValue({ items: [grant] }),
    'vault.server-mcp-secret-create': vi.fn().mockResolvedValue(reference),
    'vault.server-mcp-secret-rotate': vi.fn().mockResolvedValue(reference),
    'vault.server-mcp-secret-revoke': vi
      .fn()
      .mockResolvedValue({ ...reference, status: 'revoked' }),
    'vault.server-mcp-grant-create': vi.fn().mockResolvedValue(grant),
    'vault.server-mcp-grant-narrow': vi.fn().mockResolvedValue({ grant, revokedGrant: grant }),
    'vault.server-mcp-grant-revoke': vi.fn().mockResolvedValue({ ...grant, status: 'revoked' }),
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider
        client={
          { core: { meta: vi.fn().mockResolvedValue({}) }, operations } as unknown as CoreClient
        }
      >
        <MemoryRouter>
          <ServerVaultSecretsPanel />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { operations, cache, reference, grant, ...mounted };
}
