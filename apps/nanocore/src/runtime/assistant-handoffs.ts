import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  assistantHandoffOperations,
  type ConfirmedHandoff,
  type HandoffOutcome,
  type ProposedHandoff,
  type StartTaskRequest,
} from './assistant-handoff-operations.js';
import { announcePendingRequest } from './gate.js';
import { deliverOutcomes } from './gate-delivery.js';
import type { TurnMetadata } from './history-records.js';
import type { TurnEnding } from './history-turns.js';
import { historyTarget, type WorkspaceHistoryScope } from './work-history.js';

const { ask, next, record, startTask } = assistantHandoffOperations.ops;

/** What every call needs: the database of the Workspace, who asks, and where large bodies are. */
async function connect(scope: WorkspaceHistoryScope, access: 'read' | 'write') {
  const { dataRoot, owner, caller } = scope;
  return {
    client: getCoreStorageClient(dataRoot),
    target: (await historyTarget(scope, access)) as StorageDbTarget<'workspace'>,
    request: { owner, caller, contentRoot: contentMount(dataRoot, owner).root },
  };
}

/** Ends a Turn of the Assistant with its answer and asks for the work that it proposes, in one write. */
export async function askForHandoff(
  scope: WorkspaceHistoryScope,
  turn: Pick<TurnMetadata, 'id' | 'threadId'>,
  ending: TurnEnding & { readonly outcome: 'completed' },
  proposal: ProposedHandoff
): Promise<void> {
  const { client, target, request } = await connect(scope, 'write');
  await client.write(target, ask, { ...request, ...proposal, turnId: turn.id, ending });
  announcePendingRequest(scope.dataRoot);
  await deliverOutcomes(scope.dataRoot, scope.owner.workspaceId, turn.threadId);
}

/** The confirmed work of an idle Thread that has to start next, or null. */
export async function nextConfirmedHandoff(
  scope: WorkspaceHistoryScope,
  threadId: string
): Promise<ConfirmedHandoff | null> {
  const { client, target, request } = await connect(scope, 'read');
  return client.read(target, next, { ...request, threadId });
}

/** Shows what became of confirmed work. False when its Thread is busy again or shows it already. */
export async function recordHandoffOutcome(
  scope: WorkspaceHistoryScope,
  threadId: string,
  requestId: string,
  outcome: HandoffOutcome
): Promise<boolean> {
  const { client, target, request } = await connect(scope, 'write');
  const input = { ...request, threadId, requestId, outcome };
  return (await client.write(target, record, input)).value;
}

/** Stores a confirmed Task with its queued Worker Turn. Execution has to begin it next. */
export async function startHandoffTask(
  scope: WorkspaceHistoryScope,
  task: Omit<StartTaskRequest, 'owner' | 'caller' | 'contentRoot'>
): Promise<void> {
  const { client, target, request } = await connect(scope, 'write');
  await client.write(target, startTask, { ...request, ...task });
}
