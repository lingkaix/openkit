import { isDeepStrictEqual } from 'node:util';
import { deriveEntityId, type Item, UserInputQuestionsSchema } from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { toolCallNeedsRunningTurn } from '../runtime/built-in-tool-servers.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runLifecycleTransition } from '../storage/lifecycle-commit-p03.js';
import { CONFIRMED_HANDOFF } from './assistant-handoff.js';

/** A pending answer must refer to the exact questions and handoff that the person can read. */
export function matchesPendingQuestion(
  row: StoredGateRow | null,
  item: Item | null
): item is Extract<Item, { type: 'user-input-request' }> {
  if (row?.kind !== 'user-input' || row.state !== 'pending' || row.answer_map_json !== null)
    return false;
  try {
    return (
      item?.type === 'user-input-request' &&
      item.status === 'completed' &&
      item.owner.kind === 'workspace' &&
      item.owner.workspaceId === row.workspace_id &&
      item.threadId === row.thread_id &&
      item.turnId === row.raising_turn_id &&
      item.id === row.request_item_id &&
      item.userInputRequestId === row.request_id &&
      item.responsibleUserId === row.responsible_user_id &&
      UserInputQuestionsSchema.safeParse(item.questions).success &&
      isDeepStrictEqual(item.questions, JSON.parse(row.questions_json ?? 'null')) &&
      isDeepStrictEqual(
        item.assistantHandoff ?? null,
        JSON.parse(row.assistant_handoff_json ?? 'null')
      )
    );
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** Every column of a Gate row, in the shape that readers decode. */
export const SELECT_GATE_COLUMNS = `
  request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
  kind, requester_kind, agent_id, launch_id, responsible_user_id,
  state, resolution, deciding_actor_kind, deciding_actor_id, deciding_actor_context_json,
  decided_at, answer_map_json, ending, invalidating_event, ending_actor_kind,
  ending_actor_id, ended_at, server_id, catalog_revision, schema_snapshot_id,
  tool_name, canonical_arguments_json, arguments_digest, package_digest, policy_decision_id,
  authorization_context_json, governed_intent_json, questions_json, approval_kind,
  title, description, claim, execution_call_id, disposition, disposition_reason,
  held_result_json, publication_turn_id, invalidation_turn_id, delivery,
  delivery_turn_id, delivery_cause, assistant_handoff_json, created_at, updated_at
`;

/** What one step of a Gate leaves in history. A Gate has at most one Item of each. */
export type GateItemStep =
  | 'decision'
  | 'answer'
  | 'withdrawn'
  | 'expired'
  | 'ending'
  | 'disposition'
  | 'invalidation';

/** Identity of the Item of one Gate step, on whichever Turn shows it. */
export function gateItemId(requestId: string, step: GateItemStep): string {
  return deriveEntityId('it', ['pending-request', requestId, step]);
}

/** Reads one Gate row. */
export function selectGateRow(tx: StorageReadTx, requestId: string): StoredGateRow | undefined {
  return tx.get<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE request_id = ?`,
    requestId
  );
}

/** Whether an approved call of this Thread runs and has no result yet, or confirmed work has to start. */
export function hasExecutingRequest(tx: StorageReadTx, threadId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM pending_requests
       WHERE thread_id = ?
         AND ((claim = 'claimed' AND disposition IS NULL) OR ${CONFIRMED_HANDOFF}) LIMIT 1`,
      threadId
    ) !== undefined
  );
}

/**
 * Whether this pending request needs its raising Turn to stay running so its approved call can run
 * (`A-POL-106`).
 */
export function gateNeedsRunningTurn(
  gate: Pick<StoredGateRow, 'kind' | 'server_id' | 'tool_name'>
): boolean {
  return gate.kind === 'approval' && toolCallNeedsRunningTurn(gate.server_id, gate.tool_name);
}

/**
 * Whether a person-raised non-blocking governed-intent approval (e.g. a human `goal.change.propose`
 * hosted on the active Goal Coordinator Turn) stays decidable even if that background Turn fails.
 */
export function gateOutlivesFailedTurn(
  gate: Pick<StoredGateRow, 'kind' | 'server_id' | 'requester_kind' | 'governed_intent_json'>
): boolean {
  return (
    gate.kind === 'approval' &&
    gate.server_id === null &&
    gate.requester_kind === 'person' &&
    gate.governed_intent_json !== null
  );
}

/** Pending Gates of one Turn that must end with it. Normal completion ends only Turn-bound ones. */
export function pendingGatesEndingWithTurn(
  tx: StorageReadTx,
  turnId: string,
  completed = false
): StoredGateRow[] {
  const pending = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE raising_turn_id = ? AND state = 'pending'`,
    turnId
  );
  return completed
    ? pending.filter(gateNeedsRunningTurn)
    : pending.filter((gate) => !gateOutlivesFailedTurn(gate));
}

/**
 * Pending Gates whose raising Turn is already terminal and cannot carry them any longer.
 *
 * A failed or cancelled Turn ends every open Gate it raised. A completed Turn ends only open
 * Turn-bound approvals and leaves every other request pending (`A-PRT-72`, `A-POL-106`).
 */
export function pendingGatesOfEndedTurns(tx: StorageReadTx): StoredGateRow[] {
  const ofStoppedTurns = tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE state = 'pending'
         AND raising_turn_id IN (
           SELECT id FROM control_turns WHERE status IN ('Failed', 'Cancelled')
         )
       ORDER BY created_at, request_id`
    )
    .filter((gate) => !gateOutlivesFailedTurn(gate));
  const ofCompletedTurns = tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE state = 'pending' AND kind = 'approval' AND server_id IS NOT NULL
         AND raising_turn_id IN (
           SELECT id FROM control_turns WHERE status = 'Completed'
         )
       ORDER BY created_at, request_id`
    )
    .filter(gateNeedsRunningTurn);
  return [...ofStoppedTurns, ...ofCompletedTurns];
}

/** Every pending Gate of a Turn that ends with it. */
export function pendingGateEffects(
  tx: StorageReadTx,
  turnId: string,
  options?: { readonly completed?: boolean }
): LifecycleEffect[] {
  return pendingGatesEndingWithTurn(tx, turnId, options?.completed === true).map(
    ({ request_id: requestId }) => ({
      object: 'Gate',
      subjectKey: { requestId },
      endsIn: ['Denied'],
    })
  );
}

/** Records one Gate step in the audit of the same transaction. */
export function writeGateAuditInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly itemId: string;
    readonly requestId: string;
    readonly actorKind: 'user' | 'system';
    readonly actorId: string;
    readonly action: string;
    readonly outcome: 'succeeded' | 'denied';
    readonly summary: string;
    readonly now: string;
  }
): void {
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      itemId: input.itemId,
      requestId: input.requestId,
      actor:
        input.actorKind === 'user'
          ? { kind: 'user', id: input.actorId }
          : { kind: 'system', id: input.actorId, responsibleUserId: null },
      category: 'approval',
      action: input.action,
      resource: `gate:${input.requestId}`,
      outcome: input.outcome,
      summary: input.summary,
      now: new Date(input.now),
    })
  );
}

/** The event that each reason records, and what the audit says about it. */
const ENDINGS = {
  cancelled: { event: 'turn_ended', summary: 'Pending request ended with its Turn.' },
  'thread-archived': { event: 'thread-archived', summary: 'Pending request ended with its Turn.' },
  'workspace-archived': {
    event: 'workspace-archived',
    summary: 'Pending request ended when its Workspace began archiving.',
  },
  'workspace-restored': {
    event: 'workspace-restored',
    summary: 'Pending request ended when its Workspace was restored.',
  },
  'member-removed': {
    event: 'member-removed',
    summary: 'Pending request ended with the membership of its responsible person.',
  },
  'goal-cancelled': {
    event: 'goal-cancelled',
    summary: 'Pending request ended because its Goal was cancelled.',
  },
  'goal-completed': {
    event: 'goal-completed',
    summary: 'Pending request ended because the result of its Goal was accepted.',
  },
  'task-stopped': {
    event: 'task-stopped',
    summary: 'Pending request ended because the Task of its Thread was stopped.',
  },
  'plan-superseded': {
    event: 'plan-superseded',
    summary: 'Pending request ended because a newer Plan was proposed.',
  },
  'completion-superseded': {
    event: 'completion-superseded',
    summary: 'Pending request ended because a newer result of its Goal was handed in.',
  },
} as const;

/** Why a pending Gate ends without a decision, who caused it, and when. */
interface PendingGateEnding {
  readonly reason: keyof typeof ENDINGS;
  readonly endingActor: { readonly kind: 'user' | 'system'; readonly id: string };
  readonly now: string;
  /** The Turn that waits for this Gate and shows the ending. */
  readonly publicationTurnId?: string | null;
}

/**
 * Ends every pending Gate of a Turn that must end with it, in the Turn's own transaction.
 *
 * When `completed` is true (normal `T9` completion), only Turn-bound approval requests end here
 * (`A-POL-106`); requests that can run or be answered after their Turn stay open (`A-PRT-65`).
 * A captured call behind an ended Gate never runs.
 */
export function endPendingGatesOfTurn(
  tx: StorageWriteTx,
  {
    turnId,
    completed = false,
    ...ending
  }: PendingGateEnding & { readonly turnId: string; readonly completed?: boolean }
): void {
  for (const gate of pendingGatesEndingWithTurn(tx, turnId, completed))
    endPendingGate(tx, gate, ending);
}

/** Ends one pending Gate without a decision. The step that causes it is in the same transaction. */
export function endPendingGate(
  tx: StorageWriteTx,
  gate: StoredGateRow,
  { reason, endingActor, now, publicationTurnId = null }: PendingGateEnding
): StoredGateRow {
  const requestId = gate.request_id;
  const { after } = runLifecycleTransition(tx, {
    object: 'Gate',
    ownerModule: 'History',
    edgeId: 'G_2',
    subjectKey: { requestId },
    expectedVersion: gate.updated_at,
    originalKey: `gate:G_2:turn-ended:${requestId}`,
    requestId,
    committedAt: now,
    decide: () => ({
      authorized: true,
      patch: {
        publicationTurnId,
        outcome: 'invalidated',
        invalidatingEvent: ENDINGS[reason].event,
        endingActorKind: endingActor.kind,
        endingActorId: endingActor.id,
        endedAt: now,
        claim: 'finished',
        disposition: gate.kind === 'approval' ? 'denied-not-executed' : null,
        dispositionReason: reason,
        updatedAt: now,
      },
    }),
    intent: () => ({ requestId, ending: 'invalidated', reason }),
  });
  writeGateAuditInTx(tx, {
    workspaceId: after.workspace_id,
    threadId: after.thread_id,
    turnId: after.raising_turn_id,
    itemId: after.request_item_id,
    requestId,
    actorKind: endingActor.kind,
    actorId: endingActor.id,
    action: 'gate.invalidate',
    outcome: 'denied',
    summary: ENDINGS[reason].summary,
    now,
  });
  return after;
}
