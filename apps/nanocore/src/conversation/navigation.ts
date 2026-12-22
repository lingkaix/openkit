import type { ConversationNavigationResponse, HumanAttentionRow } from '@openkit/app-api-schemas';
import {
  compareCodeUnits,
  ThreadIdSchema,
  TimestampSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';
import { QUICK_CHAT_AGENT_ID } from '../quick-chat-agent.js';
import {
  type ConversationActivity,
  listConversationActivity,
  listConversationMessages,
} from '../runtime/conversation-activity.js';
import { readSeenAcross } from '../runtime/thread-read-receipts.js';
import type { WorkspaceHistoryScope } from '../runtime/work-history.js';
import { DECIDING_ACTIONS } from '../thread-operations.js';

type NavigationItem = ConversationNavigationResponse['items'][number];

/** Where a row stands in the list. A cursor names the last row that its page showed. */
interface Position {
  readonly state: NavigationItem['state'];
  readonly lastActivityAt: string;
  readonly thread: { readonly id: string };
}

const CursorSchema = z.tuple([
  z.literal('conversation.navigation'),
  WorkspaceIdSchema,
  z.enum(['working', 'needs-you', 'idle']),
  TimestampSchema,
  ThreadIdSchema,
]);

const INTERNAL_AGENTS: ReadonlySet<string | null> = new Set([
  QUICK_CHAT_AGENT_ID,
  'knowledge-manager',
]);

/**
 * Lists the conversations that a person may see, those that work or need this person first.
 *
 * Each read decides anew what the person may see, so a Thread that is closed to them between two
 * reads leaves the page. Unread messages are counted only for the rows of the page.
 */
export async function readConversationNavigation(
  history: WorkspaceHistoryScope,
  request: { readonly limit?: number | undefined; readonly cursor?: string | undefined },
  current: {
    /** Decisions that wait for this person in the whole Workspace. */
    readonly attention: () => Promise<readonly HumanAttentionRow[]>;
    readonly isWorker: (agentId: string) => boolean;
  }
): Promise<ConversationNavigationResponse> {
  const { workspaceId } = history.owner;
  const { caller } = history;
  if (caller.kind !== 'user') throw new Error('Navigation belongs to a person.');
  const after = request.cursor === undefined ? null : decodeCursor(request.cursor, workspaceId);
  const [activities, attention] = await Promise.all([
    listConversationActivity(history),
    current.attention(),
  ]);
  const waiting = new Set(attention.filter(needsDecision).map(({ threadId }) => threadId));

  const activityOf = ({ goal, latestAgentId }: ConversationActivity): NavigationItem['activity'] =>
    goal
      ? 'goal'
      : latestAgentId === null || INTERNAL_AGENTS.has(latestAgentId)
        ? 'chat'
        : current.isWorker(latestAgentId)
          ? 'task'
          : 'unknown';
  const rows = activities
    .map((activity) => ({
      thread: activity.thread,
      activity: activityOf(activity),
      state: activity.decisionThreadIds.some((id) => waiting.has(id))
        ? ('needs-you' as const)
        : activity.working
          ? ('working' as const)
          : ('idle' as const),
      lastActivityAt: activity.lastActivityAt,
    }))
    .sort(comparePositions)
    .filter((row) => after === null || comparePositions(row, after) > 0);
  const page = rows.slice(0, request.limit);

  const messages = await listConversationMessages(
    history,
    page.map(({ thread }) => thread.id)
  );
  const seen = await readSeenAcross(history.dataRoot, caller, {
    workspaceId,
    messages: [...messages].flatMap(([threadId, ids]) =>
      (ids ?? []).map((id) => [threadId, id] as const)
    ),
  });
  const last = page.at(-1);
  return {
    items: page.flatMap((row) => {
      const ids = messages.get(row.thread.id);
      if (ids === undefined) return [];
      return [{ ...row, unreadCount: ids?.filter((id) => !seen.has(id)).length ?? null }];
    }),
    nextCursor: last && page.length < rows.length ? encodeCursor(workspaceId, last) : null,
  };
}

/** Whether a row waits for something that this person can decide now. */
function needsDecision({ kind, actions }: HumanAttentionRow): boolean {
  return (
    kind === 'artifact_review' ||
    actions.some((action) => !action.disabled && DECIDING_ACTIONS.has(action.kind))
  );
}

/** Working and waiting rows come before idle ones, then the latest activity comes first. */
function comparePositions(left: Position, right: Position): number {
  return (
    Number(right.state !== 'idle') - Number(left.state !== 'idle') ||
    compareCodeUnits(right.lastActivityAt, left.lastActivityAt) ||
    compareCodeUnits(right.thread.id, left.thread.id)
  );
}

function encodeCursor(workspaceId: string, { state, lastActivityAt, thread }: Position): string {
  const position = ['conversation.navigation', workspaceId, state, lastActivityAt, thread.id];
  return Buffer.from(JSON.stringify(position)).toString('base64url');
}

function decodeCursor(cursor: string, workspaceId: string): Position {
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    const position = CursorSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (bytes.toString('base64url') === cursor && position[1] === workspaceId)
      return { state: position[2], lastActivityAt: position[3], thread: { id: position[4] } };
  } catch {
    // Reported below, without the content of the cursor.
  }
  throw new OperationError('invalid_request', 'Invalid conversation navigation continuation.', 400);
}
