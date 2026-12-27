import { allocateEntityId } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { RetrieveKnowledgeRequestSchema } from '@openkit/protocol/retained';
import type { StoredKnowledgeTrace } from '../history/retained-work-metadata-v1.js';
import { getTurnKnowledge, type WorkspaceHistoryScope } from '../history/work-history.js';
import { keepTrace, selectionFacts, type WorkspaceKnowledgeAsker } from './knowledge-retrieval.js';
import { readMemoryPages } from './memory-pages.js';
import {
  type NotebookPage,
  type NotebookPages,
  OVERVIEW_PAGE_ID,
  readNotebookPages,
} from './notebook-pages.js';
import { readTurnRetrievalTraces } from './retrieval-traces.js';
import { readServerNotebookPages } from './server-knowledge-service.js';

/*
 * The Knowledge that work was given, and what became of it since.
 *
 * Every page that a model gets to answer running work is recorded on the Turn of that work when it is
 * given: a search records what it selects, and `recordGivenPages` records any other page. An answer
 * can rest on each of them, whether it names them or not. So whoever uses an earlier answer again
 * asks this record, and never the text of the answer. A maintenance run is no answer: it records only
 * its searches, on its own Turn.
 *
 * An answer that was published stays in its conversation, also when a page behind it changes or is
 * withdrawn. The model that builds on it is told which page that is. Only the answer of a run that is
 * still going on waits for this: it is not published on a page that somebody else changed meanwhile.
 *
 * The files of the record can be lost, so the Turn names each of them in its database (`keepTrace`). A
 * Turn that was given nothing names none. A lost record is told as one, and never reads as nothing.
 */

/** One page that a Turn was given, with the bytes that it had then. */
export interface GivenPage {
  readonly ownerKind: NotebookPages['ownerScope']['kind'];
  readonly pageScopeId: string;
  readonly id: string;
  readonly revision: string;
  readonly contentDigest: string;
  readonly sourceReferences: readonly string[];
  /** Omitted when given in full; `'navigation-overview'` when only its overview line was shown. */
  readonly delivery?: 'navigation-overview' | undefined;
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
 * @returns The ids of the new records.
 */
export async function recordGivenPages(
  asker: Omit<WorkspaceKnowledgeAsker, 'assertCurrent' | 'toModel'>,
  query: string,
  pages: readonly GivenPage[]
): Promise<readonly string[]> {
  const request = RetrieveKnowledgeRequestSchema.parse({ query });
  const recorded: string[] = [];
  for (const pageScopeId of new Set(pages.map((page) => page.pageScopeId))) {
    const given = pages.filter((page) => page.pageScopeId === pageScopeId);
    const revisions = new Set(given.map(({ revision }) => revision));
    const [{ ownerKind, revision }] = given as [GivenPage];
    const notebook = { ownerKind, pageScopeId, revision: revisions.size === 1 ? revision : null };
    const traceId = allocateEntityId('krt');
    await keepTrace(asker.scope, {
      ...selectionFacts(asker, notebook, request),
      traceId,
      selected: given.map((page) => ({
        reference: { scopeId: pageScopeId, objectId: page.id },
        revision: page.revision,
        contentDigest: page.contentDigest,
        sourceReferences: [...page.sourceReferences],
        ...(page.delivery ? { delivery: page.delivery } : {}),
      })),
      excluded: [],
    });
    recorded.push(traceId);
  }
  return recorded;
}

/** A Turn, by the ids that lead to its record. */
export interface TurnPlace {
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * What became of a page since work was given it. It names the page by its id alone: a new title is
 * text that nobody has read yet.
 */
export interface PageChange {
  readonly notebook: GivenPage['ownerKind'];
  readonly pageId: string;
  /** A withdrawn page was removed, or is not open any more to these readers or to a model. */
  readonly state: 'changed' | 'withdrawn';
}

/** What one Turn was given, and what became of that since. */
export interface TurnKnowledge {
  readonly pages: readonly GivenPage[];
  /** Pages that say something else now, each once. */
  readonly changes: readonly PageChange[];
  /** False when nobody can tell, because the record or a notebook cannot be read. */
  readonly isChecked: boolean;
}

export type GivenKnowledge = ReturnType<typeof openGivenKnowledge>;

/**
 * Reads what Turns were given, and compares it with the notebooks of this moment.
 *
 * The answers of these Turns are for `outputThreadId`, so what its readers may read counts.
 */
export function openGivenKnowledge(
  history: WorkspaceHistoryScope,
  outputThreadId: string,
  userId: string
) {
  const { caller, dataRoot, owner, signal } = history;
  const { workspaceId } = owner;
  /** Turns that ended get no new record, so each is read once. */
  const ended = new Map<string, readonly GivenPage[] | null>();
  /** The notebooks as the last comparison met them. The next one reads only what changed. */
  const notebooks = new Map<GivenPage['ownerKind'], NotebookPages>();

  const read = {
    workspace: () => readNotebookPages(history, outputThreadId),
    server: () => readServerNotebookPages(history),
    user: () => readMemoryPages({ caller, dataRoot, signal, userId }),
  };
  async function readNotebooks(pages: readonly GivenPage[]): Promise<void> {
    for (const ownerKind of new Set(pages.map((page) => page.ownerKind)))
      notebooks.set(ownerKind, await (notebooks.get(ownerKind)?.refresh() ?? read[ownerKind]()));
  }

  async function pagesOf(
    { threadId, turnId }: TurnPlace,
    named: readonly StoredKnowledgeTrace[]
  ): Promise<readonly GivenPage[]> {
    const traces = await readTurnRetrievalTraces(
      dataRoot,
      workspaceId,
      threadId,
      turnId,
      named,
      signal
    );
    return traces.flatMap((trace) =>
      trace.selected.map(({ reference, revision, contentDigest, sourceReferences, delivery }) => ({
        ownerKind: trace.retrievalParameters.sourceScope,
        pageScopeId: reference.scopeId,
        id: reference.objectId,
        revision,
        contentDigest,
        sourceReferences,
        ...(delivery ? { delivery } : {}),
      }))
    );
  }

  /** The pages that a Turn was given, or null when its record is lost. */
  async function givenTo(place: TurnPlace): Promise<readonly GivenPage[] | null> {
    const known = ended.get(place.turnId);
    if (known !== undefined) return known;
    const { isEnded, isLost, traces } = await getTurnKnowledge(history, place.turnId);
    let pages: readonly GivenPage[] | null = null;
    try {
      if (isLost) throw new Error('A Turn lost the list of what it was given.');
      // A Turn from before the list names nothing.
      pages = await pagesOf(place, traces ?? []);
    } catch (error) {
      signal?.throwIfAborted();
      logRedactedErrorCause('turn_knowledge_lost', error, { workspaceId, turnId: place.turnId });
    }
    if (isEnded) ended.set(place.turnId, pages);
    return pages;
  }

  return {
    /** Tells what became of the Knowledge behind earlier Turns. What it cannot read, it says. */
    knowledgeOf: async (
      places: Iterable<TurnPlace>
    ): Promise<ReadonlyMap<string, TurnKnowledge>> => {
      const given = new Map<string, readonly GivenPage[] | null>();
      for (const place of places) given.set(place.turnId, await givenTo(place));
      const changes = new Map<string, PageChange | null>();
      let isRead = true;
      try {
        const pages = [...given.values()].flatMap((entry) => entry ?? []);
        await readNotebooks(pages);
        const withheldByOwner = new Map<GivenPage['ownerKind'], ReadonlySet<string>>();
        const withheldOf = (notebook: NotebookPages): ReadonlySet<string> => {
          const existing = withheldByOwner.get(notebook.ownerScope.kind);
          if (existing) return existing;
          const computed = notebook.withheldPages(true);
          withheldByOwner.set(notebook.ownerScope.kind, computed);
          return computed;
        };
        for (const page of pages) {
          const key = JSON.stringify(page);
          if (changes.has(key)) continue;
          const notebook = notebooks.get(page.ownerKind) as NotebookPages;
          changes.set(key, await changeOf(notebook, page, withheldOf(notebook)));
        }
      } catch (error) {
        signal?.throwIfAborted();
        logRedactedErrorCause('given_knowledge_not_compared', error, { workspaceId });
        isRead = false;
      }
      return new Map(
        [...given].map(([turnId, pages]) => [
          turnId,
          {
            pages: pages ?? [],
            changes: eachOnce(
              (pages ?? []).flatMap((page) => changes.get(JSON.stringify(page)) ?? [])
            ),
            isChecked: pages !== null && (isRead || pages.length === 0),
          },
        ])
      );
    },
    /** Follows what one running Turn is given itself, until its answer is published. */
    follow: (place: TurnPlace) => {
      /** Records of pages that did not reach the work itself. */
      const ignored = new Set<string>();
      /** The revisions that the work itself published, in order. */
      const published = new Map<GivenPage['ownerKind'], string[]>();
      /** The stale pages that the last check found, by their record. */
      let last = new Map<string, PageChange>();
      /** Those of them that the work was told about. */
      const told = new Set<string>();
      /** The records from before a Tool call that has not succeeded. Those after it are its own. */
      let beforeCall: ReadonlySet<string> | null = null;

      /** The records of this Turn, after those of a failed call were left out. */
      async function recorded(): Promise<readonly StoredKnowledgeTrace[]> {
        const { traces } = await getTurnKnowledge(history, place.turnId);
        if (!traces) throw new Error('A running Turn lost the list of what it was given.');
        if (beforeCall) for (const { id } of traces) if (!beforeCall.has(id)) ignored.add(id);
        beforeCall = null;
        return traces;
      }
      return {
        /** Leaves out records of pages that stand only behind an earlier answer that the work read. */
        ignore: (traceIds: readonly string[]): void => {
          for (const id of traceIds) ignored.add(id);
        },
        /**
         * Runs one Tool call, one at a time. When it throws or its result is an error, no page
         * behind it reached the work.
         */
        call: async <T extends { readonly isError?: boolean }>(
          run: () => Promise<T>
        ): Promise<T> => {
          beforeCall = new Set((await recorded()).map(({ id }) => id));
          const result = await run();
          if (!result.isError) beforeCall = null;
          return result;
        },
        /** Says that the work itself published this revision of a notebook. */
        published: (ownerKind: GivenPage['ownerKind'], revision: string): void => {
          published.set(ownerKind, [...(published.get(ownerKind) ?? []), revision]);
        },
        /**
         * The pages that the work does not know any more, because somebody else changed or withdrew
         * them after it got them. A lost record is an error here: the answer is not published yet.
         */
        stale: async (): Promise<PageChange[]> => {
          const records = (await recorded()).filter(({ id }) => !ignored.has(id));
          const pages = await pagesOf(place, records);
          await readNotebooks(pages);
          const changes = new Map<string, { change: PageChange; at: number }>();
          const current = new Map<string, number>();
          const withheldByOwner = new Map<GivenPage['ownerKind'], ReadonlySet<string>>();
          const withheldOf = (notebook: NotebookPages): ReadonlySet<string> => {
            const existing = withheldByOwner.get(notebook.ownerScope.kind);
            if (existing) return existing;
            const computed = notebook.withheldPages(true);
            withheldByOwner.set(notebook.ownerScope.kind, computed);
            return computed;
          };
          for (const [at, page] of pages.entries()) {
            const notebook = notebooks.get(page.ownerKind) as NotebookPages;
            const change = await changeOf(notebook, page, withheldOf(notebook));
            if (change && !(await isOwnChange(notebook, page, published.get(page.ownerKind) ?? [])))
              changes.set(JSON.stringify(page), { change, at });
            else if (!page.delivery) current.set(nameOf(page), at);
          }
          // Whoever was told about a page knows it when a later call gave what it says now.
          const stale = [...changes].filter(
            ([key, { change, at }]) => !(told.has(key) && (current.get(nameOf(change)) ?? -1) > at)
          );
          last = new Map(stale.map(([key, { change }]) => [key, change]));
          return eachOnce([...last.values()]);
        },
        /** Says that the work was told about these stale pages of the last check. */
        told: (changes: readonly PageChange[]): void => {
          const names = new Set(changes.map(nameOf));
          for (const [key, change] of last) if (names.has(nameOf(change))) told.add(key);
        },
      };
    },
  };
}

/** Names a page among the notebooks that one answer can use. */
const nameOf = (page: GivenPage | PageChange): string =>
  'pageId' in page ? `${page.notebook}/${page.pageId}` : `${page.ownerKind}/${page.id}`;

/** These changes without the ones that name a page again (`withdrawn` wins over `changed`). */
export const eachOnce = (changes: readonly PageChange[]): PageChange[] => {
  const byName = new Map<string, PageChange>();
  for (const change of changes) {
    const key = nameOf(change);
    if (byName.get(key)?.state !== 'withdrawn') byName.set(key, change);
  }
  return [...byName.values()];
};

/** The page as these readers and a model may read it now. */
function openPage(notebook: NotebookPages, { id, pageScopeId }: GivenPage): NotebookPage | null {
  const page = id === OVERVIEW_PAGE_ID ? notebook.overview : notebook.pages.get(id);
  return page?.isOpen && !page.isSensitive && pageScopeId === notebook.pageScopeId ? page : null;
}

/** The text of a page at a revision, or null when that revision does not have the page. */
async function textAt(
  { notebook }: NotebookPages,
  { id }: GivenPage,
  revision: string
): Promise<string | null> {
  const path = `${id}.md`;
  const { entries } = await notebook.inspectRevisionAsync(revision);
  if (!Object.hasOwn(entries, path)) return null;
  return (await notebook.readRevisionAsync(revision, [path])).files[path] ?? null;
}

/**
 * Whether a page says all that it said. Each new page adds a line to the overview, which is no change.
 * Everything else that the overview said has to stand there still, in its order and as often.
 */
function stillSays({ id }: GivenPage, now: string | null, before: string | null): boolean {
  if (now === before) return true;
  if (now === null || before === null || id !== OVERVIEW_PAGE_ID) return false;
  const lines = now.split('\n');
  let next = 0;
  return before.split('\n').every((line) => {
    if (line.trim() === '') return true;
    next = lines.indexOf(line, next) + 1;
    return next > 0;
  });
}

/**
 * Single decision for whether a page delivered only in the Assistant's navigation overview may no
 * longer be used. Returns `'suppressed'` when hidden by a mask, forget, or forgotten Source/digest
 * (`A-KNW-27`), `'access_denied'` when the page's audience closed or it became sensitive, or `null`
 * when still usable (including plain text edits or ordinary removal).
 */
export function deliveredOverviewPageWithdrawal(
  notebook: NotebookPages,
  page: GivenPage,
  withheld: ReadonlySet<string> = notebook.withheldPages(true)
): 'suppressed' | 'access_denied' | null {
  if (
    notebook.suppressions.hidesPage(page.id, undefined, page.sourceReferences, page.contentDigest)
  ) {
    return 'suppressed';
  }
  const current = page.id === OVERVIEW_PAGE_ID ? notebook.overview : notebook.pages.get(page.id);
  // Ordinary removal or rename of a page only listed in the navigation overview does not mark
  // earlier answers outdated, while masking, forgetting, sensitivity, or closure does.
  if (!current) return null;
  if (
    page.pageScopeId !== notebook.pageScopeId ||
    !current.isOpen ||
    current.isSensitive ||
    withheld.has(page.id)
  ) {
    return 'access_denied';
  }
  return null;
}

/**
 * Single check for whether a previously delivered page (navigation-overview entry or full page)
 * has since been masked, forgotten, restricted, or withdrawn under the notebook's current state.
 */
export function isDeliveredPageWithdrawn(
  notebook: NotebookPages,
  page: GivenPage,
  withheld: ReadonlySet<string> = notebook.withheldPages(true)
): boolean {
  if (page.delivery === 'navigation-overview') {
    return deliveredOverviewPageWithdrawal(notebook, page, withheld) !== null;
  }
  if (
    notebook.suppressions.hidesPage(page.id, undefined, page.sourceReferences, page.contentDigest)
  ) {
    return true;
  }
  return openPage(notebook, page) === null || withheld.has(page.id);
}

/** Tells what became of one page, or null when it still says what it said. */
async function changeOf(
  notebook: NotebookPages,
  page: GivenPage,
  withheld: ReadonlySet<string>
): Promise<PageChange | null> {
  const name = { notebook: page.ownerKind, pageId: page.id };
  if (page.delivery === 'navigation-overview') {
    return deliveredOverviewPageWithdrawal(notebook, page, withheld)
      ? { ...name, state: 'withdrawn' }
      : null;
  }
  const now = openPage(notebook, page);
  if (!now) return { ...name, state: 'withdrawn' };
  if (now.contentDigest === page.contentDigest) return null;
  // Only an overview can say the same with another text.
  if (
    page.id === OVERVIEW_PAGE_ID &&
    stillSays(page, now.content, await textAt(notebook, page, page.revision))
  )
    return null;
  return { ...name, state: 'changed' };
}

/** Whether these own revisions are all that changed a page. */
async function isOwnChange(
  notebook: NotebookPages,
  page: GivenPage,
  own: readonly string[]
): Promise<boolean> {
  if (own.length === 0) return false;
  let expected = await textAt(notebook, page, page.revision);
  for (const revision of own) {
    const { parentRevision } = await notebook.notebook.inspectRevisionAsync(revision);
    const before = parentRevision ? await textAt(notebook, page, parentRevision) : null;
    if (stillSays(page, before, expected)) expected = await textAt(notebook, page, revision);
  }
  return stillSays(page, openPage(notebook, page)?.content ?? null, expected);
}
