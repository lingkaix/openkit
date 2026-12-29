// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { createKnowledgeRetrievalOperations } from '../knowledge/knowledge-retrieval.js';
import { createKnowledgeUpkeepOperations } from '../knowledge/knowledge-upkeep.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import {
  createKnowledgeOperationImplementations,
  listWorkspaceNotebookMasksAsync,
  maskWorkspaceNotebookPageAsync,
  unmaskWorkspaceNotebookPagesAsync,
} from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { reviewedStorageRestore } from '../test-support/confirmed-workspace-restore.js';
import { exportWorkspaceOffMain } from '../workspace/export-service.js';
import { workspaceBackupDir } from '../workspace/workspace-backup-bundle.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import {
  inspectWorkspaceRestoreAttempt,
  inspectWorkspaceRestoreAttemptInventories,
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  await shutdownFileWorker();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
  }
});

function sha256Of(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function makeWorkspacePage(workspaceId: string, title: string, body: string): string {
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

async function openWorkspaceFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-knw-restore-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  applyNativeScopeMigrations(core.sqlite, 'core');
  const adminUserId = allocateEntityId('usr');
  core.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
       VALUES (?, 'Admin', 'admin@example.test', 1, 'human', 'active', 1734825600000, 1734825600000)`
    )
    .run(adminUserId);
  controlStoreFor(core.sqlite).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
  );
  core.sqlite.close();

  const caller = { kind: 'user' as const, userId: adminUserId, isDeploymentAdministrator: true };
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller,
    requestId: randomUUID(),
    name: 'Knowledge Restore Workspace',
  });
  const knowledgeOps = createKnowledgeOperationImplementations({
    dataRoot,
    reviewRequiredPageIds: () => [],
  });
  const upkeepOps = createKnowledgeUpkeepOperations({
    dataRoot,
    serverId: 'srv_restore_test',
  });
  const retrievalOps = createKnowledgeRetrievalOperations({
    dataRoot,
    serverId: 'srv_restore_test',
  });
  const actor: Actor = { kind: 'local', userId: adminUserId };
  const actorRef: ActorRef = { kind: 'user', id: adminUserId };
  const ctx: AdmittedOperationContext = {
    kind: 'public',
    actor,
    actorRef,
    caller,
    modelRole: null,
    scope: { kind: 'workspace', workspaceId },
    delivery: 'human',
    signal: new AbortController().signal,
  };

  const maskWithConfirm = async (pageId: string, baseRevision: string, reason: string) => {
    let confirmationDigest = '';
    try {
      await maskWorkspaceNotebookPageAsync(
        dataRoot,
        { workspaceId, pageId, baseRevision, reason, requestId: randomUUID() },
        ctx
      );
      throw new Error('Expected pre-confirmation refusal before masking.');
    } catch (error) {
      expect(error).toBeInstanceOf(OperationError);
      const opErr = error as OperationError;
      expect(opErr.code).toBe('cascade_confirmation_required');
      confirmationDigest = (opErr.details as { confirmationDigest: string }).confirmationDigest;
    }
    return maskWorkspaceNotebookPageAsync(
      dataRoot,
      {
        workspaceId,
        pageId,
        baseRevision,
        reason,
        confirmationDigest,
        requestId: randomUUID(),
      },
      ctx
    );
  };

  const backupNow = async () => {
    const backupId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller,
      workspaceId,
      backupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    return backupId;
  };

  const archiveNow = () =>
    archiveWorkspaceOffMain(dataRoot, {
      caller,
      workspaceId,
      requestId: randomUUID(),
      modelRole: null,
    });

  const liveDbPath = (generation = 1) =>
    workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, generation);

  const readCurrentScopeSchema = (revision: string) =>
    new KnowledgeNotebook({
      repositoryPath: join(workspaceLiveDir(dataRoot, workspaceId), 'knowledge', 'notebook.git'),
      selectedRevision: revision,
    }).readScopeSchema(revision);

  return {
    dataRoot,
    workspaceId,
    adminUserId,
    caller,
    restoreAuth: { actor: seedRestoreActor(dataRoot, caller), recheck: async () => {} },
    ctx,
    knowledgeOps,
    upkeepOps,
    retrievalOps,
    maskWithConfirm,
    backupNow,
    archiveNow,
    liveDbPath,
    readCurrentScopeSchema,
  };
}

function corruptLiveMaskDigest(dbPath: string): void {
  const sqlite = new Database(dbPath);
  try {
    sqlite.exec('DROP TRIGGER IF EXISTS notebook_suppressions_lift_only');
    sqlite.prepare('UPDATE notebook_suppressions SET source_references_json = \'[""]\'').run(); // write-time-exception: damage-class setup corrupts a Knowledge mask payload inside valid SQLite CHECK bounds so per-family decoding reports 'Knowledge masks'
    expect(sqlite.prepare('SELECT changes() AS count').get()).toEqual({ count: 1 });
  } finally {
    sqlite.close();
  }
}

function captureTime(dataRoot: string, workspaceId: string, backupId: string): string {
  const path = join(workspaceBackupDir(dataRoot, workspaceId, backupId), 'manifest.json');
  const { createdAt } = JSON.parse(readFileSync(path, 'utf8'));
  expect(createdAt).toEqual(expect.any(String));
  return createdAt;
}

function expectNoMaskAudit(dbPath: string, requestId: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    expect(
      db
        .prepare(
          "SELECT 1 FROM audit_events WHERE action = 'knowledge.notebook.mask' AND request_id = ?"
        )
        .all(requestId)
    ).toEqual([]);
  } finally {
    db.close();
  }
}

async function reviewedDamage(
  dataRoot: string,
  target: Parameters<typeof reviewedStorageRestore>[1],
  blocked: Awaited<ReturnType<typeof inspectWorkspaceRestoreComparison>>
) {
  expect(blocked.canRestore).toBe(false);
  expect(blocked.blockers).toContainEqual(
    expect.objectContaining({ code: 'live_damage_unaccepted' })
  );
  const { damageDigest, failedChecks } = blocked.coverage.liveDamage;
  expect(damageDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  const accepted = await inspectWorkspaceRestoreComparison(dataRoot, {
    ...target,
    acceptDamagedState: damageDigest!,
  });
  expect(accepted.canRestore, JSON.stringify(accepted.blockers)).toBe(true);
  expect(accepted.canonicalChoice).toMatchObject({
    workspaceId: target.workspaceId,
    backupId: target.backupId,
  });
  const choice = { ...target, confirmedChoice: accepted.canonicalChoice! };

  // A-FLT-64. A confirmed comparison alone never accepts damage.
  const refusal = restoreWorkspaceWithChoice(dataRoot, { ...choice, requestId: randomUUID() });
  await expect(refusal).rejects.toBeInstanceOf(OperationError);
  await expect(refusal).rejects.toMatchObject({
    code: 'workspace_damaged',
    details: { damageDigest, failedChecks },
  });
  return { ...choice, acceptDamagedState: damageDigest!, requestId: randomUUID() };
}

async function expectSchemaReplay(
  dataRoot: string,
  input: Parameters<typeof restoreWorkspaceWithChoice>[1],
  original: Awaited<ReturnType<typeof restoreWorkspaceWithChoice>>
) {
  const replayed = await restoreWorkspaceWithChoice(dataRoot, input);
  expect(original.attemptKey.requestId).toBe(input.requestId);
  expect(replayed.attemptKey).toEqual(original.attemptKey);
  const { restoreOriginalKey, w7Revision } = original.attemptKey;
  const inspected = await inspectWorkspaceRestoreAttempt(dataRoot, {
    caller: input.caller,
    actor: input.actor,
    recheck: input.recheck,
    workspaceId: input.workspaceId,
    selector: { restoreOriginalKey, w7Revision },
  });
  for (const { outcome } of [replayed.attempt, inspected]) {
    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed') {
      expect(outcome.knowledgeSchemaChange).toEqual(original.report.capture?.knowledgeSchemaChange);
    }
  }
  return replayed;
}

async function reportedCopies(
  fx: Awaited<ReturnType<typeof openWorkspaceFixture>>,
  backupId: string,
  attemptKey: Awaited<ReturnType<typeof restoreWorkspaceWithChoice>>['attemptKey']
) {
  const { dataRoot, caller, workspaceId } = fx;
  const evidence = await inspectWorkspaceRestoreAttempt(dataRoot, {
    caller,
    ...fx.restoreAuth,
    workspaceId,
    selector: {
      restoreOriginalKey: attemptKey.restoreOriginalKey,
      w7Revision: attemptKey.w7Revision,
    },
  });
  const capturedAt = captureTime(dataRoot, workspaceId, backupId);
  expect(evidence).toMatchObject({
    state: 'completed',
    attempt: { requestId: attemptKey.requestId, requestedBy: caller.userId },
    source: { backupId, capturedAt },
  });
  const { restoreOriginalKey, w7Revision } = evidence.attempt;
  const copies = await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
    caller,
    ...fx.restoreAuth,
    workspaceId,
    restoreOriginalKey,
    w7Revision,
  });
  expect(copies.source).toMatchObject({ status: 'verified', backupId, capturedAt });
  return copies;
}

describe('Workspace restore Knowledge masks and Scope Schema (A-KNW-28, A-KNW-29)', () => {
  it('restores captured masks and pages at capture point without merging post-backup masks', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps, maskWithConfirm } = fx;

    const initial = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    let rev = initial.notebookRevision;
    rev = (
      await knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: rev,
          path: 'keep.md',
          content: makeWorkspacePage(workspaceId, 'Keep', 'Visible keep alpha'),
          summary: 'Add keep',
        },
        ctx
      )
    ).notebookRevision;
    rev = (
      await knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: rev,
          path: 'before.md',
          content: makeWorkspacePage(workspaceId, 'Before', 'Secret before beta'),
          summary: 'Add before',
        },
        ctx
      )
    ).notebookRevision;
    rev = (
      await knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: rev,
          path: 'after.md',
          content: makeWorkspacePage(workspaceId, 'After', 'Visible at capture gamma'),
          summary: 'Add after',
        },
        ctx
      )
    ).notebookRevision;

    const indexed = await knowledgeOps['knowledge.notebook.update'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: rev,
        summary: 'Index the three pages',
        changes: [
          {
            path: 'index.md',
            content: [
              '---',
              'okf_version: "0.3"',
              '---',
              '# Notebook',
              '',
              '- [Keep](keep.md)',
              '- [Before](before.md)',
              '- [After](after.md)',
              '',
            ].join('\n'),
          },
        ],
      },
      ctx
    );
    const historicalRevision = indexed.notebookRevision;
    // Mask before.md BEFORE the backup.
    const maskedBefore = await maskWithConfirm(
      'before',
      historicalRevision,
      'Confidential before backup reason'
    );
    rev = maskedBefore.notebookRevision;

    const backupId = await fx.backupNow();

    // Mask after.md AFTER the backup.
    await maskWithConfirm('after', rev, 'Masked after backup reason');

    await fx.archiveNow();
    const comparison = await inspectWorkspaceRestoreComparison(dataRoot, {
      caller: fx.caller,
      ...fx.restoreAuth,
      workspaceId,
      backupId,
    });
    expect(comparison.backup.capturedAt).toBe(captureTime(dataRoot, workspaceId, backupId));
    expect(comparison.access.knowledgeMaskChange).toEqual({
      capturedMaskPageIds: ['before'],
      liveMaskPageIds: ['after', 'before'],
      lostLaterMaskPageIds: ['after'],
      restoredMaskPageIds: [],
    });
    const requestId = randomUUID();
    expect(comparison.canRestore).toBe(true);
    expect(comparison.canonicalChoice).toMatchObject({ workspaceId, backupId });
    const { report: restored, attemptKey } = await restoreWorkspaceWithChoice(dataRoot, {
      caller: fx.caller,
      ...fx.restoreAuth,
      workspaceId,
      backupId,
      requestId,
      confirmedChoice: comparison.canonicalChoice!,
    });
    expect(restored.disposition).toBe('restored');
    expect(restored.capture?.knowledgeSchemaChange?.status).toBe('unchanged');

    const copies = await reportedCopies(fx, backupId, attemptKey);
    expect(copies.source).toMatchObject({
      inventory: { knowledge: { activeMasks: [{ pageId: 'before' }] } },
    });
    const { predecessor } = copies;
    expect(predecessor.status).toBe('verified');
    if (predecessor.status === 'verified') {
      expect(predecessor.inventory.knowledge.activeMasks.map((mask) => mask.pageId).sort()).toEqual(
        ['after', 'before']
      );
    }

    // before.md stays masked (captured); after.md returns visible (post-backup mask reverted).
    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path).sort()).toEqual(['after.md', 'keep.md']);

    const search = async (query: string) => {
      const result = await fx.retrievalOps['knowledge.retrieval'](
        {
          workspaceId,
          query,
          sourceScope: 'workspace',
          limit: 10,
          pinnedReferences: [],
          states: ['active'],
        },
        ctx
      );
      return result.selected.map((item) => item.reference.objectId);
    };
    expect(await search('beta')).toEqual([]);
    expect(await search('gamma')).toEqual(['after']);
    expect(await search('alpha')).toEqual(['keep']);

    // Git keeps the original history. The sealed head itself excludes the captured mask.
    const notebook = new KnowledgeNotebook({
      repositoryPath: join(workspaceLiveDir(dataRoot, workspaceId), 'knowledge', 'notebook.git'),
      selectedRevision: listed.notebookRevision,
    });
    expect(notebook.readRevision(historicalRevision).files['before.md']).toContain(
      'Secret before beta'
    );
    expect(listed.notebookRevision).toBe(maskedBefore.notebookRevision);
    const head = notebook.readRevision(listed.notebookRevision).files;
    expect(Object.keys(head).sort()).toEqual(['after.md', 'index.md', 'keep.md']);
    expect(head['index.md']).toContain('[Keep](keep.md)');
    expect(head['index.md']).toContain('[After](after.md)');
    expect(head['index.md']).not.toContain('before.md');

    const masks = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masks.masks.map((m) => m.pageId)).toEqual(['before']);

    // Export keeps visible pages and never exports the captured mask or its reason.
    const exported = await exportWorkspaceOffMain({
      dataRoot,
      workspaceId,
      caller: fx.caller,
      requestId: randomUUID(),
      fileAdmission: new FileStorageAdmission(dataRoot, () => 1_000_000_000n),
    });
    const exportDir = join(
      dataRoot,
      'server',
      'exports',
      'workspaces',
      workspaceId,
      exported.exportId
    );
    const exportedText = readdirSync(exportDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
      .join('\n');
    expect(exportedText).toContain('Visible keep alpha');
    expect(exportedText).toContain('Visible at capture gamma');
    expect(exportedText).not.toContain('Secret before beta');
    expect(exportedText).not.toContain('Confidential before backup reason');
    expect(exportedText).not.toContain('Masked after backup reason');
    expect(exportedText).not.toContain('notebook_suppressions');
    expectNoMaskAudit(fx.liveDbPath(2), requestId);
  });

  it('keeps the captured lifted mask identity when another administrator restores it', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps, maskWithConfirm } = fx;

    const initial = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const created = await knowledgeOps['knowledge.notebook.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: initial.notebookRevision,
        path: 'secret.md',
        content: makeWorkspacePage(workspaceId, 'Secret', 'Sensitive secret kappa'),
        summary: 'Add secret',
      },
      ctx
    );

    // Mask p -> backup B1 (contains active mask M).
    const masked = await maskWithConfirm('secret', created.notebookRevision, 'Mask before B1');
    const b1 = await fx.backupNow();

    // Unmask p and restore p -> backup B2 (contains the SAME suppression_id M as lifted, plus visible p).
    const lifted = await unmaskWorkspaceNotebookPagesAsync(
      dataRoot,
      { workspaceId, pageIds: ['secret'], requestId: randomUUID() },
      ctx
    );
    expect(lifted.lifted).toHaveLength(1);
    expect(lifted.lifted[0]!.liftedAt).toEqual(expect.any(String));
    await knowledgeOps['knowledge.notebook.restore'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: masked.notebookRevision,
        fromRevision: lifted.lifted[0]!.lastRevision,
        pageIds: ['secret'],
        summary: 'Restore secret before B2',
      },
      ctx
    );
    const b2 = await fx.backupNow();

    // Restore B1 so p is actively masked again under M.
    await fx.archiveNow();
    const { report: restoredB1 } = await restoreWorkspaceWithChoice(dataRoot, {
      ...(await reviewedStorageRestore(dataRoot, {
        caller: fx.caller,
        ...fx.restoreAuth,
        workspaceId,
        backupId: b1,
      })),
      requestId: randomUUID(),
    });
    expect(restoredB1.disposition).toBe('restored');
    const masksAfterB1 = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masksAfterB1.masks.map((m) => m.pageId)).toEqual(['secret']);

    expect(masksAfterB1.masks[0]?.suppressionId).toBe(masked.suppression.suppressionId);
    // A second administrator restores the same mask after it was lifted.
    const restoringAdminId = allocateEntityId('usr');
    await shutdownAllCoreStorageClients();
    const coreForSecondAdmin = openCoreDb(dataRoot);
    try {
      coreForSecondAdmin.sqlite
        .prepare(
          `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
           VALUES (?, 'Admin Two', 'admin2@example.test', 1, 'human', 'active', 1734825600000, 1734825600000)`
        )
        .run(restoringAdminId);
    } finally {
      coreForSecondAdmin.sqlite.close();
    }
    const secondAdminCaller = {
      kind: 'user' as const,
      userId: restoringAdminId,
      isDeploymentAdministrator: true,
    };

    await fx.archiveNow();
    const restoreB2ReqId = randomUUID();
    const { report: restoredB2 } = await restoreWorkspaceWithChoice(dataRoot, {
      ...(await reviewedStorageRestore(dataRoot, {
        caller: secondAdminCaller,
        actor: seedRestoreActor(dataRoot, secondAdminCaller),
        recheck: async () => {},
        workspaceId,
        backupId: b2,
      })),
      requestId: restoreB2ReqId,
    });
    expect(restoredB2.disposition).toBe('restored');

    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path)).toEqual(['secret.md']);
    expect(listed.pages[0]?.content).toContain('Sensitive secret kappa');
    const masks = await listWorkspaceNotebookMasksAsync(
      dataRoot,
      { workspaceId, includeLifted: true },
      ctx
    );
    expect(masks.masks).toHaveLength(1);
    expect(masks.masks[0]).toMatchObject({
      suppressionId: masked.suppression.suppressionId,
      actorId: fx.adminUserId,
      requestId: lifted.lifted[0]!.requestId,
      reason: 'Mask before B1',
      liftedAt: lifted.lifted[0]!.liftedAt,
    });
    const search = await fx.retrievalOps['knowledge.retrieval'](
      {
        workspaceId,
        query: 'kappa',
        sourceScope: 'workspace',
        limit: 10,
        pinnedReferences: [],
        states: ['active'],
      },
      ctx
    );
    expect(search.selected.map((item) => item.reference.objectId)).toEqual(['secret']);
    const notebook = new KnowledgeNotebook({
      repositoryPath: join(workspaceLiveDir(dataRoot, workspaceId), 'knowledge', 'notebook.git'),
      selectedRevision: listed.notebookRevision,
    });
    expect(notebook.readRevision(listed.notebookRevision).files['secret.md']).toContain(
      'Sensitive secret kappa'
    );
    expectNoMaskAudit(fx.liveDbPath(3), restoreB2ReqId);
  });

  async function damagedMask(when: 'captured' | 'later') {
    const fx = await openWorkspaceFixture();
    const { workspaceId, caller, ctx, knowledgeOps } = fx;
    const list = () => knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const create = async (id: string) =>
      knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: (await list()).notebookRevision,
          path: `${id}.md`,
          content: makeWorkspacePage(workspaceId, id, `Content of ${id}`),
          summary: `Add ${id}`,
        },
        ctx
      );
    await create('stay');
    await create('historical');
    const beforeDelete = await list();
    const historical = beforeDelete.pages.find((page) => page.path === 'historical.md')!;
    await knowledgeOps['knowledge.notebook.delete'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: beforeDelete.notebookRevision,
        path: historical.path,
        expectedContentDigest: sha256Of(historical.content),
        confirmRemoval: true,
        summary: 'Remove historical page',
      },
      ctx
    );
    if (when === 'captured') await create('extra');
    const backupId = await fx.backupNow();
    if (when === 'later') await create('extra');
    await fx.maskWithConfirm('extra', (await list()).notebookRevision, 'Later decision');
    await fx.archiveNow();
    await shutdownAllCoreStorageClients({ drain: true });
    corruptLiveMaskDigest(fx.liveDbPath(1));

    const target = { caller, ...fx.restoreAuth, workspaceId, backupId };
    return { fx, target, list, beforeDelete };
  }

  it.each(['captured', 'later'] as const)(
    'reports unknown later masks when only the mask for a %s page is damaged',
    async (when) => {
      const {
        fx: { dataRoot, workspaceId },
        target,
      } = await damagedMask(when);
      const comparison = await inspectWorkspaceRestoreComparison(dataRoot, target);
      expect(comparison.backup.capturedAt).toBe(
        captureTime(dataRoot, workspaceId, target.backupId)
      );
      expect(comparison.canRestore).toBe(false);
      const { damageDigest, failedChecks } = comparison.coverage.liveDamage;
      expect(failedChecks).toContain('Knowledge masks');
      expect(failedChecks).not.toContain('Knowledge notebook');
      expect(damageDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      // The rest of the notebook is readable. The damaged family cannot establish a loss count.
      expect(comparison.live.inventory.readable).toBe(true);
      expect(comparison.coverage.liveUnreadableFamilies).toContain('Knowledge masks');
      expect(comparison.access.knowledgeMaskChange).toEqual({
        capturedMaskPageIds: [],
        liveMaskPageIds: null,
        lostLaterMaskPageIds: null,
        restoredMaskPageIds: null,
      });
      expect(comparison.coverage.unknowns.join(' ')).toMatch(/Knowledge masks.*unknown/i);
    }
  );

  it.each(['captured', 'later'] as const)(
    'restores captured pages without inventing a mask or Audit event for a damaged mask on a %s page',
    async (when) => {
      const { fx, target, list, beforeDelete } = await damagedMask(when);
      const { dataRoot, workspaceId, ctx, knowledgeOps } = fx;
      const { backupId } = target;
      const blocked = await inspectWorkspaceRestoreComparison(dataRoot, target);
      expect(blocked.coverage.liveDamage.failedChecks).toContain('Knowledge masks');
      expect(blocked.coverage.liveDamage.failedChecks).not.toContain('Knowledge notebook');
      const input = await reviewedDamage(dataRoot, target, blocked);
      const { requestId } = input;
      const { report: restored, attemptKey } = await restoreWorkspaceWithChoice(dataRoot, input);
      expect(restored.disposition).toBe('restored');
      expect(restored.capture?.knowledgeSchemaChange?.status).toBe('unchanged');
      const copies = await reportedCopies(fx, backupId, attemptKey);
      expect(copies.predecessor).toMatchObject({ status: 'damaged', asFound: true });
      const listed = await list();
      expect(listed.pages.map((page) => page.path).sort()).toEqual(
        when === 'captured' ? ['extra.md', 'stay.md'] : ['stay.md']
      );
      expect(
        (await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId, includeLifted: true }, ctx))
          .masks
      ).toEqual([]);
      expectNoMaskAudit(fx.liveDbPath(2), requestId);
      await knowledgeOps['knowledge.notebook.restore'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: listed.notebookRevision,
          fromRevision: beforeDelete.notebookRevision,
          pageIds: ['historical'],
          summary: 'Restore historical page',
        },
        ctx
      );
      expect((await list()).pages.find((page) => page.path === 'historical.md')?.content).toContain(
        'Content of historical'
      );
    }
  );

  it('reports live_unreadable schema when live database is damaged while restoring captured pages as-captured', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps } = fx;

    const initial = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    let rev = initial.notebookRevision;
    rev = (
      await knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: rev,
          path: 'one.md',
          content: makeWorkspacePage(workspaceId, 'One', 'Page one theta'),
          summary: 'Add one',
        },
        ctx
      )
    ).notebookRevision;
    rev = (
      await knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: rev,
          path: 'two.md',
          content: makeWorkspacePage(workspaceId, 'Two', 'Page two iota'),
          summary: 'Add two',
        },
        ctx
      )
    ).notebookRevision;

    const backupId = await fx.backupNow();
    await fx.archiveNow();
    await shutdownAllCoreStorageClients({ drain: true });

    // Corrupt live Workspace DB so live notebook and masks cannot be read.
    rmSync(`${fx.liveDbPath(1)}-wal`, { force: true });
    rmSync(`${fx.liveDbPath(1)}-shm`, { force: true });
    writeFileSync(fx.liveDbPath(1), 'damaged database bytes '.repeat(20));

    const comparison = await inspectWorkspaceRestoreComparison(dataRoot, {
      caller: fx.caller,
      ...fx.restoreAuth,
      workspaceId,
      backupId,
    });
    expect(comparison.backup.capturedAt).toBe(captureTime(dataRoot, workspaceId, backupId));
    expect(comparison.live.inventory.readable).toBe(false);
    expect(comparison.access.knowledgeMaskChange.lostLaterMaskPageIds).toBeNull();
    expect(comparison.coverage.unknowns.join(' ')).toMatch(/database.*masks.*unknown/i);
    const input = await reviewedDamage(
      dataRoot,
      { caller: fx.caller, ...fx.restoreAuth, workspaceId, backupId },
      comparison
    );
    const { requestId } = input;
    const original = await restoreWorkspaceWithChoice(dataRoot, input);
    const { report: restored } = original;
    expect(restored.disposition).toBe('restored');
    expect(restored.capture?.knowledgeSchemaChange).toMatchObject({
      status: 'live_unreadable',
      restoredSchemaVersion: 'openkit-scope-knowledge-schema-v2',
      replacedSchemaVersion: null,
      replacedSchemaDigest: null,
    });
    expect(restored.capture?.knowledgeSchemaChange?.restoredSchemaDigest).toMatch(
      /^sha256:[a-f0-9]{64}$/
    );

    await expectSchemaReplay(dataRoot, input, original);
    const copies = await reportedCopies(fx, backupId, original.attemptKey);
    expect(copies.predecessor).toMatchObject({ status: 'damaged', asFound: true });
    expectNoMaskAudit(fx.liveDbPath(2), requestId);
    // Captured pages return visible as captured, with zero synthetic masks added.
    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path).sort()).toEqual(['one.md', 'two.md']);
    const masks = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masks.masks).toEqual([]);
  });

  it('restores the backup Scope Schema and reports versions and digests without schema text on restore and replay', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps, upkeepOps } = fx;

    const initial = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const originalSchemaText = fx.readCurrentScopeSchema(initial.notebookRevision);
    const originalSchemaDigest = sha256Of(originalSchemaText);
    const backupId = await fx.backupNow();

    // Modify the Scope Schema AFTER the backup.
    const updatedSchemaText = originalSchemaText.replace(
      'maintainer: "OpenKit"',
      'maintainer: "PostBackupTeam"'
    );
    expect(updatedSchemaText).not.toBe(originalSchemaText);
    const preview = await upkeepOps['knowledge.schema.preview'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: initial.notebookRevision,
        schemaText: updatedSchemaText,
      },
      ctx
    );
    const applied = await upkeepOps['knowledge.schema.apply'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: initial.notebookRevision,
        schemaText: updatedSchemaText,
        reviewedReport: preview,
      },
      ctx
    );
    const updatedSchemaDigest = sha256Of(updatedSchemaText);
    expect(applied.candidateSchemaDigest).toBe(updatedSchemaDigest);

    await fx.archiveNow();
    const requestId = randomUUID();
    const input = {
      ...(await reviewedStorageRestore(dataRoot, {
        caller: fx.caller,
        ...fx.restoreAuth,
        workspaceId,
        backupId,
      })),
      requestId,
    };
    const original = await restoreWorkspaceWithChoice(dataRoot, input);
    const { report: restored } = original;
    expect(restored.disposition).toBe('restored');
    expect(restored.capture?.knowledgeSchemaChange).toEqual({
      status: 'changed',
      restoredSchemaVersion: 'openkit-scope-knowledge-schema-v2',
      restoredSchemaDigest: originalSchemaDigest,
      replacedSchemaVersion: 'openkit-scope-knowledge-schema-v2',
      replacedSchemaDigest: updatedSchemaDigest,
    });
    expect(JSON.stringify(restored)).not.toContain('PostBackupTeam');

    // Restored Workspace uses the backup's original Scope Schema again.
    const afterList = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const afterSchemaText = fx.readCurrentScopeSchema(afterList.notebookRevision);
    expect(sha256Of(afterSchemaText)).toBe(originalSchemaDigest);
    expect(afterSchemaText).toContain('maintainer: "OpenKit"');

    const replayed = await expectSchemaReplay(dataRoot, input, original);
    expect(JSON.stringify(replayed)).not.toContain('PostBackupTeam');
  });

  it('fails closed with recovery_required when stored knowledgeSchemaChange is damaged', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps } = fx;

    await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    const requestId = randomUUID();
    const input = {
      ...(await reviewedStorageRestore(dataRoot, {
        caller: fx.caller,
        ...fx.restoreAuth,
        workspaceId,
        backupId,
      })),
      requestId,
    };
    const { report: restored } = await restoreWorkspaceWithChoice(dataRoot, input);
    expect(restored.disposition).toBe('restored');
    await shutdownAllCoreStorageClients();

    // Corrupt knowledgeSchemaChange inside the recorded W1 restore commit in core.sqlite.
    const core = openCoreDb(dataRoot);
    try {
      const row = core.sqlite
        .prepare(
          `SELECT original_key, intent_json FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = 'W1' AND request_id = ?`
        )
        .get(requestId) as { original_key: string; intent_json: string };
      const parsed = JSON.parse(row.intent_json) as Record<string, unknown>;
      parsed.knowledgeSchemaChange = { status: 'corrupt-status' };
      core.sqlite
        .prepare(
          `UPDATE lifecycle_original_commits SET intent_json = ?
           WHERE original_key = ?`
        )
        .run(JSON.stringify(parsed), row.original_key);
    } finally {
      core.sqlite.close();
    }

    await expect(restoreWorkspaceWithChoice(dataRoot, input)).rejects.toMatchObject({
      code: 'recovery_required',
    });
  });
});
