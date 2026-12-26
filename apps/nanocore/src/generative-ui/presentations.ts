import {
  allocateEntityId,
  deriveEntityId,
  type Item,
  PresentationIdSchema,
  RequestIdSchema,
  readRetainedV1,
  responsibleUserIdForActor,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  GENERATIVE_UI_NATIVE_CATALOG_ID,
  GENERATIVE_UI_PROTOCOL_VERSION,
  type GenerativePresentation,
  GenerativePresentationSchema,
  GenerativeUiActionSchema,
  type GenerativeUiItemSource,
  GenerativeUiSourceSchema,
  LightAppRecordSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { executionIdentity, sender } from '../generative-kernel/app-operations.js';
import { KernelCommandError } from '../generative-kernel/errors.js';
import { decodeStoredItem, type HistoryReader, readStoredItem } from '../history/history-events.js';
import { putItems } from '../history/history-items.js';
import { readThreadRow, readTurnRow } from '../history/history-records.js';
import { retainedItemState } from '../history/retained-work-items-v1.js';
import { contentMount } from '../storage/content-body.js';
import type { StorageWriteContext } from '../storage/core-write-operation-table.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { admitProducerMessages, assertExpandedSourceInstances } from './admit.js';

export function digestText(text: string) {
  return `sha256:${sha256Hex(text)}`;
}
export function readerFor(
  tx: StorageReadTx,
  workspaceId: string,
  dataRoot?: string
): HistoryReader {
  const owner = { kind: 'workspace' as const, workspaceId };
  return { tx, owner, contentRoot: dataRoot ? contentMount(dataRoot, owner).root : null };
}
function hidden(): never {
  throw new StorageOperationRefusalError('not_found', {
    owner: 'Light Apps',
    check: 'presentation',
    stage: 'load',
  });
}
export function visibleThread(reader: HistoryReader, caller: StorageCaller, threadId: string) {
  const thread = readThreadRow(reader.tx, reader.owner, threadId)?.thread;
  return thread && mayReadThreadRecord(thread, caller) ? thread : hidden();
}
function item(reader: HistoryReader, id: string) {
  const row = readStoredItem(reader.tx, id);
  return row ? decodeStoredItem(reader, row) : null;
}

/** An administrator may inspect private text but cannot widen its audience by publishing a card. */
export function itemText(
  reader: HistoryReader,
  caller: StorageCaller,
  destinationId: string,
  source: GenerativeUiItemSource
) {
  const value = item(reader, source.itemId);
  if (value?.status !== 'completed') hidden();
  const from = visibleThread(reader, caller, value.threadId);
  const to = visibleThread(reader, caller, destinationId);
  if (
    from.id !== to.id &&
    !(
      from.visibility === 'private' &&
      to.visibility === 'private' &&
      from.privateOwnerUserId &&
      from.privateOwnerUserId === to.privateOwnerUserId
    )
  )
    hidden();
  const text =
    value.type === 'assistant-message'
      ? value.text
      : value.type === 'tool-call'
        ? value.result
        : null;
  if (typeof text !== 'string' || digestText(text) !== source.contentDigest) hidden();
  return text;
}

type Reference = Extract<Item, { type: 'generative-ui-reference' }>;
function matches(reference: Item | null, p: GenerativePresentation) {
  return (
    reference?.type === 'generative-ui-reference' &&
    reference.status === 'completed' &&
    reference.id === p.itemId &&
    reference.presentationId === p.id &&
    reference.threadId === p.threadId &&
    reference.turnId === p.turnId &&
    reference.title === p.title &&
    reference.fallbackText === p.fallbackText
  );
}

/** Read only retained content. A live Kernel refresh has a separate app admission. */
function retained(reader: HistoryReader, presentationId: string) {
  if (reader.owner.kind !== 'workspace') hidden();
  const row = reader.tx.get<Record<string, unknown>>(
    'SELECT * FROM generative_presentations WHERE workspace_id=? AND presentation_id=?',
    reader.owner.workspaceId,
    presentationId
  );
  if (!row) hidden();
  return readKeptPresentation(row);
}

/** Reads one kept presentation from its row. */
export function readKeptPresentation(row: Record<string, unknown>) {
  readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
  const body = GenerativePresentationSchema.parse({
    id: row.presentation_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    itemId: row.item_id,
    createdAt: row.created_at,
    actor: JSON.parse(String(row.actor_json)),
    requestId: row.request_id,
    originRequestId: row.origin_request_id,
    semanticInputHash: row.semantic_input_hash,
    title: row.title,
    fallbackText: row.fallback_text,
    protocolVersion: row.protocol_version,
    catalogId: row.catalog_id,
    messages: JSON.parse(String(row.messages_json)),
    contentDigest: row.content_digest,
    source: JSON.parse(String(row.source_json)),
    actions: JSON.parse(String(row.actions_json)),
    observedAt: row.observed_at,
    publication: 'published',
  });
  if (digestText(JSON.stringify(body.messages)) !== body.contentDigest)
    throw new StorageOperationRefusalError('recovery_required');
  return body;
}
export function readPresentation(
  reader: HistoryReader,
  caller: StorageCaller,
  presentationId: string
) {
  const body = retained(reader, presentationId);
  visibleThread(reader, caller, body.threadId);
  if (body.source.kind === 'item') itemText(reader, caller, body.threadId, body.source);
  const reference = item(reader, body.itemId);
  if (!reference) body.publication = 'unpublished';
  else if (!matches(reference, body)) body.publication = 'inconsistent';
  return body;
}

/** History has already admitted the Workspace reader. The exact reference must be visible in this snapshot. */
export function mayReadPresentation(
  reader: HistoryReader,
  caller: StorageCaller,
  reference: Reference
): boolean {
  try {
    const body = readPresentation(reader, caller, reference.presentationId);
    return body.publication === 'published' && matches(reference, body);
  } catch (error) {
    if (error instanceof StorageOperationRefusalError && error.code === 'not_found') return false;
    throw error;
  }
}

const key = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  presentationId: PresentationIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
});
type Key = z.output<typeof key>;
export const presentationReads = defineOwnerStorageOperations('Light Apps', {
  get: {
    kind: 'read',
    op: 'generative-ui.get',
    families: ['workspace'],
    validateInput: (payload: unknown) => key.parse(payload),
    bindSubject: (input: Key) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: Key) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => GenerativePresentationSchema.parse(value),
    handler: (ctx: StorageReadContext, input: Key) =>
      readPresentation(
        readerFor(ctx.tx, input.workspaceId, ctx.dataRoot),
        input.caller,
        input.presentationId
      ),
  },
});

const publication = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  sender,
  input: z.strictObject({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    requestId: RequestIdSchema,
    source: z.union([
      GenerativeUiSourceSchema,
      z.strictObject({
        kind: z.literal('answer'),
        text: z
          .string()
          .min(1)
          .max(2 * 1024 * 1024),
      }),
    ]),
    title: z.string().min(1).max(256),
    fallbackText: z.string().min(1).max(8192),
    messages: z.array(z.unknown()).length(2),
    actions: z.array(GenerativeUiActionSchema).max(8),
  }),
  records: z.array(LightAppRecordSchema).max(100).nullable(),
});
type Publication = z.output<typeof publication>;
function ids({ input }: Publication) {
  const key = ['generative-ui.publish', input.workspaceId, input.requestId];
  return {
    itemId: deriveEntityId('it', key),
    answerId: deriveEntityId('it', [...key, 'answer-source']),
  };
}
/** The person that a Turn works for may publish on it, and of all agents only the one that it runs. */
function maySend(
  { actor, agentId }: Publication['sender'],
  turnAgentId: string | null | undefined
): boolean {
  return (
    actor.kind === 'user' ||
    (actor.kind === 'agent' && [actor.id, agentId].every((id) => id === turnAgentId))
  );
}

function admit(ctx: StorageReadContext, request: Publication) {
  const { input, caller } = request;
  const decision = authorizeWorkspaceCaller(ctx, input.workspaceId, caller);
  if (!decision.allowed) return decision;
  const turn = readTurnRow(
    ctx.tx,
    { kind: 'workspace', workspaceId: input.workspaceId },
    input.turnId
  );
  if (
    !turn ||
    caller.kind !== 'user' ||
    responsibleUserIdForActor(turn.turn.triggerActor) !== caller.userId ||
    turn.turn.threadId !== input.threadId ||
    !maySend(request.sender, turn.turn.agentId)
  )
    throw new StorageOperationRefusalError('forbidden');
  return { allowed: true as const, grant: turn };
}
function publish(
  ctx: StorageWriteContext,
  request: Publication,
  turn: NonNullable<ReturnType<typeof readTurnRow>>
) {
  const { caller, input, records, sender } = request;
  const { workspaceId, threadId, turnId, requestId, title, fallbackText, actions } = input;
  const { itemId, answerId } = ids(request);
  const id = allocateEntityId('pres');
  const reader = readerFor(ctx.tx, workspaceId, ctx.dataRoot);
  const thread = visibleThread(reader, caller, threadId);
  if (
    thread.status !== 'active' ||
    turn.state !== 'Running' ||
    (sender.actor.kind === 'agent' && (sender.threadId !== threadId || sender.turnId !== turnId))
  )
    throw new StorageOperationRefusalError('forbidden');
  const now = ctx.now;
  const base = {
    owner: reader.owner,
    threadId,
    turnId,
    status: 'completed' as const,
    createdAt: now,
    completedAt: now,
    causationId: requestId,
  };
  const items: Item[] = [];
  const source: GenerativePresentation['source'] =
    input.source.kind === 'answer'
      ? { kind: 'item', itemId: answerId, contentDigest: digestText(input.source.text) }
      : input.source;
  let model:
    | { text: string }
    | { records: NonNullable<Publication['records']>; schemaRevision: number };
  if (input.source.kind === 'answer') {
    if (actions.length || records !== null)
      throw new StorageOperationRefusalError('invalid_request');
    model = { text: input.source.text };
    items.push({ ...base, id: answerId, type: 'assistant-message', text: input.source.text });
  } else if (input.source.kind === 'item') {
    if (records !== null) throw new StorageOperationRefusalError('invalid_request');
    model = { text: itemText(reader, caller, threadId, input.source) };
  } else {
    const { schemaRevision, collectionId } = input.source;
    if (
      !records ||
      records.some((r) => r.schemaRevision !== schemaRevision || r.collectionId !== collectionId)
    )
      throw new StorageOperationRefusalError('invalid_request');
    model = { records, schemaRevision };
  }
  const admitted = admitProducerMessages(input);
  assertExpandedSourceInstances(admitted.components, model);
  const messages = JSON.stringify([
    ...input.messages,
    {
      version: GENERATIVE_UI_PROTOCOL_VERSION,
      updateDataModel: { surfaceId: admitted.surfaceId, path: '/', value: model },
    },
  ]);
  if (Buffer.byteLength(messages) > 2 * 1024 * 1024)
    throw new StorageOperationRefusalError('limit_exceeded');
  items.push({
    ...base,
    id: itemId,
    type: 'generative-ui-reference',
    title,
    fallbackText,
    presentationId: id,
  });
  putItems({ ...reader, tx: ctx.tx, now, requestId }, turnId, items);
  ctx.tx.run(
    `INSERT INTO generative_presentations (workspace_id,presentation_id,thread_id,turn_id,item_id,created_at,actor_json,request_id,semantic_input_hash,title,fallback_text,protocol_version,catalog_id,messages_json,content_digest,source_json,actions_json,observed_at,schema_version)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
    workspaceId,
    id,
    threadId,
    turnId,
    itemId,
    now,
    JSON.stringify(sender.actor),
    requestId,
    digestText(JSON.stringify(input)),
    title,
    fallbackText,
    GENERATIVE_UI_PROTOCOL_VERSION,
    GENERATIVE_UI_NATIVE_CATALOG_ID,
    messages,
    digestText(messages),
    JSON.stringify(source),
    JSON.stringify(actions),
    now
  );
  appendAuditEvent(
    ctx.tx,
    prepareAuditEvent({
      ...sender,
      workspaceId,
      itemId,
      requestId,
      category: 'command',
      action: 'generative-ui.publish',
      resource: `presentation:${id}`,
      outcome: 'succeeded',
      summary: 'Published a presentation.',
      now: new Date(now),
    })
  );
  if (readPresentation(reader, caller, id).publication !== 'published')
    throw new StorageOperationRefusalError('recovery_required');
}

function storedId(tx: StorageReadTx, request: Publication) {
  const { input } = request;
  const row = tx.get<{ id: string }>(
    'SELECT presentation_id AS id FROM generative_presentations WHERE workspace_id=? AND request_id=? AND item_id=? AND thread_id=? AND turn_id=?',
    input.workspaceId,
    input.requestId,
    ids(request).itemId,
    input.threadId,
    input.turnId
  );
  if (!row) throw new StorageOperationRefusalError('recovery_required');
  return row.id;
}

/** The receipt locates the reference Item. Only the stored publication assigns a presentation ID. */
export const presentationWrites = defineOwnerStorageOperations('History', {
  publish: {
    kind: 'write',
    op: 'generative-ui.publish',
    families: ['workspace'],
    lifecycleObjects: ['Item'],
    bindSubject: ({ input }: Publication) => `workspace:${input.workspaceId}`,
    validateInput: (value: unknown) => {
      const parsed = publication.safeParse(value);
      if (!parsed.success) throw new StorageOperationRefusalError('invalid_request');
      assertActorIsCaller(parsed.data.sender.actor, parsed.data.caller);
      return parsed.data;
    },
    authorize: admit,
    validateOutput: (value: unknown) => GenerativePresentationSchema.parse(value),
    effects: (_ctx: StorageReadContext, request: Publication) => {
      const { itemId, answerId } = ids(request);
      return (request.input.source.kind === 'answer' ? [answerId, itemId] : [itemId]).map((id) => ({
        object: 'Item' as const,
        subjectKey: { id },
        endsIn: [retainedItemState.completed],
      }));
    },
    answer: {
      requested: (_ctx: StorageReadContext, request: Publication) => ids(request).itemId,
      key: (result: GenerativePresentation) => result.itemId,
      project: (tx: StorageReadTx, request: Publication) =>
        retained(readerFor(tx, request.input.workspaceId), storedId(tx, request)),
    },
    receipt: {
      mode: 'required',
      commandName: 'generative-ui.publish',
      keyFromInput: (request: Publication) => ({
        requestId: request.input.requestId,
        scope: { workspaceId: request.input.workspaceId },
        semanticInput: { input: request.input, execution: executionIdentity(request.sender) },
        responseKind: 'presentation-reference',
        responseId: ids(request).itemId,
      }),
      authorizeReplay: (ctx: StorageReadContext, request: Publication) => {
        const decision = admit(ctx, request);
        if (
          decision.allowed &&
          readPresentation(
            readerFor(ctx.tx, request.input.workspaceId, ctx.dataRoot),
            request.caller,
            storedId(ctx.tx, request)
          ).publication !== 'published'
        )
          throw new StorageOperationRefusalError('recovery_required');
        return decision;
      },
      checkPriorEffectOnMiss: (tx: StorageReadTx, { input }: Publication) => {
        // One transaction publishes the presentation with everything that proves it.
        if (
          tx.get(
            'SELECT 1 FROM generative_presentations WHERE workspace_id=? AND request_id=?',
            input.workspaceId,
            input.requestId
          )
        )
          return 'key-used';

        return 'never-happened';
      },
    },
    handler: (
      ctx: StorageWriteContext,
      request: Publication,
      turn: NonNullable<ReturnType<typeof readTurnRow>>
    ) => {
      try {
        publish(ctx, request, turn);
      } catch (error) {
        if (error instanceof KernelCommandError)
          throw new StorageOperationRefusalError(
            error.code === 'limit_exceeded' ? 'limit_exceeded' : 'validation_failed',
            undefined,
            { cause: error }
          );
        throw error;
      }
    },
  },
});
