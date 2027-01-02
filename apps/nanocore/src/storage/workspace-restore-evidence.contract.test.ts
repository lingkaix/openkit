// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { WorkspaceDataSourcesConfigV2Schema } from '@openkit/config-schema';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { refuseScope } from '../bootstrap/readiness.js';
import {
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { publishConfigRevisionInTx, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { importArtifact, withUploadedFile } from '../files/artifacts.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { artifactFilePayloadPath } from '../files/file-records.js';
import { workspaceHistory } from '../history/work-history.js';
import { createKnowledgeOperationImplementations } from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { fixtureMaterial } from '../test-support/vault-values.js';
import { mapVaultReferenceRow, type VaultReferenceRow } from '../vault/vault-native-codecs.js';
import { compareVaultReferenceMetadataSnapshots } from '../vault/vault-port.js';
import { createVaultReferenceOffMain } from '../vault/vault-storage.js';
import { removeWorkspaceBackup } from '../workspace/backup-removal.js';
import { workspaceBackupDir } from '../workspace/workspace-backup-bundle.js';
import {
  archiveWorkspaceOffMain,
  unarchiveWorkspaceOffMain,
} from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import {
  abandonWorkspaceRestoreAttempt,
  finishWorkspaceRestoreAttempt,
  inspectWorkspaceCurrentHolds,
  inspectWorkspaceRestoreAttempt,
  inspectWorkspaceRestoreAttemptInventories,
  inspectWorkspaceRestoreComparison,
  listWorkspaceRestoreCandidates,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { admittedServerPolicyWithHead } from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import {
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceStorageOperations,
} from '../workspace/workspace-storage-operations.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { fileWorkerVerifyWorkspaceBackup, shutdownFileWorker } from './file-worker-client.js';
import {
  coreDbPath,
  ensureLayout,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import {
  createScopedPolicyRestoreFixture,
  managedBoundaryDocument,
  removeRestorePolicyHead,
} from './test-support/workspace-restore-policy.js';
import { coreTarget } from './workspace-target.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  await shutdownFileWorker();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
  }
});

function makePage(workspaceId: string, title: string, body: string): string {
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function toConfigSqlHandle(db: Database.Database): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
}

async function createRestoreFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-m1-evidence-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot);

  const admin1 = allocateEntityId('usr');
  const admin2 = allocateEntityId('usr');
  const member1 = allocateEntityId('usr');
  const newcomer = allocateEntityId('usr');

  const core = openCoreDb(dataRoot);
  applyNativeScopeMigrations(core.sqlite, 'core');
  for (const [id, name, email] of [
    [admin1, 'Admin One', 'admin1@example.test'],
    [admin2, 'Admin Two', 'admin2@example.test'],
    [member1, 'Member One', 'member1@example.test'],
    [newcomer, 'Newcomer', 'newcomer@example.test'],
  ] as const) {
    core.sqlite
      .prepare(
        `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'human', 'active', 1734825600000, 1734825600000)`
      )
      .run(id, name, email);
  }
  controlStoreFor(core.sqlite).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
  );
  core.sqlite.close();

  const caller1 = {
    kind: 'user' as const,
    userId: admin1,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const caller2 = {
    kind: 'user' as const,
    userId: admin2,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };

  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller: caller1,
    requestId: randomUUID(),
    name: 'Garden',
  });

  const knowledgeOps = createKnowledgeOperationImplementations({
    dataRoot,
    reviewRequiredPageIds: () => [],
  });
  const actor = seedRestoreActor(dataRoot, caller1);
  const actor2 = seedRestoreActor(dataRoot, caller2);
  // These calls bypass transport admission. Storage must still check current authority itself.
  const recheck = async () => {};
  const actorRef: ActorRef = { kind: 'user', id: admin1 };
  const ctx: AdmittedOperationContext = {
    kind: 'public',
    actor,
    actorRef,
    caller: caller1,
    modelRole: null,
    scope: { kind: 'workspace', workspaceId },
    delivery: 'human',
    signal: new AbortController().signal,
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

  const unarchiveNow = () =>
    unarchiveWorkspaceOffMain(dataRoot, {
      caller: caller1,
      workspaceId,
      requestId: randomUUID(),
    });

  const liveDbPath = (generation: number) =>
    workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, generation);

  return {
    dataRoot,
    workspaceId,
    admin1,
    admin2,
    member1,
    newcomer,
    caller1,
    caller2,
    restore1: { caller: caller1, actor, recheck },
    restore2: { caller: caller2, actor: actor2, recheck },
    ctx,
    knowledgeOps,
    backupNow,
    archiveNow,
    unarchiveNow,
    liveDbPath,
  };
}

// Stop after the real W7 admission, before any placement or publication.
async function stopRestore(
  fx: Awaited<ReturnType<typeof createRestoreFixture>>,
  backupId: string,
  scenario: 'legacy' | 'reviewed'
) {
  const { dataRoot, workspaceId, caller1: caller } = fx;
  const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
    ...fx.restore1,
    workspaceId,
    backupId,
  });
  expect(cmp.canRestore).toBe(true);
  expect(cmp.canonicalChoice).not.toBeNull();
  expect(cmp.live.generation).toBe(1);
  const command = {
    workspaceId,
    backupId,
    acknowledgeLostSafety: true as const,
    ...(scenario === 'legacy' ? {} : { confirmedChoice: cmp.canonicalChoice! }),
  };
  const requestId = randomUUID();
  const binding = {
    command: 'workspace.backup-restore' as const,
    requestId,
    actorId: caller.userId,
    inputHash: sha256CanonicalJson(command),
  };
  const preservationBackupId = allocateEntityId('wsbak');
  const client = getCoreStorageClient(dataRoot);
  const { value } = await client.withWorkspaceFreeze(workspaceId, async (withinFreeze) => {
    const { capture } = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: CORE_CALLER,
      workspaceId,
      backupId: preservationBackupId,
      purpose: 'preservation',
      requestBinding: binding,
      withinFreeze,
    });
    const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
    expect(serverPolicy.headRevisionId).not.toBeNull();
    return client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.restoreStartCommit, {
      caller,
      actor: fx.restore1.actor,
      start: {
        ...command,
        dataRoot,
        expectedRegistryRevision: cmp.live.registryRevision,
        requestId,
        sourceManifestDigest: cmp.backup.manifestDigest,
        preservationBackupId,
        preservationManifestDigest: capture!.manifestDigest,
        expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
        serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
          { finite: [], writes: [] },
          { removed: [], blocked: [] }
        ),
      },
    });
  });
  const selector = {
    restoreOriginalKey: `workspace-w7:${workspaceId}:${caller.userId}:${requestId}`,
    w7Revision: value.registryRevision,
  };
  expect(selector.w7Revision).toBe(cmp.live.registryRevision + 1);
  const stopped = await inspectWorkspaceRestoreAttempt(dataRoot, {
    ...fx.restore1,
    workspaceId,
    selector,
  });
  expect(stopped).toMatchObject({
    workspaceId,
    state: 'stopped',
    attempt: { ...selector, requestId, requestedBy: caller.userId },
    source: { backupId, manifestDigest: cmp.backup.manifestDigest, currentlyAvailable: true },
    predecessor: { fromGeneration: 1, preservationBackupId },
  });
  const verifyKept = () =>
    fileWorkerVerifyWorkspaceBackup({
      dataRoot,
      workspaceId,
      backupId: preservationBackupId,
      expectedPurposes: ['preservation'],
      expectedSourceGeneration: 1,
      expectedRequest: binding,
    });
  const kept = await verifyKept();
  expect(kept.manifest.capturedRevision).toBe(cmp.live.registryRevision);
  expect(kept.manifest.request?.requestId).toBe(requestId);
  return { selector, stopped, verifyKept, digest: kept.manifestDigest };
}

describe('M1 Workspace restore evidence, canonical choice binding, and exact attempt lookup', () => {
  it('detects an edited item with equal byte length and equal counts, excludes elapsed age, and refuses stale choices under exclusion', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps } = fx;

    const init = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const created = await knowledgeOps['knowledge.notebook.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: init.notebookRevision,
        path: 'guide.md',
        content: makePage(workspaceId, 'Guide', 'Planting dose: 1000 ml'),
        summary: 'Add guide',
      },
      ctx
    );
    const backupId = await fx.backupNow();

    // Edit guide.md with the EXACT same byte length (22 chars -> 22 chars) and exact same page count (1).
    await knowledgeOps['knowledge.notebook.update'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        changes: [
          {
            path: 'guide.md',
            content: makePage(workspaceId, 'Guide', 'Planting dose: 9999 ml'),
          },
        ],
        summary: 'Equal-length edit',
      },
      ctx
    );

    await fx.archiveNow();

    // Candidate listing changes nothing and returns the verified backup.
    const candidates = await listWorkspaceRestoreCandidates(dataRoot, {
      ...fx.restore1,
      workspaceId,
    });
    expect(candidates.candidates.map((c) => c.backupId)).toEqual([backupId]);

    // Compare twice at different times: elapsed age MUST NOT change canonicalChoice!
    const cmp1 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cmp2 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp1.canRestore).toBe(true);
    expect(cmp1.canonicalChoice).not.toBeNull();
    expect(sha256CanonicalJson(cmp1.canonicalChoice)).toBe(
      sha256CanonicalJson(cmp2.canonicalChoice)
    );

    // Backup and live have equal page count and equal byte length, yet distinct contentDigest!
    const backupPage = cmp1.backup.inventory.knowledge.pages.find((p) => p.pageId === 'guide')!;
    const livePage = cmp1.live.inventory.knowledge.pages.find((p) => p.pageId === 'guide')!;
    expect(backupPage.bytes).toBe(livePage.bytes);
    expect(backupPage.contentDigest).not.toBe(livePage.contentDigest);

    // Mutate the Workspace AFTER review (another equal-length edit), re-archive, and try the STALE choice.
    await fx.unarchiveNow();
    const afterUnarchive = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    await knowledgeOps['knowledge.notebook.update'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: afterUnarchive.notebookRevision,
        changes: [
          {
            path: 'guide.md',
            content: makePage(workspaceId, 'Guide', 'Planting dose: 5555 ml'),
          },
        ],
        summary: 'Raced edit',
      },
      ctx
    );
    await fx.archiveNow();

    // Stale choice MUST be refused before W7 with restore_choice_changed, leaving the Workspace untouched!
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: cmp1.canonicalChoice!,
      })
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'restore_choice_changed' },
    });

    const holdsAfterRefusal = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
    });
    expect(holdsAfterRefusal.lifecycleState).toBe('archived');
    expect(holdsAfterRefusal.currentGeneration).toBe(1);
  });

  it('enforces A-IDN-22 moved ownership: blocks when new owner was absent at capture and allows when active at capture', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, member1, newcomer } = fx;

    // Add member1 as an active member BEFORE capture (newcomer is NOT a member at capture).
    await shutdownAllCoreStorageClients({ drain: true });
    const wsDb = new Database(fx.liveDbPath(1));
    try {
      const now = new Date().toISOString();
      wsDb
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
           VALUES (?, ?, 'active', ?, 1, ?, ?)`
        )
        .run(workspaceId, member1, now, now, now);
    } finally {
      wsDb.close();
    }

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // Case A: Transfer ownership AFTER capture to newcomer (who was NOT active in captured membership).
    await shutdownAllCoreStorageClients({ drain: true });
    const coreA = new Database(coreDbPath(dataRoot));
    try {
      coreA
        .prepare('UPDATE workspace_registry SET owner_user_id = ? WHERE workspace_id = ?')
        .run(newcomer, workspaceId);
    } finally {
      coreA.close();
    }

    const blockedCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(blockedCmp.access.valid).toBe(false);
    expect(blockedCmp.access.ownerActiveInCapturedMembership).toBe(false);
    expect(blockedCmp.canRestore).toBe(false);
    expect(blockedCmp.blockers.map((b) => b.code)).toContain(
      'owner_not_active_in_captured_membership'
    );

    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: blockedCmp.canonicalChoice!,
      })
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'owner_not_active_in_captured_membership' },
    });

    // Case B: Transfer ownership to member1 (who WAS an active member at capture) -> allowed & preserves ownership!
    await shutdownAllCoreStorageClients({ drain: true });
    const coreB = new Database(coreDbPath(dataRoot));
    try {
      coreB
        .prepare('UPDATE workspace_registry SET owner_user_id = ? WHERE workspace_id = ?')
        .run(member1, workspaceId);
    } finally {
      coreB.close();
    }

    const allowedCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(allowedCmp.access.valid).toBe(true);
    expect(allowedCmp.access.ownerUserId).toBe(member1);
    expect(allowedCmp.access.ownerActiveInCapturedMembership).toBe(true);
    expect(allowedCmp.canRestore).toBe(true);

    const done = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: randomUUID(),
      confirmedChoice: allowedCmp.canonicalChoice!,
    });
    expect(done.report.disposition).toBe('restored');
    const holds = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
      compareToGeneration: 2,
    });
    expect(holds.ownerUserId).toBe(member1);
    expect(holds.currentGeneration).toBe(2);
    expect(holds.supersededByLaterGeneration).toBe(false);
  });

  it('replays a completed exact repeat after source removal, isolates actor/request/choice, refuses ambiguous lookup, and separates current holds', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1 } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    const cmp1 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    const req1 = randomUUID();
    const first = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: req1,
      confirmedChoice: cmp1.canonicalChoice!,
    });
    expect(first.report.disposition).toBe('restored');

    // Run a second restore from the SAME backup so gen 2 is superseded by gen 3 and backupId is now ambiguous.
    await fx.archiveNow();
    const cmp2 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    const req2 = randomUUID();
    const second = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: req2,
      confirmedChoice: cmp2.canonicalChoice!,
    });
    expect(second.report.disposition).toBe('restored');

    // Remove the source backup completely!
    const removed = await removeWorkspaceBackup(dataRoot, {
      caller: caller1,
      workspaceId,
      backupId,
      confirmation: `permanently-remove-workspace-backup:${backupId}`,
      requestId: randomUUID(),
    });
    expect(removed.disposition).toBe('removed');

    // 1. Exact repeat of req1 by caller1 STILL returns its completed evidence after source removal
    // without reopening the backup or storing any new summary field in W1!
    const replayed = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: req1,
      confirmedChoice: cmp1.canonicalChoice!,
    });
    expect(replayed.report.disposition).toBe('restored');
    expect(replayed.report.capture).toBeUndefined();
    expect(replayed.attemptKey.w7Revision).toBe(first.attemptKey.w7Revision);
    expect(replayed.attempt.source.backupId).toBe(backupId);
    expect(replayed.attempt.source.manifestDigest).toBe(cmp1.backup.manifestDigest);
    expect(replayed.attempt.source.currentlyAvailable).toBe(false);
    expect(replayed.attempt.source.capturedAt).toBeNull();

    // 2. Same actor + same requestId + different choice -> idempotency_key_conflict!
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        requestId: req1,
        confirmedChoice: cmp2.canonicalChoice!,
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // 3. Different administrator (caller2) with req1 CANNOT receive caller1's completed replay!
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore2,
        workspaceId,
        backupId,
        requestId: req1,
        confirmedChoice: cmp1.canonicalChoice!,
      })
    ).rejects.toMatchObject({ code: 'not_found' });

    // 4. Ambiguous lookup by backupId alone is REFUSED (no latest-match fallback).
    await expect(
      inspectWorkspaceRestoreAttempt(dataRoot, {
        ...fx.restore1,
        workspaceId,
        selector: { backupId },
      })
    ).rejects.toMatchObject({ code: 'conflict' });

    // 5. Exact attempt lookup returns immutable historical proof with currentlyAvailable=false.
    const attempt1 = await inspectWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore1,
      workspaceId,
      selector: { restoreOriginalKey: first.attemptKey.restoreOriginalKey },
    });
    expect(attempt1.state).toBe('completed');
    expect(attempt1.source.currentlyAvailable).toBe(false);
    expect(attempt1.outcome).toMatchObject({ kind: 'completed', toGeneration: 2 });

    // 6. Separately sampled current holds truthfully show gen 2 was superseded by gen 3.
    const holds = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
      compareToGeneration: 2,
    });
    expect(holds.currentGeneration).toBe(3);
    expect(holds.supersededByLaterGeneration).toBe(true);
    expect(holds.lifecycleState).toBe('active');
  });

  it('A-STO-37: identifies a MOVE without admitting it as a restore source', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1: caller } = fx;
    const target = { ...fx.restore1, workspaceId, backupId: allocateEntityId('wsbak') };
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller,
      workspaceId,
      backupId: target.backupId,
      purpose: 'move',
      requestId: randomUUID(),
    });
    await fx.archiveNow();
    const move = await inspectWorkspaceRestoreComparison(dataRoot, target);
    expect(move.canRestore).toBe(false);
    expect(move.blockers).toContainEqual(
      expect.objectContaining({ code: 'backup_not_restorable' })
    );
    expect(move.canonicalChoice).toMatchObject({ workspaceId, backupId: target.backupId });
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...target,
        confirmedChoice: move.canonicalChoice!,
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      message: expect.stringMatching(/purpose.*move/i),
    });
    const after = await inspectWorkspaceRestoreComparison(dataRoot, target);
    expect(after.live).toEqual(move.live);
  });

  async function withSavedSecret() {
    const fx = await createRestoreFixture();
    const owner = { ownerScope: 'workspace' as const, workspaceId: fx.workspaceId };
    const referenceId = allocateEntityId('vault');
    await createVaultReferenceOffMain(fx.dataRoot, {
      ...owner,
      actor: { kind: 'user', id: fx.admin1 },
      referenceId,
      displayName: 'Example',
      secretKind: 'api-key',
      sealed: fixtureMaterial(owner, referenceId, 1),
    });
    const loseContent = async () => {
      await shutdownAllCoreStorageClients({ drain: true });
      const db = new Database(fx.liveDbPath(1));
      try {
        expect(
          db.prepare('DELETE FROM vault_material WHERE reference_id=?').run(referenceId).changes
        ).toBe(1);
      } finally {
        db.close();
      }
    };
    return { ...fx, loseContent };
  }

  it('A-VLT-30: binds a missing current value even if reference metadata did not change and reads only the exact historical pair', async () => {
    const fx = await withSavedSecret();
    const { dataRoot, workspaceId, caller1: caller } = fx;
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    const target = { ...fx.restore1, workspaceId, backupId };
    const before = await inspectWorkspaceRestoreComparison(dataRoot, target);
    expect(before).toMatchObject({
      savedSecrets: 'current',
      hasCopiedSecretContent: null,
      missingCurrentSecretContentCount: 0,
    });
    await fx.loseContent();
    const reviewed = await inspectWorkspaceRestoreComparison(dataRoot, target);
    expect(reviewed.live.inventory.vaultMetadata).toEqual(before.live.inventory.vaultMetadata);
    const expected = {
      savedSecrets: 'current',
      hasCopiedSecretContent: null,
      usableCopyOnlySecretCount: 0,
      missingCopySecretContentCount: 0,
      regainedSecretContentCount: 0,
      withdrawnByCopySecretCount: 0,
      replacedByCopySecretCount: 0,
      missingCurrentSecretContentCount: 1,
    };
    expect(reviewed).toMatchObject(expected);
    expect(reviewed.canonicalChoice?.accessChangesDigest).not.toBe(
      before.canonicalChoice?.accessChangesDigest
    );
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...target,
        requestId: randomUUID(),
        confirmedChoice: before.canonicalChoice!,
      })
    ).rejects.toMatchObject({ status: 409, details: { reason: 'restore_choice_changed' } });
    const command = {
      ...target,
      requestId: randomUUID(),
      confirmedChoice: reviewed.canonicalChoice!,
    };
    const done = await restoreWorkspaceWithChoice(dataRoot, command);
    expect(done.attempt).toMatchObject({ state: 'completed', savedSecrets: 'current' });
    const inspect = () =>
      inspectWorkspaceRestoreAttemptInventories(dataRoot, { ...fx.restore1, ...done.attemptKey });
    expect(await inspect()).toMatchObject(expected);
    await removeWorkspaceBackup(dataRoot, {
      caller,
      workspaceId,
      backupId,
      confirmation: `permanently-remove-workspace-backup:${backupId}`,
      requestId: randomUUID(),
    });
    expect(await inspect()).toMatchObject({
      source: { status: 'gone' },
      savedSecrets: 'current',
      missingCurrentSecretContentCount: null,
      hasCopiedSecretContent: null,
    });
    expect((await restoreWorkspaceWithChoice(dataRoot, command)).attempt).toMatchObject({
      state: 'completed',
      savedSecrets: 'current',
    });
  });

  it.each([true, false])(
    'A-VLT-30: accepted database damage uses the copy, with content = %s, but inspection failure proves neither route',
    async (hasContent) => {
      const fx = await withSavedSecret();
      const { dataRoot, workspaceId } = fx;
      if (!hasContent) await fx.loseContent();
      const target = { ...fx.restore1, workspaceId, backupId: await fx.backupNow() };
      await fx.archiveNow();
      await shutdownAllCoreStorageClients({ drain: true });
      writeFileSync(fx.liveDbPath(1), 'not a database');
      const unknown = await inspectWorkspaceRestoreComparison(dataRoot, {
        ...target,
        damageInspector: async () => {
          throw new Error('Inspection did not finish.');
        },
      });
      expect(unknown).toMatchObject({
        canRestore: false,
        savedSecrets: 'unknown',
        hasCopiedSecretContent: null,
        missingCopySecretContentCount: null,
      });
      expect(unknown.blockers.map((issue) => issue.code)).toContain('saved_secrets_unknown');
      const before = await inspectWorkspaceRestoreComparison(dataRoot, target);
      expect(before.canRestore).toBe(false);
      const accepted = { ...target, acceptDamagedState: before.coverage.liveDamage.damageDigest! };
      const reviewed = await inspectWorkspaceRestoreComparison(dataRoot, accepted);
      const expected = {
        savedSecrets: 'copy',
        hasCopiedSecretContent: hasContent,
        missingCopySecretContentCount: hasContent ? 0 : 1,
        usableCopyOnlySecretCount: null,
        regainedSecretContentCount: null,
        withdrawnByCopySecretCount: null,
        replacedByCopySecretCount: null,
        missingCurrentSecretContentCount: null,
      };
      expect(reviewed).toMatchObject({ ...expected, canRestore: true });
      const done = await restoreWorkspaceWithChoice(dataRoot, {
        ...accepted,
        requestId: randomUUID(),
        confirmedChoice: reviewed.canonicalChoice!,
      });
      expect(done.attempt).toMatchObject({ state: 'completed', savedSecrets: 'copy' });
      expect(
        await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
          ...fx.restore1,
          ...done.attemptKey,
        })
      ).toMatchObject({
        ...expected,
        predecessor: { status: 'damaged', asFound: true },
        effectiveAccess: null,
      });
    }
  );

  it('A-FLT-64: measures surviving file bytes independently of an unreadable database', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId } = fx;
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    await shutdownAllCoreStorageClients({ drain: true });
    const files = join(workspaceLiveDir(dataRoot, workspaceId), 'files');
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, 'later.txt'), 'later');
    writeFileSync(fx.liveDbPath(1), 'not a database');
    const result = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(result.live.inventory.readable).toBe(false);
    expect(result.live.inventory.unreadableFamilies).toContain('database');
    expect(result.live.inventory.unreadableFamilies).not.toContain('files');
    expect(result.live.inventory.files).toContainEqual({
      path: 'files/later.txt',
      bytes: 5,
      sha256: `sha256:${sha256Hex('later')}`,
    });
    expect(result.access.lostMemberIds).toBeNull();
    expect(result.coverage.liveDamage.status).toBe('damaged');
    expect(readFileSync(join(files, 'later.txt'), 'utf8')).toBe('later');
    const artifacts = join(workspaceLiveDir(dataRoot, workspaceId), 'artifacts');
    renameSync(artifacts, `${artifacts}.missing`);
    const missing = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(missing.live.inventory.unreadableFamilies).toContain('files');
    expect(missing.canonicalChoice?.unknownsDigest).not.toBe(
      result.canonicalChoice?.unknownsDigest
    );
  });

  it('A-POL-75: refuses a change of registry owner during the last inspection', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, admin2 } = fx;
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    await expect(
      inspectWorkspaceRestoreComparison(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        damageInspector: async () => {
          const db = new Database(coreDbPath(dataRoot));
          try {
            expect(
              db
                .prepare('UPDATE workspace_registry SET owner_user_id = ? WHERE workspace_id = ?')
                .run(admin2, workspaceId).changes
            ).toBe(1);
          } finally {
            db.close();
          }
          return null;
        },
      })
    ).rejects.toMatchObject({ code: 'conflict', details: { reason: 'restore_choice_changed' } });
  });

  it('A-POL-75: refuses disclosure if the administrator is disabled during file inspection', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1 } = fx;
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    let disabled = false;
    await expect(
      inspectWorkspaceRestoreComparison(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        damageInspector: async () => {
          const db = new Database(coreDbPath(dataRoot));
          try {
            disabled =
              db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(caller1.userId)
                .changes === 1;
          } finally {
            db.close();
          }
          return null;
        },
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(disabled).toBe(true);
  });

  it('reports damaged live state and unknowns honestly without mutating the target', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();
    await shutdownAllCoreStorageClients({ drain: true });

    rmSync(`${fx.liveDbPath(1)}-wal`, { force: true });
    rmSync(`${fx.liveDbPath(1)}-shm`, { force: true });
    writeFileSync(fx.liveDbPath(1), 'corrupted bytes '.repeat(32));

    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.live.inventory.readable).toBe(false);
    expect(cmp.coverage.liveDamage.damaged).toBe(true);
    expect(cmp.coverage.liveDamage.damageDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(cmp.coverage.unknowns.length).toBeGreaterThan(0);
    expect(cmp.resets.vaultGrants.requiresOwnerReview).toBe(true);
    expect(cmp.canRestore).toBe(false);
    expect(cmp.blockers.map((b) => b.code)).toContain('live_damage_unaccepted');

    // Accepting the exact damageDigest clears live_damage_unaccepted while keeping unknowns explicit.
    const accepted = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      acceptDamagedState: cmp.coverage.liveDamage.damageDigest!,
    });
    expect(accepted.canRestore).toBe(true);
    expect(accepted.canonicalChoice?.predecessorStatus).toBe('damaged');

    // Non-administrator is refused before any disclosure.
    const nonAdmin = {
      kind: 'user' as const,
      userId: fx.member1,
      isDeploymentAdministrator: false,
    };
    await expect(
      inspectWorkspaceRestoreComparison(dataRoot, {
        caller: nonAdmin,
        actor: { kind: 'session', userId: nonAdmin.userId },
        recheck: async () => {},
        workspaceId,
        backupId,
      })
    ).rejects.toBeInstanceOf(OperationError);
  });

  it('reports changed membership access before replacement and serializes competing administrators without corrupting generation state', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, member1, newcomer } = fx;

    // Before capture: member1 is active in the Workspace.
    await shutdownAllCoreStorageClients({ drain: true });
    const dbBefore = new Database(fx.liveDbPath(1));
    try {
      const now = new Date().toISOString();
      dbBefore
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
           VALUES (?, ?, 'active', ?, 1, ?, ?)`
        )
        .run(workspaceId, member1, now, now, now);
    } finally {
      dbBefore.close();
    }

    const backupId = await fx.backupNow();

    // After capture: remove member1 and add newcomer -> access changed in both directions.
    await shutdownAllCoreStorageClients({ drain: true });
    const dbAfter = new Database(fx.liveDbPath(1));
    try {
      const now = new Date().toISOString();
      dbAfter
        .prepare(
          `UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE workspace_id = ? AND user_id = ?`
        )
        .run(now, workspaceId, member1);
      dbAfter
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
           VALUES (?, ?, 'active', ?, 1, ?, ?)`
        )
        .run(workspaceId, newcomer, now, now, now);
    } finally {
      dbAfter.close();
    }

    await fx.archiveNow();

    const cmpAdmin1 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    const cmpAdmin2 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore2,
      workspaceId,
      backupId,
    });
    expect(cmpAdmin1.access.valid).toBe(true);
    expect(cmpAdmin1.access.gainedMemberIds).toContain(member1);
    expect(cmpAdmin1.access.lostMemberIds).toContain(newcomer);

    // Competing administrators submit restore concurrently: exactly ONE wins; the other is refused cleanly.
    const results = await Promise.allSettled([
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: cmpAdmin1.canonicalChoice!,
      }),
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore2,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: cmpAdmin2.canonicalChoice!,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const holds = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
    });
    expect(holds.lifecycleState).toBe('active');
    expect(holds.currentGeneration).toBe(2);
  });

  it('A-IDN-22: proves Jo and Lee at W1 across a restart, not from later Server Users or a mismatched receipt', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, member1: jo, newcomer: lee } = fx;
    async function joinMember(userId: string, removed?: string) {
      await shutdownAllCoreStorageClients({ drain: true });
      const database = new Database(fx.liveDbPath(1));
      try {
        const now = new Date().toISOString();
        if (removed) {
          expect(
            database
              .prepare(
                "UPDATE workspace_members SET status='removed', removed_at=? WHERE workspace_id=? AND user_id=?"
              )
              .run(now, workspaceId, removed).changes
          ).toBe(1);
        }
        database
          .prepare(
            "INSERT INTO workspace_members (workspace_id,user_id,status,joined_at,revision,created_at,updated_at) VALUES (?,?,'active',?,1,?,?)"
          )
          .run(workspaceId, userId, now, now, now);
      } finally {
        database.close();
      }
    }
    await joinMember(jo);
    const target = { ...fx.restore1, workspaceId, backupId: await fx.backupNow() };
    await joinMember(lee, jo);
    await fx.archiveNow();
    const reviewed = await inspectWorkspaceRestoreComparison(dataRoot, target);
    const requestId = randomUUID();
    const command = { ...target, requestId, confirmedChoice: reviewed.canonicalChoice! };
    const { attemptKey } = await restoreWorkspaceWithChoice(dataRoot, command);
    const inspect = () =>
      inspectWorkspaceRestoreAttemptInventories(dataRoot, { ...fx.restore1, ...attemptKey });
    const attempt = () =>
      inspectWorkspaceRestoreAttempt(dataRoot, {
        ...fx.restore1,
        workspaceId,
        selector: {
          restoreOriginalKey: attemptKey.restoreOriginalKey,
          w7Revision: attemptKey.w7Revision,
        },
      });
    const holds = () => inspectWorkspaceCurrentHolds(dataRoot, { ...fx.restore1, workspaceId });
    await shutdownAllCoreStorageClients({ drain: true });
    await shutdownFileWorker();
    const core = new Database(coreDbPath(dataRoot));
    try {
      expect(core.prepare("UPDATE users SET status='disabled' WHERE id=?").run(jo).changes).toBe(1);
    } finally {
      core.close();
    }
    expect((await inspect()).effectiveAccess).toEqual({
      resultingActiveMemberIds: [fx.admin1, jo].sort(),
      gainedMemberIds: [jo],
      lostMemberIds: [lee],
    });
    const before = await holds();
    expect(before.currentGeneration).toBe(2);
    expect(await attempt()).toMatchObject({
      state: 'completed',
      attempt: { requestId, requestedBy: fx.admin1, w7Revision: attemptKey.w7Revision },
      outcome: { kind: 'completed', toGeneration: 2, toRevision: before.currentRegistryRevision },
    });
    await shutdownAllCoreStorageClients({ drain: true });
    const altered = new Database(coreDbPath(dataRoot));
    try {
      expect(
        altered
          .prepare(
            "UPDATE idempotency_requests SET input_hash=? WHERE command_name='workspace.restore' AND request_id=?"
          )
          .run(sha256CanonicalJson({}), requestId).changes
      ).toBe(1);
    } finally {
      altered.close();
    }
    expect(await inspect()).toMatchObject({
      source: { status: 'verified' },
      predecessor: { status: 'verified' },
      effectiveAccess: null,
    });
    // A-PRT-106: two readable inventories cannot resolve contradictory completion evidence.
    const after = await attempt();
    expect.soft(after.state).toBe('uncertain');
    expect.soft(after.outcome.kind).toBe('uncertain');
    await expect.soft(restoreWorkspaceWithChoice(dataRoot, command)).rejects.toMatchObject({
      code: 'recovery_required',
      status: 409,
    });
    expect(await holds()).toMatchObject({
      currentGeneration: before.currentGeneration,
      currentRegistryRevision: before.currentRegistryRevision,
    });
  });

  it('reports exact stopped attempt evidence across restart after an interrupted switch and transitions to abandoned after reversal', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1 } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.canRestore).toBe(true);

    // Admit W7 directly and stop before W1 to simulate a crash during switch.
    const restoreRequestId = randomUUID();
    const restoreCommand = {
      workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      confirmedChoice: cmp.canonicalChoice!,
    };
    const preservationBackupId = allocateEntityId('wsbak');
    const client = getCoreStorageClient(dataRoot);
    const admitted = await client.withWorkspaceFreeze(workspaceId, async (withinFreeze) => {
      const preservation = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId,
        backupId: preservationBackupId,
        purpose: 'preservation',
        requestBinding: {
          command: 'workspace.backup-restore',
          requestId: restoreRequestId,
          actorId: caller1.userId,
          inputHash: sha256CanonicalJson(restoreCommand),
        },
        withinFreeze,
      });
      const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
      expect(serverPolicy.headRevisionId).not.toBeNull();
      return client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.restoreStartCommit, {
        caller: caller1,
        actor: fx.restore1.actor,
        start: {
          ...restoreCommand,
          dataRoot,
          expectedRegistryRevision: cmp.live.registryRevision,
          requestId: restoreRequestId,
          sourceManifestDigest: cmp.backup.manifestDigest,
          preservationBackupId,
          preservationManifestDigest: preservation.capture!.manifestDigest,
          expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
          serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
            { finite: [], writes: [] },
            { removed: [], blocked: [] }
          ),
        },
      });
    });
    expect(admitted.value.registryRevision).toBeGreaterThan(cmp.live.registryRevision);

    // Simulate process restart by draining and closing all storage clients.
    await shutdownAllCoreStorageClients({ drain: true });

    // Exact attempt inspection proves stopped state from durable W7 record (no stage-only guessing).
    const stoppedAttempt = await inspectWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore1,
      workspaceId,
      selector: { requestId: restoreRequestId },
    });
    expect(stoppedAttempt.state).toBe('stopped');
    expect(stoppedAttempt.outcome.kind).toBe('stopped');

    const holdsWhileStopped = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
    });
    expect(holdsWhileStopped.lifecycleState).toBe('restoring');
    expect(holdsWhileStopped.activeRestoringRequestId).toBe(restoreRequestId);

    // Reverse cleanly via exact-pinned abandonWorkspaceRestoreAttempt, restart again, and verify abandoned attempt evidence.
    const abandoned = await abandonWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore1,
      workspaceId,
      restoreOriginalKey: stoppedAttempt.attempt.restoreOriginalKey,
      w7Revision: stoppedAttempt.attempt.w7Revision,
      requestId: randomUUID(),
      reloadRecoveredWorkspace: undefined,
    });
    expect(abandoned.report.disposition).toBe('abandoned');

    await shutdownAllCoreStorageClients({ drain: true });

    const afterAbandon = await inspectWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore1,
      workspaceId,
      selector: { requestId: restoreRequestId },
    });
    expect(afterAbandon.state).toBe('abandoned');
    expect(afterAbandon.outcome).toMatchObject({ kind: 'abandoned', restoredToGeneration: 1 });

    const holdsAfterAbandon = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
    });
    expect(holdsAfterAbandon.lifecycleState).toBe('archived');
    expect(holdsAfterAbandon.currentGeneration).toBe(1);
    expect(holdsAfterAbandon.activeRestoringRequestId).toBeNull();
  });

  it('F1 Finding 1 & 3 (closed-scope replay): persists zero new fields in W7/W1 intent_json and returns proved W1 replay even when post-W1 scope is closed', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();
    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.canRestore).toBe(true);
    const reqId = randomUUID();
    const done = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: reqId,
      confirmedChoice: cmp.canonicalChoice!,
    });
    expect(done.report.disposition).toBe('restored');
    expect(done.attemptKey.w7Revision).toBeGreaterThan(0);

    // Inspect ACTUAL persisted W7 and W1 intent_json rows in core.sqlite!
    await shutdownAllCoreStorageClients({ drain: true });
    const core = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const w7Row = core
        .prepare(
          `SELECT intent_json FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = 'W7' AND original_key = ?`
        )
        .get(done.attemptKey.restoreOriginalKey) as { intent_json: string } | undefined;
      expect(w7Row).toBeDefined();
      const w7Intent = JSON.parse(w7Row!.intent_json) as Record<string, unknown>;
      expect('confirmedChoice' in w7Intent).toBe(false);
      expect(w7Intent.inputHash).toBe(
        sha256CanonicalJson({
          workspaceId,
          backupId,
          acknowledgeLostSafety: true,
          confirmedChoice: cmp.canonicalChoice!,
        })
      );

      const w1Row = core
        .prepare(
          `SELECT intent_json FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = 'W1'
             AND json_extract(intent_json, '$.restoreOriginalKey') = ?`
        )
        .get(done.attemptKey.restoreOriginalKey) as { intent_json: string } | undefined;
      expect(w1Row).toBeDefined();
      const w1Intent = JSON.parse(w1Row!.intent_json) as Record<string, unknown>;
      expect('captureEvidence' in w1Intent).toBe(false);
      expect('confirmedChoice' in w1Intent).toBe(false);
    } finally {
      core.close();
    }

    // Close the scope after W1 committed (simulating post-W1 refresh failure) -> replay MUST still
    // return proved completed W1 evidence while current holds separately show scope closed!
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
    const closedReplay = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: reqId,
      confirmedChoice: cmp.canonicalChoice!,
    });
    expect(closedReplay.report.disposition).toBe('restored');
    expect(closedReplay.report.nextAction).toBe('inspect');
    expect(closedReplay.attempt.state).toBe('completed');
    expect(closedReplay.attempt.outcome).toMatchObject({ kind: 'completed', toGeneration: 2 });

    const holds = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
    });
    expect(holds.scopeAdmitted).toBe(false);
    expect(holds.admissionFailureCheck).toBe('recovery');
  });

  it('F1 Finding 2 & 3 (pinned exact recovery writes + fresh proof): rejects wrong workspace/revision, isolates shared requestId across admins, refuses legacy choice-less or changed-authority W7, and finishes valid stopped W7 with a different finisher', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1, admin1, admin2, member1 } = fx;

    const { id: otherWorkspaceId } = await createWorkspaceOffMain(dataRoot, {
      caller: caller1,
      requestId: randomUUID(),
      name: 'Other Workspace',
    });

    // Add member1 before capture so we can later test changed Server User authority on stopped W7.
    await shutdownAllCoreStorageClients({ drain: true });
    const wsDb = new Database(fx.liveDbPath(1));
    try {
      const now = new Date().toISOString();
      wsDb
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
           VALUES (?, ?, 'active', ?, 1, ?, ?)`
        )
        .run(workspaceId, member1, now, now, now);
    } finally {
      wsDb.close();
    }

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // A legacy request lacks a choice, not a bound preservation.
    const { selector: stoppedKey, stopped } = await stopRestore(fx, backupId, 'legacy');
    const { restoreOriginalKey: legacyW7Key, w7Revision: legacyW7Rev } = stoppedKey;

    // W7 names a kept copy, but only W1 records its digest. A seal read today is not that record.
    expect(stopped.predecessor.preservationManifestDigest).toBeNull();
    const historical = await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
      ...fx.restore1,
      workspaceId,
      ...stoppedKey,
    });
    expect(historical.source.status).toBe('verified');
    expect(historical.predecessor).toMatchObject({
      status: 'unknown',
      expectedManifestDigest: null,
    });
    expect('inventory' in historical.predecessor).toBe(false);

    // Wrong workspaceId with valid restoreOriginalKey MUST be refused!
    await expect(
      inspectWorkspaceRestoreAttempt(dataRoot, {
        ...fx.restore1,
        workspaceId: otherWorkspaceId,
        selector: { restoreOriginalKey: legacyW7Key, w7Revision: legacyW7Rev },
      })
    ).rejects.toMatchObject({ code: 'not_found' });

    // Wrong/stale w7Revision MUST be refused!
    await expect(
      finishWorkspaceRestoreAttempt(dataRoot, {
        ...fx.restore2,
        workspaceId,
        restoreOriginalKey: legacyW7Key,
        w7Revision: legacyW7Rev + 99,
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'not_found' });

    // Legacy choice-less W7 refused by choice-bound finish!
    await expect(
      finishWorkspaceRestoreAttempt(dataRoot, {
        ...fx.restore2,
        workspaceId,
        restoreOriginalKey: legacyW7Key,
        w7Revision: legacyW7Rev,
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({
      code: 'recovery_required',
      details: { reason: 'restore_choice_unverified' },
    });

    // Safe abandonment via exact pinned port works and records acting admin separately.
    const sharedAbandonReqId = randomUUID();
    const abandonedLegacy = await abandonWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore2,
      workspaceId,
      restoreOriginalKey: legacyW7Key,
      w7Revision: legacyW7Rev,
      requestId: sharedAbandonReqId,
    });
    expect(abandonedLegacy.report.disposition).toBe('abandoned');
    expect(abandonedLegacy.abandonedBy).toEqual({ userId: admin2, requestId: sharedAbandonReqId });

    // Replaying caller2's sharedAbandonReqId with a different w7Revision MUST fail with idempotency_key_conflict!
    await expect(
      abandonWorkspaceRestoreAttempt(dataRoot, {
        ...fx.restore2,
        workspaceId,
        restoreOriginalKey: legacyW7Key,
        w7Revision: legacyW7Rev + 1,
        requestId: sharedAbandonReqId,
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // --- Case B: Choice-bound stopped W7 where authority changes AFTER W7 MUST be refused on finish ---
    const { restoreOriginalKey: changedW7Key, w7Revision: changedW7Rev } = (
      await stopRestore(fx, backupId, 'reviewed')
    ).selector;

    // Disable member1 on Server AFTER W7 admitted -> access projection changed!
    await shutdownAllCoreStorageClients({ drain: true });
    const coreDisable = new Database(coreDbPath(dataRoot));
    try {
      coreDisable.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(member1);
    } finally {
      coreDisable.close();
    }

    await expect(
      finishWorkspaceRestoreAttempt(dataRoot, {
        ...fx.restore2,
        workspaceId,
        restoreOriginalKey: changedW7Key,
        w7Revision: changedW7Rev,
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'restore_choice_changed' },
    });

    // Admin 1 can use the EXACT same sharedAbandonReqId that Admin 2 used earlier (actor isolation)!
    const abandonedChanged = await abandonWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore1,
      workspaceId,
      restoreOriginalKey: changedW7Key,
      w7Revision: changedW7Rev,
      requestId: sharedAbandonReqId,
    });
    expect(abandonedChanged.report.disposition).toBe('abandoned');
    expect(abandonedChanged.abandonedBy).toEqual({ userId: admin1, requestId: sharedAbandonReqId });

    // --- Case C: Unchanged choice-bound stopped W7 finished by a DIFFERENT administrator (caller2) ---
    const { selector, digest } = await stopRestore(fx, backupId, 'reviewed');
    const { restoreOriginalKey: validW7Key, w7Revision: validW7Rev } = selector;
    const finishReqId = randomUUID();

    const finished = await finishWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore2,
      workspaceId,
      restoreOriginalKey: validW7Key,
      w7Revision: validW7Rev,
      requestId: finishReqId,
    });
    expect(finished.report.disposition).toBe('restored');
    expect(finished.attempt.attempt.requestedBy).toBe(admin1);
    expect(finished.attempt.predecessor.preservationManifestDigest).toBe(digest);
    expect(finished.attempt.attempt.finishedBy).toEqual({ id: admin2, requestId: finishReqId });
    expect(finished.attempt.outcome).toMatchObject({ kind: 'completed', toGeneration: 2 });

    // Retrying finish after completion resolves completed W1 first without re-replacing!
    const finishReplay = await finishWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore2,
      workspaceId,
      restoreOriginalKey: validW7Key,
      w7Revision: validW7Rev,
      requestId: finishReqId,
    });
    expect(finishReplay.report.disposition).toBe('restored');
    expect(finishReplay.attempt.outcome).toMatchObject({ kind: 'completed', toGeneration: 2 });
    expect(finishReplay.attempt.attempt).toEqual(finished.attempt.attempt);
  });

  it('A-FLT-64: a verified preservation for another request cannot authorize publication', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1: caller } = fx;
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.canRestore).toBe(true);
    expect(cmp.canonicalChoice).not.toBeNull();
    expect(cmp.live.generation).toBe(1);

    const command = {
      workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      confirmedChoice: cmp.canonicalChoice!,
    };
    const requestId = randomUUID();
    const otherRequestId = randomUUID();
    const otherBinding = {
      command: 'workspace.backup-restore' as const,
      requestId: otherRequestId,
      actorId: caller.userId,
      inputHash: sha256CanonicalJson(command),
    };
    const matchingBinding = {
      command: 'workspace.backup-restore' as const,
      requestId,
      actorId: caller.userId,
      inputHash: sha256CanonicalJson(command),
    };
    const preservationBackupId = allocateEntityId('wsbak');
    const backupPath = workspaceBackupDir(dataRoot, workspaceId, preservationBackupId);
    const client = getCoreStorageClient(dataRoot);
    const noOpNarrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(
      { finite: [], writes: [] },
      { removed: [], blocked: [] }
    );

    // 1. Capture a genuine owner-sealed preservation bound to another request, verify it is valid
    // in its own right, and prove W7 itself refuses it with 409 recovery_required and no state change.
    const otherCapture = await client.withWorkspaceFreeze(workspaceId, (withinFreeze) =>
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId,
        backupId: preservationBackupId,
        purpose: 'preservation',
        requestBinding: otherBinding,
        withinFreeze,
      })
    );
    const verifyOtherKept = () =>
      fileWorkerVerifyWorkspaceBackup({
        dataRoot,
        workspaceId,
        backupId: preservationBackupId,
        expectedPurposes: ['preservation'],
        expectedSourceGeneration: 1,
        expectedRequest: otherBinding,
      });
    const otherKept = await verifyOtherKept();
    expect(otherKept.manifest.capturedRevision).toBe(cmp.live.registryRevision);
    expect(otherKept.manifest.request?.requestId).toBe(otherRequestId);
    expect(otherKept.manifest.request?.requestId).not.toBe(requestId);
    expect(otherKept.manifestDigest).toBe(otherCapture.capture!.manifestDigest);

    const serverPolicyBeforeW7 = await admittedServerPolicyWithHead(dataRoot);
    expect(serverPolicyBeforeW7.headRevisionId).not.toBeNull();
    await expect(
      client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.restoreStartCommit, {
        caller,
        actor: fx.restore1.actor,
        start: {
          ...command,
          dataRoot,
          expectedRegistryRevision: cmp.live.registryRevision,
          requestId,
          sourceManifestDigest: cmp.backup.manifestDigest,
          preservationBackupId,
          preservationManifestDigest: otherKept.manifestDigest,
          expectedServerPolicyHeadRevisionId: serverPolicyBeforeW7.headRevisionId!,
          serverPolicyNarrowingDigest: noOpNarrowingDigest,
        },
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(
      await inspectWorkspaceCurrentHolds(dataRoot, { ...fx.restore1, workspaceId })
    ).toMatchObject({
      lifecycleState: 'archived',
      currentGeneration: 1,
      currentRegistryRevision: cmp.live.registryRevision,
      activeRestoringRequestId: null,
    });

    // 2. Separately admit a correctly bound W7 with the same preservationBackupId, verify stopped
    // state and original kept copy, then substitute the genuine other-request bundle via TA-6 fault
    // injection on isolated copies (preserving the original bundle) so finish verifies and refuses it.
    const isolatedCopiesDir = mkdtempSync(join(tmpdir(), 'openkit-restore-other-req-'));
    roots.push(isolatedCopiesDir);
    const otherBundleCopy = join(isolatedCopiesDir, 'other-request-bundle');
    const originalBundleCopy = join(isolatedCopiesDir, 'original-request-bundle');
    cpSync(backupPath, otherBundleCopy, { recursive: true });
    rmSync(backupPath, { recursive: true, force: true });

    const { value, matchingDigest } = await client.withWorkspaceFreeze(
      workspaceId,
      async (withinFreeze) => {
        const { capture } = await captureWorkspaceBackupOffMain(dataRoot, {
          caller: CORE_CALLER,
          workspaceId,
          backupId: preservationBackupId,
          purpose: 'preservation',
          requestBinding: matchingBinding,
          withinFreeze,
        });
        const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
        expect(serverPolicy.headRevisionId).not.toBeNull();
        const admittedW7 = await client.write(
          coreTarget(dataRoot),
          workspaceStorageOperations.ops.restoreStartCommit,
          {
            caller,
            actor: fx.restore1.actor,
            start: {
              ...command,
              dataRoot,
              expectedRegistryRevision: cmp.live.registryRevision,
              requestId,
              sourceManifestDigest: cmp.backup.manifestDigest,
              preservationBackupId,
              preservationManifestDigest: capture!.manifestDigest,
              expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
              serverPolicyNarrowingDigest: noOpNarrowingDigest,
            },
          }
        );
        return { value: admittedW7.value, matchingDigest: capture!.manifestDigest };
      }
    );
    const selector = {
      restoreOriginalKey: `workspace-w7:${workspaceId}:${caller.userId}:${requestId}`,
      w7Revision: value.registryRevision,
    };
    expect(selector.w7Revision).toBe(cmp.live.registryRevision + 1);
    const stopped = await inspectWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore1,
      workspaceId,
      selector,
    });
    expect(stopped).toMatchObject({
      workspaceId,
      state: 'stopped',
      attempt: { ...selector, requestId, requestedBy: caller.userId },
      source: { backupId, manifestDigest: cmp.backup.manifestDigest, currentlyAvailable: true },
      predecessor: { fromGeneration: 1, preservationBackupId },
    });
    const originalKept = await fileWorkerVerifyWorkspaceBackup({
      dataRoot,
      workspaceId,
      backupId: preservationBackupId,
      expectedPurposes: ['preservation'],
      expectedSourceGeneration: 1,
      expectedRequest: matchingBinding,
    });
    expect(originalKept.manifest.capturedRevision).toBe(cmp.live.registryRevision);
    expect(originalKept.manifest.request?.requestId).toBe(requestId);
    expect(originalKept.manifestDigest).toBe(matchingDigest);

    // TA-6 post-admission fault injection: preserve the original matching bundle and substitute
    // the whole genuine owner-sealed bundle for the other request with the same backupId.
    renameSync(backupPath, originalBundleCopy);
    cpSync(otherBundleCopy, backupPath, { recursive: true });
    expect(existsSync(originalBundleCopy)).toBe(true);

    const substitutedKept = await verifyOtherKept();
    expect(substitutedKept.manifest.capturedRevision).toBe(cmp.live.registryRevision);
    expect(substitutedKept.manifest.request?.requestId).toBe(otherRequestId);
    expect(substitutedKept.manifest.request?.requestId).not.toBe(requestId);
    expect(substitutedKept.manifestDigest).toBe(otherKept.manifestDigest);

    await expect
      .soft(
        finishWorkspaceRestoreAttempt(dataRoot, {
          ...fx.restore2,
          workspaceId,
          ...selector,
          requestId: randomUUID(),
        }).then(({ report }) => report.disposition)
      )
      .rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    const after = await inspectWorkspaceCurrentHolds(dataRoot, { ...fx.restore1, workspaceId });
    expect.soft(after).toMatchObject({
      lifecycleState: 'restoring',
      currentGeneration: 1,
      currentRegistryRevision: selector.w7Revision,
      activeRestoringRequestId: stopped.attempt.requestId,
    });
    expect((await verifyOtherKept()).manifestDigest).toBe(otherKept.manifestDigest);
    expect(existsSync(originalBundleCopy)).toBe(true);
  });

  it('F1 Finding 4: distinguishes failed damage inspection from clean/damaged state and blocks replacement', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // Clean live Workspace: liveDamage.status === 'clean' and canRestore === true.
    const cleanCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cleanCmp.coverage.liveDamage.status).toBe('clean');
    expect(cleanCmp.canRestore).toBe(true);

    // Make live DB unreadable, then inject a failing damageInspector (simulating worker/IO failure).
    await shutdownAllCoreStorageClients({ drain: true });
    rmSync(`${fx.liveDbPath(1)}-wal`, { force: true });
    rmSync(`${fx.liveDbPath(1)}-shm`, { force: true });
    writeFileSync(fx.liveDbPath(1), 'unreadable bytes '.repeat(32));

    const failingInspector = async () => {
      throw new Error('simulated EIO during damage probe');
    };
    const failedCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      damageInspector: failingInspector,
    });
    expect(failedCmp.coverage.liveDamage.status).toBe('inspection_failed');
    expect(failedCmp.coverage.liveDamage.damaged).toBe(false);
    expect(failedCmp.coverage.liveDamage.damageDigest).toBeNull();
    expect(failedCmp.coverage.liveDamage.inspectionFailureReason).toBeTruthy();
    expect(failedCmp.canRestore).toBe(false);
    expect(failedCmp.canonicalChoice).toBeNull();
    expect(failedCmp.blockers.map((b) => b.code)).toContain('live_damage_inspection_failed');

    // Attempting replacement when exclusion-time damage inspection fails MUST block and leave gen 1 untouched!
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: cleanCmp.canonicalChoice!,
        damageInspector: failingInspector,
      })
    ).rejects.toMatchObject({
      code: 'recovery_required',
      details: { reason: 'live_damage_inspection_failed' },
    });

    const holds = await inspectWorkspaceCurrentHolds(dataRoot, {
      ...fx.restore1,
      workspaceId,
    });
    expect(holds.lifecycleState).toBe('archived');
    expect(holds.currentGeneration).toBe(1);
  });

  it('A-FLT-64: runs damage probe unconditionally on readable DB, refuses stale acceptance with 409 restore_choice_changed after second damage, and preserves both damaged files', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1, admin1 } = fx;

    // Seed two real file-backed Workspace Artifacts whose payload bytes are integrity-checked by
    // findWorkspaceDamage while SQLite and every inventory family remain completely readable.
    const liveDir = workspaceLiveDir(dataRoot, workspaceId);
    const content1 = 'original-artifact-one';
    const content2 = 'original-artifact-two';
    const uploadArtifact = async (title: string, text: string) => {
      const digest = `sha256:${sha256Hex(text)}`;
      const imported = await withUploadedFile(
        {
          dataRoot,
          workspaceId,
          admission: new FileStorageAdmission(dataRoot, () => 0n),
          source: Readable.from([Buffer.from(text, 'utf8')]),
          byteLength: Buffer.byteLength(text, 'utf8'),
          contentDigest: digest,
        },
        (payloadPath) =>
          importArtifact(workspaceHistory(dataRoot, workspaceId, caller1), {
            actor: { kind: 'user', id: admin1 },
            requestId: randomUUID(),
            title,
            mediaType: 'text/plain',
            byteLength: Buffer.byteLength(text, 'utf8'),
            contentDigest: digest,
            payloadPath,
          })
      );
      return artifactFilePayloadPath(liveDir, imported.artifactId, imported.artifactVersion);
    };
    const file1Abs = await uploadArtifact('Artifact One', content1);
    const file2Abs = await uploadArtifact('Artifact Two', content2);

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // Corrupt ONLY file 1 while SQLite and every family table remain completely readable!
    const damaged1 = 'CORRUPTED-FIRST-FILE!';
    writeFileSync(file1Abs, damaged1, 'utf8');

    const preview1 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(preview1.live.inventory.readable).toBe(true);
    expect(preview1.live.inventory.unreadableFamilies).toEqual([]);
    expect(preview1.coverage.liveDamage.status).toBe('damaged');
    expect(preview1.coverage.liveDamage.damaged).toBe(true);
    expect(preview1.coverage.liveDamage.damageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(preview1.canRestore).toBe(false);
    expect(preview1.blockers.map((b) => b.code)).toContain('live_damage_unaccepted');
    const firstDigest = preview1.coverage.liveDamage.damageDigest!;

    const accepted1 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      acceptDamagedState: firstDigest,
    });
    expect(accepted1.canRestore).toBe(true);
    expect(accepted1.canonicalChoice).not.toBeNull();

    // Corrupt file 2 AFTER review1, BEFORE executing restore.
    const damaged2 = 'CORRUPTED-SECOND-FILE';
    writeFileSync(file2Abs, damaged2, 'utf8');

    // Stale reviewed choice (C1 + D1) MUST be refused with HTTP 409 conflict, reason restore_choice_changed!
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: accepted1.canonicalChoice!,
        acceptDamagedState: firstDigest,
      })
    ).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
      details: { reason: 'restore_choice_changed' },
    });

    // Fresh preview blocks with a DIFFERENT damageDigest (D2 !== D1) and BOTH damaged files intact!
    const preview2 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      acceptDamagedState: firstDigest,
    });
    expect(preview2.canRestore).toBe(false);
    expect(preview2.blockers.map((b) => b.code)).toContain('live_damage_unaccepted');
    expect(preview2.coverage.liveDamage.damageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(preview2.coverage.liveDamage.damageDigest).not.toBe(firstDigest);
    expect(readFileSync(file1Abs, 'utf8')).toBe(damaged1);
    expect(readFileSync(file2Abs, 'utf8')).toBe(damaged2);

    // Accepting D2 + C2 succeeds and restores the original clean files from backup.
    const secondDigest = preview2.coverage.liveDamage.damageDigest!;
    const accepted2 = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      acceptDamagedState: secondDigest,
    });
    expect(accepted2.canRestore).toBe(true);
    const restored = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: randomUUID(),
      confirmedChoice: accepted2.canonicalChoice!,
      acceptDamagedState: secondDigest,
    });
    expect(restored.report.disposition).toBe('restored');
    expect(readFileSync(file1Abs, 'utf8')).toBe(content1);
    expect(readFileSync(file2Abs, 'utf8')).toBe(content2);
    await fx.archiveNow();
    await expect(
      inspectWorkspaceRestoreComparison(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId: restored.attempt.predecessor.preservationBackupId!,
      })
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
  });

  it('Fact 4 historical inventory read: verifies source and predecessor independently by exact attempt + digest and separates gone, damaged, and digest_mismatch', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1 } = fx;

    const otherBackupId = await fx.backupNow();
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.canRestore).toBe(true);
    const done = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: randomUUID(),
      confirmedChoice: cmp.canonicalChoice!,
    });
    expect(done.report.disposition).toBe('restored');

    // Restart storage workers and verify BOTH source and predecessor independently.
    await shutdownAllCoreStorageClients({ drain: true });
    const both = await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
      ...fx.restore1,
      workspaceId,
      restoreOriginalKey: done.attemptKey.restoreOriginalKey,
      w7Revision: done.attemptKey.w7Revision,
    });
    expect(both.source.status).toBe('verified');
    expect(both.predecessor.status).toBe('verified');
    if (both.source.status === 'verified') {
      expect(both.source.backupId).toBe(backupId);
      expect(both.source.inventory.readable).toBe(true);
      expect(both.source.inventory.permittedThreadIds).not.toBeNull();
    }
    if (both.predecessor.status === 'verified') {
      expect(both.predecessor.backupId).toBe(done.attempt.predecessor.preservationBackupId);
      expect(both.predecessor.inventory.readable).toBe(true);
    }

    // Wrong w7Revision MUST fail closed (404 not_found).
    await expect(
      inspectWorkspaceRestoreAttemptInventories(dataRoot, {
        ...fx.restore1,
        workspaceId,
        restoreOriginalKey: done.attemptKey.restoreOriginalKey,
        w7Revision: done.attemptKey.w7Revision + 99,
      })
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });

    // Remove ONLY the source backup -> source is 'gone' (zero inventory), predecessor stays 'verified'!
    await removeWorkspaceBackup(dataRoot, {
      caller: caller1,
      workspaceId,
      backupId,
      confirmation: `permanently-remove-workspace-backup:${backupId}`,
      requestId: randomUUID(),
    });
    const afterSourceGone = await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
      ...fx.restore1,
      workspaceId,
      restoreOriginalKey: done.attemptKey.restoreOriginalKey,
      w7Revision: done.attemptKey.w7Revision,
    });
    expect(afterSourceGone.source.status).toBe('gone');
    expect('inventory' in afterSourceGone.source).toBe(false);
    expect(afterSourceGone.predecessor.status).toBe('verified');

    // Substitute another valid sealed bundle into the source backup's directory -> 'digest_mismatch'!
    const srcDir = workspaceBackupDir(dataRoot, workspaceId, backupId);
    const otherDir = workspaceBackupDir(dataRoot, workspaceId, otherBackupId);
    cpSync(otherDir, srcDir, { recursive: true });
    const afterSubstituted = await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
      ...fx.restore1,
      workspaceId,
      restoreOriginalKey: done.attemptKey.restoreOriginalKey,
      w7Revision: done.attemptKey.w7Revision,
    });
    expect(afterSubstituted.source.status).toBe('digest_mismatch');
    expect('inventory' in afterSubstituted.source).toBe(false);

    // Corrupt a sealed file inside the kept predecessor -> predecessor is 'damaged' (zero inventory)!
    const predDir = workspaceBackupDir(
      dataRoot,
      workspaceId,
      done.attempt.predecessor.preservationBackupId!
    );
    writeFileSync(join(predDir, 'seal.json'), '{"corrupt":true}', 'utf8');
    const afterPredecessorDamaged = await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
      ...fx.restore1,
      workspaceId,
      restoreOriginalKey: done.attemptKey.restoreOriginalKey,
      w7Revision: done.attemptKey.w7Revision,
    });
    expect(afterPredecessorDamaged.predecessor.status).toBe('damaged');
    expect('inventory' in afterPredecessorDamaged.predecessor).toBe(false);
  });

  it('A-POL-75 per-side Thread disclosure: evaluates each side Policy independently and fails closed when settings are unreadable', async () => {
    const fx = await createScopedPolicyRestoreFixture(roots);
    const { dataRoot, workspaceId, admin1, member1, threadId } = fx;
    const backupId = await fx.backupNow();
    const restricted = managedBoundaryDocument(
      workspaceId,
      admin1,
      member1,
      threadId,
      '2026-12-27T00:00:00.000Z'
    );
    await fx.publishWorkspacePolicy(restricted);
    await fx.archiveNow();

    // Backup side (unrestricted) allows caller1; live side (managed-boundary for member1 only) DENIES caller1!
    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.backup.inventory.permittedThreadIds).toContain(threadId);
    expect(cmp.live.inventory.permittedThreadIds).not.toBeNull();
    expect(cmp.live.inventory.permittedThreadIds).not.toContain(threadId);

    // Damage only the selected SQLite workspace.settings/default row. The live restriction must still be enforced.
    const settingsKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    await shutdownAllCoreStorageClients({ drain: true });
    let settingsRevisionId = '';
    let settingsDigest = '';
    let originalRequiredFeaturesJson = '';
    {
      const db = new Database(fx.liveDbPath(1));
      try {
        const sql = toConfigSqlHandle(db);
        const head = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, settingsKey);
        expect(head).not.toBeNull();
        settingsRevisionId = head!.revisionId;
        settingsDigest = head!.documentDigest;
        const bodyRow = db
          .prepare(
            `SELECT required_features_json FROM config_workspace_settings_bodies
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings'
               AND instance_id = 'default' AND revision_id = ?`
          )
          .get(workspaceId, settingsRevisionId) as
          | { readonly required_features_json: string }
          | undefined;
        expect(bodyRow).toBeDefined();
        originalRequiredFeaturesJson = bodyRow!.required_features_json;
        expect(
          db
            .prepare(
              `UPDATE config_workspace_settings_bodies
               SET required_features_json = '{ not valid json !!!'
               WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings'
                 AND instance_id = 'default' AND revision_id = ?`
            )
            .run(workspaceId, settingsRevisionId).changes
        ).toBe(1);
      } finally {
        db.close();
      }
    }
    const corruptCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(corruptCmp.live.inventory.unreadableFamilies).toContain('settings');
    expect(corruptCmp.live.inventory.unreadableFamilies).not.toContain('policy');
    expect(corruptCmp.live.inventory.settings.policyStatementsDigest).toBe(
      policyDigest(restricted)
    );
    expect(corruptCmp.live.inventory.permittedThreadIds).not.toBeNull();
    expect(corruptCmp.live.inventory.permittedThreadIds).not.toContain(threadId);
    expect(corruptCmp.backup.inventory.permittedThreadIds).toContain(threadId);

    // With the exact healthy settings selection restored, loss of the live head alone makes disclosure unknown.
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const db = new Database(fx.liveDbPath(1));
      try {
        expect(
          db
            .prepare(
              `UPDATE config_workspace_settings_bodies
               SET required_features_json = ?
               WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings'
                 AND instance_id = 'default' AND revision_id = ?`
            )
            .run(originalRequiredFeaturesJson, workspaceId, settingsRevisionId).changes
        ).toBe(1);
        const restoredHead = readConfigHeadInTx(
          toConfigSqlHandle(db),
          workspaceSettingsKindDescriptor,
          settingsKey
        );
        expect(restoredHead?.revisionId).toBe(settingsRevisionId);
        expect(restoredHead?.documentDigest).toBe(settingsDigest);
      } finally {
        db.close();
      }
    }
    await removeRestorePolicyHead(fx.liveDbPath(1), workspaceId);
    const missing = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(missing.live.inventory.unreadableFamilies).toContain('policy');
    expect(missing.live.inventory.unreadableFamilies).not.toContain('settings');
    expect(missing.live.inventory.permittedThreadIds).toBeNull();
    expect(missing.backup.inventory.permittedThreadIds).toContain(threadId);
  });

  it('Choice hash binds external links vs collected bytes, Vault reference rotations/withdrawals, partial unreadability, and exposes typed needsNewReview on legacy stopped W7', async () => {
    const fx = await createRestoreFixture();
    const { dataRoot, workspaceId, caller1 } = fx;

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    const baseCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(baseCmp.canonicalChoice).not.toBeNull();
    const baseChoiceHash = sha256CanonicalJson(baseCmp.canonicalChoice);

    // 1. Publish an external link in SQLite workspace.data-sources/default via the owner (distinct from collected bytes in files/).
    const dataSourcesKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.data-sources' as const,
      instanceId: 'default',
    };
    await shutdownAllCoreStorageClients({ drain: true });
    let publishedDataSourcesRevisionId = '';
    let publishedDataSourcesDigest = '';
    {
      const db = new Database(fx.liveDbPath(1));
      try {
        const sql = toConfigSqlHandle(db);
        const dsHead = readConfigHeadInTx(sql, workspaceDataSourcesKindDescriptor, dataSourcesKey);
        const published = publishConfigRevisionInTx(sql, workspaceDataSourcesKindDescriptor, {
          key: dataSourcesKey,
          expectedReadSet: {
            expectedRevision: dsHead?.revisionId ?? null,
            targetGeneration: '1',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: WorkspaceDataSourcesConfigV2Schema.parse({
            schemaVersion: 2,
            sources: [
              {
                id: 'repo-main',
                kind: 'git',
                displayName: 'Main Repo',
                status: 'active',
                access: 'read-only',
                sensitivity: 'internal',
                allowedSlotKinds: ['worktree'],
                repository: { role: 'primary', worktreeMode: 'public-readonly' },
                locator: {
                  kind: 'git',
                  url: 'https://example.test/openkit/repo.git',
                  commit: 'a'.repeat(40),
                },
              },
            ],
          }),
          proposer: { kind: 'user', id: caller1.userId },
          reason: 'Attach external git repository source',
          recordDecision: () => ({
            decisionId: allocateEntityId('pd'),
            auditEventId: allocateEntityId('aud'),
          }),
          publishedAt: new Date().toISOString(),
          targetGeneration: '1',
          requestKey: randomUUID(),
          inputHash: sha256CanonicalJson({ workspaceId, step: 'repo-main' }),
        });
        publishedDataSourcesRevisionId = published.revision.revisionId;
        publishedDataSourcesDigest = published.revision.documentDigest;
      } finally {
        db.close();
      }
    }
    const linkCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(linkCmp.live.inventory.externalLinks).toHaveLength(1);
    expect(linkCmp.live.inventory.externalLinks[0]).toMatchObject({
      id: 'repo-main',
      kind: 'git',
    });
    expect(linkCmp.live.inventory.files).toEqual([]);
    const linkChoiceHash = sha256CanonicalJson(linkCmp.canonicalChoice);
    expect(linkChoiceHash).not.toBe(baseChoiceHash);

    // A-VLT-30/34. Compare successive snapshots to distinguish rotation from withdrawal.
    const refId = allocateEntityId('vault');
    const capturedAt = Date.parse(baseCmp.backup.capturedAt);
    const createdAt = new Date(capturedAt + 1).toISOString();
    const rotatedAt = new Date(capturedAt + 2).toISOString();
    const endedAt = new Date(capturedAt + 3).toISOString();
    const inspectAfterChange = async (
      sql: string,
      at: string,
      extraParams: Record<string, unknown> = {}
    ) => {
      await shutdownAllCoreStorageClients({ drain: true });
      const db = new Database(fx.liveDbPath(1));
      try {
        expect(db.prepare(sql).run({ refId, at, ...extraParams }).changes).toBe(1);
      } finally {
        db.close();
      }
      const comparison = await inspectWorkspaceRestoreComparison(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
      });
      expect(comparison.canonicalChoice).not.toBeNull();
      // The selected backup predates the reference throughout all three changes.
      expect(comparison.vaultChanges).toEqual({
        addedAfterCaptureReferenceIds: [refId],
        rotatedAfterCaptureReferenceIds: [],
        withdrawnAfterCaptureReferenceIds: [],
      });
      return comparison;
    };

    const added = await inspectAfterChange(
      `INSERT INTO vault_references
         (reference_id, display_name, secret_kind, status, current_version, created_at, updated_at)
       VALUES (@refId, 'Secret Label', 'api_key', 'active', 1, @at, @at)`,
      createdAt
    );
    const v1 = {
      referenceId: refId,
      secretKind: 'api_key',
      status: 'active',
      currentVersion: 1,
      updatedAt: createdAt,
      endedAt: null,
    };
    const addedRefs = added.live.inventory.vaultMetadata.references;
    // Exact metadata excludes the display label and even the presence of material.
    expect(addedRefs).toStrictEqual([v1]);

    const rotated = await inspectAfterChange(
      'UPDATE vault_references SET current_version = 2, updated_at = @at WHERE reference_id = @refId',
      rotatedAt
    );
    const v2 = { ...v1, currentVersion: 2, updatedAt: rotatedAt };
    const rotatedRefs = rotated.live.inventory.vaultMetadata.references;
    expect(rotatedRefs).toStrictEqual([v2]);
    expect(
      compareVaultReferenceMetadataSnapshots({ backup: addedRefs, live: rotatedRefs })
    ).toEqual({
      readable: true,
      backupReferences: [v1],
      liveReferences: [v2],
      addedAfterCaptureReferenceIds: [],
      rotatedAfterCaptureReferenceIds: [refId],
      withdrawnAfterCaptureReferenceIds: [],
    });

    const expectedEndedBy = { kind: 'user', id: caller1.userId } as const;
    const withdrawn = await inspectAfterChange(
      `UPDATE vault_references
       SET status = 'revoked', updated_at = @at, ended_at = @at,
           ended_by_json = @endedByJson, ended_reason = 'withdrawn'
       WHERE reference_id = @refId`,
      endedAt,
      { endedByJson: JSON.stringify(expectedEndedBy) }
    );
    const revoked = { ...v2, status: 'revoked', updatedAt: endedAt, endedAt };
    const withdrawnRefs = withdrawn.live.inventory.vaultMetadata.references;
    expect(withdrawnRefs).toStrictEqual([revoked]);
    expect(
      compareVaultReferenceMetadataSnapshots({ backup: rotatedRefs, live: withdrawnRefs })
    ).toEqual({
      readable: true,
      backupReferences: [v2],
      liveReferences: [revoked],
      addedAfterCaptureReferenceIds: [],
      rotatedAfterCaptureReferenceIds: [],
      withdrawnAfterCaptureReferenceIds: [refId],
    });
    expect(linkCmp.canonicalChoice).not.toBeNull();
    const hashes = [linkCmp, added, rotated, withdrawn].map((cmp) =>
      sha256CanonicalJson(cmp.canonicalChoice)
    );
    expect(new Set(hashes).size).toBe(4);

    // 3. Partial unreadability: corrupt only the selected SQLite workspace.data-sources/default row -> liveUnreadableFamilies includes 'data sources'.
    await shutdownAllCoreStorageClients({ drain: true });
    let originalLocatorJson = '';
    {
      const db = new Database(fx.liveDbPath(1));
      try {
        const dsRow = db
          .prepare(
            `SELECT locator_json FROM config_workspace_data_sources
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.data-sources'
               AND instance_id = 'default' AND revision_id = ? AND source_id = 'repo-main'`
          )
          .get(workspaceId, publishedDataSourcesRevisionId) as
          | { readonly locator_json: string }
          | undefined;
        expect(dsRow).toBeDefined();
        originalLocatorJson = dsRow!.locator_json;
        expect(
          db
            .prepare(
              `UPDATE config_workspace_data_sources
               SET locator_json = '{ corrupt data sources !!!'
               WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.data-sources'
                 AND instance_id = 'default' AND revision_id = ? AND source_id = 'repo-main'`
            )
            .run(workspaceId, publishedDataSourcesRevisionId).changes
        ).toBe(1);
      } finally {
        db.close();
      }
    }
    const partialCmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(partialCmp.live.inventory.unreadableFamilies).toContain('data sources');
    expect(sha256CanonicalJson(partialCmp.canonicalChoice)).not.toBe(
      sha256CanonicalJson(withdrawn.canonicalChoice)
    );

    // 4. Restore valid SQLite workspace.data-sources/default state before choice-less preservation capture.
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const db = new Database(fx.liveDbPath(1));
      try {
        expect(
          db
            .prepare(
              `UPDATE config_workspace_data_sources
               SET locator_json = ?
               WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.data-sources'
                 AND instance_id = 'default' AND revision_id = ? AND source_id = 'repo-main'`
            )
            .run(originalLocatorJson, workspaceId, publishedDataSourcesRevisionId).changes
        ).toBe(1);
        const restoredDs = readConfigHeadInTx(
          toConfigSqlHandle(db),
          workspaceDataSourcesKindDescriptor,
          dataSourcesKey
        );
        expect(restoredDs?.revisionId).toBe(publishedDataSourcesRevisionId);
        expect(restoredDs?.documentDigest).toBe(publishedDataSourcesDigest);
        const revokedRow = db
          .prepare('SELECT * FROM vault_references WHERE reference_id = ?')
          .get(refId) as VaultReferenceRow | undefined;
        expect(revokedRow).toBeDefined();
        const mappedRevoked = mapVaultReferenceRow(revokedRow!);
        expect(mappedRevoked).toMatchObject({
          referenceId: refId,
          status: 'revoked',
          currentVersion: 2,
          updatedAt: endedAt,
          endedAt,
          endedBy: expectedEndedBy,
          createdBy: null,
        });
      } finally {
        db.close();
      }
    }
    const legacyReqId = randomUUID();
    const legacyCommand = {
      workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      // No confirmedChoice -> legacy choice-less W7 hash!
    };
    const legacyPreservationBackupId = allocateEntityId('wsbak');
    const legacyClient = getCoreStorageClient(dataRoot);
    const admitted = await legacyClient.withWorkspaceFreeze(workspaceId, async (withinFreeze) => {
      const legacyPreservation = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId,
        backupId: legacyPreservationBackupId,
        purpose: 'preservation',
        requestBinding: {
          command: 'workspace.backup-restore',
          requestId: legacyReqId,
          actorId: caller1.userId,
          inputHash: sha256CanonicalJson(legacyCommand),
        },
        withinFreeze,
      });
      const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
      expect(serverPolicy.headRevisionId).not.toBeNull();
      return legacyClient.write(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.restoreStartCommit,
        {
          caller: caller1,
          actor: fx.restore1.actor,
          start: {
            ...legacyCommand,
            dataRoot,
            expectedRegistryRevision: baseCmp.live.registryRevision,
            requestId: legacyReqId,
            sourceManifestDigest: baseCmp.backup.manifestDigest,
            preservationBackupId: legacyPreservationBackupId,
            preservationManifestDigest: legacyPreservation.capture!.manifestDigest,
            expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
            serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
              { finite: [], writes: [] },
              { removed: [], blocked: [] }
            ),
          },
        }
      );
    });
    expect(admitted.value.lifecycleState).toBe('restoring');
    const stoppedLegacy = await inspectWorkspaceRestoreAttempt(dataRoot, {
      ...fx.restore1,
      workspaceId,
      selector: { requestId: legacyReqId },
    });
    expect(stoppedLegacy.state).toBe('stopped');
    expect(stoppedLegacy.outcome.kind).toBe('stopped');
    if (stoppedLegacy.outcome.kind === 'stopped') {
      expect(stoppedLegacy.outcome.needsNewReview).toEqual({
        required: true,
        reason: 'legacy_choice_less',
      });
    }
  });
});
