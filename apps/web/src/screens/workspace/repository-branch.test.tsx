import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { WorkspaceRepositoryCard } from './WorkspaceRepositoryCard';

it.each(['release/january', undefined])(
  'refreshes the branch recorded by workspace.read: %s',
  async (branch) => {
    const user = userEvent.setup();
    const workspaceId = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
    const readSet = {
      expectedRevision: `sha256:${'a'.repeat(64)}`,
      targetGeneration: `sha256:${'b'.repeat(64)}`,
      dependencies: [],
    };
    const repository = {
      state: 'configured' as const,
      url: 'https://github.com/example/project.git',
      ...(branch && { branch }),
      revision: readSet.expectedRevision,
      readSet,
      active: true,
    };
    const supply = vi.fn().mockResolvedValue(repository);
    const client = {
      operations: {
        'workspace.repository-supply': supply,
        'workspace.list': async () => ({ items: [] }),
      },
    } as unknown as CoreClient;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CoreClientProvider client={client}>
          <MemoryRouter>
            <WorkspaceRepositoryCard
              workspaceId={workspaceId}
              repository={repository}
              disconnected={false}
              refresh={vi.fn()}
            />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );
    expect(screen.getByLabelText('Branch')).toHaveValue(branch ?? '');
    expect(screen.getByText(branch ? /release\/january/ : /No branch is recorded/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Refresh repository' }));
    await waitFor(() => expect(supply).toHaveBeenCalledOnce());
    expect(supply.mock.calls[0]?.[0]).toStrictEqual({
      workspaceId,
      url: repository.url,
      expectedReadSet: readSet,
      ...(branch && { branch }),
    });
  }
);
