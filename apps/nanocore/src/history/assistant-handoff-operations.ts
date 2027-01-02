import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  type AssistantHandoff,
  AssistantHandoffSchema,
  type Item,
  ItemSchema,
  responsibleUserIdForActor,
  type Thread,
} from '@openkit/protocol';
import { WORKER_TURN_ADMISSION_READS, workerTurnAdmission } from '../goals/goal-task-admission.js';
import { outcomeTrigger, recordDelivery } from '../runtime/worker-outcomes.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  CONFIRMED_HANDOFF,
  handoffIds,
  handoffQuestions,
  handoffRequestId,
} from './assistant-handoff.js';
import { taskThread } from './conversation-worker-turn-operations.js';
import { createGateInTx, gateCreationEffects } from './gate.js';
import { decidedGateEffect, showOutcomes, showOutcomesEffects } from './gate-outcomes.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import { decodeStoredItem, type HistoryWriter, readStoredItem } from './history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  readActiveTurnRow,
  readThreadRow,
  readTurnRow,
  type TurnMetadata,
} from './history-records.js';
import { createThread, endTurn, endTurnEffects, type TurnEnding } from './history-turns.js';
import {
  audit,
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';
import {
  admitWorkerTurn,
  admitWorkerTurnEffects,
  parseWorkerTurnFacts,
  type WorkerTurnFacts,
  workerInputId,
} from './turn-command-operations.js';

/** Work that a run of the Assistant proposes to a person. */
export interface ProposedHandoff {
  readonly handoff: AssistantHandoff;
  /** The name of the receiving Workspace, as the question shows it. */
  readonly workspaceName: string;
}

interface AskRequest extends HistoryRequest, ProposedHandoff {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly contentRoot: string;
  readonly turnId: string;
  readonly ending: TurnEnding & { readonly outcome: 'completed' };
}

/** A proposal that a person confirmed and whose Thread does not show yet what became of it. */
export interface ConfirmedHandoff {
  readonly requestId: string;
  readonly handoff: AssistantHandoff;
  /** The person whom the Assistant worked for. */
  readonly responsibleUserId: string;
  /** Who confirmed, with the credential that they used. It holds no secret. */
  readonly decidedBy: Readonly<Record<string, unknown>> & { readonly userId: string };
}

/** What became of confirmed work. */
export type HandoffOutcome =
  | {
      readonly kind: 'started';
      /** The first Worker Turn of a Task, or the Goal. */
      readonly causationId: string;
      readonly summary: string;
    }
  | { readonly kind: 'refused'; readonly summary: string };

type ThreadRequest = HistoryRequest & { readonly threadId: string };

interface RecordRequest extends ThreadRequest {
  readonly contentRoot: string;
  readonly requestId: string;
  readonly outcome: HandoffOutcome;
}

/** The start of a confirmed Task in its receiving Workspace. */
export interface StartTaskRequest extends ThreadCommandRequest {
  /** The conversation, when it is in the same Workspace. A Thread has no parent in another one. */
  readonly parentThreadId: string | null;
  readonly facts: WorkerTurnFacts & { readonly text: string };
}

/** Compares the first Worker input, never a later message or a newly resolved default. */
export function handoffTaskProof(
  expected: {
    readonly requestId: string;
    readonly parentThreadId: string | null;
    readonly actor: ActorRef;
    readonly text: string;
    readonly agentId?: string | undefined;
    readonly modelId?: string | undefined;
  },
  thread: Thread | null,
  turn: TurnMetadata,
  item: Item | null
): 'ours' | 'other' | 'unknown' {
  const { taskThreadId, taskTurnId } = handoffIds(expected.requestId);
  if (
    !thread ||
    thread.id !== taskThreadId ||
    turn.id !== taskTurnId ||
    turn.threadId !== thread.id ||
    !item ||
    item.id !== workerInputId(turn.id) ||
    item.type !== 'user-message' ||
    item.status !== 'completed' ||
    item.threadId !== thread.id ||
    item.turnId !== turn.id ||
    !isDeepStrictEqual(item.actor, turn.triggerActor)
  )
    return 'unknown';
  return thread.parentThreadId === (expected.parentThreadId ?? undefined) &&
    turn.triggerSource?.kind === 'handoff' &&
    isDeepStrictEqual(turn.triggerActor, expected.actor) &&
    (expected.agentId === undefined || turn.agentId === expected.agentId) &&
    (expected.modelId === undefined || turn.logicalModelId === expected.modelId) &&
    item.text === expected.text
    ? 'ours'
    : 'other';
}

/** Only Core asks for an Assistant, and only Core records what became of the answer. */
const authorizeCore = ({ caller }: HistoryRequest): StorageAuthorityDecision<StorageCaller> =>
  caller.kind === 'core'
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: 'forbidden' };

/** The first confirmed proposal of an idle Thread, or the named one. */
function confirmedGate(
  tx: StorageReadTx,
  { owner, threadId }: ThreadRequest,
  requestId: string | null = null
): StoredGateRow | undefined {
  if (readThreadRow(tx, owner, threadId)?.thread.status !== 'active') return undefined;
  if (readActiveTurnRow(tx, owner, threadId)) return undefined;
  return tx.get<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE thread_id = ? AND request_id = coalesce(?, request_id) AND ${CONFIRMED_HANDOFF}
     ORDER BY decided_at, request_id LIMIT 1`,
    threadId,
    requestId
  );
}

const shown = (gate: StoredGateRow) => [
  { gate, outcome: true, result: false, unusedBecause: null },
];

/** The Item that tells the conversation what became of the confirmed work. */
function outcomeItem(
  { owner, threadId, requestId, outcome }: RecordRequest,
  handoff: AssistantHandoff,
  now: string
): Item {
  const ids = handoffIds(requestId);
  return {
    id: ids.outcomeItemId,
    owner,
    threadId,
    turnId: ids.outcomeTurnId,
    type: 'status',
    ingress: 'core',
    status: 'completed',
    summary: outcome.summary,
    createdAt: now,
    completedAt: now,
    ...(outcome.kind === 'started'
      ? {
          level: 'info',
          // The Web app finds the Task of this Item by its title and its cause.
          title: handoff.kind === 'task' ? 'Task Mode handoff' : 'Goal Mode handoff',
          causationId: outcome.causationId,
        }
      : { level: 'warning', title: 'Handoff refused', causationId: ids.requestItemId }),
  };
}

const handoffOf = (gate: StoredGateRow): AssistantHandoff =>
  AssistantHandoffSchema.parse(JSON.parse(gate.assistant_handoff_json ?? 'null'));

/** How work that the Assistant proposes becomes a question, and how a confirmed one starts. */
export const assistantHandoffOperations = defineOwnerStorageOperations('History', {
  /**
   * Ends the Turn of the Assistant with its answer and asks for the work that it proposes, in one step.
   *
   * It refuses a Turn that does not run any more, so no other ending leaves an open question.
   */
  ask: {
    kind: 'write',
    op: 'history.assistant-handoff.ask',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
    bindSubject: (input: AskRequest) => historyDbKey(input.owner),
    authorize: (_ctx: unknown, input: AskRequest) => authorizeCore(input),
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateInput: (payload: unknown): AskRequest => {
      const { owner, caller } = parseHistoryRequest(payload);
      if (owner.kind !== 'workspace') return refuse('invalid_request', 'owner');
      const { ending, handoff } = payload as AskRequest;
      const work = AssistantHandoffSchema.safeParse(handoff);
      const items = ItemSchema.array().safeParse(ending?.items);
      if (!work.success) return refuse('invalid_request', 'handoff');
      if (!items.success || ending.outcome !== 'completed')
        return refuse('invalid_request', 'ending');
      return {
        owner,
        caller,
        contentRoot: text(payload, 'contentRoot'),
        turnId: text(payload, 'turnId'),
        workspaceName: text(payload, 'workspaceName'),
        handoff: work.data,
        ending: { outcome: 'completed', completedAt: ending.completedAt, items: items.data },
      };
    },
    validateOutput: (value: unknown) => value as null,
    effects: ({ tx }: StorageReadContext, input: AskRequest): LifecycleEffect[] => {
      const requestId = handoffRequestId(input.turnId);
      const { requestItemId } = handoffIds(requestId);
      return [
        ...gateCreationEffects({ requestId, requestItemId, blocking: false }),
        ...endTurnEffects({ ...input, tx }, input.turnId, input.ending),
      ];
    },
    handler: (ctx: StorageWriteContext, input: AskRequest): null => {
      const { tx, now, generation } = ctx;
      const { owner, contentRoot, turnId, handoff, workspaceName, ending } = input;
      const row = readTurnRow(tx, owner, turnId);
      if (row?.state !== 'Running' || !generation)
        return refuse('recovery_required', 'asking-turn');
      const responsibleUserId = responsibleUserIdForActor(row.turn.triggerActor);
      if (!responsibleUserId) return refuse('invalid_request', 'responsible-user');
      const requestId = handoffRequestId(turnId);
      createGateInTx(ctx, {
        requestId,
        workspaceId: owner.workspaceId,
        threadId: row.turn.threadId,
        raisingTurnId: turnId,
        requestItemId: handoffIds(requestId).requestItemId,
        kind: 'user-input',
        requesterKind: 'assistant',
        responsibleUserId,
        expectedGeneration: generation,
        expectedTurnRevision: row.revision,
        blocking: false,
        prompt: `Confirm the ${handoff.kind === 'task' ? 'Task' : 'Goal'} that the Assistant proposes. Nothing has started.`,
        questions: handoffQuestions(handoff, workspaceName),
        assistantHandoff: handoff,
        contentRoot,
      });
      const writer: HistoryWriter = { tx, now, generation, owner, contentRoot, requestId: null };
      endTurn(writer, turnId, ending);
      return null;
    },
  },

  /** The confirmed work of an idle Thread that has to start next, or null. */
  next: {
    kind: 'read',
    op: 'history.assistant-handoff.next',
    families: ['workspace'],
    bindSubject: (input: ThreadRequest) => historyDbKey(input.owner),
    authorize: (_ctx: unknown, input: ThreadRequest) => authorizeCore(input),
    validateInput: (payload: unknown): ThreadRequest => ({
      ...parseHistoryRequest(payload),
      threadId: text(payload, 'threadId'),
    }),
    validateOutput: (value: unknown) => value as ConfirmedHandoff | null,
    handler: ({ tx }: StorageReadContext, input: ThreadRequest): ConfirmedHandoff | null => {
      const gate = confirmedGate(tx, input);
      return gate
        ? {
            requestId: gate.request_id,
            handoff: handoffOf(gate),
            responsibleUserId: gate.responsible_user_id,
            decidedBy: {
              ...(JSON.parse(gate.deciding_actor_context_json ?? '{}') as Record<string, unknown>),
              userId: gate.deciding_actor_id ?? '',
            },
          }
        : null;
    },
  },

  /** Shows the answer and what became of the work. A Thread that is busy again shows it later. */
  record: {
    kind: 'write',
    op: 'history.assistant-handoff.record',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    bindSubject: (input: RecordRequest) => historyDbKey(input.owner),
    authorize: (_ctx: unknown, input: RecordRequest) => authorizeCore(input),
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateInput: (payload: unknown): RecordRequest => {
      const { outcome } = payload as RecordRequest;
      const summary = text(outcome, 'summary');
      return {
        ...parseHistoryRequest(payload),
        contentRoot: text(payload, 'contentRoot'),
        threadId: text(payload, 'threadId'),
        requestId: text(payload, 'requestId'),
        outcome:
          outcome.kind === 'started'
            ? { kind: 'started', summary, causationId: text(outcome, 'causationId') }
            : { kind: 'refused', summary },
      };
    },
    validateOutput: (value: unknown) => value as boolean,
    effects: ({ tx }: StorageReadContext, input: RecordRequest): LifecycleEffect[] => {
      const gate = confirmedGate(tx, input, input.requestId);
      if (!gate) return [];
      const item = outcomeItem(input, handoffOf(gate), '');
      return [
        ...showOutcomesEffects({ tx, owner: input.owner }, item.turnId, shown(gate), [item]),
        decidedGateEffect(gate),
      ];
    },
    handler: ({ tx, now }: StorageWriteContext, input: RecordRequest): boolean => {
      const { owner, contentRoot, threadId } = input;
      const gate = confirmedGate(tx, input, input.requestId);
      const thread = readThreadRow(tx, owner, threadId);
      if (!gate || !thread) return false;
      const item = outcomeItem(input, handoffOf(gate), now);
      const { turnId } = item;
      showOutcomes(
        { tx, now, owner, contentRoot, requestId: null },
        thread,
        {
          id: turnId,
          actor: { kind: 'user', id: gate.responsible_user_id },
          source: outcomeTrigger(0, 1),
        },
        shown(gate),
        [item]
      );
      recordDelivery({ tx, now }, gate, {
        publicationTurnId: turnId,
        delivery: 'delivered',
        deliveryTurnId: turnId,
        deliveryCause: 'outcome',
      });
      return true;
    },
  },

  /**
   * Starts a confirmed Task: its shared Thread and the queued Turn of its Worker, in one step.
   *
   * Both identities follow from the request, so a second start finds the first one and changes
   * nothing. Execution takes the Turn over after the commit.
   */
  startTask: {
    kind: 'write',
    op: 'history.assistant-handoff.start-task',
    families: ['workspace'],
    ...WORKER_TURN_ADMISSION_READS,
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    bindSubject: (input: StartTaskRequest) => historyDbKey(input.owner),
    authorize: authorizeHistoryCaller,
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateInput: (payload: unknown): StartTaskRequest => {
      const { facts, parentThreadId } = payload as StartTaskRequest;
      const request = parseCommand(payload);
      if (request.actor.kind !== 'user') refuse('invalid_request', 'actor');
      const worker = parseWorkerTurnFacts(facts);
      return {
        ...request,
        parentThreadId: parentThreadId === null ? null : text(payload, 'parentThreadId'),
        facts: { ...worker, text: text(facts, 'text') },
      };
    },
    validateOutput: (value: unknown) => value as boolean,
    effects: ({ tx }: StorageReadContext, input: StartTaskRequest): LifecycleEffect[] => {
      const { taskThreadId, taskTurnId } = handoffIds(input.requestId);
      return readTurnRow(tx, input.owner, taskTurnId)
        ? []
        : admitWorkerTurnEffects(
            { ...input, tx },
            { id: taskTurnId, threadId: taskThreadId, triggerActor: input.actor },
            input.facts
          );
    },
    handler: (ctx: StorageWriteContext, input: StartTaskRequest): boolean => {
      const { tx, now } = ctx;
      const { owner, actor, facts, parentThreadId, requestId } = input;
      const { taskThreadId, taskTurnId } = handoffIds(requestId);
      const existingTurn = readTurnRow(tx, owner, taskTurnId);
      const existingThread = readThreadRow(tx, owner, taskThreadId);
      if (existingTurn) {
        const reader = writerOf(ctx, input);
        const inputRow = readStoredItem(tx, workerInputId(taskTurnId));
        const inputItem = inputRow ? decodeStoredItem(reader, inputRow) : null;
        const proof = handoffTaskProof(
          {
            requestId,
            parentThreadId,
            actor,
            text: facts.text,
            agentId: facts.agentId,
            modelId: facts.logicalModelId,
          },
          existingThread?.thread ?? null,
          existingTurn.turn,
          inputItem
        );
        if (proof === 'unknown') return refuse('recovery_required', 'assistant-handoff-evidence');
        if (proof === 'other')
          return refuse('idempotency_key_conflict', 'assistant-handoff-task-link');
        return false;
      }
      if (existingThread) return refuse('recovery_required', 'assistant-handoff-child-thread');
      if (parentThreadId) visibleThread(tx, input, parentThreadId);
      const writer = workerTurnAdmission(ctx, input);
      createThread(writer, taskThread(owner, facts.text, parentThreadId, taskThreadId, now));
      admitWorkerTurn(
        writer,
        visibleThread(tx, input, taskThreadId),
        {
          id: taskTurnId,
          triggerActor: actor,
          triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
        },
        facts
      );
      audit(ctx, input, 'task.start', taskThreadId, 'Confirmed work accepted.', taskTurnId);
      return true;
    },
  },
});
