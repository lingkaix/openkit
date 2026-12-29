import type { ActorRef } from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { stopAgent, stopAgentEffects } from '../history/agent-stop.js';
import {
  closeOutRequests,
  closeoutEffects,
  closeoutTurnId,
  requestsToCloseOut,
} from '../history/gate-closeout.js';
import { endPendingGate, SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import {
  type HistoryReader,
  type HistoryWriter,
  refuseHistoryConflict,
} from '../history/history-events.js';
import { readActiveTurnRow, readThreadRow } from '../history/history-records.js';
import { cancelTurn, cancelTurnEffects, stopsAtOnce } from '../history/history-turns.js';
import {
  endWorkGrantsForOwnerInTx,
  hasWorkPolicyTablesInTx,
} from '../policy/work-policy-grants.js';
import { agentScopeKey } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import {
  isOutcomeUnknown,
  isTaskEnded,
  type TaskRow,
  taskAgent,
} from '../storage/lifecycle-bindings-tasks.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { type GoalTaskLink, writeTaskLink } from './goal-cards.js';
import { taskCanSettle, taskKey } from './goal-task-state.js';

/*
 * The Tasks of a Goal. Each one is a Worker Thread that works for one card.
 *
 * A Task takes the messages of the Coordinator one after the other. It ends in two steps, because a
 * Worker can still work when somebody stops it: first nothing new starts and the Worker is asked to
 * stop, and when its last Turn has ended, the Task ends too.
 */

const newAgentKey = (workspaceId: string, generation: number, threadId: string) => ({
  threadId,
  scopeKey: agentScopeKey(workspaceId, generation, 'task', threadId),
});

/** Lifecycle subjects of `createTask`. */
export function createTaskEffects(
  workspaceId: string,
  threadId: string,
  generation: number
): LifecycleEffect[] {
  return [
    { object: 'Task', subjectKey: taskKey(workspaceId, threadId), endsIn: ['Active'] },
    {
      object: 'Agent',
      subjectKey: newAgentKey(workspaceId, generation, threadId),
      endsIn: ['Active'],
    },
  ];
}

/** Makes a Thread the Task Thread of one card. */
export function createTask(
  writer: HistoryWriter & { readonly generation: number },
  workspaceId: string,
  link: GoalTaskLink
): void {
  const { tx, now, requestId, generation } = writer;
  const { threadId, goalId, cardId } = link;
  writeTaskLink(tx, link);
  const agent = newAgentKey(workspaceId, generation, threadId);
  const common = { ownerModule: 'History' as const, committedAt: now, requestId };
  const originalKey = `task-create:${threadId}`;
  runObjectFactWrite(tx, {
    ...common,
    kind: 'create',
    object: 'Agent',
    subjectKey: agent,
    originalKey: `task-agent:${threadId}`,
    initialState: 'Active',
    decide: () => ({ authorized: true, data: { originalKey, turnId: null } }),
  });
  runObjectFactWrite(tx, {
    ...common,
    kind: 'create',
    object: 'Task',
    subjectKey: taskKey(workspaceId, threadId),
    originalKey,
    initialState: 'Active',
    decide: () => ({
      authorized: true,
      data: {
        dbGeneration: generation,
        agentScopeKey: agent.scopeKey,
        originalKey,
        parent: { kind: 'goal', goalId, cardId },
      },
    }),
  });
}

/** What the stop of a Task finds: its open requests, and the Turn that is not finished. */
function stopOf(reader: HistoryReader, { fact }: TaskRow) {
  const { tx, owner } = reader;
  const turn = readActiveTurnRow(tx, owner, fact.threadId);
  return {
    turn,
    /** A Worker works on the Turn, and its executor ends it. */
    leavesTurn: turn?.state === 'Running' && !stopsAtOnce(reader, turn),
    requests: tx.all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE thread_id = ? AND state = 'pending' ORDER BY created_at, request_id`,
      fact.threadId
    ),
  };
}

/** Lifecycle subjects of `stopTask`. */
export function stopTaskEffects(reader: HistoryReader, task: TaskRow): LifecycleEffect[] {
  const { fact } = task;
  if (fact.state !== 'Active') return [];
  const { turn, leavesTurn, requests } = stopOf(reader, task);
  const agent = stopAgentEffects(reader, taskAgent(task), leavesTurn);
  const changes = [
    ...agent,
    ...(turn && !leavesTurn && !agent.some(({ object }) => object === 'Turn')
      ? cancelTurnEffects(reader, turn.turn.id, 'cancelled')
      : []),
  ];
  return [
    {
      object: 'Task',
      subjectKey: taskKey(fact.workspaceId, fact.threadId),
      expectedVersion: fact.revision,
      endsIn: ['Stopping'],
    },
    ...changes.filter(({ object }) => object !== 'Gate'),
    ...requests.map(
      ({ request_id: requestId }): LifecycleEffect => ({
        object: 'Gate',
        subjectKey: { requestId },
        endsIn: ['Denied'],
      })
    ),
  ];
}

function closeTaskWorkGrants(
  writer: HistoryWriter,
  task: { readonly workspaceId: string; readonly threadId: string; readonly taskId: string },
  actor: ActorRef,
  cause: 'cancelled' | 'container_closed'
): void {
  if (!hasWorkPolicyTablesInTx(writer.tx)) return;
  const closeAudit = prepareAuditEvent({
    workspaceId: task.workspaceId,
    threadId: task.threadId,
    requestId: writer.requestId,
    actor,
    category: 'system',
    action: 'work_policy.grant.end',
    resource: `task:${task.taskId}`,
    outcome: 'succeeded',
    summary: `Closed work grants for Task ${task.taskId} (${cause}).`,
    now: new Date(writer.now),
  });
  const closedByTask = endWorkGrantsForOwnerInTx(writer.tx, {
    anchorKind: 'task',
    anchorId: task.taskId,
    cause,
    effectiveAt: writer.now,
    auditEventId: closeAudit.id,
    actor,
    preserveRestrictions: true,
  });
  const closedByThread = endWorkGrantsForOwnerInTx(writer.tx, {
    anchorKind: 'thread',
    anchorId: task.threadId,
    cause,
    effectiveAt: writer.now,
    auditEventId: closeAudit.id,
    actor,
    preserveRestrictions: true,
  });
  if (closedByTask.length > 0 || closedByThread.length > 0) {
    appendAuditEvent(writer.tx, closeAudit);
  }
}

/**
 * Stops a Task: it takes no message any more, nobody can approve its open requests, and what can end
 * at once ends. `settleTask` ends it (K5 Completed, K6 Failed, or K7 Cancelled) once its Worker has
 * stopped and resources are released.
 */
export function stopTask(
  writer: HistoryWriter,
  task: TaskRow,
  {
    actor,
    reason,
    target = 'Cancelled',
  }: {
    readonly actor: ActorRef;
    readonly reason: string;
    readonly target?: 'Completed' | 'Failed' | 'Cancelled';
  }
): void {
  const { tx, now, requestId } = writer;
  const { fact } = task;
  if (fact.state !== 'Active') return;
  const { turn, leavesTurn, requests } = stopOf(writer, task);
  runLifecycleTransition(tx, {
    object: 'Task',
    ownerModule: 'History',
    edgeId: 'K3',
    subjectKey: taskKey(fact.workspaceId, fact.threadId),
    expectedVersion: fact.revision,
    originalKey: `task-stop:${fact.taskId}`,
    committedAt: now,
    requestId,
    decide: () => ({
      authorized: true,
      patch: { target_terminal: target, terminalReason: reason },
    }),
  });
  const endingActor =
    actor.kind === 'user'
      ? { kind: 'user' as const, id: actor.id }
      : actor.kind === 'system'
        ? { kind: 'system' as const, id: actor.id }
        : refuseHistoryConflict('goal-task-stop-actor');
  closeTaskWorkGrants(writer, fact, actor, 'cancelled');
  for (const gate of requests)
    endPendingGate(tx, gate, {
      reason: 'task-stopped',
      endingActor,
      now,
    });
  const abortDeadlineAt = new Date(Date.parse(now) + 30_000).toISOString();
  stopAgent(writer, taskAgent(task), abortDeadlineAt, leavesTurn);
  // A queued Turn holds no Agent yet, so its Agent cannot end it.
  const left = !leavesTurn && turn && readActiveTurnRow(tx, writer.owner, fact.threadId);
  if (left) cancelTurn(writer, left.turn.id, { outcome: 'cancelled', abortDeadlineAt });
}

/** What the end of a stopped Task closes, or null while something still works for it. */
function endOf(reader: HistoryReader, task: TaskRow) {
  const { tx } = reader;
  const { threadId, workspaceId, taskId } = task.fact;
  const evidence = taskCanSettle(reader, task);
  if (!evidence) return null;
  const unresolvedIds = [...evidence.unresolvedIds];
  return {
    evidence,
    unresolvedIds,
    failed: isOutcomeUnknown(tx, task) || unresolvedIds.length > 0,
    closed: requestsToCloseOut(tx, threadId, 'task-stopped'),
    turnId: closeoutTurnId({ workspaceId, threadId, requestId: `task-end:${taskId}` }),
  };
}

/** Lifecycle subjects of `settleTask`. */
export function settleTaskEffects(reader: HistoryReader, task: TaskRow): LifecycleEffect[] {
  const end = endOf(reader, task);
  if (!end) return [];
  const { workspaceId, threadId, revision, target_terminal } = task.fact;
  const nextState = end.failed
    ? 'Failed'
    : target_terminal === 'Completed'
      ? 'Completed'
      : target_terminal === 'Failed'
        ? 'Failed'
        : 'Cancelled';
  return [
    {
      object: 'Task',
      subjectKey: taskKey(workspaceId, threadId),
      expectedVersion: revision,
      endsIn: [nextState],
    },
    ...(end.closed.length > 0 ? closeoutEffects(reader, end.closed, end.turnId) : []),
  ];
}

/**
 * Ends a stopped Task when nothing works for it any more, and tells whether it has ended. Its Thread
 * then shows the outcomes that no Worker takes any more. A Task whose Worker left an unknown outcome
 * ends as failed, whatever was asked. Normal delivery ends via K5 (Completed), failure via K6,
 * cancellation via K7. Ending a Task never automatically accepts the card.
 */
export function settleTask(writer: HistoryWriter, task: TaskRow, actor: ActorRef): boolean {
  const end = endOf(writer, task);
  if (!end) return isTaskEnded(task);
  const { workspaceId, threadId, taskId, revision, target_terminal } = task.fact;
  const originalKey = `task-end:${taskId}`;
  const edgeId = end.failed
    ? 'K6'
    : target_terminal === 'Completed'
      ? 'K5'
      : target_terminal === 'Failed'
        ? 'K6'
        : 'K7';
  runLifecycleTransition(writer.tx, {
    object: 'Task',
    ownerModule: 'History',
    edgeId,
    subjectKey: taskKey(workspaceId, threadId),
    expectedVersion: revision,
    originalKey,
    committedAt: writer.now,
    requestId: writer.requestId,
    evidence: end.evidence,
    decide: () => ({
      authorized: true,
      patch: {
        terminalReceiptKey: originalKey,
        cleanup_unresolved: end.unresolvedIds.length > 0,
        unresolvedIds: end.unresolvedIds,
      },
    }),
  });
  closeTaskWorkGrants(
    writer,
    { workspaceId, threadId, taskId },
    actor,
    end.failed ? 'container_closed' : 'cancelled'
  );
  if (end.closed.length > 0) {
    const thread = readThreadRow(writer.tx, writer.owner, threadId);
    if (!thread) return refuseHistoryConflict('goal-task-thread');
    closeOutRequests(writer, thread, end.closed, {
      turnId: end.turnId,
      actor,
    });
  }
  return true;
}
