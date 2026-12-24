import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { TurnChangesPanel } from './timeline/TurnChangesPanel';

const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const THREAD_ID = 'th_00000000-0000-70a0-9cde-4561f64881c6';
const TURN_ID = 'tu_00000000-0000-7da3-a7fc-80982f9b215e';
const ARTIFACT_ID = 'ar_00000000-0000-7da3-a7fc-80982f9b215e';

function makeClient(overrides: {
  turnChanges: ReturnType<typeof vi.fn>;
  reviewDecide?: ReturnType<typeof vi.fn>;
}): CoreClient {
  return {
    health: vi.fn().mockResolvedValue({ status: 'ok' }),
    operations: {
      'sync.turn-changes': overrides.turnChanges,
      'sync.review-decide':
        overrides.reviewDecide ??
        vi.fn().mockResolvedValue({
          review: { id: 'wsr_1', status: 'accepted' },
        }),
    },
  } as unknown as CoreClient;
}

function renderPanel(client: CoreClient, hideWhenEmpty = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <StrictMode>
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <TurnChangesPanel
              workspaceId={WORKSPACE_ID}
              threadId={THREAD_ID}
              turnId={TURN_ID}
              hideWhenEmpty={hideWhenEmpty}
            />
          </CoreClientProvider>
        </QueryClientProvider>
      </MemoryRouter>
    </StrictMode>
  );
}

describe('TurnChangesPanel (#1114)', () => {
  it('shows Git changes as read-only with an expandable diff and no accept/reject buttons', async () => {
    const turnChanges = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'git',
      unavailableCause: null,
      collectionId: 'col_git_1',
      changedPaths: [{ path: 'src/app.ts', status: 'modified', binary: false }],
      diffSummary: { filesChanged: 1, additions: 2, deletions: 1 },
      patchPayload: {
        mediaType: 'text/x-diff',
        text: 'diff --git a/src/app.ts b/src/app.ts\n-old\n+new\n+line2\n',
      },
      review: null,
    });

    renderPanel(makeClient({ turnChanges }));

    expect(await screen.findByText('src/app.ts')).toBeInTheDocument();
    expect(screen.getByText('Git · read-only')).toBeInTheDocument();
    expect(screen.getByText('+2 -1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject changes' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }));
    expect(screen.getByText(/\+line2/)).toBeInTheDocument();
  });

  it('allows accepting or rejecting a pending non-Git change and refreshes after the decision', async () => {
    let status: 'pending' | 'rejected' = 'pending';
    const turnChanges = vi.fn().mockImplementation(async () => ({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'non_git',
      unavailableCause: null,
      collectionId: 'col_fs_1',
      changedPaths: [
        { path: 'notes/draft.md', status: 'added', binary: false, newPermissions: '0644' },
      ],
      diffSummary: { filesChanged: 1, additions: 1, deletions: 0 },
      patchPayload: {
        mediaType: 'text/x-diff',
        text: 'diff --git a/notes/draft.md b/notes/draft.md\n+hello draft\n',
      },
      review: {
        reviewId: 'wsr_fs_1',
        changeSetId: 'wcs_fs_1',
        artifactId: ARTIFACT_ID,
        status,
        canDecide: true,
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    }));
    const reviewDecide = vi.fn().mockImplementation(async () => {
      status = 'rejected';
      return { review: { id: 'wsr_fs_1', status: 'rejected' } };
    });

    renderPanel(makeClient({ turnChanges, reviewDecide }));

    expect(await screen.findByText('notes/draft.md')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reject changes' }));

    await waitFor(() => {
      expect(reviewDecide).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          reviewId: 'wsr_fs_1',
          decision: 'rejected',
        })
      );
    });

    expect(await screen.findByText('Rejected — these changes were refused.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject changes' })).not.toBeInTheDocument();
  });

  it('hides decision buttons when canDecide is false and shows credential-withheld guidance', async () => {
    const turnChanges = vi.fn().mockResolvedValueOnce({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'non_git',
      unavailableCause: null,
      collectionId: 'col_fs_2',
      changedPaths: [{ path: 'README.md', status: 'modified', binary: false }],
      diffSummary: { filesChanged: 1, additions: 1, deletions: 0 },
      patchPayload: {
        mediaType: 'text/x-diff',
        text: 'diff --git a/README.md b/README.md\n+update\n',
      },
      review: {
        reviewId: 'wsr_fs_2',
        changeSetId: 'wcs_fs_2',
        artifactId: ARTIFACT_ID,
        status: 'pending',
        canDecide: false,
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    });

    const first = renderPanel(makeClient({ turnChanges }));
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept changes' })).not.toBeInTheDocument();
    first.unmount();

    const withheld = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'unavailable',
      sourceKind: null,
      unavailableCause: 'credential_in_files',
      collectionId: null,
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    });
    renderPanel(makeClient({ turnChanges: withheld }));
    expect(
      await screen.findByText(
        'Changed files were withheld because a credential was found in the output.'
      )
    ).toBeInTheDocument();
  });
});
