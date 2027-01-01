import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { renderForm as render } from '../../test/form-check';

export const POISON = 'okt_FAKE_4';
export const RECOVERY = {
  recovery: {
    workspaceId: 'ws_00000000-0000-7981-ab18-24cc470147b4',
    ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
    administratorMembershipStatus: null,
    registryRevision: 7,
    secret: POISON,
  },
  token: POISON,
};
export const DISABLED = {
  user: {
    userId: 'usr_00000000-0000-7696-8ea8-dab52c9a8217',
    status: 'disabled' as const,
    disabledAt: '2026-09-14T10:00:00.000Z',
    secret: POISON,
  },
  token: POISON,
};

/** The authorized Workspace selector and the three scoped operations share one session. */
export function makeClient(): CoreClient {
  return {
    core: { meta: async () => ({}) },
    operations: {
      'credential.list': vi.fn().mockResolvedValue({ items: [], canManageServerCredentials: true }),
      'workspace.list': vi.fn().mockResolvedValue({
        items: [
          {
            workspace: { id: RECOVERY.recovery.workspaceId, name: 'Research', kind: 'general' },
            accessCause: 'administrator',
            membershipStatus: null,
            registryRevision: 7,
          },
        ],
      }),
      'workspace.access-recovery-read': vi.fn().mockResolvedValue(RECOVERY),
      'workspace.access-recover': vi.fn().mockResolvedValue({
        recovery: {
          ...RECOVERY.recovery,
          administratorMembershipStatus: 'active',
          registryRevision: 8,
        },
      }),
      'user.lookup': vi.fn().mockResolvedValue({
        userId: DISABLED.user.userId,
        displayName: 'Robin',
        status: 'active',
      }),
      'user.disable': vi.fn().mockResolvedValue(DISABLED),
    },
  } as unknown as CoreClient;
}

/** Mount the actual registered surface without a selected Workspace. */
export function renderScreen(client: CoreClient, id = 'workspace-access-recovery') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>{SURFACE_ELEMENTS[id] ?? null}</CoreClientProvider>
      </QueryClientProvider>
    ),
    queryClient,
  };
}
