import type { WorkspaceRecords } from '../storage/workspace-copy.js';
import { type ResolvedAgentSetupRow, resolvedAgentSetupFromRow } from './setup-ledger-records.js';

const agentSetups: WorkspaceRecords = {
  name: 'Agent setups',
  tables: ['resolved_agent_setups'],
  paths: [],
  verify: (copy) => {
    for (const row of copy.rows<ResolvedAgentSetupRow>(
      'resolved_agent_setups',
      '*, schema_version AS schemaVersion'
    ))
      resolvedAgentSetupFromRow(row);
  },
  exports: { rows: ['resolved_agent_setups'] },
};

/** Resolved Agent setup records kept by a Workspace for backup, restore, and export. */
export const agentsCopy: readonly WorkspaceRecords[] = [agentSetups];
