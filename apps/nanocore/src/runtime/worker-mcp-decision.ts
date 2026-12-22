import { type Item, ItemSchema } from '@openkit/protocol';
import type { WorkspaceDb } from '../storage/db.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';

/**
 * Resolves the `parentItemId` the decided MCP publication carried, from the AEP snapshot the call row names.
 */
export function decidedMcpParentItemId(
  workspaceDb: WorkspaceDb,
  workspaceId: string,
  row: { readonly launch_id: string | null; readonly package_snapshot_id: string | null }
):
  | { readonly kind: 'decided'; readonly parentItemId: string | null }
  | { readonly kind: 'no-snapshot-named' }
  | { readonly kind: 'snapshot-unreadable' } {
  if (!row.launch_id || !row.package_snapshot_id) {
    return { kind: 'no-snapshot-named' };
  }
  if (!isAddressableSnapshotLineage(row.launch_id, row.package_snapshot_id)) {
    return { kind: 'snapshot-unreadable' };
  }
  let snapshot: ReturnType<typeof findNamedAgentEnvironmentPackageSnapshot>;
  try {
    snapshot = findNamedAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      row.launch_id,
      row.package_snapshot_id
    );
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (
      error instanceof Error &&
      typeof failure.errno === 'number' &&
      ['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE'].includes(failure.code ?? '') &&
      ['lstat', 'open', 'read'].includes(failure.syscall ?? '')
    ) {
      return { kind: 'snapshot-unreadable' };
    }
    throw error;
  }
  return snapshot
    ? { kind: 'decided', parentItemId: snapshot.snapshot.scope.itemId ?? null }
    : { kind: 'snapshot-unreadable' };
}

function isAddressableSnapshotLineage(launchId: string, snapshotId: string): boolean {
  const addressable = (value: string): boolean =>
    value !== '.' && value !== '..' && !/[/\\\0]/.test(value);
  return addressable(launchId) && addressable(snapshotId);
}

/** Ledger fields that own the product-safe terminal MCP Item publication. */
export interface DecidedMcpPublicationRow {
  readonly schema_version: number;
  agent_id: string | null;
  launch_id: string | null;
  call_id: string;
  completed_at: string;
  error_code: string | null;
  item_id: string;
  package_snapshot_id: string | null;
  provider_ref: string;
  service_ref: string;
  started_at: string | null;
  status: string;
  thread_id: string;
  turn_id: string;
  workspace_id: string;
}

/**
 * Reconstructs ledger-owned metadata, preserving the existing canonical Item body when present.
 */
export function decidedMcpPublicationItem(
  workspaceId: string,
  row: DecidedMcpPublicationRow,
  parentItemId: string | null,
  body?: Pick<Extract<Item, { type: 'tool-call' }>, 'arguments' | 'result'>
): Item {
  return ItemSchema.parse({
    arguments: body?.arguments ?? null,
    causationId: row.call_id,
    completedAt: row.completed_at,
    createdAt: row.completed_at,
    durationMs: row.started_at
      ? Math.max(0, Date.parse(row.completed_at) - Date.parse(row.started_at))
      : 0,
    error: row.status === 'succeeded' ? null : row.error_code,
    id: row.item_id,
    ...(parentItemId ? { parentItemId } : {}),
    result: body?.result ?? null,
    server: row.provider_ref,
    status:
      row.status === 'succeeded' ? 'completed' : row.status === 'denied' ? 'declined' : 'failed',
    threadId: row.thread_id,
    tool: row.service_ref.slice('mcp-tool:'.length),
    turnId: row.turn_id,
    type: 'tool-call',
    owner: { kind: 'workspace', workspaceId },
  });
}
