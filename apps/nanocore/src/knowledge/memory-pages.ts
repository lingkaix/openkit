import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type AdmittedOperationContext, callingWork } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { getThread, type HistoryScope, workspaceHistory } from '../runtime/work-history.js';
import { userMemoryRoot } from '../storage/fs-layout.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type NotebookPages,
  openNotebook,
  readStoredNotebook,
  type StoredNotebook,
} from './notebook-pages.js';
import {
  decodeUserSourcePointers,
  ensureInitializedUserMemoryAsync,
  findPrivateAssistantTimelineAsync,
  mapMemoryError,
  readMemorySuppressionsAsync,
  requireSelfUserId,
} from './user-memory-service.js';

/*
 * The User Memory of one person as one answer for that person may use it.
 *
 * All of it belongs to the person, so only what they forgot is closed: the page, every Source that it
 * was made from, and the pages for navigation, whose text can still name it.
 */

/** Whose Memory is read, and on whose authority. */
export type MemoryScope = Pick<HistoryScope, 'dataRoot' | 'caller' | 'signal'> & {
  readonly userId: string;
};

/**
 * Admits one use of the Memory of the person who asks.
 *
 * The result stays with that person: running work must belong to a private conversation of theirs, and
 * a direct request needs one in the Workspace that it names.
 */
export async function admitMemoryUse(
  dataRoot: string,
  workspaceId: string,
  context: AdmittedOperationContext
): Promise<MemoryScope> {
  const userId = requireSelfUserId(context);
  const { caller, signal } = context;
  await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const work = callingWork(context);
  const history = { ...workspaceHistory(dataRoot, workspaceId, caller), signal };
  const conversation = work
    ? await getThread(history, work.threadId)
    : await findPrivateAssistantTimelineAsync(dataRoot, workspaceId, userId, caller, signal);
  if (
    conversation?.visibility !== 'private' ||
    conversation.privateOwnerUserId !== userId ||
    conversation.status === 'archived'
  )
    throw new OperationError(
      'memory_access_denied',
      'Memory needs a private Assistant Timeline.',
      403
    );
  return { dataRoot, userId, caller, signal };
}

/** What decides whether an earlier read is still current. */
interface Pinned {
  readonly revision: string;
  readonly scopeSchemaText: string;
  readonly forgotten: readonly unknown[];
}

/**
 * Reads the current Memory of a person for one answer. A person without one gets an empty one.
 *
 * @throws OperationError `recovery_required` when Memory that existed cannot be read.
 */
export function readMemoryPages(scope: MemoryScope): Promise<NotebookPages> {
  return readCurrent(scope, null).catch(mapMemoryError);
}

async function readCurrent(
  scope: MemoryScope,
  earlier: { readonly pinned: Pinned; readonly stored: StoredNotebook } | null
): Promise<NotebookPages> {
  const { caller, dataRoot, signal, userId } = scope;
  const loaded = await ensureInitializedUserMemoryAsync(
    dataRoot,
    userId,
    caller,
    'memory-query:first-use',
    signal
  );
  const { knowledgeBaseId, memoryRoot, notebook, notebookRevision: revision } = loaded;
  const { scopeSchemaText } = loaded;
  const forgotten = await readMemorySuppressionsAsync(memoryRoot, userId, signal);
  const pinned: Pinned = { revision, scopeSchemaText, forgotten };
  const stored =
    earlier && isDeepStrictEqual(earlier.pinned, pinned) ? earlier.stored : await read();

  async function read(): Promise<StoredNotebook> {
    const all = await readStoredNotebook(
      {
        ownerRoot: dirname(userMemoryRoot(dataRoot, userId)),
        rawRoot: join(memoryRoot, 'raw'),
        ownerScope: { kind: 'user', userId },
        notebook,
        revision,
        knowledgeBaseId,
        scopeSchemaText,
      },
      (rawSources) =>
        decodeUserSourcePointers({ userId, knowledgeBaseId, scopeSchemaText, rawSources }),
      signal
    );
    const gone = new Set(forgotten.map(({ payload }) => payload.pageId));
    const isKept = ({ id }: { readonly id: string }) =>
      !gone.has(id) && (forgotten.length === 0 || !all.navigationIds.includes(id));
    return { ...all, read: all.read.filter(isKept) };
  }

  const suppressed = new Set(forgotten.flatMap(({ payload }) => payload.sourceFingerprints));
  return openNotebook(
    stored,
    { threadIds: [], turnIds: [], itemIds: [] },
    ({ source }) => !suppressed.has(`source:${source.id}@${source.contentDigest}`),
    () => readCurrent(scope, { pinned, stored }).catch(mapMemoryError)
  );
}
