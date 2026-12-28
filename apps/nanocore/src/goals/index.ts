import type { GoalEntryCommandSchema } from '@openkit/protocol';
import type { GoalView } from '@openkit/protocol/retained';
import type { z } from 'zod';
import { workspaceHistory } from '../history/work-history.js';
import { readWorkspaceWideNotebookPageIds } from '../knowledge/notebook-pages.js';
import { OperationError } from '../operation-error.js';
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
  type GoalGateProjection,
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
  GoalGateProjection,
  GoalReadContext,
  GoalTaskContextPin,
  GoalTaskContextView,
  GoalTaskScope,
  WorkerTaskReadScope,
};

/** Exact Point 34 refusal message when material linked to a Goal is narrower than the Workspace. */
export const GOAL_WORKSPACE_VISIBILITY_MESSAGE =
  'Goal work is visible to the whole Workspace. Share the selected material, or work in private and share the result.';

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

const normalizeKnowledgePageId = (pageRef: string): string =>
  pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;

/**
 * Loads the sorted IDs of Knowledge pages readable by every member of the Workspace and its
 * agents (uniform on the full facts, independent of caller membership in narrower boundaries).
 */
async function loadWorkspaceWideKnowledgePages(
  dataRoot: string,
  workspaceId: string,
  allowedOpenGoalId: string | null,
  ctx: Pick<GoalReadContext, 'caller' | 'signal'>
): Promise<readonly string[]> {
  return readWorkspaceWideNotebookPageIds(
    {
      ...workspaceHistory(dataRoot, workspaceId, ctx.caller),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
    allowedOpenGoalId
  );
}

/**
 * Single write-time boundary check for Knowledge pages linked to a Goal (Point 34).
 * Refuses on the full Workspace facts when the Goal itself is restricted or any named page is not
 * readable by the whole Workspace and its agents.
 */
export async function assertWorkspaceWideKnowledgePages(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId?: string | undefined;
    readonly pages: readonly string[];
  },
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<void> {
  if (input.pages.length === 0) return;
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  const resolved = await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.resolveId,
    { workspaceId: input.workspaceId, threadId: input.threadId, caller },
    { signal }
  );
  if (!resolved) return;
  if (!resolved.isOpenToWorkspace) {
    throw new OperationError(
      'goal_workspace_visibility_required',
      GOAL_WORKSPACE_VISIBILITY_MESSAGE,
      409
    );
  }
  const available = new Set(
    await loadWorkspaceWideKnowledgePages(dataRoot, input.workspaceId, resolved.goalId, {
      caller,
      signal,
    })
  );
  for (const pageRef of input.pages) {
    if (!available.has(normalizeKnowledgePageId(pageRef))) {
      throw new OperationError(
        'goal_workspace_visibility_required',
        GOAL_WORKSPACE_VISIBILITY_MESSAGE,
        409
      );
    }
  }
}

/**
 * Checks that every designated Knowledge page currently stored on `cardId` is still available to
 * the whole Workspace before dispatching a Task on that card.
 */
export async function assertCardKnowledgePagesAvailable(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId: string;
    readonly cardId: string;
  },
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<void> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  const pages = await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.resolveCardPages,
    { workspaceId: input.workspaceId, goalId: input.goalId, cardId: input.cardId, caller },
    { signal }
  );
  if (pages.length === 0) return;
  await assertWorkspaceWideKnowledgePages(
    dataRoot,
    { workspaceId: input.workspaceId, threadId: input.threadId, goalId: input.goalId, pages },
    caller,
    signal
  );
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
 * Reads one uniform projected Goal view through the single asynchronous Goal reader.
 * Loads the Workspace-wide Knowledge snapshot once before entering the Workspace read transaction.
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
  const resolved = await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.resolveId,
    { workspaceId, threadId, caller: ctx.caller },
    { signal: ctx.signal }
  );
  const goalId = address.goalId ?? resolved?.goalId;
  const allowedOpenGoalId = resolved?.isOpenToWorkspace ? (goalId ?? null) : null;
  const workspaceWideKnowledgePages = await loadWorkspaceWideKnowledgePages(
    dataRoot,
    workspaceId,
    allowedOpenGoalId,
    { caller: ctx.caller, signal: ctx.signal }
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
      readableKnowledgePages: [...workspaceWideKnowledgePages],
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
 * using Workspace-wide Knowledge availability and uniform unavailable pin markers.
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
  const resolved = await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.resolveTaskGoalId,
    { workspaceId, threadId, caller: ctx.caller },
    { signal: ctx.signal }
  );
  if (!resolved) return null;
  const workspaceWideKnowledgePages = await loadWorkspaceWideKnowledgePages(
    dataRoot,
    workspaceId,
    resolved.isOpenToWorkspace ? resolved.goalId : null,
    { caller: ctx.caller, signal: ctx.signal }
  );
  return getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.taskContext,
    {
      workspaceId,
      threadId,
      turnId,
      readableKnowledgePages: [...workspaceWideKnowledgePages],
      caller: ctx.caller,
    },
    { signal: ctx.signal }
  );
}

/** Reads active non-superseded Goal decisions available on the Goal. */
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
 * Projects a pending or settled Goal approval Gate uniformly for every member, replacing any
 * unavailable attachments with `"This attachment is no longer available"`.
 * Non-Goal gates return `{ isGoalGate: false, visible: true, hasUnavailableAttachments: false, projectedIntent: null }`.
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
): Promise<GoalGateProjection> {
  if (!isGoalApprovalGate(gate)) {
    return {
      isGoalGate: false,
      visible: true,
      hasUnavailableAttachments: false,
      projectedIntent: null,
    };
  }
  const target = await workspaceTarget(dataRoot, gate.workspaceId, {
    access: 'read',
    signal: ctx.signal,
  });
  let resolved: { goalId: string; threadId: string; isOpenToWorkspace: boolean } | null = null;
  try {
    resolved = await getCoreStorageClient(dataRoot).read(
      target,
      goalReaderOperations.ops.resolveId,
      { workspaceId: gate.workspaceId, threadId: gate.threadId, caller: ctx.caller },
      { signal: ctx.signal }
    );
  } catch {
    return {
      isGoalGate: true,
      visible: false,
      hasUnavailableAttachments: false,
      projectedIntent: null,
    };
  }
  const workspaceWideKnowledgePages = await loadWorkspaceWideKnowledgePages(
    dataRoot,
    gate.workspaceId,
    resolved?.isOpenToWorkspace ? resolved.goalId : null,
    { caller: ctx.caller, signal: ctx.signal }
  );
  return getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.projectGate,
    {
      workspaceId: gate.workspaceId,
      requestId: gate.requestId,
      outputThreadId: ctx.outputThreadId,
      toModel: ctx.toModel,
      readableKnowledgePages: [...workspaceWideKnowledgePages],
      caller: ctx.caller,
    },
    { signal: ctx.signal }
  );
}

/**
 * Verifies both Goal freshness and Workspace-wide attachment availability before a person may
 * approve a Goal request. Declining never calls this and always works.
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
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  const resolved = await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.resolveId,
    { workspaceId: input.workspaceId, threadId: input.threadId, caller },
    { signal }
  );
  const workspaceWideKnowledgePages = await loadWorkspaceWideKnowledgePages(
    dataRoot,
    input.workspaceId,
    resolved?.isOpenToWorkspace ? (input.goalId ?? resolved.goalId) : null,
    { caller, signal }
  );
  await getCoreStorageClient(dataRoot).read(
    target,
    goalReaderOperations.ops.approvable,
    {
      workspaceId: input.workspaceId,
      pendingRequestId: input.pendingRequestId,
      readableKnowledgePages: [...workspaceWideKnowledgePages],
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
