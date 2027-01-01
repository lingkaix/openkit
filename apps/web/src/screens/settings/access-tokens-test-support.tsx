import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { accountAdmissionKey } from '../account/session';
import { AccessTokensScreen } from './AccessTokensScreen';

export const TIMESTAMP = '2026-08-30T00:00:00.000Z';
export const RAW_TOKEN = 'okt_FAKE_3';
export const RECORD = {
  tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
  ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
  scope: 'server-admin' as const,
  workspaceIds: [],
  status: 'active' as const,
  issuedAt: TIMESTAMP,
  expiresAt: '2099-08-30T00:00:00.000Z',
  revokedAt: null,
  predecessorTokenId: null,
  rotatedGraceExpiresAt: null,
  lastUsedAt: null,
  lastUsedEntry: null,
  lastUsedSource: null,
};

export const NANOHOST_TOKEN = {
  tokenId: 'nhtok_00000000-0000-7000-8000-000000000001',
  ownerNanoHostIdentityId: 'nh_00000000-0000-7000-8000-000000000002',
  tokenType: 'nanohost-transport' as const,
  scope: 'nanohost-transport' as const,
  deploymentId: 'dep_00000000-0000-7000-8000-000000000003',
  status: 'active' as const,
  issuedAt: TIMESTAMP,
  expiresAt: '2099-08-30T00:00:00.000Z',
  revokedAt: null,
  predecessorTokenId: null,
  rotationOverlapExpiresAt: null,
  responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
  lastUsedAt: null,
  lastUsedEntry: null,
  lastUsedSource: null,
};

export function makeClient(app: Partial<CoreClient['operations']> = {}): CoreClient {
  return {
    core: { meta: async () => ({}) },
    operations: {
      'caller.read': async () => ({ userId: RECORD.ownerUserId, credential: { kind: 'local' } }),
      'user.lookup': vi
        .fn()
        .mockResolvedValue({ displayName: 'Robin', userId: RECORD.ownerUserId, status: 'active' }),
      'credential.list': vi.fn().mockResolvedValue({
        canManageServerCredentials: true,
        items: [{ kind: 'access-token', id: RECORD.tokenId, record: RECORD, integrationId: null }],
      }),
      'token.create': vi.fn().mockResolvedValue({ token: RAW_TOKEN, record: RECORD }),
      'credential.revoke': vi.fn().mockResolvedValue({ status: 'revoked' }),
      'token.rotate': vi.fn().mockResolvedValue({
        token: RAW_TOKEN,
        record: { ...RECORD, tokenId: 'tok_00000000-0000-7c9e-a136-86e094ee0dc9' },
        rotatedRecord: { ...RECORD, status: 'rotated' },
      }),
      ...app,
    },
  } as unknown as CoreClient;
}

export function renderScreen(client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(accountAdmissionKey, { items: [] });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <AccessTokensScreen />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...rendered, queryClient };
}
