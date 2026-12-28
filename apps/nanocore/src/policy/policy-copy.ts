import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from './retained-records-v1.js';
import { restorePolicyHistoryInTx } from './work-policy-grants.js';

function restoreDecisions(restore: WorkspaceRestore): void {
  const { copy, replaced } = restore;
  if (!replaced) return;
  if (!replaced.isReadable(decisions.name)) {
    throw new Error(
      'Cannot prove continuity of replaced permission and audit history during restore.'
    );
  }
  restorePolicyHistoryInTx(copy.tx, replaced.tx, { mode: 'restore' });
}

/** Who was allowed or refused what, and what was done. */
export const decisions: WorkspaceRecords = {
  name: 'permission and audit history',
  tables: ['permission_decisions', 'audit_events'],
  paths: [],
  restore: restoreDecisions,
  verify: (copy) => {
    for (const row of copy.rows('permission_decisions')) readPermissionDecisionRowV1(row);
    for (const row of copy.rows('audit_events')) readAuditEventRowV1(row);
  },
  exports: { rows: ['permission_decisions', 'audit_events'] },
};

export const policyCopy: readonly WorkspaceRecords[] = [decisions];
