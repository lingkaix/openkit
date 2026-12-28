// openkit-test-platform: posix
// Contract test: single-Workspace restore reads scoped SQLite Policy revisions on each side
// (never config/workspace.jsonc), separates independent settings damage, fails closed on
// unreadable or wrong-owner heads, catches missing managed-audience references, and agrees
// between preview and staging. Traces to A-POL-35, A-POL-75, A-FLT-98, A-STO-34, DA-1, DA-2.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  writePublishedPolicyRevisionInTx,
} from '../policy/policy-revision-sql.js';
import { recordProductPermissionDecisionInTx } from '../policy/policy-storage.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import {
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { readScopedWorkspacePolicyForRestoreInTx } from '../workspace/workspace-restore-inventory.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { applyNativeScopeMigrations, createStagingReadTx } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
  }
});

function managedBoundaryDocument(
  workspaceId: string,
  authorId: string,
  allowedUserId: string,
  threadId: string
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
        authoredAt: '2026-12-28T00:00:00.000Z',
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
        authoredAt: '2026-12-28T00:00:00.000Z',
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

async function createScopedPolicyRestoreFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-scoped-policy-restore-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot);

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
    const scope = { kind: 'workspace' as const, workspaceId };
    const ws = new Database(liveDbPath(1));
    try {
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
            actor: { kind: 'user', id: admin1 },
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
            subjectSummary: { principal: { kind: 'human', id: admin1 } },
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
            proposer: { kind: 'human', id: admin1 },
            rationale: 'Publish scoped Workspace Policy revision for restore contract test.',
            decisionId,
            decidingActor: { kind: 'user', id: admin1 },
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
        const verified = readPolicyRevisionInTx(tx, scope, revisionId);
        if (!verified || verified.contentDigest !== contentDigest) {
          throw new Error('Published Workspace Policy revision failed readback verification.');
        }
      });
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

describe('Single-Workspace restore scoped SQLite Policy boundaries (A-POL-35, A-POL-75)', () => {
  it('enforces a live-only SQLite Policy restriction, ignores retired config/workspace.jsonc policy, and separates settings damage', async () => {
    const fx = await createScopedPolicyRestoreFixture();
    const { dataRoot, workspaceId, admin1, member1, threadId } = fx;

    // Backup captured while live SQLite Workspace Policy has shipped empty statements.
    const backupId = await fx.backupNow();

    // Publish a real SQLite Workspace Policy revision restricting threadId to member1 only.
    const restrictedDoc = managedBoundaryDocument(workspaceId, admin1, member1, threadId);
    await fx.publishWorkspacePolicy(restrictedDoc);
    await fx.archiveNow();

    // Confirm config/workspace.jsonc has NO policy.mediation section (SQL-only copy).
    const liveConfigPath = join(
      workspaceLiveDir(dataRoot, workspaceId),
      'config',
      'workspace.jsonc'
    );
    const rawConfig = JSON.parse(readFileSync(liveConfigPath, 'utf8')) as {
      workspace: Record<string, unknown>;
    };
    expect(rawConfig.workspace.policy).toBeUndefined();

    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.backup.inventory.unreadableFamilies).toEqual([]);
    expect(cmp.live.inventory.unreadableFamilies).toEqual([]);
    expect(cmp.backup.inventory.permittedThreadIds).toContain(threadId);
    expect(cmp.live.inventory.permittedThreadIds).not.toBeNull();
    expect(cmp.live.inventory.permittedThreadIds).not.toContain(threadId);
    expect(cmp.backup.inventory.settings.policyStatementsDigest).toBe(
      policyDigest({ schemaVersion: 1, statements: [] })
    );
    expect(cmp.live.inventory.settings.policyStatementsDigest).toBe(policyDigest(restrictedDoc));
    expect(cmp.access?.policyChanged).toBe(true);

    // Writing a retired workspace.policy.mediation block in config/workspace.jsonc has zero authority.
    rawConfig.workspace.policy = {
      mediation: { schemaVersion: 1, statements: [] },
    };
    writeFileSync(liveConfigPath, JSON.stringify(rawConfig, null, 2), 'utf8');
    const withRetiredFile = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(withRetiredFile.live.inventory.permittedThreadIds).not.toContain(threadId);
    expect(withRetiredFile.live.inventory.settings.policyStatementsDigest).toBe(
      policyDigest(restrictedDoc)
    );
    expect(withRetiredFile.access?.policyChanged).toBe(true);

    // Corrupting non-Policy config/workspace.jsonc reports 'settings' damage without dropping SQLite Policy enforcement.
    writeFileSync(liveConfigPath, '{ not valid jsonc !!!', 'utf8');
    const withCorruptSettings = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(withCorruptSettings.live.inventory.unreadableFamilies).toContain('settings');
    expect(withCorruptSettings.live.inventory.unreadableFamilies).not.toContain('policy');
    expect(withCorruptSettings.live.inventory.permittedThreadIds).not.toBeNull();
    expect(withCorruptSettings.live.inventory.permittedThreadIds).not.toContain(threadId);
    expect(withCorruptSettings.live.inventory.settings.policyStatementsDigest).toBe(
      policyDigest(restrictedDoc)
    );
  });

  it('enforces a backup-only SQLite Policy restriction and agrees between preview digest and staged restore publication', async () => {
    const fx = await createScopedPolicyRestoreFixture();
    const { dataRoot, workspaceId, admin1, member1, threadId } = fx;

    const restrictedDoc = managedBoundaryDocument(workspaceId, admin1, member1, threadId);
    await fx.publishWorkspacePolicy(restrictedDoc);
    const backupId = await fx.backupNow();

    // Relax live SQLite Workspace Policy to empty statements after the backup.
    await fx.publishWorkspacePolicy({ schemaVersion: 1, statements: [] });
    await fx.archiveNow();

    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.backup.inventory.permittedThreadIds).not.toBeNull();
    expect(cmp.backup.inventory.permittedThreadIds).not.toContain(threadId);
    expect(cmp.live.inventory.permittedThreadIds).toContain(threadId);
    expect(cmp.backup.inventory.settings.policyStatementsDigest).toBe(policyDigest(restrictedDoc));
    expect(cmp.live.inventory.settings.policyStatementsDigest).toBe(
      policyDigest({ schemaVersion: 1, statements: [] })
    );
    expect(cmp.access?.valid).toBe(true);
    expect(cmp.access?.policyChanged).toBe(true);
    expect(cmp.canonicalChoice).not.toBeNull();

    // Confirm real restore publication agrees with preview accessChangesDigest and keeps the backup restriction.
    const restored = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      confirmedChoice: cmp.canonicalChoice!,
      requestId: randomUUID(),
    });
    expect(restored.report.disposition).toBe('restored');
    await shutdownAllCoreStorageClients({ drain: true });
    const restoredDb = new Database(fx.liveDbPath(2), { readonly: true });
    try {
      const restoredPolicy = readScopedWorkspacePolicyForRestoreInTx(
        createStagingReadTx(restoredDb),
        workspaceId
      );
      expect(restoredPolicy.contentDigest).toBe(policyDigest(restrictedDoc));
    } finally {
      restoredDb.close();
    }
  });

  it('reports unknown and refuses Thread disclosure when live SQLite Policy head is missing or wrong-owner', async () => {
    const fx = await createScopedPolicyRestoreFixture();
    const { dataRoot, workspaceId } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // 1. Delete live policy_heads row while policy_revisions still exists -> unreadable 'policy'.
    await shutdownAllCoreStorageClients({ drain: true });
    const liveDb = new Database(fx.liveDbPath(1));
    const originalHead = liveDb
      .prepare('SELECT * FROM policy_heads WHERE scope_kind = ? AND scope_id = ?')
      .get('workspace', workspaceId) as Record<string, unknown>;
    liveDb.exec('DROP TRIGGER IF EXISTS policy_heads_no_delete');
    liveDb.prepare('DELETE FROM policy_heads').run();
    liveDb.close();

    const missingHeadCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(missingHeadCmp.live.inventory.unreadableFamilies).toContain('policy');
    expect(missingHeadCmp.live.inventory.unreadableFamilies).not.toContain('settings');
    expect(missingHeadCmp.live.inventory.permittedThreadIds).toBeNull();
    expect(missingHeadCmp.live.inventory.settings.policyStatementsDigest).toBeNull();
    expect(missingHeadCmp.access?.policyChanged).toBe('unknown');

    // 2. Replace live policy_heads row with a different Workspace scope_id -> wrong-owner refusal/unknown.
    await shutdownAllCoreStorageClients({ drain: true });
    const otherWsId = allocateEntityId('ws');
    const liveDb2 = new Database(fx.liveDbPath(1));
    liveDb2.pragma('foreign_keys = OFF');
    liveDb2.exec('DROP TRIGGER IF EXISTS policy_heads_initial_insert_check');
    liveDb2
      .prepare(
        `INSERT INTO policy_heads (scope_kind, scope_id, revision_id)
         VALUES ('workspace', ?, ?)`
      )
      .run(otherWsId, originalHead.revision_id);
    liveDb2.close();

    const wrongOwnerCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(wrongOwnerCmp.live.inventory.unreadableFamilies).toContain('policy');
    expect(wrongOwnerCmp.live.inventory.permittedThreadIds).toBeNull();
    expect(wrongOwnerCmp.access?.policyChanged).toBe('unknown');
  });

  it('blocks preview and refuses staged restore when backup SQLite Policy is missing/corrupt or references a missing Thread', async () => {
    // Case A: sealed backup captured with missing SQLite Policy head (empty policy_heads/policy_revisions) -> preview blocks AND staging refuses.
    {
      const fx = await createScopedPolicyRestoreFixture();
      const { dataRoot, workspaceId } = fx;

      await shutdownAllCoreStorageClients({ drain: true });
      const liveDb = new Database(fx.liveDbPath(1));
      liveDb.exec('DROP TRIGGER IF EXISTS policy_heads_no_delete');
      liveDb.exec('DROP TRIGGER IF EXISTS policy_revisions_no_delete');
      liveDb.prepare('DELETE FROM policy_heads').run();
      liveDb.prepare('DELETE FROM policy_revisions').run();
      liveDb.close();

      const backupId = await fx.backupNow();
      await fx.archiveNow();

      const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
      });
      expect(cmp.backup.inventory.unreadableFamilies).toContain('policy');
      expect(cmp.backup.inventory.permittedThreadIds).toBeNull();
      expect(cmp.canRestore).toBe(false);
      expect(cmp.access?.valid).toBe(false);
      expect(cmp.access?.blockingIssues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'access_reference_invalid',
            details: expect.objectContaining({ authorityCode: 'workspace_policy_invalid' }),
          }),
        ])
      );
      const zeroDigest = `sha256:${'0'.repeat(64)}`;
      // Staging also refuses independently when given a synthetic valid-shaped confirmedChoice.
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...fx.restore1,
          workspaceId,
          backupId,
          confirmedChoice: {
            scope: 'workspace',
            workspaceId,
            backupId,
            sourceManifestDigest: cmp.backup.manifestDigest,
            backupCapturedAt: cmp.backup.capturedAt,
            targetGeneration: cmp.live.generation ?? 1,
            targetRegistryRevision: cmp.live.registryRevision,
            predecessorStatus: 'sound',
            lossesDigest: zeroDigest,
            accessChangesDigest: zeroDigest,
            unknownsDigest: zeroDigest,
            resetsDigest: zeroDigest,
          },
          requestId: randomUUID(),
        })
      ).rejects.toThrow();
    }

    // Case B: sealed backup whose SQLite Policy managed-boundary references a missing Thread -> preview blocks AND staging refuses.
    {
      const fx = await createScopedPolicyRestoreFixture();
      const { dataRoot, workspaceId, admin1, member1, threadId } = fx;
      const restrictedDoc = managedBoundaryDocument(workspaceId, admin1, member1, threadId);
      await fx.publishWorkspacePolicy(restrictedDoc);

      // Remove the referenced Thread before sealing the backup while leaving its SQLite Policy intact.
      await shutdownAllCoreStorageClients({ drain: true });
      const liveDb = new Database(fx.liveDbPath(1));
      liveDb.pragma('foreign_keys = OFF');
      liveDb.prepare('DELETE FROM control_threads WHERE id = ?').run(threadId);
      liveDb.close();

      const backupId = await fx.backupNow();
      await fx.archiveNow();

      const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
      });
      expect(cmp.backup.inventory.unreadableFamilies).toEqual([]);
      expect(cmp.canRestore).toBe(false);
      expect(cmp.access?.valid).toBe(false);
      expect(cmp.access?.blockingIssues.length).toBeGreaterThan(0);
      const zeroDigest = `sha256:${'0'.repeat(64)}`;
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...fx.restore1,
          workspaceId,
          backupId,
          confirmedChoice: {
            scope: 'workspace',
            workspaceId,
            backupId,
            sourceManifestDigest: cmp.backup.manifestDigest,
            backupCapturedAt: cmp.backup.capturedAt,
            targetGeneration: cmp.live.generation ?? 1,
            targetRegistryRevision: cmp.live.registryRevision,
            predecessorStatus: 'sound',
            lossesDigest: zeroDigest,
            accessChangesDigest: zeroDigest,
            unknownsDigest: zeroDigest,
            resetsDigest: zeroDigest,
          },
          requestId: randomUUID(),
        })
      ).rejects.toThrow();
    }
  });
});
