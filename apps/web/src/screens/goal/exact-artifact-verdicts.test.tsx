import { operationHttpPath } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId, deriveEntityId, PROTOCOL_VERSION } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { ArtifactReviewPanel, ArtifactReviewScreen } from './ArtifactReviewScreen';

const workspaceId = allocateEntityId('ws');
const artifactId = allocateEntityId('ar');
const threadId = allocateEntityId('th');
const turnId = allocateEntityId('tu');
const reviewId = deriveEntityId('arev', [workspaceId, artifactId, 1]);
const source = {
  type: 'artifact_review' as const,
  workspaceId,
  artifactId,
  threadId,
  turnId,
  reviewId,
  artifactVersion: 1,
};
const at = '2026-12-19T00:00:00.000Z';
const contentDigest = `sha256:${'a'.repeat(64)}`;

// WEB-HUMAN-SCOPES-DESIGN-R2-1219, Artifact review. Only HTTP is replaced.
function renderReview(mismatch?: 'digest' | 'turn', query?: string) {
  const user = userEvent.setup();
  const writes: unknown[] = [];
  const reads: unknown[] = [];
  const artifact = {
    id: artifactId,
    workspaceId,
    threadId,
    turnId,
    version: 1,
    kind: 'report',
    title: 'Release draft',
    summary: null,
    status: 'ready',
    contentDigest,
    content: { format: 'text', body: 'First version' },
    lastMutationRequestId: 'draft',
    origin: { kind: 'turn-output', threadId, turnId, requestId: 'draft' },
    createdAt: at,
    updatedAt: at,
  };
  let decision: string | null = null;
  let followUpTurnId: string | null = null;
  let feedback: string | null = null;
  const client = createCoreClient({
    baseUrl: 'http://openkit.invalid',
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const input = JSON.parse(String(init?.body ?? '{}'));
      switch (path) {
        case '/api/meta':
          return Response.json({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: [],
            eventFamilies: [],
          });
        case operationHttpPath('workspace.list'):
          return Response.json({ items: [] });
        case operationHttpPath('conversation.navigation'):
          return Response.json({ items: [], nextCursor: null });
        case operationHttpPath('artifact.read'):
          return Response.json({
            ...artifact,
            version: 2,
            contentDigest: `sha256:${'b'.repeat(64)}`,
            content: { format: 'text', body: 'Newer version' },
          });
        case operationHttpPath('artifact.review-list'):
          return Response.json({
            reviews: [
              {
                workspaceId,
                artifactId,
                artifactVersion: 1,
                reviewId,
                sourceThreadId: threadId,
                sourceTurnId: mismatch === 'turn' ? allocateEntityId('tu') : turnId,
                contentDigest: mismatch === 'digest' ? `sha256:${'c'.repeat(64)}` : contentDigest,
                sourceAgentId: null,
                materialProposal: null,
                decision,
                feedback,
                followUpTurnId,
                decisionActorId: decision ? 'reviewer' : null,
                decidedAt: decision ? at : null,
                appliedMaterialRevisionId: null,
                createdAt: at,
              },
            ],
          });
        case operationHttpPath('artifact.version-read'):
          reads.push(input);
          return Response.json({
            artifact,
            version: {
              workspaceId,
              artifactId,
              threadId,
              turnId,
              artifactVersion: 1,
              parentVersion: null,
              title: artifact.title,
              summary: null,
              contentDigest,
              actor: { kind: 'user', id: allocateEntityId('usr') },
              recordedAt: at,
              requestId: 'draft',
            },
          });
        case operationHttpPath('artifact.review.decide'):
          writes.push({
            ...input,
            requestId: new Headers(init?.headers).get('x-openkit-request-id'),
          });
          decision = input.decision;
          feedback = input.feedback ?? null;
          followUpTurnId =
            decision === 'needs_refinement' || decision === 'redo' ? allocateEntityId('tu') : null;
          return Response.json({
            reviewId,
            artifactId,
            artifactVersion: 1,
            decision,
            followUpTurnId,
          });
        default:
          throw new Error('Unexpected review request');
      }
    },
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CoreClientProvider client={client}>
        <MemoryRouter
          initialEntries={[
            `/w/${workspaceId}/t/${threadId}/artifacts/${artifactId}?${query ?? ''}`,
          ]}
        >
          {query ? <ArtifactReviewScreen /> : <ArtifactReviewPanel source={source} />}
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { user, reads, writes };
}

it.each([
  ['Accept', 'accepted'],
  ['Request refinement', 'needs_refinement'],
  ['Redo', 'redo'],
  ['Reject', 'rejected'],
  ['Defer', 'deferred'],
])(
  'records %s only for the inspected version and focuses the reread result',
  async (name, decision) => {
    const { user, reads, writes } = renderReview();
    expect(await screen.findByText('First version')).toBeVisible();
    expect(screen.queryByText('Newer version')).toBeNull();
    expect(reads).toEqual([{ workspaceId, artifactId, artifactVersion: 1 }]);
    const button = screen.getByRole('button', { name });
    const needsFeedback = decision === 'needs_refinement' || decision === 'redo';
    if (needsFeedback) {
      expect(button).toBeDisabled();
      screen.getByRole('textbox', { name: 'Review feedback' }).focus();
      await user.keyboard('   ');
      expect(button).toBeDisabled();
      await user.keyboard('Check totals');
    }
    button.focus();
    await user.keyboard('{Enter}');
    const result = await screen.findByRole('status', { name: 'Artifact review' });
    await waitFor(() => expect(result).toHaveFocus());
    expect(writes).toEqual([
      {
        workspaceId,
        artifactId,
        artifactVersion: 1,
        decision,
        requestId: expect.any(String),
        ...(needsFeedback ? { feedback: 'Check totals' } : {}),
      },
    ]);
  }
);

it.each(['digest', 'turn'] as const)(
  'withholds evidence and writes on a changed %s',
  async (mismatch) => {
    const { writes } = renderReview(mismatch);
    expect(await screen.findByRole('alert')).toHaveTextContent(/unavailable/i);
    expect(screen.queryByText('First version')).toBeNull();
    expect(screen.queryByText('Newer version')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(writes).toHaveLength(0);
  }
);

it.each(['version=0', 'review=', 'version=1&version=2'])(
  'refuses an ambiguous review address %s',
  async (query) => {
    const { reads, writes } = renderReview(undefined, query);
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid/i);
    expect(reads).toHaveLength(0);
    expect(writes).toHaveLength(0);
  }
);
