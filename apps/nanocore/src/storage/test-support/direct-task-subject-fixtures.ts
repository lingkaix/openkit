import { join } from 'node:path';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { workspaceGenerationPath } from '../fs-layout.js';

function workspaceDbFile(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

/**
 * Inserts two pre-gh-908 Workspace `permission_decisions` rows:
 * 1. A mediated `vault.binding-deliver@decide` row whose `subject.principal` was `{ kind: 'human' }` with `onBehalfOf: null`.
 * 2. A non-mediation `worker.tool-call` row whose `subject_summary_json` had the pre-gh-908 `{ responsibleUserId, agentId }` shape.
 */
export function insertLegacyPreGh908PermissionDecisions(
  dataRoot: string,
  workspaceId: string,
  input: {
    readonly mediatedDecisionId: string;
    readonly toolDecisionId: string;
    readonly userId: string;
    readonly agentId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly now?: string;
  }
): void {
  const db = new Database(workspaceDbFile(dataRoot, workspaceId));
  db.pragma('busy_timeout = 5000');
  const now = input.now ?? '2026-12-20T00:00:00.000Z';
  const digest = policyDigest({ legacy: 'pre-gh-908' });
  const mediation = {
    operation: 'vault.binding-deliver',
    stage: 'decide',
    proposalDigest: digest,
    authorizationRevision: digest,
    subject: {
      principal: { kind: 'human', id: input.userId },
      onBehalfOf: null,
      actor: { kind: 'user', id: input.userId },
      process: { workspaceId, threadId: input.threadId, turnId: input.turnId },
      credentialKind: 'worker-package',
      responsibleHumanId: input.userId,
    },
    role: 'final',
    kernel: { effect: 'allow', reason: 'granted' },
    invocations: [],
    consumedStatements: [],
  };
  try {
    const stmt = db.prepare(
      `INSERT INTO permission_decisions (
         schema_version, decision_id, owner_scope, workspace_id,
         policy_engine_version, policy_snapshot_id,
         subject_summary_json, action, resource_summary_json, context_summary_json,
         result, reason_code, enforcement_point, mediation_json,
         required_approval_kind, approval_id, audit_event_id, created_at
       ) VALUES (1, ?, 'workspace', ?, 'nanocore-workspace-role-policy:v1', ?, ?, ?, ?, ?, 'allow', ?, ?, ?, NULL, NULL, NULL, ?)`
    );
    stmt.run(
      input.mediatedDecisionId,
      workspaceId,
      digest,
      'null',
      'vault.use',
      JSON.stringify({ workspaceId }),
      JSON.stringify({ threadId: input.threadId, turnId: input.turnId }),
      'granted',
      'vault.binding-deliver@decide',
      JSON.stringify(mediation),
      now
    );
    stmt.run(
      input.toolDecisionId,
      workspaceId,
      digest,
      JSON.stringify({ responsibleUserId: input.userId, agentId: input.agentId }),
      'tool.use',
      JSON.stringify({ serverId: 'team-tool', toolName: 'echo' }),
      JSON.stringify({ threadId: input.threadId, turnId: input.turnId }),
      'workspace_role_allows_tool_use',
      'worker.tool-call',
      null,
      now
    );
  } finally {
    db.close();
  }
}

/**
 * Reads an existing Worker Tool `pending_requests` row and confirms its stored pre-gh-908 form
 * (no `proposalDigest` field inside `authorization_context_json`).
 */
export function readStoredPendingRequestRow(
  dataRoot: string,
  workspaceId: string,
  requestId: string
): {
  readonly state: string;
  readonly requesterKind: string;
  readonly serverId: string | null;
  readonly authorizationContextJson: string | null;
} {
  const db = new Database(workspaceDbFile(dataRoot, workspaceId));
  db.pragma('busy_timeout = 5000');
  try {
    const row = db
      .prepare(
        `SELECT state, requester_kind AS requesterKind, server_id AS serverId, authorization_context_json AS authorizationContextJson
         FROM pending_requests WHERE request_id = ?`
      )
      .get(requestId) as
      | {
          readonly state: string;
          readonly requesterKind: string;
          readonly serverId: string | null;
          readonly authorizationContextJson: string | null;
        }
      | undefined;
    if (!row) throw new Error(`Missing pending_requests row ${requestId}`);
    return row;
  } finally {
    db.close();
  }
}
