import type { WorkspaceRecords } from '../storage/workspace-copy.js';
import { capabilityCallFromRow, usageRecordFromRow } from './gateway-storage.js';

const calls: WorkspaceRecords = {
  name: 'usage history',
  // A tool list is read again from its server, so a kept one is never the only source.
  tables: ['capability_calls', 'usage_records', 'mcp_tool_schema_snapshots'],
  paths: [],
  verify: (copy) => {
    for (const row of copy.rows('capability_calls')) capabilityCallFromRow(row);
    for (const row of copy.rows('usage_records')) usageRecordFromRow(row);
  },
  exports: { rows: ['capability_calls', 'usage_records', 'mcp_tool_schema_snapshots'] },
};

export const gatewayCopy: readonly WorkspaceRecords[] = [calls];
