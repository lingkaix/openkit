import type { CoreClient } from '@openkit/core-client';
import { ArtifactReferenceItemSchema, ArtifactSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { INLINE_OUTPUT_BYTE_CAP } from '../../primitives/inline-output';
import { ArtifactReference } from './ArtifactReference';

const workspaceId = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const artifactId = 'ar_00000000-0000-7494-9abc-bc7b8306139b';
const at = '2026-07-21T00:00:02.000Z';

function retainedArtifact(version: number, body: string) {
  return ArtifactSchema.parse({
    id: artifactId,
    workspaceId,
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    kind: 'diff',
    title: 'Pinned workspace output',
    status: 'ready',
    summary: null,
    version,
    content: { format: 'text', body },
    contentDigest: `sha256:${'a'.repeat(64)}`,
    lastMutationRequestId: 'req-artifact',
    origin: {
      kind: 'turn-output',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
      requestId: 'req-artifact',
    },
    createdAt: at,
    updatedAt: at,
  });
}

describe('ArtifactReference inline output cap', () => {
  it('opens the pinned artifact version rather than the current head', async () => {
    const user = userEvent.setup();
    const artifact = retainedArtifact(2, 'x'.repeat(INLINE_OUTPUT_BYTE_CAP + 1));
    const item = ArtifactReferenceItemSchema.parse({
      id: 'it_00000000-0000-757c-bc4f-599212addef5',
      owner: { kind: 'workspace', workspaceId },
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
      status: 'completed',
      createdAt: at,
      completedAt: at,
      type: 'artifact-reference',
      artifactId,
      artifactVersion: 2,
      lastMutationRequestId: 'req-artifact',
      title: artifact.title,
      summary: null,
    });
    const readVersion = vi.fn().mockResolvedValue({
      artifact,
      version: {
        workspaceId,
        artifactId,
        artifactVersion: 2,
        contentDigest: artifact.contentDigest,
      },
    });
    const client = {
      core: { meta: vi.fn().mockResolvedValue({}) },
      operations: { 'artifact.version-read': readVersion },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter>
            <ArtifactReference item={item} />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );
    expect(screen.getByRole('link', { name: 'Open version 2' })).toHaveAttribute(
      'href',
      `/artifacts?workspaceId=${workspaceId}&artifact=${artifactId}&version=2`
    );
    await user.click(screen.getByRole('button', { name: 'View content' }));
    const open = await screen.findByRole('link', { name: 'Open output' });
    expect(open).toHaveAttribute(
      'href',
      `/artifacts?workspaceId=${workspaceId}&artifact=${artifactId}&version=2`
    );
  });
});
