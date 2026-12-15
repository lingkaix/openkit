import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  isSealedTurnTerminal,
  type Turn,
  verifyLifecycleGate,
  verifyObjectFactGate,
} from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { findCapabilityCallById } from '../capability/usage-ledger-native.js';
import type { ControlReceiptWriters } from './control-product-writer.js';
import { openControlStoreProductReadHandle } from './control-store-product-records.js';
import { workspaceDbPath } from './fs-layout.js';
import { goalCardTasks } from './schema/goals.js';
import {
  controlProductEntries,
  controlTurns,
  workspaceThreadAgentScopes,
} from './schema/work-product.js';
import {
  readTaskIngressProof,
  readTaskWorkspaceExecutions,
  type TaskRetirementAddress,
} from './task-execution-census.js';
import {
  readAgentScopes,
  retainedTurnAgent,
  type WorkspaceAgentAdmission,
} from './workspace-agent-native.js';

const targetSchema = z.enum(['Completed', 'Failed', 'Cancelled']);
const physicalObligationSchema = z
  .object({
    originalKey: z.string(),
    participantId: z.string(),
    incarnationId: z.string(),
    hostId: z.string(),
    hostTargetId: z.string(),
    epoch: z.string(),
    runOccurrenceId: z.string(),
    j2Key: z.string().nullable(),
    isolationKey: z.string().nullable(),
  })
  .strict();
const workspaceObligationSchema = z
  .object({
    originalKey: z.string(),
    kind: z.enum(['run', 'effect', 'handoff', 'output', 'mount', 'secret', 'grant', 'volume']),
    proofKey: z.string().nullable(),
    isolationKey: z.string().nullable(),
  })
  .strict();
const stopObligationsSchema = z
  .object({
    originalKey: z.string(),
    deadlineAt: z.string().datetime(),
    workspace: z.array(workspaceObligationSchema),
    // Null means the Native issuer has not yet sealed ingress; an empty array is not that proof.
    ingress: z
      .object({
        originalKey: z.string(),
        revision: z.number().int().nonnegative(),
        members: z.array(physicalObligationSchema),
      })
      .strict()
      .nullable(),
  })
  .strict();
const taskSchema = z
  .object({
    taskId: z.string(),
    workspaceId: z.string(),
    dbGeneration: z.number().int().positive(),
    threadId: z.string(),
    agentScopeKey: z.string(),
    originalKey: z.string(),
    state: z.enum(['Blocked', 'Active', 'Stopping', 'Completed', 'Failed', 'Cancelled']),
    revision: z.number().int().positive(),
    parent: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('standalone') }).strict(),
      z.object({ kind: z.literal('goal'), goalId: z.string(), cardId: z.string() }).strict(),
    ]),
    target_terminal: targetSchema.nullable(),
    terminalReason: z.string().nullable(),
    stopObligations: stopObligationsSchema.nullable(),
    cleanup_unresolved: z.boolean(),
    unresolvedIds: z.array(z.string()),
    terminalReceiptKey: z.string().nullable(),
  })
  .strict();

export type WorkspaceTask = z.infer<typeof taskSchema>;
export type TaskObligations = z.infer<typeof stopObligationsSchema>;
export type TaskStopTarget = z.infer<typeof targetSchema>;
export const isTaskTerminal = (task: WorkspaceTask) =>
  task.state === 'Completed' || task.state === 'Failed' || task.state === 'Cancelled';

/** Reads only admitted Task owner facts, not sessions, Turns or Goal reference status. */
export function readWorkspaceTasks(
  sqlite: Database.Database,
  workspaceId: string,
  threadId: string
): WorkspaceTask[] {
  const table = workspaceThreadAgentScopes;
  const row = drizzle(sqlite)
    .select({ json: table.taskInstancesJson })
    .from(table)
    .where(and(eq(table.id, threadId), eq(table.workspaceId, workspaceId)))
    .get();
  const tasks = z.record(z.string(), taskSchema).parse(JSON.parse(row?.json ?? '{}'));
  const result: WorkspaceTask[] = [];
  for (const [taskId, task] of Object.entries(tasks)) {
    if (taskId !== task.taskId || task.workspaceId !== workspaceId || task.threadId !== threadId)
      throw new Error('Inconsistent retained Task identity.');
    result.push(task);
  }
  return result;
}

/** Resolves only the original Turn's Workspace Task binding, including after the Turn ends. */
export function readAdmittedTaskForTurn(
  sqlite: Database.Database,
  workspaceId: string,
  turnId: string
) {
  const turn = drizzle(sqlite)
    .select({ record: controlTurns.recordJson })
    .from(controlTurns)
    .where(eq(controlTurns.id, turnId))
    .get();
  if (!turn) return null;
  const agent = retainedTurnAgent(sqlite, JSON.parse(turn.record));
  if (!agent || agent.workspaceId !== workspaceId || agent.fact.scope_kind !== 'task') return null;
  const task = readWorkspaceTasks(sqlite, workspaceId, agent.scopeThreadId).find(
    (entry) => entry.taskId === agent.fact.scope_ref && entry.agentScopeKey === agent.scopeKey
  );
  if (!task) throw new Error('Turn Task binding has no original owner row.');
  return task;
}

/** Reads the exact Task attached to a Turn on the current admitted Workspace generation. */
export function readWorkspaceTaskForTurn(
  dataRoot: string | null,
  workspaceId: string,
  turnId: string
) {
  if (!dataRoot) return null;
  const owner = { kind: 'workspace', workspaceId } as const;
  const db = openControlStoreProductReadHandle(workspaceDbPath(dataRoot, workspaceId), owner);
  try {
    return readAdmittedTaskForTurn(db.sqlite, workspaceId, turnId);
  } finally {
    db.close();
  }
}

/** Joins the post-terminal hint before callers read Native proof. Boot rereads a missed delivery. */
export async function hintTaskRetirement(
  dataRoot: string | null,
  turn: Turn,
  post: (
    dataRoot: string,
    input: TaskRetirementAddress & { kind: 'task-retirement' }
  ) => Promise<unknown>
): Promise<void> {
  if (!dataRoot || turn.owner.kind !== 'workspace' || !isSealedTurnTerminal(turn.status)) return;
  const workspaceId = turn.owner.workspaceId;
  await setImmediate();
  try {
    const task = readWorkspaceTaskForTurn(dataRoot, workspaceId, turn.id);
    if (task?.state !== 'Stopping' || !task.stopObligations) return;
    const input = {
      kind: 'task-retirement' as const,
      workspaceId,
      dbGeneration: task.dbGeneration,
      threadId: task.threadId,
      taskId: task.taskId,
      stopOriginalKey: task.stopObligations.originalKey,
    };
    const send = () => post(dataRoot, input).catch(() => {});
    const delivery = send();
    const remaining = Date.parse(task.stopObligations.deadlineAt) - Date.now();
    if (remaining > 0) setTimeout(() => void send(), remaining).unref();
    await delivery;
  } catch {
    // The original terminal ACK is already durable.
  }
}

function writeTask(sqlite: Database.Database, task: WorkspaceTask) {
  if (!sqlite.inTransaction)
    throw new Error('Task writes require the Workspace owner transaction.');
  const tasks = Object.fromEntries(
    readWorkspaceTasks(sqlite, task.workspaceId, task.threadId).map((entry) => [
      entry.taskId,
      entry,
    ])
  );
  const table = workspaceThreadAgentScopes;
  const result = drizzle(sqlite)
    .update(table)
    .set({ taskInstancesJson: JSON.stringify({ ...tasks, [task.taskId]: task }) })
    .where(and(eq(table.id, task.threadId), eq(table.workspaceId, task.workspaceId)))
    .run();
  if (result.changes !== 1) throw new Error('Task owner Thread no longer exists.');
}

/** Retains the one initial Task in the same transaction as the Agent's first Turn slot. */
export function admitWorkspaceTask(
  sqlite: Database.Database,
  workspaceId: string,
  scope: WorkspaceAgentAdmission,
  agentScopeKey: string
): void {
  const originalKey = scope.originalKey;
  if (scope.scopeKind !== 'task' || !originalKey)
    throw new Error('Task admission requires its original key.');
  const current = readWorkspaceTasks(sqlite, workspaceId, scope.threadId).find(
    (task) => task.taskId === scope.scopeRef
  );
  if (current) {
    if (
      current.originalKey !== originalKey ||
      current.agentScopeKey !== agentScopeKey ||
      current.state !== 'Active'
    )
      throw new Error('Task no longer admits a Turn.');
    return;
  }
  const [, dbGeneration] = JSON.parse(agentScopeKey) as [string, number];
  const link =
    scope.scopeRef === scope.threadId
      ? drizzle(sqlite)
          .select()
          .from(goalCardTasks)
          .where(eq(goalCardTasks.threadId, scope.threadId))
          .get()
      : undefined;
  if (scope.scopeRef === scope.threadId && !link)
    throw new Error('Task Goal citation has disappeared.');
  verifyObjectFactGate({
    ownerModule: 'History',
    object: 'Task',
    originalKey,
    versionEvidence: { kind: 'initial', existingRowPresent: false },
    liveAuthority: true,
  });
  writeTask(sqlite, {
    taskId: scope.scopeRef,
    workspaceId,
    dbGeneration,
    threadId: scope.threadId,
    agentScopeKey,
    originalKey,
    state: 'Active',
    revision: 1,
    parent: link
      ? { kind: 'goal', goalId: link.goalId, cardId: link.cardId }
      : { kind: 'standalone' },
    target_terminal: null,
    terminalReason: null,
    stopObligations: null,
    cleanup_unresolved: false,
    unresolvedIds: [],
    terminalReceiptKey: null,
  });
}

/** Captures original run and effect identities without consulting a mutable session projection. */
export function captureTaskWorkspaceObligations(
  sqlite: Database.Database,
  task: WorkspaceTask
): TaskObligations['workspace'] {
  const db = drizzle(sqlite);
  const turns = db
    .select({ id: controlTurns.id })
    .from(controlTurns)
    .where(
      sql`json_extract(${controlTurns.recordJson}, '$.agentScope.scopeKey') = ${task.agentScopeKey}`
    )
    .all()
    .map(({ id }) => id);
  if (!turns.length) return [];
  const runs = readTaskWorkspaceExecutions(sqlite, turns);
  const calls = db
    .select()
    .from(controlProductEntries)
    .where(
      and(
        inArray(controlProductEntries.turnId, turns),
        eq(controlProductEntries.kind, 'item'),
        eq(controlProductEntries.isCurrent, 1)
      )
    )
    .all();
  return [
    ...runs.map((run) => ({
      kind: 'run' as const,
      originalKey: run.id,
      proofKey: run.phase === 'closed' && run.exclusionRefsJson === '[]' ? run.id : null,
      isolationKey: null,
    })),
    ...calls.flatMap((call) => {
      const { type, causationId } = JSON.parse(call.identityJson);
      if (type !== 'tool-call' && type !== 'command-execution') return [];
      const metadata = call.readMetadataJson ? JSON.parse(call.readMetadataJson) : null;
      if (metadata?.effect?.kind === 'none') return [];
      const completed = metadata?.status === 'completed' && metadata.failed === false;
      const orig =
        !completed && type === 'tool-call' && typeof causationId === 'string'
          ? findCapabilityCallById({ sqlite }, causationId)
          : undefined;
      const settledMcpCall =
        orig?.family === 'mcp' &&
        orig.operation === 'mcp.call-tool' &&
        orig.workspace_id === task.workspaceId &&
        orig.thread_id === task.threadId &&
        orig.turn_id === call.turnId &&
        orig.item_id === call.id &&
        orig.completed_at !== null &&
        ['succeeded', 'failed', 'denied'].includes(orig.status)
          ? causationId
          : null;
      return [
        {
          kind: 'effect' as const,
          originalKey: call.id,
          proofKey: completed
            ? `item:${call.id}:${call.revision}`
            : settledMcpCall
              ? `capability-call:${settledMcpCall}`
              : null,
          isolationKey: null,
        },
      ];
    }),
  ];
}

/** One committed ingress fence and immutable Workspace manifest precede physical settlement. */
export function beginWorkspaceTaskStop(
  sqlite: Database.Database,
  task: WorkspaceTask,
  input: {
    target: TaskStopTarget;
    reason: string;
    originalKey: string;
    timestamp: string;
    workspaceObligations: TaskObligations['workspace'];
  },
  receiptWriters: Pick<ControlReceiptWriters, 'recordDurableOriginalCommitInTransaction'>
): void {
  if (task.state !== 'Active' && task.state !== 'Blocked') return;
  const edgeId = task.state === 'Active' ? 'K3' : 'K4';
  const originalKey = `task-stop:${task.taskId}:${input.originalKey}`;
  verifyLifecycleGate({
    ownerModule: 'History',
    object: 'Task',
    edgeId,
    originalKey,
    currentState: task.state,
    nextState: 'Stopping',
    liveAuthority: true,
    versionEvidence: { kind: 'revision', expected: task.revision, actual: task.revision },
  });
  const stopObligations = {
    originalKey,
    deadlineAt: new Date(Date.parse(input.timestamp) + 10_000).toISOString(),
    workspace: input.workspaceObligations,
    ingress: null,
  };
  writeTask(sqlite, {
    ...task,
    state: 'Stopping',
    revision: task.revision + 1,
    target_terminal: input.target,
    terminalReason: input.reason,
    stopObligations,
  });
  receiptWriters.recordDurableOriginalCommitInTransaction(sqlite, {
    originalKey,
    ownerModule: 'History',
    objectName: 'Task',
    edgeId,
    committedState: 'Stopping',
    committedAt: input.timestamp,
    intent: { taskId: task.taskId, target: input.target, reason: input.reason, stopObligations },
  });
}

/** The last fact, from either owner, runs this same in-transaction terminal decision. */
export function settleWorkspaceTask(
  sqlite: Database.Database,
  task: WorkspaceTask,
  timestamp: string,
  receiptWriters: Pick<ControlReceiptWriters, 'recordDurableOriginalCommitInTransaction'>
): boolean {
  const obligations = task.stopObligations;
  if (task.state !== 'Stopping' || !task.target_terminal || !obligations?.ingress) return false;
  const agent = readAgentScopes(sqlite, task.threadId, task.workspaceId)[task.agentScopeKey];
  if (agent?.state !== 'Stopped' || agent.active_turn_id !== null) return false;
  const current = new Map(
    captureTaskWorkspaceObligations(sqlite, task).map((entry) => [entry.originalKey, entry])
  );
  const workspace = obligations.workspace.map((entry) => ({
    ...entry,
    proofKey:
      entry.proofKey ??
      (current.get(entry.originalKey)?.kind === entry.kind
        ? (current.get(entry.originalKey)?.proofKey ?? null)
        : null),
  }));
  const pendingMembers = obligations.ingress.members.filter((member) => !member.j2Key);
  const pendingWorkspace = workspace.filter((entry) => !entry.proofKey);
  const pending = pendingMembers.length + pendingWorkspace.length;
  if (
    pending &&
    (timestamp < obligations.deadlineAt ||
      pendingMembers.some((member) => !member.isolationKey) ||
      pendingWorkspace.some((entry) => !entry.isolationKey))
  )
    return false;
  const unresolvedIds = [
    ...new Set([
      ...pendingMembers.flatMap((member) => [
        member.participantId,
        member.incarnationId,
        member.hostId,
      ]),
      ...pendingWorkspace.map((entry) => entry.originalKey),
    ]),
  ].sort();
  const target = pending > 0 ? 'Failed' : task.target_terminal;
  const edgeId = target === 'Completed' ? 'K5' : target === 'Failed' ? 'K6' : 'K7';
  const originalKey = `task-terminal:${task.taskId}`;
  verifyLifecycleGate({
    ownerModule: 'History',
    object: 'Task',
    edgeId,
    originalKey,
    currentState: 'Stopping',
    nextState: target,
    liveAuthority: true,
    versionEvidence: { kind: 'revision', expected: task.revision, actual: task.revision },
  });
  const terminal = {
    ...task,
    state: target,
    revision: task.revision + 1,
    cleanup_unresolved: pending > 0,
    unresolvedIds,
    terminalReceiptKey: originalKey,
    stopObligations: { ...obligations, workspace },
  } as const;
  writeTask(sqlite, terminal);
  receiptWriters.recordDurableOriginalCommitInTransaction(sqlite, {
    originalKey,
    ownerModule: 'History',
    objectName: 'Task',
    edgeId,
    committedState: target,
    committedAt: timestamp,
    intent: {
      taskId: task.taskId,
      parent: task.parent,
      target: task.target_terminal,
      reason: task.terminalReason,
      unresolvedIds,
      ingressKey: obligations.ingress.originalKey,
    },
  });
  return true;
}

/** Exact Workspace stop authority read on its original selected generation. */
export function requireWorkspaceTaskStop(
  sqlite: Database.Database,
  address: TaskRetirementAddress
) {
  const task = readWorkspaceTasks(sqlite, address.workspaceId, address.threadId).find(
    (value) => value.taskId === address.taskId
  );
  if (
    !task ||
    task.dbGeneration !== address.dbGeneration ||
    !task.stopObligations ||
    task.stopObligations.originalKey !== address.stopOriginalKey
  )
    throw new Error('Task retirement does not match its original Workspace stop.');
  return task;
}

/** Read-only Native receipts can advance this Task only in its own Workspace writer. */
export function retainTaskIngressProof(
  sqlite: Database.Database,
  native: Database.Database,
  address: TaskRetirementAddress,
  timestamp: string,
  receiptWriters: Pick<ControlReceiptWriters, 'recordDurableOriginalCommitInTransaction'>
) {
  const task = requireWorkspaceTaskStop(sqlite, address);
  const stop = task.stopObligations!;
  if (task.state !== 'Stopping') return null;
  const proof = readTaskIngressProof(native, address);
  if (!proof) return null;
  const previous = stop.ingress;
  if (
    previous &&
    (previous.originalKey !== proof.originalKey ||
      previous.revision !== proof.revision ||
      !isDeepStrictEqual(
        previous.members.map(({ j2Key, isolationKey, ...member }) => member),
        proof.members.map(({ j2Key, isolationKey, ...member }) => member)
      ))
  )
    throw new Error('The original Task ingress census cannot change.');
  const ingress = {
    ...proof,
    members: proof.members.map((member, index) => ({
      ...member,
      j2Key: member.j2Key ?? previous?.members[index]?.j2Key ?? null,
    })),
  };
  const next = isDeepStrictEqual(previous, ingress)
    ? task
    : {
        ...task,
        revision: task.revision + 1,
        stopObligations: { ...stop, ingress },
      };
  if (next !== task) writeTask(sqlite, next);
  return settleWorkspaceTask(sqlite, next, timestamp, receiptWriters) ? task.parent : null;
}

/** Boot and normal wake use the same immutable Task stop addresses. */
export function listWorkspaceTaskStops(
  sqlite: Database.Database,
  workspaceId: string
): TaskRetirementAddress[] {
  const table = workspaceThreadAgentScopes;
  const threads = drizzle(sqlite)
    .select({ id: table.id })
    .from(table)
    .where(eq(table.workspaceId, workspaceId))
    .all();
  return threads.flatMap(({ id }) =>
    readWorkspaceTasks(sqlite, workspaceId, id).flatMap((task) =>
      task.state === 'Stopping' && task.stopObligations
        ? [
            {
              workspaceId,
              dbGeneration: task.dbGeneration,
              taskId: task.taskId,
              threadId: id,
              stopOriginalKey: task.stopObligations.originalKey,
            },
          ]
        : []
    )
  );
}
