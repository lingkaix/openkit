import { deriveEntityId } from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runLifecycleTransition } from '../storage/lifecycle-commit-p03.js';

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

/** Every pending Gate of a Turn that ends must end with it. */
export function pendingGateEffects(tx: StorageReadTx, turnId: string): LifecycleEffect[] {
  return tx
    .all<{ readonly request_id: string }>(
      `SELECT request_id FROM pending_requests
       WHERE raising_turn_id = ? AND state = 'pending'`,
      turnId
    )
    .map(({ request_id: requestId }) => ({
      object: 'Gate',
      subjectKey: { requestId },
      endsIn: ['Denied'],
    }));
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
 * Ends every pending Gate of a Turn that is ending, in the Turn's own transaction.
 *
 * A captured call behind such a Gate never runs.
 */
export function endPendingGatesOfTurn(
  tx: StorageWriteTx,
  { turnId, ...ending }: PendingGateEnding & { readonly turnId: string }
): void {
  const pending = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE raising_turn_id = ? AND state = 'pending'`,
    turnId
  );
  for (const gate of pending) endPendingGate(tx, gate, ending);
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
