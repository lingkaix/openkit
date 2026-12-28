import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ConfigEntityKeySchema } from '@openkit/config-schema';
import {
  ActorRefSchema,
  type Item,
  ItemSchema,
  LaunchIdSchema,
  ReasoningEffortSchema,
  readRetainedV1,
  type Thread,
  ThreadSchema,
  TurnSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import {
  type CommittedConfigRevisionRef,
  type ConfigSqlHandle,
  configEntityRefKey,
} from '../config/config-spine-contract.js';
import { recordTurnConfigRefsInTx } from '../config/config-spine-sql.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  occurrenceDelegatedByInTx,
  recordOccurrenceAcceptanceInTx,
} from '../runtime/automation-storage-ops.js';
import {
  decideOccurrenceAdmission,
  readRecurringOccurrence,
} from '../runtime/recurring-records.js';
import { readSchedulerAdmissionForOccurrenceInTx } from '../runtime/scheduler-storage-ops.js';
import { readToolGrants, type ToolGrants } from '../runtime/tool-definition-review.js';
import {
  outcomesDigest,
  outcomesInTurn,
  recordDelivery,
  unconfirmed,
} from '../runtime/worker-outcomes.js';
import { WorkerTranscriptCheckSchema } from '../runtime/worker-transcript-evidence.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  mayReadThreadRecord,
  readActiveMemberRevision,
  type StorageCaller,
} from '../storage/storage-caller.js';
import {
  claimEffects,
  reopenArchiveStoppedChatAgentEffects,
  reopenArchiveStoppedChatAgentInThread,
} from './agent-turns.js';
import { workerInputId } from './core-run-turns.js';
import { decidedGateEffect } from './gate-outcomes.js';
import {
  decodeStoredItem,
  type HistoryWriter,
  readStoredItem,
  refuseHistoryConflict,
} from './history-events.js';
import { isRecordedItem, putItems } from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  historyIntegrityError,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import {
  addKnowledgeTrace,
  cancelTurn,
  cancelTurnEffects,
  changesTurnFacts,
  createThread,
  createTurn,
  endTurn,
  endTurnEffects,
  hasKnowledgeMaintenance,
  isEndedTurn,
  itemEffects,
  namesKnowledgeTrace,
  type PlainThreadFacts,
  setKnowledgeMaintenance,
  startTurn,
  type TurnEnding,
  type TurnFacts,
  updateThread,
  updateTurnFacts,
} from './history-turns.js';
import { StoredTaskSteerDispositionV1Schema } from './retained-work-items-v1.js';
import {
  StoredCaptureCoverageV1Schema,
  type StoredKnowledgeMaintenance,
  StoredKnowledgeMaintenanceV1Schema,
  type StoredKnowledgeTrace,
  StoredKnowledgeTraceV1Schema,
} from './retained-work-metadata-v1.js';

/** A History write also names its cause and the directory that holds the owner's large bodies. */
interface HistoryWriteRequest extends HistoryRequest {
  readonly contentRoot: string;
  readonly requestId: string | null;
}

interface UpdateThreadInput extends HistoryWriteRequest {
  readonly threadId: string;
  readonly facts: PlainThreadFacts;
  /** The name that the facts replace. A Thread that has another name by now stays as it is. */
  readonly replaces: string | null;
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
  return {
    tx: ctx.tx,
    coreTx: ctx.coreTx,
    owner,
    contentRoot,
    requestId,
    now: ctx.now,
    generation: ctx.generation,
  };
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

const SUPPLIED_SERVERS = z.array(
  z.strictObject({ id: z.string().min(1), allowedTools: z.array(z.string().min(1)) })
);

// Ephemeral evidence from the message-only projection, never a delivery acknowledgement.
const WITHHELD_OUTCOMES = z.strictObject({
  threadId: z.string().min(1),
  agentId: z.string().min(1),
  actor: ActorRefSchema,
  messageId: z.string().min(1),
  messageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  outcomesDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type WithheldWorkerOutcomes = z.output<typeof WITHHELD_OUTCOMES>;

interface StartWorkerTurnInput extends HistoryWriteRequest {
  readonly withheld?: WithheldWorkerOutcomes | undefined;
  readonly turnId: string;
  readonly servers: z.output<typeof SUPPLIED_SERVERS>;
}

/** Before submission only. A started or uncertain delivery stays bound to its attempt. */
function releaseWithheldOutcomes(
  ctx: StorageWriteContext,
  input: StartWorkerTurnInput,
  turn: TurnMetadata
) {
  const proof = input.withheld;
  if (!proof) return;
  const { tx } = ctx;
  const row = readStoredItem(tx, proof.messageId);
  const message = row && decodeStoredItem(writerOf(ctx, input), row);
  const held = outcomesInTurn({ tx, owner: input.owner }, turn.id);
  const gates = unconfirmed(tx, turn.id);
  if (
    input.owner.kind !== 'workspace' ||
    turn.startedAt !== null ||
    turn.threadId !== proof.threadId ||
    turn.agentId !== proof.agentId ||
    !isDeepStrictEqual(turn.triggerActor, proof.actor) ||
    proof.messageId !== workerInputId(turn.id) ||
    message?.type !== 'user-message' ||
    message.turnId !== turn.id ||
    message.threadId !== turn.threadId ||
    `sha256:${sha256CanonicalJson(message)}` !== proof.messageDigest ||
    !held ||
    gates.length === 0 ||
    gates.length !== held.outcomes.length ||
    outcomesDigest(held.outcomes) !== proof.outcomesDigest ||
    gates.some(
      (gate, i) =>
        gate.request_id !== held.outcomes[i]?.requestId ||
        gate.requester_kind !== 'worker' ||
        gate.agent_id !== turn.agentId ||
        gate.thread_id !== turn.threadId ||
        gate.delivery !== 'frozen' ||
        gate.delivery_turn_id !== turn.id ||
        gate.delivery_cause !== 'carried' ||
        gate.publication_turn_id === null
    )
  )
    throw historyIntegrityError('withheld-worker-outcomes');
  for (const gate of gates)
    recordDelivery(ctx, gate, {
      delivery: 'undelivered',
      deliveryTurnId: null,
      deliveryCause: null,
    });
}

/** A Worker Turn that runs now, with the most that it may use of its tool servers. */
export interface StartedWorkerTurn {
  readonly turn: TurnMetadata;
  readonly toolGrants: ToolGrants;
}

const CommittedConfigRefSchema = z
  .object({
    key: ConfigEntityKeySchema,
    revisionId: z.string().min(1),
    documentDigest: z.string().min(1),
  })
  .strict();

function parseOptionalAutomationConfigRefs(
  raw: unknown
): readonly CommittedConfigRevisionRef[] | undefined {
  if (raw === undefined) return undefined;
  const parsedRefs = parsed('configRefs', () => z.array(CommittedConfigRefSchema).parse(raw));
  const byKey = new Map<string, CommittedConfigRevisionRef>();
  for (const ref of parsedRefs) {
    const id = configEntityRefKey(ref.key);
    const existing = byKey.get(id);
    if (existing) {
      if (
        existing.revisionId !== ref.revisionId ||
        existing.documentDigest !== ref.documentDigest
      ) {
        refuse('invalid_request', 'config-refs-conflict');
      }
      continue;
    }
    byKey.set(id, ref);
  }
  return [...byKey.values()];
}

function hasTurnConfigRefsTable(tx: StorageReadTx): boolean {
  return (
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'turn_config_refs'`
    )?.ok === 1
  );
}

function wrapConfigWriteTx(tx: StorageWriteContext['tx']): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: (sql: string, ...params: unknown[]) => ({
      changes: tx.run(sql, ...params).changes,
    }),
  };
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
  readonly configRefs?: readonly CommittedConfigRevisionRef[] | undefined;
}

function readCommittedAutomationOccurrence(
  tx: StorageReadTx,
  workspaceId: string,
  queueEntryId: string
): ReturnType<typeof readRecurringOccurrence> | null {
  const row = tx.get<{ readonly schemaVersion: number; readonly record_json: string }>(
    `SELECT schema_version AS schemaVersion, record_json
     FROM recurring_occurrences
     WHERE queue_entry_id = ?`,
    queueEntryId
  );
  if (!row) return null;
  const parsedOcc = readRetainedV1(row, () => readRecurringOccurrence(row.record_json));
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
  readonly knowledgeTrace?: StoredKnowledgeTrace | undefined;
  readonly knowledgeMaintenance?: StoredKnowledgeMaintenance | undefined;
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
  'transcript',
  'sandboxReleased',
  'packageSnapshotId',
  'launchId',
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
      const { facts, replaces } = payload as Partial<UpdateThreadInput>;
      onlyFields(facts, ['name', 'updatedAt']);
      return {
        ...parseWriteRequest(payload, ['threadId', 'facts', 'replaces']),
        threadId: text(payload, 'threadId'),
        facts: facts ?? {},
        replaces: replaces == null ? null : text(payload, 'replaces'),
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as Thread,
    answer: {
      requested: (_ctx: StorageReadContext, input: { readonly threadId: string }) => input.threadId,
      key: (thread: Thread) => thread.id,
    },
    handler: (ctx: StorageWriteContext, input: UpdateThreadInput): Thread => {
      const row = requireVisibleThread(ctx, input, input.threadId);
      const { name, status } = row.thread;
      if (input.replaces !== null && (name !== input.replaces || status !== 'active'))
        return row.thread;
      return updateThread(writerOf(ctx, input), row, input.facts);
    },
  },
  turnCreate: {
    ...shared,
    op: 'history.turn.create',
    lifecycleObjects: ['Turn', 'Agent'],
    effects: (ctx: StorageReadContext, input: CreateTurnInput): LifecycleEffect[] => {
      const existing = readTurnRow(ctx.tx, input.owner, input.turn.id);
      const subjectKey = { id: input.turn.id };
      return existing
        ? [{ object: 'Turn', subjectKey, endsIn: [existing.state], optional: true }]
        : [
            { object: 'Turn', subjectKey, endsIn: [input.start ? 'Running' : 'Queued'] },
            ...(input.start ? claimEffects(ctx.tx, input.turn, ctx.generation) : []),
          ];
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
    lifecycleObjects: ['Turn', 'Agent'],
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
        : [
            ...reopenArchiveStoppedChatAgentEffects(
              {
                tx: ctx.tx,
                coreTx: ctx.coreTx,
                generation: ctx.generation,
                owner: input.owner,
                contentRoot: input.contentRoot,
              },
              occurrence.snapshot.threadId
            ),
            { object: 'Turn', subjectKey, endsIn: ['Queued'] },
          ];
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
        'configRefs',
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
      const configRefs = parseOptionalAutomationConfigRefs(raw.configRefs);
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
        ...(configRefs !== undefined ? { configRefs } : {}),
      };
    },
    authorize: (_ctx: unknown, input: CreateAutomationTurnInput) => authorizeCore(input),
    validateOutput: (value: unknown) => value as TurnMetadata,
    answer: turnAnswer,
    handler: (ctx: StorageWriteContext, input: CreateAutomationTurnInput): void => {
      const { workspaceId } = input.owner;
      const occurrence = readCommittedAutomationOccurrence(ctx.tx, workspaceId, input.queueEntryId);
      if (!occurrence) refuse('not_found', 'automation-occurrence');
      const lookup = readSchedulerAdmissionForOccurrenceInTx(ctx.coreTx!, {
        queueEntryId: occurrence.queueEntryId,
        turnId: occurrence.turnId,
      });
      const reservation = lookup.kind === 'one' ? lookup.entry : null;
      const reservationAmbiguous = lookup.kind === 'ambiguous';
      const existing = readTurnRow(ctx.tx, input.owner, occurrence.turnId);
      const decision = decideOccurrenceAdmission({
        occurrence,
        reservation,
        reservationAmbiguous,
        turn: existing?.turn ?? null,
      });
      if (
        !reservation ||
        reservationAmbiguous ||
        occurrence.generation !== input.generation ||
        occurrence.turnId !== input.turnId ||
        occurrence.snapshot.threadId !== input.threadId ||
        (input.requestId !== null && input.requestId !== occurrence.requestId) ||
        !isDeepStrictEqual(occurrence.snapshot.actor, input.triggerActor) ||
        occurrence.initiatedBy !== occurrence.snapshot.actor.responsibleUserId ||
        (occurrence.snapshot.agentId !== undefined &&
          occurrence.snapshot.agentId !== input.agentId) ||
        (occurrence.snapshot.profileId ?? null) !== input.agentProfileId ||
        reservation.requestedAgentId !== input.agentId ||
        (reservation.reasoningEffort ?? undefined) !== input.reasoningEffort
      ) {
        refuseHistoryConflict('automation-occurrence-mismatch');
      }
      const resolvedAgentId = occurrence.snapshot.agentId ?? input.agentId;
      const resolvedProfileId = occurrence.snapshot.profileId ?? null;
      if (existing) {
        if (decision.kind !== 'accepted') {
          refuseHistoryConflict('automation-occurrence-contradiction');
        }
        if (input.configRefs !== undefined && hasTurnConfigRefsTable(ctx.tx)) {
          recordTurnConfigRefsInTx(wrapConfigWriteTx(ctx.tx), occurrence.turnId, input.configRefs);
        }
        // Existing matched rows with a missing decision use Execution's identical guard.
        recordOccurrenceAcceptanceInTx(ctx.tx, ctx.coreTx!, {
          workspaceId,
          queueEntryId: input.queueEntryId,
          now: ctx.now,
        });
        return;
      }
      if (decision.kind !== 'undecided' || decision.state !== 'publish_turn') {
        refuseHistoryConflict('automation-occurrence-not-publishable');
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
      const writer = writerOf(ctx, input);
      reopenArchiveStoppedChatAgentInThread(writer, occurrence.snapshot.threadId);
      const delegatedBy = occurrenceDelegatedByInTx(ctx.tx, workspaceId, occurrence);
      createTurn(writer, thread, {
        turn: {
          id: occurrence.turnId,
          owner: input.owner,
          threadId: occurrence.snapshot.threadId,
          triggerActor: occurrence.snapshot.actor,
          ...(delegatedBy === undefined ? {} : { delegatedBy }),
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
      if (input.configRefs !== undefined && hasTurnConfigRefsTable(ctx.tx)) {
        recordTurnConfigRefsInTx(wrapConfigWriteTx(ctx.tx), occurrence.turnId, input.configRefs);
      }
      // Re-read the created Queued Turn and commit Execution's guarded acceptance in the same tx.
      recordOccurrenceAcceptanceInTx(ctx.tx, ctx.coreTx!, {
        workspaceId,
        queueEntryId: input.queueEntryId,
        now: ctx.now,
      });
    },
  },
  turnRecord: {
    ...shared,
    op: 'history.turn.record',
    lifecycleObjects: ['Turn', 'Agent', 'Item'],
    effects: (ctx: StorageReadContext, input: RecordTurnInput): LifecycleEffect[] => {
      const turn = readTurnRow(ctx.tx, input.owner, input.turnId);
      if (!turn) return [];
      const { knowledgeTrace: trace, knowledgeMaintenance } = input;
      return [
        {
          object: 'Turn',
          subjectKey: { id: input.turnId },
          endsIn: [input.start ? 'Running' : turn.state],
          // Received Items may also mark the Turn's source as external.
          optional:
            (!trace || namesKnowledgeTrace(turn, trace)) &&
            (!knowledgeMaintenance || hasKnowledgeMaintenance(turn, knowledgeMaintenance)) &&
            !changesTurnFacts(turn, input.facts) &&
            !(input.start && turn.state === 'Queued'),
        },
        ...(input.start && turn.state === 'Queued' && !turn.stored.agentScope
          ? claimEffects(ctx.tx, { ...turn.turn, ...input.facts }, ctx.generation)
          : []),
        ...itemEffects(ctx.tx, input.items),
      ];
    },
    validateInput: (payload: unknown): RecordTurnInput => {
      const input = payload as Partial<RecordTurnInput>;
      onlyFields(input.facts, TURN_FACTS);
      return {
        ...parseWriteRequest(payload, [
          'turnId',
          'start',
          'facts',
          'items',
          'knowledgeTrace',
          'knowledgeMaintenance',
        ]),
        turnId: text(payload, 'turnId'),
        start: input.start === true,
        facts: input.facts ?? {},
        items: parsed('items', () => (input.items ?? []).map(parseItem)),
        knowledgeTrace: parsed('knowledgeTrace', () =>
          StoredKnowledgeTraceV1Schema.optional().parse(input.knowledgeTrace)
        ),
        knowledgeMaintenance: parsed('knowledgeMaintenance', () =>
          StoredKnowledgeMaintenanceV1Schema.optional().parse(input.knowledgeMaintenance)
        ),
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
          (!input.knowledgeTrace || namesKnowledgeTrace(row, input.knowledgeTrace)) &&
          (!input.knowledgeMaintenance ||
            hasKnowledgeMaintenance(row, input.knowledgeMaintenance)) &&
          !changesTurnFacts(row, input.facts) &&
          input.items.every((item) => item.turnId === turn.id && isRecordedItem(ctx.tx, item));
        if (!repeated) refuseHistoryConflict('turn-ended');
        return;
      }
      updateTurnFacts(writer, turn.id, input.facts);
      if (input.start) startTurn(writer, turn.id);
      if (input.knowledgeTrace) addKnowledgeTrace(writer, turn.id, input.knowledgeTrace);
      if (input.knowledgeMaintenance)
        setKnowledgeMaintenance(writer, turn.id, input.knowledgeMaintenance);
      putItems(writer, turn.id, input.items);
    },
  },
  /**
   * Starts the queued Turn of a Worker. The same write reads which Tools of its tool servers are
   * accepted, so what an administrator accepts later reaches only a Turn that starts after it.
   */
  turnStartWorker: {
    ...shared,
    op: 'history.turn.start-worker',
    lifecycleObjects: ['Turn', 'Agent', 'Gate'],
    effects: (ctx: StorageReadContext, input: StartWorkerTurnInput): LifecycleEffect[] => {
      const turn = readTurnRow(ctx.tx, input.owner, input.turnId);
      if (!turn) return [];
      return [
        { object: 'Turn', subjectKey: { id: input.turnId }, endsIn: ['Running'] },
        ...(input.withheld ? unconfirmed(ctx.tx, input.turnId).map(decidedGateEffect) : []),
        ...(turn.stored.agentScope ? [] : claimEffects(ctx.tx, turn.turn, ctx.generation)),
      ];
    },
    validateInput: (payload: unknown): StartWorkerTurnInput => ({
      ...parseWriteRequest(payload, ['turnId', 'servers', 'withheld']),
      withheld: parsed('withheld', () =>
        WITHHELD_OUTCOMES.optional().parse((payload as { withheld?: unknown }).withheld)
      ),
      turnId: text(payload, 'turnId'),
      servers: parsed('servers', () =>
        SUPPLIED_SERVERS.parse((payload as { servers?: unknown }).servers)
      ),
    }),
    authorize: (_ctx: unknown, input: StartWorkerTurnInput) => authorizeCore(input),
    validateOutput: (value: unknown) => value as StartedWorkerTurn,
    answer: {
      requested: turnAnswer.requested,
      key: ({ turn }: StartedWorkerTurn) => turn.id,
      project: (tx: StorageReadTx, input: StartWorkerTurnInput): StartedWorkerTurn => ({
        turn: storedTurn(tx, input, input.turnId),
        toolGrants:
          input.owner.kind === 'workspace'
            ? readToolGrants(tx, input.owner.workspaceId, input.servers)
            : {},
      }),
    },
    handler: (ctx: StorageWriteContext, input: StartWorkerTurnInput): void => {
      const { turn, state } = requireVisibleTurn(ctx, input, input.turnId);
      // A second start would read what was accepted since the first one.
      if (state !== 'Queued') refuseHistoryConflict('turn-not-queued');
      releaseWithheldOutcomes(ctx, input, turn);
      startTurn(writerOf(ctx, input), turn.id);
    },
  },
  turnCancel: {
    ...shared,
    op: 'history.turn.cancel',
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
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
    whileArchiving: true,
    lifecycleObjects: ['Turn', 'Item', 'Gate', 'Agent'],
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
      if (ending.sandboxReleased !== undefined && typeof ending.sandboxReleased !== 'boolean') {
        refuse('invalid_request', 'sandbox-released');
      }
      if (ending.packageSnapshotId !== undefined) text(ending, 'packageSnapshotId');
      if (ending.launchId !== undefined && !LaunchIdSchema.safeParse(ending.launchId).success) {
        refuse('invalid_request', 'launch');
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
          ...(ending.transcript
            ? {
                transcript: parsed('transcript', () =>
                  WorkerTranscriptCheckSchema.parse(ending.transcript)
                ),
              }
            : {}),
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
