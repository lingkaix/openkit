import type {
  ATTENTION_OPERATION_DEFINITIONS,
  AttentionListRow,
  HumanAttentionAction,
  HumanAttentionRow,
} from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { boundedJsonText } from './bounded-read-text.js';
import type { AdmittedOperationContext, FamilyImplementations } from './operation-contract.js';
import { GOAL_COORDINATOR_AGENT_ID } from './runtime/core-run-turns.js';
import type { TurnStart } from './runtime/history-operations.js';
import { readTurnStarts, workspaceHistory } from './runtime/work-history.js';

/** Whose attention is asked for. */
export interface AttentionRequest {
  readonly workspaceId: string;
  readonly context: AdmittedOperationContext;
  /** Asks for these Threads only. */
  readonly threadIds?: readonly string[] | undefined;
}

/**
 * Reads what waits for a person in the records of one owner.
 *
 * An owner returns a row only when this caller may take part in the decision. A row that names a
 * Turn needs no check of its Thread: `presentAttention` leaves out every Thread that the caller may
 * not see. The list also adds who started the Turn, bounds the texts and sorts.
 */
export type AttentionSource = (request: AttentionRequest) => Promise<readonly HumanAttentionRow[]>;

/** Opens the Thread of a row. */
export function openThreadAction(threadId: string): HumanAttentionAction {
  return {
    kind: 'open_thread',
    label: 'Open thread',
    method: 'GET',
    href: `/threads/${threadId}`,
  };
}

/** Adds who started the Turn of each row, bounds the texts and sorts, oldest first. */
export async function presentAttention(
  dataRoot: string,
  { workspaceId, context }: AttentionRequest,
  rows: readonly HumanAttentionRow[]
): Promise<HumanAttentionRow[]>;
export async function presentAttention(
  dataRoot: string,
  request: AttentionRequest,
  rows: readonly HumanAttentionRow[],
  options: { readonly includeViewerWaitsOn: true }
): Promise<AttentionListRow[]>;
export async function presentAttention(
  dataRoot: string,
  { workspaceId, context }: AttentionRequest,
  rows: readonly HumanAttentionRow[],
  options?: { readonly includeViewerWaitsOn?: boolean | undefined }
): Promise<AttentionListRow[]> {
  const history = {
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: context.signal,
  };
  const includeViewerWaitsOn = options?.includeViewerWaitsOn === true;
  const starts = await readTurnStarts(
    history,
    rows.flatMap(({ turnId }) => (turnId ? [turnId] : [])),
    { includeViewerWaitsOn }
  );
  const viewerId = context.caller.kind === 'user' ? context.caller.userId : null;
  return rows
    .flatMap((row) => {
      const start = row.turnId ? starts.get(row.turnId) : undefined;
      if (row.turnId && start?.threadId !== row.threadId) return [];
      return [present(row, start, viewerId, includeViewerWaitsOn)];
    })
    .sort(
      (left, right) =>
        compareCodeUnits(left.createdAt, right.createdAt) || compareCodeUnits(left.id, right.id)
    );
}

/** Joins the rows of every owner. A source that fails fails the list; a short list would mislead. */
export function createAttentionOperations(
  dataRoot: string,
  sources: readonly AttentionSource[]
): FamilyImplementations<typeof ATTENTION_OPERATION_DEFINITIONS> {
  return {
    'attention.list': async ({ workspaceId }, context) => {
      const found = await Promise.all(sources.map((read) => read({ workspaceId, context })));
      return {
        items: await presentAttention(dataRoot, { workspaceId, context }, found.flat(), {
          includeViewerWaitsOn: true,
        }),
      };
    },
  };
}

function present(
  row: HumanAttentionRow,
  start: TurnStart | undefined,
  viewerId: string | null,
  includeViewerWaitsOn: boolean
): AttentionListRow {
  const { recommendedAction } = row;
  return {
    ...row,
    origin: start ? originOf(start, viewerId, includeViewerWaitsOn) : null,
    questionSummary: row.questionSummary ?? null,
    title: boundedJsonText(row.title, 512),
    summary: boundedJsonText(row.summary, 1024),
    ...(recommendedAction ? { recommendedAction: boundedJsonText(recommendedAction, 512) } : {}),
    ...(row.kind === 'approval' || row.kind === 'question'
      ? { turnsSince: start?.laterTurns ?? 0, blocking: start?.waiting === true }
      : {}),
  };
}

function originOf(
  start: TurnStart,
  viewerId: string | null,
  includeViewerWaitsOn: boolean
): AttentionListRow['origin'] {
  const { triggerActor, triggerSource } = start;
  const viewerStartedRun =
    triggerActor.kind === 'user'
      ? triggerActor.id === viewerId
      : triggerActor.kind === 'agent' &&
          triggerActor.id === GOAL_COORDINATOR_AGENT_ID &&
          triggerActor.responsibleUserId !== null
        ? triggerActor.responsibleUserId === viewerId
        : null;
  return {
    startedBy: triggerActor,
    startedAt: start.startedAt,
    viewerStartedRun,
    viewerCausedHandoff: triggerSource
      ? triggerSource.kind === 'handoff'
        ? viewerStartedRun
        : false
      : null,
    ...(includeViewerWaitsOn ? { viewerWaitsOn: start.viewerWaitsOn === true } : {}),
  };
}
