import type { ActorRef, AuditEvent, Thread } from '@openkit/protocol';
import { ActorRefSchema, deriveEntityId, RequestIdSchema } from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  defineOwnerStorageOperations,
  type ReceiptDescriptor,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { TurnState } from '../storage/retained-work-metadata-v1.js';
import { assertActorIsCaller, mayReadThreadRecord } from '../storage/storage-caller.js';
import { DEFAULT_THREAD_SEGMENTATION } from '../storage/thread-segmentation.js';
import { endPendingGatesOfTurn, pendingGateEffects } from './gate-records.js';
import type { HistoryWriter } from './history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { readActiveTurnRow, readThreadRow, type ThreadRow } from './history-records.js';
import {
  createThread,
  endTurn,
  endTurnEffects,
  isEndedTurn,
  updateThread,
} from './history-turns.js';

/** Who sent one Thread command, for its receipt and its Audit record. */
interface ThreadCommandRequest extends HistoryRequest {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly contentRoot: string;
  readonly requestId: string;
  readonly actor: ActorRef;
  readonly authentication: AuditEvent['authentication'] | null;
}

/** Opens a shared Thread, or the one continuing private conversation of a person. */
export interface OpenThreadInput extends ThreadCommandRequest {
  readonly userId: string;
  readonly name: string;
  readonly visibility: 'private' | 'workspace';
  /** The private conversation that this person already has. */
  readonly conversationId: string | null;
}

/** Changes the name of a Thread, or whether it accepts new work. */
export interface ChangeThreadInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly name?: string | null | undefined;
  readonly status?: Thread['status'] | undefined;
}

type Command = 'thread.create' | 'thread.update' | 'thread.archive';

function refuse(
  code: 'invalid_request' | 'not_found' | 'thread_busy' | 'request_executing' | 'recovery_required',
  check: string
): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'load' });
}

function text(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : refuse('invalid_request', field);
}

function parseCommand(payload: unknown): ThreadCommandRequest {
  const { owner, caller } = parseHistoryRequest(payload);
  if (owner.kind !== 'workspace') return refuse('invalid_request', 'owner');
  const { actor, authentication } = payload as Partial<ThreadCommandRequest>;
  const parsedActor = ActorRefSchema.safeParse(actor);
  if (!parsedActor.success) return refuse('invalid_request', 'actor');
  assertActorIsCaller(parsedActor.data, caller);
  // Audit keeps only a request id of this form, and an expired receipt is proved by Audit.
  const requestId = RequestIdSchema.safeParse((payload as Partial<ThreadCommandRequest>).requestId);
  if (!requestId.success) return refuse('invalid_request', 'request-id');
  return {
    owner,
    caller,
    contentRoot: text(payload, 'contentRoot'),
    requestId: requestId.data,
    actor: parsedActor.data,
    authentication: authentication ?? null,
  };
}

/**
 * The Thread that an open command names.
 *
 * A person has one private conversation in a Workspace, so its identity follows from the person and
 * two first requests at the same time cannot open two. A shared Thread is new for each request.
 */
function openedThreadId(input: OpenThreadInput): string {
  const { workspaceId } = input.owner;
  return input.visibility === 'private'
    ? (input.conversationId ??
        deriveEntityId('th', ['private-conversation', workspaceId, input.userId]))
    : deriveEntityId('th', ['thread.create', workspaceId, input.userId, input.requestId]);
}

function visibleThread(tx: StorageReadTx, input: HistoryRequest, threadId: string): ThreadRow {
  const row = readThreadRow(tx, input.owner, threadId);
  return row && mayReadThreadRecord(row.thread, input.caller) ? row : refuse('not_found', 'thread');
}

function writerOf(ctx: StorageWriteContext, input: ThreadCommandRequest): HistoryWriter {
  const { owner, contentRoot, requestId } = input;
  return { tx: ctx.tx, owner, contentRoot, requestId, now: ctx.now };
}

function audit(
  ctx: StorageWriteContext,
  input: ThreadCommandRequest,
  command: Command,
  threadId: string,
  summary: string
): void {
  appendAuditEvent(
    ctx.tx,
    prepareAuditEvent({
      workspaceId: input.owner.workspaceId,
      threadId,
      requestId: input.requestId,
      actor: input.actor,
      ...(input.authentication ? { authentication: input.authentication } : {}),
      category: 'command',
      action: command,
      resource: `thread:${threadId}`,
      outcome: 'succeeded',
      summary,
      now: new Date(ctx.now),
    })
  );
}

/**
 * Without a live receipt, an Audit record of the same request proves that the change was made
 * before. Making it again could undo a later change of another person.
 */
function refuseRepeatedCommand(
  tx: StorageReadTx,
  command: Command,
  input: ThreadCommandRequest,
  threadId: string
): void {
  const earlier = tx.get(
    'SELECT 1 FROM audit_events WHERE request_id = ? AND action = ? AND thread_id = ? LIMIT 1',
    input.requestId,
    command,
    threadId
  );
  if (earlier) refuse('recovery_required', 'expired-receipt');
}

/** What closing a Thread ends: the Turn that only waits for a person, with its requests. */
function waitingTurnId(tx: StorageReadTx, input: HistoryRequest, threadId: string): string | null {
  const turn = readActiveTurnRow(tx, input.owner, threadId);
  return turn?.state === 'Waiting' ? turn.turn.id : null;
}

/** Ended Turns of a Thread that left a request open. */
function endedTurnsWithRequests(tx: StorageReadTx, threadId: string): string[] {
  return tx
    .all<{ readonly id: string; readonly status: TurnState }>(
      `SELECT DISTINCT turn.id, turn.status FROM control_turns AS turn
       JOIN pending_requests AS request ON request.raising_turn_id = turn.id
       WHERE turn.thread_id = ? AND request.state = 'pending' ORDER BY turn.id`,
      threadId
    )
    .filter(({ status }) => isEndedTurn(status))
    .map(({ id }) => id);
}

/**
 * Ends the requests of a Thread that is archived, in the same transaction, so that nobody can decide
 * them later (`A-PRT-61`).
 *
 * A Turn that waits for such a request is cancelled with it. A Turn that still works keeps its
 * requests open, and an approved call that has no result yet is an effect; both refuse the archive
 * (`A-PRT-70`).
 */
function closeOut(writer: HistoryWriter, input: ChangeThreadInput): void {
  const { tx } = writer;
  const executing = tx.get(
    `SELECT 1 FROM pending_requests
     WHERE thread_id = ? AND claim = 'claimed' AND disposition IS NULL LIMIT 1`,
    input.threadId
  );
  if (executing) refuse('request_executing', 'claimed-request');
  const waiting = waitingTurnId(tx, input, input.threadId);
  const ended = endedTurnsWithRequests(tx, input.threadId);
  for (const turnId of waiting ? [waiting, ...ended] : ended) {
    endPendingGatesOfTurn(tx, {
      turnId,
      reason: 'thread-archived',
      endingActor: input.actor.kind === 'user' ? input.actor : { kind: 'system', id: 'archive' },
      now: writer.now,
    });
  }
  if (waiting) endTurn(writer, waiting, { outcome: 'cancelled' });
  const left = tx.get(
    `SELECT 1 FROM pending_requests WHERE thread_id = ? AND state = 'pending' LIMIT 1`,
    input.threadId
  );
  if (left) refuse('thread_busy', 'open-request');
}

function changeThread(command: 'thread.update' | 'thread.archive') {
  const archives = (input: ChangeThreadInput) => input.status === 'archived';
  return {
    kind: 'write' as const,
    op: `history.thread-command.${command === 'thread.update' ? 'update' : 'archive'}` as const,
    families: ['workspace'] as const,
    lifecycleObjects: ['Turn', 'Item', 'Gate'] as const,
    bindSubject: (input: ChangeThreadInput) => historyDbKey(input.owner),
    effects: (ctx: StorageReadContext, input: ChangeThreadInput): LifecycleEffect[] => {
      if (!archives(input)) return [];
      const waiting = waitingTurnId(ctx.tx, input, input.threadId);
      return [
        ...(waiting
          ? endTurnEffects({ ...input, tx: ctx.tx }, waiting, { outcome: 'cancelled' })
          : []),
        ...endedTurnsWithRequests(ctx.tx, input.threadId).flatMap((turnId) =>
          pendingGateEffects(ctx.tx, turnId)
        ),
      ];
    },
    validateInput: (payload: unknown): ChangeThreadInput => {
      const { name, status: given } = payload as Partial<ChangeThreadInput>;
      // The archive command itself says what it does; a payload cannot turn it into something else.
      const status = command === 'thread.archive' ? 'archived' : given;
      if (given !== undefined && given !== status) refuse('invalid_request', 'status');
      if (name != null && (typeof name !== 'string' || !name)) refuse('invalid_request', 'name');
      if (status !== undefined && status !== 'active' && status !== 'archived')
        refuse('invalid_request', 'status');
      return {
        ...parseCommand(payload),
        threadId: text(payload, 'threadId'),
        ...(name === undefined ? {} : { name }),
        ...(status === undefined ? {} : { status }),
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as Thread,
    answer: {
      requested: (_ctx: StorageReadContext, input: ChangeThreadInput) => input.threadId,
      key: (thread: Thread) => thread.id,
      project: (tx: StorageReadTx, input: ChangeThreadInput) =>
        visibleThread(tx, input, input.threadId).thread,
    },
    receipt: {
      mode: 'required' as const,
      commandName: command,
      keyFromInput: ({ requestId, owner, threadId, name, status }: ChangeThreadInput) => ({
        requestId,
        scope: { workspaceId: owner.workspaceId, threadId },
        semanticInput: {
          threadId,
          ...(name === undefined ? {} : { name }),
          ...(status === undefined ? {} : { status }),
        },
        responseKind: 'thread',
        responseId: threadId,
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: ChangeThreadInput) =>
        refuseRepeatedCommand(tx, command, input, input.threadId),
    },
    handler: (ctx: StorageWriteContext, input: ChangeThreadInput): void => {
      const writer = writerOf(ctx, input);
      visibleThread(ctx.tx, input, input.threadId);
      if (archives(input)) closeOut(writer, input);
      // The close-out can change the Thread record, so the update starts from the current one.
      updateThread(writer, visibleThread(ctx.tx, input, input.threadId), {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.status === undefined ? {} : { status: input.status }),
        updatedAt: ctx.now,
      });
      const summary = archives(input) ? 'Thread archived.' : 'Thread updated.';
      audit(ctx, input, command, input.threadId, summary);
    },
  };
}

/** The commands of a person on Threads. Each one stores its receipt and its Audit record itself. */
export const threadCommandOperations = defineOwnerStorageOperations('History', {
  open: {
    kind: 'write',
    op: 'history.thread-command.create',
    families: ['workspace'],
    bindSubject: (input: OpenThreadInput) => historyDbKey(input.owner),
    validateInput: (payload: unknown): OpenThreadInput => {
      const request = parseCommand(payload);
      const { visibility, conversationId } = payload as Partial<OpenThreadInput>;
      const userId = text(payload, 'userId');
      if (visibility !== 'private' && visibility !== 'workspace')
        return refuse('invalid_request', 'visibility');
      if (request.caller.kind === 'user' && request.caller.userId !== userId)
        return refuse('invalid_request', 'user');
      return {
        ...request,
        userId,
        name: text(payload, 'name'),
        visibility,
        conversationId: conversationId ?? null,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as Thread,
    answer: {
      requested: (_ctx: StorageReadContext, input: OpenThreadInput) => openedThreadId(input),
      key: (thread: Thread) => thread.id,
      project: (tx: StorageReadTx, input: OpenThreadInput) => {
        const { thread } = visibleThread(tx, input, openedThreadId(input));
        // An administrator can read a private conversation, and still never opens it as their own.
        return input.visibility === 'workspace' || thread.privateOwnerUserId === input.userId
          ? thread
          : refuse('not_found', 'thread-owner');
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'thread.create',
      keyFromInput: (input: OpenThreadInput): ReceiptDescriptor => ({
        requestId: input.requestId,
        scope: { actorId: input.userId, workspaceId: input.owner.workspaceId },
        semanticInput: { name: input.name, visibility: input.visibility },
        responseKind: 'thread',
        responseId: openedThreadId(input),
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: OpenThreadInput) => {
        // Opening the private conversation again is not a second effect.
        if (
          input.visibility === 'workspace' &&
          readThreadRow(tx, input.owner, openedThreadId(input))
        )
          refuse('recovery_required', 'expired-receipt');
      },
    },
    handler: (ctx: StorageWriteContext, input: OpenThreadInput): void => {
      const id = openedThreadId(input);
      if (readThreadRow(ctx.tx, input.owner, id)) return;
      createThread(writerOf(ctx, input), {
        id,
        owner: input.owner,
        name: input.name,
        preview: input.name,
        status: 'active',
        entryPath: 'conversation',
        threadSource: 'conversation',
        segment: 0,
        segmentation: DEFAULT_THREAD_SEGMENTATION,
        ...(input.visibility === 'private'
          ? { visibility: 'private', privateOwnerUserId: input.userId }
          : { visibility: 'workspace' }),
        createdAt: ctx.now,
        updatedAt: ctx.now,
      });
      audit(ctx, input, 'thread.create', id, 'Thread opened.');
    },
  },
  update: changeThread('thread.update'),
  archive: changeThread('thread.archive'),
});
