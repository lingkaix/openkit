import {
  HOST_FENCE_OPERATION_DEFINITIONS,
  type NanoHostTransportTokenRecord,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { HostsScreen } from './HostsScreen';

export type Facts = OperationOutput<'nanohost.fence-read'>;

export const DAY_MS = 86_400_000;
export const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
export const id = (kind: string, n: number) =>
  `${kind}_00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

export const token = (n: number, change: Partial<NanoHostTransportTokenRecord> = {}) => ({
  tokenId: id('nhtok', n),
  ownerNanoHostIdentityId: 'host-1',
  tokenType: 'nanohost-transport' as const,
  scope: 'nanohost-transport' as const,
  deploymentId: id('dep', 1),
  status: 'active' as const,
  issuedAt: inDays(-n),
  expiresAt: inDays(30),
  revokedAt: null,
  predecessorTokenId: null,
  rotationOverlapExpiresAt: null,
  responsibleServerAdminActorId: id('usr', 1),
  lastUsedAt: null,
  lastUsedEntry: null,
  lastUsedSource: null,
  ...change,
});

export const turn = { workspaceId: id('ws', 1), threadId: id('th', 1), turnId: id('tu', 1) };
export const none = { count: 0, items: [] };

/** An answer in the form that Core promises. */
export const facts = (change: Partial<Facts> = {}): Facts =>
  HOST_FENCE_OPERATION_DEFINITIONS['nanohost.fence-read'].outputSchema.parse({
    hostId: 'host-1',
    state: 'unreachable',
    isConfigured: true,
    lastContactAt: inDays(-1),
    notice: null,
    refusal: null,
    expectedRevision: 41,
    ends: {
      ...{ turns: none, sandboxes: none, threadStorages: none, storagesInRemoval: none },
      transportTokens: 1,
    },
    ...change,
  });

export function show(options: Parameters<typeof visit>[0]) {
  return visit(options).operations;
}

export function visit({
  tokens = [token(1)],
  canManage = true,
  ...operations
}: {
  tokens?: NanoHostTransportTokenRecord[];
  canManage?: boolean;
  [operation: string]: unknown;
}) {
  const client = {
    operations: {
      'credential.list': vi.fn(async () => ({
        canManageServerCredentials: canManage,
        items: tokens.map((record) => ({
          ...{ kind: 'nanohost-transport' as const, id: record.tokenId, record },
        })),
      })),
      'nanohost.fence-read': vi.fn(async () => facts()),
      ...operations,
    },
  } as unknown as CoreClient;
  const mounted = render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <HostsScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  return {
    ...mounted,
    operations: client.operations as unknown as Record<string, ReturnType<typeof vi.fn>>,
  };
}

export const host = (hostId = 'host-1') => screen.findByRole('region', { name: `Host ${hostId}` });
export const press = async (name: string) => {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
};
