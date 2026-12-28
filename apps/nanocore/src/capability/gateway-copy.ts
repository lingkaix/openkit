import type { WorkspaceRecords } from '../storage/workspace-copy.js';
import {
  type CapabilityCallRow,
  capabilityCallFromRow,
  stripActionReceiptResultFromRow,
  usageRecordFromRow,
} from './gateway-storage.js';

const calls: WorkspaceRecords = {
  name: 'usage history',
  // A tool list is read again from its server, so a kept one is never the only source.
  tables: ['capability_calls', 'usage_records', 'mcp_tool_schema_snapshots'],
  paths: [],
  verify: (copy) => {
    for (const row of copy.rows('capability_calls')) capabilityCallFromRow(row);
    for (const row of copy.rows('usage_records')) usageRecordFromRow(row);
  },
  exports: {
    rows: ['usage_records', 'mcp_tool_schema_snapshots'],
    written: ['capability_calls'],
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
    },
  },
};

export const gatewayCopy: readonly WorkspaceRecords[] = [calls];
