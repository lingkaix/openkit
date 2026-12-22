import { join } from 'node:path';
import {
  parseReferenceScope,
  type RetrievalTraceReference,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type KnowledgeRetrievalTrace,
  KnowledgeRetrievalTraceSchema,
} from '@openkit/protocol/retained';
import { getCoreStorageClient } from './core-write-entry.js';
import { fileWorkerWriteAtomic, withTrackedFileWork } from './file-worker-client.js';
import { resolveDataRootPath } from './fs-layout.js';

/** Where the trace of one retrieval is stored, below the root of its Workspace. */
export function retrievalTraceRelativePath({ scopeId, objectId }: RetrievalTraceReference): string {
  const scope = parseReferenceScope(scopeId);
  if (scope?.family !== 'retrieval-trace') throw new Error('Invalid retrieval trace owner.');
  const { threadId } = scope;
  const work =
    scope.kind === 'turn' ? `threads/${threadId}/turns/${scope.turnId}` : `threads/${threadId}`;
  return `${work}/retrieval-traces/${objectId}.json`;
}

/**
 * Stores what one retrieval gave to a Thread or a Turn, and what it left out.
 *
 * A stored trace never changes: a second write under the same trace id is refused.
 *
 * @returns The reference with which the Thread or Turn names this trace.
 */
export async function writeRetrievalTrace(
  dataRoot: string,
  value: KnowledgeRetrievalTrace
): Promise<RetrievalTraceReference> {
  const trace = KnowledgeRetrievalTraceSchema.parse(value);
  const { workspaceId, threadId, turnId } = trace.queryContext;
  if (!threadId) throw new Error('A retrieval trace belongs to a Thread.');
  const reference = {
    scopeId: turnId
      ? `retrieval-trace/turn/${workspaceId}/${threadId}/${turnId}`
      : `retrieval-trace/thread/${workspaceId}/${threadId}`,
    objectId: trace.traceId,
  };
  const path = join(
    resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
    retrievalTraceRelativePath(reference)
  );
  const leave = getCoreStorageClient(dataRoot).enterWorkspace(workspaceId);
  try {
    await withTrackedFileWork(() =>
      fileWorkerWriteAtomic(path, JSON.stringify(writeRetainedV1(trace)), {
        createDirs: true,
        createOnly: true,
      })
    );
  } finally {
    leave();
  }
  return reference;
}
