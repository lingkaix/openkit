import { sha256Hex } from '@openkit/protocol/digest';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';

export interface StageChannelMessageSourceRow {
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly channelId: string;
  readonly bindingId: string;
  readonly generation: number;
  readonly contentDigest: string;
  readonly bodyText: string;
  readonly createdAt: string;
}

export interface VerifiedChannelMessageBody {
  readonly sourceId: string;
  readonly bodyText: string;
  readonly createdAt: string;
}

export interface ChannelMessageSourceReadResult {
  readonly items: readonly VerifiedChannelMessageBody[];
  readonly missingOrInvalid: readonly string[];
}

/** Narrow portable SQLite copy handle used during backup scrubbing without importing a driver here. */
export interface PortableSqliteCopyHandle {
  prepare(sql: string): { get(): unknown };
  exec(sql: string): unknown;
}

/** Single SQL writer for `channel_message_sources`. */
export function stageChannelMessageSourceInTx(
  tx: StorageWriteTx,
  input: StageChannelMessageSourceRow
): void {
  tx.run(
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
    input.createdAt
  );
}

export function readChannelMessageSourcesInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly bindingId: string;
    readonly generation: number;
    readonly items: readonly { readonly sourceId: string; readonly contentDigest: string }[];
  }
): ChannelMessageSourceReadResult {
  const rows = tx.all<{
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
}

export function deleteChannelMessageSourcesInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly bindingId: string;
    readonly sourceIds: readonly string[];
  }
): number {
  const result = tx.run(
    `DELETE FROM channel_message_sources
     WHERE workspace_id = ? AND channel_id = ? AND binding_id = ?
       AND source_id IN (SELECT value FROM json_each(?))`,
    input.workspaceId,
    input.channelId,
    input.bindingId,
    JSON.stringify(input.sourceIds)
  );
  return result.changes;
}

export function deleteChannelMessageSourcesForPairInTx(
  tx: StorageWriteTx,
  input: { readonly workspaceId: string; readonly channelId: string }
): number {
  const result = tx.run(
    `DELETE FROM channel_message_sources WHERE workspace_id = ? AND channel_id = ?`,
    input.workspaceId,
    input.channelId
  );
  return result.changes;
}

export function pruneChannelMessageSourcesInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly generation: number;
    readonly keepSourceIds: readonly string[];
  }
): number {
  const result =
    input.keepSourceIds.length === 0
      ? tx.run(`DELETE FROM channel_message_sources WHERE workspace_id = ?`, input.workspaceId)
      : tx.run(
          `DELETE FROM channel_message_sources
           WHERE workspace_id = ?
             AND (generation != ? OR source_id NOT IN (SELECT value FROM json_each(?)))`,
          input.workspaceId,
          input.generation,
          JSON.stringify(input.keepSourceIds)
        );
  return result.changes;
}

/** Clears every temporary Channel message text row during Workspace restore (A-STO-123). */
export function deleteAllChannelMessageSourcesInTx(tx: StorageWriteTx): void {
  tx.run('DELETE FROM channel_message_sources');
}

/** Checks whether a backup or export SQLite copy contains any temporary Channel message text rows. */
export function hasTransientChannelMessageSources(copy: PortableSqliteCopyHandle): boolean {
  const hasTable = copy
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_message_sources'"
    )
    .get();
  if (!hasTable) return false;
  return Boolean(copy.prepare('SELECT 1 FROM channel_message_sources LIMIT 1').get());
}

/** Removes all temporary Channel message text rows inside a backup copy scrub transaction (A-STO-123). */
export function clearCopiedChannelMessageSources(copy: PortableSqliteCopyHandle): void {
  copy.exec('DELETE FROM channel_message_sources');
}
