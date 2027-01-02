// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { workspaceHistory } from '../history/work-history.js';
import { readNotebookPages } from '../knowledge/notebook-pages.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { createStorageFixture } from './test-support/storage-fixture.js';

it('two first readers of one Workspace see the same initial notebook', async () => {
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  try {
    const scope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
      kind: 'user',
      userId,
      isDeploymentAdministrator: false,
    });
    const [one, two] = await Promise.all([
      readNotebookPages(scope, null),
      readNotebookPages(scope, null),
    ]);
    expect(one.knowledgeBaseId).toMatch(/^kb_/);
    expect(one.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(two.knowledgeBaseId).toBe(one.knowledgeBaseId);
    expect(two.revision).toBe(one.revision);
    const third = await readNotebookPages(scope, null);
    expect(third.knowledgeBaseId).toBe(one.knowledgeBaseId);
    expect(third.revision).toBe(one.revision);
  } finally {
    await shutdownFileWorker();
    await fixture.close();
  }
});
