import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { useWorkspaceStore } from '../workspace-store';
import { ChatStarter } from './ChatStarter';

const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';

describe('ChatStarter no-model guidance', () => {
  it('tells the person no model is chosen yet and leads to Models and providers', async () => {
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
    const client = {
      operations: {
        'workspace.list': vi.fn().mockResolvedValue({
          items: [
            {
              workspace: { id: WORKSPACE_ID, name: 'Personal', kind: 'personal' },
              membershipStatus: 'active',
              accessCause: 'membership',
              effectiveRole: 'owner',
              isOwner: true,
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              membershipRevision: 1,
              registryRevision: 1,
            },
          ],
        }),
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
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={['/']}>
            <ChatStarter />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    expect(
      await screen.findByText(
        'No model is chosen yet. Connect a supported provider or choose a model in Models and providers.'
      )
    ).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Choose a model' });
    expect(link).toHaveAttribute('href', '/settings/gateway');
  });
});
