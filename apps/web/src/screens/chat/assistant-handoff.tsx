import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { type AssistantHandoff, assistantHandoffTaskThreadId } from '@openkit/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useCoreClient } from '../../app/core-client';
import { InlineAlert, Skeleton } from '../../primitives';
import { useAgents } from '../workspace/data';
import {
  type ThreadItem,
  threadPath,
  threadRouteState,
  useConversationTargets,
  useThreadDashboard,
  useWorkspaceSummaries,
  useWorkspaces,
} from './data';
import { runStatusLabel } from './timeline/copy';
import { plainActorName, visibleStatusSummary } from './timeline/present';
import { TimelineTime } from './timeline/TimelineTime';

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

/** Core answers a reader without access and a missing record in ways that look alike to a person. */
function isClosed(error: unknown): boolean {
  return isNotFound(error) || (error instanceof ApiCallError && error.status === 403);
}

/** The reserved Worker Turn can be named before Core admits it. A 404 is not proof it is absent. */
class UnprovenReceivingTurn extends Error {
  constructor() {
    super('The receiving Turn is not readable yet.');
    this.name = 'UnprovenReceivingTurn';
  }
}

/** Finds the child Thread that actually contains the handoff's first worker Turn. */
async function findReceivingThread(
  client: CoreClient,
  workspaceId: string,
  parentThreadId: string,
  turnId: string
): Promise<{ target: AssistantHandoffTarget | null; turnMissing: boolean }> {
  const threads = await client.operations['thread.list']({ workspaceId });
  let turnMissing = false;
  for (const thread of threads.items) {
    if (thread.parentThreadId !== parentThreadId || thread.threadSource !== 'worker') continue;
    try {
      await client.operations['turn.read']({ workspaceId, threadId: thread.id, turnId });
      return { target: { workspaceId, threadId: thread.id }, turnMissing: false };
    } catch (error) {
      if (isNotFound(error)) {
        turnMissing = true;
        continue;
      }
      throw error;
    }
  }
  return { target: null, turnMissing };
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

/**
 * Finds the Task in another Workspace. Core creates its Thread with an ID that follows from the
 * confirmed request, and `turn.read` decides whether this person may see it. A Task of an earlier
 * release has another ID and names the conversation as its parent.
 *
 * @returns null when Core shows this person no such Task, whatever the reason is.
 */
async function findRemoteThread(
  client: CoreClient,
  { workspaceId, requestId }: ConfirmedTask,
  parentThreadId: string,
  turnId: string
): Promise<AssistantHandoffTarget | null> {
  const threadId = assistantHandoffTaskThreadId(requestId);
  try {
    await client.operations['turn.read']({ workspaceId, threadId, turnId });
    return { workspaceId, threadId };
  } catch (error) {
    if (!isClosed(error)) throw error;
  }
  try {
    return (await findReceivingThread(client, workspaceId, parentThreadId, turnId)).target;
  } catch (error) {
    if (isClosed(error)) return null;
    throw error;
  }
}

/** The request that a person confirmed, and the Workspace that it names for the Task. */
interface ConfirmedTask {
  readonly workspaceId: string;
  readonly requestId: string;
}

/** Resolves the confirmed request item and returns its structured receiving Workspace. */
async function readConfirmedTask(
  client: CoreClient,
  workspaceId: string,
  item: StatusItem
): Promise<ConfirmedTask | null> {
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
      return {
        workspaceId: body.item.assistantHandoff.targetWorkspaceId,
        requestId: response.userInputRequestId,
      };
    }
  }
  return null;
}

/**
 * Resolves a Task handoff without parsing display copy.
 *
 * The status item's causation is the first worker Turn. In the same Workspace, parent Thread
 * membership proves the receiving Thread candidate, and `turn.read` proves that exact Turn belongs to
 * it, with no question read. A Task in another Workspace has no parent there: the answered request
 * names its Workspace and gives its Thread.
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
  if (local.target) return local.target;
  const confirmed = await readConfirmedTask(client, originWorkspaceId, item);
  if (confirmed && confirmed.workspaceId !== originWorkspaceId)
    return findRemoteThread(client, confirmed, item.threadId, item.causationId);
  if (local.turnMissing) throw new UnprovenReceivingTurn();
  return null;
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
    retry: (failureCount, error) =>
      error instanceof UnprovenReceivingTurn ? failureCount < 3 : failureCount < 1,
    retryDelay: 0,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Names already published for this Workspace. Absent selections stay unnamed. */
function useRecordedHandoffNames(handoff: AssistantHandoff) {
  const summaries = useWorkspaceSummaries();
  const workspaces = useWorkspaces();
  const workspaceId = handoff.targetWorkspaceId;
  const workspaceName =
    summaries.data?.find((entry) => entry.workspace.id === workspaceId)?.workspace.name ??
    workspaces.data?.find((workspace) => workspace.id === workspaceId)?.name;
  const agentId = handoff.kind === 'task' ? handoff.agentId : undefined;
  const modelId = handoff.kind === 'task' ? handoff.modelId : undefined;
  const agents = useAgents(agentId ? workspaceId : null);
  const targets = useConversationTargets(modelId ? workspaceId : null);
  const agentName =
    agentId && agents.kind === 'observed'
      ? agents.data.find((agent) => agent.id === agentId)?.name
      : undefined;
  const modelName =
    modelId && targets.data
      ? targets.data.targets
          .flatMap((target) => target.logicalModels)
          .find((model) => model.id === modelId)?.label
      : undefined;
  const workspaceLoading = !workspaceName && workspaces.isPending;
  const agentLoading = Boolean(agentId) && !agentName && agents.kind === 'loading';
  const modelLoading = Boolean(modelId) && !modelName && targets.isPending;
  let retryMessage: string | null = null;
  if (!workspaceName && !workspaceLoading) retryMessage = "Couldn't load workspaces.";
  else if (agentId && !agentName && !agentLoading) retryMessage = "Couldn't load agents.";
  else if (modelId && !modelName && !modelLoading) {
    retryMessage = "Couldn't load conversation agents.";
  }
  const ready =
    Boolean(workspaceName) && (!agentId || Boolean(agentName)) && (!modelId || Boolean(modelName));
  const retry = () => {
    if (!workspaceName) void workspaces.refetch();
    if (agentId && !agentName) void agents.refetch();
    if (modelId && !modelName) void targets.refetch();
  };
  return { workspaceName, agentName, modelName, ready, retryMessage, retry };
}

function confirmationSentence(
  handoff: AssistantHandoff,
  workspaceName: string,
  agentName: string | undefined,
  modelName: string | undefined
): string {
  const action = handoff.kind === 'task' ? 'task' : 'goal';
  const recorded = [
    agentName ? `the ${agentName} Agent` : null,
    modelName ? `the ${modelName} model` : null,
  ].filter((part): part is string => part !== null);
  const using = recorded.length > 0 ? ` using ${recorded.join(' and ')}` : '';
  return `Confirm this ${action} for ${workspaceName}${using}.`;
}

/** Plain language rendering of the structured Assistant handoff confirmation. */
export function AssistantHandoffQuestion({
  handoff,
  onReady,
}: {
  handoff: AssistantHandoff;
  /** Confirm stays unavailable until this reports that every recorded name resolved. */
  onReady?: (ready: boolean) => void;
}) {
  const recorded = useRecordedHandoffNames(handoff);
  useEffect(() => {
    onReady?.(recorded.ready);
  }, [onReady, recorded.ready]);
  const work = handoff.kind === 'task' ? handoff.input : handoff.intent;
  if (!recorded.ready || !recorded.workspaceName) {
    return (
      <div className="flex flex-col gap-2">
        {recorded.retryMessage ? (
          <InlineAlert message={recorded.retryMessage} onRetry={recorded.retry} />
        ) : (
          <Skeleton lines={2} />
        )}
        <p className="whitespace-pre-wrap">{work}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p>
        {confirmationSentence(
          handoff,
          recorded.workspaceName,
          recorded.agentName,
          recorded.modelName
        )}
      </p>
      <p className="whitespace-pre-wrap">{work}</p>
    </div>
  );
}

const handoffState = {
  in_progress: 'In progress',
  completed: 'Completed',
  failed: 'Failed',
  declined: 'Declined',
};

/** The recorded handoff state is not the receiving agent's execution state. */
export function AgentHandoff({
  item,
  name,
}: {
  item: Extract<ThreadItem, { type: 'agent-handoff' }>;
  name?: string;
}) {
  const agents = useAgents(
    !name && item.owner.kind === 'workspace' ? item.owner.workspaceId : null
  );
  const recipient =
    name ??
    (agents.kind === 'observed'
      ? agents.data.find((agent) => agent.id === item.toAgentId)?.name
      : undefined);
  return (
    <details>
      <summary className="cursor-pointer py-2 font-medium">
        Handoff to {plainActorName(recipient, 'agent')} · {handoffState[item.status]}
      </summary>
      <p className="ok-meta">
        <TimelineTime iso={item.createdAt} /> ·{' '}
        {visibleStatusSummary(item.reason) ?? 'Task status unavailable.'}
      </p>
    </details>
  );
}

/** Link shown after the exact receiving Thread has been proved through public projections. */
export function AssistantTaskHandoffLink({ item }: { item: StatusItem }) {
  const target = useAssistantTaskHandoffTarget(item);
  if (target.isPending) {
    return <p className="ok-meta">Finding the receiving Thread…</p>;
  }
  if (target.isError) {
    return (
      <InlineAlert
        message="Couldn't find the receiving Thread."
        onRetry={() => void target.refetch()}
      />
    );
  }
  if (!target.data) return <p>Task details unavailable.</p>;
  return <ReceivingTask {...target.data} />;
}

function ReceivingTask({ workspaceId, threadId }: AssistantHandoffTarget) {
  const dashboard = useThreadDashboard(workspaceId, threadId, true, 'while-active');
  const data = dashboard.isError ? undefined : dashboard.data;
  const run = data?.turns.at(-1);
  const agent = data?.participants.find(
    (actor) => actor.kind === 'agent' && actor.id === run?.agentId
  );
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
      <details className="min-w-0 flex-auto">
        <summary className="cursor-pointer py-2 font-medium">
          {data?.thread.name || 'Task'} ·{' '}
          {dashboard.isPending ? 'Checking status…' : runStatusLabel(run?.status)}
        </summary>
        {data ? (
          <p className="ok-meta">
            {plainActorName(agent?.displayName, 'worker')} ·{' '}
            {visibleStatusSummary(data.now?.step?.title ?? data.thread.preview) ??
              'No further details.'}
          </p>
        ) : null}
        {dashboard.isError ? (
          <InlineAlert message="Couldn’t read the Task." onRetry={() => void dashboard.refetch()} />
        ) : null}
      </details>
      <Link
        to={threadPath(workspaceId, threadId)}
        state={threadRouteState('task')}
        aria-label="Open the receiving Thread"
        className="text-sm font-medium underline"
      >
        Open Task
      </Link>
    </div>
  );
}
