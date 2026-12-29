import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { HumanAttentionRow, ReadKnowledgeProposalResponse } from '@openkit/app-api-schemas';
import {
  type KnowledgeMount,
  KnowledgeMountsSchema,
  type ServerRuntimeConfigV1,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  KnowledgeBaseIdSchema,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { prepareAuditEvent } from '../audit-events.js';
import { creationManagedKnowledgeMount } from '../config/knowledge-base.js';
import { contextIsExternallyInfluenced } from '../history/context-influence.js';
import type { HistoryScope } from '../history/work-history.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerAssertKnowledgeMountNamespaces,
  fileWorkerSyncTree,
  fileWorkerWriteAtomic,
} from '../storage/file-worker-client.js';
import { serverKnowledgeRoot } from '../storage/fs-layout.js';
import { coreTarget, serverKnowledgeTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import {
  type MaintenanceEffect,
  type NotebookReadOutput,
  serverNotebookStorageOperations,
} from '../storage-operations/knowledge.js';
import type { NotebookCopy } from './knowledge-maintenance.js';
import {
  deriveKnowledgeSourceId,
  knowledgeProposalId,
  type NotebookHeadRecord,
  type NotebookProposalState,
  type NotebookProposalVersionRecord,
  type NotebookSuppressionRecord,
  notebookAuditEventId,
  SERVER_SCOPE,
} from './knowledge-records.js';
import {
  DEFAULT_NOTEBOOK_INDEX,
  KnowledgeNotebook,
  type NotebookCommitMetadata,
  NotebookError,
  validateNotebookFiles,
} from './notebook.js';
import {
  checkNotebookEdit,
  extractPageSourceRefs,
  pageScopeOf,
  resolveReferenceChecks,
  validateNotebookOffMain,
} from './notebook-edit.js';
import { withNotebookGate } from './notebook-gate.js';
import { type NotebookPages, openNotebook, readStoredNotebook } from './notebook-pages.js';
import {
  assertTouchedPathsUnchanged,
  filterStaleOpenProposalsAsync,
  filterVisibleProposalRevisionFilesAsync,
  headCheckFailedError,
  type RevisingProposalContext,
  rebaseProposalChangesOntoHead,
  resolveEditBaseAsync,
  resolveProposalDraftTarget,
} from './notebook-rebase.js';
import {
  assertValidMaskReason,
  decidingHumanActor,
  expandSuppressionSourceRefs,
  findProposalSuppressedPageIds,
  indexActiveSuppressions,
  isNavigationFile,
  paginateNotebookMasks,
  suppressedPageConflictError,
  suppressNotebookPageAsync,
} from './notebook-suppressions.js';
import {
  attributedNotebookPageBytes,
  createDefaultScopeKnowledgeSchemaText,
  parseScopeKnowledgeSchema,
} from './okf.js';
import type { SourceRegistrationContext } from './pending-tells.js';
import {
  buildProposalAttentionRows,
  isExternalNotebookStoreDamaged,
} from './proposal-attention.js';
import { projectKnowledgeProposalPreview } from './proposal-preview.js';
import {
  decodeSourcePointer,
  type SourcePointer,
  serializeSourcePointer,
} from './source-pointers.js';
import {
  type NotebookDelegation,
  resolveInheritedNotebookInfluenceAsync,
} from './workspace-knowledge-service.js';

/*
 * The notebook of the server.
 *
 * People who administer the deployment read it and decide what changes in it. It never comes into
 * work by itself: whoever wants it names it. Its pages cite Sources and other pages of the server
 * only, because everybody who administers the deployment reads them.
 *
 * `server/knowledge/knowledge.sqlite` holds the published head, Proposals, decisions, masks, and
 * Audit. The Git repository and the originals of Sources are files, and they are complete before
 * the database names them. A read never creates the store.
 */

/** Minimal admitted context required for Server Knowledge writes (supports both human callers and autonomous operations handoff). */
export type ServerKnowledgeWriteContext = Pick<
  AdmittedOperationContext,
  'actorRef' | 'authentication' | 'caller' | 'delegatedBy' | 'recheckAdmission' | 'signal'
>;

/** Server Knowledge edit copy accepted by publish and propose without requiring a human credential. */
export type ServerNotebookCopy = Omit<NotebookCopy, 'context'> & {
  readonly context: ServerKnowledgeWriteContext;
};

/** Context for registering a Server Knowledge Source (human caller or autonomous operations handoff). */
export type ServerSourceRegistrationContext = ServerKnowledgeWriteContext &
  Pick<SourceRegistrationContext, 'busyTell' | 'toldFromInfluencedTurn'>;

/** Who reads the server notebook. Storage admits deployment administrators and Core only. */
export type ServerKnowledgeScope = Pick<HistoryScope, 'dataRoot' | 'caller' | 'signal'>;

/** Wire projection of one Server Knowledge decision returned by `knowledge.server.proposal.decide`. */
export interface ServerKnowledgeReviewRecord {
  readonly reviewId: string;
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly ownerScope: typeof SERVER_SCOPE;
  readonly requestId: string;
  readonly decision: 'accepted' | 'rejected' | 'deferred';
  readonly actor: {
    readonly kind: 'user';
    readonly id: string;
  };
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly changedPageIds: string[];
  readonly contentDigest: string;
  readonly targetAbsentAtDecision: boolean | null;
  readonly decidedAt: string;
}

const { ops } = serverNotebookStorageOperations;

const repositoryOf = (dataRoot: string) => join(serverKnowledgeRoot(dataRoot), 'notebook.git');
const digestOf = (text: string) => `sha256:${sha256Hex(text)}`;

const connect = ({ caller, dataRoot, signal }: ServerKnowledgeScope) => ({
  client: getCoreStorageClient(dataRoot),
  target: serverKnowledgeTarget(dataRoot),
  caller,
  options: { signal },
});

/** The notebook with its head, as it is published now. */
interface LoadedNotebook {
  readonly head: NotebookHeadRecord;
  readonly notebook: KnowledgeNotebook;
  readonly scopeSchemaText: string;
}

const EMPTY_READ: NotebookReadOutput = {
  head: null,
  proposal: null,
  proposals: [],
  damagedProposalIds: [],
  suppressions: [],
  hasPriorAdmissionAudit: false,
  captures: [],
  threads: {},
  turns: {},
  items: {},
};

async function readRow(
  scope: ServerKnowledgeScope,
  proposalId?: string
): Promise<NotebookReadOutput> {
  const { caller, client, options, target } = connect(scope);
  if (caller.kind !== 'core' && !caller.isDeploymentAdministrator) {
    throw new OperationError('forbidden', 'Deployment administrator access is required.', 403);
  }
  try {
    return await client.read(
      target,
      ops.read,
      { caller, ...(proposalId ? { proposalId } : {}) },
      options
    );
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open') {
      return EMPTY_READ;
    }
    throw error;
  }
}

/** Stores the first head for a new server notebook (called on writes only; reads create nothing). */
async function start(scope: ServerKnowledgeScope): Promise<NotebookHeadRecord> {
  const { dataRoot, signal } = scope;
  const { caller, client, options, target } = connect(scope);
  const repositoryPath = repositoryOf(dataRoot);
  const existing = new KnowledgeNotebook({ repositoryPath });
  if (!(await existing.isUnfinishedStart())) {
    throw new NotebookError('recovery_required');
  }
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());
  const requestId = randomUUID();
  const files = { 'index.md': DEFAULT_NOTEBOOK_INDEX };
  const producer = {
    kind: 'system' as const,
    id: 'notebook-initializer',
    responsibleUserId: null,
  };
  const authority = {
    kind: 'direct' as const,
    instructionReference: `knowledge.notebook.initialize:${requestId}`,
  };
  const inputDigest = `sha256:${sha256CanonicalJson({ ownerScope: SERVER_SCOPE, files })}`;
  const candidateRevision = await existing.prepareInitialRevision(
    {
      files,
      scopeSchemaText,
      metadata: {
        producer,
        authority,
        sourceReferences: [],
        summary: 'Initialize server notebook',
        changeRequest: { requestId, inputDigest },
        externallyInfluenced: false,
      },
    },
    'async'
  );
  // Sync only `notebook.git`, never `serverKnowledgeRoot`: `file-worker` runs in the same process as
  // `storage-worker`, so opening and closing `knowledge.sqlite` or its `-shm` sidecar would drop
  // SQLite's POSIX fcntl WAL locks.
  await fileWorkerSyncTree(repositoryOf(dataRoot), signal);
  const head: NotebookHeadRecord = {
    knowledgeBaseId: allocateEntityId('kb'),
    notebookCommit: candidateRevision,
  };
  const resource = `knowledge-notebook:${candidateRevision}`;
  const admission: KnowledgeNotebookAdmission = {
    ownerScope: SERVER_SCOPE,
    requestId,
    inputDigest,
    baseRevision: null,
    candidateRevision,
    producer,
    authority,
    sourceReferences: [],
  };
  const { value } = await client.write(
    target,
    ops.initialize,
    {
      caller,
      head,
      audits: [
        prepareAuditEvent({
          auditEventId: notebookAuditEventId({
            ownerScope: SERVER_SCOPE,
            action: 'knowledge.notebook.admit',
            resource,
            actor: producer,
            requestId,
          }),
          workspaceId: null,
          requestId,
          actor: producer,
          category: 'knowledge',
          action: 'knowledge.notebook.admit',
          resource,
          outcome: 'succeeded',
          notebookAdmission: admission,
          summary: 'Initialized Server Knowledge notebook.',
        }),
      ],
    },
    options
  );
  if (value.initialized) {
    await followHead(dataRoot, value.head.notebookCommit);
  }
  return value.head;
}

/** Reads committed SQLite `server.runtime/default` mounts off-Main and checks namespaces. */
async function readServerKnowledgeMountsOffMain(input: {
  readonly dataRoot: string;
  readonly knowledgeBaseId: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<readonly KnowledgeMount[]> {
  const read = await getCoreStorageClient(input.dataRoot)
    .read(
      coreTarget(input.dataRoot),
      configStorageOperations.ops.readHeadOrRevision,
      {
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'server.runtime',
          instanceId: 'default',
        },
      },
      { signal: input.signal }
    )
    .catch((error: unknown) => {
      if (error instanceof ControlStoreWorkerError && error.code === 'not-open') {
        return null;
      }
      throw new NotebookError('recovery_required', undefined, undefined, undefined, {
        cause: error,
      });
    });
  const storedMounts =
    read?.selected && !read.selected.removed && read.selected.document !== null
      ? (read.selected.document as ServerRuntimeConfigV1).knowledgeMounts
      : undefined;
  let effectiveMounts: readonly KnowledgeMount[];
  try {
    effectiveMounts =
      storedMounts === undefined
        ? [creationManagedKnowledgeMount(input.knowledgeBaseId)]
        : KnowledgeMountsSchema.parse(storedMounts);
  } catch (cause) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
  }
  if (effectiveMounts.some((mount) => mount.knowledgeBaseId !== input.knowledgeBaseId)) {
    throw new NotebookError('recovery_required');
  }
  try {
    await fileWorkerAssertKnowledgeMountNamespaces(
      { notebookRoot: serverKnowledgeRoot(input.dataRoot), mounts: effectiveMounts },
      input.signal
    );
  } catch (cause) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
  }
  return effectiveMounts;
}

async function openLoadedHead(
  dataRoot: string,
  head: NotebookHeadRecord,
  signal?: AbortSignal
): Promise<LoadedNotebook> {
  let knowledgeBaseId: string;
  try {
    knowledgeBaseId = KnowledgeBaseIdSchema.parse(head.knowledgeBaseId);
  } catch (cause) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
  }
  await readServerKnowledgeMountsOffMain({ dataRoot, knowledgeBaseId, signal });
  const notebook = new KnowledgeNotebook({
    repositoryPath: repositoryOf(dataRoot),
    selectedRevision: head.notebookCommit,
  });
  const scopeSchemaText = await notebook.readScopeSchemaAsync(head.notebookCommit);
  if (!parseScopeKnowledgeSchema(scopeSchemaText).ok) {
    throw new NotebookError('recovery_required');
  }
  return { head, notebook, scopeSchemaText };
}

/** Loads an existing server notebook without creating the store; returns null when never used. */
export async function loadReadOnly(scope: ServerKnowledgeScope): Promise<LoadedNotebook | null> {
  const row = await readRow(scope);
  if (!row.head) {
    if (row.hasPriorAdmissionAudit) throw new NotebookError('recovery_required');
    return null;
  }
  return openLoadedHead(scope.dataRoot, row.head, scope.signal);
}

/** Loads the notebook for a write, creating the store and initial revision on first write. */
async function loadForWrite(
  scope: ServerKnowledgeScope,
  isInGate = false
): Promise<LoadedNotebook> {
  const { dataRoot } = scope;
  const current = async () => {
    const row = await readRow(scope);
    if (!row.head && row.hasPriorAdmissionAudit) throw new NotebookError('recovery_required');
    return row.head;
  };
  const first = async () => (await current()) ?? (await start(scope));
  const head =
    (await current()) ??
    (isInGate ? await first() : await withNotebookGate(dataRoot, SERVER_SCOPE, first));
  return openLoadedHead(dataRoot, head, scope.signal);
}

/** Lets the branch of the repository name the published revision. The database decides which it is. */
const followHead = (dataRoot: string, revision: string): Promise<void> =>
  new KnowledgeNotebook({ repositoryPath: repositoryOf(dataRoot), selectedRevision: revision })
    .syncPublishedRefAsync(revision)
    .catch(() => undefined);

const decodeSources = (
  { head, scopeSchemaText }: Pick<LoadedNotebook, 'head' | 'scopeSchemaText'>,
  texts: Readonly<Record<string, string>>
): ReadonlyMap<string, SourcePointer> => {
  const parsedSchema = parseScopeKnowledgeSchema(scopeSchemaText);
  const { knowledgeBaseId } = head;
  return new Map(
    Object.entries(texts).map(([id, content]) => [
      id,
      decodeSourcePointer({
        ownerScope: SERVER_SCOPE,
        knowledgeBaseId,
        scopeSchemaText,
        parsedSchema,
        id,
        content,
      }),
    ])
  );
};

/** The revision that a request of the maintenance starts from (initializes on first write). */
export const readServerNotebookRevision = async (scope: ServerKnowledgeScope): Promise<string> =>
  (await loadForWrite(scope)).head.notebookCommit;

async function materializeServerPages(
  scope: ServerKnowledgeScope,
  loaded: LoadedNotebook,
  suppressionsInput?: readonly NotebookSuppressionRecord[]
): Promise<NotebookPages> {
  const { dataRoot, signal } = scope;
  const { head, notebook, scopeSchemaText } = loaded;
  const suppressionRows = suppressionsInput ?? (await readRow(scope)).suppressions;
  const suppressions = indexActiveSuppressions('server-knowledge', suppressionRows);
  const suppressionKey = suppressions.records.map((row) => row.suppressionId);
  const root = serverKnowledgeRoot(dataRoot);
  const stored = await readStoredNotebook(
    {
      ownerRoot: dirname(root),
      rawRoot: join(root, 'raw'),
      ownerScope: SERVER_SCOPE,
      notebook,
      revision: head.notebookCommit,
      knowledgeBaseId: head.knowledgeBaseId,
      scopeSchemaText,
    },
    (texts) => decodeSources(loaded, texts),
    signal
  );
  // The revision inside Git fixes both pages and schema, so an unchanged head + masks needs no second read.
  const open = (): NotebookPages =>
    openNotebook(
      stored,
      { threadIds: [], turnIds: [], itemIds: [] },
      () => true,
      async () => {
        const now = await readRow(scope);
        const nowKey = now.suppressions
          .filter((row) => row.liftedAt === null)
          .map((row) => row.suppressionId);
        if (
          now.head?.notebookCommit === head.notebookCommit &&
          nowKey.length === suppressionKey.length &&
          nowKey.every((id, index) => id === suppressionKey[index])
        ) {
          return open();
        }
        const reloaded = await findServerNotebookPages(scope);
        if (!reloaded) throw new NotebookError('recovery_required');
        return reloaded;
      },
      new Set(),
      suppressions,
      signal
    );
  return open();
}

/**
 * Reads the current notebook of the server without creating `server/knowledge/knowledge.sqlite`.
 * Returns `null` when Server Knowledge has never been written to.
 */
export async function findServerNotebookPages(
  scope: ServerKnowledgeScope
): Promise<NotebookPages | null> {
  const row = await readRow(scope);
  if (!row.head) {
    if (row.hasPriorAdmissionAudit) throw new NotebookError('recovery_required');
    return null;
  }
  const loaded = await openLoadedHead(scope.dataRoot, row.head);
  return materializeServerPages(scope, loaded, row.suppressions);
}

/** Reads the current notebook of the server when it must already exist (e.g. inside maintenance). */
export async function readServerNotebookPages(scope: ServerKnowledgeScope): Promise<NotebookPages> {
  const pages = await findServerNotebookPages(scope);
  if (!pages) throw new NotebookError('recovery_required');
  return pages;
}

const scopeOf = (
  dataRoot: string,
  { caller, signal }: Pick<ServerKnowledgeWriteContext, 'caller' | 'signal'>
): ServerKnowledgeScope => ({ dataRoot, caller, signal });

/** Publishes a finished commit, together with the evidence for it. */
async function publish(
  dataRoot: string,
  context: ServerKnowledgeWriteContext,
  { head, notebook }: LoadedNotebook,
  admission: KnowledgeNotebookAdmission & { readonly baseRevision: string },
  commandName: 'knowledge.source.register' | 'knowledge.notebook.maintain',
  semanticInput: Readonly<Record<string, unknown>>,
  sourceId: string | null
): Promise<{ readonly notebookRevision: string }> {
  const { baseRevision, candidateRevision, producer, requestId, authority } = admission;
  await notebook.verifyCandidateForPublishAsync({ baseRevision, candidateRevision });
  await fileWorkerSyncTree(repositoryOf(dataRoot), context.signal);
  const { caller, client, options, target } = connect(scopeOf(dataRoot, context));
  const resource = sourceId
    ? `knowledge-source:${sourceId}`
    : `knowledge-notebook:${candidateRevision}`;
  const responseKind = sourceId ? 'knowledge_source' : 'knowledge_notebook_revision';
  const responseId = sourceId ?? candidateRevision;
  const audits = (['knowledge.notebook.admit', commandName] as const).map((action) =>
    prepareAuditEvent({
      auditEventId: notebookAuditEventId({
        ownerScope: SERVER_SCOPE,
        action,
        resource,
        actor: producer,
        requestId,
      }),
      workspaceId: null,
      requestId,
      actor: producer,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      ...(context.authentication ? { authentication: context.authentication } : {}),
      category: 'knowledge',
      action,
      resource,
      outcome: 'succeeded',
      notebookAdmission: admission,
      summary: sourceId
        ? 'Server Source captured under current Knowledge authority.'
        : 'Server Knowledge notebook revision published.',
    })
  );
  if (
    commandName === 'knowledge.notebook.maintain' ||
    commandName === 'knowledge.source.register'
  ) {
    await context.recheckAdmission?.();
  }
  const committed = await client.write(
    target,
    ops.publish,
    {
      caller,
      requestId,
      actor: producer,
      commandName,
      responseKind,
      responseId,
      ...(sourceId ? { sourceId } : { committedRevision: candidateRevision }),
      authority,
      expectedHead: head,
      nextHead: { ...head, notebookCommit: candidateRevision },
      semanticInput,
      audits,
    },
    options
  );
  if (!committed.replayed) {
    await followHead(dataRoot, committed.value.head.notebookCommit);
  }
  return { notebookRevision: committed.value.notebookRevision };
}

/** Keeps information that an administrator gives to the server as a Source. */
export async function keepServerSource(
  dataRoot: string,
  given: { readonly requestId: string; readonly title: string; readonly content: string },
  context: ServerSourceRegistrationContext
): Promise<{ readonly id: string; readonly contentDigest: string }> {
  const { busyTell } = context;
  const { requestId, title, content } = given;
  const { actorRef: producer, signal } = context;
  const contentDigest = digestOf(content);
  const id = deriveKnowledgeSourceId('server', requestId);
  const authority = {
    kind: 'direct' as const,
    instructionReference: `knowledge.source.register:${requestId}`,
  };
  const semanticInput = {
    ownerScope: SERVER_SCOPE,
    title,
    contentDigest,
    ...(busyTell && { busyTell }),
  };
  const capture = async () => {
    const scope = scopeOf(dataRoot, context);
    const loaded = await loadForWrite(scope, true);
    const { caller, client, options, target } = connect(scope);
    const earlier = await client.findReplay(
      target,
      ops.publish,
      {
        caller,
        requestId,
        actor: producer,
        commandName: 'knowledge.source.register',
        responseKind: 'knowledge_source',
        responseId: id,
        sourceId: id,
        authority,
        semanticInput,
      },
      options
    );
    if (earlier) {
      return { id: earlier.value.sourceId ?? id, contentDigest };
    }
    await context.recheckAdmission?.();
    const { head, notebook, scopeSchemaText } = loaded;
    const baseRevision = head.notebookCommit;
    const bytes = Buffer.from(content, 'utf8');
    const path = `sources/${id}/original`;
    await fileWorkerWriteAtomic(join(serverKnowledgeRoot(dataRoot), 'raw', path), bytes, {
      signal,
    });
    const now = new Date().toISOString();
    const origin = {
      originatingThreadId: null,
      originatingTurnId: null,
      originatingFileId: null,
      capturedAt: now,
      uri: null,
    };
    const pointer = serializeSourcePointer({
      ...(busyTell && { summary: JSON.stringify(busyTell.references) }),
      ownerScope: SERVER_SCOPE,
      knowledgeBaseId: head.knowledgeBaseId,
      scopeSchemaText,
      source: {
        ...origin,
        id,
        kind: 'document',
        title,
        contentDigest,
        createdAt: now,
        updatedAt: now,
      },
      fields: {
        ...origin,
        contentRef: KnowledgeContentReferenceSchema.parse({
          knowledgeBaseId: head.knowledgeBaseId,
          contentDigest,
          range: null,
          availability: 'available',
          locator: { ownerScope: SERVER_SCOPE, mount: 'managed', path },
        }),
        byteLength: bytes.byteLength,
        mediaType: 'text/plain',
        sourceKind: 'document',
        captureChannel: busyTell?.command ?? 'knowledge.source.register',
      },
    });
    const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
    const candidateRevision = await notebook.prepareSourcePointersAsync({
      baseRevision,
      changes: { [id]: pointer },
      metadata: {
        summary: `Register server Source ${id}`,
        producer,
        authority,
        changeRequest: { requestId, inputDigest },
        sourceReferences: [],
        externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(notebook, baseRevision, {
          actorRef: producer,
        }),
      },
    });
    const admission = {
      ownerScope: SERVER_SCOPE,
      requestId,
      inputDigest,
      baseRevision,
      candidateRevision,
      producer,
      authority,
      sourceReferences: [],
    };
    await publish(
      dataRoot,
      context,
      loaded,
      admission,
      'knowledge.source.register',
      semanticInput,
      id
    );
    return { id, contentDigest };
  };
  return busyTell ? capture() : withNotebookGate(dataRoot, SERVER_SCOPE, capture);
}

/** Checks an edit of the Knowledge Manager and makes a commit of it. Nothing refers to it yet. */
async function prepareEdit(
  loaded: LoadedNotebook,
  edit: ServerNotebookCopy,
  authority: NotebookCommitMetadata['authority'],
  suppressionsInput: readonly NotebookSuppressionRecord[]
) {
  const { head, notebook, scopeSchemaText } = loaded;
  const { baseRevision, context, requestId, summary } = edit;
  const producer = context.actorRef;
  const headCommit = head.notebookCommit;
  const { seenFiles, headFiles } = await resolveEditBaseAsync(notebook, baseRevision, headCommit);
  assertTouchedPathsUnchanged(seenFiles, headFiles, Object.keys(edit.changes));
  const suppressions = indexActiveSuppressions('server-knowledge', suppressionsInput);
  const blocked = Object.entries(edit.changes)
    .filter(([path, content]) => suppressions.blocksWrite(path, content))
    .map(([path]) => path.slice(0, -'.md'.length));
  if (blocked.length > 0) throw suppressedPageConflictError(blocked);
  const sources = decodeSources(loaded, await notebook.readSourcePointersAsync(headCommit));
  const { changes, sourceReferences } = await checkNotebookEdit({
    ownerScope: SERVER_SCOPE,
    knowledgeBaseId: head.knowledgeBaseId,
    scopeSchemaText,
    baseFiles: headFiles,
    changes: edit.changes,
    sources,
    reviewState: 'delegated',
    editActor: producer,
    readableWork: null,
    suppressedPageIds: [...suppressions.suppressedPageIds],
  });
  if (
    producer.kind !== 'user' &&
    suppressions.requiresPersonForSourceRefs(expandSuppressionSourceRefs(sourceReferences, sources))
  ) {
    throw new NotebookError('review_required');
  }
  const semanticInput = { baseRevision, summary, changes: edit.changes, authority };
  const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
  const candidateRevision = await notebook.prepareAsync({
    baseRevision: headCommit,
    changes,
    metadata: {
      summary,
      changeRequest: { requestId, inputDigest },
      producer,
      authority,
      sourceReferences: [...sourceReferences],
      externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(
        notebook,
        headCommit,
        { actorRef: producer },
        headCommit !== baseRevision ? [baseRevision] : []
      ),
    },
  });
  return {
    commitBaseRevision: headCommit,
    changes,
    sourceReferences: [...sourceReferences],
    semanticInput,
    inputDigest,
    candidateRevision,
  };
}

/** Publishes an edit of the Knowledge Manager on the authority that the server gave in advance. */
export async function publishMaintainedServerNotebook(
  dataRoot: string,
  edit: ServerNotebookCopy,
  { assertCurrent, authority }: NotebookDelegation
): Promise<{ readonly notebookRevision: string }> {
  const { baseRevision, context, requestId, summary } = edit;
  const semanticInput = { baseRevision, summary, changes: edit.changes, authority };
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const scope = scopeOf(dataRoot, context);
    const loaded = await loadForWrite(scope, true);
    const { caller, client, options, target } = connect(scope);
    const earlier = await client.findReplay(
      target,
      ops.publish,
      {
        caller,
        requestId,
        actor: context.actorRef,
        commandName: 'knowledge.notebook.maintain',
        responseKind: 'knowledge_notebook_revision',
        authority,
        semanticInput,
      },
      options
    );
    if (earlier) {
      return { notebookRevision: earlier.value.notebookRevision };
    }
    const currentSuppressions = (await readRow(scope)).suppressions;
    const { commitBaseRevision, candidateRevision, inputDigest, sourceReferences } =
      await prepareEdit(loaded, edit, authority, currentSuppressions);
    assertCurrent();
    const admission = {
      ownerScope: SERVER_SCOPE,
      requestId,
      inputDigest,
      baseRevision: commitBaseRevision,
      candidateRevision,
      producer: context.actorRef,
      authority,
      sourceReferences,
    };
    return publish(
      dataRoot,
      context,
      loaded,
      admission,
      'knowledge.notebook.maintain',
      semanticInput,
      null
    );
  });
}

/** Keeps an edit of the Knowledge Manager for an administrator, who decides it exactly as it is. */
export async function proposeMaintainedServerNotebook(
  dataRoot: string,
  edit: ServerNotebookCopy
): Promise<{
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly candidateRevision: string;
}> {
  const { baseRevision, context, requestId, summary } = edit;
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const scope = scopeOf(dataRoot, context);
    const loaded = await loadForWrite(scope, true);
    const existingRow = await readRow(scope, edit.proposalId);
    const { proposalId, versionNumber } = resolveProposalDraftTarget({
      requestedProposalId: edit.proposalId,
      derivedProposalId: knowledgeProposalId(
        SERVER_SCOPE,
        loaded.head.knowledgeBaseId,
        context.actorRef,
        requestId
      ),
      existing: existingRow.proposal,
      knowledgeBaseId: loaded.head.knowledgeBaseId,
      kind: 'edit',
      actor: context.actorRef,
      requestId,
    });
    const semanticInput = {
      ...(edit.proposalId ? { proposalId: edit.proposalId } : {}),
      baseRevision,
      summary,
      changes: edit.changes,
      kind: 'edit' as const,
    };
    const { caller, client, options, target } = connect(scope);
    const earlier = await client.findReplay(
      target,
      ops.draftProposal,
      {
        caller,
        requestId,
        actor: context.actorRef,
        proposalId,
        versionNumber,
        baseRevision,
        kind: 'edit',
        requireHeadMatchesBase: true,
        semanticInput,
      },
      options
    );
    if (earlier) {
      return {
        proposalId: earlier.value.version.proposalId,
        versionNumber: earlier.value.version.versionNumber,
        candidateRevision: earlier.value.version.proposedRevision,
      };
    }
    const { commitBaseRevision, candidateRevision } = await prepareEdit(
      loaded,
      edit,
      {
        kind: 'proposal',
        proposalId,
      },
      existingRow.suppressions
    );
    if (
      (await loaded.notebook.changedPagePathsAsync(commitBaseRevision, candidateRevision))
        .length === 0
    ) {
      throw new OperationError(
        'invalid_request',
        'A Knowledge Proposal must change at least one page.',
        400
      );
    }
    await fileWorkerSyncTree(repositoryOf(dataRoot), context.signal);
    await context.recheckAdmission?.();
    const committed = await client.write(
      target,
      ops.draftProposal,
      {
        caller,
        requestId,
        actor: context.actorRef,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        proposalId,
        versionNumber,
        knowledgeBaseId: loaded.head.knowledgeBaseId,
        baseRevision: commitBaseRevision,
        proposedRevision: candidateRevision,
        kind: 'edit',
        requireHeadMatchesBase: true,
        semanticInput,
        summary: 'Server Knowledge Proposal drafted.',
      },
      options
    );
    if (!committed.replayed) {
      await loaded.notebook
        .syncProposalRefAsync({
          proposalId,
          versionNumber: committed.value.version.versionNumber,
          proposedRevision: candidateRevision,
        })
        .catch(() => undefined);
    }
    return {
      proposalId: committed.value.version.proposalId,
      versionNumber: committed.value.version.versionNumber,
      candidateRevision: committed.value.version.proposedRevision,
    };
  });
}

/** Reads an open Server Knowledge Proposal for revision onto the current head. */
export async function readServerProposalForRevisionAsync(
  scope: ServerKnowledgeScope,
  proposalId: string
): Promise<RevisingProposalContext> {
  const { loaded, proposal } = await loadProposal(scope, proposalId);
  if (
    proposal.status === 'accepted' ||
    proposal.status === 'rejected' ||
    proposal.status === 'reversed'
  ) {
    throw new OperationError(
      'conflict',
      'Cannot revise a Server Knowledge Proposal that is already decided.',
      409
    );
  }
  const version = proposal.latestVersion;
  const { paths, before, after, sourceReferences } = await readProposedVersionPages(
    loaded,
    version
  );
  const suppressions = indexActiveSuppressions(
    'server-knowledge',
    (await readRow(scope)).suppressions
  );
  if (
    findProposalSuppressedPageIds({
      suppressions,
      pageScopeId: pageScopeOf(SERVER_SCOPE, loaded.head.knowledgeBaseId),
      changedPaths: paths,
      afterFiles: after,
      sourceReferences,
    }).length > 0
  ) {
    throw new OperationError('not_found', 'Knowledge Proposal was not found.', 404);
  }
  const inspected = await loaded.notebook.inspectRevisionAsync(version.proposedRevision);
  const [visibleBefore, visibleAfter] = await Promise.all([
    filterVisibleProposalRevisionFilesAsync({
      revision: version.baseRevision,
      files: before,
      suppressions,
    }),
    filterVisibleProposalRevisionFilesAsync({
      revision: version.proposedRevision,
      files: after,
      suppressions,
    }),
  ]);
  return {
    proposalId: version.proposalId,
    versionNumber: version.versionNumber,
    baseRevision: version.baseRevision,
    candidateRevision: version.proposedRevision,
    summary: inspected.metadata.summary,
    externallyInfluenced: contextIsExternallyInfluenced(inspected.metadata),
    changedPaths: [...paths],
    changes: paths.map((path) => ({
      path,
      previousBase: visibleBefore[path] ?? null,
      proposed: visibleAfter[path] ?? null,
    })),
  };
}

/** Lists open Server Knowledge Proposals whose touched pages moved since their latest version's base. */
export async function listStaleOpenServerProposalsAsync(
  scope: ServerKnowledgeScope
): Promise<readonly { readonly proposalId: string; readonly versionNumber: number }[]> {
  const { caller, client, options, target } = connect(scope);
  let row: Awaited<ReturnType<typeof readRow>>;
  try {
    row = await client.read(target, ops.read, { caller, includeProposals: true }, options);
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open') return [];
    throw error;
  }
  if (!row.head) return [];
  const loaded = await openLoadedHead(scope.dataRoot, row.head);
  const suppressions = indexActiveSuppressions('server-knowledge', row.suppressions);
  return filterStaleOpenProposalsAsync(
    loaded.notebook,
    row.head.notebookCommit,
    row.proposals,
    suppressions
  );
}

/** What the run with this request id has left in the notebook. */
export async function readServerMaintenanceEffect(
  scope: ServerKnowledgeScope,
  requestId: string
): Promise<MaintenanceEffect> {
  const { caller, client, options, target } = connect(scope);
  let left: MaintenanceEffect;
  try {
    left = await client.read(target, ops.maintenanceEffect, { caller, requestId }, options);
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open') {
      left = { baseRevision: null, notebookRevision: null, proposalId: null, sourceId: null };
    } else {
      throw error;
    }
  }
  if (left.baseRevision) return left;
  const baseRevision = await client.read(
    coreTarget(scope.dataRoot),
    ops.coreMaintenanceBase,
    { caller, requestId },
    options
  );
  return { ...left, baseRevision };
}

/** Reads both texts of every page that a Proposal version changes directly from Git. */
async function readProposedVersionPages(
  { notebook }: LoadedNotebook,
  version: NotebookProposalVersionRecord
): Promise<{
  readonly paths: readonly string[];
  readonly before: Readonly<Record<string, string>>;
  readonly after: Readonly<Record<string, string>>;
  readonly sourceReferences: readonly string[];
}> {
  const { baseRevision, proposedRevision, proposalId } = version;
  const inspected = await notebook.inspectRevisionAsync(proposedRevision);
  if (
    inspected.parentRevision !== baseRevision ||
    inspected.metadata.authority.kind !== 'proposal' ||
    inspected.metadata.authority.proposalId !== proposalId
  ) {
    throw new NotebookError('recovery_required');
  }
  const paths = await notebook.changedPagePathsAsync(baseRevision, proposedRevision);
  if (paths.length === 0) {
    throw new NotebookError('recovery_required');
  }
  const textsAt = async (revision: string) => {
    const { entries } = await notebook.inspectRevisionAsync(revision);
    const there = paths.filter((path) => Object.hasOwn(entries, path));
    return notebook.readContentAsync(revision, there);
  };
  const [before, after] = [await textsAt(baseRevision), await textsAt(proposedRevision)];
  return {
    paths,
    before,
    after,
    sourceReferences: inspected.metadata.sourceReferences,
  };
}

/** Reads a Proposal with the notebook that it belongs to without creating the store. */
async function loadProposal(scope: ServerKnowledgeScope, proposalId: string) {
  const row = await readRow(scope, proposalId);
  if (!row.proposal) {
    throw new OperationError('not_found', 'Knowledge Proposal was not found.', 404);
  }
  const loaded = await loadReadOnly(scope);
  if (!loaded) throw new NotebookError('recovery_required');
  return { proposal: row.proposal, loaded };
}

function projectServerReview(
  proposal: NotebookProposalState,
  inspected: {
    readonly paths: readonly string[];
    readonly before: Readonly<Record<string, string>>;
    readonly after: Readonly<Record<string, string>>;
  },
  decision: {
    readonly decisionId: string;
    readonly versionNumber: number;
    readonly actorId: string;
    readonly requestId: string;
    readonly decision: 'accepted' | 'rejected' | 'deferred' | 'reversed';
    readonly decidedAt: string;
  }
): ServerKnowledgeReviewRecord {
  const version = proposal.versions.find((entry) => entry.versionNumber === decision.versionNumber);
  if (!version || decision.decision === 'reversed') {
    throw new NotebookError('recovery_required');
  }
  const changedPageIds = inspected.paths.map((path) => path.slice(0, -'.md'.length));
  const changes = Object.fromEntries(
    inspected.paths.map((path) => [path, inspected.after[path] ?? null])
  );
  const contentDigest = `sha256:${sha256CanonicalJson(changes)}`;
  const targetAbsentAtDecision =
    inspected.paths.length === 1 ? inspected.before[inspected.paths[0]!] === undefined : null;
  return {
    reviewId: decision.decisionId,
    proposalId: proposal.proposalId,
    versionNumber: version.versionNumber,
    ownerScope: SERVER_SCOPE,
    requestId: decision.requestId,
    decision: decision.decision,
    actor: {
      kind: 'user',
      id: decision.actorId,
    },
    baseRevision: version.baseRevision,
    candidateRevision: version.proposedRevision,
    changedPageIds,
    contentDigest,
    targetAbsentAtDecision,
    decidedAt: decision.decidedAt,
  };
}

/** Shows an administrator one Proposal, or both texts of one of its pages. */
export async function readServerProposal(
  scope: ServerKnowledgeScope,
  asked: {
    readonly proposalId: string;
    readonly path?: string | undefined;
    readonly offset: number;
  }
): Promise<ReadKnowledgeProposalResponse> {
  const { loaded, proposal } = await loadProposal(scope, asked.proposalId);
  const version = proposal.latestVersion;
  const { paths, before, after, sourceReferences } = await readProposedVersionPages(
    loaded,
    version
  );
  const suppressions = indexActiveSuppressions(
    'server-knowledge',
    (await readRow(scope)).suppressions
  );
  if (
    findProposalSuppressedPageIds({
      suppressions,
      pageScopeId: pageScopeOf(SERVER_SCOPE, loaded.head.knowledgeBaseId),
      changedPaths: paths,
      afterFiles: after,
      sourceReferences,
    }).length > 0
  ) {
    throw new OperationError('not_found', 'Knowledge Proposal was not found.', 404);
  }
  const previousVersionRow =
    version.versionNumber > 1
      ? proposal.versions.find((entry) => entry.versionNumber === version.versionNumber - 1)
      : undefined;
  const [visibleBefore, visibleAfter, previousBaseFiles] = await Promise.all([
    filterVisibleProposalRevisionFilesAsync({
      revision: version.baseRevision,
      files: before,
      suppressions,
    }),
    filterVisibleProposalRevisionFilesAsync({
      revision: version.proposedRevision,
      files: after,
      suppressions,
    }),
    previousVersionRow
      ? loaded.notebook.readContentAsync(previousVersionRow.baseRevision).then((files) =>
          filterVisibleProposalRevisionFilesAsync({
            revision: previousVersionRow.baseRevision,
            files,
            suppressions,
          })
        )
      : Promise.resolve(undefined),
  ]);
  return projectKnowledgeProposalPreview(
    {
      proposalId: version.proposalId,
      versionNumber: version.versionNumber,
      kind: proposal.kind,
      baseRevision: version.baseRevision,
      candidateRevision: version.proposedRevision,
      ...(previousVersionRow
        ? {
            previousVersion: {
              versionNumber: previousVersionRow.versionNumber,
              baseRevision: previousVersionRow.baseRevision,
              candidateRevision: previousVersionRow.proposedRevision,
            },
          }
        : {}),
      paths: [...paths],
    },
    visibleBefore,
    visibleAfter,
    asked,
    previousBaseFiles
  );
}

/** Records the decision of an administrator about one Proposal. */
export async function decideServerProposal(
  dataRoot: string,
  decision: {
    readonly proposalId: string;
    readonly requestId: string;
    readonly candidateRevision: string;
    readonly decision: 'accepted' | 'rejected' | 'deferred';
  },
  context: AdmittedOperationContext
): Promise<{
  readonly review: ServerKnowledgeReviewRecord;
  readonly notebookRevision: string | null;
}> {
  const actor = decidingHumanActor(context);
  const { signal } = context;
  const scope = scopeOf(dataRoot, context);
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const { caller, client, options, target } = connect(scope);
    const existingRow = await readRow(scope, decision.proposalId);
    const matchedVersion = existingRow.proposal?.versions.find(
      (entry) => entry.proposedRevision === decision.candidateRevision
    );
    const inspectedVersion = matchedVersion ?? existingRow.proposal?.latestVersion;
    const versionNumber = inspectedVersion?.versionNumber ?? 1;
    const semanticInput = {
      proposalId: decision.proposalId,
      versionNumber,
      candidateRevision: decision.candidateRevision,
      decision: decision.decision,
    };
    const baseCommand = {
      caller,
      requestId: decision.requestId,
      actor,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      proposalId: decision.proposalId,
      versionNumber,
      baseRevision: inspectedVersion?.baseRevision ?? decision.candidateRevision,
      proposedRevision: decision.candidateRevision,
      decision: decision.decision,
      semanticInput,
    };
    // Check replay before lookup so a reused request id with different meaning gets 409 immediately.
    const earlier = await client
      .findReplay(target, ops.decideProposal, baseCommand, options)
      .catch((error: unknown) => {
        if (error instanceof ControlStoreWorkerError && error.code === 'not-open') return null;
        throw error;
      });
    if (earlier) {
      const loaded = await loadReadOnly(scope);
      if (!loaded) throw new NotebookError('recovery_required');
      const decidedVersion = earlier.value.proposalState.versions.find(
        (entry) => entry.versionNumber === earlier.value.decision.versionNumber
      );
      if (!decidedVersion) throw new NotebookError('recovery_required');
      const inspected = await readProposedVersionPages(loaded, decidedVersion);
      const review = projectServerReview(
        earlier.value.proposalState,
        inspected,
        earlier.value.decision
      );
      return {
        review,
        notebookRevision: earlier.value.decision.publishedRevision,
      };
    }

    const { loaded, proposal } = await loadProposal(scope, decision.proposalId);
    const targetVersion = proposal.versions.find(
      (entry) => entry.proposedRevision === decision.candidateRevision
    );
    if (!targetVersion || targetVersion.versionNumber !== proposal.latestVersion.versionNumber) {
      throw new NotebookError('conflict');
    }

    const inspected = await readProposedVersionPages(loaded, targetVersion);
    const suppressions = indexActiveSuppressions('server-knowledge', existingRow.suppressions);
    if (decision.decision !== 'rejected') {
      const blockedIds = findProposalSuppressedPageIds({
        suppressions,
        pageScopeId: pageScopeOf(SERVER_SCOPE, loaded.head.knowledgeBaseId),
        changedPaths: inspected.paths,
        afterFiles: inspected.after,
        sourceReferences: inspected.sourceReferences,
      });
      if (blockedIds.length > 0) throw suppressedPageConflictError(blockedIds);
    }
    let expectedHeadRevision = targetVersion.baseRevision;
    let publishedRevision = targetVersion.proposedRevision;
    let decidedRevision: string | undefined;
    if (decision.decision === 'accepted') {
      const headCommit = loaded.head.notebookCommit;
      const versionBase = targetVersion.baseRevision;
      const versionCandidate = targetVersion.proposedRevision;
      expectedHeadRevision = headCommit;
      if (headCommit === versionBase) {
        await loaded.notebook.verifyCandidateForPublishAsync({
          baseRevision: versionBase,
          candidateRevision: versionCandidate,
        });
        publishedRevision = versionCandidate;
      } else {
        const headFiles = await loaded.notebook.readContentAsync(headCommit);
        const { patch, files: rebasedFiles } = rebaseProposalChangesOntoHead({
          seenFiles: inspected.before,
          headFiles,
          candidateFiles: inspected.after,
          changedPaths: inspected.paths,
        });
        const rawSources = await loaded.notebook.readSourcePointersAsync(headCommit);
        const sources = decodeSources(loaded, rawSources);
        const registeredSources = new Map(
          [...sources].map(([id, { source }]) => [id, source.contentDigest])
        );
        const pageScopeId = pageScopeOf(SERVER_SCOPE, loaded.head.knowledgeBaseId);
        const referencesByPage = new Map<string, readonly string[]>();
        for (const path of inspected.paths) {
          const text = rebasedFiles[path];
          if (text !== undefined) {
            referencesByPage.set(path.slice(0, -'.md'.length), extractPageSourceRefs(path, text));
          }
        }
        const refCheck = await resolveReferenceChecks({
          ownerScope: SERVER_SCOPE,
          pageScopeId,
          filesForPins: rebasedFiles,
          readableSources: registeredSources,
          referencesByPage,
          readableWork: null,
        });
        if (refCheck.invalidReferences.length > 0) {
          throw headCheckFailedError(
            'Proposal cannot be published on the current notebook revision because a referenced source is no longer available.'
          );
        }
        const validation = await validateNotebookOffMain(
          {
            ownerScope: SERVER_SCOPE,
            pageScopeId,
            baseFiles: headFiles,
            candidateFiles: rebasedFiles,
            scopeSchemaText: loaded.scopeSchemaText,
            registeredSources,
            resolvedReferences: refCheck.resolvedReferences,
            suppressedPageIds: [...suppressions.suppressedPageIds],
          },
          signal
        );
        if (validation.errors.length > 0) {
          const codes = [...new Set(validation.errors.map(({ code }) => code))];
          throw headCheckFailedError(
            `Proposal cannot be published on the current notebook revision: ${codes.join(', ')}.`
          );
        }
        const versionMeta = (await loaded.notebook.inspectRevisionAsync(versionCandidate)).metadata;
        const externallyInfluenced = await resolveInheritedNotebookInfluenceAsync(
          loaded.notebook,
          headCommit,
          { actorRef: targetVersion.actor },
          [versionCandidate]
        );
        publishedRevision = await loaded.notebook.prepareAsync({
          baseRevision: headCommit,
          changes: patch,
          metadata: {
            summary: versionMeta.summary,
            changeRequest: {
              requestId: decision.requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
            },
            producer: targetVersion.actor,
            authority: { kind: 'proposal', proposalId: decision.proposalId },
            decidedRevision: versionCandidate,
            sourceReferences: [...inspected.sourceReferences],
            externallyInfluenced,
          },
        });
        await loaded.notebook.verifyCandidateForPublishAsync({
          baseRevision: headCommit,
          candidateRevision: publishedRevision,
        });
        decidedRevision = versionCandidate;
      }
      await fileWorkerSyncTree(repositoryOf(dataRoot), signal);
    }

    const committed = await client.write(
      target,
      ops.decideProposal,
      {
        ...baseCommand,
        ...(decision.decision === 'accepted'
          ? {
              expectedHeadRevision,
              publishedRevision,
              ...(decidedRevision ? { decidedRevision } : {}),
              sourceReferences: [...inspected.sourceReferences],
            }
          : {}),
      },
      options
    );
    if (
      !committed.replayed &&
      committed.value.decision.decision === 'accepted' &&
      committed.value.head
    ) {
      await followHead(dataRoot, committed.value.head.notebookCommit);
    }
    const review = projectServerReview(
      committed.value.proposalState,
      inspected,
      committed.value.decision
    );
    return {
      review,
      notebookRevision: committed.value.decision.publishedRevision,
    };
  });
}

/**
 * Masks one Server Knowledge page (live or history-only) after `cascade_confirmation_required`
 * confirmation, removing the page and stripping links from `index.md` and `log.md` in one commit.
 */
export async function maskServerNotebookPageAsync(
  dataRoot: string,
  input: {
    readonly requestId: string;
    readonly pageId: string;
    readonly baseRevision: string;
    readonly reason: string;
    readonly confirmationDigest?: string | undefined;
  },
  context: AdmittedOperationContext
): Promise<{
  readonly notebookRevision: string;
  readonly suppression: NotebookSuppressionRecord;
}> {
  const actor = decidingHumanActor(context);
  const reason = assertValidMaskReason(input.reason);
  const pagePath = `${input.pageId}.md`;
  if (isNavigationFile(pagePath)) {
    throw new OperationError('invalid_request', 'Navigation pages cannot be masked.', 400);
  }
  validateNotebookFiles({ [pagePath]: '' }, true);

  const scope = scopeOf(dataRoot, context);
  const semanticInput = {
    pageId: input.pageId,
    baseRevision: input.baseRevision,
    reason,
    confirmationDigest: input.confirmationDigest ?? null,
  };

  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const { caller, client, options, target } = connect(scope);
    const existingRow = await readRow(scope);
    if (!existingRow.head) {
      throw new OperationError('not_found', 'Server Knowledge notebook is not initialized.', 404);
    }
    const loaded = await openLoadedHead(dataRoot, existingRow.head);

    const result = await suppressNotebookPageAsync({
      scopeKind: 'server-knowledge',
      action: 'knowledge.server.mask',
      pageId: input.pageId,
      baseRevision: input.baseRevision,
      requestId: input.requestId,
      actor,
      confirmationDigest: input.confirmationDigest,
      reason,
      semanticInput,
      head: loaded.head,
      notebook: loaded.notebook,
      repoPath: repositoryOf(dataRoot),
      pageScopeId: pageScopeOf(SERVER_SCOPE, loaded.head.knowledgeBaseId),
      activeSuppressions: existingRow.suppressions,
      commitSummary: 'Mask Server Knowledge page',
      notFoundMessage: 'Server Knowledge page not found.',
      alreadySuppressedMessage: 'Server Knowledge page is already masked.',
      signal: scope.signal,
      findReplay: () =>
        client
          .findReplay(
            target,
            ops.suppressPages,
            {
              caller,
              requestId: input.requestId,
              actor,
              reason,
              semanticInput,
            },
            options
          )
          .catch((error: unknown) => {
            if (error instanceof ControlStoreWorkerError && error.code === 'not-open') return null;
            throw error;
          }),
      extractSourceReferences: async (path, content, revision) => {
        const rawRefs = extractPageSourceRefs(path, content);
        if (rawRefs.length === 0) return [];
        const sources = decodeSources(
          loaded,
          await loaded.notebook.readSourcePointersAsync(revision)
        );
        return expandSuppressionSourceRefs(rawRefs, sources);
      },
      commit: ({ expectedHead, nextHead, responseId, pages }) =>
        client.write(
          target,
          ops.suppressPages,
          {
            caller,
            requestId: input.requestId,
            actor,
            ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
            expectedHead,
            nextHead,
            responseId,
            pages,
            reason,
            semanticInput,
          },
          options
        ),
      syncPublishedRef: (commit) => followHead(dataRoot, commit),
    });

    return {
      notebookRevision: result.notebookRevision,
      suppression: result.suppression,
    };
  });
}

/** Lifts one or more active Server Knowledge masks atomically without restoring page files. */
export async function unmaskServerNotebookPagesAsync(
  dataRoot: string,
  input: {
    readonly requestId: string;
    readonly pageIds: readonly string[];
  },
  context: AdmittedOperationContext
): Promise<{
  readonly lifted: readonly NotebookSuppressionRecord[];
}> {
  const actor = decidingHumanActor(context);
  const scope = scopeOf(dataRoot, context);
  const semanticInput = {
    pageIds: [...input.pageIds].sort(compareCodeUnits),
  };
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const { caller, client, options, target } = connect(scope);
    const existingRow = await readRow(scope);
    if (!existingRow.head) {
      throw new OperationError('not_found', 'Server Knowledge notebook is not initialized.', 404);
    }
    const committed = await client.write(
      target,
      ops.liftSuppressions,
      {
        caller,
        requestId: input.requestId,
        actor,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        pageIds: [...input.pageIds],
        semanticInput,
      },
      options
    );
    return { lifted: committed.value.lifted };
  });
}

/** Lists active (or all) Server Knowledge masks without creating a store on unused deployments. */
export async function listServerNotebookMasksAsync(
  dataRoot: string,
  input: {
    readonly includeLifted?: boolean | undefined;
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
  },
  context: AdmittedOperationContext
): Promise<{
  readonly masks: ReturnType<typeof paginateNotebookMasks>['masks'];
  readonly nextCursor: string | null;
}> {
  const scope = scopeOf(dataRoot, context);
  const { caller, client, options, target } = connect(scope);
  const includeLifted = input.includeLifted === true;
  let records: readonly NotebookSuppressionRecord[] = [];
  try {
    const res = await client.read(
      target,
      ops.read,
      { caller, includeAllSuppressions: includeLifted },
      options
    );
    records = res.suppressions;
  } catch (error) {
    if (!(error instanceof ControlStoreWorkerError && error.code === 'not-open')) {
      throw error;
    }
  }
  return paginateNotebookMasks(records, {
    scopeKey: 'server-knowledge',
    includeLifted,
    limit: input.limit,
    cursor: input.cursor,
  });
}

/**
 * Restores selected pages from an earlier Server Knowledge revision after unmasking or deletion,
 * preserving the current head's `schema/scope-schema.yaml` (`A-KNW-29`) and refusing masked pages.
 */
export async function restoreServerNotebookPagesAsync(
  dataRoot: string,
  input: {
    readonly requestId: string;
    readonly baseRevision: string;
    readonly fromRevision: string;
    readonly pageIds: readonly string[];
    readonly summary: string;
    readonly confirmRemoval?: boolean | undefined;
  },
  context: AdmittedOperationContext
): Promise<{
  readonly outcome: 'published';
  readonly ownerScope: typeof SERVER_SCOPE;
  readonly baseRevision: string;
  readonly notebookRevision: string;
  readonly changedPageIds: readonly string[];
  readonly receiptRef: {
    readonly operation: 'knowledge.notebook.restore';
    readonly requestId: string;
    readonly ownerScope: typeof SERVER_SCOPE;
  };
}> {
  const actor = decidingHumanActor(context);
  const scope = scopeOf(dataRoot, context);
  const commandName = 'knowledge.notebook.restore' as const;
  const authority: NotebookCommitMetadata['authority'] = {
    kind: 'direct',
    instructionReference: `${commandName}:${input.requestId}`,
  };
  const semanticInput = {
    baseRevision: input.baseRevision,
    fromRevision: input.fromRevision,
    pageIds: [...input.pageIds],
    summary: input.summary,
    confirmRemoval: input.confirmRemoval ?? false,
  };

  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const { caller, client, options, target } = connect(scope);
    const existingRow = await readRow(scope);
    if (!existingRow.head) {
      throw new OperationError('not_found', 'Server Knowledge notebook is not initialized.', 404);
    }
    const loaded = await openLoadedHead(dataRoot, existingRow.head);

    const replay = await client
      .findReplay(
        target,
        ops.publish,
        {
          caller,
          requestId: input.requestId,
          actor,
          commandName,
          responseKind: 'knowledge_notebook_revision',
          authority,
          semanticInput,
        },
        options
      )
      .catch((error: unknown) => {
        if (error instanceof ControlStoreWorkerError && error.code === 'not-open') return null;
        throw error;
      });
    if (replay) {
      const before = await loaded.notebook.readContentAsync(
        replay.value.baseRevision ?? input.baseRevision
      );
      const after = await loaded.notebook.readContentAsync(replay.value.notebookRevision);
      const changedPageIds = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter((path) => !path.startsWith('@sources/') && before[path] !== after[path])
        .map((path) => path.slice(0, -'.md'.length))
        .sort(compareCodeUnits);
      return {
        outcome: 'published',
        ownerScope: SERVER_SCOPE,
        baseRevision: replay.value.baseRevision ?? input.baseRevision,
        notebookRevision: replay.value.notebookRevision,
        changedPageIds,
        receiptRef: {
          operation: commandName,
          requestId: input.requestId,
          ownerScope: SERVER_SCOPE,
        },
      };
    }

    const headCommit = loaded.head.notebookCommit;
    const { seenFiles: baseFiles, headFiles } = await resolveEditBaseAsync(
      loaded.notebook,
      input.baseRevision,
      headCommit
    );
    await loaded.notebook.assertPublishedAncestryAsync(input.fromRevision);
    assertTouchedPathsUnchanged(
      baseFiles,
      headFiles,
      input.pageIds.map((id) => `${id}.md`)
    );

    const [fromFiles, rawSources] = await Promise.all([
      loaded.notebook.readContentAsync(input.fromRevision),
      loaded.notebook.readSourcePointersAsync(headCommit),
    ]);
    const suppressions = indexActiveSuppressions('server-knowledge', existingRow.suppressions);
    const blockedIds = input.pageIds.filter((id) => {
      const path = `${id}.md`;
      return suppressions.blocksWrite(path, fromFiles[path] ?? null);
    });
    if (blockedIds.length > 0) {
      throw suppressedPageConflictError(blockedIds);
    }

    const changes: Record<string, string | null> = Object.create(null);
    let removesPage = false;
    for (const id of input.pageIds) {
      const path = `${id}.md`;
      if (!Object.hasOwn(baseFiles, path) && !Object.hasOwn(fromFiles, path)) {
        throw new OperationError('not_found', 'Server Knowledge page is unavailable.', 404);
      }
      const targetText = fromFiles[path];
      if (targetText === undefined) {
        removesPage = true;
        changes[path] = null;
      } else {
        changes[path] = attributedNotebookPageBytes(
          path,
          targetText,
          SERVER_SCOPE,
          'user-authored'
        );
      }
    }
    if (removesPage && input.confirmRemoval !== true) {
      throw new OperationError(
        'invalid_request',
        'Restoring a revision that removes a page requires confirmRemoval: true.',
        400
      );
    }

    const sources = decodeSources(loaded, rawSources);
    const checked = await checkNotebookEdit({
      ownerScope: SERVER_SCOPE,
      knowledgeBaseId: loaded.head.knowledgeBaseId,
      scopeSchemaText: loaded.scopeSchemaText,
      baseFiles: headFiles,
      changes,
      sources,
      reviewState: 'user-authored',
      readableWork: async () => ({ turnIds: [], itemIds: [] }),
      suppressedPageIds: [...suppressions.suppressedPageIds],
    });
    const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision: headCommit,
      changes: checked.changes,
      metadata: {
        summary: input.summary,
        changeRequest: { requestId: input.requestId, inputDigest },
        producer: actor,
        authority,
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await loaded.notebook.verifyCandidateForPublishAsync({
      baseRevision: headCommit,
      candidateRevision,
    });
    await fileWorkerSyncTree(repositoryOf(dataRoot), scope.signal);

    const resource = `knowledge-notebook:${candidateRevision}`;
    const admission: KnowledgeNotebookAdmission = {
      ownerScope: SERVER_SCOPE,
      requestId: input.requestId,
      inputDigest,
      baseRevision: headCommit,
      candidateRevision,
      producer: actor,
      authority,
      sourceReferences: [],
    };
    const audits = (['knowledge.notebook.admit', commandName] as const).map((action) =>
      prepareAuditEvent({
        auditEventId: notebookAuditEventId({
          ownerScope: SERVER_SCOPE,
          action,
          resource,
          actor,
          requestId: input.requestId,
        }),
        workspaceId: null,
        requestId: input.requestId,
        actor,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        category: 'knowledge',
        action,
        resource,
        outcome: 'succeeded',
        notebookAdmission: admission,
        summary: `${commandName} committed.`,
      })
    );

    const committed = await client.write(
      target,
      ops.publish,
      {
        caller,
        requestId: input.requestId,
        actor,
        commandName,
        responseKind: 'knowledge_notebook_revision',
        responseId: candidateRevision,
        committedRevision: candidateRevision,
        authority,
        expectedHead: loaded.head,
        nextHead: {
          knowledgeBaseId: loaded.head.knowledgeBaseId,
          notebookCommit: candidateRevision,
        },
        semanticInput,
        audits,
      },
      options
    );
    if (!committed.replayed) {
      await followHead(dataRoot, committed.value.head.notebookCommit);
    }
    const after = await loaded.notebook.readContentAsync(committed.value.notebookRevision);
    const changedPageIds = [...new Set([...Object.keys(headFiles), ...Object.keys(after)])]
      .filter((path) => !path.startsWith('@sources/') && headFiles[path] !== after[path])
      .map((path) => path.slice(0, -'.md'.length))
      .sort(compareCodeUnits);
    return {
      outcome: 'published',
      ownerScope: SERVER_SCOPE,
      baseRevision: committed.value.baseRevision ?? headCommit,
      notebookRevision: committed.value.notebookRevision,
      changedPageIds,
      receiptRef: {
        operation: commandName,
        requestId: input.requestId,
        ownerScope: SERVER_SCOPE,
      },
    };
  });
}

/**
 * Projects pending and deferred Server Knowledge Proposals into unified Human Attention rows for a
 * deployment administrator's personal Workspace without creating or failing on an unused/held store.
 */
export async function listServerKnowledgeAttentionRowsAsync(
  dataRoot: string,
  workspaceId: string,
  context: AdmittedOperationContext
): Promise<HumanAttentionRow[]> {
  if (context.caller.kind !== 'core' && !context.caller.isDeploymentAdministrator) return [];
  const { caller, client, options, target } = connect({
    dataRoot,
    caller: context.caller,
    signal: context.signal,
  });
  let listed: NotebookReadOutput;
  try {
    listed = await client.read(target, ops.read, { caller, includeProposals: true }, options);
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open') return [];
    if (isExternalNotebookStoreDamaged(error)) {
      logRedactedErrorCause('server_knowledge_unavailable_for_attention', error, { workspaceId });
      return [];
    }
    throw error;
  }
  if (!listed.head) return [];
  const notebook = new KnowledgeNotebook({
    repositoryPath: repositoryOf(dataRoot),
    selectedRevision: listed.head.notebookCommit,
  });
  return buildProposalAttentionRows({
    ownerScope: SERVER_SCOPE,
    workspaceId,
    idPrefix: 'server-knowledge-proposal',
    label: 'Server Knowledge',
    suppressionKind: 'server-knowledge',
    notebook,
    knowledgeBaseId: listed.head.knowledgeBaseId,
    proposals: listed.proposals,
    damagedProposalIds: listed.damagedProposalIds,
    suppressions: listed.suppressions,
    maySeeDamaged: async () => true,
  });
}
