import type { ConversationNavigationResponse, HumanAttentionRow } from '@openkit/app-api-schemas';
import {
  compareCodeUnits,
  ThreadIdSchema,
  TimestampSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import {
  type ConversationActivity,
  type CountedMessages,
  listConversationActivity,
  listConversationMessages,
  UNREAD_PROOF_BYTES,
} from '../history/conversation-activity.js';
import { QUICK_CHAT_AGENT_ID } from '../history/core-agent-ids.js';
import { DECIDING_ACTIONS } from '../history/thread-operations.js';
import { readSeenAcross } from '../history/thread-read-receipts.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { OperationError } from '../operation-error.js';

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

const INTERNAL_AGENTS: ReadonlySet<string> = new Set([QUICK_CHAT_AGENT_ID, 'knowledge-manager']);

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
  const threadsOf = (rows: readonly HumanAttentionRow[]) =>
    new Set(rows.map(({ threadId }) => threadId));
  const waiting = threadsOf(attention.filter(needsDecision));
  const inReview = threadsOf(attention.filter(({ kind }) => kind === 'artifact_review'));
  // A Review of another Artifact has its own list. Here it counts when it is about an open Goal.
  const needsPerson = ({ decisionThreadIds, goalOpen }: ConversationActivity): boolean =>
    decisionThreadIds.some((id) => waiting.has(id) || (goalOpen && inReview.has(id)));

  // No record of an Agent is no evidence of a chat, unless Core recorded a conversation handoff.
  const activityOf = ({
    goal,
    agentId,
    handoff,
  }: ConversationActivity): NavigationItem['activity'] =>
    goal
      ? 'goal'
      : agentId !== null
        ? INTERNAL_AGENTS.has(agentId)
          ? 'chat'
          : current.isWorker(agentId)
            ? 'task'
            : 'unknown'
        : handoff
          ? 'chat'
          : 'unknown';
  const rows = activities
    .map((activity) => ({
      thread: activity.thread,
      activity: activityOf(activity),
      state: needsPerson(activity)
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
    messages: [...messages].flatMap(([threadId, counted]) =>
      (counted?.messageIds ?? []).map((id) => [threadId, id] as const)
    ),
  });
  const last = page.at(-1);
  return {
    items: page.flatMap((row) => {
      const counted = messages.get(row.thread.id);
      if (counted === undefined) return [];
      return [{ ...row, unreadCount: counted && countUnread(counted, seen) }];
    }),
    nextCursor: last && page.length < rows.length ? encodeCursor(workspaceId, last) : null,
  };
}

/** Counts what is not seen, or answers null when messages and receipts are too large to prove it. */
function countUnread(
  { messageIds, bytes }: CountedMessages,
  seen: ReadonlyMap<string, number>
): number | null {
  const receiptBytes = messageIds.reduce((sum, id) => sum + (seen.get(id) ?? 0), 0);
  return bytes + receiptBytes > UNREAD_PROOF_BYTES
    ? null
    : messageIds.filter((id) => !seen.has(id)).length;
}

/** Whether a row waits for an approval or an answer that this person can give now. */
function needsDecision({ actions }: HumanAttentionRow): boolean {
  return actions.some((action) => !action.disabled && DECIDING_ACTIONS.has(action.kind));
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
