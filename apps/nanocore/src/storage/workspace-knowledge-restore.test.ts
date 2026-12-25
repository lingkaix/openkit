// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { createKnowledgeRetrievalOperations } from '../knowledge/knowledge-retrieval.js';
import { createKnowledgeUpkeepOperations } from '../knowledge/knowledge-upkeep.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { RESTORE_UNREADABLE_MASK_REASON } from '../knowledge/notebook-suppressions.js';
import {
  createKnowledgeOperationImplementations,
  listWorkspaceNotebookMasksAsync,
  maskWorkspaceNotebookPageAsync,
  unmaskWorkspaceNotebookPagesAsync,
} from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { exportWorkspaceOffMain } from '../workspace/export-service.js';
import { archiveWorkspaceOffMain } from '../workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace-provisioning.js';
import {
  captureWorkspaceBackupOffMain,
  restoreWorkspaceBackupOffMain,
} from '../workspace-snapshot-service.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';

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
    sqlite.pragma('ignore_check_constraints = ON');
    sqlite.exec('DROP TRIGGER IF EXISTS notebook_suppressions_lift_only');
    sqlite.prepare("UPDATE notebook_suppressions SET page_digest = 'corrupt-digest'").run();
  } finally {
    sqlite.close();
  }
}

describe('Workspace restore Knowledge masks and Scope Schema (A-KNW-28, A-KNW-29)', () => {
  it('keeps pre-backup and post-backup masks gone from records, Git head, reads, search, and export', async () => {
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
          content: makeWorkspacePage(workspaceId, 'After', 'Secret after gamma'),
          summary: 'Add after',
        },
        ctx
      )
    ).notebookRevision;
    rev = (
      await knowledgeOps['knowledge.notebook.update'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: rev,
          changes: [
            {
              path: 'index.md',
              content:
                '---\nokf_version: "0.3"\n---\n# Notebook\n\n- [Keep](keep.md)\n- [After](after.md)\n',
            },
          ],
          summary: 'Link pages from overview',
        },
        ctx
      )
    ).notebookRevision;

    // Mask before.md BEFORE the backup.
    const maskedBefore = await maskWithConfirm('before', rev, 'Confidential before backup reason');
    rev = maskedBefore.notebookRevision;

    const backupId = await fx.backupNow();

    // Mask after.md AFTER the backup.
    await maskWithConfirm('after', rev, 'Confidential after backup reason');

    await fx.archiveNow();
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId,
      requestId: randomUUID(),
      acknowledgeLostSafety: true,
    });
    expect(restored.disposition).toBe('restored');
    expect(restored.capture?.knowledgeSchemaChange?.status).toBe('unchanged');

    // Both before.md and after.md must be gone from list, index.md, search, and Git head.
    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path)).toEqual(['keep.md']);

    const searchAfter = await fx.retrievalOps['knowledge.retrieval'](
      {
        workspaceId,
        query: 'gamma',
        sourceScope: 'workspace',
        limit: 10,
        pinnedReferences: [],
        states: ['active'],
      },
      ctx
    );
    expect(searchAfter.selected).toEqual([]);
    const searchBefore = await fx.retrievalOps['knowledge.retrieval'](
      {
        workspaceId,
        query: 'beta',
        sourceScope: 'workspace',
        limit: 10,
        pinnedReferences: [],
        states: ['active'],
      },
      ctx
    );
    expect(searchBefore.selected).toEqual([]);
    const searchKeep = await fx.retrievalOps['knowledge.retrieval'](
      {
        workspaceId,
        query: 'alpha',
        sourceScope: 'workspace',
        limit: 10,
        pinnedReferences: [],
        states: ['active'],
      },
      ctx
    );
    expect(searchKeep.selected.map((item) => item.reference.objectId)).toEqual(['keep']);

    // Placed Git head itself must not hold either masked page, and index.md stripped the link.
    const restoredNotebook = new KnowledgeNotebook({
      repositoryPath: join(workspaceLiveDir(dataRoot, workspaceId), 'knowledge', 'notebook.git'),
      selectedRevision: listed.notebookRevision,
    });
    const headFiles = restoredNotebook.readRevision(listed.notebookRevision).files;
    expect(Object.keys(headFiles).sort()).toEqual(['index.md', 'keep.md']);
    expect(headFiles['index.md']).toContain('[Keep](keep.md)');
    expect(headFiles['index.md']).not.toContain('after.md');
    expect(headFiles['index.md']).not.toContain('before.md');

    // Active masks stay recorded.
    const masks = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masks.masks.map((m) => m.pageId).sort()).toEqual(['after', 'before']);

    // Export holds keep.md only and never exports masked pages, page IDs, or mask reasons.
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
    expect(exportedText).not.toContain('Secret before beta');
    expect(exportedText).not.toContain('Secret after gamma');
    expect(exportedText).not.toContain('Confidential before backup reason');
    expect(exportedText).not.toContain('Confidential after backup reason');
    expect(exportedText).not.toContain('notebook_suppressions');
  });

  it('carries over masks into a backup taken before the first notebook existed and keeps KB identity aligned', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps, maskWithConfirm } = fx;

    // Backup BEFORE any notebook exists (notebook_heads is empty).
    const preNotebookBackupId = await fx.backupNow();

    const initial = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const secretContent = makeWorkspacePage(
      workspaceId,
      'PreBackupSecret',
      'Do not resurrect delta'
    );
    const created = await knowledgeOps['knowledge.notebook.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: initial.notebookRevision,
        path: 'secret.md',
        content: secretContent,
        summary: 'Add secret page',
      },
      ctx
    );
    const storedSecretBytes = (
      await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx)
    ).pages.find((p) => p.path === 'secret.md')!.content;
    await maskWithConfirm('secret', created.notebookRevision, 'Sensitive data removed');

    await fx.archiveNow();
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId: preNotebookBackupId,
      requestId: randomUUID(),
      acknowledgeLostSafety: true,
    });
    expect(restored.disposition).toBe('restored');
    expect(restored.capture?.knowledgeSchemaChange).toMatchObject({
      status: 'changed',
      restoredSchemaVersion: null,
      restoredSchemaDigest: null,
      replacedSchemaVersion: 'openkit-scope-knowledge-schema-v2',
    });

    // Mask is carried over even though no notebook existed in the backup.
    const masks = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masks.masks.map((m) => m.pageId)).toEqual(['secret']);

    // Initializing the notebook reuses the carried-over KB ID and blocks recreating the masked page.
    const fresh = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    await expect(
      knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: fresh.notebookRevision,
          path: 'secret.md',
          content: makeWorkspacePage(workspaceId, 'Other', 'New text at masked id'),
          summary: 'Attempt masked path',
        },
        ctx
      )
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict' },
    });
    await expect(
      knowledgeOps['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: fresh.notebookRevision,
          path: 'copy.md',
          content: storedSecretBytes,
          summary: 'Attempt masked bytes',
        },
        ctx
      )
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict' },
    });

    // Administrator can unmask it cleanly after the notebook initializes.
    const unmasked = await unmaskWorkspaceNotebookPagesAsync(
      dataRoot,
      { workspaceId, pageIds: ['secret'], requestId: randomUUID() },
      ctx
    );
    expect(unmasked.lifted.map((u) => u.pageId)).toEqual(['secret']);
  });

  it('masks backup-history pages absent from live when live mask records are damaged, writes one Audit event, and writes zero when none are masked', async () => {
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
          path: 'stay.md',
          content: makeWorkspacePage(workspaceId, 'Stay', 'Visible live epsilon'),
          summary: 'Add stay',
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
          path: 'deleted-before.md',
          content: makeWorkspacePage(workspaceId, 'Historical', 'Historical only zeta'),
          summary: 'Add historical page',
        },
        ctx
      )
    ).notebookRevision;
    const deletedPageBytes = (
      await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx)
    ).pages.find((p) => p.path === 'deleted-before.md')!.content;
    rev = (
      await knowledgeOps['knowledge.notebook.delete'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: rev,
          path: 'deleted-before.md',
          expectedContentDigest: sha256Of(deletedPageBytes),
          confirmRemoval: true,
          summary: 'Remove historical page before backup',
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
          path: 'masked-after.md',
          content: makeWorkspacePage(workspaceId, 'MaskedAfter', 'Masked after backup eta'),
          summary: 'Add masked-after',
        },
        ctx
      )
    ).notebookRevision;

    const backupId = await fx.backupNow();
    await maskWithConfirm('masked-after', rev, 'Masked after backup');
    await fx.archiveNow();
    await shutdownAllCoreStorageClients();

    // Damage ONLY notebook_suppressions so live notebook remains readable.
    corruptLiveMaskDigest(fx.liveDbPath(1));

    // First restore refuses with workspace_damaged and names the live-readable mask warning.
    let damageDigest = '';
    try {
      await restoreWorkspaceBackupOffMain(dataRoot, {
        caller: fx.caller,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: true,
      });
      throw new Error('Expected workspace_damaged refusal.');
    } catch (error) {
      expect(error).toBeInstanceOf(OperationError);
      const opErr = error as OperationError;
      expect(opErr.code).toBe('workspace_damaged');
      expect(opErr.message).toContain(
        'The list of masked pages cannot be read, so backup pages not shown in the live notebook will come back masked until an administrator unmasks them.'
      );
      const details = opErr.details as { damageDigest: string; failedChecks: string[] };
      expect(details.failedChecks).toContain('Knowledge masks');
      expect(details.failedChecks).not.toContain('Knowledge notebook');
      damageDigest = details.damageDigest;
    }

    const restoreReqId = randomUUID();
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId,
      requestId: restoreReqId,
      acknowledgeLostSafety: true,
      acceptDamagedState: damageDigest,
    });
    expect(restored.disposition).toBe('restored');
    expect(restored.capture?.knowledgeSchemaChange?.status).toBe('unchanged');

    // stay.md is readable immediately; both masked-after and deleted-before came back masked.
    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path)).toEqual(['stay.md']);
    const masks = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masks.masks.map((m) => m.pageId).sort()).toEqual(['deleted-before', 'masked-after']);
    for (const mask of masks.masks) {
      expect(mask.reason).toBe(RESTORE_UNREADABLE_MASK_REASON);
    }

    // Exactly ONE knowledge.notebook.mask Audit event for the restore, resource_revision NULL, no page IDs.
    await shutdownAllCoreStorageClients();
    const restoredDb = new Database(fx.liveDbPath(2), { readonly: true });
    try {
      const rows = restoredDb
        .prepare(
          `SELECT category, resource, resource_revision, summary FROM audit_events
           WHERE action = 'knowledge.notebook.mask' AND request_id = ?`
        )
        .all(restoreReqId) as Array<{
        category: string;
        resource: string;
        resource_revision: number | null;
        summary: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.category).toBe('knowledge');
      expect(rows[0]!.resource).toMatch(/^knowledge-notebook:kb_/);
      expect(rows[0]!.resource_revision).toBeNull();
      expect(rows[0]!.summary).toContain('2 restored Knowledge pages');
      expect(rows[0]!.summary).not.toContain('masked-after');
      expect(rows[0]!.summary).not.toContain('deleted-before');
      const admitRows = restoredDb
        .prepare(
          `SELECT category FROM audit_events
           WHERE action = 'knowledge.notebook.admit' AND request_id = ?`
        )
        .all(restoreReqId) as Array<{ category: string }>;
      expect(admitRows).toHaveLength(1);
      expect(admitRows[0]!.category).toBe('knowledge');
    } finally {
      restoredDb.close();
    }

    // Administrator bulk-unmasks both and restores masked-after -> exact text readable again.
    const unmasked = await unmaskWorkspaceNotebookPagesAsync(
      dataRoot,
      { workspaceId, pageIds: ['masked-after', 'deleted-before'], requestId: randomUUID() },
      ctx
    );
    const maskedAfterLastRev = unmasked.lifted.find(
      (item) => item.pageId === 'masked-after'
    )!.lastRevision;
    await knowledgeOps['knowledge.notebook.restore'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: listed.notebookRevision,
        fromRevision: maskedAfterLastRev,
        pageIds: ['masked-after'],
        summary: 'Restore unmasked page',
      },
      ctx
    );
    const afterUnmask = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const readBack = afterUnmask.pages.find((item) => item.path === 'masked-after.md');
    expect(readBack?.content).toContain('Masked after backup eta');

    // Second damaged-list restore where live notebook already shows every page of the backup:
    // masks 0 pages and writes ZERO knowledge.notebook.mask Audit events.
    const fxEmpty = await openWorkspaceFixture();
    const init2 = await fxEmpty.knowledgeOps['knowledge.notebook.list'](
      { workspaceId: fxEmpty.workspaceId },
      fxEmpty.ctx
    );
    const created2 = await fxEmpty.knowledgeOps['knowledge.notebook.create'](
      {
        workspaceId: fxEmpty.workspaceId,
        requestId: randomUUID(),
        baseRevision: init2.notebookRevision,
        path: 'only.md',
        content: makeWorkspacePage(fxEmpty.workspaceId, 'Only', 'Visible only'),
        summary: 'Add only page',
      },
      fxEmpty.ctx
    );
    const backup2 = await fxEmpty.backupNow();
    const extra = await fxEmpty.knowledgeOps['knowledge.notebook.create'](
      {
        workspaceId: fxEmpty.workspaceId,
        requestId: randomUUID(),
        baseRevision: created2.notebookRevision,
        path: 'later.md',
        content: makeWorkspacePage(fxEmpty.workspaceId, 'Later', 'Added after backup'),
        summary: 'Add later page',
      },
      fxEmpty.ctx
    );
    await fxEmpty.maskWithConfirm('later', extra.notebookRevision, 'Mask later page');
    await fxEmpty.archiveNow();
    await shutdownAllCoreStorageClients();
    corruptLiveMaskDigest(fxEmpty.liveDbPath(1));

    let zeroDamageDigest = '';
    try {
      await restoreWorkspaceBackupOffMain(fxEmpty.dataRoot, {
        caller: fxEmpty.caller,
        workspaceId: fxEmpty.workspaceId,
        backupId: backup2,
        requestId: randomUUID(),
        acknowledgeLostSafety: true,
      });
    } catch (error) {
      zeroDamageDigest = ((error as OperationError).details as { damageDigest: string })
        .damageDigest;
    }
    const zeroReqId = randomUUID();
    await restoreWorkspaceBackupOffMain(fxEmpty.dataRoot, {
      caller: fxEmpty.caller,
      workspaceId: fxEmpty.workspaceId,
      backupId: backup2,
      requestId: zeroReqId,
      acknowledgeLostSafety: true,
      acceptDamagedState: zeroDamageDigest,
    });
    await shutdownAllCoreStorageClients();
    const zeroDb = new Database(fxEmpty.liveDbPath(2), { readonly: true });
    try {
      const rows = zeroDb
        .prepare(
          `SELECT * FROM audit_events WHERE action = 'knowledge.notebook.mask' AND request_id = ?`
        )
        .all(zeroReqId);
      expect(rows).toHaveLength(0);
    } finally {
      zeroDb.close();
    }
  });

  it('masks every backup page and reports live_unreadable schema when both masks and live notebook are damaged', async () => {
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

    // Corrupt live Workspace DB so neither masks nor live notebook can be read.
    rmSync(`${fx.liveDbPath(1)}-wal`, { force: true });
    rmSync(`${fx.liveDbPath(1)}-shm`, { force: true });
    writeFileSync(fx.liveDbPath(1), 'damaged database bytes '.repeat(20));

    let damageDigest = '';
    try {
      await restoreWorkspaceBackupOffMain(dataRoot, {
        caller: fx.caller,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: true,
      });
      throw new Error('Expected workspace_damaged refusal.');
    } catch (error) {
      const opErr = error as OperationError;
      expect(opErr.code, `${opErr.message}\n${String(opErr.cause)}\n${opErr.stack}`).toBe(
        'workspace_damaged'
      );
      expect(opErr.message).toContain(
        'The list of masked pages and the live notebook cannot be read, so all backup pages will come back masked until an administrator unmasks them.'
      );
      damageDigest = (opErr.details as { damageDigest: string }).damageDigest;
    }

    const requestId = randomUUID();
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId,
      requestId,
      acknowledgeLostSafety: true,
      acceptDamagedState: damageDigest,
    });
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

    // Replaying the same requestId returns the exact stored knowledgeSchemaChange.
    const replayed = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId,
      requestId,
      acknowledgeLostSafety: true,
      acceptDamagedState: damageDigest,
    });
    expect(replayed.capture?.knowledgeSchemaChange).toEqual(
      restored.capture?.knowledgeSchemaChange
    );

    // Every page came back masked.
    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path)).toEqual([]);
    const masks = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masks.masks.map((m) => m.pageId).sort()).toEqual(['one', 'two']);

    // Bulk unmask + restore recovers both pages cleanly.
    const unmasked = await unmaskWorkspaceNotebookPagesAsync(
      dataRoot,
      { workspaceId, pageIds: ['one', 'two'], requestId: randomUUID() },
      ctx
    );
    const targetRev = unmasked.lifted.find((m) => m.pageId === 'two')!.lastRevision;
    await knowledgeOps['knowledge.notebook.restore'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: listed.notebookRevision,
        fromRevision: targetRev,
        pageIds: ['one', 'two'],
        summary: 'Restore unmasked pages',
      },
      ctx
    );
    const afterRestore = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(afterRestore.pages.map((item) => item.path)).toEqual(['one.md', 'two.md']);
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
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId,
      requestId,
      acknowledgeLostSafety: true,
    });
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

    // Repeated request replays the exact same knowledgeSchemaChange from stored WorkspaceRestoreActivate.
    const replayed = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId,
      requestId,
      acknowledgeLostSafety: true,
    });
    expect(replayed.capture?.knowledgeSchemaChange).toEqual(
      restored.capture?.knowledgeSchemaChange
    );
  });

  it('keeps an active live mask when restoring a backup where that same mask record was lifted (A-KNW-28)', async () => {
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
    const restoredB1 = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId: b1,
      requestId: randomUUID(),
      acknowledgeLostSafety: true,
    });
    expect(restoredB1.disposition).toBe('restored');
    const masksAfterB1 = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(masksAfterB1.masks.map((m) => m.pageId)).toEqual(['secret']);

    // Now restore B2 as a SECOND administrator: the live active mask MUST stay in force via a
    // new active record attributed to the restoring administrator while keeping the original reason,
    // preserving the old lifted record's original actor, and writing one knowledge.notebook.mask Audit.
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
    const restoredB2 = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: secondAdminCaller,
      workspaceId,
      backupId: b2,
      requestId: restoreB2ReqId,
      acknowledgeLostSafety: true,
    });
    expect(restoredB2.disposition).toBe('restored');

    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path)).toEqual([]);
    const masksAfterB2 = await listWorkspaceNotebookMasksAsync(
      dataRoot,
      { workspaceId, includeLifted: true },
      ctx
    );
    const activeAfterB2 = masksAfterB2.masks.filter((m) => m.liftedAt === null);
    const liftedAfterB2 = masksAfterB2.masks.filter((m) => m.liftedAt !== null);
    expect(activeAfterB2).toHaveLength(1);
    expect(activeAfterB2[0]!.pageId).toBe('secret');
    expect(activeAfterB2[0]!.suppressionId).not.toBe(masked.suppression.suppressionId);
    expect(activeAfterB2[0]!.actorId).toBe(restoringAdminId);
    expect(activeAfterB2[0]!.requestId).toBe(restoreB2ReqId);
    expect(activeAfterB2[0]!.reason).toBe('Mask before B1');
    expect(liftedAfterB2).toHaveLength(1);
    expect(liftedAfterB2[0]!.suppressionId).toBe(masked.suppression.suppressionId);
    expect(liftedAfterB2[0]!.actorId).toBe(fx.adminUserId);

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
    expect(search.selected).toEqual([]);

    // Placed Git head has no secret.md, and restore Audits use category='knowledge' with one
    // knowledge.notebook.mask event attributed to the restoring administrator.
    const restoredNotebook = new KnowledgeNotebook({
      repositoryPath: join(workspaceLiveDir(dataRoot, workspaceId), 'knowledge', 'notebook.git'),
      selectedRevision: listed.notebookRevision,
    });
    expect(
      restoredNotebook.readRevision(listed.notebookRevision).files['secret.md']
    ).toBeUndefined();

    await shutdownAllCoreStorageClients();
    const gen3Db = new Database(fx.liveDbPath(3), { readonly: true });
    try {
      const admit = gen3Db
        .prepare(
          `SELECT category FROM audit_events WHERE action = 'knowledge.notebook.admit' AND request_id = ?`
        )
        .get(restoreB2ReqId) as { category: string } | undefined;
      expect(admit?.category).toBe('knowledge');
      const maskAudits = gen3Db
        .prepare(
          `SELECT category, resource, resource_revision, actor_json, summary
           FROM audit_events WHERE action = 'knowledge.notebook.mask' AND request_id = ?`
        )
        .all(restoreB2ReqId) as Array<{
        category: string;
        resource: string;
        resource_revision: number | null;
        actor_json: string;
        summary: string;
      }>;
      expect(maskAudits).toHaveLength(1);
      expect(maskAudits[0]!.category).toBe('knowledge');
      expect(maskAudits[0]!.resource).toMatch(/^knowledge-notebook:kb_/);
      expect(maskAudits[0]!.resource_revision).toBeNull();
      expect(JSON.parse(maskAudits[0]!.actor_json)).toEqual({
        kind: 'user',
        id: restoringAdminId,
      });
      expect(maskAudits[0]!.summary).toContain('1 active Knowledge mask');
      expect(maskAudits[0]!.summary).not.toContain('secret');
    } finally {
      gen3Db.close();
    }
  });

  it('binds carried-over active masks to the restored notebook ID, prunes its Git head, and keeps unmask/restore/re-mask working when live and backup notebooks have different IDs (A-KNW-28)', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps, maskWithConfirm } = fx;

    // 1. Backup B0 before the first notebook exists.
    const b0 = await fx.backupNow();

    // 2. Create page secret in notebook K1 -> backup B1.
    const initK1 = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const k1Id = initK1.knowledgeBaseId;
    await knowledgeOps['knowledge.notebook.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: initK1.notebookRevision,
        path: 'secret.md',
        content: makeWorkspacePage(workspaceId, 'Secret K1', 'Original K1 secret body lambda'),
        summary: 'Add secret in K1',
      },
      ctx
    );
    const b1 = await fx.backupNow();

    // 3. Archive and restore B0 (no notebook).
    await fx.archiveNow();
    expect(
      (
        await restoreWorkspaceBackupOffMain(dataRoot, {
          caller: fx.caller,
          workspaceId,
          backupId: b0,
          requestId: randomUUID(),
          acknowledgeLostSafety: true,
        })
      ).disposition
    ).toBe('restored');

    // 4. Create secret again (allocates new notebook K2 != K1) and mask it.
    const initK2 = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const k2Id = initK2.knowledgeBaseId;
    expect(k2Id).not.toBe(k1Id);
    const createdK2 = await knowledgeOps['knowledge.notebook.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: initK2.notebookRevision,
        path: 'secret.md',
        content: makeWorkspacePage(workspaceId, 'Secret K2', 'Recreated K2 secret body mu'),
        summary: 'Add secret in K2',
      },
      ctx
    );
    await maskWithConfirm('secret', createdK2.notebookRevision, 'Masked under K2');

    // 5. Archive and restore B1 as a second administrator.
    const restoringAdminId = allocateEntityId('usr');
    await shutdownAllCoreStorageClients();
    const coreDb = openCoreDb(dataRoot);
    try {
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
           VALUES (?, 'Admin Restore', 'admin-restore@example.test', 1, 'human', 'active', 1734825600000, 1734825600000)`
        )
        .run(restoringAdminId);
    } finally {
      coreDb.sqlite.close();
    }
    const restoringCaller = {
      kind: 'user' as const,
      userId: restoringAdminId,
      isDeploymentAdministrator: true,
    };

    await fx.archiveNow();
    const restoreB1ReqId = randomUUID();
    const restoredB1 = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: restoringCaller,
      workspaceId,
      backupId: b1,
      requestId: restoreB1ReqId,
      acknowledgeLostSafety: true,
    });
    expect(restoredB1.disposition).toBe('restored');

    // Every active mask belongs to K1, and K1's published Git head holds no secret.md.
    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.knowledgeBaseId).toBe(k1Id);
    expect(listed.pages).toEqual([]);
    const restoredNotebook = new KnowledgeNotebook({
      repositoryPath: join(workspaceLiveDir(dataRoot, workspaceId), 'knowledge', 'notebook.git'),
      selectedRevision: listed.notebookRevision,
    });
    const headFiles = restoredNotebook.readRevision(listed.notebookRevision).files;
    expect(headFiles['secret.md']).toBeUndefined();

    const activeMasks = await listWorkspaceNotebookMasksAsync(dataRoot, { workspaceId }, ctx);
    expect(activeMasks.masks).toHaveLength(1);
    expect(activeMasks.masks[0]).toMatchObject({
      knowledgeBaseId: k1Id,
      pageId: 'secret',
      actorId: restoringAdminId,
      requestId: restoreB1ReqId,
      reason: 'Masked under K2',
      liftedAt: null,
    });

    // Audit resource names K1 and attributes the renewed mask record to the restoring admin.
    await shutdownAllCoreStorageClients();
    const gen3Db = new Database(fx.liveDbPath(3), { readonly: true });
    try {
      const maskAudits = gen3Db
        .prepare(
          `SELECT category, resource, resource_revision, actor_json, summary
           FROM audit_events WHERE action = 'knowledge.notebook.mask' AND request_id = ?`
        )
        .all(restoreB1ReqId) as Array<{
        category: string;
        resource: string;
        resource_revision: number | null;
        actor_json: string;
        summary: string;
      }>;
      expect(maskAudits).toHaveLength(1);
      expect(maskAudits[0]!.category).toBe('knowledge');
      expect(maskAudits[0]!.resource).toBe(`knowledge-notebook:${k1Id}`);
      expect(maskAudits[0]!.resource_revision).toBeNull();
      expect(JSON.parse(maskAudits[0]!.actor_json)).toEqual({
        kind: 'user',
        id: restoringAdminId,
      });
    } finally {
      gen3Db.close();
    }

    // Lift the mask -> restore brings K1's secret back -> re-mask -> repeat with same requestId.
    const unmasked = await unmaskWorkspaceNotebookPagesAsync(
      dataRoot,
      { workspaceId, pageIds: ['secret'], requestId: randomUUID() },
      ctx
    );
    expect(unmasked.lifted).toHaveLength(1);
    const restoredPage = await knowledgeOps['knowledge.notebook.restore'](
      {
        workspaceId,
        requestId: randomUUID(),
        baseRevision: listed.notebookRevision,
        fromRevision: unmasked.lifted[0]!.lastRevision,
        pageIds: ['secret'],
        summary: 'Restore secret after cross-KB restore',
      },
      ctx
    );
    const afterRestore = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(afterRestore.pages.find((p) => p.id === 'secret')?.content).toContain(
      'Original K1 secret body lambda'
    );

    let confirmDigest = '';
    try {
      await maskWorkspaceNotebookPageAsync(
        dataRoot,
        {
          workspaceId,
          pageId: 'secret',
          baseRevision: restoredPage.notebookRevision,
          reason: 'Re-masked on K1',
          requestId: randomUUID(),
        },
        ctx
      );
      throw new Error('Expected confirmation refusal.');
    } catch (error) {
      confirmDigest = ((error as OperationError).details as { confirmationDigest: string })
        .confirmationDigest;
    }
    const remaskReqId = randomUUID();
    const remaskInput = {
      workspaceId,
      pageId: 'secret',
      baseRevision: restoredPage.notebookRevision,
      reason: 'Re-masked on K1',
      confirmationDigest: confirmDigest,
      requestId: remaskReqId,
    };
    const remasked = await maskWorkspaceNotebookPageAsync(dataRoot, remaskInput, ctx);
    const replayed = await maskWorkspaceNotebookPageAsync(dataRoot, remaskInput, ctx);
    expect(replayed).toEqual(remasked);
  });

  it('fails closed with recovery_required when stored knowledgeSchemaChange is damaged', async () => {
    const fx = await openWorkspaceFixture();
    const { dataRoot, workspaceId, ctx, knowledgeOps } = fx;

    await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    const requestId = randomUUID();
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: fx.caller,
      workspaceId,
      backupId,
      requestId,
      acknowledgeLostSafety: true,
    });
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

    await expect(
      restoreWorkspaceBackupOffMain(dataRoot, {
        caller: fx.caller,
        workspaceId,
        backupId,
        requestId,
        acknowledgeLostSafety: true,
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
  });
});
