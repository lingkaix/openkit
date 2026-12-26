import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { accountAdmissionKey } from '../account/session';
import { useWorkspaceStore } from '../workspace-store';
import { ChatStarter } from './ChatStarter';

const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const USER_ID = 'usr_00000000-0000-7000-8000-000000000001';

const ADMITTED_WORKSPACES = {
  items: [
    {
      workspace: { id: WORKSPACE_ID, name: 'Personal', kind: 'personal' },
      membershipStatus: 'active',
      accessCause: 'membership',
      effectiveRole: 'owner',
      isOwner: true,
      ownerUserId: USER_ID,
      membershipRevision: 1,
      registryRevision: 1,
    },
  ],
};

function renderChatStarter(options: {
  readonly callerKind: 'local' | 'session';
  readonly canManageServerCredentials?: boolean;
}) {
  useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
  const client = {
    auth: {
      email: {
        getSession: vi.fn().mockResolvedValue({ user: { id: USER_ID, name: 'Test User' } }),
      },
    },
    operations: {
      'caller.read': vi.fn().mockResolvedValue({
        userId: USER_ID,
        credential: { kind: options.callerKind },
      }),
      'credential.list': vi.fn().mockResolvedValue({
        items: [],
        canManageServerCredentials: options.canManageServerCredentials ?? false,
      }),
      'workspace.list': vi.fn().mockResolvedValue(ADMITTED_WORKSPACES),
      'workspace.resources': vi
        .fn()
        .mockResolvedValue({ knowledge: [], skills: [], agents: [], models: [] }),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      'workspace.dashboard': vi.fn().mockResolvedValue({ recentCompletions: [] }),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'conversation.navigation': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      'conversation.targets': vi.fn().mockResolvedValue({
        workspaceId: WORKSPACE_ID,
        threadId: null,
        defaultTargetRef: 'internal-role:assistant',
        targets: [
          {
            targetRef: 'internal-role:assistant',
            kind: 'assistant',
            label: 'Assistant',
            description: 'OpenKit Core Assistant.',
            availability: 'unavailable',
            unavailableReason:
              'No model is chosen yet. Connect a supported provider or choose a model in Models and providers.',
            threadId: null,
            profileId: null,
            logicalModels: [],
            defaultLogicalModelId: null,
          },
        ],
      }),
      'artifact.list': vi.fn().mockResolvedValue({ items: [] }),
      'worker-environment.list': vi.fn().mockResolvedValue({ items: [] }),
    },
  } as unknown as CoreClient;

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(accountAdmissionKey, ADMITTED_WORKSPACES);

  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={['/']}>
          <ChatStarter />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { client };
}

describe('ChatStarter no-model guidance', () => {
  it('shows the Choose a model link to a server administrator with current authority', async () => {
    renderChatStarter({ callerKind: 'session', canManageServerCredentials: true });

    expect(
      await screen.findByText(
        'No model is chosen yet. Connect a supported provider or choose a model in Models and providers.'
      )
    ).toBeInTheDocument();
    const link = await screen.findByRole('link', { name: 'Choose a model' });
    expect(link).toHaveAttribute('href', '/settings/gateway');
  });

  it('shows the Choose a model link to the implicit local account', async () => {
    renderChatStarter({ callerKind: 'local' });

    const link = await screen.findByRole('link', { name: 'Choose a model' });
    expect(link).toHaveAttribute('href', '/settings/gateway');
  });

  it('tells an ordinary member that a server administrator chooses the model and omits the admin link', async () => {
    const { client } = renderChatStarter({
      callerKind: 'session',
      canManageServerCredentials: false,
    });

    expect(
      await screen.findByText(
        'No model is chosen yet. Ask a server administrator to connect a provider or choose a model for this server.'
      )
    ).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(client.operations['credential.list']).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('link', { name: 'Choose a model' })).not.toBeInTheDocument();
  });
});
