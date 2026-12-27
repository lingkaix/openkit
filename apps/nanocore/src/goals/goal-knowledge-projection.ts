import { GoalBoardChangeProposalSchema, type GoalView } from '@openkit/protocol/retained';
import { workspaceHistory } from '../history/work-history.js';
import { OVERVIEW_PAGE_ID, readNotebookPages } from '../knowledge/notebook-pages.js';
import type { StorageCaller } from '../storage/storage-caller.js';

const normalizePageId = (pageRef: string): string =>
  pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;

function hasAnyKnowledgePageReference(view: GoalView): boolean {
  if (view.cards.some((card) => card.designatedKnowledgePages.length > 0)) return true;
  for (const request of view.requests) {
    if (request.exactIntent.operation !== 'goal.change.propose') continue;
    const parsed = GoalBoardChangeProposalSchema.safeParse(request.exactIntent);
    if (!parsed.success) continue;
    if (
      parsed.data.operations.some(
        (op) =>
          (op.op === 'card.create' || op.op === 'card.edit') &&
          (op.designatedKnowledgePages?.length ?? 0) > 0
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Filters `designatedKnowledgePages` on a projected `GoalView` against the current Workspace
 * Knowledge notebook for `caller` and optional `outputThreadId`, marking `detailsWithheld: true`
 * on any affected card and on the view whenever a page is unreadable, suppressed, or withheld.
 */
export async function projectGoalKnowledgePages<T extends GoalView>(
  dataRoot: string,
  view: T,
  caller: StorageCaller,
  options: {
    readonly outputThreadId?: string | null | undefined;
    readonly toModel?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {}
): Promise<T> {
  const { goal } = view;
  if (!goal || !hasAnyKnowledgePageReference(view)) return view;
  const toModel = options.toModel ?? false;
  const notebook = await readNotebookPages(
    {
      ...workspaceHistory(dataRoot, goal.workspaceId, caller),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    options.outputThreadId ?? goal.threadId,
    goal.goalId
  );
  const withheld = notebook.withheldPages(toModel);
  const canReadPage = (pageRef: string): boolean => {
    const id = normalizePageId(pageRef);
    if (notebook.suppressions.hidesPage(id)) return false;
    const page = id === OVERVIEW_PAGE_ID ? notebook.overview : notebook.pages.get(id);
    if (!page || !page.isOpen || withheld.has(page.id)) return false;
    if (toModel && page.isSensitive) return false;
    return true;
  };

  let changed = false;
  let viewWithheld = Boolean(view.detailsWithheld);
  const withheldCardIds = new Set<string>();
  const cards = view.cards.map((card) => {
    if (card.designatedKnowledgePages.length === 0) return card;
    const visiblePages = card.designatedKnowledgePages.filter(canReadPage);
    if (visiblePages.length === card.designatedKnowledgePages.length) return card;
    changed = true;
    viewWithheld = true;
    withheldCardIds.add(card.cardId);
    return {
      ...card,
      designatedKnowledgePages: visiblePages,
      detailsWithheld: true,
    };
  });

  const requests = view.requests.map((request) => {
    if (request.exactIntent.operation !== 'goal.change.propose') return request;
    const parsed = GoalBoardChangeProposalSchema.safeParse(request.exactIntent);
    if (!parsed.success) return request;
    const allReadable = parsed.data.operations.every((op) => {
      if (op.op !== 'card.create' && op.op !== 'card.edit') return true;
      if (op.designatedKnowledgePages === undefined) return true;
      if (op.op === 'card.edit' && withheldCardIds.has(op.cardId)) return false;
      return op.designatedKnowledgePages.every(canReadPage);
    });
    if (allReadable) return request;
    changed = true;
    viewWithheld = true;
    return {
      ...request,
      exactIntent: {},
    };
  });

  if (!changed) return view;
  return {
    ...view,
    cards,
    requests,
    ...(viewWithheld ? { detailsWithheld: true } : {}),
  };
}
