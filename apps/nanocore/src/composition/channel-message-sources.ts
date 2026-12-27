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

export interface VerifiedChannelMessageBody {
  readonly sourceId: string;
  readonly bodyText: string;
  readonly createdAt: string;
}

export interface ChannelMessageSourceReadResult {
  readonly items: readonly VerifiedChannelMessageBody[];
  readonly missingOrInvalid: readonly string[];
}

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
      ctx.tx.run(
        `INSERT INTO channel_message_sources (
           source_id, workspace_id, channel_id, binding_id, generation, content_digest, body_text, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           channel_id = excluded.channel_id,
           binding_id = excluded.binding_id,
           generation = excluded.generation,
           content_digest = excluded.content_digest,
           body_text = excluded.body_text,
           created_at = excluded.created_at`,
        input.sourceId,
        input.workspaceId,
        input.channelId,
        input.bindingId,
        input.generation,
        input.contentDigest,
        input.bodyText,
        ctx.now
      );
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
      const rows = ctx.tx.all<{
        readonly sourceId: string;
        readonly workspaceId: string;
        readonly channelId: string;
        readonly bindingId: string;
        readonly generation: number;
        readonly contentDigest: string;
        readonly bodyText: string;
        readonly createdAt: string;
      }>(
        `SELECT source_id AS sourceId, workspace_id AS workspaceId, channel_id AS channelId,
                binding_id AS bindingId, generation, content_digest AS contentDigest,
                body_text AS bodyText, created_at AS createdAt
         FROM channel_message_sources
         WHERE source_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(input.items.map(({ sourceId }) => sourceId))
      );
      const byId = new Map(rows.map((row) => [row.sourceId, row]));
      const items: VerifiedChannelMessageBody[] = [];
      const missingOrInvalid: string[] = [];
      for (const expected of input.items) {
        const row = byId.get(expected.sourceId);
        if (
          !row ||
          row.workspaceId !== input.workspaceId ||
          row.channelId !== input.channelId ||
          row.bindingId !== input.bindingId ||
          row.generation !== input.generation ||
          row.contentDigest !== expected.contentDigest ||
          `sha256:${sha256Hex(row.bodyText)}` !== expected.contentDigest
        ) {
          missingOrInvalid.push(expected.sourceId);
          continue;
        }
        items.push({
          sourceId: row.sourceId,
          bodyText: row.bodyText,
          createdAt: row.createdAt,
        });
      }
      return { items, missingOrInvalid };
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
    handler: (ctx: StorageWriteContext, input: DeletePayload): number => {
      const result = ctx.tx.run(
        `DELETE FROM channel_message_sources
         WHERE workspace_id = ? AND channel_id = ? AND binding_id = ?
           AND source_id IN (SELECT value FROM json_each(?))`,
        input.workspaceId,
        input.channelId,
        input.bindingId,
        JSON.stringify(input.sourceIds)
      );
      return result.changes;
    },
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
    handler: (ctx: StorageWriteContext, input: DeleteChannelPayload): number => {
      const result = ctx.tx.run(
        `DELETE FROM channel_message_sources WHERE workspace_id = ? AND channel_id = ?`,
        input.workspaceId,
        input.channelId
      );
      return result.changes;
    },
  },

  prune: {
    ...shared,
    kind: 'write',
    op: 'channels.message-source.prune',
    validateInput: (payload: unknown): PrunePayload => parseWithCaller(PruneInputSchema, payload),
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as number,
    handler: (ctx: StorageWriteContext, input: PrunePayload): number => {
      const generation = ctx.generation ?? 0;
      const result =
        input.keepSourceIds.length === 0
          ? ctx.tx.run(
              `DELETE FROM channel_message_sources WHERE workspace_id = ?`,
              input.workspaceId
            )
          : ctx.tx.run(
              `DELETE FROM channel_message_sources
               WHERE workspace_id = ?
                 AND (generation != ? OR source_id NOT IN (SELECT value FROM json_each(?)))`,
              input.workspaceId,
              generation,
              JSON.stringify(input.keepSourceIds)
            );
      return result.changes;
    },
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
