import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  type Item,
  ItemSchema,
  ReasoningEffortSchema,
  readRetainedV1,
  type Thread,
  ThreadIdSchema,
  ThreadSchema,
  TurnIdSchema,
  TurnSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { StoredTaskSteerDispositionV1Schema } from '../storage/retained-work-items-v1.js';
import { StoredCaptureCoverageV1Schema } from '../storage/retained-work-metadata-v1.js';
import { readSchedulerAdmissionByIdInTx } from '../storage/scheduler-storage-ops.js';
import {
  mayReadThreadRecord,
  readActiveMemberRevision,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { type HistoryWriter, refuseHistoryConflict } from './history-events.js';
import { isRecordedItem, putItems } from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  readThreadRow,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import {
  cancelTurn,
  cancelTurnEffects,
  changesTurnFacts,
  createThread,
  createTurn,
  endTurn,
  endTurnEffects,
  isEndedTurn,
  itemEffects,
  type PlainThreadFacts,
  startTurn,
  type TurnEnding,
  type TurnFacts,
  updateThread,
  updateTurnFacts,
} from './history-turns.js';

/** A History write also names its cause and the directory that holds the owner's large bodies. */
interface HistoryWriteRequest extends HistoryRequest {
  readonly contentRoot: string;
  readonly requestId: string | null;
}

function refuse(code: 'invalid_request' | 'forbidden' | 'not_found', check: string): never {
  throw new StorageOperationRefusalError(code, {
    owner: 'History',
    check,
    stage: code === 'invalid_request' ? 'validate' : 'load',
  });
}

/** Runs a field's schema and reports a mismatch as an invalid request, not as a storage failure. */
function parsed<T>(check: string, read: () => T): T {
  try {
    return read();
  } catch {
    return refuse('invalid_request', check);
  }
}

/** Refuses fields that a write does not know, so that a caller never believes they were stored. */
function onlyFields(value: unknown, fields: readonly string[]): void {
  const unknown = Object.entries(value ?? {}).find(
    ([key, given]) => given !== undefined && !fields.includes(key)
  );
  if (unknown) refuse('invalid_request', 'unknown-field');
}

function parseWriteRequest(payload: unknown, fields: readonly string[]): HistoryWriteRequest {
  onlyFields(payload, ['owner', 'caller', 'contentRoot', 'requestId', ...fields]);
  const { contentRoot, requestId } = payload as { contentRoot?: unknown; requestId?: unknown };
  if (typeof contentRoot !== 'string' || !isAbsolute(contentRoot)) {
    refuse('invalid_request', 'content-root');
  }
  if (requestId != null && typeof requestId !== 'string') refuse('invalid_request', 'request-id');
  return { ...parseHistoryRequest(payload), contentRoot, requestId: requestId ?? null };
}

function writerOf(ctx: StorageWriteContext, input: HistoryWriteRequest): HistoryWriter {
  const { owner, contentRoot, requestId } = input;
  return { tx: ctx.tx, owner, contentRoot, requestId, now: ctx.now };
}

function requireVisibleThread(
  ctx: StorageWriteContext,
  input: HistoryRequest,
  threadId: string
): ThreadRow {
  const row = readThreadRow(ctx.tx, input.owner, threadId);
  return row && mayReadThreadRecord(row.thread, input.caller) ? row : refuse('not_found', 'thread');
}

function requireVisibleTurn(
  ctx: StorageWriteContext,
  input: HistoryRequest,
  turnId: string
): TurnRow {
  const row = readTurnRow(ctx.tx, input.owner, turnId) ?? refuse('not_found', 'turn');
  requireVisibleThread(ctx, input, row.turn.threadId);
  return row;
}

/** Answers with the named Turn as stored. What the write changed is in the Turn's own stream. */
const turnAnswer = {
  requested: (_ctx: StorageReadContext, input: { readonly turnId: string }) => input.turnId,
  key: (turn: TurnMetadata) => turn.id,
  project: (tx: StorageReadTx, input: HistoryRequest & { readonly turnId: string }) =>
    storedTurn(tx, input, input.turnId),
};

function storedTurn(tx: StorageReadTx, input: HistoryRequest, turnId: string): TurnMetadata {
  return (readTurnRow(tx, input.owner, turnId) ?? refuse('not_found', 'turn')).turn;
}

/** Only Core records what an executor produced; a person submits, stops and answers. */
function authorizeCore(request: HistoryRequest): StorageAuthorityDecision<StorageCaller> {
  return request.caller.kind === 'core'
    ? { allowed: true, grant: request.caller }
    : { allowed: false, refusal: 'forbidden' };
}

const shared = {
  kind: 'write' as const,
  families: ['workspace', 'core'] as const,
  bindSubject: (request: HistoryWriteRequest) => historyDbKey(request.owner),
  receipt: { mode: 'none' as const },
};

interface CreateTurnInput extends HistoryWriteRequest {
  readonly turn: Omit<TurnMetadata, 'status'>;
  readonly preview: string;
  readonly start: boolean;
  readonly captureCoverage: TurnRow['stored']['captureCoverage'] | null;
}

interface CreateAutomationTurnInput extends HistoryWriteRequest {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly queueEntryId: string;
  readonly generation: number;
  readonly turnId: string;
  readonly threadId: string;
  readonly triggerActor: Extract<z.infer<typeof ActorRefSchema>, { readonly kind: 'automation' }>;
  readonly agentId: string;
  readonly agentProfileId: string | null;
  readonly reasoningEffort?: z.infer<typeof ReasoningEffortSchema> | undefined;
  readonly captureCoverage: z.infer<typeof StoredCaptureCoverageV1Schema>;
}

const CommittedAutomationOccurrenceSchema = z
  .object({
    id: z.string().min(1),
    scheduleId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    generation: z.number().int().positive(),
    initiatedBy: z.string().min(1),
    turnId: TurnIdSchema,
    queueEntryId: z.string().min(1),
    inputDigest: z.string().min(1),
    source: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('slot') }).passthrough(),
      z.object({ kind: z.literal('event') }).passthrough(),
    ]),
    snapshot: z
      .object({
        threadId: ThreadIdSchema,
        actor: z
          .object({
            kind: z.literal('automation'),
            id: z.string().min(1),
            responsibleUserId: z.string().min(1),
          })
          .strict(),
        prompt: z.string().min(1),
        agentId: z.string().min(1).optional(),
        profileId: z.string().min(1).optional(),
        modelId: z.string().min(1).optional(),
      })
      .passthrough(),
    outcome: z
      .object({
        kind: z.enum(['accepted', 'refused']),
      })
      .passthrough()
      .nullable(),
  })
  .passthrough();

type CommittedAutomationOccurrence = z.infer<typeof CommittedAutomationOccurrenceSchema>;

function readCommittedAutomationOccurrence(
  tx: StorageReadTx,
  workspaceId: string,
  queueEntryId: string
): CommittedAutomationOccurrence | null {
  const row = tx.get<{ readonly schemaVersion: number; readonly record_json: string }>(
    `SELECT schema_version AS schemaVersion, record_json
     FROM recurring_occurrences
     WHERE queue_entry_id = ?`,
    queueEntryId
  );
  if (!row) return null;
  const parsedOcc = readRetainedV1(row, () =>
    CommittedAutomationOccurrenceSchema.parse(JSON.parse(row.record_json))
  );
  if (parsedOcc.workspaceId !== workspaceId || parsedOcc.queueEntryId !== queueEntryId) {
    return null;
  }
  return parsedOcc;
}

interface RecordTurnInput extends HistoryWriteRequest {
  readonly turnId: string;
  readonly start: boolean;
  readonly facts: TurnFacts;
  readonly items: readonly Item[];
}

const TURN_FACTS = [
  'agentId',
  'agentProfileId',
  'configVersion',
  'externallyInfluenced',
  'internalExecution',
  'triggerSource',
] as const satisfies readonly (keyof TurnFacts)[];

const ENDING_FIELDS = [
  'outcome',
  'error',
  'limit',
  'completedAt',
  'items',
] as const satisfies readonly (keyof TurnEnding)[];

function text(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : refuse('invalid_request', field);
}

/**
 * Reads one Item to store. An instruction into a running Turn also carries what became of it, which
 * is no part of the public Item.
 */
function parseItem(value: unknown): Item {
  const item = ItemSchema.parse(value);
  const { steerDisposition } = value as { readonly steerDisposition?: unknown };
  if (item.type !== 'user-message' || steerDisposition === undefined) return item;
  return Object.assign(item, {
    steerDisposition: StoredTaskSteerDispositionV1Schema.parse(steerDisposition),
  });
}

/** History writes. Each one decides on the records that it reads in its own transaction. */
export const historyWriteOperations = defineOwnerStorageOperations('History', {
  threadCreate: {
    ...shared,
    op: 'history.thread.create',
    validateInput: (payload: unknown) => ({
      ...parseWriteRequest(payload, ['thread']),
      thread: parsed('thread', () => ThreadSchema.parse((payload as { thread?: unknown }).thread)),
    }),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as Thread,
    answer: {
      requested: (_ctx: StorageReadContext, input: { readonly thread: Thread }) => input.thread.id,
      key: (thread: Thread) => thread.id,
    },
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & { readonly thread: Thread }
    ): Thread => {
      const { thread, caller } = input;
      if (
        caller.kind === 'user' &&
        thread.visibility === 'private' &&
        thread.privateOwnerUserId !== caller.userId
      ) {
        refuse('forbidden', 'private-owner');
      }
      return createThread(writerOf(ctx, input), thread);
    },
  },
  threadUpdate: {
    ...shared,
    op: 'history.thread.update',
    validateInput: (payload: unknown) => {
      const { facts } = payload as { readonly facts?: PlainThreadFacts };
      onlyFields(facts, ['name', 'updatedAt']);
      return {
        ...parseWriteRequest(payload, ['threadId', 'facts']),
        threadId: text(payload, 'threadId'),
        facts: facts ?? {},
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as Thread,
    answer: {
      requested: (_ctx: StorageReadContext, input: { readonly threadId: string }) => input.threadId,
      key: (thread: Thread) => thread.id,
    },
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & { readonly threadId: string; readonly facts: PlainThreadFacts }
    ): Thread =>
      updateThread(
        writerOf(ctx, input),
        requireVisibleThread(ctx, input, input.threadId),
        input.facts
      ),
  },
  turnCreate: {
    ...shared,
    op: 'history.turn.create',
    lifecycleObjects: ['Turn'],
    effects: (ctx: StorageReadContext, input: CreateTurnInput): LifecycleEffect[] => {
      const existing = readTurnRow(ctx.tx, input.owner, input.turn.id);
      const subjectKey = { id: input.turn.id };
      return existing
        ? [{ object: 'Turn', subjectKey, endsIn: [existing.state], optional: true }]
        : [{ object: 'Turn', subjectKey, endsIn: [input.start ? 'Running' : 'Queued'] }];
    },
    validateInput: (payload: unknown): CreateTurnInput => {
      const input = payload as CreateTurnInput;
      const {
        status: _status,
        items: _items,
        ...turn
      } = parsed('turn', () => TurnSchema.parse({ ...input.turn, items: [], status: 'pending' }));
      return {
        ...parseWriteRequest(payload, ['turn', 'preview', 'start', 'captureCoverage']),
        turn,
        preview: text(payload, 'preview'),
        start: input.start === true,
        captureCoverage: input.captureCoverage ?? null,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: {
      requested: (_ctx: StorageReadContext, input: CreateTurnInput) => input.turn.id,
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, input: CreateTurnInput) => storedTurn(tx, input, input.turn.id),
    },
    handler: (ctx: StorageWriteContext, input: CreateTurnInput): void => {
      const { turn, caller } = input;
      if (turn.triggerActor.kind === 'automation') {
        refuse('forbidden', 'automation-turn-create');
      }
      if (
        caller.kind === 'user' &&
        (turn.triggerActor.kind !== 'user' || turn.triggerActor.id !== caller.userId)
      ) {
        refuse('forbidden', 'trigger-actor');
      }
      const thread = requireVisibleThread(ctx, input, turn.threadId);
      const existing = readTurnRow(ctx.tx, input.owner, turn.id);
      if (existing) {
        if (existing.turn.threadId !== turn.threadId) refuseHistoryConflict('turn-identity');
        return;
      }
      createTurn(writerOf(ctx, input), thread, input);
    },
  },
  turnCreateForAutomation: {
    kind: 'write' as const,
    families: ['workspace'] as const,
    readsCore: true,
    bindSubject: (request: CreateAutomationTurnInput) => historyDbKey(request.owner),
    receipt: { mode: 'none' as const },
    op: 'history.turn.create-for-automation',
    lifecycleObjects: ['Turn'],
    effects: (ctx: StorageReadContext, input: CreateAutomationTurnInput): LifecycleEffect[] => {
      const occurrence = readCommittedAutomationOccurrence(
        ctx.tx,
        input.owner.workspaceId,
        input.queueEntryId
      );
      if (!occurrence || occurrence.turnId !== input.turnId) return [];
      const existing = readTurnRow(ctx.tx, input.owner, occurrence.turnId);
      const subjectKey = { id: occurrence.turnId };
      return existing
        ? [{ object: 'Turn', subjectKey, endsIn: [existing.state], optional: true }]
        : [{ object: 'Turn', subjectKey, endsIn: ['Queued'] }];
    },
    validateInput: (payload: unknown): CreateAutomationTurnInput => {
      const base = parseWriteRequest(payload, [
        'queueEntryId',
        'generation',
        'turnId',
        'threadId',
        'triggerActor',
        'agentId',
        'agentProfileId',
        'reasoningEffort',
        'captureCoverage',
      ]);
      if (base.owner.kind !== 'workspace') {
        refuse('invalid_request', 'workspace-owner');
      }
      const raw = payload as Record<string, unknown>;
      const generation = raw.generation;
      if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
        refuse('invalid_request', 'generation');
      }
      const triggerActor = parsed('triggerActor', () => ActorRefSchema.parse(raw.triggerActor));
      if (triggerActor.kind !== 'automation') {
        refuse('invalid_request', 'automation-actor');
      }
      const agentProfileId = raw.agentProfileId;
      if (
        agentProfileId !== null &&
        (typeof agentProfileId !== 'string' || agentProfileId === '')
      ) {
        refuse('invalid_request', 'agentProfileId');
      }
      const reasoningEffort =
        raw.reasoningEffort === undefined
          ? undefined
          : parsed('reasoningEffort', () => ReasoningEffortSchema.parse(raw.reasoningEffort));
      return {
        ...base,
        owner: base.owner,
        queueEntryId: text(payload, 'queueEntryId'),
        generation,
        turnId: text(payload, 'turnId'),
        threadId: text(payload, 'threadId'),
        triggerActor,
        agentId: text(payload, 'agentId'),
        agentProfileId,
        captureCoverage: parsed('captureCoverage', () =>
          StoredCaptureCoverageV1Schema.parse(raw.captureCoverage)
        ),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      };
    },
    authorize: (_ctx: unknown, input: CreateAutomationTurnInput) => authorizeCore(input),
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: turnAnswer,
    handler: (ctx: StorageWriteContext, input: CreateAutomationTurnInput): void => {
      const { workspaceId } = input.owner;
      const occurrence = readCommittedAutomationOccurrence(ctx.tx, workspaceId, input.queueEntryId);
      if (!occurrence) refuse('not_found', 'automation-occurrence');
      if (occurrence.outcome?.kind === 'refused') {
        refuseHistoryConflict('automation-occurrence-refused');
      }
      const reservation = readSchedulerAdmissionByIdInTx(
        ctx.coreTx!,
        input.queueEntryId,
        workspaceId
      );
      if (
        !reservation ||
        (reservation.status !== 'queued' && reservation.status !== 'admitted') ||
        occurrence.generation !== input.generation ||
        occurrence.turnId !== input.turnId ||
        occurrence.snapshot.threadId !== input.threadId ||
        !isDeepStrictEqual(occurrence.snapshot.actor, input.triggerActor) ||
        occurrence.snapshot.actor.id !== occurrence.scheduleId ||
        occurrence.initiatedBy !== occurrence.snapshot.actor.responsibleUserId ||
        (occurrence.snapshot.agentId !== undefined &&
          occurrence.snapshot.agentId !== input.agentId) ||
        (occurrence.snapshot.profileId ?? null) !== input.agentProfileId ||
        reservation.queueEntryId !== occurrence.queueEntryId ||
        reservation.turnId !== occurrence.turnId ||
        reservation.threadId !== occurrence.snapshot.threadId ||
        reservation.inputRef.digest !== occurrence.inputDigest ||
        !isDeepStrictEqual(reservation.triggerActor, occurrence.snapshot.actor) ||
        reservation.requestedAgentId !== input.agentId ||
        reservation.profileRef !== (occurrence.snapshot.profileId ?? null) ||
        (occurrence.snapshot.modelId !== undefined &&
          reservation.modelId !== occurrence.snapshot.modelId) ||
        (reservation.reasoningEffort !== undefined &&
          reservation.reasoningEffort !== input.reasoningEffort)
      ) {
        refuseHistoryConflict('automation-occurrence-mismatch');
      }
      const resolvedAgentId = occurrence.snapshot.agentId ?? input.agentId;
      const resolvedProfileId = occurrence.snapshot.profileId ?? null;
      const existing = readTurnRow(ctx.tx, input.owner, occurrence.turnId);
      if (existing) {
        if (
          existing.turn.threadId !== occurrence.snapshot.threadId ||
          !isDeepStrictEqual(existing.turn.triggerActor, occurrence.snapshot.actor) ||
          existing.turn.agentId !== resolvedAgentId ||
          (existing.turn.agentProfileId ?? null) !== resolvedProfileId
        ) {
          refuseHistoryConflict('turn-identity');
        }
        return;
      }
      const responsibleUserId = occurrence.snapshot.actor.responsibleUserId;
      if (
        !isCanonicalUserActiveInTx(ctx.coreTx!, responsibleUserId) ||
        readActiveMemberRevision(ctx.tx, workspaceId, responsibleUserId) === null
      ) {
        throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
          owner: 'History',
          check: 'automation-turn-member',
          stage: 'execute',
        });
      }
      const thread = readThreadRow(ctx.tx, input.owner, occurrence.snapshot.threadId);
      if (!thread) refuse('not_found', 'thread');
      if (
        thread.thread.visibility === 'private' &&
        thread.thread.privateOwnerUserId !== responsibleUserId
      ) {
        throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
          owner: 'History',
          check: 'automation-turn-thread-visibility',
          stage: 'execute',
        });
      }
      const triggerSource = {
        kind: 'automation' as const,
        summary:
          occurrence.source.kind === 'slot'
            ? 'Recurring schedule admission.'
            : 'Scheduled event admission.',
      };
      createTurn(writerOf(ctx, input), thread, {
        turn: {
          id: occurrence.turnId,
          owner: input.owner,
          threadId: occurrence.snapshot.threadId,
          triggerActor: occurrence.snapshot.actor,
          error: null,
          agentId: resolvedAgentId,
          agentProfileId: resolvedProfileId,
          triggerSource,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
          ...(input.reasoningEffort !== undefined
            ? { reasoningEffort: input.reasoningEffort }
            : {}),
        },
        preview: occurrence.snapshot.prompt.slice(0, 120),
        start: false,
        captureCoverage: input.captureCoverage,
      });
    },
  },
  turnRecord: {
    ...shared,
    op: 'history.turn.record',
    lifecycleObjects: ['Turn', 'Item'],
    effects: (ctx: StorageReadContext, input: RecordTurnInput): LifecycleEffect[] => {
      const turn = readTurnRow(ctx.tx, input.owner, input.turnId);
      if (!turn) return [];
      return [
        {
          object: 'Turn',
          subjectKey: { id: input.turnId },
          endsIn: [input.start ? 'Running' : turn.state],
          // Received Items may also mark the Turn's source as external.
          optional:
            !changesTurnFacts(turn, input.facts) && !(input.start && turn.state === 'Queued'),
        },
        ...itemEffects(ctx.tx, input.items),
      ];
    },
    validateInput: (payload: unknown): RecordTurnInput => {
      const input = payload as Partial<RecordTurnInput>;
      onlyFields(input.facts, TURN_FACTS);
      return {
        ...parseWriteRequest(payload, ['turnId', 'start', 'facts', 'items']),
        turnId: text(payload, 'turnId'),
        start: input.start === true,
        facts: input.facts ?? {},
        items: parsed('items', () => (input.items ?? []).map(parseItem)),
      };
    },
    authorize: (_ctx: unknown, input: RecordTurnInput) => authorizeCore(input),
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: turnAnswer,
    handler: (ctx: StorageWriteContext, input: RecordTurnInput): void => {
      const writer = writerOf(ctx, input);
      const row = requireVisibleTurn(ctx, input, input.turnId);
      const { turn, state } = row;
      if (isEndedTurn(state)) {
        // An ended Turn is closed. Only a repeat of what it already holds is not a new write.
        const repeated =
          !input.start &&
          !changesTurnFacts(row, input.facts) &&
          input.items.every((item) => item.turnId === turn.id && isRecordedItem(ctx.tx, item));
        if (!repeated) refuseHistoryConflict('turn-ended');
        return;
      }
      if (input.start) startTurn(writer, turn.id);
      updateTurnFacts(writer, turn.id, input.facts);
      putItems(writer, turn.id, input.items);
    },
  },
  turnCancel: {
    ...shared,
    op: 'history.turn.cancel',
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    effects: (
      ctx: StorageReadContext,
      input: HistoryWriteRequest & {
        readonly turnId: string;
        readonly outcome: 'cancelled' | 'interrupted';
      }
    ): LifecycleEffect[] =>
      cancelTurnEffects({ ...input, tx: ctx.tx }, input.turnId, input.outcome),
    validateInput: (payload: unknown) => {
      const input = payload as { outcome?: unknown };
      return {
        ...parseWriteRequest(payload, ['turnId', 'outcome', 'abortDeadlineAt']),
        turnId: text(payload, 'turnId'),
        outcome:
          input.outcome === 'interrupted' ? ('interrupted' as const) : ('cancelled' as const),
        abortDeadlineAt: text(payload, 'abortDeadlineAt'),
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: turnAnswer,
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & {
        readonly turnId: string;
        readonly outcome: 'cancelled' | 'interrupted';
        readonly abortDeadlineAt: string;
      }
    ): void => {
      requireVisibleTurn(ctx, input, input.turnId);
      cancelTurn(writerOf(ctx, input), input.turnId, input);
    },
  },
  turnEnd: {
    ...shared,
    op: 'history.turn.end',
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    effects: (
      ctx: StorageReadContext,
      input: HistoryWriteRequest & { readonly turnId: string; readonly ending: TurnEnding }
    ): LifecycleEffect[] => endTurnEffects({ ...input, tx: ctx.tx }, input.turnId, input.ending),
    validateInput: (payload: unknown) => {
      const { ending } = payload as { ending: TurnEnding };
      onlyFields(ending, ENDING_FIELDS);
      if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(ending?.outcome)) {
        refuse('invalid_request', 'outcome');
      }
      // What is unfinished goes through `recordTurn`; the ending seals it with an unknown outcome.
      if (ending.items?.some((item) => item.status === 'in_progress')) {
        refuse('invalid_request', 'open-item');
      }
      return {
        ...parseWriteRequest(payload, ['turnId', 'ending']),
        turnId: text(payload, 'turnId'),
        ending: {
          ...ending,
          items: parsed('items', () => (ending.items ?? []).map(parseItem)),
        },
      };
    },
    authorize: (_ctx: unknown, input: HistoryRequest) => authorizeCore(input),
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: turnAnswer,
    handler: (
      ctx: StorageWriteContext,
      input: HistoryWriteRequest & { readonly turnId: string; readonly ending: TurnEnding }
    ): void => {
      requireVisibleTurn(ctx, input, input.turnId);
      endTurn(writerOf(ctx, input), input.turnId, input.ending);
    },
  },
});
