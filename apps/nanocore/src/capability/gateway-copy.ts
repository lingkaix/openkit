import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import {
  type CapabilityCallRow,
  capabilityCallFromRow,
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
  tables: ['capability_calls', 'usage_records', 'mcp_tool_schema_snapshots'],
  paths: [],
  restore: restoreGatewayHistory,
  verify: (copy) => {
    for (const row of copy.rows('capability_calls')) capabilityCallFromRow(row);
    for (const row of copy.rows('usage_records')) usageRecordFromRow(row);
  },
  exports: {
    rows: ['usage_records', 'mcp_tool_schema_snapshots'],
    written: ['capability_calls'],
    write: async (copy, out) => {
      function* projectedCalls() {
        for (const { copy_rowid: _position, ...row } of copy.rows<
          CapabilityCallRow & { readonly copy_rowid?: number }
        >('capability_calls')) {
          yield stripActionReceiptResultFromRow(row);
        }
      }
      await out.lines('records/tables/capability_calls.jsonl', projectedCalls());
    },
  },
};

export const gatewayCopy: readonly WorkspaceRecords[] = [calls];
