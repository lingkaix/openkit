import type { ActorRef, AuditEvent, DelegatedBy, Thread } from '@openkit/protocol';
import {
  ActorRefSchema,
  DelegatedBySchema,
  deriveEntityId,
  RequestIdSchema,
  validateDelegatedByRelationship,
} from '@openkit/protocol';
import { z } from 'zod';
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
import { assertActorIsCaller, mayReadThreadRecord } from '../storage/storage-caller.js';
import { DEFAULT_THREAD_SEGMENTATION } from '../storage/thread-segmentation.js';
import {
  closeOutRequests,
  closeoutEffects,
  closeoutTurnId,
  hasExecutingRequest,
  requestsToCloseOut,
} from './gate-closeout.js';
import type { HistoryWriter } from './history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  listPrivateConversationRows,
  readActiveTurnRow,
  readThreadRow,
  type ThreadRow,
} from './history-records.js';
import { createThread, updateThread } from './history-turns.js';

/** Who sent one command of a person in a Thread, for its receipt and its Audit record. */
export interface ThreadCommandRequest extends HistoryRequest {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly contentRoot: string;
  readonly requestId: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: DelegatedBy | undefined;
  readonly authentication: AuditEvent['authentication'] | null;
  /** Set when an outside agent sent the command. The Item that holds its words keeps this. */
  readonly ingress?: 'remote-mcp' | undefined;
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

type Command =
  | 'thread.create'
  | 'thread.update'
  | 'thread.archive'
  | 'thread.message-append'
  | 'conversation.submit'
  | 'turn.start'
  | 'task.start'
  | 'turn.interrupt';

/** Refuses a command with a code that a person can act on, and a check that tells an operator where. */
export function refuse(
  code:
    | 'invalid_request'
    | 'not_found'
    | 'thread_busy'
    | 'request_executing'
    | 'recovery_required'
    | 'shared_thread_required'
    | 'private_artifact'
    | 'idempotency_key_conflict'
    | 'steer_target_stale'
    | 'shared_conversation_required'
    | 'goal_task_not_allowed',
  check: string
): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'load' });
}

/** Reads one required text field. */
export function text(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : refuse('invalid_request', field);
}

/** A person starts and steers work, also through a program that uses a Token of that person. */
export const startsWork = ({ kind }: ActorRef): boolean =>
  kind === 'user' || kind === 'integration';

const CommandDelegationSchema = z
  .object({
    actor: ActorRefSchema,
    delegatedBy: DelegatedBySchema.optional(),
  })
  .superRefine((value, context) =>
    validateDelegatedByRelationship(value.actor, value.delegatedBy, context)
  );

/** Reads who sends a command, and refuses an actor other than the caller. */
export function parseCommand(payload: unknown): ThreadCommandRequest {
  const { owner, caller } = parseHistoryRequest(payload);
  if (owner.kind !== 'workspace') return refuse('invalid_request', 'owner');
  const { actor, delegatedBy, authentication, ingress } = payload as Partial<ThreadCommandRequest>;
  const parsed = CommandDelegationSchema.safeParse({ actor, delegatedBy });
  if (!parsed.success) return refuse('invalid_request', 'actor');
  assertActorIsCaller(parsed.data.actor, caller);
  // Audit keeps only a request id of this form, and an expired receipt is proved by Audit.
  const requestId = RequestIdSchema.safeParse((payload as Partial<ThreadCommandRequest>).requestId);
  if (!requestId.success) return refuse('invalid_request', 'request-id');
  return {
    owner,
    caller,
    contentRoot: text(payload, 'contentRoot'),
    requestId: requestId.data,
    actor: parsed.data.actor,
    ...(parsed.data.delegatedBy === undefined ? {} : { delegatedBy: parsed.data.delegatedBy }),
    authentication: authentication ?? null,
    ...(ingress === 'remote-mcp' ? { ingress } : {}),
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

/** A Thread that the caller may see; any other one is reported as missing. */
export function visibleThread(
  tx: StorageReadTx,
  input: HistoryRequest,
  threadId: string
): ThreadRow {
  const row = readThreadRow(tx, input.owner, threadId);
  return row && mayReadThreadRecord(row.thread, input.caller) ? row : refuse('not_found', 'thread');
}

export function writerOf(ctx: StorageWriteContext, input: ThreadCommandRequest): HistoryWriter {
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

/** Records that a command was carried out, on its Thread or on the Turn that it started. */
export function audit(
  ctx: StorageWriteContext,
  input: ThreadCommandRequest,
  command: Command,
  threadId: string,
  summary: string,
  turnId?: string
): void {
  appendAuditEvent(
    ctx.tx,
    prepareAuditEvent({
      workspaceId: input.owner.workspaceId,
      threadId,
      ...(turnId ? { turnId } : {}),
      requestId: input.requestId,
      actor: input.actor,
      ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
      ...(input.authentication ? { authentication: input.authentication } : {}),
      category: 'command',
      action: command,
      resource: turnId ? `turn:${turnId}` : `thread:${threadId}`,
      outcome: 'succeeded',
      summary,
      now: new Date(ctx.now),
    })
  );
}

/**
 * Whether the Audit record of a request proves that its command was carried out. Making the change
 * again could undo a later change of another person. A command on a Turn belongs to its Turn and its
 * person, because two people can use the same request id.
 */
export function isCommandRecorded(
  tx: StorageReadTx,
  command: Command,
  input: ThreadCommandRequest,
  threadId: string,
  turnId?: string
): boolean {
  const earlier = tx.get(
    `SELECT 1 FROM audit_events WHERE request_id = ? AND action = ? AND thread_id = ?
     ${turnId ? "AND turn_id = ? AND json_extract(actor_json, '$.id') = ?" : ''} LIMIT 1`,
    input.requestId,
    command,
    threadId,
    ...(turnId ? [turnId, input.actor.id] : [])
  );
  return earlier !== undefined;
}

/** Reads the exact pending requests that archiving a Thread closes out, and A-PRT-70 block facts. */
export function readThreadArchiveCloseout(
  tx: StorageReadTx,
  owner: ThreadCommandRequest['owner'],
  threadId: string
): {
  readonly executing: boolean;
  readonly busy: boolean;
  readonly closed: ReturnType<typeof requestsToCloseOut>;
} {
  const executing = hasExecutingRequest(tx, threadId);
  const closed = requestsToCloseOut(tx, threadId);
  const busy = closed.length > 0 && readActiveTurnRow(tx, owner, threadId) !== null;
  return { executing, busy, closed };
}

/** What the archive of a Thread closes out, or why it cannot be archived now (`A-PRT-70`). */
function planCloseout(tx: StorageReadTx, input: ChangeThreadInput) {
  const { executing, busy, closed } = readThreadArchiveCloseout(tx, input.owner, input.threadId);
  if (executing) refuse('request_executing', 'claimed-request');
  // The Turn may still need its answers, and a person can stop it first.
  if (busy) refuse('thread_busy', 'open-request');
  return {
    closed,
    turnId: closeoutTurnId({
      workspaceId: input.owner.workspaceId,
      threadId: input.threadId,
      requestId: input.requestId,
    }),
  };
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
      const { closed, turnId } = planCloseout(ctx.tx, input);
      return closeoutEffects({ tx: ctx.tx, owner: input.owner }, closed, turnId);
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
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: ChangeThreadInput) => {
        if (!isCommandRecorded(tx, command, input, input.threadId)) return 'never-happened';
        // An archive has no other input. The record of an update does not tell what it changed.
        return command === 'thread.archive' && input.name === undefined
          ? { repeats: input.threadId }
          : 'key-used';
      },
    },
    handler: (ctx: StorageWriteContext, input: ChangeThreadInput): void => {
      const writer = writerOf(ctx, input);
      const thread = visibleThread(ctx.tx, input, input.threadId);
      if (archives(input)) {
        const { closed, turnId } = planCloseout(ctx.tx, input);
        closeOutRequests(writer, thread, closed, { turnId, actor: input.actor });
      }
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
          // The Thread can have another name by now, so nothing tells what the request asked for.
          return 'key-used';

        return 'never-happened';
      },
    },
    handler: (ctx: StorageWriteContext, input: OpenThreadInput): void => {
      const id = openedThreadId(input);
      if (readThreadRow(ctx.tx, input.owner, id)) return;
      if (
        input.visibility === 'private' &&
        listPrivateConversationRows(ctx.tx, input.owner, input.userId).length > 0
      ) {
        // An existing private conversation hidden by Policy still owns this person's slot; never open a second one.
        refuse('not_found', 'thread');
      }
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
