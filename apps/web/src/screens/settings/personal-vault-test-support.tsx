import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { VaultScreen } from './VaultScreen';

export function setup({
  visible = true,
  share = false,
  workspace = false,
  workersMayHold = false,
} = {}) {
  const referenceId = 'vault_00000000-0000-7665-b682-3d8ade3ac72a';
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const item = {
    referenceId,
    displayName: 'Publishing',
    status: 'active',
    secretKind: 'api-key',
    peopleMaySee: visible,
    workersMayHold,
    fields: [{ id: 'value', type: 'concealed' }],
  };
  const operations = {
    'workspace.list': vi.fn().mockResolvedValue({
      items: [
        {
          workspace: {
            id: workspaceId,
            name: 'Team',
            kind: 'general',
            status: 'active',
            counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
          },
          membershipStatus: 'active',
          accessCause: 'membership',
          role: 'member',
        },
      ],
    }),
    'vault.reference-list': vi.fn().mockResolvedValue({
      workspaceId,
      items: workspace
        ? [
            {
              ...item,
              peopleMaySee: true,
              ownerScope: 'workspace',
              workspaceId,
              currentVersion: 1,
            },
          ]
        : [],
    }),
    'vault.secret-reveal': vi.fn().mockResolvedValue({
      fields: [{ id: 'value', type: 'concealed', value: 'workspace-dialog' }],
    }),
    'vault.workspace-share-list': vi.fn().mockResolvedValue({ items: [] }),
    'vault.grant-list': vi.fn().mockResolvedValue({ workspaceId, items: [] }),
    'vault.use-list': vi.fn().mockResolvedValue({ workspaceId, vaultUseRecords: [] }),
    'vault.grant-request-list': vi.fn().mockResolvedValue({ workspaceId, items: [] }),
    'vault.user-reference-list': vi.fn().mockResolvedValue({ items: [item] }),
    'vault.user-use-list': vi.fn().mockResolvedValue({ vaultUseRecords: [] }),
    'vault.share-list': vi.fn().mockResolvedValue({
      items: share
        ? [
            {
              shareId: 'consent',
              referenceId,
              workspaceId,
              status: 'workspace-deleted',
              audience: 'own-work',
              workersMayHold: false,
              endedAt: null,
            },
          ]
        : [],
    }),
    'vault.share-revoke': vi
      .fn()
      .mockResolvedValue({ keptByTurns: { turns: [], hiddenCount: 1, complete: false } }),
    'vault.user-secret-revoke': vi.fn().mockResolvedValue({
      storedValueErased: true,
      keptByTurns: { turns: [], hiddenCount: 0, complete: true, shownToPerson: true },
    }),
    'vault.user-secret-emergency-revoke': vi.fn().mockResolvedValue({
      storedValueErased: false,
      stoppedTurns: { turns: [], hiddenCount: 0, complete: true },
      stillMayHave: { turns: [], hiddenCount: 2, complete: false, shownToPerson: true },
    }),
    'vault.share-create': vi.fn().mockResolvedValue({ shareId: 'consent' }),
    'vault.user-secret-reveal': vi
      .fn()
      .mockResolvedValue({ fields: [{ id: 'value', type: 'concealed', value: 'only-in-dialog' }] }),
    'vault.user-withdrawal-preview': vi.fn().mockResolvedValue({
      workersWithValue: {
        shownToPerson: true,
        turns: [],
        hiddenCount: 2,
        complete: false,
        programs: [{ connectionId: 'reporting', sessionId: 'daily' }],
      },
    }),
    'vault.user-secret-create': vi.fn().mockResolvedValue(item),
    'vault.user-secret-edit': vi.fn().mockResolvedValue(item),
    'vault.user-secret-rotate': vi.fn().mockResolvedValue(item),
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider
        client={{ core: { meta: async () => ({}) }, operations } as unknown as CoreClient}
      >
        <VaultScreen />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return {
    remountInSameSession: mounted.remountInSameSession,
    cache,
    operations,
    referenceId,
    workspaceId,
    item,
  };
}
