import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { ReadKnowledgeProposalResponse } from '@openkit/app-api-schemas';
import {
  allocateEntityId,
  compareCodeUnits,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { findDefaultKnowledgeBaseIdAsync } from '../config/knowledge-base.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { HistoryScope } from '../runtime/work-history.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerReadText,
  fileWorkerSyncTree,
  fileWorkerWriteAtomic,
} from '../storage/file-worker-client.js';
import { serverKnowledgeRoot } from '../storage/fs-layout.js';
import { coreTarget } from '../storage/workspace-target.js';
import type { MaintenanceEffect } from '../storage-operations/knowledge.js';
import { serverKnowledgeStorageOperations } from '../storage-operations/server-knowledge.js';
import type { NotebookCopy } from './knowledge-maintenance.js';
import { deriveKnowledgeSourceId, knowledgeProposalId } from './knowledge-records.js';
import {
  DEFAULT_NOTEBOOK_INDEX,
  KnowledgeNotebook,
  type NotebookCommitMetadata,
  NotebookError,
} from './notebook.js';
import { checkNotebookEdit } from './notebook-edit.js';
import { withNotebookGate } from './notebook-gate.js';
import { type NotebookPages, openNotebook, readStoredNotebook } from './notebook-pages.js';
import { createDefaultScopeKnowledgeSchemaText, parseScopeKnowledgeSchema } from './okf.js';
import { projectKnowledgeProposalPreview } from './proposal-preview.js';
import {
  SERVER_SCOPE,
  type ServerKnowledgeHead,
  type ServerKnowledgeProposal,
  type ServerKnowledgeReviewRecord,
} from './server-knowledge-records.js';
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
 * The Core database holds the published head and the Proposals. The Git repository and the originals
 * of Sources are files, and they are complete before the database names them.
 */

/** Who reads the server notebook. The Core database admits deployment administrators only. */
export type ServerKnowledgeScope = Pick<HistoryScope, 'dataRoot' | 'caller' | 'signal'>;

const { ops } = serverKnowledgeStorageOperations;

const repositoryOf = (dataRoot: string) => join(serverKnowledgeRoot(dataRoot), 'notebook.git');
const schemaPathOf = (dataRoot: string) =>
  join(serverKnowledgeRoot(dataRoot), 'schema', 'scope-schema.yaml');
const digestOf = (text: string) => `sha256:${sha256Hex(text)}`;

const connect = ({ caller, dataRoot, signal }: ServerKnowledgeScope) => ({
  client: getCoreStorageClient(dataRoot),
  target: coreTarget(dataRoot),
  caller,
  options: { signal },
});

/** The notebook with its head, as it is published now. */
interface LoadedNotebook {
  readonly head: ServerKnowledgeHead;
  readonly notebook: KnowledgeNotebook;
  readonly scopeSchemaText: string;
}

async function readScopeSchema({ dataRoot, signal }: ServerKnowledgeScope): Promise<string> {
  const { text } = await fileWorkerReadText(schemaPathOf(dataRoot), { optional: true, signal });
  if (text === null || !parseScopeKnowledgeSchema(text).ok)
    throw new NotebookError('recovery_required');
  return text;
}

/** Stores the first head: for a new notebook, or for the one that an earlier release has published. */
async function start(scope: ServerKnowledgeScope): Promise<ServerKnowledgeHead> {
  const { dataRoot, signal } = scope;
  const { caller, client, options, target } = connect(scope);
  const repositoryPath = repositoryOf(dataRoot);
  const known = await findDefaultKnowledgeBaseIdAsync({ dataRoot, scope: SERVER_SCOPE });
  const existing = new KnowledgeNotebook({ repositoryPath });
  if (!(await existing.isUnfinishedStart())) {
    if (!known) throw new NotebookError('recovery_required');
    const publishedEarlier = await existing.publishedRevisionAsync().catch((cause: unknown) => {
      throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
    });
    const scopeSchemaDigest = digestOf(await readScopeSchema(scope));
    const input = {
      caller,
      knowledgeBaseId: known,
      scopeSchemaDigest,
      first: { publishedEarlier },
    };
    return (await client.write(target, ops.start, input, options)).value;
  }
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());
  await fileWorkerWriteAtomic(schemaPathOf(dataRoot), scopeSchemaText, { signal });
  const requestId = randomUUID();
  const files = { 'index.md': DEFAULT_NOTEBOOK_INDEX };
  const facts = {
    producer: { kind: 'system' as const, id: 'notebook-initializer', responsibleUserId: null },
    authority: {
      kind: 'direct' as const,
      instructionReference: `knowledge.notebook.initialize:${requestId}`,
    },
    sourceReferences: [],
  };
  const inputDigest = `sha256:${sha256CanonicalJson({ ownerScope: SERVER_SCOPE, files })}`;
  const candidateRevision = await existing.prepareInitialRevision(
    {
      files,
      scopeSchemaText,
      metadata: {
        ...facts,
        summary: 'Initialize server notebook',
        changeRequest: { requestId, inputDigest },
        externallyInfluenced: false,
      },
    },
    'async'
  );
  await fileWorkerSyncTree(serverKnowledgeRoot(dataRoot), signal);
  const { value } = await client.write(
    target,
    ops.start,
    {
      caller,
      knowledgeBaseId: known ?? allocateEntityId('kb'),
      scopeSchemaDigest: digestOf(scopeSchemaText),
      first: {
        admission: {
          ...facts,
          ownerScope: SERVER_SCOPE,
          requestId,
          inputDigest,
          baseRevision: null,
          candidateRevision,
        },
      },
    },
    options
  );
  await followHead(dataRoot, value.notebookCommit);
  return value;
}

const readRow = async (scope: ServerKnowledgeScope, proposalId?: string) => {
  const { caller, client, options, target } = connect(scope);
  return client.read(target, ops.read, { caller, ...(proposalId ? { proposalId } : {}) }, options);
};

/** Loads the notebook. The first use of a server creates an empty one. */
async function load(scope: ServerKnowledgeScope, isInGate = false): Promise<LoadedNotebook> {
  const { dataRoot } = scope;
  const current = async () => (await readRow(scope)).head;
  const first = async () => (await current()) ?? (await start(scope));
  const head =
    (await current()) ??
    (isInGate ? await first() : await withNotebookGate(dataRoot, SERVER_SCOPE, first));
  const notebook = new KnowledgeNotebook({
    repositoryPath: repositoryOf(dataRoot),
    selectedRevision: head.notebookCommit,
  });
  const scopeSchemaText = await notebook.readScopeSchemaAsync(head.notebookCommit);
  if (
    !parseScopeKnowledgeSchema(scopeSchemaText).ok ||
    digestOf(scopeSchemaText) !== head.scopeSchemaDigest
  )
    throw new NotebookError('recovery_required');
  return { head, notebook, scopeSchemaText };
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

/** The revision that a request of the maintenance starts from. */
export const readServerNotebookRevision = async (scope: ServerKnowledgeScope): Promise<string> =>
  (await load(scope)).head.notebookCommit;

/** Reads the current notebook of the server for one answer. */
export async function readServerNotebookPages(scope: ServerKnowledgeScope): Promise<NotebookPages> {
  const { dataRoot, signal } = scope;
  const loaded = await load(scope);
  const { head, notebook, scopeSchemaText } = loaded;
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
  // The revision and the schema decide everything, so an unchanged head needs no second read.
  const open = (): NotebookPages =>
    openNotebook(
      stored,
      { threadIds: [], turnIds: [], itemIds: [] },
      () => true,
      async () => {
        const now = (await readRow(scope)).head;
        const isSame =
          now?.notebookCommit === head.notebookCommit &&
          now.scopeSchemaDigest === head.scopeSchemaDigest;
        return isSame ? open() : readServerNotebookPages(scope);
      }
    );
  return open();
}

const scopeOf = (
  dataRoot: string,
  { caller, signal }: Pick<AdmittedOperationContext, 'caller' | 'signal'>
): ServerKnowledgeScope => ({ dataRoot, caller, signal });

/** Publishes a finished commit, together with the evidence for it. */
async function publish(
  dataRoot: string,
  context: AdmittedOperationContext,
  { notebook }: LoadedNotebook,
  admission: KnowledgeNotebookAdmission & { readonly baseRevision: string },
  sourceId: string | null
): Promise<{ readonly notebookRevision: string }> {
  const { baseRevision, candidateRevision } = admission;
  await notebook.verifyCandidateForPublishAsync({ baseRevision, candidateRevision });
  await fileWorkerSyncTree(serverKnowledgeRoot(dataRoot), context.signal);
  const { caller, client, options, target } = connect(scopeOf(dataRoot, context));
  const { value } = await client.write(
    target,
    ops.publish,
    { caller, admission, sourceId },
    options
  );
  await followHead(dataRoot, value.notebookRevision);
  return value;
}

/** Keeps information that an administrator gives to the server as a Source. */
export async function keepServerSource(
  dataRoot: string,
  given: { readonly requestId: string; readonly title: string; readonly content: string },
  context: AdmittedOperationContext
): Promise<{ readonly id: string; readonly contentDigest: string }> {
  const { requestId, title, content } = given;
  const { actorRef: producer, signal } = context;
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const loaded = await load(scopeOf(dataRoot, context), true);
    const { head, notebook, scopeSchemaText } = loaded;
    const baseRevision = head.notebookCommit;
    const id = deriveKnowledgeSourceId('server', requestId);
    const bytes = Buffer.from(content, 'utf8');
    const contentDigest = digestOf(content);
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
        captureChannel: 'knowledge.source.register',
      },
    });
    const authority = {
      kind: 'direct' as const,
      instructionReference: `knowledge.source.register:${requestId}`,
    };
    const inputDigest = `sha256:${sha256CanonicalJson({ ownerScope: SERVER_SCOPE, title, contentDigest })}`;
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
    await publish(dataRoot, context, loaded, admission, id);
    return { id, contentDigest };
  });
}

/** Checks an edit of the Knowledge Manager and makes a commit of it. Nothing refers to it yet. */
async function prepareEdit(
  loaded: LoadedNotebook,
  edit: NotebookCopy,
  authority: NotebookCommitMetadata['authority']
) {
  const { head, notebook, scopeSchemaText } = loaded;
  const { baseRevision, context, requestId, summary } = edit;
  const producer = context.actorRef;
  if (head.notebookCommit !== baseRevision)
    throw new NotebookError('conflict', head.notebookCommit);
  const { changes, sourceReferences } = await checkNotebookEdit({
    ownerScope: SERVER_SCOPE,
    knowledgeBaseId: head.knowledgeBaseId,
    scopeSchemaText,
    baseFiles: await notebook.readContentAsync(baseRevision),
    changes: edit.changes,
    sources: decodeSources(loaded, await notebook.readSourcePointersAsync(baseRevision)),
    reviewState: 'delegated',
    editActor: producer,
    readableWork: null,
  });
  const inputDigest = `sha256:${sha256CanonicalJson({ baseRevision, summary, changes: edit.changes, authority })}`;
  const candidateRevision = await notebook.prepareAsync({
    baseRevision,
    changes,
    metadata: {
      summary,
      changeRequest: { requestId, inputDigest },
      producer,
      authority,
      sourceReferences: [...sourceReferences],
      externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(notebook, baseRevision, {
        actorRef: producer,
      }),
    },
  });
  return { changes, sourceReferences: [...sourceReferences], inputDigest, candidateRevision };
}

/** Publishes an edit of the Knowledge Manager on the authority that the server gave in advance. */
export async function publishMaintainedServerNotebook(
  dataRoot: string,
  edit: NotebookCopy,
  { assertCurrent, authority }: NotebookDelegation
): Promise<{ readonly notebookRevision: string }> {
  const { baseRevision, context, requestId } = edit;
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const loaded = await load(scopeOf(dataRoot, context), true);
    const { candidateRevision, inputDigest, sourceReferences } = await prepareEdit(
      loaded,
      edit,
      authority
    );
    assertCurrent();
    const admission = {
      ownerScope: SERVER_SCOPE,
      requestId,
      inputDigest,
      baseRevision,
      candidateRevision,
      producer: context.actorRef,
      authority,
      sourceReferences,
    };
    return publish(dataRoot, context, loaded, admission, null);
  });
}

/** Identifies the changed pages of a Proposal by their complete text. */
const contentDigestOf = (changes: Readonly<Record<string, string | null>>): string =>
  `sha256:${sha256CanonicalJson(changes)}`;

/** Keeps an edit of the Knowledge Manager for an administrator, who decides it exactly as it is. */
export async function proposeMaintainedServerNotebook(
  dataRoot: string,
  edit: NotebookCopy
): Promise<{ readonly proposalId: string; readonly candidateRevision: string }> {
  const { baseRevision, context, requestId, summary } = edit;
  const proposalId = knowledgeProposalId(SERVER_SCOPE, requestId);
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const scope = scopeOf(dataRoot, context);
    const loaded = await load(scope, true);
    const { candidateRevision, changes, sourceReferences } = await prepareEdit(loaded, edit, {
      kind: 'proposal',
      proposalId,
    });
    await loaded.notebook.retainCandidateAsync({ proposalId, candidateRevision });
    await fileWorkerSyncTree(serverKnowledgeRoot(dataRoot), context.signal);
    const { caller, client, options, target } = connect(scope);
    const record = {
      proposalId,
      knowledgeBaseId: loaded.head.knowledgeBaseId,
      baseRevision,
      candidateRevision,
      changedPageIds: Object.keys(changes)
        .map((path) => path.slice(0, -'.md'.length))
        .sort(compareCodeUnits),
      contentDigest: contentDigestOf(changes),
      sourceReferences,
      rationale: summary,
      producer: context.actorRef,
      requestId,
      requiredFeatures: [],
    };
    await client.write(target, ops.propose, { caller, record }, options);
    return { proposalId, candidateRevision };
  });
}

/** What the run with this request id has left in the notebook. */
export async function readServerMaintenanceEffect(
  scope: ServerKnowledgeScope,
  requestId: string
): Promise<MaintenanceEffect> {
  const { caller, client, options, target } = connect(scope);
  return client.read(target, ops.maintenanceEffect, { caller, requestId }, options);
}

/** Reads both texts of every page that a Proposal changes, and checks that it is what was kept. */
async function readProposedPages(
  { notebook }: LoadedNotebook,
  { record }: ServerKnowledgeProposal
): Promise<Record<'before' | 'after', Readonly<Record<string, string>>>> {
  const { baseRevision, candidateRevision, proposalId } = record;
  const paths = record.changedPageIds.map((id) => `${id}.md`);
  const textsAt = async (revision: string) => {
    const { entries } = await notebook.inspectRevisionAsync(revision);
    const there = paths.filter((path) => Object.hasOwn(entries, path));
    return notebook.readContentAsync(revision, there);
  };
  const { metadata, parentRevision, revision } = await notebook.retainedCandidateAsync(proposalId);
  const [before, after] = [await textsAt(baseRevision), await textsAt(candidateRevision)];
  const changes = Object.fromEntries(paths.map((path) => [path, after[path] ?? null]));
  if (
    revision !== candidateRevision ||
    parentRevision !== baseRevision ||
    metadata.authority.kind !== 'proposal' ||
    metadata.authority.proposalId !== proposalId ||
    contentDigestOf(changes) !== record.contentDigest
  )
    throw new NotebookError('recovery_required');
  return { before, after };
}

/** Reads a Proposal with the notebook that it belongs to. */
async function loadProposal(scope: ServerKnowledgeScope, proposalId: string) {
  const { proposal } = await readRow(scope, proposalId);
  if (!proposal) throw new OperationError('not_found', 'Knowledge Proposal was not found.', 404);
  return { proposal, loaded: await load(scope) };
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
  const { before, after } = await readProposedPages(loaded, proposal);
  const { baseRevision, candidateRevision, changedPageIds, proposalId } = proposal.record;
  return projectKnowledgeProposalPreview(
    {
      proposalId,
      proposalDigest: proposal.digest,
      baseRevision,
      candidateRevision,
      paths: changedPageIds.map((id) => `${id}.md`),
    },
    before,
    after,
    asked
  );
}

/** Records the decision of an administrator about one Proposal. */
export async function decideServerProposal(
  dataRoot: string,
  decision: {
    readonly proposalId: string;
    readonly requestId: string;
    readonly proposalDigest: string;
    readonly baseRevision: string;
    readonly candidateRevision: string;
    readonly decision: 'accepted' | 'rejected' | 'deferred';
  },
  context: AdmittedOperationContext
): Promise<{
  readonly review: ServerKnowledgeReviewRecord;
  readonly notebookRevision: string | null;
}> {
  const { signal } = context;
  const scope = scopeOf(dataRoot, context);
  return withNotebookGate(dataRoot, SERVER_SCOPE, async () => {
    const { caller, client, options, target } = connect(scope);
    const command = { ...decision, caller, actor: context.actorRef };
    // A request id that this person used for another decision is refused before anything is looked up.
    const earlier = await client.findReplay(target, ops.decide, command, options);
    const { loaded, proposal } = await loadProposal(scope, decision.proposalId);
    const { baseRevision, candidateRevision } = proposal.record;
    if (decision.decision === 'accepted') {
      await readProposedPages(loaded, proposal);
      await loaded.notebook.verifyCandidateForPublishAsync({ baseRevision, candidateRevision });
      await fileWorkerSyncTree(serverKnowledgeRoot(dataRoot), signal);
    }
    const { value: review } = earlier ?? (await client.write(target, ops.decide, command, options));
    if (review.decision !== 'accepted') return { review, notebookRevision: null };
    const { head } = await readRow(scope);
    if (head) await followHead(dataRoot, head.notebookCommit);
    return { review, notebookRevision: candidateRevision };
  });
}
