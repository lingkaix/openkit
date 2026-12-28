import type {
  WorkspaceCopy,
  WorkspaceExportWriter,
  WorkspaceRecords,
  WorkspaceRestore,
} from '../storage/workspace-copy.js';
import { copyPermissionDecisionRowInTx } from './policy-storage.js';
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from './retained-records-v1.js';
import {
  hasWorkPolicyTablesInTx,
  restorePolicyHistoryInTx,
  verifyWorkPolicyTablesInTx,
} from './work-policy-grants.js';

const WORK_POLICY_EXPORT_TABLES = [
  'work_policy_statements',
  'work_policy_statement_subjects',
  'work_policy_statement_actions',
  'work_policy_statement_resources',
  'work_policy_grant_closures',
  'policy_statement_uses',
] as const;

function restoreDecisions(restore: WorkspaceRestore): void {
  const { copy, replaced } = restore;
  if (!replaced) return;
  if (!replaced.isReadable(decisions.name)) {
    throw new Error(
      'Cannot prove continuity of replaced permission and audit history during restore.'
    );
  }
  restorePolicyHistoryInTx(copy.tx, replaced.tx, {
    mode: 'restore',
    copyDecisionRow: copyPermissionDecisionRowInTx,
  });
}

async function exportWorkPolicyTables(
  copy: WorkspaceCopy,
  out: WorkspaceExportWriter
): Promise<void> {
  if (!hasWorkPolicyTablesInTx(copy.tx)) return;
  for (const table of WORK_POLICY_EXPORT_TABLES) {
    const rows = function* () {
      for (const { copy_rowid: _position, ...row } of copy.rows<{
        readonly copy_rowid?: number;
      }>(table)) {
        yield row;
      }
    };
    await out.lines(`records/tables/${table}.jsonl`, rows());
  }
}

/** Who was allowed or refused what, and what was done. */
export const decisions: WorkspaceRecords = {
  name: 'permission and audit history',
  tables: [
    'permission_decisions',
    'audit_events',
    'work_policy_statements',
    'work_policy_statement_subjects',
    'work_policy_statement_actions',
    'work_policy_statement_resources',
    'scoped_policy_grants',
    'work_policy_grant_closures',
    'policy_statement_uses',
  ],
  paths: [],
  restore: restoreDecisions,
  verify: (copy) => {
    for (const row of copy.rows('permission_decisions')) readPermissionDecisionRowV1(row);
    for (const row of copy.rows('audit_events')) readAuditEventRowV1(row);
    if (hasWorkPolicyTablesInTx(copy.tx)) {
      verifyWorkPolicyTablesInTx(copy.tx);
    }
  },
  exports: {
    rows: ['permission_decisions', 'audit_events'],
    written: [...WORK_POLICY_EXPORT_TABLES],
    write: exportWorkPolicyTables,
    leftOut: {
      scoped_policy_grants:
        'Operational live grant keys are omitted from export; retained statements and closures hold history.',
    },
  },
};

export const policyCopy: readonly WorkspaceRecords[] = [decisions];
