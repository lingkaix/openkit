import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { deliverOutcomes } from './gate-delivery.js';
import type { TurnMetadata } from './history-records.js';
import {
  type InterruptTurnInput,
  type StartTurnInput,
  turnCommandOperations,
} from './turn-command-operations.js';
import { historyTarget, type WorkspaceHistoryScope } from './work-history.js';

/** How long an effect that is still running may take to report its end after a stop. */
const ABORT_WAIT_MS = 30_000;

/** What a Turn command carries besides its History scope. */
type Command<T> = Omit<T, 'owner' | 'caller' | 'contentRoot' | 'abortDeadlineAt'>;

/** A Turn after a command. `replayed` tells that an earlier call of the same request made it. */
export interface TurnCommandResult {
  readonly turn: TurnMetadata;
  readonly replayed: boolean;
}

/** Admits one queued Worker Turn with its input. Execution has to begin it next. */
export async function admitStartedTurn(
  scope: WorkspaceHistoryScope,
  command: Command<StartTurnInput>
): Promise<TurnCommandResult> {
  const { client, target, request, options } = await writer(scope);
  const { value, replayed } = await client.write(
    target,
    turnCommandOperations.ops.start,
    { ...command, ...request },
    options
  );
  return { turn: value, replayed };
}

/** Records that a person stops a Turn. The Turn has no end yet when its executor must stop first. */
export async function recordTurnInterruption(
  scope: WorkspaceHistoryScope,
  command: Command<InterruptTurnInput>
): Promise<TurnMetadata> {
  const { client, target, request, options } = await writer(scope);
  const { value } = await client.write(
    target,
    turnCommandOperations.ops.interrupt,
    {
      ...command,
      ...request,
      abortDeadlineAt: new Date(Date.now() + ABORT_WAIT_MS).toISOString(),
    },
    options
  );
  // An idle Thread shows what became of its requests.
  if (value.completedAt !== null)
    await deliverOutcomes(scope.dataRoot, scope.owner.workspaceId, value.threadId);
  return value;
}

async function writer(scope: WorkspaceHistoryScope) {
  const { owner, caller, dataRoot, signal } = scope;
  return {
    client: getCoreStorageClient(dataRoot),
    target: (await historyTarget(scope, 'write')) as StorageDbTarget<'workspace'>,
    request: { owner, caller, contentRoot: contentMount(dataRoot, owner).root },
    options: { signal },
  };
}
