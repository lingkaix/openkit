import { LIFECYCLE_EDGE_CONTRACTS, verifyLifecycleGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { advanceGoalForThread } from '../runtime/goal-native.js';
import {
  commitInSingleFileTransaction,
  readDurableOriginalCommitByKey,
  recordDurableOriginalCommitInTransaction,
} from './lifecycle-commit-p03.js';
import { controlProductEntries, controlTurns } from './schema/work-product.js';
import { retainedTurnAgent, writeAgentScopes } from './workspace-agent-native.js';
import {
  readWorkspaceTasks,
  retainTaskIngressProof,
  settleWorkspaceTask,
} from './workspace-task-native.js';

/** Rechecks Task once after original Native retention; only a new terminal fact advances Goal. */
export function consumeTaskRetirement(
  sqlite: Database.Database,
  native: Database.Database,
  address: Parameters<typeof retainTaskIngressProof>[2],
  timestamp: string
): string | null {
  const parent = retainTaskIngressProof(sqlite, native, address, timestamp);
  if (!parent) return null;
  advanceGoalForThread(sqlite, address.threadId, 'advance');
  return parent.kind === 'goal' ? parent.goalId : null;
}

export type WorkTurnLifecycleEdgeId =
  | 'T2'
  | 'T3'
  | 'T4'
  | 'T5'
  | 'T6'
  | 'T7'
  | 'T9'
  | 'T10'
  | 'T11'
  | 'T12'
  | 'T13';

function frozenTurnEdge(edgeId: string) {
  return LIFECYCLE_EDGE_CONTRACTS.find((edge) => edge.object === 'Turn' && edge.id === edgeId);
}

export function readTurnFrozenState(status: string, record: Record<string, unknown>): string {
  if (typeof record.lifecycleState === 'string') return record.lifecycleState;
  switch (status) {
    case 'running':
      return 'Running';
    case 'pending':
      return 'Queued';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
    case 'interrupted':
      return 'Cancelled';
    default:
      return status;
  }
}

export function selectWorkTurnEdge(from: string, to: string) {
  return LIFECYCLE_EDGE_CONTRACTS.find(
    (edge) => edge.object === 'Turn' && edge.from === from && edge.to === to
  );
}

export function toTurnDbStatus(
  frozenState: string,
  publicStatus?: 'cancelled' | 'interrupted'
): 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' {
  switch (frozenState) {
    case 'Queued':
      return 'pending';
    case 'Running':
    case 'Waiting':
    case 'Cancelling':
      return 'running';
    case 'Completed':
      return 'completed';
    case 'Failed':
      return 'failed';
    case 'Cancelled':
      return publicStatus ?? 'cancelled';
    default:
      throw new Error(`Unsupported frozen Turn state ${frozenState}.`);
  }
}

function isTerminalTurnState(frozenState: string): boolean {
  return frozenState === 'Completed' || frozenState === 'Failed' || frozenState === 'Cancelled';
}

export function parseRecordObject(json: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Retained work record JSON must be an object.');
  }
  return parsed as Record<string, unknown>;
}

export function isOpenWorkItemStatus(status: unknown): boolean {
  return status === 'in_progress' || status === 'open' || status === 'streaming';
}

/**
 * Single-owner History Turn lifecycle transition executor (r11, r13, T2-T7, T9-T13; T8 forbidden).
 * Uses ONLY the frozen LIFECYCLE_EDGE_CONTRACTS table from @openkit/protocol (no local edge map).
 * - G1: preserves Thread.threadBinding.currentRun on terminal transitions so late prior-run reports match.
 * - G3: T13 reads control_product_entries inside the transaction to verify no Open Item remains unsettled.
 */
export function transitionTurnLifecycleInTransaction(
  sqlite: Database.Database,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly edgeId: WorkTurnLifecycleEdgeId;
    readonly expectedTurnRevision: number;
    readonly liveAuthority: boolean;
    readonly publicStatus?: 'cancelled' | 'interrupted';
    readonly agentSessionId?: string | null;
    readonly recordOverride?: Record<string, unknown>;
    readonly terminalReason?: string;
    readonly timestamp: string;
  }
): { readonly turnRevision: number; readonly status: string } {
  const edge = frozenTurnEdge(input.edgeId);
  if (!edge || edge.id === 'T1') {
    throw new Error(
      `Illegal Turn transition edge ${String(input.edgeId)} (T8 is removed in v3.1).`
    );
  }
  const originalKey = `turn-edge:${input.turnId}:${edge.id}:${input.expectedTurnRevision}`;
  const toDb = toTurnDbStatus(edge.to, input.publicStatus);
  const terminal = isTerminalTurnState(edge.to);
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const original = readDurableOriginalCommitByKey(db, originalKey);
      if (original) {
        const intent = parseRecordObject(original.intentJson);
        if (
          original.edgeId !== edge.id ||
          intent.threadId !== input.threadId ||
          intent.status !== toDb ||
          intent.terminalReason !== (input.terminalReason || undefined) ||
          typeof intent.turnRevision !== 'number'
        )
          throw new Error(`Turn ${edge.id} transition disagrees with the retained original.`);
        return { kind: 'idempotent', value: { turnRevision: intent.turnRevision, status: toDb } };
      }
      const turn = drizzle(db)
        .select()
        .from(controlTurns)
        .where(and(eq(controlTurns.id, input.turnId), eq(controlTurns.threadId, input.threadId)))
        .get();
      if (!turn) throw new Error('Turn lifecycle transition requires an existing Turn row.');
      const turnRecord = parseRecordObject(turn.recordJson);
      const currentFrozen = readTurnFrozenState(turn.status, turnRecord);
      if (turn.revision !== input.expectedTurnRevision || currentFrozen !== edge.from) {
        throw new Error(
          `Turn ${input.edgeId} precondition mismatch: expected ${edge.from}@${input.expectedTurnRevision}, got ${currentFrozen}@${turn.revision}.`
        );
      }
      // G3: read Item state after any I1/I2 settlements in the deciding transaction.
      if (edge.id === 'T13') {
        const items = drizzle(db)
          .select({ readMetadataJson: controlProductEntries.readMetadataJson })
          .from(controlProductEntries)
          .where(
            and(
              eq(controlProductEntries.kind, 'item'),
              eq(controlProductEntries.turnId, turn.id),
              eq(controlProductEntries.isCurrent, 1)
            )
          )
          .all();
        const hasOpenItem = items.some((row) => {
          if (!row.readMetadataJson) return false;
          const meta = parseRecordObject(row.readMetadataJson);
          return isOpenWorkItemStatus(meta.status);
        });
        if (hasOpenItem) {
          throw new Error(
            'G3: Turn T13 requires every Open Item to settle (I1/I2) before Cancelled.'
          );
        }
      }
      return { kind: 'proceed', evidence: { turn, turnRecord } };
    },
    ({ turn }) => {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Turn',
        edgeId: edge.id,
        originalKey,
        currentState: edge.from,
        nextState: edge.to,
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedTurnRevision,
          actual: turn.revision,
        },
        liveAuthority: input.liveAuthority,
      });
    },
    (db, { turn, turnRecord }) => {
      const nextRevision = turn.revision + 1;
      const nextRecord = input.recordOverride ? { ...input.recordOverride } : { ...turnRecord };
      if (turnRecord.agentScope === undefined) delete nextRecord.agentScope;
      else nextRecord.agentScope = turnRecord.agentScope;
      nextRecord.status = toDb;
      nextRecord.lifecycleState = edge.to;
      if (terminal) {
        nextRecord.completedAt = nextRecord.completedAt ?? input.timestamp;
        if (input.terminalReason) {
          nextRecord.terminalReason = input.terminalReason;
        }
      }
      const changed = drizzle(db)
        .update(controlTurns)
        .set({
          status: toDb,
          ...(input.agentSessionId === undefined ? {} : { agentSessionId: input.agentSessionId }),
          revision: nextRevision,
          recordJson: JSON.stringify(nextRecord),
        })
        .where(
          and(
            eq(controlTurns.id, turn.id),
            eq(controlTurns.threadId, turn.threadId),
            eq(controlTurns.status, turn.status),
            eq(controlTurns.revision, turn.revision)
          )
        )
        .run();
      if (changed.changes !== 1) {
        throw new Error('Turn row changed concurrently during transition.');
      }
      if (terminal) {
        const agent = retainedTurnAgent(db, turnRecord);
        if (agent?.fact.active_turn_id === turn.id) {
          const stopping = agent.fact.state === 'Stopping';
          const stoppedKey = `agent-stopped:${agent.scopeKey}:${turn.id}`;
          if (stopping)
            verifyLifecycleGate({
              ownerModule: 'History',
              object: 'Agent',
              edgeId: 'A3',
              originalKey: stoppedKey,
              currentState: 'Stopping',
              nextState: 'Stopped',
              liveAuthority: true,
              versionEvidence: {
                kind: 'revision',
                expected: agent.fact.revision,
                actual: agent.fact.revision,
              },
            });
          writeAgentScopes(db, agent.scopeThreadId, agent.workspaceId, {
            ...agent.scopes,
            [agent.scopeKey]: {
              ...agent.fact,
              state: stopping ? 'Stopped' : agent.fact.state,
              active_turn_id: null,
              revision: agent.fact.revision + 1,
            },
          });
          if (stopping) {
            recordDurableOriginalCommitInTransaction(db, {
              originalKey: stoppedKey,
              ownerModule: 'History',
              objectName: 'Agent',
              edgeId: 'A3',
              committedState: 'Stopped',
              committedAt: input.timestamp,
              intent: { scopeKey: agent.scopeKey, turnId: turn.id },
            });
            if (agent.fact.scope_kind === 'task') {
              const task = readWorkspaceTasks(db, agent.workspaceId, agent.scopeThreadId).find(
                (subject) => subject.taskId === agent.fact.scope_ref
              );
              if (task && settleWorkspaceTask(db, task, input.timestamp)) {
                advanceGoalForThread(db, agent.scopeThreadId, 'advance');
              } else advanceGoalForThread(db, agent.scopeThreadId, 'stop-barrier');
            } else advanceGoalForThread(db, agent.scopeThreadId, 'stop-barrier');
          }
        }
      }
      // G1: preserve threadBinding.currentRun on terminal transitions so delayed prior-run reports match.
      return { turnRevision: nextRevision, status: toDb };
    },
    ({ turn }, result) => ({
      originalKey,
      ownerModule: 'History' as const,
      objectName: 'Turn',
      edgeId: edge.id,
      requestId: turn.id,
      committedState: edge.to,
      intent: {
        threadId: turn.threadId,
        turnId: turn.id,
        edgeId: edge.id,
        status: result.status,
        turnRevision: result.turnRevision,
        ...(input.terminalReason ? { terminalReason: input.terminalReason } : {}),
      },
      committedAt: input.timestamp,
    })
  );
}
