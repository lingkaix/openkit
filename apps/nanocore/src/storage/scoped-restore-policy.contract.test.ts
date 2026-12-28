// openkit-test-platform: posix
// Contract test: single-Workspace restore reads scoped SQLite Policy revisions on each side
// (never config/workspace.jsonc), separates independent settings damage, fails closed on
// unreadable or wrong-owner heads, catches missing managed-audience references, and agrees
// between preview and staging. Traces to A-POL-35, A-POL-75, A-FLT-98, A-STO-34, DA-1, DA-2.
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { readScopedWorkspacePolicyForRestoreInTx } from '../workspace/workspace-restore-inventory.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { workspaceLiveDir } from './fs-layout.js';
import { createStagingReadTx } from './migrate.js';
import {
  createScopedPolicyRestoreFixture,
  managedBoundaryDocument,
  removeRestorePolicyHead,
} from './test-support/workspace-restore-policy.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
  }
});

describe('Single-Workspace restore scoped SQLite Policy boundaries (A-POL-35, A-POL-75)', () => {
  it('enforces a live-only SQLite Policy restriction, ignores retired config/workspace.jsonc policy, and separates settings damage', async () => {
    const fx = await createScopedPolicyRestoreFixture(roots);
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
    const fx = await createScopedPolicyRestoreFixture(roots);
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
    const fx = await createScopedPolicyRestoreFixture(roots);
    const { dataRoot, workspaceId } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // 1. Delete live policy_heads row while policy_revisions still exists -> unreadable 'policy'.
    const originalHead = await removeRestorePolicyHead(fx.liveDbPath(1), workspaceId);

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
      const fx = await createScopedPolicyRestoreFixture(roots);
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
      const fx = await createScopedPolicyRestoreFixture(roots);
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
