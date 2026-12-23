import { resolve } from 'node:path';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { withTrackedFileWork } from '../storage/file-worker-client.js';

const gates = new Map<string, Promise<void>>();

/**
 * Runs the changes of one notebook one after the other, in this process. A change of a Workspace
 * notebook entered its Workspace before; every other change enters the files of the Server here.
 */
export async function withNotebookGate<T>(
  dataRoot: string,
  owner: KnowledgeOwnerScope,
  change: () => Promise<T>
): Promise<T> {
  const id =
    owner.kind === 'workspace' ? owner.workspaceId : owner.kind === 'user' ? owner.userId : '';
  const key = `${resolve(dataRoot)}\0${owner.kind}:${id}`;
  const before = gates.get(key) ?? Promise.resolve();
  const result = before.then(async () => {
    const leave =
      owner.kind === 'workspace'
        ? undefined
        : await getCoreStorageClient(dataRoot).enterServerFiles();
    try {
      return await withTrackedFileWork(change);
    } finally {
      leave?.();
    }
  });
  const done = result.then(
    () => undefined,
    () => undefined
  );
  gates.set(key, done);
  try {
    return await result;
  } finally {
    if (gates.get(key) === done) gates.delete(key);
  }
}
