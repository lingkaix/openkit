import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { appendAuditEvent, prepareAuditEvent } from '../../audit-events.js';
import { openThread } from '../../history/thread-commands.js';
import { workspaceHistory } from '../../history/work-history.js';
import { ensureInitialPolicyRevisionInTx } from '../../policy/policy-revision-kind.js';
import {
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  writePublishedPolicyRevisionInTx,
} from '../../policy/policy-revision-sql.js';
import { recordProductPermissionDecisionInTx } from '../../policy/policy-storage.js';
import { archiveWorkspaceOffMain } from '../../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../../workspace/workspace-provisioning.js';
import { captureWorkspaceBackupOffMain } from '../../workspace/workspace-snapshot-service.js';
import { controlStoreFor } from '../control-store.js';
import { shutdownAllCoreStorageClients } from '../core-write-entry.js';
import { openCoreDb } from '../db.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from '../fs-layout.js';
import { applyNativeScopeMigrations } from '../migrate.js';
import { EMPTY_CLOSED_THREADS } from '../storage-caller.js';
import { seedRestoreActor } from './workspace-restore-actor.js';

export function publishFixtureWorkspacePolicy(
  ws: Database.Database,
  workspaceId: string,
  authorId: string,
  document: PolicyDocumentV1
) {
  const scope = { kind: 'workspace' as const, workspaceId };
  controlStoreFor(ws).write((tx) => {
    const headId = readPolicyHeadIdInTx(tx, scope);
    if (!headId) throw new Error('Expected initial Workspace Policy head.');
    const contentDigest = policyDigest(document);
    const revisionId = policyDigest({
      scope,
      predecessorRevisionId: headId,
      contentDigest,
      nonce: randomUUID(),
    });
    const auditEventId = allocateEntityId('aud');
    const decisionId = allocateEntityId('pd');
    const requestKey = randomUUID();
    const nowDate = new Date();
    const publishedAt = nowDate.toISOString();
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        auditEventId,
        workspaceId,
        category: 'approval',
        action: 'policy.write',
        actor: { kind: 'user', id: authorId },
        resource: `policy:workspace:${workspaceId}`,
        outcome: 'succeeded',
        severity: 'info',
        permissionDecisionId: decisionId,
        summary: `Published workspace Policy revision (${contentDigest}).`,
        occurredAt: nowDate,
        now: nowDate,
      })
    );
    recordProductPermissionDecisionInTx(tx, {
      ownerScope: 'workspace',
      workspaceId,
      decision: {
        decisionId,
        action: 'workspace.configure',
        result: 'allow',
        reasonCode: 'granted',
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: headId,
        subjectSummary: { principal: { kind: 'human', id: authorId } },
        resourceSummary: { kind: 'policy', scope, policyRevision: contentDigest },
        contextSummary: { operation: 'policy.write', requestKey },
        enforcementPoint: 'policy.write@decide',
        auditEventId,
        now: publishedAt,
      },
    });
    writePublishedPolicyRevisionInTx(tx, scope, headId, {
      scope,
      revisionId,
      predecessorRevisionId: headId,
      origin: 'publication',
      contentDigest,
      documentSchemaVersion: 1,
      requiredFormatVersion: 1,
      document,
      initial: null,
      publication: {
        proposer: { kind: 'human', id: authorId },
        rationale: 'Publish scoped Workspace Policy revision for restore contract test.',
        decisionId,
        decidingActor: { kind: 'user', id: authorId },
        requestKey,
        originalInputHash: contentDigest,
        targetGenerationDigest: headId,
        candidate: null,
        approvalRequestId: null,
        rollbackSourceRevisionId: null,
      },
      auditEventId,
      publishedAt,
      extensions: null,
    });
    const selected = readPolicyHeadIdInTx(tx, scope);
    if (selected !== revisionId)
      throw new Error('The published Workspace Policy was not selected.');
    const verified = readPolicyRevisionInTx(tx, scope, selected);
    if (!verified || verified.contentDigest !== contentDigest) {
      throw new Error('Published Workspace Policy revision failed readback verification.');
    }
  });
}

export function managedBoundaryDocument(
  workspaceId: string,
  authorId: string,
  allowedUserId: string,
  threadId: string,
  authoredAt = '2026-12-28T00:00:00.000Z'
): PolicyDocumentV1 {
  const threadTarget = {
    kind: 'container' as const,
    container: {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'thread' as const,
      id: threadId,
    },
  };
  const wsAnchor = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  return {
    schemaVersion: 1,
    statements: [
      {
        id: 'boundary-confidential',
        kind: 'managed-boundary',
        state: 'active',
        author: { kind: 'human', id: authorId },
        authority: { kind: 'human', userId: authorId },
        authoredAt,
        lifetime: { anchor: wsAnchor },
        scope: { subjects: [], actions: [], resources: [threadTarget] },
      },
      {
        id: 'allow-member-only',
        kind: 'permission',
        state: 'active',
        effect: 'allow',
        author: { kind: 'human', id: authorId },
        authority: { kind: 'human', userId: authorId },
        authoredAt,
        grant: { kind: 'ordinary' },
        lifetime: { anchor: wsAnchor },
        scope: {
          subjects: [{ kind: 'human', id: allowedUserId }],
          actions: ['thread.read'],
          resources: [threadTarget],
        },
      },
    ],
  };
}

export async function createScopedPolicyRestoreFixture(
  roots: string[],
  options?: { readonly seedLegacyConfigTemplates?: boolean }
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-scoped-policy-restore-'));
  roots.push(dataRoot);
  ensureLayout(
    dataRoot,
    options?.seedLegacyConfigTemplates === undefined
      ? undefined
      : { seedLegacyConfigTemplates: options.seedLegacyConfigTemplates }
  );

  const admin1 = allocateEntityId('usr');
  const member1 = allocateEntityId('usr');

  const core = openCoreDb(dataRoot);
  applyNativeScopeMigrations(core.sqlite, 'core');
  for (const [id, name, email] of [
    [admin1, 'Admin One', 'admin1@example.test'],
    [member1, 'Member One', 'member1@example.test'],
  ] as const) {
    core.sqlite
      .prepare(
        `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'human', 'active', 1734825600000, 1734825600000)`
      )
      .run(id, name, email);
  }
  controlStoreFor(core.sqlite).write((tx) => {
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });
  core.sqlite.close();

  const caller1 = {
    kind: 'user' as const,
    userId: admin1,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller: caller1,
    requestId: randomUUID(),
    name: 'Scoped Policy Garden',
  });
  const actor = seedRestoreActor(dataRoot, caller1);

  // Add member1 as an active member in the Workspace database so managed-boundary grants can target them.
  await shutdownAllCoreStorageClients({ drain: true });
  const wsDb = new Database(
    workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1)
  );
  try {
    wsDb
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', '2026-12-28T00:00:00.000Z', 1, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`
      )
      .run(workspaceId, member1);
  } finally {
    wsDb.close();
  }

  const thread = await openThread(workspaceHistory(dataRoot, workspaceId, caller1), {
    actor: { kind: 'user', id: admin1 },
    authentication: null,
    userId: admin1,
    visibility: 'workspace',
    requestId: randomUUID(),
    name: 'Confidential Strategy',
  });

  const publishWorkspacePolicy = async (document: PolicyDocumentV1) => {
    await shutdownAllCoreStorageClients({ drain: true });
    const ws = new Database(liveDbPath(1));
    try {
      publishFixtureWorkspacePolicy(ws, workspaceId, admin1, document);
    } finally {
      ws.close();
    }
  };

  const backupNow = async () => {
    const backupId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: caller1,
      workspaceId,
      backupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    return backupId;
  };

  const archiveNow = () =>
    archiveWorkspaceOffMain(dataRoot, {
      caller: caller1,
      workspaceId,
      requestId: randomUUID(),
      modelRole: null,
    });

  const liveDbPath = (generation = 1) =>
    workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, generation);

  const restore1 = { caller: caller1, actor, recheck: async () => {} };

  return {
    dataRoot,
    workspaceId,
    admin1,
    member1,
    threadId: thread.id,
    caller1,
    actor,
    restore1,
    publishWorkspacePolicy,
    backupNow,
    archiveNow,
    liveDbPath,
  };
}

// Retain the published revisions but remove the active head on this stopped copy.
export async function removeRestorePolicyHead(dbPath: string, workspaceId: string) {
  await shutdownAllCoreStorageClients({ drain: true });
  const liveDb = new Database(dbPath, { fileMustExist: true });
  try {
    const originalHead = liveDb
      .prepare('SELECT * FROM policy_heads WHERE scope_kind = ? AND scope_id = ?')
      .get('workspace', workspaceId) as Record<string, unknown>;
    liveDb.exec('DROP TRIGGER IF EXISTS policy_heads_no_delete');
    const removed = liveDb
      .prepare("DELETE FROM policy_heads WHERE scope_kind = 'workspace' AND scope_id = ?")
      .run(workspaceId);
    if (removed.changes !== 1)
      throw new Error('The fixture needs one active Workspace Policy head.');
    return originalHead;
  } finally {
    liveDb.close();
  }
}
