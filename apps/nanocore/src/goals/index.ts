import type { GoalEntryCommandSchema } from '@openkit/protocol';
import type { GoalView } from '@openkit/protocol/retained';
import type { z } from 'zod';
import { workspaceHistory } from '../history/work-history.js';
import { readWorkspaceWideNotebookPageIds } from '../knowledge/notebook-pages.js';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { StorageReadOperationToken } from '../storage/core-write-operation-table.js';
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

/** Exact refusal message (`A-POL-53`) when material linked to a Goal is narrower than the Workspace. */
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
const normalizePageId = (pageRef: string): string =>
  pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;
const visibilityError = () =>
  new OperationError('goal_workspace_visibility_required', GOAL_WORKSPACE_VISIBILITY_MESSAGE, 409);
const attachmentUnavailableError = () =>
  new OperationError('goal_attachment_unavailable', 'This attachment is no longer available.', 409);

type ResolvedGoal = {
  goalId: string;
  isOpenToWorkspace: boolean;
  cardPages?: string[] | undefined;
};

async function readOp<I, O>(
  dataRoot: string,
  workspaceId: string,
  op: StorageReadOperationToken<string, 'History', 'workspace', I, O>,
  input: I,
  signal?: AbortSignal
): Promise<O> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(target, op, input, { signal });
}

async function resolveWithKnowledge(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller,
  signal?: AbortSignal,
  extra?: {
    readonly forTask?: boolean | undefined;
    readonly cardId?: string | undefined;
    readonly goalId?: string | null | undefined;
  }
): Promise<{ readonly resolved: ResolvedGoal | null; readonly pages: string[] }> {
  const resolved = await readOp(
    dataRoot,
    workspaceId,
    goalReaderOperations.ops.resolve,
    {
      workspaceId,
      threadId,
      ...(extra?.forTask ? { forTask: true } : {}),
      ...(extra?.cardId ? { cardId: extra.cardId } : {}),
      caller,
    },
    signal
  );
  if (extra?.forTask && !resolved) return { resolved: null, pages: [] };
  const allowedGoalId = resolved?.isOpenToWorkspace ? (extra?.goalId ?? resolved.goalId) : null;
  const pages = [
    ...(await readWorkspaceWideNotebookPageIds(
      { ...workspaceHistory(dataRoot, workspaceId, caller), ...(signal ? { signal } : {}) },
      allowedGoalId
    )),
  ];
  return { resolved, pages };
}

async function assertPagesOpen(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller,
  pagesToCheck: readonly string[] | null,
  signal?: AbortSignal,
  cardId?: string,
  forTask?: boolean
): Promise<void> {
  if (pagesToCheck !== null && pagesToCheck.length === 0) return;
  const { resolved, pages } = await resolveWithKnowledge(
    dataRoot,
    workspaceId,
    threadId,
    caller,
    signal,
    { cardId, forTask }
  );
  const targetPages = pagesToCheck ?? resolved?.cardPages ?? [];
  if (!resolved || targetPages.length === 0) return;
  const fail = pagesToCheck === null ? attachmentUnavailableError : visibilityError;
  if (!resolved.isOpenToWorkspace) throw fail();
  const available = new Set(pages);
  for (const pageRef of targetPages) {
    if (!available.has(normalizePageId(pageRef))) throw fail();
  }
}

/** Single write-time boundary check for Knowledge pages linked to a Goal (`A-POL-53`). */
export const assertWorkspaceWideKnowledgePages = (
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId?: string | undefined;
    readonly pages: readonly string[];
  },
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<void> =>
  assertPagesOpen(dataRoot, input.workspaceId, input.threadId, caller, input.pages, signal);

/** Checks that every designated Knowledge page stored on `cardId` is still available Workspace-wide. */
export const assertCardKnowledgePagesAvailable = (
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId: string;
    readonly cardId: string;
  },
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<void> =>
  assertPagesOpen(dataRoot, input.workspaceId, input.threadId, caller, null, signal, input.cardId);

/** Checks that every designated Knowledge page on the card of a Goal Task Thread is still available Workspace-wide. */
export const assertTaskKnowledgePagesAvailable = (
  dataRoot: string,
  input: { readonly workspaceId: string; readonly threadId: string },
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<void> =>
  assertPagesOpen(
    dataRoot,
    input.workspaceId,
    input.threadId,
    caller,
    null,
    signal,
    undefined,
    true
  );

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

/** Reads one uniform projected Goal view through the single Goal reader. */
export async function readProjectedGoal(
  dataRoot: string,
  address: GoalAddress & {
    readonly inputAt?: { readonly cardId: string; readonly revision: number } | undefined;
  },
  ctx: GoalReadContext
): Promise<GoalView> {
  const { workspaceId, threadId, inputAt } = address;
  const { resolved, pages } = await resolveWithKnowledge(
    dataRoot,
    workspaceId,
    threadId,
    ctx.caller,
    ctx.signal,
    {
      goalId: address.goalId ?? null,
    }
  );
  const goalId = address.goalId ?? resolved?.goalId;
  return readOp(
    dataRoot,
    workspaceId,
    goalReaderOperations.ops.read,
    {
      workspaceId,
      threadId,
      ...(goalId !== undefined ? { goalId } : {}),
      ...(inputAt !== undefined ? { inputAt } : {}),
      toModel: ctx.toModel ?? false,
      readableKnowledgePages: pages,
      workerTaskScope: ctx.workerTaskScope ?? null,
      caller: ctx.caller,
    },
    ctx.signal
  );
}

/** Computes card graph relations strictly from the same single projected Goal read. */
export async function readProjectedGoalGraph(
  dataRoot: string,
  address: GoalAddress & { readonly cardId: string },
  ctx: GoalReadContext
) {
  const view = await readProjectedGoal(dataRoot, address, ctx);
  const g = queryCardGraph(view.cards, address.cardId);
  return {
    blockers: [...g.blockers],
    ancestors: [...g.ancestors],
    descendants: [...g.descendants],
    replacedChain: [...g.replacedChain],
  };
}

/** Reads the layered Goal Task context for a Worker Thread through the single Goal reader. */
export async function readProjectedGoalTaskContext(
  dataRoot: string,
  address: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  ctx: { readonly caller: StorageCaller; readonly signal?: AbortSignal | undefined }
): Promise<GoalTaskContextView | null> {
  const { resolved, pages } = await resolveWithKnowledge(
    dataRoot,
    address.workspaceId,
    address.threadId,
    ctx.caller,
    ctx.signal,
    { forTask: true }
  );
  if (!resolved) return null;
  return readOp(
    dataRoot,
    address.workspaceId,
    goalReaderOperations.ops.taskContext,
    { ...address, readableKnowledgePages: pages, caller: ctx.caller },
    ctx.signal
  );
}

/** Reads active non-superseded Goal decisions available on the Goal. */
export const readProjectedGoalDecisions = (
  dataRoot: string,
  address: { readonly workspaceId: string; readonly threadId: string; readonly goalId: string },
  ctx: {
    readonly caller: StorageCaller;
    readonly outputThreadId: string;
    readonly signal?: AbortSignal | undefined;
  }
) =>
  readOp(
    dataRoot,
    address.workspaceId,
    goalReaderOperations.ops.decisions,
    { ...address, outputThreadId: ctx.outputThreadId, caller: ctx.caller },
    ctx.signal
  );

/** Projects a pending or settled Goal approval Gate uniformly for every member. */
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
  let pages: string[];
  try {
    ({ pages } = await resolveWithKnowledge(
      dataRoot,
      gate.workspaceId,
      gate.threadId,
      ctx.caller,
      ctx.signal
    ));
  } catch {
    return {
      isGoalGate: true,
      visible: false,
      hasUnavailableAttachments: false,
      projectedIntent: null,
    };
  }
  return readOp(
    dataRoot,
    gate.workspaceId,
    goalReaderOperations.ops.projectGate,
    {
      workspaceId: gate.workspaceId,
      requestId: gate.requestId,
      readableKnowledgePages: pages,
      caller: ctx.caller,
    },
    ctx.signal
  );
}

/** Verifies Goal freshness and Workspace-wide attachment availability before approving a Goal request. */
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
  const { pages } = await resolveWithKnowledge(
    dataRoot,
    input.workspaceId,
    input.threadId,
    caller,
    signal,
    {
      goalId: input.goalId,
    }
  );
  await readOp(
    dataRoot,
    input.workspaceId,
    goalReaderOperations.ops.approvable,
    {
      workspaceId: input.workspaceId,
      pendingRequestId: input.pendingRequestId,
      readableKnowledgePages: pages,
      caller,
    },
    signal
  );
}

/** Reads the Core-internal Task scope of a Worker Turn (or null for non-Goal Turns). */
export const readWorkerGoalTaskScope = (
  dataRoot: string,
  input: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  signal?: AbortSignal
): Promise<GoalTaskScope | null> =>
  readOp(
    dataRoot,
    input.workspaceId,
    goalTaskOperations.ops.scope,
    { ...input, caller: CORE_CALLER },
    signal
  );

async function writeWorkerGoalOp(
  dataRoot: string,
  workspaceId: string,
  op: 'goal.entry.add' | 'goal.card.create',
  payload: Record<string, unknown>,
  signal?: AbortSignal
) {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
  await getCoreStorageClient(dataRoot).write(
    target,
    goalOperations.ops[op],
    {
      ...payload,
      workspaceId,
      operation: op,
      contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId }).root,
    } as never,
    { signal }
  );
}

type WorkerGoalWriteBase = {
  readonly workspaceId: string;
  readonly goalThreadId: string;
  readonly goalId: string;
  readonly workerIntentRevision: number;
  readonly targetThreadId: string;
  readonly requestId: string;
  readonly userId: string;
  readonly caller: StorageCaller;
};

/** Records a Worker Goal entry and returns a receipt only (never a full board view). */
export async function recordWorkerGoalEntry(
  dataRoot: string,
  input: WorkerGoalWriteBase & {
    readonly cardId: string;
    readonly cardRevision: number;
    readonly targetTurnId: string;
    readonly entry: z.output<typeof GoalEntryCommandSchema>;
  },
  signal?: AbortSignal
): Promise<WorkerGoalWriteReceipt> {
  await writeWorkerGoalOp(
    dataRoot,
    input.workspaceId,
    'goal.entry.add',
    {
      threadId: input.goalThreadId,
      goalId: input.goalId,
      requestId: input.requestId,
      caller: input.caller,
      actor: { userId: input.userId, kind: 'local' },
      workerIntentRevision: input.workerIntentRevision,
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
    signal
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
  input: WorkerGoalWriteBase & {
    readonly workerTurnId: string;
    readonly description: string;
    readonly acceptanceCriteria?: readonly string[] | undefined;
    readonly line?: string | null | undefined;
    readonly labels?: readonly string[] | undefined;
    readonly parentCardId?: string | null | undefined;
    readonly dependsOn?: readonly string[] | undefined;
  },
  signal?: AbortSignal
): Promise<WorkerGoalWriteReceipt> {
  await writeWorkerGoalOp(
    dataRoot,
    input.workspaceId,
    'goal.card.create',
    {
      threadId: input.goalThreadId,
      goalId: input.goalId,
      requestId: input.requestId,
      caller: input.caller,
      actor: { userId: input.userId, kind: 'local' },
      workerIntentRevision: input.workerIntentRevision,
      targetThreadId: input.targetThreadId,
      workerTurnId: input.workerTurnId,
      description: input.description,
      disposition: 'proposed',
      ...(input.acceptanceCriteria ? { acceptanceCriteria: [...input.acceptanceCriteria] } : {}),
      ...(input.line !== undefined ? { line: input.line } : {}),
      ...(input.labels ? { labels: [...input.labels] } : {}),
      ...(input.parentCardId !== undefined ? { parentCardId: input.parentCardId } : {}),
      ...(input.dependsOn ? { dependsOn: [...input.dependsOn] } : {}),
    },
    signal
  );
  return {
    recorded: true,
    goalId: input.goalId,
    cardId: `gc_${input.requestId}`,
    disposition: 'proposed',
  };
}

/** Derives deterministic Goal IDs for an Assistant handoff request. */
export const confirmedGoalIds = (requestId: string) => createdGoalIds(requestId);

/** Verifies a confirmed Assistant Goal handoff as Core without returning any stored Goal record. */
export const verifyConfirmedGoalHandoff = (
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly goalId: string;
    readonly expectedUserId: string;
    readonly expectedIntent: string;
  },
  signal?: AbortSignal
): Promise<'ours' | 'absent' | 'other'> =>
  readOp(
    dataRoot,
    input.workspaceId,
    goalReaderOperations.ops.verifyHandoff,
    { ...input, caller: CORE_CALLER },
    signal
  );
