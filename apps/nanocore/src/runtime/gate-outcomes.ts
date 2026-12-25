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
  readonly endsBy?:
    | 'thread-archived'
    | 'workspace-archived'
    | 'workspace-restored'
    | 'task-stopped'
    | undefined;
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
  'task-stopped': 'The Task of its Thread was stopped.',
  'plan-superseded': 'A newer Plan was proposed.',
  'completion-superseded': 'A newer result of the Goal was handed in.',
  'responsible-user-lost': 'The person responsible for it left the Workspace.',
};

type Disposition = NonNullable<StoredGateRow['disposition']>;
const DISPOSITION_TEXT: Readonly<Record<Disposition, string>> = {
  'approved-executed': 'The approved call ran.',
  'denied-not-executed': 'The call did not run.',
  'execution-error': 'The approved call failed.',
  'outcome-unknown': 'It is not known whether the approved call took effect.',
};

/**
 * Why an approved call did not run, in the words of a person. After each of these codes nothing
 * happened. Other codes are told to the agent only.
 */
const FAILURE_TEXT: Readonly<Record<string, string>> = {
  not_found: 'What it names has changed or is gone since it was asked for.',
  tool_unavailable: 'The rules or the Plan do not allow this Tool any more.',
  'tool-left-supply': 'This Tool is not available any more.',
  approval_unavailable: 'The rules about Actions have changed since it was asked for.',
  workspace_access_denied: 'The access that it needs is gone.',
  turn_not_active: 'The run that asked for it was over.',
  route_group_unavailable: 'An administrator turned off the use of this Tool.',
};

/** What became of an approved call, and why, when a person can use the reason. */
function dispositionText({ disposition_reason: reason }: StoredGateRow, disposition: Disposition) {
  const why = disposition === 'execution-error' && reason ? FAILURE_TEXT[reason] : undefined;
  return why ? `The approved call did not run. ${why}` : DISPOSITION_TEXT[disposition];
}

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
        : status('disposition', 'Result of the approval', dispositionText(gate, gate.disposition))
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

/** What the agent that asked is told about one request. A new session of it knows nothing else. */
export interface OutcomeForAgent {
  /** The id that the agent got when it asked. */
  readonly requestId: string;
  readonly request: Readonly<Record<string, unknown>>;
  readonly outcome: 'answered' | 'granted' | 'denied' | 'ended';
  /** One answer list for each question id. */
  readonly answers?: unknown;
  readonly endedBecause?: string;
  /** What became of the call that a person approved. */
  readonly call?: {
    readonly disposition: string;
    readonly reason: string | null;
    readonly result: unknown;
  };
}

/** @param prompt Why the questions were asked. Only the Item of the request holds it. */
export function outcomeForAgent(gate: StoredGateRow, prompt: string | null): OutcomeForAgent {
  const json = (text: string | null) => (text === null ? null : (JSON.parse(text) as unknown));
  const { requestId, request } = {
    requestId: gate.request_id,
    request:
      gate.kind === 'user-input'
        ? { kind: 'question', prompt, questions: json(gate.questions_json) }
        : {
            kind: 'approval',
            title: gate.title,
            description: gate.description,
            ...(gate.server_id === null
              ? {}
              : {
                  server: gate.server_id,
                  tool: gate.tool_name,
                  arguments: json(gate.canonical_arguments_json),
                }),
          },
  };
  if (gate.state === 'ended') {
    const endedBecause =
      ENDING_TEXT[gate.invalidating_event ?? gate.ending ?? ''] ?? 'It has ended.';
    return { requestId, request, outcome: 'ended', endedBecause };
  }
  if (gate.kind === 'user-input')
    return { requestId, request, outcome: 'answered', answers: json(gate.answer_map_json) };
  return {
    requestId,
    request,
    outcome: gate.resolution === 'granted' ? 'granted' : 'denied',
    ...(gate.server_id === null || gate.disposition === null
      ? {}
      : {
          call: {
            disposition: gate.disposition,
            reason: gate.disposition_reason,
            result: json(gate.held_result_json),
          },
        }),
  };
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
function calledTool(gate: StoredGateRow, disposition: Disposition) {
  const ran = disposition === 'approved-executed';
  const text = dispositionText(gate, disposition);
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
  shown: readonly ShownOutcome[],
  added: readonly Item[] = []
): LifecycleEffect[] {
  // The effects name the Items and their states. Who acts, and when, does not matter here.
  const place = { owner: reader.owner, now: '' };
  const turn = {
    id: turnId,
    actor: { kind: 'system', id: 'core', responsibleUserId: null },
  } as const;
  const items = [...shown.flatMap((one) => outcomeItems(place, turn, one)), ...added];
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
  shown: readonly ShownOutcome[],
  /** What the owner of the requests adds after them. */
  added: readonly Item[] = []
): void {
  const items = [...shown.flatMap((one) => outcomeItems(writer, turn, one)), ...added];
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
