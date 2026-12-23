import { resolve } from 'node:path';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { withTrackedFileWork } from '../storage/file-worker-client.js';

const gates = new Map<string, Promise<void>>();

/** Runs the changes of one notebook one after the other, in this process. */
export async function withNotebookGate<T>(
  dataRoot: string,
  owner: KnowledgeOwnerScope,
  change: () => Promise<T>
): Promise<T> {
  const id =
    owner.kind === 'workspace' ? owner.workspaceId : owner.kind === 'user' ? owner.userId : '';
  const key = `${resolve(dataRoot)}\0${owner.kind}:${id}`;
  const before = gates.get(key) ?? Promise.resolve();
  const result = before.then(() => withTrackedFileWork(change));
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
