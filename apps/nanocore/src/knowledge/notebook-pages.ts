import { isDeepStrictEqual } from 'node:util';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import type { KnowledgeRetrievalExclusion } from '@openkit/protocol/retained';
import {
  readOpenSources,
  readSourcesOpenToEveryMember,
  type WorkSources,
} from '../history/source-lineage-read.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { fileWorkerReadNotebookPages } from '../storage/file-worker-client.js';
import type { FileWorkerStoredNotebook } from '../storage/file-worker-protocol.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { unresolvedNotebookSubjects } from './conflicts.js';
import type { NotebookHeadRecord } from './knowledge-records.js';
import type { KnowledgeNotebook, NotebookCommitMetadata, NotebookRevision } from './notebook.js';
import { mayRead, originsAtRevision } from './notebook-audience.js';
import { pageScopeOf } from './notebook-edit.js';
import { workReference } from './notebook-origins.js';
import { readNotebookPage } from './notebook-page-read.js';
import {
  type ActiveNotebookSuppressions,
  emptySuppressions,
  indexActiveSuppressions,
  stripSuppressedNavigationLinks,
} from './notebook-suppressions.js';
import {
  extractOkfSourceReferences,
  isOkfPageStale,
  type KnowledgeConformance,
  type KnowledgeValidationError,
  knowledgeReferenceErrors,
  OKF_PROFILE_KEYS,
  type OkfDocument,
  okfPageLifecycleState,
  parseKnowledgePageSourceReference,
  readGoalScopeFromOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringFrontmatterField,
} from './okf.js';
import type { WithheldSources } from './pending-tells.js';
import type { SourcePointer } from './source-pointers.js';
import {
  decodeWorkspaceSourcePointers,
  ensureWorkspaceKnowledgeInitialized,
  loadNotebookForHead,
  readHeadOffMain,
} from './workspace-knowledge-service.js';

/*
 * The pages of a notebook as one answer may use them.
 *
 * A page is open when everything that it cites is open, through every step: a page made from a
 * private conversation stays closed to everybody who may not read that conversation. What closes a
 * page is never told to the reader.
 *
 * A page that only cites something broken is not open either, but it keeps nothing from the reader.
 * Whoever looks after the notebook has to find it. `withheldPages` names the pages that they may not.
 */

/** Mandatory pages use the same admission as other active Knowledge, not similarity ranking. */
export async function activeGoalRules(
  notebook: NotebookPages,
  goalId: string
): Promise<NotebookPage[]> {
  const rules: NotebookPage[] = [];
  const withheld = notebook.withheldPages(true);
  for (const page of notebook.pages.values()) {
    const { document } = page;
    if (
      !document ||
      stringFrontmatterField(document, 'type') !== 'Rule' ||
      okfPageLifecycleState(document) !== 'active'
    )
      continue;
    const scope = readGoalScopeFromOkfDocument(document);
    if (scope.kind === 'goal' && scope.goalId !== goalId) continue;
    if (
      scope.kind === 'invalid' ||
      withheld.has(page.id) ||
      (await notebook.exclusionOf(page, ['active']))
    ) {
      throw new NotebookPageRefused('A required Goal rule is unavailable.');
    }
    rules.push(page);
  }
  return rules;
}

/** The page that gives an overview of a notebook. */
export const OVERVIEW_PAGE_ID = 'index';

export type PageState = 'active' | 'draft' | 'archived' | 'superseded';
/** Why a page is not used. The digest is missing when the reader may not know the page. */
export type PageExclusion = Pick<
  KnowledgeRetrievalExclusion,
  'reason' | 'eligibilityReason' | 'contentDigest'
>;

/** One page of the pinned revision. */
export interface NotebookPage {
  readonly id: string;
  readonly content: string;
  readonly contentDigest: string;
  /** Null when the page cannot be read as a Knowledge page. */
  readonly document: OkfDocument | null;
  readonly sensitivity: string | null;
  /** What the page cites, in one order and without repeats. */
  readonly sourceReferences: readonly string[];
  readonly isOpen: boolean;
  /** Whether no model may read it. */
  readonly isSensitive: boolean;
  /** Byte ranges that the Kernel searches. */
  readonly textRanges: readonly { readonly start: number; readonly end: number }[];
  /** Profile and Scope Schema of this page, without its references. */
  readonly conformance: KnowledgeConformance;
  readonly validationErrors: readonly KnowledgeValidationError[];
}

/** A notebook at the revision that was current when it was read. */
export interface NotebookPages {
  /** Where the owner of the notebook keeps its indexes. */
  readonly ownerRoot: string;
  /** Where the originals of its Sources are. */
  readonly rawRoot: string;
  /** Whose notebook it is. */
  readonly ownerScope: KnowledgeOwnerScope;
  readonly notebook: KnowledgeNotebook;
  readonly revision: string;
  readonly knowledgeBaseId: string;
  readonly pageScopeId: string;
  /** Who made this revision, from what. */
  readonly metadata: NotebookCommitMetadata;
  /** Every page except the ones for navigation. */
  readonly pages: ReadonlyMap<string, NotebookPage>;
  readonly overview: NotebookPage | null;
  /** The pages for navigation, by id. */
  readonly navigationIds: readonly string[];
  /** The Scope Schema that belongs to this revision. */
  readonly scopeSchemaText: string;
  /** The Sources that this answer may use. */
  readonly sources: ReadonlyMap<string, SourcePointer>;
  /** The stored text of each of these Sources. */
  readonly sourceTexts: ReadonlyMap<string, string>;
  /** Whether the notebook has Sources that this answer may not use. */
  readonly withholdsSources: boolean;
  /** Damaged tell Sources excluded from both maintenance reads and the resulting edit. */
  readonly withheldSources?: WithheldSources | undefined;
  /** Active forgotten or masked page records consulted by this read view. */
  readonly suppressions: ActiveNotebookSuppressions;
  /**
   * The pages that came, through any step, from something that this answer may not show. When a model
   * reads the answer, sensitive pages and what cites them count too.
   */
  readonly withheldPages: (toModel: boolean) => ReadonlySet<string>;
  /** Why a page cannot be used as a fact in one of these states, or null when it can. */
  readonly exclusionOf: (
    page: NotebookPage,
    states: readonly PageState[]
  ) => Promise<PageExclusion | null>;
  /**
   * The text of one page at one commit. The bytes come from that commit. The page must still exist
   * on the current head, be open, not be marked sensitive, and what this text cites must still be
   * readable. A page that was deleted or closed since is refused.
   */
  readonly readPageAtCommit: (pageId: string, revision: string) => Promise<NotebookPage>;
  /** Reads the same for this moment. Only what changed since is read again. */
  readonly refresh: (caller?: StorageCaller) => Promise<NotebookPages>;
}

/** A selected page cannot be given. The message is the plain reason. */
export class NotebookPageRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotebookPageRefused';
  }
}

export { readNotebookPage } from './notebook-page-read.js';

/** A public address names nothing that this server keeps from anybody. */
const isPublicAddress = (reference: string): boolean => /^https?:\/\//.test(reference);

/** Whether the text of a page is open for everybody who may read its notebook, whatever else changes. */
export function isOpenByItself(
  id: string,
  content: string,
  owner: KnowledgeOwnerScope['kind']
): boolean {
  const page = readNotebookPage(id, content, owner);
  if (page.document === null) return false;
  if (readGoalScopeFromOkfDocument(page.document).kind !== 'none') return false;
  return !page.isSensitive && page.sourceReferences.every(isPublicAddress);
}

/** Collects the records of work and Goal scopes that decide who may use these pages and Sources. */
function workBehind(
  pages: readonly Omit<NotebookPage, 'isOpen'>[],
  pointers: Iterable<SourcePointer>
): WorkSources {
  const found = {
    threadIds: new Set<string>(),
    turnIds: new Set<string>(),
    itemIds: new Set<string>(),
    goalIds: new Set<string>(),
  };
  for (const { source } of pointers) {
    if (source.originatingThreadId) found.threadIds.add(source.originatingThreadId);
    if (source.originatingTurnId) found.turnIds.add(source.originatingTurnId);
  }
  for (const { document, sourceReferences } of pages) {
    if (document) {
      const goalScope = readGoalScopeFromOkfDocument(document);
      if (goalScope.kind === 'goal') found.goalIds.add(goalScope.goalId);
    }
    for (const reference of sourceReferences) {
      const work = workReference(reference);
      if (work) found[work.kind].add(work.id);
    }
  }
  return {
    threadIds: [...found.threadIds],
    turnIds: [...found.turnIds],
    itemIds: [...found.itemIds],
    ...(found.goalIds.size > 0 ? { goalIds: [...found.goalIds] } : {}),
  };
}

/**
 * Finds the pages that cite an earlier text of a page, and that this answer may not show because of
 * what that text came from. The page of today can come from something else.
 */
async function closedByEarlierText(
  scope: WorkspaceHistoryScope,
  outputThreadId: string | null,
  { knowledgeBaseId, notebook, ownerScope, pageScopeId, read, revision, ...stored }: StoredNotebook,
  allowedGoalId: string | null = null
): Promise<ReadonlySet<string>> {
  const digests = new Map(read.map(({ contentDigest, id }) => [id, contentDigest]));
  const paths = read
    .filter(({ sourceReferences }) =>
      sourceReferences.some((reference) => {
        const cited = parseKnowledgePageSourceReference(reference, pageScopeId);
        return (
          cited?.contentDigest && digests.get(cited.reference.objectId) !== cited.contentDigest
        );
      })
    )
    .map(({ id }) => `${id}.md`)
    .sort();
  if (paths.length === 0) return new Set();
  const { scopeSchemaText } = stored;
  const identity = { ownerScope, knowledgeBaseId, scopeSchemaText };
  const view = { scope, repoPath: notebook.path, identity };
  const origins = await originsAtRevision(view, revision, paths);
  const open = await mayRead(scope, origins, outputThreadId, allowedGoalId);
  return new Set(paths.filter((_, index) => !open[index]).map((path) => path.slice(0, -3)));
}

/** Everything that one revision holds, before anybody's authority counts. */
export interface StoredNotebook
  extends Pick<
    NotebookPages,
    | 'ownerRoot'
    | 'rawRoot'
    | 'ownerScope'
    | 'notebook'
    | 'revision'
    | 'knowledgeBaseId'
    | 'pageScopeId'
    | 'scopeSchemaText'
    | 'metadata'
    | 'navigationIds'
  > {
  readonly read: readonly Omit<NotebookPage, 'isOpen'>[];
  readonly pointers: ReadonlyMap<string, SourcePointer>;
  readonly pointerTexts: Readonly<Record<string, string>>;
}

/** Reads the pages of one revision and what they cite, for any owner of a notebook. */
export async function readStoredNotebook(
  given: Omit<
    StoredNotebook,
    'metadata' | 'navigationIds' | 'read' | 'pointers' | 'pointerTexts' | 'pageScopeId'
  >,
  decode: (
    texts: Readonly<Record<string, string>>
  ) => ReadonlyMap<string, SourcePointer> | Promise<ReadonlyMap<string, SourcePointer>>,
  signal: AbortSignal | undefined
): Promise<StoredNotebook> {
  const { knowledgeBaseId, notebook, ownerScope, revision } = given;
  // Retrieval used to parse every page on Main; 300 pages still held Main after the second parse stopped.
  let stored: FileWorkerStoredNotebook;
  try {
    stored = await fileWorkerReadNotebookPages(
      {
        repoPath: notebook.path,
        revision,
        ownerKind: ownerScope.kind,
        scopeSchemaText: given.scopeSchemaText,
      },
      signal
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  const pointers = await decode(stored.pointerTexts);
  signal?.throwIfAborted();
  return {
    ...given,
    pageScopeId: pageScopeOf(ownerScope, knowledgeBaseId),
    metadata: stored.metadata,
    read: stored.pages,
    navigationIds: stored.navigationIds,
    pointers,
    pointerTexts: stored.pointerTexts,
  };
}

/**
 * Returns the sorted IDs of Knowledge pages readable by every member of the Workspace and its
 * agents (Point 34: workspace-wide origins, non-sensitive, non-suppressed, and either Workspace-wide
 * or scoped to `allowedOpenGoalId`). Never initializes a missing notebook.
 */
export async function readWorkspaceWideNotebookPageIds(
  scope: WorkspaceHistoryScope,
  allowedOpenGoalId: string | null = null
): Promise<readonly string[]> {
  const { dataRoot, caller, owner, signal } = scope;
  if (caller.kind === 'core') return [];
  const { workspaceId } = owner;
  const current = await readHeadOffMain(dataRoot, workspaceId, caller, { signal });
  if (!current.head) return [];
  const head = current.head;
  const suppressions = indexActiveSuppressions('workspace', current.suppressions);
  const ownerRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const { notebook, scopeSchemaText } = await loadNotebookForHead(
    workspaceId,
    ownerRoot,
    head,
    signal
  );
  const stored = await readStoredNotebook(
    {
      ownerRoot,
      rawRoot: `${ownerRoot}/knowledge/raw`,
      ownerScope: { kind: 'workspace', workspaceId },
      notebook,
      revision: head.notebookCommit,
      knowledgeBaseId: head.knowledgeBaseId,
      scopeSchemaText,
    },
    (texts) => decodeWorkspaceSourcePointers(workspaceId, head, scopeSchemaText, texts),
    signal
  );
  const work = workBehind(stored.read, stored.pointers.values());
  const openRaw = await readSourcesOpenToEveryMember(scope, work);
  const open: WorkSources = {
    ...openRaw,
    ...(allowedOpenGoalId !== null ? { goalIds: [allowedOpenGoalId] } : {}),
  };
  const threadIds = new Set(open.threadIds);
  const turnIds = new Set(open.turnIds);
  const isOpenSource = ({ source: { originatingThreadId, originatingTurnId } }: SourcePointer) =>
    (!originatingThreadId || threadIds.has(originatingThreadId)) &&
    (!originatingTurnId || turnIds.has(originatingTurnId));
  const digests = new Map(stored.read.map(({ contentDigest, id }) => [id, contentDigest]));
  const earlierPaths = stored.read
    .filter(({ sourceReferences }) =>
      sourceReferences.some((reference) => {
        const cited = parseKnowledgePageSourceReference(reference, stored.pageScopeId);
        return (
          cited?.contentDigest && digests.get(cited.reference.objectId) !== cited.contentDigest
        );
      })
    )
    .map(({ id }) => `${id}.md`)
    .sort();
  let closedEarlier = new Set<string>();
  if (earlierPaths.length > 0) {
    const view = {
      scope,
      repoPath: notebook.path,
      identity: {
        ownerScope: stored.ownerScope,
        knowledgeBaseId: stored.knowledgeBaseId,
        scopeSchemaText,
      },
    };
    const origins = await originsAtRevision(view, stored.revision, earlierPaths);
    const allEarlierWork: WorkSources = {
      threadIds: [...new Set(origins.flatMap((entry) => entry?.threadIds ?? []))],
      turnIds: [...new Set(origins.flatMap((entry) => entry?.turnIds ?? []))],
      itemIds: [...new Set(origins.flatMap((entry) => entry?.itemIds ?? []))],
      goalIds: [...new Set(origins.flatMap((entry) => entry?.goalIds ?? []))],
    };
    const openEarlier = await readSourcesOpenToEveryMember(scope, allEarlierWork);
    const openEarlierThreads = new Set(openEarlier.threadIds);
    const openEarlierTurns = new Set(openEarlier.turnIds);
    const openEarlierItems = new Set(openEarlier.itemIds);
    const openEarlierGoals = new Set(allowedOpenGoalId !== null ? [allowedOpenGoalId] : []);
    closedEarlier = new Set(
      earlierPaths
        .filter((_, index) => {
          const entry = origins[index];
          if (!entry) return false;
          return (
            entry.invalidGoalScope === true ||
            !entry.threadIds.every((id) => openEarlierThreads.has(id)) ||
            !entry.turnIds.every((id) => openEarlierTurns.has(id)) ||
            !entry.itemIds.every((id) => openEarlierItems.has(id)) ||
            !(entry.goalIds ?? []).every((id) => openEarlierGoals.has(id))
          );
        })
        .map((path) => path.slice(0, -3))
    );
  }
  const pages = openNotebook(
    stored,
    open,
    isOpenSource,
    () => readCurrent(scope, null, null, allowedOpenGoalId),
    closedEarlier,
    suppressions,
    signal
  );
  const withheld = pages.withheldPages(true);
  const readable: string[] = [];
  const admit = (page: NotebookPage) => {
    if (suppressions.hidesPage(page.id)) return;
    if (!page.isOpen || page.isSensitive || withheld.has(page.id)) return;
    readable.push(page.id);
  };
  if (pages.overview) admit(pages.overview);
  for (const page of pages.pages.values()) admit(page);
  return readable.sort();
}

/**
 * Reads the current notebook of a Workspace for one answer. A Workspace without one gets an empty one.
 *
 * @param scope The Workspace, and the person on whose authority the answer is made.
 * @param outputThreadId The Thread that receives the answer. Its readers count too.
 * @returns The notebook, pinned to the revision that is current now.
 */
export async function readNotebookPages(
  scope: WorkspaceHistoryScope,
  outputThreadId: string | null,
  options?: {
    readonly allowedGoalId?: string | null | undefined;
    readonly withheldSources?: WithheldSources | undefined;
  }
): Promise<NotebookPages> {
  return readCurrent(
    scope,
    outputThreadId,
    null,
    options?.allowedGoalId ?? null,
    options?.withheldSources
  );
}

async function readCurrent(
  scope: WorkspaceHistoryScope,
  outputThreadId: string | null,
  earlier: {
    readonly head: NotebookHeadRecord;
    readonly suppressionKey: readonly string[];
    readonly stored: StoredNotebook;
  } | null,
  allowedGoalId: string | null = null,
  withheldSources?: WithheldSources
): Promise<NotebookPages> {
  const { dataRoot, caller, owner, signal } = scope;
  const { workspaceId } = owner;
  const current = await readHeadOffMain(dataRoot, workspaceId, caller, { signal });
  const head =
    current.head ??
    (await ensureWorkspaceKnowledgeInitialized(dataRoot, workspaceId, caller, signal));
  const suppressions = indexActiveSuppressions('workspace', current.suppressions);
  const suppressionKey = suppressions.records.map((row) => row.suppressionId);
  const ownerRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  async function read(): Promise<StoredNotebook> {
    const { notebook, scopeSchemaText } = await loadNotebookForHead(
      workspaceId,
      ownerRoot,
      head,
      signal
    );
    return readStoredNotebook(
      {
        ownerRoot,
        rawRoot: `${ownerRoot}/knowledge/raw`,
        ownerScope: { kind: 'workspace', workspaceId },
        notebook,
        revision: head.notebookCommit,
        knowledgeBaseId: head.knowledgeBaseId,
        scopeSchemaText,
      },
      (texts) =>
        decodeWorkspaceSourcePointers(workspaceId, head, scopeSchemaText, texts, withheldSources),
      signal
    );
  }
  const stored =
    earlier &&
    isDeepStrictEqual(earlier.head, head) &&
    isDeepStrictEqual(earlier.suppressionKey, suppressionKey)
      ? earlier.stored
      : await read();
  const open = await readOpenSources(
    scope,
    outputThreadId,
    workBehind(stored.read, stored.pointers.values()),
    allowedGoalId
  );
  const threadIds = new Set(open.threadIds);
  const turnIds = new Set(open.turnIds);
  const isOpenSource = ({ source: { originatingThreadId, originatingTurnId } }: SourcePointer) =>
    (!originatingThreadId || threadIds.has(originatingThreadId)) &&
    (!originatingTurnId || turnIds.has(originatingTurnId));
  const closed = await closedByEarlierText(scope, outputThreadId, stored, allowedGoalId);
  const refresh = (nextCaller?: StorageCaller) =>
    readCurrent(
      nextCaller ? { ...scope, caller: nextCaller } : scope,
      outputThreadId,
      {
        head,
        suppressionKey,
        stored,
      },
      allowedGoalId,
      withheldSources
    );
  return {
    ...openNotebook(stored, open, isOpenSource, refresh, closed, suppressions, signal),
    withheldSources,
  };
}

/**
 * Decides which pages of a notebook are open, when this work and these Sources are.
 *
 * @param closed Pages that came from something closed through an earlier text of another page.
 * @param suppressions Active forgotten or masked page records from the owning store.
 */
export function openNotebook(
  stored: StoredNotebook,
  open: WorkSources,
  isOpenSource: (pointer: SourcePointer) => boolean,
  refresh: NotebookPages['refresh'],
  closed: ReadonlySet<string> = new Set(),
  suppressions: ActiveNotebookSuppressions = emptySuppressions(
    stored.ownerScope.kind === 'server' ? 'server-knowledge' : stored.ownerScope.kind
  ),
  signal?: AbortSignal
): NotebookPages {
  const { notebook, pageScopeId, scopeSchemaText, metadata, pointers, pointerTexts } = stored;
  const { revision } = stored;
  // Filter hidden pages and strip links to them from navigation files through the single gateway.
  const read: Omit<NotebookPage, 'isOpen'>[] = [];
  const hiddenIds = new Set(suppressions.suppressedPageIds);
  for (const page of stored.read) {
    if (
      !stored.navigationIds.includes(page.id) &&
      suppressions.hidesPage(page.id, page.content, page.sourceReferences, page.contentDigest)
    ) {
      hiddenIds.add(page.id);
      continue;
    }
    read.push(page);
  }
  if (hiddenIds.size > 0) {
    const navMap: Record<string, string> = Object.create(null);
    for (const page of read) {
      if (stored.navigationIds.includes(page.id)) navMap[`${page.id}.md`] = page.content;
    }
    const { changed } = stripSuppressedNavigationLinks(navMap, hiddenIds);
    for (let i = 0; i < read.length; i += 1) {
      const page = read[i]!;
      const stripped = changed[`${page.id}.md`];
      if (stripped !== undefined) {
        read[i] = readNotebookPage(page.id, stripped, stored.ownerScope.kind);
      }
    }
  }
  const openWork = {
    threadIds: new Set(open.threadIds),
    turnIds: new Set(open.turnIds),
    itemIds: new Set(open.itemIds),
    goalIds: new Set(open.goalIds ?? []),
  };
  // Upkeep can inspect a broken citation, but never a page outside the destination's audience.
  const inAudience = (page: Pick<NotebookPage, 'id' | 'document'>): boolean => {
    if (closed.has(page.id)) return false;
    if (!page.document) return true;
    const goalScope = readGoalScopeFromOkfDocument(page.document);
    return (
      goalScope.kind === 'none' ||
      (goalScope.kind === 'goal' && openWork.goalIds.has(goalScope.goalId))
    );
  };
  const sources = new Map([...pointers].filter(([, pointer]) => isOpenSource(pointer)));
  const digestOf = (from: ReadonlyMap<string, SourcePointer>) =>
    new Map([...from].map(([id, { source }]) => [id, source.contentDigest]));
  const openDigests = digestOf(sources);
  const registeredSources = digestOf(pointers);

  const byId = new Map(read.map((page) => [page.id, page]));
  const decided = new Map<string, boolean>();
  function isOpen(page: Omit<NotebookPage, 'isOpen'>): boolean {
    const known = decided.get(page.id);
    if (known !== undefined) return known;
    // A page that cites itself, also through others, is supported by nothing.
    decided.set(page.id, false);
    const { document } = page;
    const answer =
      document !== null &&
      inAudience(page) &&
      (document.reserved || extractOkfSourceReferences(document) !== null) &&
      page.sourceReferences.every((reference) => {
        const work = workReference(reference);
        if (work) return openWork[work.kind].has(work.id);
        if (reference.startsWith('source:'))
          return resolveRegisteredKnowledgeSourceReference(reference, openDigests).resolved;
        const cited = parseKnowledgePageSourceReference(reference, pageScopeId);
        if (cited) {
          const target = byId.get(cited.reference.objectId);
          return (
            target !== undefined &&
            (!cited.contentDigest || cited.contentDigest === target.contentDigest) &&
            target.sensitivity !== null &&
            !target.isSensitive &&
            isOpen(target)
          );
        }
        return isPublicAddress(reference);
      });
    decided.set(page.id, answer);
    return answer;
  }
  /** Whether what this text cites can still be read from the current head. */
  function citationsStayReadable(page: Omit<NotebookPage, 'isOpen'>): boolean {
    const { document } = page;
    if (document === null) return false;
    if (!inAudience(page)) return false;
    if (document.reserved) return true;
    if (extractOkfSourceReferences(document) === null) return false;
    return page.sourceReferences.every((reference) => {
      const work = workReference(reference);
      if (work) return openWork[work.kind].has(work.id);
      if (reference.startsWith('source:'))
        return resolveRegisteredKnowledgeSourceReference(reference, openDigests).resolved;
      const cited = parseKnowledgePageSourceReference(reference, pageScopeId);
      if (cited) {
        const target = byId.get(cited.reference.objectId);
        return (
          target !== undefined &&
          target.sensitivity !== null &&
          !target.isSensitive &&
          isOpen(target)
        );
      }
      return isPublicAddress(reference);
    });
  }
  const all = new Map(read.map((page) => [page.id, { ...page, isOpen: isOpen(page) }]));
  const overview = all.get(OVERVIEW_PAGE_ID) ?? null;
  all.delete(OVERVIEW_PAGE_ID);

  function withheldPages(toModel: boolean): ReadonlySet<string> {
    const citedBy = new Map<string, string[]>();
    const withheld = new Set(closed);
    for (const page of read) {
      if (!inAudience(page) || (toModel && page.isSensitive)) withheld.add(page.id);
      for (const reference of page.sourceReferences) {
        const work = workReference(reference);
        const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, new Map());
        const cited = parseKnowledgePageSourceReference(reference, pageScopeId);
        if (work && !openWork[work.kind].has(work.id)) withheld.add(page.id);
        if (targetId && Object.hasOwn(pointerTexts, targetId) && !sources.has(targetId))
          withheld.add(page.id);
        if (cited) {
          const { objectId } = cited.reference;
          citedBy.set(objectId, [...(citedBy.get(objectId) ?? []), page.id]);
        }
      }
    }
    // A set visits what is added during the visit, so this follows every step.
    for (const id of withheld) for (const citing of citedBy.get(id) ?? []) withheld.add(citing);
    return withheld;
  }

  const contradicted = unresolvedNotebookSubjects(all, pageScopeId);
  const knowledgeIds = new Set(
    [...all.values()].flatMap(({ document }) =>
      document ? [stringFrontmatterField(document, 'openkit_entry_id') ?? document.conceptId] : []
    )
  );

  const delegatedPaths = [...all.values()]
    .filter(
      (candidate) =>
        !candidate.isSensitive &&
        candidate.isOpen &&
        candidate.document !== null &&
        candidate.conformance === 'scope-schema-valid' &&
        stringFrontmatterField(candidate.document, OKF_PROFILE_KEYS.reviewState) === 'delegated'
    )
    .map(({ id }) => `${id}.md`);
  const delegatedPathSet = new Set(delegatedPaths);
  let delegatedOrigins: Promise<ReadonlyMap<string, Omit<NotebookRevision, 'files'>>> | null = null;

  function loadDelegatedOrigins(): Promise<ReadonlyMap<string, Omit<NotebookRevision, 'files'>>> {
    if (!delegatedOrigins) {
      delegatedOrigins = notebook
        .introducingRevisionsAsync(revision, delegatedPaths, signal)
        .catch((error: unknown) => {
          delegatedOrigins = null;
          throw error;
        });
    }
    return delegatedOrigins;
  }

  /** Whether an Agent wrote these bytes on the authority of a person. The page cannot claim it. */
  async function isDelegated({ id }: NotebookPage): Promise<boolean> {
    const path = `${id}.md`;
    const record = delegatedPathSet.has(path)
      ? (await loadDelegatedOrigins()).get(path)
      : await notebook.introducingRevisionAsync(revision, path, signal);
    if (!record) return false;
    const { producer, authority } = record.metadata;
    return (
      (producer.kind === 'agent' || producer.kind === 'integration') &&
      producer.responsibleUserId !== null &&
      ['delegated', 'direct', 'proposal'].includes(authority.kind)
    );
  }

  async function exclusionOf(
    page: NotebookPage,
    states: readonly PageState[]
  ): Promise<PageExclusion | null> {
    const { document } = page;
    if (page.isSensitive) return { reason: 'sensitive_content', contentDigest: null };
    const contentDigest = page.isOpen ? page.contentDigest : null;
    const lower = (
      eligibilityReason: NonNullable<PageExclusion['eligibilityReason']>
    ): PageExclusion => ({
      reason: 'lower_conformance',
      contentDigest,
      ...(contentDigest ? { eligibilityReason } : {}),
    });
    if (!document) return lower('parse_invalid');
    if (page.conformance !== 'scope-schema-valid') return lower('scope_conformance_failed');
    if (!page.isOpen) return { reason: 'policy_excluded', contentDigest: null };
    // The file worker already checked the profile and the Scope Schema of these bytes.
    const errors = [
      ...page.validationErrors,
      ...knowledgeReferenceErrors(
        document,
        registeredSources,
        knowledgeIds,
        // Whatever an open page cites was found.
        new Set(page.isOpen ? page.sourceReferences : []),
        pageScopeId
      ),
    ];
    if (errors.length > 0) return lower('validation_errors');
    const field = (name: string) => stringFrontmatterField(document, name);
    const state = okfPageLifecycleState(document);
    if (!state) return lower('validation_errors');
    if (
      state === 'active' &&
      (contradicted.has(page.id) ||
        (['Claim', 'Observation'].includes(field('type') ?? '') &&
          field(OKF_PROFILE_KEYS.conflictStatus) === 'unresolved'))
    )
      return lower('active_conflict_unresolved');
    if (!states.includes(state)) return lower('state_not_selected');
    const review = field(OKF_PROFILE_KEYS.reviewState);
    if (
      review !== 'accepted' &&
      review !== 'user-authored' &&
      !(review === 'delegated' && (await isDelegated(page)))
    )
      return lower('review_state_ineligible');
    return isOkfPageStale(document) ? { reason: 'freshness_expired', contentDigest } : null;
  }

  /** The bytes of one commit, admitted only while the current head still allows that page. */
  async function readPageAtCommit(pageId: string, revision: string): Promise<NotebookPage> {
    if (suppressions.hidesPage(pageId)) throw new NotebookPageRefused('this page is not available');
    const current = pageId === OVERVIEW_PAGE_ID ? overview : (all.get(pageId) ?? null);
    if (!current) throw new NotebookPageRefused('this page was deleted');
    if (current.isSensitive) throw new NotebookPageRefused('this page is marked sensitive');
    if (!current.isOpen) throw new NotebookPageRefused('this page is closed');
    let content = current.content;
    if (revision !== stored.revision) {
      const past = await notebook.readRevisionWithSourcesAsync(revision, {
        pageIds: [pageId],
        sources: false,
      });
      const file = past.files[`${pageId}.md`];
      if (file === undefined) throw new NotebookPageRefused('not the selected page');
      content = file;
    }
    const selected = readNotebookPage(pageId, content, stored.ownerScope.kind);
    if (suppressions.hidesPage(pageId, content, selected.sourceReferences)) {
      throw new NotebookPageRefused('this page is not available');
    }
    if (selected.isSensitive) throw new NotebookPageRefused('this page is marked sensitive');
    if (!citationsStayReadable(selected))
      throw new NotebookPageRefused('what this page cites is not readable now');
    return { ...selected, isOpen: true };
  }

  return {
    ownerRoot: stored.ownerRoot,
    rawRoot: stored.rawRoot,
    ownerScope: stored.ownerScope,
    notebook,
    revision,
    knowledgeBaseId: stored.knowledgeBaseId,
    pageScopeId,
    metadata,
    pages: all,
    overview,
    navigationIds: stored.navigationIds,
    scopeSchemaText,
    sources,
    sourceTexts: new Map([...sources.keys()].map((id) => [id, pointerTexts[id] as string])),
    withholdsSources: sources.size < Object.keys(pointerTexts).length,
    suppressions,
    withheldPages,
    exclusionOf,
    readPageAtCommit,
    refresh,
  };
}
