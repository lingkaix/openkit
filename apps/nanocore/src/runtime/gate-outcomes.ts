import type { ActorRef, Item, Turn } from '@openkit/protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { type GateItemStep, gateItemId } from './gate-records.js';
import type { HistoryReader, HistoryWriter } from './history-events.js';
import type { ThreadRow } from './history-records.js';
import { createTurn, endTurn, itemEffects } from './history-turns.js';

/*
 * How the outcome of a request becomes part of its Thread (`A-PRT-68`).
 *
 * Each outcome is shown once, on a later Turn and never on the one that raised it. When no agent
 * receives it, that Turn is Core-local: it records the Items, runs no agent, and is complete in the
 * write that creates it.
 */

/** What one Core-local Turn shows of one request. Each part is shown once, on one Turn. */
export interface ShownOutcome {
  readonly gate: StoredGateRow;
  /** Its decision, its answer, or why it ended. */
  readonly outcome: boolean;
  /** What became of the captured call that it approved. */
  readonly result: boolean;
  /** Reason of an ending that this same write makes. The stored row does not have it yet. */
  readonly endsBy?: 'thread-archived' | 'workspace-archived' | 'workspace-restored' | undefined;
  /** Why an approval that nobody used is no longer valid. */
  readonly unusedBecause: string | null;
}

/** Whether an approval permits a later command of its requester, instead of one captured call. */
export function approvesCommand(gate: StoredGateRow): boolean {
  return gate.kind === 'approval' && gate.server_id === null && gate.governed_intent_json !== null;
}

/** Whether an approved call may still run, so that nobody can say yet what became of it (`A-PRT-64`). */
export function isUnfinished(gate: StoredGateRow): boolean {
  return gate.claim === 'claimed' && gate.disposition === null;
}

/**
 * The parts of an outcome that its Thread does not show.
 *
 * A Turn that waited for the decision shows the decision itself, before the call ran. Then the result
 * of the call is still missing.
 */
export function unshownParts(
  tx: StorageReadTx,
  gate: StoredGateRow
): Pick<ShownOutcome, 'outcome' | 'result'> {
  return {
    outcome: gate.publication_turn_id === null,
    result:
      gate.resolution === 'granted' &&
      gate.disposition !== null &&
      !approvesCommand(gate) &&
      tx.get(
        `SELECT 1 FROM control_product_entries WHERE id = ? AND kind = 'item'`,
        gateItemId(gate.request_id, 'disposition')
      ) === undefined,
  };
}

/**
 * Whether a command approval lost its ground after it was granted, and its Thread does not say so.
 *
 * That is a fact of its own. It is shown also when the decision was delivered long before.
 */
export function hasUnshownInvalidation(gate: StoredGateRow): boolean {
  return (
    approvesCommand(gate) &&
    gate.resolution === 'granted' &&
    gate.disposition === 'denied-not-executed' &&
    gate.invalidation_turn_id === null
  );
}

const ENDING_TEXT: Readonly<Record<string, string>> = {
  withdrawn: 'It was withdrawn.',
  expired: 'Nobody answered in time.',
  turn_ended: 'Its Turn ended before it was answered.',
  'thread-archived': 'Its Thread was archived.',
  'thread-not-active': 'Its Thread was archived.',
  'workspace-archived': 'Its Workspace began archiving.',
  'workspace-restored': 'Its Workspace was restored.',
  'member-removed': 'The person responsible for it left the Workspace.',
  'goal-cancelled': 'Its Goal was cancelled.',
  'goal-completed': 'The result of its Goal was accepted.',
  'plan-superseded': 'A newer Plan was proposed.',
  'completion-superseded': 'A newer result of the Goal was handed in.',
  'responsible-user-lost': 'The person responsible for it left the Workspace.',
};

const DISPOSITION_TEXT: Readonly<Record<NonNullable<StoredGateRow['disposition']>, string>> = {
  'approved-executed': 'The approved call ran.',
  'denied-not-executed': 'The call did not run.',
  'execution-error': 'The approved call failed.',
  'outcome-unknown': 'It is not known whether the approved call took effect.',
};

/** What the Item of an ended request says: what ended it, who did that, and when. */
export function endingFields(
  gate: Pick<
    StoredGateRow,
    'title' | 'ending' | 'invalidating_event' | 'ending_actor_kind' | 'ending_actor_id' | 'ended_at'
  >
) {
  const reason = gate.invalidating_event ?? gate.ending ?? '';
  const actor = [gate.ending_actor_kind, gate.ending_actor_id].filter(Boolean).join(' ');
  const facts = [actor && `by ${actor}`, gate.ended_at && `at ${gate.ended_at}`].filter(Boolean);
  const text = [
    ENDING_TEXT[reason] ?? 'It is no longer valid.',
    ...(facts.length > 0 ? [`Ended ${facts.join(' ')}.`] : []),
  ].join(' ');
  return {
    type: 'status' as const,
    level: reason === 'expired' ? ('warning' as const) : ('info' as const),
    title:
      reason === 'withdrawn'
        ? 'Request withdrawn'
        : reason === 'expired'
          ? 'Request expired'
          : 'Request ended',
    summary: gate.title ? `${gate.title}: ${text}` : text,
  };
}

/** The Items that show one request, in the order in which they happened. */
export function outcomeItems(
  { owner, now }: Pick<HistoryWriter, 'owner' | 'now'>,
  turn: { readonly id: string; readonly actor: ActorRef },
  shown: ShownOutcome
): Item[] {
  const { gate, outcome, result, endsBy, unusedBecause } = shown;
  const turnId = turn.id;
  const item = (step: GateItemStep, fields: Readonly<Record<string, unknown>>) =>
    ({
      id: gateItemId(gate.request_id, step),
      ingress: 'core',
      owner,
      threadId: gate.thread_id,
      turnId,
      status: 'completed',
      causationId: gate.request_item_id,
      createdAt: now,
      completedAt: now,
      ...fields,
    }) as unknown as Item;
  const status = (step: GateItemStep, title: string, summary: string) =>
    item(step, {
      type: 'status',
      level: 'info',
      title,
      summary: gate.title ? `${gate.title}: ${summary}` : summary,
    });
  const items: Item[] = [];
  if (outcome && (endsBy || gate.state === 'ended')) {
    items.push(
      item(
        'ending',
        endingFields(
          endsBy
            ? {
                ...gate,
                invalidating_event: endsBy,
                ending_actor_kind: turn.actor.kind === 'user' ? 'user' : 'system',
                ending_actor_id: turn.actor.id,
                ended_at: now,
              }
            : gate
        )
      )
    );
  } else if (outcome) {
    const actor = {
      kind: gate.deciding_actor_kind,
      id: gate.deciding_actor_id,
      ...(gate.deciding_actor_kind === 'system' ? { responsibleUserId: null } : {}),
    };
    items.push(
      gate.kind === 'approval'
        ? item('decision', {
            type: 'approval-decision',
            actor,
            approvalRequestId: gate.request_id,
            decision: gate.resolution,
            decidedAt: gate.decided_at,
          })
        : item('answer', {
            type: 'user-input-response',
            actor,
            userInputRequestId: gate.request_id,
            answers: JSON.parse(gate.answer_map_json ?? '{}'),
            answeredAt: gate.decided_at,
          })
    );
  }
  // The effect of an approved command is shown by the owner of that command, never here.
  if (result && gate.disposition) {
    items.push(
      gate.execution_call_id
        ? item('disposition', calledTool(gate, gate.disposition))
        : status('disposition', 'Result of the approval', DISPOSITION_TEXT[gate.disposition])
    );
  }
  if (unusedBecause !== null) {
    items.push(
      status(
        'invalidation',
        'Approval ended unused',
        ENDING_TEXT[unusedBecause] ?? 'It is no longer valid.'
      )
    );
  }
  return items;
}

/** What the agent that asked is told about one request. Its own request id names it. */
export function outcomeText(gate: StoredGateRow): string {
  const lines = [`Request ${gate.request_id}${gate.title ? ` (${gate.title})` : ''}:`];
  if (gate.state === 'ended') {
    lines.push(ENDING_TEXT[gate.invalidating_event ?? gate.ending ?? ''] ?? 'It has ended.');
  } else if (gate.kind === 'approval') {
    lines.push(gate.resolution === 'granted' ? 'It was approved.' : 'It was denied.');
    if (gate.disposition && !approvesCommand(gate)) lines.push(DISPOSITION_TEXT[gate.disposition]);
  } else {
    const answers = JSON.parse(gate.answer_map_json ?? '{}') as Record<string, readonly string[]>;
    const questions = JSON.parse(gate.questions_json ?? '[]') as {
      readonly id: string;
      readonly question: string;
    }[];
    for (const { id, question } of questions)
      lines.push(`Question: ${question}`, `Answer: ${answers[id]?.join(', ') || 'none'}`);
  }
  return lines.join('\n');
}

/** The lifecycle subject of a write that changes a fact of a decided request. */
export function decidedGateEffect(gate: StoredGateRow): LifecycleEffect {
  const approved = gate.resolution === 'granted' || gate.resolution === 'answered';
  return {
    object: 'Gate',
    subjectKey: { requestId: gate.request_id },
    endsIn: [approved ? 'Approved' : 'Denied'],
  };
}

/** The approved call that Core made for an agent. Its arguments stay on the request. */
function calledTool(gate: StoredGateRow, disposition: NonNullable<StoredGateRow['disposition']>) {
  const ran = disposition === 'approved-executed';
  const text = DISPOSITION_TEXT[disposition];
  return {
    type: 'tool-call',
    status: ran ? 'completed' : 'failed',
    tool: gate.tool_name,
    server: gate.server_id,
    arguments: null,
    result: ran ? text : null,
    error: ran ? null : text,
    durationMs: null,
  };
}

/** Lifecycle subjects of the Turn that shows these requests. */
export function showOutcomesEffects(
  reader: Pick<HistoryReader, 'tx' | 'owner'>,
  turnId: string,
  shown: readonly ShownOutcome[]
): LifecycleEffect[] {
  // The effects name the Items and their states. Who acts, and when, does not matter here.
  const place = { owner: reader.owner, now: '' };
  const turn = {
    id: turnId,
    actor: { kind: 'system', id: 'core', responsibleUserId: null },
  } as const;
  const items = shown.flatMap((one) => outcomeItems(place, turn, one));
  return items.length === 0
    ? []
    : [
        { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] },
        ...itemEffects(reader.tx, items),
      ];
}

/** Records these requests on one complete Core-local Turn. Without anything to show, none is made. */
export function showOutcomes(
  writer: HistoryWriter,
  thread: ThreadRow,
  turn: {
    readonly id: string;
    readonly actor: ActorRef;
    readonly source: NonNullable<Turn['triggerSource']>;
  },
  shown: readonly ShownOutcome[]
): void {
  const items = shown.flatMap((one) => outcomeItems(writer, turn, one));
  if (items.length === 0) return;
  createTurn(writer, thread, {
    turn: {
      id: turn.id,
      owner: writer.owner,
      threadId: thread.thread.id,
      triggerActor: turn.actor,
      triggerSource: turn.source,
      error: null,
      agentId: null,
      agentProfileId: null,
      configVersion: null,
      startedAt: writer.now,
      completedAt: null,
      durationMs: null,
    },
    preview: thread.thread.preview ?? '',
    start: true,
    captureCoverage: null,
  });
  endTurn(writer, turn.id, { outcome: 'completed', completedAt: writer.now, items });
}
