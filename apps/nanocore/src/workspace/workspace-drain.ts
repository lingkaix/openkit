import type { ActorRef } from '@openkit/protocol';
import { z } from 'zod';
import { settleGoal, stopGoal } from '../goals/goal-stop.js';
import { openTasks } from '../goals/goal-task-state.js';
import { stopAgent, stopAgentEffects } from '../history/agent-stop.js';
import {
  closeOutRequests,
  closeoutEffects,
  closeoutTurnId,
  requestsToCloseOut,
} from '../history/gate-closeout.js';
import { decidedGateEffect, isUnfinished } from '../history/gate-outcomes.js';
import { endPendingGate, SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import type { HistoryReader, HistoryWriter } from '../history/history-events.js';
import {
  listUnfinishedTurnRows,
  readActiveTurnRow,
  readThreadRow,
  type TurnRow,
} from '../history/history-records.js';
import {
  cancelTurn,
  cancelTurnEffects,
  endTurn,
  endTurnEffects,
  isEndedTurn,
} from '../history/history-turns.js';
import { TurnStateSchema } from '../history/retained-work-metadata-v1.js';
import { readWorkerCheckpointInTx } from '../runtime/worker-checkpoint-storage-ops.js';
import { endedDeliveries, settleDelivery, unconfirmed } from '../runtime/worker-outcomes.js';
import { isTerminalWorkerTurnStage } from '../runtime/worker-stage.js';
import { bindStorageTxOwner } from '../storage/control-store.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  type AgentRow,
  goalState,
  readAgent,
  readGoal,
} from '../storage/lifecycle-bindings-agents.js';
import {
  GATE_BINDING,
  ITEM_BINDING,
  SELECT_STORED_ITEM_COLUMNS,
  type StoredGateRow,
  type StoredItemRow,
} from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';

function unreadable(): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'History',
    check: 'workspace-drain',
    stage: 'execute',
  });
}
function agents(tx: StorageReadTx, workspaceId: string) {
  const open: AgentRow[] = [];
  for (const row of tx.all<{ threadId: string; workspaceId: string; scopes: string }>(
    `SELECT id AS threadId,workspace_id AS workspaceId,agent_scopes_json AS scopes FROM control_threads WHERE agent_scopes_json <> '{}'`
  )) {
    if (row.workspaceId !== workspaceId) unreadable();
    const scopes: unknown = JSON.parse(row.scopes);
    if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) unreadable();
    for (const scopeKey of Object.keys(scopes)) {
      const agent = readAgent(tx, { scopeKey, threadId: row.threadId });
      if (!agent || agent.fact.workspaceId !== workspaceId) unreadable();
      if (agent.fact.state !== 'Stopped') open.push(agent);
    }
  }
  return open;
}
function goals(tx: StorageReadTx, workspaceId: string) {
  return tx
    .all<{ goalId: string }>('SELECT goal_id AS goalId FROM goals')
    .map(({ goalId }) => readGoal(tx, { workspaceId, goalId }) ?? unreadable())
    .filter((row) => ['Active', 'Blocked', 'Stopping'].includes(goalState(row)));
}
const taskState = z.enum(['Blocked', 'Active', 'Stopping', 'Completed', 'Failed', 'Cancelled']);
function unfinishedTasks(tx: StorageReadTx, workspaceId: string) {
  let count = 0;
  for (const { threadId, entries } of tx.all<{ threadId: string; entries: string }>(
    `SELECT id AS threadId,task_instances_json AS entries FROM control_threads WHERE task_instances_json <> '{}'`
  )) {
    const tasks = z
      .record(
        z.string(),
        z.object({
          taskId: z.string(),
          workspaceId: z.string(),
          threadId: z.string(),
          state: taskState,
          cleanup_unresolved: z.boolean(),
        })
      )
      .parse(JSON.parse(entries));
    for (const [id, task] of Object.entries(tasks)) {
      if (task.taskId !== id || task.threadId !== threadId || task.workspaceId !== workspaceId)
        unreadable();
      if (!['Completed', 'Cancelled', 'Failed'].includes(task.state)) count++;
    }
  }
  return count;
}

/** W1 and W5 use the same stored facts. An absent or unrecognized status never proves closure. */
export function countUnfinishedWorkInTx(tx: StorageReadTx, workspaceId: string) {
  let count =
    agents(tx, workspaceId).length +
    goals(tx, workspaceId).length +
    unfinishedTasks(tx, workspaceId);
  for (const { status, n } of tx.all<{ status: string; n: number }>(
    'SELECT status,count(*) AS n FROM control_turns GROUP BY status'
  ))
    if (!isEndedTurn(TurnStateSchema.parse(status))) count += n;
  for (const gate of tx.all<StoredGateRow>(`SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests`)) {
    if (gate.workspace_id !== workspaceId) unreadable();
    if (
      GATE_BINDING.decodeState(gate) === 'Pending' ||
      isUnfinished(gate) ||
      (gate.claim === 'unclaimed' && gate.disposition === null)
    )
      count++;
  }
  for (const item of tx.all<StoredItemRow>(
    `SELECT ${SELECT_STORED_ITEM_COLUMNS} FROM control_product_entries WHERE kind='item' AND is_current=1`
  ))
    if (ITEM_BINDING.decodeState(item) === 'Open') count++;
  // Execution derives checkpoint stage from the bound Turn, not the legacy stage column.
  for (const { threadId, turnId, checkpointId } of tx.all<{
    threadId: string;
    turnId: string;
    checkpointId: string;
  }>(
    'SELECT thread_id AS threadId,turn_id AS turnId,checkpoint_id AS checkpointId FROM worker_turn_checkpoints'
  )) {
    const checkpoint = readWorkerCheckpointInTx(tx, workspaceId, threadId, turnId);
    if (!checkpoint || checkpoint.checkpointId !== checkpointId) unreadable();
    if (!isTerminalWorkerTurnStage(checkpoint.stage)) count++;
  }
  return count;
}

interface Drain {
  workspaceId: string;
  actorUserId: string;
  actor?: ActorRef | undefined;
  reason: 'workspace-archived' | 'workspace-restored';
  checkedAt: number;
}
function expired(row: TurnRow, drain: Drain) {
  return (
    row.state === 'Cancelling' && Date.parse(row.stored.abort_deadline_at ?? '') <= drain.checkedAt
  );
}
function requests(reader: HistoryReader, { workspaceId, reason }: Drain) {
  return reader.tx
    .all<{ threadId: string }>(
      'SELECT DISTINCT thread_id AS threadId FROM pending_requests ORDER BY thread_id'
    )
    .flatMap(({ threadId }) => {
      const closed = requestsToCloseOut(reader.tx, threadId, reason).filter(
        ({ gate }) => !isUnfinished(gate)
      );
      if (!closed.length) return [];
      const thread = readThreadRow(reader.tx, reader.owner, threadId) ?? unreadable();
      const turnId = closeoutTurnId({
        workspaceId,
        threadId,
        requestId: JSON.stringify([reason, ...closed.map((c) => c.gate.request_id)]),
      });
      return [{ thread, closed, turnId }];
    });
}

// A delivery Turn can end before the drain starts, including while admission is closed.
function endedWorkspaceDeliveries({ tx, owner }: HistoryReader) {
  return tx
    .all<{ threadId: string }>(
      `SELECT DISTINCT thread_id AS threadId FROM pending_requests
       WHERE delivery = 'frozen' ORDER BY thread_id`
    )
    .flatMap(({ threadId }) => endedDeliveries(tx, owner, threadId));
}

export function archiveWorkEffects(reader: HistoryReader, input: Drain): LifecycleEffect[] {
  const effects: LifecycleEffect[] = [];
  const deliveries = new Map(
    endedWorkspaceDeliveries(reader).map(({ gate }) => [gate.request_id, gate])
  );
  const waiting = new Set<string>();
  const overdue = new Set<string>();
  for (const row of listUnfinishedTurnRows(reader.tx, reader.owner)) {
    const id = row.turn.id;
    const expires = expired(row, input);
    if (expires) overdue.add(id);
    const changes = expires
      ? endTurnEffects(reader, id, { outcome: 'cancelled' })
      : cancelTurnEffects(reader, id, 'cancelled');
    if (
      changes.some((effect) => effect.object === 'Turn' && effect.endsIn.includes('Cancelling'))
    ) {
      waiting.add(row.turn.threadId);
    } else {
      for (const gate of unconfirmed(reader.tx, id))
        if (gate.delivery === 'frozen') deliveries.set(gate.request_id, gate);
    }
    for (const change of changes) {
      if (change.object === 'Gate') continue;
      if (change.object === 'Agent') {
        if (expires) effects.push({ ...change, endsIn: ['Stopped'] });
      } else effects.push(change);
    }
  }
  for (const agent of agents(reader.tx, input.workspaceId)) {
    if (agent.fact.active_turn_id && overdue.has(agent.fact.active_turn_id)) continue;
    effects.push(...stopAgentEffects(reader, agent).filter((effect) => effect.object === 'Agent'));
  }
  for (const { closed, turnId, thread } of requests(reader, input)) {
    if (!waiting.has(thread.thread.id)) effects.push(...closeoutEffects(reader, closed, turnId));
    else
      for (const { gate, ends } of closed)
        if (ends)
          effects.push({
            object: 'Gate',
            subjectKey: { requestId: gate.request_id },
            endsIn: ['Denied'],
          });
  }
  // Closeout and delivery can both write the same Gate. Declare it once.
  for (const effect of effects)
    if (effect.object === 'Gate') deliveries.delete(effect.subjectKey.requestId);
  for (const gate of deliveries.values()) effects.push(decidedGateEffect(gate));
  for (const { goal } of goals(reader.tx, input.workspaceId)) {
    effects.push({
      object: 'Goal',
      subjectKey: { workspaceId: input.workspaceId, goalId: goal.goalId },
      endsIn: ['Stopping', 'Completed', 'Failed', 'Cancelled'],
      optional: !!goal.stopping,
    });
    // The Turns, the Agents and the requests of a Task are among those above.
    for (const { fact } of openTasks(reader.tx, goal))
      effects.push({
        object: 'Task',
        subjectKey: fact,
        endsIn: ['Stopping', 'Failed', 'Cancelled'],
        optional: fact.state === 'Stopping',
      });
  }
  return effects;
}

function claimedWithoutDisposition(tx: StorageReadTx) {
  return tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE claim = 'claimed' AND disposition IS NULL
     ORDER BY created_at, request_id`
  );
}

/** The recovery of a running call and the closeout of a claimed Gate both leave an unknown outcome. */
export function inspectRestoreWork(tx: StorageReadTx, workspaceId: string) {
  const unknown = new Set(claimedWithoutDisposition(tx).map((gate) => gate.raising_turn_id));
  for (const { turnId } of tx.all<{ turnId: string }>(
    `SELECT turn_id AS turnId FROM capability_calls WHERE turn_id IS NOT NULL AND status IN ('running', 'unknown')
     UNION SELECT raising_turn_id FROM pending_requests WHERE disposition = 'outcome-unknown'`
  ))
    unknown.add(turnId);
  return {
    unfinishedCount: countUnfinishedWorkInTx(tx, workspaceId),
    unfinishedTurnIds: listUnfinishedTurnRows(tx, { kind: 'workspace', workspaceId })
      .map(({ turn }) => turn.id)
      .sort(),
    unknownEffectTurnIds: [...unknown].sort(),
  };
}

/** Close captured approvals before ending their Turns. A live effect keeps its slot until acknowledged. */
export function settleWorkspaceWork(writer: HistoryWriter, input: Drain) {
  const { workspaceId, actorUserId, reason } = input;
  const restored = reason === 'workspace-restored';
  const actor: ActorRef = input.actor ?? { kind: 'user' as const, id: actorUserId };
  const endingActor =
    actor.kind === 'user'
      ? { kind: 'user' as const, id: actor.id }
      : { kind: 'system' as const, id: actor.id };
  if (restored) {
    // On a restored snapshot no approved command or captured call is still executing; seal any
    // claimed-without-disposition Gate as outcome-unknown so closeout finishes cleanly (A-STO-32).
    for (const gate of claimedWithoutDisposition(writer.tx)) {
      runObjectFactWrite(writer.tx, {
        kind: 'fact',
        object: 'Gate',
        ownerModule: 'History',
        subjectKey: { requestId: gate.request_id },
        expectedVersion: gate.updated_at,
        originalKey: `gate-restore-unknown:${gate.request_id}`,
        recordOriginalCommit: false,
        committedAt: writer.now,
        decide: () => ({
          authorized: true,
          patch: {
            claim: 'finished' as const,
            disposition: 'outcome-unknown' as const,
            dispositionReason: 'workspace-restored',
            heldResultJson: null,
            updatedAt: writer.now,
          },
        }),
      });
    }
  }
  const turns = listUnfinishedTurnRows(writer.tx, writer.owner);
  const openAgents = agents(writer.tx, workspaceId);
  const closing = requests(writer, input);
  for (const { closed } of closing)
    for (const { gate, ends } of closed)
      if (ends) endPendingGate(writer.tx, gate, { endingActor, reason, now: writer.now });
  const deadline = new Date(Date.parse(writer.now) + 30000).toISOString();
  if (restored) {
    for (const { turn, state } of turns) {
      if (state === 'Cancelling') endTurn(writer, turn.id, { outcome: 'cancelled' });
      else
        endTurn(
          writer,
          turn.id,
          {
            outcome: 'failed',
            error: {
              code: 'restored_from_snapshot',
              message: 'The Workspace was restored from a snapshot.',
            },
          },
          { terminalReason: 'restored_from_snapshot' }
        );
    }
  }
  for (const agent of openAgents) stopAgent(writer, agent, deadline);
  if (!restored) {
    const claimed = new Set(openAgents.map(({ fact }) => fact.active_turn_id));
    for (const row of turns) {
      if (expired(row, input)) endTurn(writer, row.turn.id, { outcome: 'cancelled' });
      else if (!claimed.has(row.turn.id))
        cancelTurn(writer, row.turn.id, { outcome: 'cancelled', abortDeadlineAt: deadline });
    }
  }
  // Delivery is a separate, Core-local Turn. It cannot run until the raising Turn is terminal.
  for (const { thread, closed, turnId } of closing) {
    if (!readActiveTurnRow(writer.tx, writer.owner, thread.thread.id))
      closeOutRequests(writer, thread, closed, { turnId, actor });
  }
  for (const row of goals(writer.tx, workspaceId)) {
    const { goalId } = row.goal;
    stopGoal(writer, row, {
      actor,
      reason: restored ? 'restored_from_snapshot' : 'Workspace archived.',
      target: restored ? 'Failed' : 'Cancelled',
      originalKey: `${reason}:${goalId}`,
    });
    settleGoal(writer, readGoal(writer.tx, { workspaceId, goalId }) ?? unreadable(), {
      actor,
      reason: restored ? 'restored_from_snapshot' : 'Workspace archived.',
    });
  }
  // Read the current Gate revisions after closeout. Cancelling Turns still hold their input.
  for (const delivery of endedWorkspaceDeliveries(writer)) settleDelivery(writer, delivery, false);
  return turns.map(({ turn }) => turn.id).sort();
}

function assertSingleWorkspaceRestoreTerminalTasks(tx: StorageReadTx, workspaceId: string): void {
  for (const { threadId, entries } of tx.all<{ threadId: string; entries: string }>(
    `SELECT id AS threadId,task_instances_json AS entries FROM control_threads WHERE task_instances_json <> '{}'`
  )) {
    const tasks = z
      .record(
        z.string(),
        z.object({
          taskId: z.string(),
          workspaceId: z.string(),
          threadId: z.string(),
          state: taskState,
        })
      )
      .parse(JSON.parse(entries));
    for (const [id, task] of Object.entries(tasks)) {
      if (
        task.taskId !== id ||
        task.threadId !== threadId ||
        task.workspaceId !== workspaceId ||
        !['Completed', 'Cancelled', 'Failed'].includes(task.state)
      )
        unreadable();
    }
  }
}

export function settleRestoredWork(
  writer: HistoryWriter,
  workspaceId: string,
  actor: string | ActorRef,
  mode?: 'single-workspace-restore' | 'whole-deployment-restore'
) {
  bindStorageTxOwner(writer.tx, {
    ownerModule: 'History',
    scope: 'workspace',
    allowedObjects: ['Turn', 'Item', 'Gate', 'Agent', 'Goal', 'Task'],
  });
  if (mode === 'single-workspace-restore') {
    assertSingleWorkspaceRestoreTerminalTasks(writer.tx, workspaceId);
  }
  const effectiveWriter: HistoryWriter =
    mode === 'whole-deployment-restore'
      ? { ...writer, restoreExecutionMode: 'whole-deployment-restore' }
      : writer;
  const actorUserId = typeof actor === 'string' ? actor : actor.id;
  const actorRef = typeof actor === 'string' ? undefined : actor;
  const ids = settleWorkspaceWork(effectiveWriter, {
    workspaceId,
    actorUserId,
    actor: actorRef,
    reason: 'workspace-restored',
    checkedAt: Date.parse(writer.now),
  });
  if (countUnfinishedWorkInTx(writer.tx, workspaceId) !== 0) unreadable();
  return ids;
}
