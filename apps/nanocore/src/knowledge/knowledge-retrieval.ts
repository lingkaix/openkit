import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import {
  type ActorRef,
  allocateEntityId,
  canonicalJsonText,
  compareCodeUnits,
  formatReferenceUri,
  type RetrievalTraceReference,
  RetrievalTraceReferenceSchema,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type KnowledgeRetrievalResponse,
  KnowledgeRetrievalResponseSchema,
  type KnowledgeRetrievalTrace,
  type RetrieveKnowledgeRequest,
  RetrieveKnowledgeRequestSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { contextIsExternallyInfluenced } from '../history/context-influence.js';
import {
  type HistoryScope,
  type WorkspaceHistoryScope,
  workspaceHistory,
} from '../history/work-history.js';
import { recordTurn } from '../history/work-history-writes.js';
import {
  type AdmittedOperationContext,
  callingWork,
  type OperationImplementations,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerRemoveDerivedTree } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { admitMemoryUse, readMemoryPages } from './memory-pages.js';
import {
  type NotebookPage,
  type NotebookPages,
  type PageExclusion,
  type PageState,
  readNotebookPages,
} from './notebook-pages.js';
import { OKF_PROFILE_KEYS, stringFrontmatterField, stringListFrontmatterField } from './okf.js';
import {
  getRetrievalService,
  type RetrievalDocument,
  type RetrievalResult,
  RetrievalServiceError,
} from './retrieval-service.js';
import { writeRetrievalTrace } from './retrieval-traces.js';
import { findServerNotebookPages } from './server-knowledge-service.js';
import { mapKnowledgeError } from './workspace-knowledge-service.js';

/*
 * Selection of notebook pages for a question.
 *
 * The Retrieval Kernel ranks, and only pages that are open for this answer reach it. The notebook
 * owner then decides which of the ranked pages count as facts. Every page that a caller learns about
 * is compared again with the current notebook before the result leaves.
 */

/** Most text matches that the Kernel ranks for one question. */
const MAX_MATCHES = 1000;
/** Default number of pages that a caller gets as context. */
const CONTEXT_PAGES = 5;

/** Who asks, for whose work, and what receives the result. */
export interface KnowledgeAsker {
  readonly scope: HistoryScope;
  readonly actor: ActorRef;
  /** The deployment, for the record of the retrieval. */
  readonly serverId: string;
  readonly caller: KnowledgeRetrievalResponse['caller'];
  /** The running work that asks. Null when a person or an integration asks directly. */
  readonly work: { readonly threadId: string; readonly turnId?: string | undefined } | null;
  /** Whether a model reads the result. */
  readonly toModel: boolean;
  /** Throws when the caller lost its right to ask. */
  readonly assertCurrent: () => Promise<void>;
}

/** Somebody who asks in a Workspace. */
export type WorkspaceKnowledgeAsker = KnowledgeAsker & { readonly scope: WorkspaceHistoryScope };

const isInWorkspace = (asker: KnowledgeAsker): asker is WorkspaceKnowledgeAsker =>
  asker.scope.owner.kind === 'workspace';

/** Describes the caller of one admitted operation in a Workspace. */
export function knowledgeAsker(
  dataRoot: string,
  serverId: string,
  workspaceId: string,
  context: AdmittedOperationContext
): WorkspaceKnowledgeAsker {
  return askerIn(workspaceHistory(dataRoot, workspaceId, context.caller), serverId, context);
}

/** Describes the caller of one admitted operation, wherever its work belongs. */
export function askerIn<S extends HistoryScope>(
  scope: S,
  serverId: string,
  context: AdmittedOperationContext
): KnowledgeAsker & { readonly scope: S } {
  const work = callingWork(context);
  const { actorRef, delivery, kind, signal } = context;
  return {
    scope: { ...scope, signal },
    actor: actorRef,
    serverId,
    caller:
      kind === 'worker' || kind === 'coordinator' ? 'task-mode' : work ? 'assistant' : 'app-api',
    work: work && { threadId: work.threadId, turnId: work.turnId },
    toModel: delivery === 'model' || kind !== 'public',
    assertCurrent: async () => {
      signal?.throwIfAborted();
      await context.recheckAdmission?.();
    },
  };
}

const failed = (message: string, status: 409 | 503, cause?: unknown) =>
  new OperationError('knowledge_retrieval_failed', message, status, { cause });

/** Gives the error of an operation that reads the notebook a public form. */
export function mapRetrievalError(error: unknown): never {
  if (error instanceof RetrievalServiceError)
    throw failed('The search of the notebook is not available now.', 503, error);
  return mapKnowledgeError(error);
}

/** The language that a page names, when the Kernel can analyze it. */
export function pageLanguage({ document }: NotebookPage): 'zh' | 'ja' | 'unicode' | undefined {
  const language = document && stringFrontmatterField(document, 'language');
  return language === 'zh' || language === 'ja' || language === 'unicode' ? language : undefined;
}

/** The title that a reader sees for a page. */
export function pageTitle({ id, document }: NotebookPage): string {
  return (document && stringFrontmatterField(document, 'title')) || id;
}

function kernelDocument(page: NotebookPage, revision: string): RetrievalDocument {
  const { id, content, contentDigest, textRanges } = page;
  const size = Buffer.byteLength(content);
  const language = pageLanguage(page);
  return {
    key: { namespace: 'knowledge', id },
    revision,
    digest: contentDigest.slice('sha256:'.length),
    size,
    name: `${id}.md`,
    title: pageTitle(page),
    media_type: 'text/markdown',
    text_ranges: [...textRanges],
    ...(language ? { language } : {}),
    locator: `knowledge/pages/${id}.md`,
    content: { kind: 'inline-text', text: content },
  };
}

/** Searches of one partition, one after the other: each needs the index that it published. */
const searches = new Map<string, Promise<unknown>>();

/** Ranks the open pages for a query. */
async function rank(
  { scope: { dataRoot, signal }, actor, work }: KnowledgeAsker,
  notebook: NotebookPages,
  query: string
): Promise<RetrievalResult> {
  const documents: RetrievalDocument[] = [];
  let everyPageIsOpen = true;
  for (const page of notebook.pages.values()) {
    if (page.isOpen) documents.push(kernelDocument(page, notebook.revision));
    else everyPageIsOpen = false;
    if (documents.length % 8 === 7) await yieldToMain();
  }
  // Most notebooks are open to every member, who then share one index.
  const audience = everyPageIsOpen ? 'everyone' : [actor.kind, actor.id, work ? 'thread' : 'self'];
  const { ownerScope, ownerRoot, pageScopeId } = notebook;
  const partition = JSON.stringify(['knowledge', pageScopeId, audience]);
  const view = { scope: partition, documents };
  const service = await getRetrievalService(dataRoot, ownerRoot);
  const key = `${ownerRoot}\n${partition}`;
  const search = (searches.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const publishAndSearch = async () => {
        const run = async () => {
          await service.publish(view, await service.inspect(partition, signal), signal);
          return service.search(
            { mode: 'lexical', query, scopes: [view], limit: MAX_MATCHES },
            signal
          );
        };
        try {
          return await run();
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof RetrievalServiceError) || error.code !== 'unavailable')
            throw error;
          // Inspect the committed pointer. Publish the current view unless the running Kernel
          // says that pointer cannot be used. A cancelled question or a lost Kernel is not damage.
          try {
            const generation = await service.inspect(partition, signal);
            if (generation !== null) {
              const found = await service.search(
                { mode: 'lexical', query, scopes: [view], limit: MAX_MATCHES },
                signal
              );
              if (found.coverage.stale_revisions === 0) return found;
            }
            await service.publish(view, generation, signal);
            return await service.search(
              { mode: 'lexical', query, scopes: [view], limit: MAX_MATCHES },
              signal
            );
          } catch (inspectError) {
            signal?.throwIfAborted();
            if (
              !(inspectError instanceof RetrievalServiceError) ||
              inspectError.code !== 'unavailable'
            )
              throw inspectError;
            // A lost Kernel is the truthful cause: its own error goes up, and the caller
            // maps every RetrievalServiceError to the same refusal (mapRetrievalError).
            await service.health();
          }
          await fileWorkerRemoveDerivedTree(
            join(ownerRoot, 'indexes', 'retrieval', sha256Hex(partition))
          );
          return await run();
        }
      };
      if (ownerScope.kind !== 'workspace') return publishAndSearch();
      // The index is stored with the Workspace, so it waits like every other writer of its files.
      return getCoreStorageClient(dataRoot).inWorkspace(ownerScope.workspaceId, publishAndSearch, {
        signal,
      });
    });
  searches.set(key, search);
  try {
    const result = await search;
    const { inventory_complete: inventory, representations_complete: texts } = result.coverage;
    if (!inventory || !texts) throw failed('The search did not reach every page.', 503);
    // A page that the Kernel leaves out could be the only one that counts.
    if (!result.coverage.enumeration_complete)
      throw failed('Too many pages match this question. Ask a narrower one.', 409);
    return result;
  } finally {
    if (searches.get(key) === search) searches.delete(key);
  }
}

interface Position {
  readonly pinned: boolean;
  readonly score: number;
  readonly pageId: string;
}

const byRank = (left: Position, right: Position): number =>
  Number(right.pinned) - Number(left.pinned) ||
  right.score - left.score ||
  Buffer.compare(Buffer.from(left.pageId), Buffer.from(right.pageId));

const cursorSchema = z.tuple([
  z.literal('knowledge.retrieval'),
  z.string(),
  z.boolean(),
  z.number().finite().nonnegative(),
  z.string().min(1),
]);

function encodeCursor(pageScopeId: string, { pinned, score, pageId }: Position): string {
  const position: z.infer<typeof cursorSchema> = [
    'knowledge.retrieval',
    pageScopeId,
    pinned,
    score,
    pageId,
  ];
  return Buffer.from(JSON.stringify(position)).toString('base64url');
}

function decodeCursor(cursor: string, pageScopeId: string): Position {
  try {
    const [, owner, pinned, score, pageId] = cursorSchema.parse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    );
    if (owner === pageScopeId) return { pinned, score, pageId };
  } catch {
    // Reported below, like a cursor of another notebook.
  }
  throw invalid('Invalid retrieval continuation.');
}

const invalid = (message: string) => new OperationError('invalid_request', message, 400);

const inOrder = <T extends string>(values: readonly T[]): T[] =>
  [...new Set(values)].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));

/**
 * Marks running work that reads this notebook as externally influenced, when the notebook is.
 *
 * It must be stored before the work can use what it reads.
 */
export async function receiveNotebookInfluence(
  scope: HistoryScope,
  turnId: string | undefined,
  { metadata }: { readonly metadata: { readonly externallyInfluenced?: unknown } }
): Promise<void> {
  if (!turnId || !contextIsExternallyInfluenced(metadata)) return;
  await recordTurn({ ...scope, caller: CORE_CALLER }, turnId, {
    facts: { externallyInfluenced: true },
  });
}

/** Throws unless each of these pages still has the same bytes and is open. */
export function assertPagesUnchanged(
  current: NotebookPages,
  pages: Iterable<Pick<NotebookPage, 'id' | 'contentDigest'>>
): void {
  for (const { id, contentDigest } of pages) {
    const now = id === current.overview?.id ? current.overview : current.pages.get(id);
    if (!now?.isOpen || now.contentDigest !== contentDigest)
      throw failed('The notebook changed during this request. Ask again.', 409);
  }
}

/** The pages of one notebook that were chosen for a query, and why others were not. */
type Selection = Pick<KnowledgeRetrievalResponse, 'selected' | 'excluded' | 'nextCursor'>;

/** Selects pages of a notebook for a query. */
async function selectPages(
  asker: KnowledgeAsker,
  given: RetrieveKnowledgeRequest,
  pinned: NotebookPages,
  options?: { readonly recordInfluence?: boolean }
): Promise<Selection> {
  const { scope, actor, work, toModel } = asker;
  const { pageScopeId, revision } = pinned;
  const request = RetrieveKnowledgeRequestSchema.parse(given);
  const { limit, query } = request;
  const states = inOrder<PageState>(request.states);
  const after = request.cursor === undefined ? null : decodeCursor(request.cursor, pageScopeId);
  if (work && states.some((state) => state !== 'active'))
    throw invalid('Work that runs can only use active Knowledge.');
  if (
    !work &&
    actor.kind !== 'user' &&
    !(actor.kind === 'integration' && actor.responsibleUserId !== null)
  )
    throw invalid('This caller must name the Thread that it works in.');

  if (request.pinnedReferences.some(({ scopeId }) => scopeId !== pageScopeId))
    throw invalid('A pinned page is outside this notebook.');
  const pins = inOrder(request.pinnedReferences.map(({ objectId }) => objectId));
  const { hits } = await rank(asker, pinned, query);
  const scores = new Map(pins.map((id) => [id, 0]));
  for (const { key, digest, score } of hits) {
    if (pinned.pages.get(key.id)?.contentDigest !== `sha256:${digest}`)
      throw new OperationError(
        'recovery_required',
        'The index of the notebook does not agree with its pages.',
        409
      );
    scores.set(key.id, Math.max(scores.get(key.id) ?? 0, score ?? 0));
  }
  const candidates = [...scores]
    .map(([pageId, score]): Position => ({ pageId, score, pinned: pins.includes(pageId) }))
    .sort(byRank);

  const matchesSelectors = ({ document }: NotebookPage): boolean => {
    const { types, appliesTo } = request;
    const type = (document && stringFrontmatterField(document, 'type')) ?? '';
    const subjects =
      (document && stringListFrontmatterField(document, OKF_PROFILE_KEYS.appliesTo)) ?? [];
    return (
      (!types || types.includes(type)) &&
      (!appliesTo ||
        (['Rule', 'Effect', 'Objective'].includes(type) &&
          appliesTo.some((subject) => subjects.includes(subject))))
    );
  };
  const selected: Position[] = [];
  const excluded: (PageExclusion & { readonly pageId: string })[] = [];
  let more = false;
  for (const [index, candidate] of candidates.entries()) {
    if (index % 8 === 7) await yieldToMain();
    scope.signal?.throwIfAborted();
    const { pageId } = candidate;
    const page = pinned.pages.get(pageId);
    if (!page) {
      excluded.push({ pageId, reason: 'source_unavailable', contentDigest: null });
      continue;
    }
    const { contentDigest } = page;
    const exclusion =
      (await pinned.exclusionOf(page, states)) ??
      (matchesSelectors(page) ? null : { reason: 'selector_mismatch' as const, contentDigest });
    if (exclusion) excluded.push({ pageId, ...exclusion });
    else if (after && byRank(candidate, after) <= 0) continue;
    else if (selected.length < limit) selected.push(candidate);
    else {
      more = true;
      excluded.push({ pageId, reason: 'budget_exceeded', contentDigest });
    }
  }

  const pageOf = (pageId: string) => pinned.pages.get(pageId) as NotebookPage;
  const known = [
    ...selected.map(({ pageId }) => pageOf(pageId)),
    ...excluded.flatMap(({ pageId, contentDigest }) => (contentDigest ? [pageOf(pageId)] : [])),
  ];
  const refer = (objectId: string) => ({
    reference: { scopeId: pageScopeId, objectId },
    revision,
  });
  const chosen = selected.map(({ pageId, score }) => ({
    ...refer(pageId),
    contentDigest: pageOf(pageId).contentDigest,
    sourceReferences: [...pageOf(pageId).sourceReferences],
    score,
  }));

  await asker.assertCurrent();
  assertPagesUnchanged(await pinned.refresh(), known);
  if (chosen.length > 0 && toModel && options?.recordInfluence !== false)
    await receiveNotebookInfluence(scope, work?.turnId, pinned);
  const last = selected.at(-1);
  return {
    selected: chosen,
    excluded: excluded.map(({ pageId, ...exclusion }) => ({
      ...refer(pageId),
      ...exclusion,
      sourceReferences: exclusion.contentDigest ? [...pageOf(pageId).sourceReferences] : [],
    })),
    nextCursor: more && last ? encodeCursor(pageScopeId, last) : null,
  };
}

/** One selected page paired with the notebook it came from, ready for model delivery. */
export interface ModelSelectedPage {
  readonly notebook: NotebookPages;
  readonly pageId: string;
  readonly item: Selection['selected'][number];
}

/** Combined selection across one or more notebooks for a model, recorded strictly after trimming. */
export interface ModelSearchResult {
  readonly selected: readonly ModelSelectedPage[];
  readonly excluded: readonly Selection['excluded'][number][];
  readonly more: boolean;
}

/**
 * Selects pages across one or more notebooks for the model of a run, sorts and trims to the
 * requested limit, and only then records the kept pages for each notebook before returning them.
 *
 * A Workspace keeps a record of each selection for its work. For work of the server, the captured
 * observations of the Turn hold what its Tools returned.
 */
export async function searchForModel(
  asker: KnowledgeAsker,
  given: RetrieveKnowledgeRequest,
  notebooks: readonly NotebookPages[]
): Promise<ModelSearchResult> {
  const request = RetrieveKnowledgeRequestSchema.parse(given);
  if (request.sourceScope === 'server') {
    throw invalid('This operation searches the admitted notebooks. It has no other source.');
  }
  const perNotebook: Array<{
    readonly notebook: NotebookPages;
    readonly selection: Selection;
  }> = [];
  const mergedSelected: Array<{
    readonly notebook: NotebookPages;
    readonly pageId: string;
    readonly item: Selection['selected'][number];
  }> = [];
  const mergedExcluded: Array<Selection['excluded'][number]> = [];
  let more = false;

  for (const notebook of notebooks) {
    const selection = await selectPages(asker, request, notebook, { recordInfluence: false });
    perNotebook.push({ notebook, selection });
    if (selection.nextCursor !== null) more = true;
    for (const item of selection.selected) {
      mergedSelected.push({
        notebook,
        pageId: formatReferenceUri({
          scopeId: notebook.pageScopeId,
          objectId: item.reference.objectId,
        }),
        item,
      });
    }
    mergedExcluded.push(...selection.excluded);
  }

  mergedSelected.sort(
    (left, right) =>
      right.item.score - left.item.score || compareCodeUnits(left.pageId, right.pageId)
  );
  if (mergedSelected.length > request.limit) more = true;
  const kept = mergedSelected.slice(0, request.limit);

  const keptByScope = new Map<string, Selection['selected'][number][]>();
  for (const entry of kept) {
    const list = keptByScope.get(entry.notebook.pageScopeId) ?? [];
    list.push(entry.item);
    keptByScope.set(entry.notebook.pageScopeId, list);
  }

  for (const { notebook, selection } of perNotebook) {
    const keptForNotebook = keptByScope.get(notebook.pageScopeId) ?? [];
    if (keptForNotebook.length > 0 && asker.toModel) {
      await receiveNotebookInfluence(asker.scope, asker.work?.turnId, notebook);
    }
    if (isInWorkspace(asker) && asker.work) {
      const facts = {
        ...selectionFacts(
          asker,
          {
            ownerKind: notebook.ownerScope.kind,
            pageScopeId: notebook.pageScopeId,
            revision: notebook.revision,
          },
          request
        ),
        excluded: selection.excluded,
      };
      await keepTrace(asker.scope, {
        ...facts,
        traceId: allocateEntityId('krt'),
        selected: keptForNotebook.map(({ score: _score, ...page }) => page),
      });
    }
  }

  return { selected: kept, excluded: mergedExcluded, more };
}

/** Reads the notebook that a request in a Workspace names, or null for an unused Server notebook. */
async function requestedNotebook(
  { scope, work }: WorkspaceKnowledgeAsker,
  { sourceScope }: RetrieveKnowledgeRequest
): Promise<NotebookPages | null> {
  return sourceScope === 'server'
    ? findServerNotebookPages(scope)
    : readNotebookPages(scope, work?.threadId ?? null);
}

/**
 * Stores a trace, and names it on the Turn that is given its pages next.
 *
 * Give the pages to a model or a Worker only after this. The Turn keeps the name in its database, so a
 * trace that is lost later is noticed, and never reads as a Turn that was given nothing.
 */
export async function keepTrace(
  scope: WorkspaceHistoryScope,
  trace: KnowledgeRetrievalTrace
): Promise<RetrievalTraceReference> {
  const { contentDigest, reference } = await writeRetrievalTrace(scope.dataRoot, trace);
  const { turnId } = trace.queryContext;
  if (turnId)
    await recordTurn({ ...scope, caller: CORE_CALLER }, turnId, {
      knowledgeTrace: { id: trace.traceId, contentDigest },
    });
  return reference;
}

/** What every record of selected pages tells: who asked, for which work, and what of which notebook. */
export function selectionFacts<Scope extends string | null>(
  {
    scope,
    actor,
    caller,
    serverId,
    work,
  }: Pick<WorkspaceKnowledgeAsker, 'scope' | 'actor' | 'caller' | 'serverId' | 'work'>,
  notebook: {
    readonly ownerKind: NotebookPages['ownerScope']['kind'];
    readonly pageScopeId: Scope;
    readonly revision: string | null;
  },
  request: z.output<typeof RetrieveKnowledgeRequestSchema>
) {
  const { ownerKind, pageScopeId, revision } = notebook;
  const queryContext = {
    serverId,
    workspaceId: scope.owner.workspaceId,
    actor,
    ...(work ? { threadId: work.threadId, ...(work.turnId ? { turnId: work.turnId } : {}) } : {}),
  };
  const retrievalParameters = {
    limit: request.limit,
    states: inOrder(request.states),
    pinnedReferences:
      pageScopeId === null
        ? []
        : inOrder(request.pinnedReferences.map(({ objectId }) => objectId)).map((objectId) => ({
            scopeId: pageScopeId,
            objectId,
          })),
    sourceScope: ownerKind,
    ...(request.types ? { types: inOrder(request.types) } : {}),
    ...(request.appliesTo ? { appliesTo: inOrder(request.appliesTo) } : {}),
  };
  const asked = {
    queryContext,
    sourceScope: pageScopeId,
    caller,
    request: { query: request.query, ...retrievalParameters },
  };
  return {
    queryContext,
    sourceScope: pageScopeId,
    notebookRevision: revision,
    caller,
    requestDigest: `sha256:${sha256Hex(canonicalJsonText(asked))}`,
    retrievalParameters,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Selects pages of a notebook for a query in a Workspace, and records the selection for running work.
 *
 * @param notebook The notebook that the caller works with already. Without it, the current one that the request names.
 */
export async function retrieveKnowledge(
  asker: WorkspaceKnowledgeAsker,
  given: RetrieveKnowledgeRequest,
  notebook?: NotebookPages
): Promise<KnowledgeRetrievalResponse> {
  const { scope, work } = asker;
  const { workspaceId } = scope.owner;
  const request = RetrieveKnowledgeRequestSchema.parse(given);
  if (notebook && request.sourceScope === 'server')
    throw invalid('This operation searches one notebook. It has no other source.');
  const pinned = notebook ?? (await requestedNotebook(asker, request));
  if (pinned === null) {
    // Server Knowledge has never been written to: answer empty without creating files, a database,
    // or a retrieval trace naming a non-existent notebook.
    if (request.cursor !== undefined) throw invalid('Invalid retrieval cursor.');
    if (request.pinnedReferences.length > 0)
      throw invalid('A pinned page is outside this notebook.');
    const facts = {
      ...selectionFacts(
        asker,
        {
          ownerKind: 'server',
          pageScopeId: null,
          revision: null,
        },
        request
      ),
      excluded: [],
    };
    return KnowledgeRetrievalResponseSchema.parse({
      ...facts,
      workspaceId,
      selected: [],
      nextCursor: null,
    });
  }
  const { selected, excluded, nextCursor } = await selectPages(asker, request, pinned);
  const facts = {
    ...selectionFacts(
      asker,
      {
        ownerKind: pinned.ownerScope.kind,
        pageScopeId: pinned.pageScopeId,
        revision: pinned.revision,
      },
      request
    ),
    excluded,
  };
  const response = { ...facts, workspaceId, selected, nextCursor };
  if (!work) return KnowledgeRetrievalResponseSchema.parse(response);
  const reference = await keepTrace(scope, {
    ...facts,
    traceId: allocateEntityId('krt'),
    selected: selected.map(({ score: _score, ...page }) => page),
  });
  return KnowledgeRetrievalResponseSchema.parse({
    ...response,
    retrievalTraceRef: RetrievalTraceReferenceSchema.parse(reference),
  });
}

/** The operations that select pages without a model. */
export function createKnowledgeRetrievalOperations({
  dataRoot,
  serverId,
}: {
  readonly dataRoot: string;
  readonly serverId: string;
}): Pick<
  OperationImplementations,
  'knowledge.retrieval' | 'knowledge.context.prepare' | 'memory.search'
> {
  return {
    'knowledge.retrieval': async ({ workspaceId, ...request }, context) =>
      retrieveKnowledge(knowledgeAsker(dataRoot, serverId, workspaceId, context), request).catch(
        (error) => {
          context.signal?.throwIfAborted();
          return mapRetrievalError(error);
        }
      ),
    'memory.search': async ({ workspaceId, ...request }, context) => {
      const memory = await admitMemoryUse(dataRoot, workspaceId, context);
      return retrieveKnowledge(
        knowledgeAsker(dataRoot, serverId, workspaceId, context),
        request,
        await readMemoryPages(memory)
      ).catch((error) => {
        context.signal?.throwIfAborted();
        return mapRetrievalError(error);
      });
    },
    'knowledge.context.prepare': async ({ workspaceId, query, limit }, context) => {
      const { caller, excluded, retrievalTraceRef, selected } = await retrieveKnowledge(
        knowledgeAsker(dataRoot, serverId, workspaceId, context),
        { query, limit: limit ?? CONTEXT_PAGES }
      ).catch((error) => {
        context.signal?.throwIfAborted();
        return mapRetrievalError(error);
      });
      return {
        operationId: randomUUID(),
        operation: 'prepare-context-material',
        workspaceId,
        caller,
        ...(retrievalTraceRef ? { retrievalTraceRef } : {}),
        outcome: selected.length > 0 ? 'prepared' : 'insufficient-evidence',
        selected,
        excluded,
      };
    },
  };
}
