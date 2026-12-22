import type { ActorRef, Item } from '@openkit/protocol';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  endPendingGate,
  gateItemId,
  pendingGateEffects,
  SELECT_GATE_COLUMNS,
} from './gate-records.js';
import { endTurn, endTurnEffects } from './history-turns.js';

/*
 * What the end of a membership does to the requests of that person (`A-PRT-61`).
 *
 * Each pending request that names the person as responsible ends for good; joining again does not
 * bring it back. A Turn that waits for such a request can never go on, so it fails with it. Any other
 * Turn goes on, and a later Turn delivers the ending (`A-PRT-65`).
 */

interface MemberRequest {
  readonly gate: StoredGateRow;
  /** The raising Turn waits for this request. */
  readonly waited: boolean;
}

function requestsOfMember(tx: StorageReadTx, userId: string): MemberRequest[] {
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE responsible_user_id = ? AND state = 'pending' ORDER BY created_at, request_id`,
      userId
    )
    .map((gate) => ({
      gate,
      waited:
        tx.get(
          `SELECT 1 FROM control_turns
           WHERE id = ? AND status = 'Waiting' AND json_extract(record_json, '$.waitingGateId') = ?`,
          gate.raising_turn_id,
          gate.request_id
        ) !== undefined,
    }));
}

/** Lifecycle subjects that the end of this person's membership changes. */
export function memberRequestEffects(tx: StorageReadTx, userId: string): LifecycleEffect[] {
  const requests = requestsOfMember(tx, userId);
  const waited = requests.filter((request) => request.waited);
  const gates = new Set([
    ...requests.map(({ gate }) => gate.request_id),
    // A Turn that fails takes its other requests with it, whoever is responsible for them.
    ...waited.flatMap(({ gate }) =>
      pendingGateEffects(tx, gate.raising_turn_id).map(
        ({ subjectKey }) => (subjectKey as { readonly requestId: string }).requestId
      )
    ),
  ]);
  return [
    ...[...gates].map(
      (requestId): LifecycleEffect => ({
        object: 'Gate',
        subjectKey: { requestId },
        endsIn: ['Denied'],
      })
    ),
    ...waited.flatMap(({ gate }): LifecycleEffect[] => [
      ...endTurnEffects(
        { tx, owner: { kind: 'workspace', workspaceId: gate.workspace_id }, contentRoot: null },
        gate.raising_turn_id,
        { outcome: 'failed' }
      ).filter((effect) => effect.object !== 'Gate'),
      {
        object: 'Item',
        subjectKey: { id: gateItemId(gate.request_id, 'ending') },
        endsIn: ['Complete'],
      },
    ]),
  ];
}

/** Ends the pending requests of a person in the transaction that ends the membership. */
export function endRequestsOfMember(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    /** Who ended the membership. */
    readonly actor: Extract<ActorRef, { kind: 'user' }>;
    readonly now: string;
  }
): void {
  const { workspaceId, userId, actor, now } = input;
  const owner = { kind: 'workspace', workspaceId } as const;
  const requests = requestsOfMember(tx, userId);
  // A Turn that fails ends its other requests, so those of this person end first, with their reason.
  for (const { gate, waited } of [
    ...requests.filter((request) => !request.waited),
    ...requests.filter((request) => request.waited),
  ]) {
    endPendingGate(tx, gate, {
      reason: 'member-removed',
      endingActor: actor,
      now,
      publicationTurnId: waited ? gate.raising_turn_id : null,
    });
    if (!waited) continue;
    const summary = 'The person responsible for it left the Workspace.';
    endTurn(
      { tx, owner, contentRoot: null, now, requestId: null },
      gate.raising_turn_id,
      {
        outcome: 'failed',
        completedAt: now,
        error: {
          code: 'pending_request_invalidated',
          message: `The request that this Turn waited for ended. ${summary}`,
        },
        items: [
          {
            id: gateItemId(gate.request_id, 'ending'),
            ingress: 'core',
            owner,
            threadId: gate.thread_id,
            turnId: gate.raising_turn_id,
            status: 'completed',
            causationId: gate.request_item_id,
            createdAt: now,
            completedAt: now,
            type: 'status',
            level: 'warning',
            title: 'Request ended',
            summary: gate.title ? `${gate.title}: ${summary}` : summary,
          } as Item,
        ],
      },
      { budgetReconciledAt: now, agentTurnClearedAt: now, updatedAt: now }
    );
  }
}
