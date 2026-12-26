import { join } from 'node:path';
import {
  parseReferenceScope,
  type RetrievalTraceReference,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type KnowledgeRetrievalTrace,
  KnowledgeRetrievalTraceReaderSchema,
  KnowledgeRetrievalTraceSchema,
} from '@openkit/protocol/retained';
import type { StoredKnowledgeTrace } from '../history/retained-work-metadata-v1.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerReadJsonlDir,
  fileWorkerWriteAtomic,
  withTrackedFileWork,
} from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';

const digestOf = (text: string): string => `sha256:${sha256Hex(text)}`;

/** The reference to one trace of a Thread or a Turn. */
export const traceReference = (
  {
    workspaceId,
    threadId,
    turnId,
  }: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId?: string | undefined;
  },
  objectId: string
): RetrievalTraceReference => ({
  scopeId: turnId
    ? `retrieval-trace/turn/${workspaceId}/${threadId}/${turnId}`
    : `retrieval-trace/thread/${workspaceId}/${threadId}`,
  objectId,
});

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
 * A stored trace never changes: a second write under the same trace id is refused. A file can still
 * be lost, so a Turn names the trace with its digest before it gets anything of it.
 *
 * @returns The reference with which the Thread or Turn names this trace, and the digest of its file.
 */
export async function writeRetrievalTrace(
  dataRoot: string,
  value: KnowledgeRetrievalTrace
): Promise<{ readonly reference: RetrievalTraceReference; readonly contentDigest: string }> {
  const trace = KnowledgeRetrievalTraceSchema.parse(value);
  const { workspaceId, threadId, turnId } = trace.queryContext;
  if (!threadId) throw new Error('A retrieval trace belongs to a Thread.');
  const reference = traceReference({ workspaceId, threadId, turnId }, trace.traceId);
  const path = join(
    resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
    retrievalTraceRelativePath(reference)
  );
  const text = JSON.stringify(writeRetainedV1(trace));
  await getCoreStorageClient(dataRoot).inWorkspace(workspaceId, () =>
    withTrackedFileWork(() =>
      fileWorkerWriteAtomic(path, text, {
        createDirs: true,
        createOnly: true,
      })
    )
  );
  return { reference, contentDigest: digestOf(text) };
}

/**
 * Reads the traces that a Turn names.
 *
 * A trace that is lost, that has other bytes, or that names another Turn is refused: without it,
 * nobody knows what the Turn was given. A file that the Turn does not name was never given.
 */
export async function readTurnRetrievalTraces(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string,
  named: readonly StoredKnowledgeTrace[],
  signal?: AbortSignal
): Promise<readonly KnowledgeRetrievalTrace[]> {
  if (named.length === 0) return [];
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
  const texts = new Map(files.map(({ name, text }) => [name, text]));
  return named.map(({ id, contentDigest }) => {
    const text = texts.get(`${id}.json`);
    if (text === undefined || digestOf(text) !== contentDigest)
      throw new Error('A retrieval trace that a Turn names is lost or has other bytes.');
    const trace = readRetainedV1(JSON.parse(text), (record) =>
      KnowledgeRetrievalTraceReaderSchema.parse(record)
    );
    if (
      trace.traceId !== id ||
      trace.queryContext.workspaceId !== workspaceId ||
      trace.queryContext.threadId !== threadId ||
      trace.queryContext.turnId !== turnId
    )
      throw new Error('A retrieval trace does not belong to this Turn.');
    return trace;
  });
}
