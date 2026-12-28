import { WORKSPACE_RESOURCE_POLICY_FEATURE } from '@openkit/config-schema';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { WorkspaceCopy, WorkspaceRecords } from '../storage/workspace-copy.js';
import {
  listPolicyRevisionsInTx,
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  WORKSPACE_POLICY_REVISION_TABLES,
} from './policy-revision-sql.js';
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from './retained-records-v1.js';

function copyAsReadTx(copy: WorkspaceCopy): StorageReadTx {
  return copy.tx as unknown as StorageReadTx;
}

/** Who was allowed or refused what, and what was done. */
export const decisions: WorkspaceRecords = {
  name: 'permission and audit history',
  tables: ['permission_decisions', 'audit_events'],
  paths: [],
  verify: (copy) => {
    for (const row of copy.rows('permission_decisions')) readPermissionDecisionRowV1(row);
    for (const row of copy.rows('audit_events')) readAuditEventRowV1(row);
  },
  exports: { rows: ['permission_decisions', 'audit_events'] },
};

/** Scoped Workspace Policy head and immutable normalized revision history (A-POL-33, A-POL-35). */
const policyRevisions: WorkspaceRecords = {
  name: 'workspace policy revisions',
  tables: [...WORKSPACE_POLICY_REVISION_TABLES],
  paths: [],
  verify: (copy) => {
    const scope = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
    const tx = copyAsReadTx(copy);
    // Reject any cross-scope row in policy_heads or policy_revisions before decoding.
    for (const row of copy.rows<{ readonly scope_kind: string; readonly scope_id: string }>(
      'policy_heads',
      'scope_kind, scope_id'
    )) {
      if (row.scope_kind !== 'workspace' || row.scope_id !== copy.workspaceId) {
        throw new Error('Workspace copy holds a policy_heads row for another scope.');
      }
    }
    for (const row of copy.rows<{ readonly scope_kind: string; readonly scope_id: string }>(
      'policy_revisions',
      'scope_kind, scope_id'
    )) {
      if (row.scope_kind !== 'workspace' || row.scope_id !== copy.workspaceId) {
        throw new Error('Workspace copy holds a policy_revisions row for another scope.');
      }
    }
    const headId = readPolicyHeadIdInTx(tx, scope);
    if (headId) {
      const head = readPolicyRevisionInTx(tx, scope, headId);
      if (!head) throw new Error('Workspace Policy head references a missing revision.');
    }
    // Verify every retained revision reconstructs completely and matches its content digest.
    let afterPublishedAt: string | undefined;
    let afterRevisionId: string | undefined;
    for (;;) {
      const page = listPolicyRevisionsInTx(tx, scope, {
        ...(afterPublishedAt ? { afterPublishedAt } : {}),
        ...(afterRevisionId ? { afterRevisionId } : {}),
        limit: 100,
      });
      if (!page.more || page.items.length === 0) break;
      const last = page.items.at(-1)!;
      afterPublishedAt = last.publishedAt;
      afterRevisionId = last.revisionId;
    }
  },
  exports: {
    written: [...WORKSPACE_POLICY_REVISION_TABLES],
    write: async (copy, out) => {
      const scope = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
      const tx = copyAsReadTx(copy);
      const headId = readPolicyHeadIdInTx(tx, scope);
      const allRevisions = [];
      let afterPublishedAt: string | undefined;
      let afterRevisionId: string | undefined;
      for (;;) {
        const page = listPolicyRevisionsInTx(tx, scope, {
          ...(afterPublishedAt ? { afterPublishedAt } : {}),
          ...(afterRevisionId ? { afterRevisionId } : {}),
          limit: 100,
        });
        allRevisions.push(...page.items);
        if (!page.more || page.items.length === 0) break;
        const last = page.items.at(-1)!;
        afterPublishedAt = last.publishedAt;
        afterRevisionId = last.revisionId;
      }
      await out.json('records/workspace-policy-revisions.json', {
        schemaVersion: 1,
        workspaceId: copy.workspaceId,
        headRevisionId: headId,
        revisions: allRevisions,
      });
      const head = headId ? readPolicyRevisionInTx(tx, scope, headId) : null;
      if (head && head.document.statements.length > 0) {
        out.requires(WORKSPACE_RESOURCE_POLICY_FEATURE);
      }
    },
  },
};

export const policyCopy: readonly WorkspaceRecords[] = [decisions, policyRevisions];
