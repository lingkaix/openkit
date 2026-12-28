import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import {
  type CapabilityCallRow,
  capabilityCallFromRow,
  hasCallRouteEntriesTableInTx,
  restoreGatewayHistoryInTx,
  stripActionReceiptResultFromRow,
  usageRecordFromRow,
} from './gateway-storage.js';

function restoreGatewayHistory(restore: WorkspaceRestore): void {
  const { copy, replaced } = restore;
  if (!replaced) return;
  if (!replaced.isReadable(calls.name)) {
    throw new Error('Cannot prove continuity of replaced capability call history during restore.');
  }
  restoreGatewayHistoryInTx(copy.tx, replaced.tx);
}

const calls: WorkspaceRecords = {
  name: 'usage history',
  // A tool list is read again from its server, so a kept one is never the only source.
  tables: ['capability_calls', 'usage_records', 'mcp_tool_schema_snapshots', 'call_route_entries'],
  paths: [],
  restore: restoreGatewayHistory,
  verify: (copy) => {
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
  },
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
