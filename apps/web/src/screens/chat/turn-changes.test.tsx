import { GetTurnWorkspaceChangesResponseSchema } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import acceptedUnknownAnswer from '../workspace-sync/__fixtures__/accepted-unknown-answer.json';
import { ORDINARY_DIFF, ORDINARY_DIFF_PATHS } from '../workspace-sync/__fixtures__/ordinary-diff';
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
  it('shows Git changes as read-only with comparisonScope, expandable diff, and no accept/reject buttons', async () => {
    const turnChanges = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'git',
      comparisonScope: 'since_work_start',
      turnAttribution: 'exact',
      unavailableCause: null,
      collectionId: 'col_git_1',
      turnChangedPaths: [{ path: 'src/app.ts', status: 'modified', binary: false }],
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
    expect(screen.getByText('Changes since the start of the work (Git).')).toBeInTheDocument();
    expect(screen.getByText('+2 -1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject changes' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }));
    expect(screen.getByText(/\+line2/)).toBeInTheDocument();
  });

  it('allows accepting or rejecting a pending non-Git change and explains files stay in directory after reject', async () => {
    let status: 'pending' | 'rejected' = 'pending';
    const turnChanges = vi.fn().mockImplementation(async () => ({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'non_git',
      comparisonScope: 'since_last_accepted',
      turnAttribution: 'exact',
      unavailableCause: null,
      collectionId: 'col_fs_1',
      turnChangedPaths: [
        { path: 'notes/draft.md', status: 'added', binary: false, newPermissions: '0644' },
      ],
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
        superseded: false,
        canDecide: true,
        previouslyRefused: { paths: [], reviewIds: [] },
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    }));
    const reviewDecide = vi.fn().mockImplementation(async () => {
      status = 'rejected';
      return { review: { id: 'wsr_fs_1', status: 'rejected' } };
    });

    renderPanel(makeClient({ turnChanges, reviewDecide }));

    expect(await screen.findByText('notes/draft.md')).toBeInTheDocument();
    expect(screen.getByText('Changes since the last accepted state.')).toBeInTheDocument();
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

    expect(
      await screen.findByText(
        "Rejected. The files stay in the Worker's directory and come back in the next review unless they are changed."
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject changes' })).not.toBeInTheDocument();
  });

  it('shows turn-specific vs cumulative changes, previouslyRefused warning, superseded state, and unavailable_prior_turn copy', async () => {
    const turnChanges = vi.fn().mockResolvedValueOnce({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'non_git',
      comparisonScope: 'since_last_accepted',
      turnAttribution: 'exact',
      unavailableCause: null,
      collectionId: 'col_fs_2',
      turnChangedPaths: [{ path: 'b.txt', status: 'added', binary: false }],
      changedPaths: [
        { path: 'a.txt', status: 'added', binary: false },
        { path: 'b.txt', status: 'added', binary: false },
      ],
      diffSummary: { filesChanged: 2, additions: 2, deletions: 0 },
      patchPayload: {
        mediaType: 'text/x-diff',
        text: 'diff --git a/b.txt b/b.txt\n+two\n',
      },
      review: {
        reviewId: 'wsr_fs_2',
        changeSetId: 'wcs_fs_2',
        artifactId: ARTIFACT_ID,
        status: 'pending',
        superseded: false,
        canDecide: true,
        previouslyRefused: { paths: ['a.txt'], reviewIds: ['wsr_fs_1'] },
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    });

    const first = renderPanel(makeClient({ turnChanges }));
    expect(await screen.findByText('Changed in this run')).toBeInTheDocument();
    expect(screen.getByText('1 file in this run')).toBeInTheDocument();
    expect(screen.getByText('2 total in review')).toBeInTheDocument();
    expect(screen.getByText('All unaccepted changes in this review')).toBeInTheDocument();
    expect(screen.getByTestId('previously-refused-notice')).toHaveTextContent(
      'Includes a previously rejected change: a.txt. Accepting this review accepts the full diff shown.'
    );
    first.unmount();

    // N4-A2: An accepted or rejected review MUST keep its decision label and NEVER show "Replaced by a later change".
    const acceptedMock = vi.fn().mockResolvedValueOnce({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'non_git',
      comparisonScope: 'since_last_accepted',
      turnAttribution: 'exact',
      unavailableCause: null,
      collectionId: 'col_fs_accepted',
      turnChangedPaths: [{ path: 'a.txt', status: 'added', binary: false }],
      changedPaths: [{ path: 'a.txt', status: 'added', binary: false }],
      diffSummary: { filesChanged: 1, additions: 1, deletions: 0 },
      patchPayload: null,
      review: {
        reviewId: 'wsr_fs_acc',
        changeSetId: 'wcs_fs_acc',
        artifactId: ARTIFACT_ID,
        status: 'accepted',
        superseded: false,
        canDecide: false,
        previouslyRefused: { paths: [], reviewIds: [] },
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    });
    const acceptedView = renderPanel(makeClient({ turnChanges: acceptedMock }));
    expect(
      await screen.findByText('Accepted. Later runs will compare against these files.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Replaced by a later change')).not.toBeInTheDocument();
    acceptedView.unmount();

    const supersededMock = vi.fn().mockResolvedValueOnce({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'changed',
      sourceKind: 'non_git',
      comparisonScope: 'since_last_accepted',
      turnAttribution: 'unavailable_prior_turn',
      unavailableCause: null,
      collectionId: 'col_fs_3',
      turnChangedPaths: [],
      changedPaths: [{ path: 'a.txt', status: 'added', binary: false }],
      diffSummary: { filesChanged: 1, additions: 1, deletions: 0 },
      patchPayload: null,
      review: {
        reviewId: 'wsr_fs_3',
        changeSetId: 'wcs_fs_3',
        artifactId: ARTIFACT_ID,
        status: 'pending',
        superseded: true,
        canDecide: false,
        previouslyRefused: { paths: [], reviewIds: [] },
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    });
    const second = renderPanel(makeClient({ turnChanges: supersededMock }));
    expect(await screen.findByText('Replaced by a later change')).toBeInTheDocument();
    expect(screen.getByText(/cannot tell which run made each change below/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept changes' })).not.toBeInTheDocument();
    second.unmount();

    const withheld = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      status: 'unavailable',
      sourceKind: null,
      comparisonScope: null,
      turnAttribution: null,
      unavailableCause: 'credential_in_files',
      collectionId: null,
      turnChangedPaths: [],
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

describe('What a person sees after a restore', () => {
  /** A real answer of Core for a directory whose earlier accepted files nobody knows. */
  const unknown = GetTurnWorkspaceChangesResponseSchema.parse(acceptedUnknownAnswer);
  const show = async (answer: object) => {
    renderPanel(
      makeClient({
        turnChanges: vi
          .fn()
          .mockResolvedValue(
            GetTurnWorkspaceChangesResponseSchema.parse({ ...unknown, ...answer })
          ),
      })
    );
    return screen.findByTestId('turn-changes-panel');
  };

  it('shows the files that are here now, and claims nothing that nobody knows', async () => {
    const panel = await show({ review: { ...unknown.review, canDecide: true } });
    expect(panel).toHaveTextContent('9 files here now');
    expect(panel).toHaveTextContent(
      'After a restore, OpenKit does not know which files were accepted before.'
    );
    const shown = within(screen.getByRole('list', { name: 'Files here now' }));
    expect(shown.getAllByRole('listitem').map((row) => row.textContent)).toEqual(
      unknown.changedPaths.map(({ path }) => path)
    );
    fireEvent.click(screen.getByRole('button', { name: 'View content' }));
    const content = within(screen.getByRole('list', { name: 'Content of the files here now' }));
    expect(content.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      '.gitignore*.log\n',
      'docs/changed.mdthree\n',
      'docs/kept.mdkept\n',
      'docs/new näme.mdrenamed\n',
      'docs/private.mdprivate\n',
      'docs/second.mdsecond\n',
      'new/added.mdadded\n',
      'new/empty.mdEmpty file.',
      'run.sh#!/bin/sh\n',
    ]);
    expect(panel).not.toHaveTextContent(/\+\d|\+\w|\bnew file\b|Added|[Cc]hanged files|diff/);
    // What the person can decide does not depend on the comparison.
    expect(screen.getByRole('button', { name: 'Accept changes' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reject changes' })).toBeEnabled();
  });

  it('says that the directory is empty when nobody knows which files were there', async () => {
    const panel = await show({
      isDirectoryEmpty: true,
      turnChangedPaths: [],
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    });
    expect(panel).toHaveTextContent(
      'The directory is empty now. After a restore, OpenKit does not know which files were there before.'
    );
    expect(panel).not.toHaveTextContent(/\d+ files?/);
  });

  it('keeps status and counts when Core compared with the state before the restore', async () => {
    const panel = await show({ comparisonScope: 'accepted_before_restore' });
    expect(panel).toHaveTextContent(
      'Changes since the state that was accepted before the restore.'
    );
    expect(panel).toHaveTextContent('+8 -0');
    expect(screen.getAllByText('Added')).toHaveLength(9);
    expect(screen.getByRole('button', { name: 'View diff' })).toBeInTheDocument();
  });

  it('shows the recorded patch as it is when the page does not know the comparison, and reads again', async () => {
    const answer = GetTurnWorkspaceChangesResponseSchema.parse({
      ...unknown,
      comparisonScope: 'since_last_accepted',
      turnChangedPaths: [],
      changedPaths: ORDINARY_DIFF_PATHS,
      patchPayload: {
        mediaType: 'text/x-diff',
        text: ORDINARY_DIFF,
        bytes: ORDINARY_DIFF.length,
        digest: 'sha256:ordinary',
      },
    });
    const turnChanges = vi
      .fn()
      .mockResolvedValueOnce({ ...answer, comparisonScope: 'a_scope_of_a_later_core' })
      .mockResolvedValue(answer);
    renderPanel(makeClient({ turnChanges }));
    const panel = await screen.findByTestId('turn-changes-panel');
    expect(panel).toHaveTextContent('OpenKit cannot say here what these files were compared with');
    fireEvent.click(screen.getByRole('button', { name: 'View recorded patch' }));
    expect(panel.querySelector('pre')?.textContent).toBe(ORDINARY_DIFF);
    expect(panel).not.toHaveTextContent(/here now|\d+ files?|Modified|Deleted|\+\d+ -\d+ /);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Changes since the last accepted state.')).toBeInTheDocument();
    expect(screen.getByText('Deleted')).toBeInTheDocument();
  });
});
