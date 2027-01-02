import type { CoreClient } from '@openkit/core-client';
import { ArtifactSchema, ItemSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { CoreClientProvider } from '../../../app/core-client';
import { Draft } from '../../../app/drafts';
import { Composer } from '../../../primitives';
import { ArtifactVersionHistory } from '../../artifacts/ArtifactVersionHistory';
import { ItemView } from '../ItemView';

const workspaceId = 'ws_00000000-0000-7000-8000-000000000791';
const threadId = 'th_00000000-0000-7000-8000-000000000791';
const turnId = 'tu_00000000-0000-7000-8000-000000000791';

const largeArtifactText = `Large artifact output ${'0123456789'.repeat(100_100)}`;
const artifactRecordedAt = '2026-11-08T12:00:00.000Z';
const artifactActor = {
  kind: 'user' as const,
  id: 'usr_00000000-0000-7000-8000-000000000791',
};
const LARGE_ARTIFACT = ArtifactSchema.parse({
  id: 'ar_00000000-0000-7000-8000-000000000791',
  workspaceId,
  threadId: null,
  turnId: null,
  kind: 'report',
  title: 'Large exact report',
  status: 'ready',
  summary: null,
  version: 1,
  content: { format: 'markdown', body: largeArtifactText },
  contentDigest: `sha256:${'c'.repeat(64)}`,
  lastMutationRequestId: 'req_issue_791_artifact',
  origin: {
    kind: 'imported',
    sourceKind: 'direct-import',
    sourceId: 'req_issue_791_artifact',
    sourceDigest: `sha256:${'c'.repeat(64)}`,
    actor: artifactActor,
    requestId: 'req_issue_791_artifact',
    recordedAt: artifactRecordedAt,
  },
  createdAt: artifactRecordedAt,
  updatedAt: artifactRecordedAt,
});
const LARGE_ARTIFACT_VERSION = {
  workspaceId,
  artifactId: LARGE_ARTIFACT.id,
  artifactVersion: 1,
  parentVersion: null,
  contentDigest: LARGE_ARTIFACT.contentDigest,
  title: LARGE_ARTIFACT.title,
  summary: LARGE_ARTIFACT.summary,
  actor: artifactActor,
  threadId,
  turnId,
  requestId: 'req_issue_791_artifact',
  recordedAt: artifactRecordedAt,
};
const artifactEvidenceClient = {
  operations: {
    'artifact.version-list': async () => ({ items: [LARGE_ARTIFACT_VERSION] }),
    'artifact.version-read': async () => ({
      artifact: LARGE_ARTIFACT,
      version: LARGE_ARTIFACT_VERSION,
    }),
    'artifact.read': async () => LARGE_ARTIFACT,
    'thread.list': async () => ({ items: [] }),
  },
  artifactFiles: {
    browserDownloadUrl: (input: { artifactId: string; artifactVersion: number }) =>
      `/evidence-download/${input.artifactId}/${input.artifactVersion}`,
  },
} as unknown as CoreClient;
const artifactEvidenceQuery = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

const LARGE_OUTPUT = ItemSchema.parse({
  id: 'it_00000000-0000-7000-8000-000000000791',
  owner: { kind: 'workspace', workspaceId },
  threadId,
  turnId,
  type: 'assistant-message',
  status: 'completed',
  actor: { kind: 'agent', id: 'agent_fixture' },
  text: `Large output ${'0123456789'.repeat(100_100)}`,
  createdAt: '2026-11-08T12:00:00.000Z',
  completedAt: '2026-11-08T12:00:01.000Z',
});

/**
 * Dev-only evidence fixture for issue 791. It is not a product surface.
 * The composer draft is ordinary unsent input; the message exercises the shared inline-output cap.
 */
export function Issue791FixtureScreen() {
  const [draft] = useState(() => new Draft({ input: 'Keep this exact draft' }));
  return (
    <main className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-6 py-8">
      <h1 className="text-title font-heading text-fg-strong">Issue 791 evidence fixture</h1>
      <section aria-label="Draft discard undo evidence">
        <Composer draft={draft} />
      </section>
      <section aria-label="Inline output cap evidence">
        <ItemView item={LARGE_OUTPUT} />
        <CoreClientProvider client={artifactEvidenceClient}>
          <QueryClientProvider client={artifactEvidenceQuery}>
            <ArtifactVersionHistory
              currentArtifact={LARGE_ARTIFACT}
              disabled={false}
              onVersionChange={() => {}}
            />
          </QueryClientProvider>
        </CoreClientProvider>
      </section>
    </main>
  );
}
