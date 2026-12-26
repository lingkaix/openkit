import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  readOpenSources,
  readSourcesOpenToEveryMember,
  type WorkSources,
} from '../runtime/source-lineage-read.js';
import { getThreadAudience, type WorkspaceHistoryScope } from '../runtime/work-history.js';
import { fileWorkerReadNotebookOrigins } from '../storage/file-worker-client.js';
import type { NotebookComparison, NotebookIdentity } from './notebook-origins.js';

/*
 * Who may read the texts in the notebook of a Workspace.
 *
 * Every member reads the notebook. So a text enters it only when each of them may read what it came
 * from, and a person sees no text there whose origin is closed to them.
 */

/** The notebook that somebody reads or changes, and on whose authority. */
export interface NotebookView {
  readonly scope: WorkspaceHistoryScope;
  readonly repoPath: string;
  readonly identity: NotebookIdentity;
}

type ReadOpen = (work: WorkSources) => Promise<WorkSources>;

/** Tells for each text whether everything that it came from is open. A missing text is. */
async function areOpen(
  texts: readonly (WorkSources | null)[],
  readOpen: ReadOpen
): Promise<readonly boolean[]> {
  const all = (kind: keyof WorkSources) => [
    ...new Set(texts.flatMap((text) => text?.[kind] ?? [])),
  ];
  const asked = { threadIds: all('threadIds'), turnIds: all('turnIds'), itemIds: all('itemIds') };
  if (Object.values(asked).every((ids) => ids.length === 0)) return texts.map(() => true);
  const open = await readOpen(asked);
  const threadIds = new Set(open.threadIds);
  const turnIds = new Set(open.turnIds);
  const itemIds = new Set(open.itemIds);
  return texts.map(
    (text) =>
      text === null ||
      (text.threadIds.every((id) => threadIds.has(id)) &&
        text.turnIds.every((id) => turnIds.has(id)) &&
        text.itemIds.every((id) => itemIds.has(id)))
  );
}

/**
 * Single audience decision for whether Server Knowledge may enter an answer or overview for a
 * Workspace query context. Server Knowledge requires deployment administrator authority and never
 * enters a shared Workspace Thread whose readers can include non-administrators.
 */
export async function mayReadServerKnowledgeForThread(
  scope: WorkspaceHistoryScope,
  outputThreadId: string | null
): Promise<boolean> {
  if (scope.caller.kind !== 'core' && !scope.caller.isDeploymentAdministrator) return false;
  if (outputThreadId === null) return true;
  const audience = await getThreadAudience(scope, outputThreadId);
  if (!audience || audience.thread.visibility !== 'private') return false;
  return scope.caller.kind === 'core' || audience.thread.privateOwnerUserId === scope.caller.userId;
}

/**
 * Tells for each text whether this person may read everything that it came from.
 *
 * @param outputThreadId The Thread that receives the text. Its readers count too.
 */
export function mayRead(
  scope: WorkspaceHistoryScope,
  texts: readonly (WorkSources | null)[],
  outputThreadId: string | null = null
): Promise<readonly boolean[]> {
  return areOpen(texts, (work) => readOpenSources(scope, outputThreadId, work));
}

/** The work that the pages and Sources of one revision came from, or only these. It never changes. */
export async function originsAtRevision(
  { identity, repoPath, scope }: NotebookView,
  revision: string,
  paths?: readonly string[]
): Promise<readonly (WorkSources | null)[]> {
  const comparisons = [{ before: null, after: revision, paths }];
  const [found] = await fileWorkerReadNotebookOrigins(
    { repoPath, identity, comparisons },
    scope.signal
  );
  return (found?.texts ?? []).map(({ after }) => after);
}

/**
 * Tells for each comparison which paths it changes, and whether this person may read every text on
 * both of its sides, and everything that is named beside them.
 *
 * @param outputThreadId The Thread that receives the answer. Its readers count too.
 */
export async function compareForReader(
  { identity, repoPath, scope }: NotebookView,
  comparisons: readonly NotebookComparison[],
  outputThreadId: string | null = null
): Promise<readonly { readonly isVisible: boolean; readonly changedPaths: readonly string[] }[]> {
  const compared = await fileWorkerReadNotebookOrigins(
    { repoPath, identity, comparisons },
    scope.signal
  );
  const parts = compared.map(({ named, texts }) => [
    named,
    ...texts.flatMap(({ before, after }) => [before, after]),
  ]);
  const open = [...(await mayRead(scope, parts.flat(), outputThreadId))];
  return compared.map(({ texts }, index) => ({
    isVisible: open.splice(0, parts[index]?.length).every(Boolean),
    changedPaths: texts.map(({ path }) => path),
  }));
}

/**
 * What decides who sees a Proposal and whether it may enter the notebook: every page that it is
 * about, also one whose text it leaves as it is, and everything that it names.
 */
export function comparisonOfProposal(
  {
    baseRevision,
    proposedRevision,
    changedPaths,
  }: {
    readonly baseRevision: string;
    readonly proposedRevision: string;
    readonly changedPaths: readonly string[];
  },
  { sourceReferences }: { readonly sourceReferences: readonly string[] }
) {
  return {
    ...{ before: baseRevision, after: proposedRevision, paths: [...changedPaths] },
    references: sourceReferences,
  } satisfies NotebookComparison;
}

const denied = (message: string) =>
  new OperationError(WORKSPACE_ACCESS_DENIED.code, message, WORKSPACE_ACCESS_DENIED.status);

/** The same answer for a page that is closed to the reader and for one that does not exist. */
export const pageUnavailable = () => denied('This part of the notebook is not available to you.');

/** Refuses to show texts that came from work that this person may not read. */
export async function assertVisible(view: NotebookView, comparison: NotebookComparison) {
  const [change] = await compareForReader(view, [comparison]);
  if (!change?.isVisible) throw pageUnavailable();
}

/**
 * Checks a change of the notebook: the person may read every text that goes away, and every member
 * may read what each new text came from. The person who writes it may read more than the others.
 */
export async function assertPublishable(
  { identity, repoPath, scope }: NotebookView,
  comparison: NotebookComparison
): Promise<void> {
  const [compared] = await fileWorkerReadNotebookOrigins(
    { repoPath, identity, comparisons: [comparison] },
    scope.signal
  );
  // A Source keeps the Thread that it came from, and only the readers of that Thread see it.
  const pages = (compared?.texts ?? []).filter(({ path }) => !path.startsWith('@sources/'));
  const replaced = await mayRead(
    scope,
    pages.map(({ before }) => before)
  );
  if (!replaced.every(Boolean))
    throw denied('You cannot change this page, because it came from work that you may not read.');
  const added = await areOpen(
    [compared?.named ?? null, ...pages.map(({ after }) => after)],
    (work) => readSourcesOpenToEveryMember(scope, work)
  );
  if (!added.every(Boolean))
    throw denied(
      'This cannot enter the notebook, because it came from work that not every member of the Workspace may read, or that does not exist. Leave out what came from that work. When only an earlier Proposal of the page named it, remove the page and write it anew.'
    );
}
