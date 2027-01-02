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
  readonly assistantTarget?: {
    readonly availability: 'available' | 'unavailable';
    readonly unavailableReason: string | null;
    readonly defaultLogicalModelId: string | null;
    readonly logicalModels?: Array<{ id: string; label: string; capabilities: string[] }>;
  };
}) {
  useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
  const defaultAssistant = {
    availability: 'unavailable' as const,
    unavailableCode: 'model_not_ready',
    unavailableReason:
      'Model "core" has no usable provider now. An administrator can connect or check one in Models and providers.',
    defaultLogicalModelId: 'core',
    logicalModels: [],
  };
  const assistant = { ...defaultAssistant, ...options.assistantTarget };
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
            availability: assistant.availability,
            unavailableReason: assistant.unavailableReason,
            unavailableCode: assistant.unavailableReason ? assistant.unavailableCode : null,
            threadId: null,
            profileId: null,
            logicalModels: assistant.logicalModels ?? [],
            defaultLogicalModelId: assistant.defaultLogicalModelId,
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

describe('ChatStarter model guidance', () => {
  it.each([
    { callerKind: 'local', canManageServerCredentials: false, link: true },
    { callerKind: 'session', canManageServerCredentials: true, link: true },
    { callerKind: 'session', canManageServerCredentials: false, link: false },
  ] as const)(
    'shows Core wording unchanged and links only operators ($callerKind, link=$link)',
    async (options) => {
      const { client } = renderChatStarter(options);
      expect(
        await screen.findByText(
          'Model "core" has no usable provider now. An administrator can connect or check one in Models and providers.'
        )
      ).toBeInTheDocument();
      if (options.link) {
        expect(
          await screen.findByRole('link', { name: 'Open Models and providers' })
        ).toHaveAttribute('href', '/settings/gateway');
      } else {
        await vi.waitFor(() =>
          expect(client.operations['credential.list']).toHaveBeenCalledTimes(1)
        );
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
      }
    }
  );
  it('renders no model-unavailability notice for a usable model', async () => {
    const { client } = renderChatStarter({
      callerKind: 'session',
      canManageServerCredentials: true,
      assistantTarget: {
        availability: 'available',
        unavailableReason: null,
        defaultLogicalModelId: 'core',
        logicalModels: [{ id: 'core', label: 'Core', capabilities: ['chat-completions'] }],
      },
    });

    expect(await screen.findByText('Start a chat')).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(client.operations['conversation.targets']).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Choose a model' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Open Models and providers' })
    ).not.toBeInTheDocument();
  });
});
