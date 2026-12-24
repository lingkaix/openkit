import { allocateEntityId } from '@openkit/protocol';
import { RetrieveKnowledgeRequestSchema } from '@openkit/protocol/retained';
import { getTurnKnowledge, type WorkspaceHistoryScope } from '../runtime/work-history.js';
import { readTurnRetrievalTraces } from '../storage/retrieval-traces.js';
import { keepTrace, selectionFacts, type WorkspaceKnowledgeAsker } from './knowledge-retrieval.js';
import { readMemoryPages } from './memory-pages.js';
import { NotebookError } from './notebook-error.js';
import {
  type NotebookPage,
  type NotebookPages,
  OVERVIEW_PAGE_ID,
  readNotebookPages,
} from './notebook-pages.js';
import { readServerNotebookPages } from './server-knowledge-service.js';

/*
 * The Knowledge that work was given, and whether it still holds.
 *
 * Every page that a model gets to answer running work is recorded on the Turn of that work when it is
 * given: a search records what it selects, and `recordGivenPages` records any other page. An answer
 * can rest on each of them, whether it names them or not. So whoever uses an earlier answer again
 * asks this record, and never the text of the answer. A maintenance run is no answer: it records only
 * its searches, on its own Turn.
 *
 * The files of the record can be lost, so the Turn names each of them in its database (`keepTrace`). A
 * Turn that was given nothing names none, and a Turn whose record cannot be proven is an error.
 */

/** One page that a Turn was given, with the bytes that it had then. */
export interface GivenPage {
  readonly ownerKind: NotebookPages['ownerScope']['kind'];
  readonly pageScopeId: string;
  readonly id: string;
  readonly revision: string;
  readonly contentDigest: string;
  readonly sourceReferences: readonly string[];
}

/** The pages of one notebook, as a record of them names them. */
export const givenPagesOf = (
  { ownerScope, pageScopeId, revision }: NotebookPages,
  pages: readonly NotebookPage[]
): GivenPage[] =>
  pages.map(({ id, contentDigest, sourceReferences }) => ({
    ownerKind: ownerScope.kind,
    pageScopeId,
    id,
    revision,
    contentDigest,
    sourceReferences,
  }));

/**
 * Records pages that running work is given without a search. Call it before the work can use them.
 *
 * @param query The question or the words for which the work got them.
 */
export async function recordGivenPages(
  asker: Omit<WorkspaceKnowledgeAsker, 'assertCurrent' | 'toModel'>,
  query: string,
  pages: readonly GivenPage[]
): Promise<void> {
  const request = RetrieveKnowledgeRequestSchema.parse({ query });
  for (const pageScopeId of new Set(pages.map((page) => page.pageScopeId))) {
    const given = pages.filter((page) => page.pageScopeId === pageScopeId);
    const revisions = new Set(given.map(({ revision }) => revision));
    const [{ ownerKind, revision }] = given as [GivenPage];
    const notebook = { ownerKind, pageScopeId, revision: revisions.size === 1 ? revision : null };
    await keepTrace(asker.scope, {
      ...selectionFacts(asker, notebook, request),
      traceId: allocateEntityId('krt'),
      selected: given.map((page) => ({
        reference: { scopeId: pageScopeId, objectId: page.id },
        revision: page.revision,
        contentDigest: page.contentDigest,
        sourceReferences: [...page.sourceReferences],
      })),
      excluded: [],
    });
  }
}

/** A Turn, by the ids that lead to its record. */
export interface TurnPlace {
  readonly threadId: string;
  readonly turnId: string;
}

export type GivenKnowledge = ReturnType<typeof openGivenKnowledge>;

/**
 * Reads what Turns were given, and compares it with the notebooks of this moment.
 *
 * The answers of these Turns are for `outputThreadId`, so what its readers may read counts. A record
 * or a notebook that cannot be read is an error, never an answer.
 */
export function openGivenKnowledge(
  history: WorkspaceHistoryScope,
  outputThreadId: string,
  userId: string
) {
  const { caller, dataRoot, owner, signal } = history;
  /** Turns that ended get no new record, so each is read once. */
  const given = new Map<string, readonly GivenPage[]>();
  /** The notebooks as the last comparison met them. The next one reads only what changed. */
  const notebooks = new Map<GivenPage['ownerKind'], NotebookPages>();
  /** The revisions that the work itself published, in order. */
  const published = new Map<GivenPage['ownerKind'], string[]>();

  async function givenTo({ threadId, turnId }: TurnPlace): Promise<readonly GivenPage[] | null> {
    const known = given.get(turnId);
    if (known) return known;
    const { isEnded, traces: named } = await getTurnKnowledge(history, turnId);
    if (!named) return null;
    const traces = await readTurnRetrievalTraces(
      dataRoot,
      owner.workspaceId,
      threadId,
      turnId,
      named,
      signal
    );
    const pages = traces.flatMap(({ retrievalParameters, selected }) =>
      selected.map(({ reference, revision, contentDigest, sourceReferences }) => ({
        ownerKind: retrievalParameters.sourceScope,
        pageScopeId: reference.scopeId,
        id: reference.objectId,
        revision,
        contentDigest,
        sourceReferences,
      }))
    );
    if (isEnded) given.set(turnId, pages);
    return pages;
  }

  const read = {
    workspace: () => readNotebookPages(history, outputThreadId),
    server: () => readServerNotebookPages(history),
    user: () => readMemoryPages({ caller, dataRoot, signal, userId }),
  };

  return {
    /**
     * The pages that one Turn was given until now. A Turn without Knowledge has none. When it is null,
     * nobody knows them, and nothing that the Turn says may be used.
     */
    givenTo,
    /** Says that the work itself published this revision. What it changed there was not withdrawn. */
    published: (ownerKind: GivenPage['ownerKind'], revision: string): void => {
      published.set(ownerKind, [...(published.get(ownerKind) ?? []), revision]);
    },
    /** Those of these pages that were withdrawn: closed, removed, or no longer saying what they said. */
    withdrawn: async (pages: readonly GivenPage[]): Promise<ReadonlySet<GivenPage>> => {
      for (const ownerKind of new Set(pages.map((page) => page.ownerKind))) {
        notebooks.set(ownerKind, await (notebooks.get(ownerKind)?.refresh() ?? read[ownerKind]()));
      }
      const verdicts = new Map<string, boolean>();
      const withdrawn = new Set<GivenPage>();
      for (const page of pages) {
        const key = JSON.stringify(page);
        const notebook = notebooks.get(page.ownerKind) as NotebookPages;
        const own = published.get(page.ownerKind) ?? [];
        const holds = verdicts.get(key) ?? (await isCurrent(notebook, page, own));
        verdicts.set(key, holds);
        if (!holds) withdrawn.add(page);
      }
      return withdrawn;
    },
  };
}

/** Whether a page is open and still says what it said, but for what these own revisions changed. */
async function isCurrent(
  { notebook, overview, pageScopeId, pages }: NotebookPages,
  page: GivenPage,
  own: readonly string[]
): Promise<boolean> {
  const isOverview = page.id === OVERVIEW_PAGE_ID;
  const now = isOverview ? overview : pages.get(page.id);
  if (page.pageScopeId !== pageScopeId || !now?.isOpen || now.isSensitive) return false;
  if (now.contentDigest === page.contentDigest) return true;

  const path = `${page.id}.md`;
  const textAt = async (revision: string): Promise<string | undefined> =>
    Object.hasOwn((await notebook.inspectRevisionAsync(revision)).entries, path)
      ? (await notebook.readRevisionAsync(revision, [path])).files[path]
      : undefined;
  /** Each new page adds a line to the overview. That takes nothing back. */
  const stillSays = (text: string, before: string): boolean => {
    if (text === before) return true;
    const lines = new Set(text.split('\n'));
    return isOverview && before.split('\n').every((line) => line.trim() === '' || lines.has(line));
  };
  try {
    let expected = await textAt(page.revision);
    for (const revision of own) {
      const { parentRevision } = await notebook.inspectRevisionAsync(revision);
      const before = parentRevision ? await textAt(parentRevision) : undefined;
      if (expected !== undefined && before !== undefined && stillSays(before, expected))
        expected = await textAt(revision);
    }
    return expected !== undefined && stillSays(now.content, expected);
  } catch (error) {
    if (error instanceof NotebookError) return false;
    throw error;
  }
}
