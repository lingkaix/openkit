import type { Item, Turn, UserMessageItemSchema } from '@openkit/protocol';
import { deriveEntityId } from '@openkit/protocol';
import type { z } from 'zod';
import {
  defineOwnerStorageOperations,
  type ReceiptDescriptor,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  StoredCaptureCoverageV1Schema,
  StoredTurnPayloadV1Shape,
} from '../storage/retained-work-metadata-v1.js';
import type { HistoryWriter } from './history-events.js';
import { isOpenEffect, putItems, readOpenItems } from './history-items.js';
import { authorizeHistoryCaller, historyDbKey } from './history-operations.js';
import { readTurnRow, type ThreadRow, type TurnMetadata, type TurnRow } from './history-records.js';
import { cancelTurn, cancelTurnEffects, createTurn, isEndedTurn } from './history-turns.js';
import {
  audit,
  isCommandRecorded,
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';

/** What a Worker shall do in a Turn, as its admission decided it. */
export interface WorkerTurnFacts {
  readonly text: string;
  readonly agentId: string;
  readonly agentProfileId: string | null;
  readonly configVersion: number | null;
  readonly captureCoverage: z.infer<typeof StoredCaptureCoverageV1Schema>;
  readonly reasoningEffort?: Turn['reasoningEffort'];
  readonly skillSelections?: Turn['skillSelections'];
}

/** The message of a person to a Worker, in a Thread that exists. */
export interface StartTurnInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly facts: WorkerTurnFacts;
  /** The choices as the person made them. They tell a repeat from another request. */
  readonly choices: Readonly<Record<string, unknown>>;
}

export interface InterruptTurnInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly turnId: string;
  /** Until then an effect that is still running may report how it ended. */
  readonly abortDeadlineAt: string;
}

/** The Item that holds what a Worker was asked. Execution reads the input of a Turn from it. */
export function workerInputId(turnId: string): string {
  return deriveEntityId('it', ['worker-input', turnId]);
}

/** The commands with which a person starts a Worker in a Thread. */
export type StartCommand = 'turn.start' | 'task.start';

/** The Turn that a start command admits. */
export function startedTurnId(
  command: StartCommand,
  input: Pick<StartTurnInput, 'actor' | 'owner' | 'threadId' | 'requestId'>
): string {
  const { actor, owner, threadId, requestId } = input;
  return deriveEntityId('tu', [
    command,
    JSON.stringify(actor),
    owner.workspaceId,
    threadId,
    requestId,
  ]);
}

/** Reads what admission decided. Every command that starts a Worker takes it in this form. */
export function parseWorkerTurnFacts(value: unknown): WorkerTurnFacts {
  const given = (value ?? {}) as Partial<WorkerTurnFacts>;
  const coverage = StoredCaptureCoverageV1Schema.safeParse(given.captureCoverage);
  if (!coverage.success) return refuse('invalid_request', 'capture-coverage');
  const effort = StoredTurnPayloadV1Shape.reasoningEffort.safeParse(given.reasoningEffort);
  const skills = StoredTurnPayloadV1Shape.skillSelections.safeParse(given.skillSelections);
  if (!effort.success || !skills.success) return refuse('invalid_request', 'worker-choices');
  return {
    text: text(given, 'text'),
    agentId: text(given, 'agentId'),
    agentProfileId: given.agentProfileId == null ? null : text(given, 'agentProfileId'),
    configVersion: Number.isSafeInteger(given.configVersion) ? given.configVersion! : null,
    captureCoverage: coverage.data,
    ...(effort.data === undefined ? {} : { reasoningEffort: effort.data }),
    ...(skills.data === undefined ? {} : { skillSelections: given.skillSelections }),
  };
}

/** Lifecycle subjects of the admission of one Worker Turn. */
export function admitWorkerTurnEffects(turnId: string): LifecycleEffect[] {
  return [
    { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Queued'] },
    { object: 'Item', subjectKey: { id: workerInputId(turnId) }, endsIn: ['Complete'] },
  ];
}

/**
 * Admits a queued Worker Turn with its input, inside the transaction of the command that asked.
 *
 * A Turn that exists therefore always shows what it was asked. Nothing runs yet: Execution takes the
 * Turn over after the commit. Refuses with `thread_busy` while another Turn of the Thread is open.
 */
export function admitWorkerTurn(
  writer: HistoryWriter,
  thread: ThreadRow,
  turn: Pick<Turn, 'id' | 'triggerActor'> & {
    readonly triggerSource: NonNullable<Turn['triggerSource']>;
  },
  facts: WorkerTurnFacts
): void {
  const { owner, now } = writer;
  const threadId = thread.thread.id;
  // The other kinds of Thread belong to an Assistant that Core runs itself.
  if (thread.thread.entryPath !== 'conversation') refuse('invalid_request', 'thread-entry-path');
  createTurn(writer, thread, {
    turn: {
      ...turn,
      owner,
      threadId,
      error: null,
      agentId: facts.agentId,
      agentProfileId: facts.agentProfileId,
      configVersion: facts.configVersion,
      ...(facts.reasoningEffort === undefined ? {} : { reasoningEffort: facts.reasoningEffort }),
      ...(facts.skillSelections === undefined ? {} : { skillSelections: facts.skillSelections }),
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: facts.text.slice(0, 120),
    start: false,
    captureCoverage: facts.captureCoverage,
  });
  const message: z.infer<typeof UserMessageItemSchema> = {
    id: workerInputId(turn.id),
    owner,
    threadId,
    turnId: turn.id,
    type: 'user-message',
    ingress: 'api',
    status: 'completed',
    actor: turn.triggerActor,
    text: facts.text,
    createdAt: now,
    completedAt: now,
  };
  putItems(writer, turn.id, [message as Item]);
}

/** A Turn of the addressed Thread that the caller may see; any other one is reported as missing. */
function visibleTurn(
  tx: StorageReadTx,
  input: ThreadCommandRequest & { readonly threadId: string },
  turnId: string
): TurnRow {
  visibleThread(tx, input, input.threadId);
  const row = readTurnRow(tx, input.owner, turnId);
  return row?.turn.threadId === input.threadId ? row : refuse('not_found', 'turn');
}

/** What an interruption changes at once. Without it, the executor of the Turn has to stop first. */
function stopsAtOnce(tx: StorageReadTx, input: InterruptTurnInput, row: TurnRow): boolean {
  return (
    row.state === 'Queued' ||
    row.state === 'Waiting' ||
    // The Turn then waits in Cancelling, so that a late result cannot turn it into a success.
    (row.state === 'Running' && readOpenItems({ ...input, tx }, input.turnId).some(isOpenEffect))
  );
}

/** Before its first effect a Turn is cancelled; later its work is interrupted (`A-PRT-27`). */
const stopOutcome = (row: TurnRow) => (row.state === 'Queued' ? 'cancelled' : 'interrupted');

const stoppableTurn = (tx: StorageReadTx, input: InterruptTurnInput): TurnRow => {
  const row = visibleTurn(tx, input, input.turnId);
  if (isEndedTurn(row.state))
    throw new StorageOperationRefusalError('turn_not_interruptible', {
      owner: 'History',
      check: 'turn-ended',
      stage: 'load',
    });
  return row;
};

/**
 * Admits the message of a person as a queued Worker Turn.
 *
 * A Task is work for the whole Workspace, so its Thread is a shared one (`A-POL-53`).
 */
function startCommand(command: StartCommand) {
  return {
    kind: 'write',
    op: `history.turn-command.${command}`,
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item'],
    bindSubject: (input: StartTurnInput) => historyDbKey(input.owner),
    effects: (_ctx: StorageReadContext, input: StartTurnInput) =>
      admitWorkerTurnEffects(startedTurnId(command, input)),
    validateInput: (payload: unknown): StartTurnInput => {
      const { facts, choices } = payload as Partial<StartTurnInput>;
      const request = parseCommand(payload);
      if (request.actor.kind !== 'user') refuse('invalid_request', 'actor');
      return {
        ...request,
        threadId: text(payload, 'threadId'),
        facts: parseWorkerTurnFacts(facts),
        choices: choices && typeof choices === 'object' ? choices : {},
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: {
      requested: (_ctx: StorageReadContext, input: StartTurnInput) => startedTurnId(command, input),
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, input: StartTurnInput) =>
        visibleTurn(tx, input, startedTurnId(command, input)).turn,
    },
    receipt: {
      mode: 'required',
      commandName: command,
      keyFromInput: (input: StartTurnInput): ReceiptDescriptor => ({
        requestId: input.requestId,
        // Two people can use the same request id in one Thread.
        scope: {
          actorId: input.actor.id,
          workspaceId: input.owner.workspaceId,
          threadId: input.threadId,
        },
        semanticInput: { ...input.choices, input: input.facts.text },
        responseKind: 'turn',
        responseId: startedTurnId(command, input),
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: StartTurnInput) => {
        // The Turn keeps what admission decided, not every choice of the person.
        if (readTurnRow(tx, input.owner, startedTurnId(command, input))) return 'key-used';
      },
    },
    handler: (ctx: StorageWriteContext, input: StartTurnInput): void => {
      const id = startedTurnId(command, input);
      const thread = visibleThread(ctx.tx, input, input.threadId);
      if (command === 'task.start' && thread.thread.visibility !== 'workspace')
        refuse('shared_thread_required', 'task-thread');
      admitWorkerTurn(
        writerOf(ctx, input),
        thread,
        {
          id,
          triggerActor: input.actor,
          triggerSource:
            command === 'task.start'
              ? { kind: 'handoff', summary: 'Task Worker handoff.' }
              : { kind: 'user-input', summary: 'Direct Worker input.' },
        },
        input.facts
      );
      audit(ctx, input, command, input.threadId, 'Turn accepted.', id);
    },
  } as const;
}

/** The commands of a person on Worker Turns, each with its receipt and its Audit record. */
export const turnCommandOperations = defineOwnerStorageOperations('History', {
  start: startCommand('turn.start'),
  startTask: startCommand('task.start'),
  /**
   * Accepts that a person stops a Turn.
   *
   * A Turn that nothing works on ends here. The answer of a running one still says `running`: its
   * executor stops the work next and then ends the Turn with what it knows, so an end is never
   * reported before the work has stopped.
   */
  interrupt: {
    kind: 'write',
    op: 'history.turn-command.interrupt',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
    bindSubject: (input: InterruptTurnInput) => historyDbKey(input.owner),
    effects: ({ tx }: StorageReadContext, input: InterruptTurnInput): LifecycleEffect[] => {
      const row = stoppableTurn(tx, input);
      return stopsAtOnce(tx, input, row)
        ? cancelTurnEffects({ ...input, tx }, input.turnId, stopOutcome(row))
        : [];
    },
    validateInput: (payload: unknown): InterruptTurnInput => ({
      ...parseCommand(payload),
      threadId: text(payload, 'threadId'),
      turnId: text(payload, 'turnId'),
      abortDeadlineAt: text(payload, 'abortDeadlineAt'),
    }),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: {
      requested: (_ctx: StorageReadContext, input: InterruptTurnInput) => input.turnId,
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, input: InterruptTurnInput) =>
        visibleTurn(tx, input, input.turnId).turn,
    },
    receipt: {
      mode: 'required',
      commandName: 'turn.interrupt',
      keyFromInput: ({ actor, owner, requestId, threadId, turnId }: InterruptTurnInput) => ({
        requestId,
        scope: { actorId: actor.id, workspaceId: owner.workspaceId, threadId, turnId },
        semanticInput: { turnId },
        responseKind: 'turn',
        responseId: turnId,
      }),
      authorizeReplay: authorizeHistoryCaller,
      // The Turn is the whole input, and the record names it.
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: InterruptTurnInput) =>
        isCommandRecorded(tx, 'turn.interrupt', input, input.threadId, input.turnId)
          ? { repeats: input.turnId }
          : undefined,
    },
    handler: (ctx: StorageWriteContext, input: InterruptTurnInput): void => {
      const row = stoppableTurn(ctx.tx, input);
      if (stopsAtOnce(ctx.tx, input, row))
        cancelTurn(writerOf(ctx, input), input.turnId, {
          outcome: stopOutcome(row),
          abortDeadlineAt: input.abortDeadlineAt,
        });
      audit(ctx, input, 'turn.interrupt', input.threadId, 'Stop request accepted.', input.turnId);
    },
  },
});
