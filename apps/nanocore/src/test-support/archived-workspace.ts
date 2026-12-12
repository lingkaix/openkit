import { expect } from 'vitest';
import type { FsStore } from '../lib/store.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { archiveWorkspace } from '../storage/workspace-lifecycle.js';

/** Uses the real W4 archive owner and stops the native writers before offline MOVE. */
export async function archiveTestWorkspaceForOfflineMove(input: {
  coreDb: CoreDb;
  store: FsStore;
  workspaceId: string;
  ownerId: string;
}) {
  const result = await archiveWorkspace(input, { kind: 'session', userId: input.ownerId }, false);
  expect(result.state).toBe('archived');
  await shutdownControlStoreWorkerClient();
  return result;
}
