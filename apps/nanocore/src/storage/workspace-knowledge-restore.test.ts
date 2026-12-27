// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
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
} from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { exportWorkspaceOffMain } from '../workspace/export-service.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { inspectWorkspaceRestoreAttempt } from '../workspace/workspace-restore-evidence.js';
import {
  captureWorkspaceBackupOffMain,
  restoreWorkspaceBackupOffMain,
} from '../workspace/workspace-snapshot-service.js';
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

    // Mask before.md BEFORE the backup.
    const maskedBefore = await maskWithConfirm('before', rev, 'Confidential before backup reason');
    rev = maskedBefore.notebookRevision;

    const backupId = await fx.backupNow();

    // Mask after.md AFTER the backup.
    await maskWithConfirm('after', rev, 'Masked after backup reason');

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

    // before.md stays masked (captured); after.md returns visible (post-backup mask reverted).
    const listed = await knowledgeOps['knowledge.notebook.list']({ workspaceId }, ctx);
    expect(listed.pages.map((item) => item.path).sort()).toEqual(['after.md', 'keep.md']);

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
    expect(searchAfter.selected.map((item) => item.reference.objectId)).toEqual(['after']);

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
    expect(exportedText).not.toContain('notebook_suppressions');
  });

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
    const attemptEvidence = await inspectWorkspaceRestoreAttempt(dataRoot, {
      caller: fx.caller,
      workspaceId,
      selector: { requestId },
    });
    expect(attemptEvidence.outcome.kind).toBe('completed');
    if (attemptEvidence.outcome.kind === 'completed') {
      expect(attemptEvidence.outcome.knowledgeSchemaChange).toEqual(
        restored.capture?.knowledgeSchemaChange
      );
    }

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
    const attemptEvidence = await inspectWorkspaceRestoreAttempt(dataRoot, {
      caller: fx.caller,
      workspaceId,
      selector: { requestId },
    });
    expect(attemptEvidence.outcome.kind).toBe('completed');
    if (attemptEvidence.outcome.kind === 'completed') {
      expect(attemptEvidence.outcome.knowledgeSchemaChange).toEqual(
        restored.capture?.knowledgeSchemaChange
      );
    }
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
