import { ApiCallError, type CoreClient } from '@openkit/core-client';
import type { AssistantHandoff } from '@openkit/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useCoreClient } from '../../app/core-client';
import { type ThreadItem, threadPath, threadRouteState, useWorkspaceSummaries } from './data';

type StatusItem = Extract<ThreadItem, { type: 'status' }>;
type UserInputResponseItem = Extract<ThreadItem, { type: 'user-input-response' }>;

/** Exact receiving Thread owner proved through existing public reads. */
export interface AssistantHandoffTarget {
  workspaceId: string;
  threadId: string;
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiCallError && error.status === 404;
}

/** Finds the child Thread that actually contains the handoff's first worker Turn. */
async function findReceivingThread(
  client: CoreClient,
  workspaceId: string,
  parentThreadId: string,
  turnId: string
): Promise<AssistantHandoffTarget | null> {
  const threads = await client.operations['thread.list']({ workspaceId });
  for (const thread of threads.items) {
    if (thread.parentThreadId !== parentThreadId || thread.threadSource !== 'worker') continue;
    try {
      await client.operations['turn.read']({ workspaceId, threadId: thread.id, turnId });
      return { workspaceId, threadId: thread.id };
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
  }
  return null;
}

/** Reads every narrative outcome row in the exact outcome Turn through the bounded public window. */
async function readOutcomeResponses(
  client: CoreClient,
  workspaceId: string,
  item: StatusItem
): Promise<UserInputResponseItem[]> {
  const responses: UserInputResponseItem[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await client.operations['thread.timeline'](
      cursor
        ? { workspaceId, threadId: item.threadId, cursor }
        : {
            workspaceId,
            threadId: item.threadId,
            view: 'items',
            turnId: item.turnId,
            placement: 'narrative',
            limit: 50,
          }
    );
    for (const row of page.items) {
      if (row.detail.kind === 'complete' && row.detail.value.type === 'user-input-response') {
        responses.push(row.detail.value);
      }
    }
    if (!page.afterCursor) return responses;
    cursor = page.afterCursor;
  }
}

/** Resolves the confirmed request item and returns its structured receiving Workspace. */
async function readConfirmedTargetWorkspace(
  client: CoreClient,
  workspaceId: string,
  item: StatusItem
): Promise<string | null> {
  for (const response of await readOutcomeResponses(client, workspaceId, item)) {
    if (response.answers.handoff?.[0] !== 'Confirm exact handoff') continue;
    const anchored = await client.operations['thread.timeline']({
      workspaceId,
      threadId: item.threadId,
      anchor: { kind: 'item', itemId: response.causationId },
      limit: 1,
    });
    const requestTurnId = anchored.itemWindow?.turnId ?? anchored.anchor?.turnId;
    if (!requestTurnId) continue;
    const body = await client.operations['thread.item-body']({
      workspaceId,
      threadId: item.threadId,
      turnId: requestTurnId,
      itemId: response.causationId,
    });
    if (
      body.item.type === 'user-input-request' &&
      body.item.userInputRequestId === response.userInputRequestId &&
      body.item.assistantHandoff?.kind === 'task'
    ) {
      return body.item.assistantHandoff.targetWorkspaceId;
    }
  }
  return null;
}

/**
 * Resolves a Task handoff without parsing display copy.
 *
 * The status item's causation is the first worker Turn. Parent Thread membership proves the
 * receiving Thread candidate, and `turn.read` proves that exact Turn belongs to it. Same-Workspace
 * direct handoffs need no question read; confirmed cross-Workspace handoffs use the structured
 * `assistantHandoff` carried by the answered request.
 */
export async function resolveAssistantTaskHandoffTarget(
  client: CoreClient,
  item: StatusItem
): Promise<AssistantHandoffTarget | null> {
  if (item.title !== 'Task Mode handoff' || !item.causationId || item.owner.kind !== 'workspace') {
    return null;
  }
  const originWorkspaceId = item.owner.workspaceId;
  const local = await findReceivingThread(
    client,
    originWorkspaceId,
    item.threadId,
    item.causationId
  );
  if (local) return local;
  const targetWorkspaceId = await readConfirmedTargetWorkspace(client, originWorkspaceId, item);
  if (!targetWorkspaceId || targetWorkspaceId === originWorkspaceId) return null;
  return findReceivingThread(client, targetWorkspaceId, item.threadId, item.causationId);
}

/** Immutable public-read resolution for one rendered handoff status item. */
function useAssistantTaskHandoffTarget(item: StatusItem) {
  const client = useCoreClient();
  return useQuery({
    queryKey: [
      'assistant-handoff-target',
      item.owner.kind === 'workspace' ? item.owner.workspaceId : 'server',
      item.threadId,
      item.turnId,
      item.id,
    ],
    queryFn: () => resolveAssistantTaskHandoffTarget(client, item),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Plain language rendering of the structured Assistant handoff confirmation. */
export function AssistantHandoffQuestion({ handoff }: { handoff: AssistantHandoff }) {
  const workspaces = useWorkspaceSummaries();
  const workspaceName = workspaces.data?.find(
    (entry) => entry.workspace.id === handoff.targetWorkspaceId
  )?.workspace.name;
  const action = handoff.kind === 'task' ? 'task' : 'goal';
  const work = handoff.kind === 'task' ? handoff.input : handoff.intent;
  return (
    <div className="flex flex-col gap-2">
      <p>
        Confirm this {action} for {workspaceName ?? 'the selected workspace'}.
      </p>
      <p className="whitespace-pre-wrap">{work}</p>
    </div>
  );
}

/** Link shown after the exact receiving Thread has been proved through public projections. */
export function AssistantTaskHandoffLink({ item }: { item: StatusItem }) {
  const target = useAssistantTaskHandoffTarget(item);
  if (target.isPending) {
    return <p className="ok-meta">Finding the receiving Thread…</p>;
  }
  if (target.isError) {
    return <p>Couldn’t find the receiving Thread. Reload this conversation to try again.</p>;
  }
  if (!target.data) return null;
  return (
    <Link
      to={threadPath(target.data.workspaceId, target.data.threadId)}
      state={threadRouteState('task')}
    >
      Open the receiving Thread
    </Link>
  );
}
