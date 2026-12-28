import type { GoalEntryCommandSchema } from '@openkit/protocol';
import type { GoalView } from '@openkit/protocol/retained';
import type { z } from 'zod';
import { workspaceHistory } from '../history/work-history.js';
import { readNotebookPages } from '../knowledge/notebook-pages.js';
import { readHeadOffMain } from '../knowledge/workspace-knowledge-service.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { queryCardGraph } from './goal-board-check.js';
import { createdGoalIds, goalOperations } from './goal-commands.js';
import type { GoalCoordinator } from './goal-coordinator.js';
import { BOARD_CHANGE_APPROVAL, COMPLETION_ACCEPTANCE } from './goal-decisions.js';
import {
  type GoalAddress,
  type GoalReadContext,
  type GoalTaskContextPin,
  type GoalTaskContextView,
  goalReaderOperations,
  type WorkerTaskReadScope,
} from './goal-reader.js';
import { type GoalTaskScope, goalTaskOperations } from './goal-task-operations.js';

export type {
  GoalAddress,
  GoalCoordinator,
  GoalReadContext,
  GoalTaskContextPin,
  GoalTaskContextView,
  GoalTaskScope,
  WorkerTaskReadScope,
};

/** Public receipt returned by Worker Goal write tools (never a full board view). */
export interface WorkerGoalWriteReceipt {
  readonly recorded: true;
  readonly goalId: string;
  readonly cardId: string;
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly disposition?: 'proposed' | undefined;
}

const GOAL_GATE_OPERATIONS = new Set<string>([BOARD_CHANGE_APPROVAL, COMPLETION_ACCEPTANCE]);

/**
 * Loads the pinned Knowledge visibility set once for `(caller, outputThreadId, goalId, toModel)`.
 * When the Workspace has no initialized notebook yet, returns an empty list without creating one.
 */
async function loadReadableKnowledgePages(
  dataRoot: string,
  workspaceId: string,
  goalId: string | null,
  ctx: Pick<GoalReadContext, 'caller' | 'outputThreadId' | 'toModel' | 'signal'>
): Promise<readonly string[]> {
  if (ctx.caller.kind === 'core') return [];
  const current = await readHeadOffMain(dataRoot, workspaceId, ctx.caller, {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (!current.head) return [];
  const notebook = await readNotebookPages(
    {
      ...workspaceHistory(dataRoot, workspaceId, ctx.caller),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
    ctx.outputThreadId,
    goalId
  );
  const withheld = notebook.withheldPages(ctx.toModel);
  const readable: string[] = [];
  const admit = (page: {
    readonly id: string;
    readonly isOpen: boolean;
    readonly isSensitive: boolean;
  }) => {
    if (notebook.suppressions.hidesPage(page.id)) return;
    if (!page.isOpen || withheld.has(page.id)) return;
    if (ctx.toModel && page.isSensitive) return;
    readable.push(page.id);
  };
  if (notebook.overview) admit(notebook.overview);
  for (const page of notebook.pages.values()) admit(page);
  return readable.sort();
}

/** Tells whether a Gate record carries a Goal approval intent (`goal.change.propose` / `goal.completion.accept`). */
export function isGoalApprovalGate(gate: {
  readonly kind: string;
  readonly serverId: string | null;
  readonly governedIntent: Readonly<Record<string, unknown>> | null;
}): boolean {
  return (
    gate.kind === 'approval' &&
    gate.serverId === null &&
    typeof gate.governedIntent?.operation === 'string' &&
    GOAL_GATE_OPERATIONS.has(gate.governedIntent.operation)
  );
}

/**
 * Reads one projected Goal view through the single asynchronous Goal reader.
 * Loads the pinned Knowledge visibility snapshot once before entering the Workspace read transaction.
 */
export async function readProjectedGoal(
  dataRoot: string,
  address: GoalAddress & {
    readonly inputAt?: { readonly cardId: string; readonly revision: number } | undefined;
  },
  ctx: GoalReadContext
): Promise<GoalView> {
  const { workspaceId, threadId, inputAt } = address;
  const target = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: ctx.signal,
  });
  const goalId =
    address.goalId ??
    (await getCoreStorageClient(dataRoot).read(
      target,
      goalReaderOperations.ops.resolveId,
      { workspaceId, threadId, caller: ctx.caller },
      { signal: ctx.signal }
    )) ??
    undefined;
  const effectiveOutputThreadId = ctx.outputThreadId ?? (ctx.toModel ? threadId : null);
  const readableKnowledgePages = await loadReadableKnowledgePages(
    dataRoot,
    workspaceId,
    goalId ?? null,
    {
      caller: ctx.caller,
      outputThreadId: effectiveOutputThreadId ?? threadId,
      toModel: ctx.toModel,
      signal: ctx.signal,
    }
  );
  return getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.read,
    {
      workspaceId,
      threadId,
      ...(goalId !== undefined ? { goalId } : {}),
      ...(inputAt !== undefined ? { inputAt } : {}),
      outputThreadId: ctx.outputThreadId,
      toModel: ctx.toModel,
      readableKnowledgePages: [...readableKnowledgePages],
      workerTaskScope: ctx.workerTaskScope ?? null,
      caller: ctx.caller,
    },
    { signal: ctx.signal }
  );
}

/**
 * Computes card graph relations (`blockers`, `ancestors`, `descendants`, `replacedChain`)
 * strictly from the same single projected Goal read (never a separate unfiltered query).
 */
export async function readProjectedGoalGraph(
  dataRoot: string,
  address: GoalAddress & { readonly cardId: string },
  ctx: GoalReadContext
): Promise<{
  blockers: string[];
  ancestors: string[];
  descendants: string[];
  replacedChain: string[];
}> {
  const view = await readProjectedGoal(dataRoot, address, ctx);
  const graph = queryCardGraph(view.cards, address.cardId);
  return {
    blockers: [...graph.blockers],
    ancestors: [...graph.ancestors],
    descendants: [...graph.descendants],
    replacedChain: [...graph.replacedChain],
  };
}

/**
 * Reads the layered Goal Task context for a Worker Thread through the single Goal reader,
 * filtering Knowledge pages with `toModel: true` and withholding unreadable upstream inputs.
 */
export async function readProjectedGoalTaskContext(
  dataRoot: string,
  address: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  },
  ctx: {
    readonly caller: StorageCaller;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<GoalTaskContextView | null> {
  const { workspaceId, threadId, turnId } = address;
  const target = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: ctx.signal,
  });
  const goalId = await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.resolveTaskGoalId,
    { workspaceId, threadId, caller: ctx.caller },
    { signal: ctx.signal }
  );
  if (!goalId) return null;
  const readableKnowledgePages = await loadReadableKnowledgePages(dataRoot, workspaceId, goalId, {
    caller: ctx.caller,
    outputThreadId: threadId,
    toModel: true,
    signal: ctx.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.taskContext,
    {
      workspaceId,
      threadId,
      turnId,
      readableKnowledgePages: [...readableKnowledgePages],
      caller: ctx.caller,
    },
    { signal: ctx.signal }
  );
}

/** Reads active non-superseded Goal decisions visible to `(caller, outputThreadId)`. */
export async function readProjectedGoalDecisions(
  dataRoot: string,
  address: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId: string;
  },
  ctx: {
    readonly caller: StorageCaller;
    readonly outputThreadId: string;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, address.workspaceId, {
    access: 'read',
    signal: ctx.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.decisions,
    {
      workspaceId: address.workspaceId,
      threadId: address.threadId,
      goalId: address.goalId,
      outputThreadId: ctx.outputThreadId,
      caller: ctx.caller,
    },
    { signal: ctx.signal }
  );
}

/**
 * Evaluates whether a pending OR settled Goal approval Gate is completely visible to `caller`.
 * Non-Goal gates return `{ isGoalGate: false, visible: true }`.
 */
export async function projectGoalGateForReader(
  dataRoot: string,
  gate: {
    readonly requestId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly kind: string;
    readonly serverId: string | null;
    readonly governedIntent: Readonly<Record<string, unknown>> | null;
  },
  ctx: Pick<GoalReadContext, 'caller' | 'outputThreadId' | 'toModel' | 'signal'>
): Promise<{ readonly isGoalGate: boolean; readonly visible: boolean }> {
  if (!isGoalApprovalGate(gate)) return { isGoalGate: false, visible: true };
  const goalId =
    typeof gate.governedIntent?.goalId === 'string' ? gate.governedIntent.goalId : null;
  const [target, readableKnowledgePages] = await Promise.all([
    workspaceTarget(dataRoot, gate.workspaceId, { access: 'read', signal: ctx.signal }),
    loadReadableKnowledgePages(dataRoot, gate.workspaceId, goalId, {
      caller: ctx.caller,
      outputThreadId: ctx.outputThreadId ?? gate.threadId,
      toModel: ctx.toModel,
      signal: ctx.signal,
    }),
  ]);
  return getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.projectGate,
    {
      workspaceId: gate.workspaceId,
      requestId: gate.requestId,
      outputThreadId: ctx.outputThreadId,
      toModel: ctx.toModel,
      readableKnowledgePages: [...readableKnowledgePages],
      caller: ctx.caller,
    },
    { signal: ctx.signal }
  );
}

/**
 * Verifies both Goal freshness and complete reader visibility (including pinned Knowledge pages)
 * before a person may approve a Goal request.
 */
export async function isGoalGateApprovable(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId: string | null;
    readonly pendingRequestId: string;
  },
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<void> {
  const [target, readableKnowledgePages] = await Promise.all([
    workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal }),
    loadReadableKnowledgePages(dataRoot, input.workspaceId, input.goalId, {
      caller,
      outputThreadId: input.threadId,
      toModel: false,
      signal,
    }),
  ]);
  await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.approvable,
    {
      workspaceId: input.workspaceId,
      pendingRequestId: input.pendingRequestId,
      readableKnowledgePages: [...readableKnowledgePages],
      caller,
    },
    { signal }
  );
}

/** Reads the Core-internal Task scope of a Worker Turn (or null for non-Goal Turns). */
export async function readWorkerGoalTaskScope(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  },
  signal?: AbortSignal
): Promise<GoalTaskScope | null> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    goalTaskOperations.ops.scope,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** Records a Worker Goal entry and returns a receipt only (never a full board view). */
export async function recordWorkerGoalEntry(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly goalThreadId: string;
    readonly goalId: string;
    readonly cardId: string;
    readonly cardRevision: number;
    readonly workerIntentRevision: number;
    readonly targetThreadId: string;
    readonly targetTurnId: string;
    readonly requestId: string;
    readonly userId: string;
    readonly caller: StorageCaller;
    readonly entry: z.output<typeof GoalEntryCommandSchema>;
  },
  signal?: AbortSignal
): Promise<WorkerGoalWriteReceipt> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write', signal });
  await getCoreStorageClient(dataRoot).write(
    target,
    goalOperations.ops['goal.entry.add'],
    {
      workspaceId: input.workspaceId,
      threadId: input.goalThreadId,
      goalId: input.goalId,
      requestId: input.requestId,
      caller: input.caller,
      actor: { userId: input.userId, kind: 'local' },
      workerIntentRevision: input.workerIntentRevision,
      operation: 'goal.entry.add',
      contentRoot: contentMount(dataRoot, {
        kind: 'workspace',
        workspaceId: input.workspaceId,
      }).root,
      entry: {
        ...input.entry,
        goalId: input.goalId,
        cardId: input.cardId,
        cardRevision: input.cardRevision,
      },
      workerTurnId: input.targetTurnId,
      targetThreadId: input.targetThreadId,
      targetTurnId: input.targetTurnId,
    },
    { signal }
  );
  return {
    recorded: true,
    goalId: input.goalId,
    cardId: input.cardId,
    threadId: input.targetThreadId,
    turnId: input.targetTurnId,
  };
}

/** Records a Worker card proposal (`disposition: 'proposed'`) and returns a receipt only. */
export async function proposeWorkerGoalCard(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly goalThreadId: string;
    readonly goalId: string;
    readonly workerIntentRevision: number;
    readonly targetThreadId: string;
    readonly workerTurnId: string;
    readonly requestId: string;
    readonly userId: string;
    readonly caller: StorageCaller;
    readonly description: string;
    readonly acceptanceCriteria?: readonly string[] | undefined;
    readonly line?: string | null | undefined;
    readonly labels?: readonly string[] | undefined;
    readonly parentCardId?: string | null | undefined;
    readonly dependsOn?: readonly string[] | undefined;
  },
  signal?: AbortSignal
): Promise<WorkerGoalWriteReceipt> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write', signal });
  await getCoreStorageClient(dataRoot).write(
    target,
    goalOperations.ops['goal.card.create'],
    {
      workspaceId: input.workspaceId,
      threadId: input.goalThreadId,
      goalId: input.goalId,
      requestId: input.requestId,
      caller: input.caller,
      actor: { userId: input.userId, kind: 'local' },
      workerIntentRevision: input.workerIntentRevision,
      operation: 'goal.card.create',
      targetThreadId: input.targetThreadId,
      workerTurnId: input.workerTurnId,
      contentRoot: contentMount(dataRoot, {
        kind: 'workspace',
        workspaceId: input.workspaceId,
      }).root,
      description: input.description,
      disposition: 'proposed',
      ...(input.acceptanceCriteria ? { acceptanceCriteria: [...input.acceptanceCriteria] } : {}),
      ...(input.line !== undefined ? { line: input.line } : {}),
      ...(input.labels ? { labels: [...input.labels] } : {}),
      ...(input.parentCardId !== undefined ? { parentCardId: input.parentCardId } : {}),
      ...(input.dependsOn ? { dependsOn: [...input.dependsOn] } : {}),
    },
    { signal }
  );
  return {
    recorded: true,
    goalId: input.goalId,
    cardId: `gc_${input.requestId}`,
    disposition: 'proposed',
  };
}

/** Derives deterministic Goal IDs for an Assistant handoff request. */
export function confirmedGoalIds(requestId: string): {
  readonly goalId: string;
  readonly threadId: string;
} {
  return createdGoalIds(requestId);
}

/** Verifies a confirmed Assistant Goal handoff as Core without returning any stored Goal record. */
export async function verifyConfirmedGoalHandoff(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId: string;
    readonly expectedUserId: string;
    readonly expectedIntent: string;
  },
  signal?: AbortSignal
): Promise<'ours' | 'absent' | 'other'> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.verifyHandoff,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}
