import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { VaultSecretsPanel } from './VaultSecretsPanel';

export const SECRET = 'ghp_fake_test_only_canary';
export const reference = {
  referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
  secretKind: 'github-token',
  currentVersion: 1,
  status: 'active',
};
export const grant = {
  grantId: 'grant_00000000-0000-7304-a220-7c8803035355',
  vaultReferenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
  status: 'active',
  targetAgentId: 'agent_review',
  targetLaunchId: null,
  targetCapabilityId: null,
  allowedInjectionPaths: ['gateway-only'],
  lifetime: 'workspace',
  expiresAt: '2099-01-01T00:00:00.000Z',
  approvalId: null,
  policyDecisionId: null,
};

export const emptyHolders = { turns: [], hiddenCount: 0, complete: true };
export const emptyPreview = {
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  targetKind: 'secret' as const,
  referenceId: reference.referenceId,
  grantId: null,
  secretKind: 'github-token',
  status: 'active' as const,
  workersWithValue: emptyHolders,
  workersUsingThroughOpenKit: emptyHolders,
  affectedAgentsAndTools: [],
  filesImpact: {
    scope: 'secret' as const,
    closureDuration: 'permanent' as const,
    hasUncollectedOrActiveValueHolders: false,
    summary:
      'If OpenKit has not taken the files of these Workers, because it restarted or because the secret stands in one of them, no Worker starts in their directories again and the files there are not published. You then have to make a new Task or Automation.',
  },
  providerRevocationUrl: 'https://github.com/settings/tokens',
};

/** Render the production secret form with observable network and cache boundaries. */
export function setup(other?: string) {
  const operations = {
    'workspace.resources': vi.fn().mockResolvedValue({
      agents: [
        { id: 'agent_review', name: 'Reviewer', status: 'enabled' },
        { id: 'agent_selected', name: 'Selected reviewer', status: 'enabled' },
      ],
    }),
    'vault.reference-list': vi.fn().mockResolvedValue({
      items: other
        ? [reference, { ...reference, referenceId: other, currentVersion: 8 }]
        : [reference],
    }),
    'vault.grant-list': vi.fn().mockResolvedValue({
      items: [{ ...grant, handsOutSecretValue: false, valueDisclosure: null }],
    }),
    'vault.secret-create': vi.fn().mockResolvedValue({ ...reference, material: SECRET }),
    'vault.secret-rotate': vi.fn().mockResolvedValue(reference),
    'vault.secret-revoke': vi.fn().mockResolvedValue({
      ...reference,
      status: 'revoked',
      storedValueErased: true,
      providerRevocationUrl: 'https://github.com/settings/tokens',
      keptByTurns: emptyHolders,
    }),
    'vault.secret-emergency-revoke': vi.fn().mockResolvedValue({
      ...reference,
      status: 'revoked',
      storedValueErased: true,
      providerRevocationUrl: 'https://github.com/settings/tokens',
      stoppedTurns: emptyHolders,
      stillMayHave: emptyHolders,
    }),
    'vault.withdrawal-preview': vi.fn().mockResolvedValue(emptyPreview),
    'vault.grant-create': vi
      .fn()
      .mockResolvedValue({ grantId: 'grant_00000000-0000-7384-bb27-4e38ade00776' }),
    'vault.grant-revoke': vi.fn().mockResolvedValue({
      ...grant,
      status: 'revoked',
      keptByTurns: emptyHolders,
    }),
    'vault.grant-narrow': vi.fn().mockResolvedValue({
      revokedGrant: { ...grant, status: 'revoked' },
      grant,
      keptByTurns: emptyHolders,
    }),
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider
        client={{ core: { meta: async () => ({}) }, operations } as unknown as CoreClient}
      >
        <VaultSecretsPanel workspaceId="ws_00000000-0000-7000-8000-000000000001" />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { operations, cache, ...view };
}
