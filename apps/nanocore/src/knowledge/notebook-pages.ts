import { basename } from 'node:path';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { formatReferenceUri } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { KnowledgeRetrievalExclusion } from '@openkit/protocol/retained';
import { readOpenSources, type WorkSources } from '../runtime/source-lineage-read.js';
import type { WorkspaceHistoryScope } from '../runtime/work-history.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { unresolvedNotebookSubjects } from './conflicts.js';
import type { ControlKnowledgeHead } from './knowledge-records.js';
import type { KnowledgeNotebook, NotebookCommitMetadata } from './notebook.js';
import {
  type OkfDocument,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringFrontmatterField,
  stringListFrontmatterField,
  validateKnowledgePageCandidate,
} from './okf.js';
import type { SourcePointer } from './source-pointers.js';
import {
  decodeWorkspaceSourcePointers,
  ensureWorkspaceKnowledgeInitialized,
  loadNotebookForHead,
  readHeadOffMain,
} from './workspace-knowledge-service.js';

/*
 * The pages of a Workspace notebook as one answer may use them.
 *
 * A page is open when everything that it cites is open, through every step: a page made from a
 * private conversation stays closed to everybody who may not read that conversation. What closes a
 * page is never told to the reader.
 */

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
}

/** A notebook at the revision that was current when it was read. */
export interface NotebookPages {
  readonly workspaceRoot: string;
  readonly notebook: KnowledgeNotebook;
  readonly revision: string;
  readonly knowledgeBaseId: string;
  readonly pageScopeId: string;
  /** The exact scope schema of this revision. */
  readonly scopeSchemaText: string;
  /** Who made this revision, from what. */
  readonly metadata: NotebookCommitMetadata;
  /** Every page except the ones for navigation. */
  readonly pages: ReadonlyMap<string, NotebookPage>;
  readonly overview: NotebookPage | null;
  /** The Sources that this answer may use. */
  readonly sources: ReadonlyMap<string, SourcePointer>;
  /** Why a page cannot be used as a fact in one of these states, or null when it can. */
  readonly exclusionOf: (
    page: NotebookPage,
    states: readonly PageState[]
  ) => Promise<PageExclusion | null>;
  /** Reads the same for this moment. Only what changed since is read again. */
  readonly refresh: () => Promise<NotebookPages>;
}

/** How many pages one step reads before other work gets its turn. */
const PAGES_PER_STEP = 8;

function readPage(id: string, content: string): Omit<NotebookPage, 'isOpen'> {
  const { document, ok } = parseOkfDocument({ path: `knowledge/pages/${id}.md`, content });
  const references = document && stringListFrontmatterField(document, 'source_refs');
  return {
    id,
    content,
    contentDigest: `sha256:${sha256Hex(content)}`,
    document: ok ? document : null,
    sensitivity: document && stringFrontmatterField(document, 'sensitivity'),
    sourceReferences: [...new Set(references ?? [])].sort((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right))
    ),
  };
}

/** The record of work that a reference names, or null for a reference of another kind. */
function workReference(
  reference: string
): { readonly kind: keyof WorkSources; readonly id: string } | null {
  const [, turnOrItem, id] = /^(turn|item):([^@]+)$/.exec(reference) ?? [];
  if (id) return { kind: turnOrItem === 'turn' ? 'turnIds' : 'itemIds', id };
  // What a Worker was given belongs to the Turn that it was given for.
  const [, turnId] = /^context-package:([^@]+)@ctxpkg_sha256_[a-f0-9]{64}$/.exec(reference) ?? [];
  return turnId ? { kind: 'turnIds', id: turnId } : null;
}

/** Collects the records of work that decide who may use these pages and Sources. */
function workBehind(
  pages: readonly Omit<NotebookPage, 'isOpen'>[],
  pointers: Iterable<SourcePointer>
): WorkSources {
  const found = {
    threadIds: new Set<string>(),
    turnIds: new Set<string>(),
    itemIds: new Set<string>(),
  };
  for (const { source } of pointers) {
    if (source.originatingThreadId) found.threadIds.add(source.originatingThreadId);
    if (source.originatingTurnId) found.turnIds.add(source.originatingTurnId);
  }
  for (const { sourceReferences } of pages)
    for (const reference of sourceReferences) {
      const work = workReference(reference);
      if (work) found[work.kind].add(work.id);
    }
  return {
    threadIds: [...found.threadIds],
    turnIds: [...found.turnIds],
    itemIds: [...found.itemIds],
  };
}

/** Everything that one revision holds, before anybody's authority counts. */
interface StoredNotebook {
  readonly head: ControlKnowledgeHead;
  readonly workspaceRoot: string;
  readonly notebook: KnowledgeNotebook;
  readonly scopeSchemaText: string;
  readonly metadata: NotebookCommitMetadata;
  readonly read: readonly Omit<NotebookPage, 'isOpen'>[];
  readonly pointers: ReadonlyMap<string, SourcePointer>;
}

async function readStored(
  { dataRoot, owner: { workspaceId }, signal }: WorkspaceHistoryScope,
  head: ControlKnowledgeHead
): Promise<StoredNotebook> {
  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const { notebook, scopeSchemaText } = await loadNotebookForHead(workspaceRoot, head, signal);
  const { entries } = await notebook.inspectRevisionAsync(head.notebookCommit);
  const pageIds = Object.keys(entries)
    .map((path) => path.slice(0, -'.md'.length))
    .filter((id) => id === OVERVIEW_PAGE_ID || !['index', 'log'].includes(basename(id)));
  const { files, metadata, sources } = await notebook.readRevisionWithSourcesAsync(
    head.notebookCommit,
    { pageIds, sources: true }
  );
  const read: Omit<NotebookPage, 'isOpen'>[] = [];
  for (const id of pageIds) {
    read.push(readPage(id, files[`${id}.md`] as string));
    if (read.length % PAGES_PER_STEP === 0) await yieldToMain();
  }
  const pointers = decodeWorkspaceSourcePointers(workspaceId, head, scopeSchemaText, sources ?? {});
  signal?.throwIfAborted();
  return { head, workspaceRoot, notebook, scopeSchemaText, metadata, read, pointers };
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
  outputThreadId: string | null
): Promise<NotebookPages> {
  return readCurrent(scope, outputThreadId, null);
}

async function readCurrent(
  scope: WorkspaceHistoryScope,
  outputThreadId: string | null,
  earlier: StoredNotebook | null
): Promise<NotebookPages> {
  const { dataRoot, caller, owner, signal } = scope;
  const { workspaceId } = owner;
  const current = await readHeadOffMain(dataRoot, workspaceId, caller, { signal });
  const head =
    current.head ??
    (await ensureWorkspaceKnowledgeInitialized(
      dataRoot,
      workspaceId,
      caller,
      current.workspaceName,
      signal
    ));
  const stored =
    earlier && isDeepStrictEqual(earlier.head, head) ? earlier : await readStored(scope, head);
  const { workspaceRoot, notebook, scopeSchemaText, metadata, read, pointers } = stored;
  const revision = head.notebookCommit;
  const open = await readOpenSources(scope, outputThreadId, workBehind(read, pointers.values()));
  const openWork = {
    threadIds: new Set(open.threadIds),
    turnIds: new Set(open.turnIds),
    itemIds: new Set(open.itemIds),
  };
  const sources = new Map(
    [...pointers].filter(
      ([
        ,
        {
          source: { originatingThreadId, originatingTurnId },
        },
      ]) =>
        (!originatingThreadId || openWork.threadIds.has(originatingThreadId)) &&
        (!originatingTurnId || openWork.turnIds.has(originatingTurnId))
    )
  );
  const digestOf = (from: ReadonlyMap<string, SourcePointer>) =>
    new Map([...from].map(([id, { source }]) => [id, source.contentDigest]));
  const openDigests = digestOf(sources);
  const registeredSources = digestOf(pointers);
  const pageScopeId = `page/workspace/${workspaceId}/${head.knowledgeBaseId}`;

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
      (document.reserved || stringListFrontmatterField(document, 'source_refs') !== null) &&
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
            !['restricted', 'confidential'].includes(target.sensitivity) &&
            isOpen(target)
          );
        }
        // A public address names nothing that this server keeps from anybody.
        return /^https?:\/\//.test(reference);
      });
    decided.set(page.id, answer);
    return answer;
  }
  const all = new Map(read.map((page) => [page.id, { ...page, isOpen: isOpen(page) }]));
  const overview = all.get(OVERVIEW_PAGE_ID) ?? null;
  all.delete(OVERVIEW_PAGE_ID);

  const contradicted = unresolvedNotebookSubjects(all, pageScopeId);
  const knowledgeIds = new Set(
    [...all.values()].flatMap(({ document }) =>
      document ? [stringFrontmatterField(document, 'openkit_entry_id') ?? document.conceptId] : []
    )
  );

  /** Whether an Agent wrote these bytes on the authority of a person. The page cannot claim it. */
  async function isDelegated({ id }: NotebookPage): Promise<boolean> {
    const { metadata } = await notebook.introducingRevisionAsync(revision, `${id}.md`);
    const { producer, authority } = metadata;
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
    const { document, sensitivity } = page;
    if (sensitivity === 'restricted' || sensitivity === 'confidential')
      return { reason: 'sensitive_content', contentDigest: null };
    const contentDigest = page.isOpen ? page.contentDigest : null;
    const lower = (
      eligibilityReason: NonNullable<PageExclusion['eligibilityReason']>
    ): PageExclusion => ({
      reason: 'lower_conformance',
      contentDigest,
      ...(contentDigest ? { eligibilityReason } : {}),
    });
    if (!document) return lower('parse_invalid');
    const { conformance, errors } = validateKnowledgePageCandidate({
      path: `knowledge/pages/${page.id}.md`,
      content: page.content,
      pageScopeId,
      scopeSchemaText,
      registeredSources,
      knowledgeIds,
      // Whatever an open page cites was found.
      resolvedReferences: new Set(page.isOpen ? page.sourceReferences : []),
    });
    if (conformance !== 'scope-schema-valid') return lower('scope_conformance_failed');
    if (!page.isOpen) return { reason: 'policy_excluded', contentDigest: null };
    if (errors.length > 0) return lower('validation_errors');
    const field = (name: string) => stringFrontmatterField(document, name);
    const state = field('openkit_status') as PageState;
    const reference = formatReferenceUri({ scopeId: pageScopeId, objectId: page.id });
    if (
      state === 'active' &&
      (contradicted.has(reference) ||
        (['Claim', 'Observation'].includes(field('type') ?? '') &&
          field('conflict_status') === 'unresolved'))
    )
      return lower('active_conflict_unresolved');
    if (!states.includes(state)) return lower('state_not_selected');
    const review = field('review_state');
    if (
      review !== 'accepted' &&
      review !== 'user-authored' &&
      !(review === 'delegated' && (await isDelegated(page)))
    )
      return lower('review_state_ineligible');
    return ['stale', 'expired'].includes(field('freshness') ?? '')
      ? { reason: 'freshness_expired', contentDigest }
      : null;
  }

  return {
    workspaceRoot,
    notebook,
    revision,
    knowledgeBaseId: head.knowledgeBaseId,
    pageScopeId,
    scopeSchemaText,
    metadata,
    pages: all,
    overview,
    sources,
    exclusionOf,
    refresh: () => readCurrent(scope, outputThreadId, stored),
  };
}
