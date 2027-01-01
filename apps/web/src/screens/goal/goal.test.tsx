import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, repeatChange, unknownOutcome } from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';

const TIMESTAMP = '2026-07-21T00:00:00.000Z';

const ARTIFACT = {
  id: 'ar_00000000-0000-7253-b8ba-33c62b659edd',
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  turnId: 'tu_00000000-0000-7758-92a1-1414360a0f8b',
  kind: 'report',
  title: 'Release notes draft',
  status: 'ready',
  summary: 'Draft release notes.',
  version: 1,
  content: { format: 'markdown', body: '# Release notes' },
  contentDigest: `sha256:${'a'.repeat(64)}`,
  lastMutationRequestId: 'req_artifact',
  origin: {
    kind: 'turn-output',
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7758-92a1-1414360a0f8b',
    requestId: 'req_artifact',
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

const REVIEW = {
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  reviewId: 'review1',
  artifactId: 'ar_00000000-0000-7253-b8ba-33c62b659edd',
  artifactVersion: 1,
  contentDigest: ARTIFACT.contentDigest,
  sourceThreadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  sourceTurnId: 'tu_00000000-0000-7758-92a1-1414360a0f8b',
  sourceAgentId: 'agent1',
  materialProposal: null,
  rangeFeedback: null,
  candidateSelections: [],
  decision: null,
  decisionActorId: null,
  feedback: null,
  decidedAt: null,
  followUpTurnId: null,
  appliedMaterialRevisionId: null,
  createdAt: TIMESTAMP,
};

const PROPOSAL_ARTIFACT = {
  ...ARTIFACT,
  title: 'Worker release-notes proposal',
  content: { format: 'markdown' as const, body: '# Proposed release notes\nShip the fix.\n' },
  contentDigest: `sha256:${'b'.repeat(64)}`,
};

const MATERIAL_BASE_REVISION = {
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  materialId: 'mat_00000000-0000-7afa-a16b-33440db6a104',
  revisionId: 'mrev_00000000-0000-78fe-9799-54f80643d746',
  parentRevisionId: null,
  mediaType: 'text/markdown' as const,
  contentDigest: `sha256:${'c'.repeat(64)}`,
  authorId: 'user1',
  createdAt: TIMESTAMP,
  content: '# Release notes\nBefore worker proposal.\n',
};

const MATERIAL_CURRENT_REVISION = {
  ...MATERIAL_BASE_REVISION,
  revisionId: 'mrev_00000000-0000-703d-9648-6c0618855188',
  parentRevisionId: MATERIAL_BASE_REVISION.revisionId,
  contentDigest: `sha256:${'d'.repeat(64)}`,
  createdAt: '2026-07-21T00:01:00.000Z',
  content: '# Release notes\nUser saved newer work.\n',
};

const PROPOSAL_REVIEW = {
  ...REVIEW,
  contentDigest: PROPOSAL_ARTIFACT.contentDigest,
  materialProposal: {
    materialId: MATERIAL_BASE_REVISION.materialId,
    baseRevisionId: MATERIAL_BASE_REVISION.revisionId,
    baseContentDigest: MATERIAL_BASE_REVISION.contentDigest,
  },
};

type MethodOverrides = Partial<Record<string, unknown>>;

/** Build a fake CoreClient; per-test overrides replace individual methods. */
function makeClient(
  overrides: { operations?: MethodOverrides; core?: MethodOverrides } = {}
): CoreClient {
  return {
    artifactFiles: { browserDownloadUrl: vi.fn().mockReturnValue('/exact-original-download') },
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...overrides.core,
    },
    operations: {
      'material.read': vi.fn().mockResolvedValue({
        material: {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          materialId: MATERIAL_BASE_REVISION.materialId,
          title: 'Release notes',
          kind: 'markdown',
          currentRevisionId: MATERIAL_CURRENT_REVISION.revisionId,
          sensitivity: 'internal',
          createdAt: TIMESTAMP,
          updatedAt: MATERIAL_CURRENT_REVISION.createdAt,
        },
      }),
      'material.revision-read': vi.fn().mockImplementation(async ({ revisionId }) => ({
        revision:
          revisionId === MATERIAL_BASE_REVISION.revisionId
            ? MATERIAL_BASE_REVISION
            : MATERIAL_CURRENT_REVISION,
      })),
      'material.revision-save': vi.fn(),

      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'turn.start': vi.fn(),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),

      'artifact.read': vi.fn().mockResolvedValue(ARTIFACT),
      'artifact.list': vi.fn().mockResolvedValue({ items: [ARTIFACT] }),
      'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [REVIEW] }),
      'artifact.review.decide': vi.fn().mockResolvedValue({
        reviewId: 'review1',
        artifactId: 'ar_00000000-0000-7253-b8ba-33c62b659edd',
        artifactVersion: 1,
        decision: 'accepted',
        followUpTurnId: null,
      }),
      'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      'conversation.navigation': vi.fn().mockResolvedValue({
        items: [
          {
            thread: {
              id: ARTIFACT.threadId,
              owner: { kind: 'workspace', workspaceId: ARTIFACT.workspaceId },
            },
            activity: 'task',
          },
        ],
      }),
      ...overrides.operations,
      'workspace.list': vi
        .fn()
        .mockResolvedValueOnce({
          items: [{ id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Market research' }].map(
            (workspace) => ({
              membershipStatus: 'active' as const,
              accessCause: 'membership' as const,
              workspace,
              isOwner: true,
              membershipRevision: 1,
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              registryRevision: 1,
            })
          ),
        })
        .mockImplementation(
          (overrides.operations?.['workspace.list'] as
            | CoreClient['operations']['workspace.list']
            | undefined) ??
            vi.fn().mockResolvedValue({
              items: [
                { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Market research' },
              ].map((workspace) => ({
                membershipStatus: 'active' as const,
                accessCause: 'membership' as const,
                workspace,
                isOwner: true,
                membershipRevision: 1,
                ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
                registryRevision: 1,
              })),
            })
        ),
    },
  } as unknown as CoreClient;
}

/** Captures the current router location for search-param assertions. */
function LocationProbe({
  onChange,
}: {
  onChange: (search: string, pathname: string, state?: unknown) => void;
}) {
  const location = useLocation();
  onChange(location.search, location.pathname, location.state);
  return null;
}

/** Render one app route with an isolated server-state cache. */
function renderApp(
  path: string,
  client: CoreClient,
  onLocation?: (search: string, pathname: string, state?: unknown) => void
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          {onLocation ? <LocationProbe onChange={onLocation} /> : null}
          {children}
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(wrapper(<AppRoutes />));
  return queryClient;
}

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

describe('Artifact Review S14', () => {
  it('compares the exact reviewed proposal with its recorded immutable base revision', async () => {
    const getWorkspaceMaterialRevision = vi
      .fn()
      .mockImplementation(
        async ({
          workspaceId,
          materialId,
          revisionId,
        }: {
          workspaceId: string;
          materialId: string;
          revisionId: string;
        }) => {
          if (
            workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0' &&
            materialId === MATERIAL_BASE_REVISION.materialId &&
            revisionId === MATERIAL_BASE_REVISION.revisionId
          ) {
            return { revision: MATERIAL_BASE_REVISION };
          }
          throw new Error(
            `Unexpected Material revision tuple: ${workspaceId}/${materialId}/${revisionId}`
          );
        }
      );
    const client = makeClient({
      operations: {
        'material.revision-read': getWorkspaceMaterialRevision,
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    const proposal = await screen.findByRole('region', { name: /reviewed artifact proposal/i });
    const base = screen.getByRole('region', { name: /recorded base revision/i });
    expect(proposal).toHaveTextContent(/# Proposed release notes\s+Ship the fix\./);
    expect(proposal).toHaveTextContent(PROPOSAL_ARTIFACT.contentDigest);
    expect(base).toHaveTextContent(/# Release notes\s+Before worker proposal\./);
    expect(base).toHaveTextContent(MATERIAL_BASE_REVISION.contentDigest);
    expect(base).toHaveTextContent(MATERIAL_BASE_REVISION.revisionId);
    expect(getWorkspaceMaterialRevision).toHaveBeenCalledTimes(1);
    expect(getWorkspaceMaterialRevision).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      materialId: MATERIAL_BASE_REVISION.materialId,
      revisionId: MATERIAL_BASE_REVISION.revisionId,
    });
  });

  it.each([
    {
      mismatch: 'a newer current Artifact version',
      artifact: {
        ...PROPOSAL_ARTIFACT,
        version: PROPOSAL_REVIEW.artifactVersion + 1,
        contentDigest: `sha256:${'e'.repeat(64)}`,
      },
    },
    {
      mismatch: 'a different current Artifact digest at the reviewed version',
      artifact: {
        ...PROPOSAL_ARTIFACT,
        contentDigest: `sha256:${'f'.repeat(64)}`,
      },
    },
  ])('fails closed for an unresolved Review with $mismatch', async ({ artifact }) => {
    const submitArtifactReviewDecision = vi.fn();
    const client = makeClient({
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(artifact),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
        'artifact.review.decide': submitArtifactReviewDecision,
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    const unavailable = await screen.findByRole('alert');
    expect(unavailable).toHaveTextContent(/review (?:is )?unavailable|recovery required/i);
    expect(unavailable).not.toHaveTextContent(/decision evidence remains/i);
    for (const name of [/^accept$/i, /request refinement/i, /^redo$/i, /^reject$/i, /^defer$/i]) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    expect(submitArtifactReviewDecision).not.toHaveBeenCalled();
  });

  it.each([
    { label: /^accept$/i, decision: 'accepted' as const, feedback: undefined },
    {
      label: /request refinement/i,
      decision: 'needs_refinement' as const,
      feedback: 'Keep the user-authored heading.',
    },
    { label: /^redo$/i, decision: 'redo' as const, feedback: 'Rebuild from the recorded base.' },
    { label: /^reject$/i, decision: 'rejected' as const, feedback: undefined },
    { label: /^defer$/i, decision: 'deferred' as const, feedback: undefined },
  ])(
    'submits the exact version-keyed $decision decision',
    async ({ label, decision, feedback }) => {
      const user = userEvent.setup();
      const submitArtifactReviewDecision = vi.fn().mockResolvedValue({
        reviewId: PROPOSAL_REVIEW.reviewId,
        artifactId: PROPOSAL_REVIEW.artifactId,
        artifactVersion: PROPOSAL_REVIEW.artifactVersion,
        decision,
        followUpTurnId:
          decision === 'needs_refinement' || decision === 'redo'
            ? 'tu_00000000-0000-72d1-b818-434d696c7933'
            : null,
      });
      const client = makeClient({
        operations: {
          'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
          'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
          'artifact.review.decide': submitArtifactReviewDecision,
        },
      });
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
        client
      );

      const action = await screen.findByRole('button', { name: label });
      if (feedback) {
        const feedbackField = screen.getByRole('textbox', { name: /review feedback/i });
        expect(action).toBeDisabled();
        await user.type(feedbackField, '   ');
        expect(action).toBeDisabled();
        await user.clear(feedbackField);
        await user.type(feedbackField, feedback);
        expect(action).toBeEnabled();
      }
      await user.click(action);

      await waitFor(() =>
        expect(submitArtifactReviewDecision).toHaveBeenCalledWith({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          artifactId: PROPOSAL_REVIEW.artifactId,
          artifactVersion: PROPOSAL_REVIEW.artifactVersion,
          requestId: expect.any(String),
          ...(feedback ? { decision, feedback } : { decision }),
        })
      );
      expect(client.operations['turn.start']).not.toHaveBeenCalled();
      expect(client.operations['material.revision-save']).not.toHaveBeenCalled();
    }
  );

  it('keeps the review pending and preserves both sides after a typed apply conflict', async () => {
    const user = userEvent.setup();
    const submitArtifactReviewDecision = vi
      .fn()
      .mockRejectedValueOnce(
        await coreFailure(409, 'conflict', 'Material changed since the proposal base.')
      )
      .mockResolvedValueOnce({
        reviewId: PROPOSAL_REVIEW.reviewId,
        artifactId: PROPOSAL_REVIEW.artifactId,
        artifactVersion: PROPOSAL_REVIEW.artifactVersion,
        decision: 'rejected',
        followUpTurnId: null,
      });
    const listArtifactReviews = vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] });
    const getWorkspaceMaterial = vi
      .fn()
      .mockImplementation(
        async ({ workspaceId, materialId }: { workspaceId: string; materialId: string }) => {
          if (
            workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0' &&
            materialId === MATERIAL_CURRENT_REVISION.materialId
          ) {
            return {
              material: {
                workspaceId,
                materialId,
                title: 'Release notes',
                kind: 'markdown',
                currentRevisionId: MATERIAL_CURRENT_REVISION.revisionId,
                sensitivity: 'internal',
                createdAt: TIMESTAMP,
                updatedAt: MATERIAL_CURRENT_REVISION.createdAt,
              },
            };
          }
          throw new Error(`Unexpected Material identity tuple: ${workspaceId}/${materialId}`);
        }
      );
    const getWorkspaceMaterialRevision = vi
      .fn()
      .mockImplementation(
        async ({
          workspaceId,
          materialId,
          revisionId,
        }: {
          workspaceId: string;
          materialId: string;
          revisionId: string;
        }) => {
          if (
            workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0' &&
            materialId === MATERIAL_BASE_REVISION.materialId &&
            revisionId === MATERIAL_BASE_REVISION.revisionId
          ) {
            return { revision: MATERIAL_BASE_REVISION };
          }
          if (
            workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0' &&
            materialId === MATERIAL_CURRENT_REVISION.materialId &&
            revisionId === MATERIAL_CURRENT_REVISION.revisionId
          ) {
            return { revision: MATERIAL_CURRENT_REVISION };
          }
          throw new Error(
            `Unexpected Material revision tuple: ${workspaceId}/${materialId}/${revisionId}`
          );
        }
      );
    const client = makeClient({
      operations: {
        'material.read': getWorkspaceMaterial,
        'material.revision-read': getWorkspaceMaterialRevision,
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': listArtifactReviews,
        'artifact.review.decide': submitArtifactReviewDecision,
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    await user.click(await screen.findByRole('button', { name: /^accept$/i }));

    expect(
      await screen.findByText(/conflict|changed since the proposal base/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/awaiting decision/i)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /reviewed artifact proposal/i })).toHaveTextContent(
      /# Proposed release notes\s+Ship the fix\./
    );
    expect(screen.getByRole('region', { name: /current material revision/i })).toHaveTextContent(
      /# Release notes\s+User saved newer work\./
    );
    expect(getWorkspaceMaterial).toHaveBeenCalledTimes(1);
    expect(getWorkspaceMaterial).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      materialId: MATERIAL_CURRENT_REVISION.materialId,
    });
    expect(getWorkspaceMaterialRevision).toHaveBeenCalledTimes(2);
    expect(getWorkspaceMaterialRevision).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      materialId: MATERIAL_BASE_REVISION.materialId,
      revisionId: MATERIAL_BASE_REVISION.revisionId,
    });
    expect(getWorkspaceMaterialRevision).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      materialId: MATERIAL_CURRENT_REVISION.materialId,
      revisionId: MATERIAL_CURRENT_REVISION.revisionId,
    });
    expect(client.operations['material.revision-save']).not.toHaveBeenCalled();
    expect(submitArtifactReviewDecision).toHaveBeenCalledTimes(1);
    expect(submitArtifactReviewDecision).toHaveBeenNthCalledWith(1, {
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      artifactId: PROPOSAL_REVIEW.artifactId,
      artifactVersion: PROPOSAL_REVIEW.artifactVersion,
      requestId: expect.any(String),
      ...{ decision: 'accepted' },
    });

    const retry = screen.queryByRole('button', { name: /try again|refresh|reload/i });
    if (retry) {
      const readsBefore = listArtifactReviews.mock.calls.length;
      await user.click(retry);
      await waitFor(() =>
        expect(listArtifactReviews.mock.calls.length).toBeGreaterThan(readsBefore)
      );
      expect(submitArtifactReviewDecision).toHaveBeenCalledTimes(1);
    }

    const reject = screen.getByRole('button', { name: /^reject$/i });
    expect(reject).toBeEnabled();
    await user.click(reject);
    await waitFor(() => expect(submitArtifactReviewDecision).toHaveBeenCalledTimes(2));
    expect(submitArtifactReviewDecision).toHaveBeenNthCalledWith(2, {
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      artifactId: PROPOSAL_REVIEW.artifactId,
      artifactVersion: PROPOSAL_REVIEW.artifactVersion,
      requestId: expect.any(String),
      ...{ decision: 'rejected' },
    });
  });

  it('shows a successful decision only after the exact Review refetch settles', async () => {
    const user = userEvent.setup();
    let resolveReviews: ((value: { reviews: unknown[] }) => void) | undefined;
    const decidedReview = {
      ...PROPOSAL_REVIEW,
      decision: 'accepted' as const,
      decisionActorId: 'usr_00000000-0000-7706-800d-9f6504ae7325',
      decidedAt: '2026-07-21T00:02:00.000Z',
      appliedMaterialRevisionId: 'mrev_00000000-0000-73b6-951f-12d3bf78a1d3',
    };
    const listArtifactReviews = vi
      .fn()
      .mockResolvedValueOnce({ reviews: [PROPOSAL_REVIEW] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReviews = resolve;
          })
      );
    const client = makeClient({
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': listArtifactReviews,
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    await user.click(await screen.findByRole('button', { name: /^accept$/i }));
    await waitFor(() => expect(listArtifactReviews).toHaveBeenCalledTimes(2));
    expect(document.body).not.toHaveTextContent(/\baccepted\b/i);
    expect(screen.getByText(/awaiting decision/i)).toBeInTheDocument();

    resolveReviews?.({ reviews: [decidedReview] });

    const status = await screen.findByRole('status', { name: /artifact review/i });
    expect(status).toHaveTextContent(/^approved/i);
    expect(status).toHaveTextContent(`Version ${PROPOSAL_REVIEW.artifactVersion}`);
    expect(status).toHaveTextContent(PROPOSAL_REVIEW.contentDigest);
  });

  it('selects the addressed review and version instead of the pending one', async () => {
    const pending = {
      ...PROPOSAL_REVIEW,
      reviewId: 'review-new',
      artifactVersion: 2,
      decision: null,
      contentDigest: `sha256:${'d'.repeat(64)}`,
    };
    const addressed = {
      ...PROPOSAL_REVIEW,
      reviewId: 'review-old',
      artifactVersion: 1,
      decision: 'accepted' as const,
      decisionActorId: 'usr_00000000-0000-7706-800d-9f6504ae7325',
      decidedAt: '2026-07-21T00:02:00.000Z',
      contentDigest: `sha256:${'b'.repeat(64)}`,
    };
    const client = makeClient({
      operations: {
        'artifact.read': vi.fn().mockResolvedValue({ ...PROPOSAL_ARTIFACT, version: 2 }),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [addressed, pending] }),
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd?review=review-old&version=1',
      client
    );
    expect(await screen.findByText('Review version 1')).toBeInTheDocument();
    expect(screen.getByText(/^approved$/i)).toBeInTheDocument();
    expect(screen.queryByText('Review version 2')).not.toBeInTheDocument();
    expect(screen.queryByText(/awaiting decision/i)).not.toBeInTheDocument();
  });

  it('renders durable decision evidence without fabricating unavailable historical bytes', async () => {
    const newerArtifact = {
      ...PROPOSAL_ARTIFACT,
      version: 2,
      content: { format: 'markdown' as const, body: '# Unrelated newer artifact bytes\n' },
      contentDigest: `sha256:${'e'.repeat(64)}`,
    };
    const decidedReview = {
      ...PROPOSAL_REVIEW,
      decision: 'accepted' as const,
      decisionActorId: 'usr_00000000-0000-7706-800d-9f6504ae7325',
      decidedAt: '2026-07-21T00:02:00.000Z',
      appliedMaterialRevisionId: 'mrev_00000000-0000-73b6-951f-12d3bf78a1d3',
    };
    const client = makeClient({
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(newerArtifact),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [decidedReview] }),
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    const status = await screen.findByRole('status', { name: /artifact review/i });
    expect(status).toHaveTextContent(/approved/i);
    expect(status).toHaveTextContent(`Version ${decidedReview.artifactVersion}`);
    expect(status).toHaveTextContent(decidedReview.contentDigest);
    expect(screen.getByText(decidedReview.decisionActorId)).toBeInTheDocument();
    expect(screen.getByText(/2026-07-21/)).toBeInTheDocument();
    expect(screen.getByText(decidedReview.appliedMaterialRevisionId)).toBeInTheDocument();
    const historicalReview = screen.getByRole('region', {
      name: /historical artifact review|reviewed artifact proposal/i,
    });
    expect(
      within(historicalReview).queryByText(PROPOSAL_ARTIFACT.content.body)
    ).not.toBeInTheDocument();
    expect(
      within(historicalReview).queryByText(newerArtifact.content.body)
    ).not.toBeInTheDocument();
  });

  it('maps every decided Review to fixed status vocabulary, tone, and separate decision evidence', async () => {
    const matrix = [
      {
        decision: 'accepted' as const,
        status: 'Approved',
        tone: 'positive' as const,
        evidence: 'Accepted',
      },
      {
        decision: 'rejected' as const,
        status: 'Rejected',
        tone: 'negative' as const,
        evidence: 'Rejected',
      },
      {
        decision: 'deferred' as const,
        status: 'Paused',
        tone: 'neutral' as const,
        evidence: 'Deferred',
      },
      {
        decision: 'needs_refinement' as const,
        status: 'Needs review',
        tone: 'notice' as const,
        evidence: 'Needs refinement',
      },
      {
        decision: 'redo' as const,
        status: 'In progress',
        tone: 'informative' as const,
        evidence: 'Redo',
      },
    ];

    for (const { decision, status: statusText, tone, evidence } of matrix) {
      const decidedReview = {
        ...PROPOSAL_REVIEW,
        decision,
        decisionActorId: 'usr_00000000-0000-7706-800d-9f6504ae7325',
        decidedAt: '2026-07-21T00:02:00.000Z',
        feedback:
          decision === 'needs_refinement' || decision === 'redo' ? 'Revise this output.' : null,
        followUpTurnId:
          decision === 'needs_refinement' || decision === 'redo'
            ? 'tu_00000000-0000-72d1-b818-434d696c7933'
            : null,
        appliedMaterialRevisionId:
          decision === 'accepted' ? 'mrev_00000000-0000-73b6-951f-12d3bf78a1d3' : null,
      };
      const client = makeClient({
        core: {},

        operations: {
          'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
          'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [decidedReview] }),
        },
      });
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
        client
      );

      const status = await screen.findByRole('status', { name: /artifact review/i });
      const chip = within(status).queryByText(new RegExp(`^${statusText}$`, 'i'));
      expect.soft(chip, `${decision} status text`).not.toBeNull();
      if (chip) {
        // StatusLight (WEB-UX A4): the family colors the dot, the word stays default text.
        expect.soft(chip, `${decision} status tone`).toHaveAttribute('data-tone', tone);
      }
      const evidenceNodes = screen
        .queryAllByText(new RegExp(`^${evidence}$`, 'i'))
        .filter((node) => !status.contains(node));
      expect.soft(evidenceNodes, `${decision} decision evidence`).toHaveLength(1);
      if (decision === 'needs_refinement') {
        expect.soft(document.body).not.toHaveTextContent(/needs_refinement/i);
      }
      cleanup();
    }
  });

  it('disables every review write while the connection probe is checking', async () => {
    const client = makeClient({
      core: { meta: vi.fn().mockImplementation(() => new Promise(() => undefined)) },
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    const actions = await Promise.all(
      [/^accept$/i, /request refinement/i, /^redo$/i, /^reject$/i, /^defer$/i].map((name) =>
        screen.findByRole('button', { name })
      )
    );
    for (const action of actions) expect(action).toBeDisabled();
  });

  it('keeps all review actions visible but disabled when disconnected', async () => {
    const client = makeClient({
      core: { meta: vi.fn().mockRejectedValue(new Error('down')) },
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    const actions = await Promise.all(
      [/^accept$/i, /request refinement/i, /^redo$/i, /^reject$/i, /^defer$/i].map((name) =>
        screen.findByRole('button', { name })
      )
    );
    await waitFor(() => {
      for (const action of actions) expect(action).toBeDisabled();
    });
    expect(screen.getByText(/read-only/i)).toBeInTheDocument();
  });

  it('disables every sibling decision while one mutation is pending', async () => {
    const user = userEvent.setup();
    const submitArtifactReviewDecision = vi.fn().mockImplementation(() => new Promise(() => {}));
    const client = makeClient({
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
        'artifact.review.decide': submitArtifactReviewDecision,
      },
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6/artifacts/ar_00000000-0000-7253-b8ba-33c62b659edd',
      client
    );

    const actions = await Promise.all(
      [/^accept$/i, /request refinement/i, /^redo$/i, /^reject$/i, /^defer$/i].map((name) =>
        screen.findByRole('button', { name })
      )
    );
    await user.click(actions[0]);
    await waitFor(() => expect(submitArtifactReviewDecision).toHaveBeenCalledOnce());
    for (const action of actions) expect(action).toBeDisabled();
  });
});

describe('Exact Review feedback and candidate choice', () => {
  const path = `/w/${ARTIFACT.workspaceId}/t/${ARTIFACT.threadId}/artifacts/${ARTIFACT.id}`;

  it('shows binary metadata and exact original download instead of descriptor JSON', async () => {
    const binary = {
      ...ARTIFACT,
      content: { format: 'file', mediaType: 'image/png', byteLength: 123 },
    };
    const client = makeClient({
      operations: { 'artifact.read': vi.fn().mockResolvedValue(binary) },
    });
    renderApp(path, client);
    const section = await screen.findByRole('region', { name: 'Original file' });
    expect(section).toHaveTextContent('image/png');
    expect(section).toHaveTextContent('123 bytes');
    expect(section).toHaveTextContent(ARTIFACT.contentDigest);
    expect(section).not.toHaveTextContent('"format"');
    expect(within(section).getByRole('link', { name: 'Download original' })).toHaveAttribute(
      'href',
      '/exact-original-download'
    );
    expect(client.artifactFiles.browserDownloadUrl).toHaveBeenCalledWith({
      workspaceId: ARTIFACT.workspaceId,
      artifactId: ARTIFACT.id,
      artifactVersion: 1,
    });
  });

  it('sends the exact recorded Material range with the existing decision', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockResolvedValue({});
    const client = makeClient({
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
        'artifact.review.decide': decide,
      },
    });
    renderApp(path, client);
    const start = await screen.findByRole('textbox', { name: 'Range start' });
    await user.type(start, '2');
    await user.type(screen.getByRole('textbox', { name: 'Range end' }), '9');
    await user.click(screen.getByRole('button', { name: 'Use feedback range' }));
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        rangeFeedback: {
          materialId: MATERIAL_BASE_REVISION.materialId,
          revisionId: MATERIAL_BASE_REVISION.revisionId,
          contentDigest: MATERIAL_BASE_REVISION.contentDigest,
          start: 2,
          end: 9,
          originalText: MATERIAL_BASE_REVISION.content.slice(2, 9),
        },
      })
    );
  });

  it('records a candidate choice without a decision or work and exposes use only after refetch', async () => {
    const user = userEvent.setup();
    const chosen = {
      ...REVIEW,
      candidateSelections: [
        {
          actorId: 'user-choice',
          requestId: 'req_choice',
          reason: 'Clearer result',
          selectedAt: TIMESTAMP,
        },
      ],
    };
    const list = vi
      .fn()
      .mockResolvedValueOnce({ reviews: [REVIEW] })
      .mockResolvedValue({ reviews: [chosen] });
    const select = vi.fn().mockResolvedValue({ review: chosen });
    const client = makeClient({
      operations: { 'artifact.review-list': list, 'artifact.review.select': select },
    });
    renderApp(path, client);
    const action = await screen.findByRole('button', { name: 'Select candidate' });
    expect(screen.getByRole('button', { name: 'Use in next Turn' })).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Selection reason' }), 'Clearer result');
    await user.click(action);
    await waitFor(() =>
      expect(select).toHaveBeenCalledWith({
        workspaceId: ARTIFACT.workspaceId,
        artifactId: ARTIFACT.id,
        artifactVersion: 1,
        contentDigest: ARTIFACT.contentDigest,
        requestId: expect.any(String),
        reason: 'Clearer result',
      })
    );
    expect(await screen.findByText('user-choice')).toBeInTheDocument();
    expect(screen.getByText('Clearer result', { selector: 'p' })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Use in next Turn' })).toBeEnabled()
    );
    expect(client.operations['artifact.review.decide']).not.toHaveBeenCalled();
    expect(client.operations['turn.start']).not.toHaveBeenCalled();
  });
});

describe('Review read and selection failure boundaries', () => {
  const path = `/w/${ARTIFACT.workspaceId}/t/${ARTIFACT.threadId}/artifacts/${ARTIFACT.id}`;

  it('hides cached Artifact facts after a current read denial, including decided Reviews', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(ARTIFACT)
      .mockRejectedValue(new ApiCallError(403, 'Denied'));
    const client = makeClient({
      operations: {
        'artifact.read': read,
        'artifact.review-list': vi.fn().mockResolvedValue({
          reviews: [
            { ...REVIEW, decision: 'accepted', decisionActorId: 'user1', decidedAt: TIMESTAMP },
          ],
        }),
      },
    });
    const cache = renderApp(path, client);
    expect(await screen.findByRole('heading', { name: ARTIFACT.title })).toBeInTheDocument();
    await cache.refetchQueries({ queryKey: ['artifact', ARTIFACT.workspaceId, ARTIFACT.id] });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load this artifact review."
    );
    expect(screen.queryByRole('heading', { name: ARTIFACT.title })).not.toBeInTheDocument();
    expect(screen.queryByText(ARTIFACT.content.body)).not.toBeInTheDocument();
  });

  it('retains an uncertain selection request identity on retry and never enables use optimistically', async () => {
    const user = userEvent.setup();
    const select = vi.fn().mockRejectedValue(new TypeError('unknown transport result'));
    const client = makeClient({ operations: { 'artifact.review.select': select } });
    renderApp(path, client);
    const button = await screen.findByRole('button', { name: 'Select candidate' });
    await user.type(
      screen.getByRole('textbox', { name: 'Selection reason' }),
      'Keep exact candidate'
    );
    await user.click(button);
    await screen.findByText(unknownOutcome.choice);
    const first = structuredClone(select.mock.calls[0]);
    expect(screen.getByRole('textbox', { name: 'Selection reason' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Use in next Turn' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(select).toHaveBeenCalledTimes(2));
    expect(select.mock.calls[1]).toEqual(first);
    expect(screen.getByRole('textbox', { name: 'Selection reason' })).toHaveValue(
      'Keep exact candidate'
    );
    expect(client.operations['turn.start']).not.toHaveBeenCalled();
  });

  it('hands an explicitly selected exact candidate to its source Thread without starting work', async () => {
    const user = userEvent.setup();
    const location = vi.fn();
    const client = makeClient({
      operations: {
        'artifact.review-list': vi.fn().mockResolvedValue({
          reviews: [
            {
              ...REVIEW,
              candidateSelections: [
                {
                  actorId: 'other-user',
                  requestId: 'req_choice',
                  reason: null,
                  selectedAt: TIMESTAMP,
                },
              ],
            },
          ],
        }),
      },
    });
    renderApp(path, client, location);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Use in next Turn' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: 'Use in next Turn' }));
    await waitFor(() =>
      expect(location).toHaveBeenCalledWith(
        '',
        `/w/${ARTIFACT.workspaceId}/t/${ARTIFACT.threadId}`,
        {
          candidateInput: {
            workspaceId: ARTIFACT.workspaceId,
            threadId: ARTIFACT.threadId,
            artifactId: ARTIFACT.id,
            artifactVersion: 1,
            contentDigest: ARTIFACT.contentDigest,
          },
        }
      )
    );
    expect(client.operations['turn.start']).not.toHaveBeenCalled();
  });

  it('follows an unknown classification to Chat without inventing a Task', async () => {
    const user = userEvent.setup();
    const location = vi.fn();
    const client = makeClient({
      operations: {
        'artifact.review-list': vi.fn().mockResolvedValue({
          reviews: [
            {
              ...REVIEW,
              candidateSelections: [
                {
                  actorId: 'other-user',
                  requestId: 'req_choice',
                  reason: null,
                  selectedAt: TIMESTAMP,
                },
              ],
            },
          ],
        }),
        'conversation.navigation': vi.fn().mockResolvedValue({
          items: [
            {
              thread: {
                id: ARTIFACT.threadId,
                owner: { kind: 'workspace', workspaceId: ARTIFACT.workspaceId },
              },
              activity: 'unknown',
            },
          ],
        }),
      },
    });
    renderApp(path, client, location);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Use in next Turn' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: 'Use in next Turn' }));
    await waitFor(() =>
      expect(location).toHaveBeenCalledWith(
        '',
        `/w/${ARTIFACT.workspaceId}/t/${ARTIFACT.threadId}`,
        {
          candidateInput: {
            workspaceId: ARTIFACT.workspaceId,
            threadId: ARTIFACT.threadId,
            artifactId: ARTIFACT.id,
            artifactVersion: 1,
            contentDigest: ARTIFACT.contentDigest,
          },
        }
      )
    );
    expect(location.mock.calls.some((call) => String(call[1]).includes('/tasks/'))).toBe(false);
    expect(client.operations['turn.start']).not.toHaveBeenCalled();
  });

  it('does not navigate when the source Thread is missing or owned by another Workspace', async () => {
    const location = vi.fn();
    const missing = makeClient({
      operations: {
        'artifact.review-list': vi.fn().mockResolvedValue({
          reviews: [
            {
              ...REVIEW,
              candidateSelections: [
                {
                  actorId: 'other-user',
                  requestId: 'req_choice',
                  reason: null,
                  selectedAt: TIMESTAMP,
                },
              ],
            },
          ],
        }),
        'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),
      },
    });
    renderApp(path, missing, location);
    expect(await screen.findByRole('button', { name: 'Use in next Turn' })).toBeDisabled();
    const elsewhere = makeClient({
      operations: {
        'artifact.review-list': vi.fn().mockResolvedValue({
          reviews: [
            {
              ...REVIEW,
              candidateSelections: [
                {
                  actorId: 'other-user',
                  requestId: 'req_choice',
                  reason: null,
                  selectedAt: TIMESTAMP,
                },
              ],
            },
          ],
        }),
        'conversation.navigation': vi.fn().mockResolvedValue({
          items: [
            {
              thread: {
                id: ARTIFACT.threadId,
                owner: {
                  kind: 'workspace',
                  workspaceId: 'ws_00000000-0000-7000-8000-000000000099',
                },
              },
              activity: 'task',
            },
          ],
        }),
      },
    });
    cleanup();
    renderApp(path, elsewhere, location);
    expect(await screen.findByRole('button', { name: 'Use in next Turn' })).toBeDisabled();
    expect(location.mock.calls.some((call) => /\/(tasks|chat)\//.test(String(call[1])))).toBe(
      false
    );
    expect(missing.operations['turn.start']).not.toHaveBeenCalled();
    expect(elsewhere.operations['turn.start']).not.toHaveBeenCalled();
  });
});

describe('Exact decision retry', () => {
  it('retains the range and request identity while an unknown result blocks a different decision', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockRejectedValue(new TypeError('unknown result'));
    const reviews = vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] });
    const client = makeClient({
      operations: {
        'artifact.review.decide': decide,
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': reviews,
      },
    });
    const cache = renderApp(
      `/w/${ARTIFACT.workspaceId}/t/${ARTIFACT.threadId}/artifacts/${ARTIFACT.id}`,
      client
    );
    await user.type(await screen.findByRole('textbox', { name: 'Range start' }), '2');
    await user.type(screen.getByRole('textbox', { name: 'Range end' }), '9');
    await user.click(screen.getByRole('button', { name: 'Use feedback range' }));
    const accept = screen.getByRole('button', { name: 'Accept' });
    await user.click(accept);
    await screen.findByText(unknownOutcome.review);
    const first = structuredClone(decide.mock.calls[0]);
    expect(accept).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Review feedback' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear feedback range' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(decide).toHaveBeenCalledTimes(2));
    expect(decide.mock.calls[0][0].requestId).toEqual(expect.any(String));
    expect(decide.mock.calls[0][0].rangeFeedback).toEqual(
      expect.objectContaining({ start: 2, end: 9, originalText: 'Release' })
    );
    expect(screen.getByRole('button', { name: 'Clear feedback range' })).toBeDisabled();
    expect(decide.mock.calls[1]).toEqual(first);
    reviews.mockResolvedValue({
      reviews: [
        {
          ...PROPOSAL_REVIEW,
          decision: 'accepted',
          decisionActorId: 'user1',
          decidedAt: TIMESTAMP,
          rangeFeedback: decide.mock.calls[0][0].rangeFeedback,
          appliedMaterialRevisionId: 'mrev_00000000-0000-73b6-951f-12d3bf78a1d3',
        },
      ],
    });
    await cache.refetchQueries({
      queryKey: ['artifact-reviews', ARTIFACT.workspaceId, ARTIFACT.id],
    });
    expect(await screen.findByRole('status', { name: 'Artifact review' })).toHaveTextContent(
      'Approved'
    );
    expect(screen.getByText(unknownOutcome.review)).toBeVisible();
    for (const button of screen.queryAllByRole('button', { name: /^(Accept|Reject)$/ }))
      expect(button).toBeDisabled();
    await leaveChange(user);
    expect(screen.queryByText(unknownOutcome.review)).toBeNull();
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it('displays recorded range evidence on the decided Review', async () => {
    const range = {
      materialId: MATERIAL_BASE_REVISION.materialId,
      revisionId: MATERIAL_BASE_REVISION.revisionId,
      contentDigest: MATERIAL_BASE_REVISION.contentDigest,
      start: 2,
      end: 9,
      originalText: 'Release',
    };
    const client = makeClient({
      operations: {
        'artifact.read': vi.fn().mockResolvedValue(PROPOSAL_ARTIFACT),
        'artifact.review-list': vi.fn().mockResolvedValue({
          reviews: [
            {
              ...PROPOSAL_REVIEW,
              decision: 'rejected',
              decisionActorId: 'user1',
              decidedAt: TIMESTAMP,
              rangeFeedback: range,
            },
          ],
        }),
      },
    });
    renderApp(`/w/${ARTIFACT.workspaceId}/t/${ARTIFACT.threadId}/artifacts/${ARTIFACT.id}`, client);
    const evidence = await screen.findByRole('region', { name: 'Recorded feedback range' });
    expect(evidence).toHaveTextContent('Release');
    expect(evidence).toHaveTextContent(MATERIAL_BASE_REVISION.revisionId);
    expect(evidence).toHaveTextContent('2–9');
    expect(screen.queryByRole('button', { name: 'Use feedback range' })).not.toBeInTheDocument();
  });
});

describe('Same-candidate read failure recovery', () => {
  it('hides denied facts while retaining authored feedback, range and uncertain choice identity', async () => {
    const user = userEvent.setup();
    const read = vi
      .fn()
      .mockResolvedValueOnce(PROPOSAL_ARTIFACT)
      .mockRejectedValueOnce(new ApiCallError(403, 'Denied'))
      .mockResolvedValue(PROPOSAL_ARTIFACT);
    const select = vi.fn().mockRejectedValue(new TypeError('unknown selection result'));
    const client = makeClient({
      operations: {
        'artifact.read': read,
        'artifact.review-list': vi.fn().mockResolvedValue({ reviews: [PROPOSAL_REVIEW] }),
        'artifact.review.select': select,
      },
    });
    const cache = renderApp(
      `/w/${ARTIFACT.workspaceId}/t/${ARTIFACT.threadId}/artifacts/${ARTIFACT.id}`,
      client
    );
    await user.type(await screen.findByRole('textbox', { name: 'Range start' }), '2');
    await user.type(screen.getByRole('textbox', { name: 'Range end' }), '9');
    await user.click(screen.getByRole('button', { name: 'Use feedback range' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Review feedback' }),
      'Preserve this feedback'
    );
    await user.type(
      screen.getByRole('textbox', { name: 'Selection reason' }),
      'Preserve this reason'
    );
    await user.click(screen.getByRole('button', { name: 'Select candidate' }));
    await screen.findByText(unknownOutcome.choice);
    const first = structuredClone(select.mock.calls[0]);
    await cache.refetchQueries({ queryKey: ['artifact', ARTIFACT.workspaceId, ARTIFACT.id] });
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this artifact review.")
    );
    expect(
      screen.queryByRole('heading', { name: PROPOSAL_ARTIFACT.title })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Review feedback' })).not.toBeInTheDocument();
    expect(screen.queryByText('Preserve this reason')).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Preserve this feedback');
    expect(document.body).not.toHaveTextContent('Preserve this reason');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('textbox', { name: 'Review feedback' })).toHaveValue(
      'Preserve this feedback'
    );
    expect(screen.getByRole('textbox', { name: 'Selection reason' })).toHaveValue(
      'Preserve this reason'
    );
    expect(screen.getByRole('button', { name: 'Clear feedback range' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Selection reason' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(select).toHaveBeenCalledTimes(2));
    expect(select.mock.calls[1]).toEqual(first);
    cache.setQueryData(['artifact', ARTIFACT.workspaceId, ARTIFACT.id], {
      ...PROPOSAL_ARTIFACT,
      version: 2,
      contentDigest: `sha256:${'f'.repeat(64)}`,
    });
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('This review is unavailable.')
    );
    expect(screen.queryByRole('textbox', { name: 'Review feedback' })).not.toBeInTheDocument();
    cache.setQueryData(['artifact', ARTIFACT.workspaceId, ARTIFACT.id], PROPOSAL_ARTIFACT);
    expect(await screen.findByRole('textbox', { name: 'Review feedback' })).toHaveValue(
      'Preserve this feedback'
    );
    expect(screen.getByRole('textbox', { name: 'Selection reason' })).toHaveValue(
      'Preserve this reason'
    );
    expect(screen.getByRole('textbox', { name: 'Selection reason' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(select).toHaveBeenCalledTimes(3));
    expect(select.mock.calls[2]).toEqual(first);
  });
});
