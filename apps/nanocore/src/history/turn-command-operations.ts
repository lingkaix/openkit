import { type ConfigEntityKey, ConfigEntityKeySchema } from '@openkit/config-schema';
import type { Item, Turn, UserMessageItemSchema } from '@openkit/protocol';
import { deriveEntityId, responsibleUserIdForActor, TurnIdSchema } from '@openkit/protocol';
import type { z } from 'zod';
import type { CommittedConfigRevisionRef } from '../config/config-spine-contract.js';
import { recordTurnConfigRefsInTx } from '../config/config-spine-sql.js';
import type { GoalAuthorityReadContext } from '../goals/goal-decisions.js';
import { continueGoalTask } from '../goals/goal-task-admission.js';
import { requireTaskTakesWork, whyNoTaskWork } from '../goals/goal-task-state.js';
import {
  type DeliveredOutcomes,
  freezeOutcomes,
  freezeOutcomesEffects,
  outcomesDigest,
  outcomesInTurn,
  outcomeTrigger,
  readyForWorker,
  recordDelivery,
  unconfirmed,
} from '../runtime/worker-outcomes.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type ReceiptDescriptor,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { readRevisionGenerationContextInTx } from '../storage/installation-audit.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  reopenArchiveStoppedChatAgentEffects,
  reopenArchiveStoppedChatAgentInThread,
} from './agent-turns.js';
import { workerInputId } from './core-run-turns.js';
import { decidedGateEffect, type ShownOutcome } from './gate-outcomes.js';
import type { HistoryReader, HistoryWriter } from './history-events.js';
import { putItems } from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  readActiveTurnRow,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import {
  cancelTurn,
  cancelTurnEffects,
  createTurn,
  isEndedTurn,
  stopsAtOnce,
} from './history-turns.js';
import {
  StoredCaptureCoverageV1Schema,
  StoredTurnPayloadV1Shape,
} from './retained-work-metadata-v1.js';
import {
  audit,
  isCommandRecorded,
  parseCommand,
  refuse,
  startsWork,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';

/** What a Worker shall do in a Turn, as its admission decided it. */
export interface WorkerTurnFacts {
  /** The message of the person. Null when the Turn only brings the outcomes of earlier requests. */
  readonly text: string | null;
  readonly agentId: string;
  readonly agentProfileId: string | null;
  readonly configVersion: number | null;
  readonly captureCoverage: z.infer<typeof StoredCaptureCoverageV1Schema>;
  /** The model that the Worker starts with, also when the person left the choice to the default. */
  readonly logicalModelId?: string | undefined;
  readonly reasoningEffort?: Turn['reasoningEffort'];
  readonly skillSelections?: Turn['skillSelections'];
  /** Exact committed S2 standing configuration revisions selected for this Turn at admission. */
  readonly configRefs?: readonly CommittedConfigRevisionRef[] | undefined;
}

/**
 * Internal admission precondition pinning the exact selected Server Agent revision and installation
 * generation verified inside the admitting Workspace SQLite transaction via `readsCore`.
 */
export interface ExpectedAgentConfigPredicate {
  readonly agentId: string;
  readonly expectedRevisionId: string;
  readonly targetGeneration: string;
}

/** The message of a person to a Worker, in a Thread that exists. */
export interface StartTurnInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly facts: WorkerTurnFacts;
  /** The choices as the person made them. They tell a repeat from another request. */
  readonly choices: Readonly<Record<string, unknown>>;
  /** Optional internal Agent head + generation predicate checked inside the admitting commit. */
  readonly expectedAgentConfig?: ExpectedAgentConfigPredicate | undefined;
}

export interface InterruptTurnInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly turnId: string;
  /** Until then an effect that is still running may report how it ended. */
  readonly abortDeadlineAt: string;
  /** Optional internal Agent head + generation predicate checked inside the admitting commit. */
  readonly expectedAgentConfig?: ExpectedAgentConfigPredicate | undefined;
}

function parseExpectedAgentConfig(payload: unknown): ExpectedAgentConfigPredicate | undefined {
  const raw = (payload as { readonly expectedAgentConfig?: unknown }).expectedAgentConfig;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return refuse('invalid_request', 'expected-agent-config');
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !keys.includes('agentId') ||
    !keys.includes('expectedRevisionId') ||
    !keys.includes('targetGeneration')
  ) {
    return refuse('invalid_request', 'expected-agent-config');
  }
  return {
    agentId: text(record, 'agentId'),
    expectedRevisionId: text(record, 'expectedRevisionId'),
    targetGeneration: text(record, 'targetGeneration'),
  };
}

function assertExpectedAgentConfigInTx(
  coreTx: StorageReadTx | undefined,
  expected: ExpectedAgentConfigPredicate
): void {
  if (!coreTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'expected-agent-config-core-tx-missing',
      stage: 'load',
    });
  }
  const hasHeads =
    coreTx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'config_heads'`
    )?.ok === 1;
  if (!hasHeads) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'History',
      check: 'expected-agent-config-heads-missing',
      stage: 'load',
    });
  }
  const head = coreTx.get<{ readonly revision_id: string; readonly removed: number }>(
    `SELECT h.revision_id, r.removed
     FROM config_heads h
     JOIN config_revisions r
       ON r.scope_kind = h.scope_kind
      AND r.owner_id = h.owner_id
      AND r.kind = h.kind
      AND r.instance_id = h.instance_id
      AND r.revision_id = h.revision_id
     WHERE h.scope_kind = 'server' AND h.owner_id = 'server' AND h.kind = 'agent' AND h.instance_id = ?`,
    expected.agentId
  );
  const generation = readRevisionGenerationContextInTx(coreTx, []);
  if (
    !head ||
    head.removed !== 0 ||
    head.revision_id !== expected.expectedRevisionId ||
    generation.generationDigest !== expected.targetGeneration
  ) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'History',
      check: 'expected-agent-config-stale',
      stage: 'load',
    });
  }
}

export { workerInputId };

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
  let configRefs: CommittedConfigRevisionRef[] | undefined;
  if (given.configRefs !== undefined) {
    if (!Array.isArray(given.configRefs)) return refuse('invalid_request', 'worker-config-refs');
    const seen = new Map<string, { revisionId: string; documentDigest: string }>();
    configRefs = [];
    for (const rawRef of given.configRefs) {
      if (!rawRef || typeof rawRef !== 'object')
        return refuse('invalid_request', 'worker-config-refs');
      const parsedKey = ConfigEntityKeySchema.safeParse((rawRef as { key?: unknown }).key);
      const revisionId = (rawRef as { revisionId?: unknown }).revisionId;
      const documentDigest = (rawRef as { documentDigest?: unknown }).documentDigest;
      if (
        !parsedKey.success ||
        typeof revisionId !== 'string' ||
        revisionId.length === 0 ||
        typeof documentDigest !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(documentDigest)
      ) {
        return refuse('invalid_request', 'worker-config-refs');
      }
      const compound = `${parsedKey.data.scopeKind}:${parsedKey.data.ownerId}:${parsedKey.data.kind}:${parsedKey.data.instanceId}`;
      const prior = seen.get(compound);
      if (prior) {
        if (prior.revisionId !== revisionId || prior.documentDigest !== documentDigest) {
          return refuse('invalid_request', 'worker-config-refs');
        }
        continue;
      }
      seen.set(compound, { revisionId, documentDigest });
      configRefs.push({
        key: parsedKey.data as ConfigEntityKey,
        revisionId,
        documentDigest,
      });
    }
  }
  return {
    text: given.text === null ? null : String(given.text ?? ''),
    agentId: text(given, 'agentId'),
    agentProfileId: given.agentProfileId == null ? null : text(given, 'agentProfileId'),
    configVersion: Number.isSafeInteger(given.configVersion) ? given.configVersion! : null,
    captureCoverage: coverage.data,
    ...(given.logicalModelId === undefined
      ? {}
      : { logicalModelId: text(given, 'logicalModelId') }),
    ...(effort.data === undefined ? {} : { reasoningEffort: effort.data }),
    ...(skills.data === undefined ? {} : { skillSelections: given.skillSelections }),
    ...(configRefs !== undefined && configRefs.length > 0 ? { configRefs } : {}),
  };
}

/** Lifecycle subjects of the admission of one Worker Turn. */
export function admitWorkerTurnEffects(
  reader: HistoryReader,
  turn: {
    readonly id: string;
    readonly threadId: string;
    readonly triggerActor: Turn['triggerActor'];
  },
  { agentId, text: message }: Pick<WorkerTurnFacts, 'agentId' | 'text'>
): LifecycleEffect[] {
  return [
    ...reopenArchiveStoppedChatAgentEffects(reader, turn.threadId),
    { object: 'Turn', subjectKey: { id: turn.id }, endsIn: ['Queued'] },
    ...(message === null
      ? []
      : [
          {
            object: 'Item',
            subjectKey: { id: workerInputId(turn.id) },
            endsIn: ['Complete'],
          } satisfies LifecycleEffect,
        ]),
    ...freezeOutcomesEffects(
      reader,
      turn.id,
      readyForWorker(reader.tx, turn.threadId, agentId, personOfOutcomes(message, turn))
    ),
  ];
}

/**
 * Admits a queued Worker Turn with its input, inside the transaction of the command that asked.
 *
 * A Turn that exists therefore always shows what it was asked. Its input is the message of the person
 * and what became of the requests that the same Agent made before in this Thread. Nothing runs yet:
 * Execution takes the Turn over after the commit. Refuses with `thread_busy` while another Turn of the
 * Thread is open.
 */
export function admitWorkerTurn(
  writer: HistoryWriter,
  thread: ThreadRow,
  turn: Pick<Turn, 'id' | 'triggerActor' | 'delegatedBy' | 'fileInputs'> & {
    readonly triggerSource: NonNullable<Turn['triggerSource']>;
  },
  facts: WorkerTurnFacts,
  /** Where the message came in. */
  ingress: 'api' | 'remote-mcp' = 'api',
  caller?: StorageCaller,
  authority?: GoalAuthorityReadContext
): void {
  const { owner, now } = writer;
  const threadId = thread.thread.id;
  // The other kinds of Thread belong to an Assistant that Core runs itself.
  if (thread.thread.entryPath !== 'conversation') refuse('invalid_request', 'thread-entry-path');
  // A Task Thread takes work only while its Goal gives out work, whoever writes to it.
  if (owner.kind === 'workspace') {
    requireTaskTakesWork(writer.tx, owner.workspaceId, threadId);
    continueGoalTask(
      writer,
      owner.workspaceId,
      threadId,
      turn.id,
      facts.agentId,
      caller,
      authority
    );
  }
  const outcomes = readyForWorker(
    writer.tx,
    threadId,
    facts.agentId,
    personOfOutcomes(facts.text, turn)
  );
  if (facts.text === null && outcomes.length === 0) refuse('invalid_request', 'worker-input');
  reopenArchiveStoppedChatAgentInThread(writer, threadId);
  const row = createTurn(writer, thread, {
    turn: {
      ...turn,
      owner,
      threadId,
      error: null,
      agentId: facts.agentId,
      agentProfileId: facts.agentProfileId,
      configVersion: facts.configVersion,
      ...(facts.logicalModelId === undefined ? {} : { logicalModelId: facts.logicalModelId }),
      ...(facts.reasoningEffort === undefined ? {} : { reasoningEffort: facts.reasoningEffort }),
      ...(facts.skillSelections === undefined ? {} : { skillSelections: facts.skillSelections }),
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    // A person can point to Artifacts without a word; the Thread then keeps the preview that it has.
    preview: facts.text?.slice(0, 120) || thread.thread.preview,
    start: false,
    captureCoverage: facts.captureCoverage,
  });
  if (facts.configRefs && facts.configRefs.length > 0) {
    const hasTurnConfigRefsTable =
      writer.tx.get<{ readonly ok: number }>(
        `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'turn_config_refs'`
      )?.ok === 1;
    if (hasTurnConfigRefsTable) {
      recordTurnConfigRefsInTx(
        {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            writer.tx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            writer.tx.all<T>(sql, ...params),
          run: (sql: string, ...params: unknown[]) => ({
            changes: writer.tx.run(sql, ...params).changes,
          }),
        },
        row.turn.id,
        facts.configRefs
      );
    }
  }
  if (facts.text !== null) {
    const message: z.infer<typeof UserMessageItemSchema> = {
      id: workerInputId(turn.id),
      owner,
      threadId,
      turnId: turn.id,
      type: 'user-message',
      ingress,
      status: 'completed',
      actor: turn.triggerActor,
      text: facts.text,
      createdAt: now,
      completedAt: now,
    };
    putItems(writer, turn.id, [message as Item]);
  }
  freezeOutcomes(writer, row, outcomes, facts.text === null ? 'outcome' : 'carried');
}

/** A Turn without a message of its own works for one person and takes only what concerns that person. */
const personOfOutcomes = (
  message: string | null,
  { triggerActor }: Pick<Turn, 'triggerActor'>
): string | null => (message === null ? responsibleUserIdForActor(triggerActor) : null);

/** A Turn of the addressed Thread that the caller may see; any other one is reported as missing. */
export function visibleTurn(
  tx: StorageReadTx,
  input: ThreadCommandRequest & { readonly threadId: string },
  turnId: string
): TurnRow {
  visibleThread(tx, input, input.threadId);
  const row = readTurnRow(tx, input.owner, turnId);
  return row?.turn.threadId === input.threadId ? row : refuse('not_found', 'turn');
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
    readsCore: true,
    readsNanoHost: 'optional',
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
    bindSubject: (input: StartTurnInput) => historyDbKey(input.owner),
    effects: ({ tx, coreTx, generation }: StorageReadContext, input: StartTurnInput) =>
      admitWorkerTurnEffects(
        { ...input, tx, coreTx, generation },
        {
          id: startedTurnId(command, input),
          threadId: input.threadId,
          triggerActor: input.actor,
        },
        input.facts
      ),
    validateInput: (payload: unknown): StartTurnInput => {
      const { facts, choices } = payload as Partial<StartTurnInput>;
      const request = parseCommand(payload);
      if (!startsWork(request.actor)) refuse('invalid_request', 'actor');
      const parsedFacts = parseWorkerTurnFacts(facts);
      const expectedAgentConfig = parseExpectedAgentConfig(payload);
      if (expectedAgentConfig && expectedAgentConfig.agentId !== parsedFacts.agentId) {
        refuse('invalid_request', 'expected-agent-config');
      }
      return {
        ...request,
        threadId: text(payload, 'threadId'),
        facts: parsedFacts,
        choices: choices && typeof choices === 'object' ? choices : {},
        ...(expectedAgentConfig ? { expectedAgentConfig } : {}),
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
        semanticInput: {
          ...input.choices,
          input: input.facts.text,
          ...(input.expectedAgentConfig ? { expectedAgentConfig: input.expectedAgentConfig } : {}),
        },
        responseKind: 'turn',
        responseId: startedTurnId(command, input),
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: StartTurnInput) => {
        // The Turn keeps what admission decided, not every choice of the person.
        if (readTurnRow(tx, input.owner, startedTurnId(command, input))) return 'key-used';

        return 'never-happened';
      },
    },
    handler: (ctx: StorageWriteContext, input: StartTurnInput): void => {
      if (input.expectedAgentConfig) {
        assertExpectedAgentConfigInTx(ctx.coreTx, input.expectedAgentConfig);
      }
      const id = startedTurnId(command, input);
      const thread = visibleThread(ctx.tx, input, input.threadId);
      if (command === 'task.start' && thread.thread.visibility !== 'workspace')
        refuse('shared_thread_required', 'task-thread');
      admitWorkerTurn(
        {
          ...writerOf(ctx, input),
          nanohostTx: ctx.nanohostTx,
          nanohostUnavailable: ctx.nanohostUnavailable,
          dataRoot: ctx.dataRoot,
        },
        thread,
        {
          id,
          triggerActor: input.actor,
          ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
          triggerSource:
            command === 'task.start'
              ? { kind: 'handoff', summary: 'Task Worker handoff.' }
              : { kind: 'user-input', summary: 'Direct Worker input.' },
        },
        input.facts,
        input.ingress,
        input.caller,
        { coreTx: ctx.coreTx, dataRoot: ctx.dataRoot, coreMode: ctx.coreMode }
      );
      audit(ctx, input, command, input.threadId, 'Turn accepted.', id);
    },
  } as const;
}

/** A Turn that Core starts, because a Worker did not get the outcome of its request yet. */
export interface StartForOutcomesInput extends HistoryRequest {
  readonly contentRoot: string;
  readonly threadId: string;
  readonly turnId: string;
  /** The person that the Worker acts for. The caller is the same person. */
  readonly userId: string;
  readonly facts: WorkerTurnFacts;
}

export type ConfirmOutcomesInput = HistoryRequest & {
  readonly turnId: string;
  readonly digest: string;
};

type OutcomesInput = HistoryRequest & { readonly threadId: string; readonly turnId: string };

/** The outcomes that this Turn would bring. Without any, or in a busy Thread, no Turn starts. */
function outcomesToStart(tx: StorageReadTx, input: StartForOutcomesInput): readonly ShownOutcome[] {
  const { thread } = visibleThread(tx, input, input.threadId);
  if (
    thread.status !== 'active' ||
    readActiveTurnRow(tx, input.owner, input.threadId) ||
    (input.owner.kind === 'workspace' && whyNoTaskWork(tx, input.owner.workspaceId, input.threadId))
  )
    return [];
  const ready = readyForWorker(tx, input.threadId, input.facts.agentId, input.userId);
  return ready.some(({ gate }) => gate.invalidating_event !== 'turn_ended') ? ready : [];
}

/** The commands of a person on Worker Turns, each with its receipt and its Audit record. */
export const turnCommandOperations = defineOwnerStorageOperations('History', {
  start: startCommand('turn.start'),
  startTask: startCommand('task.start'),
  /** Admits a Worker Turn for outcomes that wait, and tells whether there was one to admit. */
  startForOutcomes: {
    kind: 'write',
    op: 'history.turn-command.start-for-outcomes',
    families: ['workspace'],
    readsCore: true,
    readsNanoHost: 'optional',
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
    bindSubject: (input: StartForOutcomesInput) => historyDbKey(input.owner),
    authorize: authorizeHistoryCaller,
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateInput: (payload: unknown): StartForOutcomesInput => {
      const request = parseHistoryRequest(payload);
      const userId = text(payload, 'userId');
      if (request.caller.kind !== 'user' || request.caller.userId !== userId)
        refuse('invalid_request', 'caller');
      return {
        ...request,
        contentRoot: text(payload, 'contentRoot'),
        threadId: text(payload, 'threadId'),
        turnId: TurnIdSchema.parse(text(payload, 'turnId')),
        userId,
        facts: parseWorkerTurnFacts({
          ...(payload as Partial<StartForOutcomesInput>).facts,
          text: null,
        }),
      };
    },
    validateOutput: (value: unknown) => value as boolean,
    effects: (
      { tx, coreTx, generation }: StorageReadContext,
      input: StartForOutcomesInput
    ): LifecycleEffect[] =>
      outcomesToStart(tx, input).length > 0
        ? admitWorkerTurnEffects(
            { ...input, tx, coreTx, generation },
            {
              id: input.turnId,
              threadId: input.threadId,
              triggerActor: { kind: 'user', id: input.userId },
            },
            input.facts
          )
        : [],
    handler: (
      {
        tx,
        coreTx,
        nanohostTx,
        nanohostUnavailable,
        dataRoot,
        coreMode,
        generation,
        now,
      }: StorageWriteContext,
      input: StartForOutcomesInput
    ): boolean => {
      const outcomes = outcomesToStart(tx, input);
      if (outcomes.length === 0) return false;
      const approvals = outcomes.filter(({ gate }) => gate.kind === 'approval').length;
      admitWorkerTurn(
        {
          tx,
          coreTx,
          nanohostTx,
          nanohostUnavailable,
          dataRoot,
          generation,
          now,
          owner: input.owner,
          contentRoot: input.contentRoot,
          requestId: null,
        },
        visibleThread(tx, input, input.threadId),
        {
          id: input.turnId,
          triggerActor: { kind: 'user', id: input.userId },
          triggerSource: outcomeTrigger(approvals, outcomes.length - approvals),
        },
        input.facts,
        'api',
        input.caller,
        { coreTx, dataRoot, coreMode }
      );
      return true;
    },
  },
  /** The part of the input of a Turn that comes from earlier requests of its Worker. */
  outcomes: {
    kind: 'read',
    op: 'history.turn-command.outcomes',
    families: ['workspace'],
    bindSubject: (input: OutcomesInput) => historyDbKey(input.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): OutcomesInput => ({
      ...parseHistoryRequest(payload),
      threadId: text(payload, 'threadId'),
      turnId: text(payload, 'turnId'),
    }),
    validateOutput: (value: unknown) => value as DeliveredOutcomes | null,
    handler: ({ tx }: StorageReadContext, input: OutcomesInput): DeliveredOutcomes | null => {
      visibleThread(tx, input, input.threadId);
      return outcomesInTurn({ tx, owner: input.owner }, input.turnId);
    },
  },
  /**
   * Records that the Worker of a Turn processes the outcomes that the Turn brought (`A-PRT-67`).
   *
   * Execution compares the report of the Worker with the whole input first. This write compares the
   * outcomes once more with what the Turn holds. A repeat changes nothing.
   */
  confirmOutcomes: {
    kind: 'write',
    op: 'history.turn-command.confirm-outcomes',
    families: ['workspace'],
    lifecycleObjects: ['Gate'],
    bindSubject: (input: ConfirmOutcomesInput) => historyDbKey(input.owner),
    authorize: (_ctx: StorageReadContext, { caller }: ConfirmOutcomesInput) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateInput: (payload: unknown): ConfirmOutcomesInput => ({
      ...parseHistoryRequest(payload),
      turnId: text(payload, 'turnId'),
      digest: text(payload, 'digest'),
    }),
    validateOutput: (value: unknown) => value as null,
    effects: ({ tx }: StorageReadContext, { turnId }: ConfirmOutcomesInput): LifecycleEffect[] =>
      unconfirmed(tx, turnId).map(decidedGateEffect),
    handler: ({ tx, now }: StorageWriteContext, input: ConfirmOutcomesInput): null => {
      const { owner, turnId, digest } = input;
      const held = outcomesInTurn({ tx, owner }, turnId);
      if (!held || outcomesDigest(held.outcomes) !== digest)
        refuse('recovery_required', 'confirmed-outcomes');
      for (const gate of unconfirmed(tx, turnId))
        recordDelivery({ tx, now }, gate, { delivery: 'delivered' });
      return null;
    },
  },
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
    readsCore: true,
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
    bindSubject: (input: InterruptTurnInput) => historyDbKey(input.owner),
    effects: ({ tx }: StorageReadContext, input: InterruptTurnInput): LifecycleEffect[] => {
      const row = stoppableTurn(tx, input);
      return stopsAtOnce({ ...input, tx }, row)
        ? cancelTurnEffects({ ...input, tx }, input.turnId, stopOutcome(row))
        : [];
    },
    validateInput: (payload: unknown): InterruptTurnInput => {
      const expectedAgentConfig = parseExpectedAgentConfig(payload);
      return {
        ...parseCommand(payload),
        threadId: text(payload, 'threadId'),
        turnId: text(payload, 'turnId'),
        abortDeadlineAt: text(payload, 'abortDeadlineAt'),
        ...(expectedAgentConfig ? { expectedAgentConfig } : {}),
      };
    },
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
      keyFromInput: ({
        actor,
        owner,
        requestId,
        threadId,
        turnId,
        expectedAgentConfig,
      }: InterruptTurnInput) => ({
        requestId,
        scope: { actorId: actor.id, workspaceId: owner.workspaceId, threadId, turnId },
        semanticInput: {
          turnId,
          ...(expectedAgentConfig ? { expectedAgentConfig } : {}),
        },
        responseKind: 'turn',
        responseId: turnId,
      }),
      authorizeReplay: authorizeHistoryCaller,
      // The Turn is the whole input, and the record names it.
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: InterruptTurnInput) =>
        isCommandRecorded(tx, 'turn.interrupt', input, input.threadId, input.turnId)
          ? { repeats: input.turnId }
          : 'never-happened',
    },
    handler: (ctx: StorageWriteContext, input: InterruptTurnInput): void => {
      const row = stoppableTurn(ctx.tx, input);
      if (input.expectedAgentConfig) {
        assertExpectedAgentConfigInTx(ctx.coreTx, input.expectedAgentConfig);
      }
      const writer = writerOf(ctx, input);
      if (stopsAtOnce(writer, row))
        cancelTurn(writer, input.turnId, {
          outcome: stopOutcome(row),
          abortDeadlineAt: input.abortDeadlineAt,
        });
      audit(ctx, input, 'turn.interrupt', input.threadId, 'Stop request accepted.', input.turnId);
    },
  },
});
