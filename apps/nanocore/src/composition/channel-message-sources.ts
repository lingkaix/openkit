import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { CORE_CALLER, parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import {
  type ChannelMessageSourceReadResult,
  deleteChannelMessageSourcesForPairInTx,
  deleteChannelMessageSourcesInTx,
  pruneChannelMessageSourcesInTx,
  readChannelMessageSourcesInTx,
  stageChannelMessageSourceInTx,
  type VerifiedChannelMessageBody,
} from './channel-message-sources-sql.js';

export type { ChannelMessageSourceReadResult, VerifiedChannelMessageBody };

const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const idSchema = z.string().min(1);

const StageInputSchema = z.strictObject({
  workspaceId: idSchema,
  sourceId: digestSchema,
  channelId: idSchema,
  bindingId: idSchema,
  generation: z.number().int().positive(),
  contentDigest: digestSchema,
  bodyText: z.string(),
});
type StagePayload = z.infer<typeof StageInputSchema> & { readonly caller: StorageCaller };

const ReadInputSchema = z.strictObject({
  workspaceId: idSchema,
  channelId: idSchema,
  bindingId: idSchema,
  generation: z.number().int().positive(),
  items: z
    .array(
      z.strictObject({
        sourceId: digestSchema,
        contentDigest: digestSchema,
      })
    )
    .min(1)
    .max(20),
});
type ReadPayload = z.infer<typeof ReadInputSchema> & { readonly caller: StorageCaller };

const DeleteInputSchema = z.strictObject({
  workspaceId: idSchema,
  channelId: idSchema,
  bindingId: idSchema,
  sourceIds: z.array(digestSchema).min(1).max(64),
});
type DeletePayload = z.infer<typeof DeleteInputSchema> & { readonly caller: StorageCaller };

const DeleteChannelInputSchema = z.strictObject({
  workspaceId: idSchema,
  channelId: idSchema,
});
type DeleteChannelPayload = z.infer<typeof DeleteChannelInputSchema> & {
  readonly caller: StorageCaller;
};

const PruneInputSchema = z.strictObject({
  workspaceId: idSchema,
  keepSourceIds: z.array(digestSchema),
});
type PrunePayload = z.infer<typeof PruneInputSchema> & { readonly caller: StorageCaller };

function parseWithCaller<TSchema extends z.ZodObject<z.ZodRawShape>>(
  schema: TSchema,
  payload: unknown
): z.infer<TSchema> & { readonly caller: StorageCaller } {
  const raw = (payload ?? {}) as Record<string, unknown>;
  const { caller, ...rest } = raw;
  const parsed = schema.safeParse(rest);
  if (!parsed.success) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Channels',
      check: 'channel-message-source',
      stage: 'validate',
    });
  }
  return { ...parsed.data, caller: parseStorageCaller(caller) };
}

function requireCoreCaller(
  _ctx: StorageReadContext,
  { caller }: { readonly caller: StorageCaller }
): StorageAuthorityDecision<null> {
  return caller.kind === 'core'
    ? { allowed: true, grant: null }
    : { allowed: false, refusal: 'forbidden' };
}

const shared = {
  families: ['workspace'] as const,
  bindSubject: ({ workspaceId }: { readonly workspaceId: string }) => `workspace:${workspaceId}`,
  authorize: requireCoreCaller,
};

/**
 * Off-Main storage operations for temporary pending desktop-agent Channel message text.
 *
 * Only the Channel history ledger decides delivery, charges, claims, acknowledgment and outcomes.
 * Every read verifies Workspace, Channel, binding, active DB generation and exact text digest.
 */
export const channelMessageSourceOperations = defineOwnerStorageOperations('Channels', {
  stage: {
    ...shared,
    kind: 'write',
    op: 'channels.message-source.stage',
    validateInput: (payload: unknown): StagePayload => parseWithCaller(StageInputSchema, payload),
    // The Channel history ledger owns receipt identity and idempotency; this row stages bytes only.
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as null,
    handler: (ctx: StorageWriteContext, input: StagePayload): null => {
      if (ctx.generation !== input.generation) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Channels',
          check: 'channel-message-source-generation',
          stage: 'write',
        });
      }
      if (`sha256:${sha256Hex(input.bodyText)}` !== input.contentDigest) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Channels',
          check: 'channel-message-source-digest',
          stage: 'write',
        });
      }
      stageChannelMessageSourceInTx(ctx.tx, { ...input, createdAt: ctx.now });
      return null;
    },
  },

  read: {
    ...shared,
    kind: 'read',
    op: 'channels.message-source.read',
    validateInput: (payload: unknown): ReadPayload => parseWithCaller(ReadInputSchema, payload),
    validateOutput: (value: unknown) => value as ChannelMessageSourceReadResult,
    handler: (ctx: StorageReadContext, input: ReadPayload): ChannelMessageSourceReadResult => {
      if (ctx.generation !== input.generation) {
        return {
          items: [],
          missingOrInvalid: input.items.map(({ sourceId }) => sourceId),
        };
      }
      return readChannelMessageSourcesInTx(ctx.tx, input);
    },
  },

  delete: {
    ...shared,
    kind: 'write',
    op: 'channels.message-source.delete',
    validateInput: (payload: unknown): DeletePayload => parseWithCaller(DeleteInputSchema, payload),
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as number,
    handler: (ctx: StorageWriteContext, input: DeletePayload): number =>
      deleteChannelMessageSourcesInTx(ctx.tx, input),
  },

  hasText: {
    ...shared,
    kind: 'read',
    op: 'channels.message-source.has-text',
    validateInput: (payload: unknown): DeleteChannelPayload =>
      parseWithCaller(DeleteChannelInputSchema, payload),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx: StorageReadContext, input: DeleteChannelPayload): boolean =>
      Boolean(
        ctx.tx.get(
          'SELECT 1 FROM channel_message_sources WHERE workspace_id = ? AND channel_id = ? LIMIT 1',
          input.workspaceId,
          input.channelId
        )
      ),
  },

  deleteChannel: {
    ...shared,
    kind: 'write',
    op: 'channels.message-source.delete-channel',
    validateInput: (payload: unknown): DeleteChannelPayload =>
      parseWithCaller(DeleteChannelInputSchema, payload),
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as number,
    handler: (ctx: StorageWriteContext, input: DeleteChannelPayload): number =>
      deleteChannelMessageSourcesForPairInTx(ctx.tx, input),
  },

  prune: {
    ...shared,
    kind: 'write',
    op: 'channels.message-source.prune',
    validateInput: (payload: unknown): PrunePayload => parseWithCaller(PruneInputSchema, payload),
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as number,
    handler: (ctx: StorageWriteContext, input: PrunePayload): number =>
      pruneChannelMessageSourcesInTx(ctx.tx, {
        workspaceId: input.workspaceId,
        generation: ctx.generation ?? 0,
        keepSourceIds: input.keepSourceIds,
      }),
  },
});

export async function stageChannelMessageSource(
  dataRoot: string,
  input: Omit<StagePayload, 'caller'>,
  signal?: AbortSignal
): Promise<void> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { signal });
  if (target.generation !== input.generation) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Channels',
      check: 'channel-message-source-generation',
      stage: 'write',
    });
  }
  await getCoreStorageClient(dataRoot).write(
    target,
    channelMessageSourceOperations.ops.stage,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

export async function readChannelMessageSources(
  dataRoot: string,
  input: Omit<ReadPayload, 'caller'>,
  signal?: AbortSignal
): Promise<ChannelMessageSourceReadResult> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  if (target.generation !== input.generation) {
    return {
      items: [],
      missingOrInvalid: input.items.map(({ sourceId }) => sourceId),
    };
  }
  return getCoreStorageClient(dataRoot).read(
    target,
    channelMessageSourceOperations.ops.read,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

export async function deleteChannelMessageSources(
  dataRoot: string,
  input: Omit<DeletePayload, 'caller'>,
  signal?: AbortSignal
): Promise<number> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { signal });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    channelMessageSourceOperations.ops.delete,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

export async function hasChannelMessageSourcesForPair(
  dataRoot: string,
  input: Omit<DeleteChannelPayload, 'caller'>,
  signal?: AbortSignal
): Promise<boolean> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    channelMessageSourceOperations.ops.hasText,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

export async function deleteChannelMessageSourcesForPair(
  dataRoot: string,
  input: Omit<DeleteChannelPayload, 'caller'>,
  signal?: AbortSignal
): Promise<number> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { signal });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    channelMessageSourceOperations.ops.deleteChannel,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

/** Removes settled, orphaned, or wrong-generation pending message rows across active Workspaces. */
export async function pruneChannelMessageSources(
  dataRoot: string,
  keepSourceIds: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  const targets = await activeWorkspaceTargets(dataRoot);
  const client = getCoreStorageClient(dataRoot);
  for (const target of targets) {
    const workspaceId = target.dbKey.slice('workspace:'.length);
    await client.write(
      target,
      channelMessageSourceOperations.ops.prune,
      { workspaceId, keepSourceIds: [...keepSourceIds], caller: CORE_CALLER },
      { signal }
    );
  }
}
