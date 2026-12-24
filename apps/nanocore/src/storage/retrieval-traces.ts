import { join } from 'node:path';
import {
  parseReferenceScope,
  type RetrievalTraceReference,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type KnowledgeRetrievalTrace,
  KnowledgeRetrievalTraceReaderSchema,
  KnowledgeRetrievalTraceSchema,
} from '@openkit/protocol/retained';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  fileWorkerReadJsonlDir,
  fileWorkerWriteAtomic,
  withTrackedFileWork,
} from './file-worker-client.js';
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
  await getCoreStorageClient(dataRoot).inWorkspace(workspaceId, () =>
    withTrackedFileWork(() =>
      fileWorkerWriteAtomic(path, JSON.stringify(writeRetainedV1(trace)), {
        createDirs: true,
        createOnly: true,
      })
    )
  );
  return reference;
}

/**
 * Reads the traces of one Turn. A Turn that never searched has none.
 *
 * A record that cannot be read, or that names another Turn, is refused.
 */
export async function readTurnRetrievalTraces(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string,
  signal?: AbortSignal
): Promise<readonly KnowledgeRetrievalTrace[]> {
  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const parentDir = join(workspaceRoot, 'threads', threadId, 'turns', turnId);
  const files = await fileWorkerReadJsonlDir(
    {
      parentDir,
      dir: join(parentDir, 'retrieval-traces'),
      filePattern: '^[A-Za-z0-9_-]+\\.json$',
    },
    signal
  );
  return files.map(({ name, text }) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new Error('A retrieval trace cannot be read.', { cause });
    }
    const trace = readRetainedV1(parsed, (record) =>
      KnowledgeRetrievalTraceReaderSchema.parse(record)
    );
    if (
      `${trace.traceId}.json` !== name ||
      trace.queryContext.workspaceId !== workspaceId ||
      trace.queryContext.threadId !== threadId ||
      trace.queryContext.turnId !== turnId
    )
      throw new Error('A retrieval trace does not belong to this Turn.');
    return trace;
  });
}
