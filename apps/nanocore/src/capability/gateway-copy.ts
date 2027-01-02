import type {
  WorkspaceCopy,
  WorkspaceRecords,
  WorkspaceRestore,
} from '../storage/workspace-copy.js';
import {
  type CapabilityCallRow,
  capabilityCallFromRow,
  hasCallRouteEntriesTableInTx,
  restoreGatewayHistoryInTx,
  stripActionReceiptResultFromRow,
  usageRecordFromRow,
} from './gateway-storage.js';

export { restoreGatewayHistoryInTx } from './gateway-storage.js';

/**
 * Explicit Gateway narrowing proof supplied by the restore orchestrator when replaced Workspace
 * capability call / usage history (or the whole replaced Workspace database) is unreadable.
 *
 * Connects S3 Gateway history handling with C's `planPolicyRestoreNarrowing`: restore refuses
 * before swap unless the matching write-loss Workspace narrowing plan was evaluated with zero
 * cross-scope blockers (S3 §4.5, SUP-DAMAGE-RESTORE-NARROW-1228 / 9000,
 * SUP-SCOPED-RESTORE-CORE-NARROW-1228 / dcd83e52).
 */
export interface GatewayHistoryRestoreNarrowingPlan {
  readonly writeLossWorkspaceIds: readonly string[];
  readonly blockedCount: number;
}

/**
 * Extended `WorkspaceRestore` view read by `calls.restore` when replaced Gateway history is
 * unreadable. Structurally compatible with `WorkspaceRestore`.
 */
export type WorkspaceRestoreWithGatewayNarrowing = WorkspaceRestore & {
  readonly gatewayRestoreNarrowing?: GatewayHistoryRestoreNarrowingPlan | undefined;
};

function verifyGatewayCopy(copy: WorkspaceCopy): void {
  for (const row of copy.rows('capability_calls')) capabilityCallFromRow(row);
  for (const row of copy.rows('usage_records')) usageRecordFromRow(row);
  if (hasCallRouteEntriesTableInTx(copy.tx)) {
    for (const row of copy.rows<{
      readonly call_id: string;
      readonly ordinal: number;
      readonly kind: string;
    }>('call_route_entries')) {
      if (
        typeof row.call_id !== 'string' ||
        typeof row.ordinal !== 'number' ||
        row.ordinal < 0 ||
        (row.kind !== 'attempt' && row.kind !== 'unavailable')
      ) {
        throw new Error('Invalid call_route_entries row.');
      }
    }
  }
}

function restoreGatewayHistory(restore: WorkspaceRestore): void {
  const { copy, replaced } = restore;
  if (replaced && replaced.isReadable(calls.name)) {
    restoreGatewayHistoryInTx(copy.tx, replaced.tx);
    return;
  }

  const plan = (restore as WorkspaceRestoreWithGatewayNarrowing).gatewayRestoreNarrowing;
  if (!plan) {
    throw new Error(
      'Cannot prove continuity of replaced capability call history during restore without a matching Gateway narrowing plan.'
    );
  }
  if (!Number.isSafeInteger(plan.blockedCount) || plan.blockedCount !== 0) {
    throw new Error(
      'Cannot narrow replaced capability call history during restore while cross-scope Policy blockers remain.'
    );
  }
  if (!plan.writeLossWorkspaceIds.includes(copy.workspaceId)) {
    throw new Error(
      'Cannot prove continuity of replaced capability call history during restore: narrowing plan does not cover the restored Workspace.'
    );
  }
  verifyGatewayCopy(copy);
}

const calls: WorkspaceRecords = {
  name: 'usage history',
  // A tool list is read again from its server, so a kept one is never the only source.
  tables: ['capability_calls', 'usage_records', 'mcp_tool_schema_snapshots', 'call_route_entries'],
  paths: [],
  restore: restoreGatewayHistory,
  verify: verifyGatewayCopy,
  exports: {
    rows: ['usage_records', 'mcp_tool_schema_snapshots'],
    written: ['capability_calls', 'call_route_entries'],
    write: async (copy, out) => {
      function* projectedCalls() {
        for (const {
          copy_rowid: _position,
          step_ordinal: _ordinal,
          invocation_input_hash: _inputHash,
          ...row
        } of copy.rows<CapabilityCallRow & { readonly copy_rowid?: number }>('capability_calls')) {
          yield stripActionReceiptResultFromRow(row);
        }
      }
      await out.lines('records/tables/capability_calls.jsonl', projectedCalls());
      if (hasCallRouteEntriesTableInTx(copy.tx)) {
        function* routeEntries() {
          for (const { copy_rowid: _position, ...row } of copy.rows<{
            readonly copy_rowid?: number;
          }>('call_route_entries')) {
            yield row;
          }
        }
        await out.lines('records/tables/call_route_entries.jsonl', routeEntries());
      }
    },
  },
};

export const gatewayCopy: readonly WorkspaceRecords[] = [calls];
