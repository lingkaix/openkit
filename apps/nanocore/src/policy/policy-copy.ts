import { WORKSPACE_RESOURCE_POLICY_FEATURE } from '@openkit/config-schema';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type {
  WorkspaceCopy,
  WorkspaceExportWriter,
  WorkspaceRecords,
  WorkspaceRestore,
} from '../storage/workspace-copy.js';
import {
  listPolicyRevisionsInTx,
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  WORKSPACE_POLICY_REVISION_TABLES,
} from './policy-revision-sql.js';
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

/**
 * Explicit Policy narrowing proof supplied by the restore orchestrator when replaced Workspace
 * permission/audit history (or the whole replaced Workspace database) is unreadable.
 *
 * Connects S3 work-grant closure with C's `planPolicyRestoreNarrowing`: restore refuses before
 * swap unless the matching finite-loss Workspace narrowing plan was evaluated with zero
 * cross-scope blockers (S3 §4.5, SUP-DAMAGE-RESTORE-NARROW-1228 / 9000,
 * SUP-SCOPED-RESTORE-CORE-NARROW-1228 / dcd83e52).
 */
export interface PolicyHistoryRestoreNarrowingPlan {
  readonly finiteLossWorkspaceIds: readonly string[];
  readonly blockedCount: number;
  readonly systemActorId?: string | undefined;
}

/**
 * Extended `WorkspaceRestore` view read and populated by `decisions.restore` when replaced
 * Policy history is unreadable. Structurally compatible with `WorkspaceRestore`.
 */
export type WorkspaceRestoreWithPolicyNarrowing = WorkspaceRestore & {
  readonly policyRestoreNarrowing?: PolicyHistoryRestoreNarrowingPlan | undefined;
  closedWorkAllowGrantIds?: readonly string[] | undefined;
  workAllowClosureAuditEventId?: string | null | undefined;
};

/** Restores Workspace or Server Policy history in one transaction with Policy's decision-row copier bound. */
export function restorePolicyHistoryOnRestoreInTx(
  copyTx: StorageWriteTx,
  replacedTx: StorageReadTx | null,
  options: Omit<Parameters<typeof restorePolicyHistoryInTx>[2], 'copyDecisionRow'>
) {
  return restorePolicyHistoryInTx(copyTx, replacedTx, {
    ...options,
    copyDecisionRow: copyPermissionDecisionRowInTx,
  });
}

function restoreDecisions(restore: WorkspaceRestore): void {
  const { copy, replaced } = restore;
  if (replaced && replaced.isReadable(decisions.name)) {
    restorePolicyHistoryOnRestoreInTx(copy.tx, replaced.tx, {
      mode: 'restore',
    });
    return;
  }

  const extended = restore as WorkspaceRestoreWithPolicyNarrowing;
  const plan = extended.policyRestoreNarrowing;
  if (!plan) {
    throw new Error(
      'Cannot prove continuity of replaced permission and audit history during restore without a matching Policy narrowing plan.'
    );
  }
  if (!Number.isSafeInteger(plan.blockedCount) || plan.blockedCount !== 0) {
    throw new Error(
      'Cannot narrow replaced permission and audit history during restore while cross-scope Policy blockers remain.'
    );
  }
  if (!plan.finiteLossWorkspaceIds.includes(copy.workspaceId)) {
    throw new Error(
      'Cannot prove continuity of replaced permission and audit history during restore: narrowing plan does not cover the restored Workspace.'
    );
  }
  if (plan.systemActorId !== undefined && plan.systemActorId.trim().length === 0) {
    throw new Error(
      'Cannot close captured work allow grants during restore without a valid system actor id.'
    );
  }

  const result = restorePolicyHistoryOnRestoreInTx(copy.tx, null, {
    mode: 'restore',
    unknownContinuity: {
      cause: 'authority_lost',
      actor: {
        kind: 'system',
        id: plan.systemActorId ?? 'openkit-workspace-restore',
        responsibleUserId: restore.restoredBy.userId,
      },
      requestId: restore.restoredBy.requestId,
      now: restore.now,
      workspaceId: copy.workspaceId,
      standingFiniteNarrowing: {
        planned: true,
        blockedCount: 0,
      },
    },
  });
  extended.closedWorkAllowGrantIds = result.closedAllowGrantIds;
  extended.workAllowClosureAuditEventId = result.closureAuditEventId;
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

function copyAsReadTx(copy: WorkspaceCopy): StorageReadTx {
  return copy.tx as unknown as StorageReadTx;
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
