// openkit-test-platform: posix
// Contract test: One Workspace name disjoint paths (stopped listing, B7 frozen restored read,
// B8 restore preview/report name reversion, B9 settings-copy verify & export name preservation,
// B10 KB settings without legacy workspace.jsonc recreation) AND C+S3 continuity-narrowing parity
// across single-Workspace preview/staging and whole-root restore.
// Traces to A-STO-34, A-STO-43, A-STO-123, A-STO-124, A-FLT-64, A-FLT-98, A-POL-35, A-POL-75,
// A-POL-102, DA-1, DA-2, S2 §§4.6/5.4, S3 §4.5, SUP-DAMAGE-RESTORE-NARROW-1228 (9000),
// SUP-RESTORE-DECISION-VIA-AUDIT-1228 (9003), SUP-SCOPED-RESTORE-CORE-NARROW-1228 (dcd83e52).

import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceRestorePreviewComparisonSchema } from '@openkit/app-api-schemas';
import {
  allocateEntityId,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  writeRetainedV1,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { bootConfigPath } from '../config/boot-config.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  writePublishedPolicyRevisionInTx,
} from '../policy/policy-revision-sql.js';
import { recordProductPermissionDecisionInTx } from '../policy/policy-storage.js';
import {
  activateWorkPolicyStatementInTx,
  listCapturedLiveWorkAllowGrantIdsInTx,
} from '../policy/work-policy-grants.js';
import {
  setControlWorkspaceNameForConversionInTx,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { reconcileStagedRestoreEndings } from '../workspace/data-root-restore-endings.js';
import { compare as buildRestorePreview } from '../workspace/restore-report.js';
import { DATABASE_CHECK } from '../workspace/workspace-backup-bundle.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import {
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { stageWorkspaceRestoreTreeAsync } from '../workspace/workspace-restore-files.js';
import { readRestoreServerAuthority } from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { controlStoreFor, type StorageWriteTx } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { listDataRootEntitiesReadOnly, openCoreDb } from './db.js';
import {
  fileWorkerEnsureWorkspaceKnowledgeConfig,
  shutdownFileWorker,
} from './file-worker-client.js';
import {
  coreDbPath,
  ensureLayout,
  userDbPath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { applyNativeScopeMigrations, createStagingReadTx } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { exportWorkspaceRecords, WorkspaceCopy } from './workspace-copy.js';
import { workspaceTarget } from './workspace-target.js';

const roots: string[] = [];

function setWorkspaceRowName(
  dataRoot: string,
  workspaceId: string,
  generation: number,
  name: string | undefined
): void {
  const dbPath = workspaceGenerationPath(
    workspaceLiveDir(dataRoot, workspaceId),
    workspaceId,
    generation
  );
  const db = new Database(dbPath);
  try {
    const row = db
      .prepare('SELECT record_json FROM control_workspaces WHERE id = ?')
      .get(workspaceId) as { readonly record_json: string };
    const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
    if (name === undefined) {
      delete parsed.name;
    } else {
      parsed.name = name;
    }
    db.prepare('UPDATE control_workspaces SET record_json = ? WHERE id = ?').run(
      JSON.stringify(parsed),
      workspaceId
    );
  } finally {
    db.close();
  }
}

function publishServerPolicyDocument(
  dataRoot: string,
  adminId: string,
  document: PolicyDocumentV1
): string {
  const coreDb = new Database(coreDbPath(dataRoot));
  try {
    return controlStoreFor(coreDb).write((tx) => {
      const scope = { kind: 'server' } as const;
      const headId =
        readPolicyHeadIdInTx(tx, scope) ?? ensureInitialPolicyRevisionInTx(tx, scope).revisionId;
      const now = new Date('2026-12-28T10:00:00.000Z');
      const nowIso = now.toISOString();
      const decisionId = allocateEntityId('pd');
      const auditEventId = allocateEntityId('aud');
      const requestKey = randomUUID();
      const contentDigest = policyDigest(document);
      const revisionId = policyDigest({
        scope,
        predecessorRevisionId: headId,
        contentDigest,
        nonce: randomUUID(),
      });
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          auditEventId,
          workspaceId: null,
          category: 'approval',
          action: 'policy.write',
          actor: { kind: 'user', id: adminId },
          resource: 'policy:server',
          outcome: 'succeeded',
          severity: 'info',
          permissionDecisionId: decisionId,
          summary: 'Publish Server Policy for restore narrowing test.',
          occurredAt: now,
          now,
        })
      );
      recordProductPermissionDecisionInTx(tx, {
        ownerScope: 'server',
        workspaceId: null,
        decision: {
          decisionId,
          action: 'workspace.configure',
          result: 'allow',
          reasonCode: 'granted',
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: headId,
          subjectSummary: { principal: { kind: 'human', id: adminId } },
          resourceSummary: { kind: 'policy', scope, policyRevision: contentDigest },
          contextSummary: { operation: 'policy.write', requestKey },
          enforcementPoint: 'policy.write@decide',
          auditEventId,
          now: nowIso,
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
          proposer: { kind: 'human', id: adminId },
          rationale: 'Test Server Policy narrowing on restore.',
          decisionId,
          decidingActor: { kind: 'user', id: adminId },
          requestKey,
          originalInputHash: contentDigest,
          targetGenerationDigest: headId,
          candidate: null,
          approvalRequestId: null,
          rollbackSourceRevisionId: null,
        },
        auditEventId,
        publishedAt: nowIso,
        extensions: null,
      });
      return revisionId;
    });
  } finally {
    coreDb.close();
  }
}

function seedCapturedLiveWorkAllowGrant(
  tx: StorageWriteTx,
  workspaceId: string,
  adminId: string,
  nowIso: string
): string {
  const decisionId = allocateEntityId('pd');
  const auditEventId = allocateEntityId('aud');
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      auditEventId,
      workspaceId,
      category: 'approval',
      action: 'policy.work-grant.activate',
      actor: { kind: 'user', id: adminId },
      resource: `workspace:${workspaceId}`,
      outcome: 'succeeded',
      severity: 'info',
      permissionDecisionId: decisionId,
      summary: 'Seed captured live work allow grant.',
      occurredAt: new Date(nowIso),
      now: new Date(nowIso),
    })
  );
  recordProductPermissionDecisionInTx(tx, {
    ownerScope: 'workspace',
    workspaceId,
    decision: {
      decisionId,
      action: 'tool.use',
      result: 'allow',
      reasonCode: 'granted',
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-1',
      subjectSummary: { principal: { kind: 'human', id: adminId } },
      resourceSummary: { kind: 'container', id: workspaceId },
      contextSummary: { operation: 'tool.use' },
      enforcementPoint: 'capability.admit',
      auditEventId,
      now: nowIso,
    },
  });
  const grantId = `wgr_${randomUUID().slice(0, 8)}`;
  const threadId = allocateEntityId('th');
  activateWorkPolicyStatementInTx(tx, {
    grantId,
    statementId: `work-allow-${grantId}`,
    statementDigest: policyDigest({ grantId, workspaceId }),
    anchorKind: 'thread',
    anchorId: threadId,
    author: { kind: 'user', id: adminId },
    responsibleUserId: adminId,
    effect: 'allow',
    maxUses: 1,
    foundingDecisionId: decisionId,
    membershipId: 'mem-1',
    authorityRevision: 'rev-1',
    createdAt: nowIso,
    subjects: [{ kind: 'user', id: adminId }],
    actions: ['tool.use'],
    resources: [{ kind: 'mcp_tool', id: 'school:update' }],
  });
  return grantId;
}

async function createConvertedFixture(initialName = 'Original Harbor') {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-restore-name-narrow-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });

  const adminId = allocateEntityId('usr');
  const core = openCoreDb(dataRoot);
  applyNativeScopeMigrations(core.sqlite, 'core');
  core.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
       VALUES (?, 'Admin One', 'admin@example.test', 1, 'human', 'active', 1734825600000, 1734825600000)`
    )
    .run(adminId);
  controlStoreFor(core.sqlite).write((tx) => {
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });
  core.sqlite.close();

  const caller = {
    kind: 'user' as const,
    userId: adminId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller,
    requestId: randomUUID(),
    name: initialName,
  });
  expect(
    existsSync(join(workspaceLiveDir(dataRoot, workspaceId), 'config', 'workspace.jsonc'))
  ).toBe(false);

  const actor = seedRestoreActor(dataRoot, caller);
  return {
    dataRoot,
    workspaceId,
    adminId,
    caller,
    restore: { caller, actor, recheck: async () => {} },
    backupNow: async () => {
      const backupId = allocateEntityId('wsbak');
      await captureWorkspaceBackupOffMain(dataRoot, {
        caller,
        workspaceId,
        backupId,
        purpose: 'backup',
        requestId: randomUUID(),
      });
      return backupId;
    },
    archiveNow: () =>
      archiveWorkspaceOffMain(dataRoot, {
        caller,
        workspaceId,
        requestId: randomUUID(),
        modelRole: null,
      }),
  };
}

afterEach(async () => {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
  }
});

describe('One Workspace name disjoint paths (stopped listing, B7, B8, B9, B10)', () => {
  it('lists stopped converted Workspace names from control_workspaces without workspace.jsonc and never substitutes workspaceId when missing', async () => {
    const fx = await createConvertedFixture('Harbor Studio');
    await shutdownAllCoreStorageClients({ drain: true });

    const listed = await listDataRootEntitiesReadOnly(fx.dataRoot);
    expect(listed?.workspaces).toEqual([
      { id: fx.workspaceId, name: 'Harbor Studio', lifecycleState: 'active' },
    ]);

    // Missing row name on an S2 root returns null (never workspaceId, never a decoy file).
    setWorkspaceRowName(fx.dataRoot, fx.workspaceId, 1, undefined);
    mkdirSync(join(workspaceLiveDir(fx.dataRoot, fx.workspaceId), 'config'), { recursive: true });
    writeFileSync(
      join(workspaceLiveDir(fx.dataRoot, fx.workspaceId), 'config', 'workspace.jsonc'),
      JSON.stringify(writeRetainedV1({ workspace: { name: 'Retired Decoy' } })),
      'utf8'
    );
    const listedMissing = await listDataRootEntitiesReadOnly(fx.dataRoot);
    expect(listedMissing?.workspaces).toEqual([
      { id: fx.workspaceId, name: null, lifecycleState: 'active' },
    ]);
  });

  it('preserves KB settings path on converted S2 roots without creating workspace.jsonc and refuses mixed roots (B10)', async () => {
    const fx = await createConvertedFixture('Notebook Lab');
    const wsDir = workspaceLiveDir(fx.dataRoot, fx.workspaceId);
    const configPath = join(wsDir, 'config', 'workspace.jsonc');
    expect(existsSync(configPath)).toBe(false);

    const preferredKbId = allocateEntityId('kb');
    const result = await fileWorkerEnsureWorkspaceKnowledgeConfig({
      workspaceRoot: wsDir,
      workspaceId: fx.workspaceId,
      preferredKnowledgeBaseId: preferredKbId,
    });
    expect(result.knowledgeBaseId).toBe(preferredKbId);
    expect(existsSync(configPath)).toBe(false);

    // Mixed root (legacy server.jsonc + boot.jsonc) must fail closed.
    mkdirSync(join(fx.dataRoot, 'config'), { recursive: true });
    writeFileSync(join(fx.dataRoot, 'config', 'server.jsonc'), '{}', 'utf8');
    writeFileSync(bootConfigPath(fx.dataRoot), '{}', 'utf8');
    await expect(
      fileWorkerEnsureWorkspaceKnowledgeConfig({
        workspaceRoot: wsDir,
        workspaceId: fx.workspaceId,
      })
    ).rejects.toThrow(/mixed Data Root/i);
  });

  it('verifies stored name on S2 Workspace copies and preserves name in exported workspace-record.json (B9)', async () => {
    const fx = await createConvertedFixture('Exported Atelier');
    const wsDir = workspaceLiveDir(fx.dataRoot, fx.workspaceId);
    const dbPath = workspaceGenerationPath(wsDir, fx.workspaceId, 1);

    await shutdownAllCoreStorageClients({ drain: true });
    const db = new Database(dbPath, { readonly: true });
    try {
      const copy = new WorkspaceCopy(fx.workspaceId, wsDir, new Set(), createStagingReadTx(db));
      const settingsFamily = WORKSPACE_RECORDS.find((family) => family.name === 'settings')!;
      expect(() => settingsFamily.verify?.(copy)).not.toThrow();

      const exported: Record<string, unknown> = {};
      await exportWorkspaceRecords(WORKSPACE_RECORDS, copy, {
        workspace: { lifecycleState: 'active', ownerUserId: fx.adminId },
        json: async (path, value) => {
          exported[path] = value;
        },
        text: async () => {},
        lines: async () => {},
        file: async () => {},
        requires: () => {},
      });
      const recordDoc = exported['records/workspace-record.json'] as {
        readonly record: { readonly name?: unknown };
      };
      expect(recordDoc.record.name).toBe('Exported Atelier');
    } finally {
      db.close();
    }

    // Removing name from control_workspaces must make copy verification fail closed.
    setWorkspaceRowName(fx.dataRoot, fx.workspaceId, 1, undefined);
    const missingDb = new Database(dbPath, { readonly: true });
    try {
      const badCopy = new WorkspaceCopy(
        fx.workspaceId,
        wsDir,
        new Set(),
        createStagingReadTx(missingDb)
      );
      const settingsFamily = WORKSPACE_RECORDS.find((family) => family.name === 'settings')!;
      expect(() => settingsFamily.verify?.(badCopy)).toThrow(/missing its stored name/i);
    } finally {
      missingDb.close();
    }
  });

  it('reports Workspace name reversion in restore preview/report and carries workspaceName in the frozen restored read (B7, B8)', async () => {
    const fx = await createConvertedFixture('Original Harbor');
    const backupId = await fx.backupNow();

    // Rename in SQLite control_workspaces after backup (zero workspace.jsonc).
    await shutdownAllCoreStorageClients({ drain: true });
    setWorkspaceRowName(fx.dataRoot, fx.workspaceId, 1, 'Renamed Beacon');
    await fx.archiveNow();

    const preview = await buildRestorePreview(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      workspaceName: 'Renamed Beacon',
      backupId,
    });
    expect(preview.selected).not.toBeNull();
    WorkspaceRestorePreviewComparisonSchema.parse(preview.selected);
    expect(preview.selected?.comesBack).toContainEqual(
      expect.objectContaining({
        kind: 'settings',
        change: 'reverts',
        label: 'Workspace name “Original Harbor”',
      })
    );
    expect(preview.selected?.willBeLost).toContainEqual(
      expect.objectContaining({
        kind: 'settings',
        change: 'lost',
        label: 'Workspace name “Renamed Beacon”',
      })
    );

    let reloadedName: string | null = null;
    await restoreWorkspaceWithChoice(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      requestId: randomUUID(),
      confirmedChoice: preview.selected!.canonicalChoice!,
      reloadRecoveredWorkspace: (_wsId, loaded) => {
        reloadedName = loaded.workspaceName;
      },
    });
    expect(reloadedName).toBe('Original Harbor');
  });

  it('creates S2 Workspaces without workspace.jsonc, projects metadata/channels via SQLite (B3, B5), and commits combined rename + channels atomically (B4)', async () => {
    const fx = await createConvertedFixture('Created S2 Harbor');
    const wsDir = workspaceLiveDir(fx.dataRoot, fx.workspaceId);
    const configPath = join(wsDir, 'config', 'workspace.jsonc');
    expect(existsSync(configPath)).toBe(false);

    const client = getCoreStorageClient(fx.dataRoot);
    const target = await workspaceTarget(fx.dataRoot, fx.workspaceId, { access: 'write' });

    // B3: productProjection metadata reads name + channels directly from SQLite with zero workspace.jsonc.
    const metaBefore = await client.read(target, workspaceStorageOperations.ops.productProjection, {
      dataRoot: fx.dataRoot,
      caller: fx.caller,
      projection: { workspaceId: fx.workspaceId, mode: 'metadata', lifecycleState: 'active' },
    });
    expect(metaBefore.kind).toBe('ready');
    if (metaBefore.kind === 'ready') {
      expect(metaBefore.metadata.name).toBe('Created S2 Harbor');
      expect(metaBefore.metadata.channels).toBeUndefined();
    }

    // B4: combined rename + channels='off' commits both atomically in SQLite with zero workspace.jsonc.
    const combined = await client.write(target, workspaceStorageOperations.ops.recordUpdate, {
      caller: fx.caller,
      update: {
        dataRoot: fx.dataRoot,
        workspaceId: fx.workspaceId,
        requestId: randomUUID(),
        updatedAt: '2026-12-28T11:00:00.000Z',
        name: '  Atomic Beacon  ',
        channels: 'off',
        targetGeneration: '1',
      },
    });
    expect(combined.value.configSyncCompleted).toBe(true);
    expect(combined.value.settingsRevision?.document.channels).toBe('off');
    expect(existsSync(configPath)).toBe(false);

    const metaAfter = await client.read(target, workspaceStorageOperations.ops.productProjection, {
      dataRoot: fx.dataRoot,
      caller: fx.caller,
      projection: { workspaceId: fx.workspaceId, mode: 'metadata', lifecycleState: 'active' },
    });
    expect(metaAfter.kind).toBe('ready');
    if (metaAfter.kind === 'ready') {
      expect(metaAfter.metadata.name).toBe('Atomic Beacon');
      expect(metaAfter.metadata.channels).toBe('off');
    }

    // Combined rename + channels with invalid blank name must roll back BOTH (neither commits).
    await expect(
      client.write(target, workspaceStorageOperations.ops.recordUpdate, {
        caller: fx.caller,
        update: {
          dataRoot: fx.dataRoot,
          workspaceId: fx.workspaceId,
          requestId: randomUUID(),
          updatedAt: '2026-12-28T11:05:00.000Z',
          name: '   ',
          channels: 'on',
          targetGeneration: '1',
        },
      })
    ).rejects.toThrow();

    const metaAfterFailed = await client.read(
      target,
      workspaceStorageOperations.ops.productProjection,
      {
        dataRoot: fx.dataRoot,
        caller: fx.caller,
        projection: { workspaceId: fx.workspaceId, mode: 'metadata', lifecycleState: 'active' },
      }
    );
    expect(metaAfterFailed.kind).toBe('ready');
    if (metaAfterFailed.kind === 'ready') {
      expect(metaAfterFailed.metadata.name).toBe('Atomic Beacon');
      expect(metaAfterFailed.metadata.channels).toBe('off');
    }
    expect(existsSync(configPath)).toBe(false);
  });

  it('writes validated Workspace name in control_workspaces via setControlWorkspaceNameForConversionInTx and fails closed on mismatch or damage', async () => {
    const fx = await createConvertedFixture('Stale Name');
    await shutdownAllCoreStorageClients({ drain: true });
    const dbPath = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      1
    );
    const db = new Database(dbPath);
    try {
      const sql = {
        get: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
          db.prepare(query).get(...params) as T | undefined,
        run: (query: string, ...params: unknown[]) => ({
          changes: db.prepare(query).run(...params).changes,
        }),
      };
      const beforeRow = db
        .prepare('SELECT revision, record_json FROM control_workspaces WHERE id = ?')
        .get(fx.workspaceId) as { readonly revision: number; readonly record_json: string };
      const beforeRecord = JSON.parse(beforeRow.record_json) as Record<string, unknown>;

      setControlWorkspaceNameForConversionInTx(sql, fx.workspaceId, '  Converted Harbor  ');

      const afterRow = db
        .prepare('SELECT revision, record_json FROM control_workspaces WHERE id = ?')
        .get(fx.workspaceId) as { readonly revision: number; readonly record_json: string };
      const afterRecord = JSON.parse(afterRow.record_json) as Record<string, unknown>;
      expect(afterRow.revision).toBe(beforeRow.revision);
      expect(afterRecord.name).toBe('Converted Harbor');
      expect(afterRecord.id).toBe(beforeRecord.id);
      expect(afterRecord.kind).toBe(beforeRecord.kind);
      expect(afterRecord.createdAt).toBe(beforeRecord.createdAt);
      expect(afterRecord.updatedAt).toBe(beforeRecord.updatedAt);

      // Blank name refuses 409 recovery_required.
      expect(() => setControlWorkspaceNameForConversionInTx(sql, fx.workspaceId, '   ')).toThrow(
        /non-empty Workspace name/i
      );

      // Owner mismatch refuses 409 recovery_required.
      expect(() =>
        setControlWorkspaceNameForConversionInTx(sql, allocateEntityId('ws'), 'Other')
      ).toThrow(/missing or mismatched/i);

      // Missing table refuses 409 recovery_required.
      db.exec('DROP TABLE control_workspaces');
      expect(() =>
        setControlWorkspaceNameForConversionInTx(sql, fx.workspaceId, 'Converted Harbor')
      ).toThrow(/missing or unreadable/i);
    } finally {
      db.close();
    }
  });
});

describe('C+S3 continuity-narrowing parity across single-Workspace preview/staging and whole-root restore', () => {
  it('blocks before swap when affected Server Policy rules span another Workspace, and plans/stages isolated narrowing with exact work-grant parity', async () => {
    const fx = await createConvertedFixture('Narrowing Lab');
    const otherWorkspaceId = allocateEntityId('ws');
    const nowIso = '2026-12-28T10:00:00.000Z';
    const human = { kind: 'human', id: fx.adminId } as const;
    const wsAnchor = {
      owner: { kind: 'workspace', workspaceId: fx.workspaceId },
      kind: 'workspace',
      id: fx.workspaceId,
    } as const;
    const wsTool = {
      kind: 'mcp-tool',
      workspaceId: fx.workspaceId,
      serverId: 'school',
      toolName: 'update',
    } as const;
    const otherTool = {
      kind: 'mcp-tool',
      workspaceId: otherWorkspaceId,
      serverId: 'school',
      toolName: 'update',
    } as const;

    // Seed one live work-scoped allow grant into the Workspace before capturing the backup.
    await shutdownAllCoreStorageClients({ drain: true });
    let capturedGrantId = '';
    const gen1Db = new Database(
      workspaceGenerationPath(workspaceLiveDir(fx.dataRoot, fx.workspaceId), fx.workspaceId, 1)
    );
    try {
      capturedGrantId = controlStoreFor(gen1Db).write((tx) =>
        seedCapturedLiveWorkAllowGrant(tx, fx.workspaceId, fx.adminId, nowIso)
      );
    } finally {
      gen1Db.close();
    }

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // 1. Cross-Workspace finite Server Policy rule MUST block both preview and staging before swap!
    const crossScopeDoc = PolicyDocumentV1Schema.parse({
      schemaVersion: 1,
      groups: [],
      statements: [
        {
          id: 'shared-finite-allow',
          kind: 'permission',
          state: 'active',
          effect: 'allow',
          grant: { kind: 'ordinary' },
          author: human,
          authority: { kind: 'human', userId: fx.adminId },
          authoredAt: nowIso,
          scope: { subjects: [human], actions: ['tool.use'], resources: [wsTool, otherTool] },
          lifetime: { anchor: wsAnchor, uses: 1 },
        },
      ],
    });
    await shutdownAllCoreStorageClients({ drain: true });
    publishServerPolicyDocument(fx.dataRoot, fx.adminId, crossScopeDoc);

    const damageDigest = `sha256:${'a'.repeat(64)}`;
    const blockedCmp = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
      damageInspector: async () => ({
        damageDigest,
        failedChecks: [DATABASE_CHECK],
      }),
    });
    expect(blockedCmp.canRestore).toBe(false);
    expect(blockedCmp.resets.authorityNarrowing?.status).toBe('blocked');
    expect(
      blockedCmp.resets.authorityNarrowing?.blockedServerPolicyStatements.map((s) => s.id)
    ).toEqual(['shared-finite-allow']);
    expect(blockedCmp.blockers).toContainEqual(
      expect.objectContaining({
        code: 'access_reference_invalid',
        details: expect.objectContaining({
          reason: 'policy_narrowing_blocked',
          blockedStatementIds: ['shared-finite-allow'],
        }),
      })
    );

    const serverBlocked = await readRestoreServerAuthority(fx.dataRoot, fx.caller, fx.adminId, [
      { userId: fx.adminId, status: 'active' },
    ]);
    await expect(
      stageWorkspaceRestoreTreeAsync({
        dataRoot: fx.dataRoot,
        workspaceId: fx.workspaceId,
        backupId,
        w7Revision: 2,
        previousGeneration: 1,
        nextGeneration: 2,
        ownerUserId: fx.adminId,
        server: serverBlocked,
        accessChangesDigest: undefined,
        failedChecks: [DATABASE_CHECK],
        restoredBy: { userId: fx.adminId, requestId: randomUUID() },
        expectedPurposes: ['backup', 'preservation'],
        channelsBlocked: false,
      })
    ).rejects.toThrow(/shared-finite-allow/);

    // 2. Workspace-isolated finite allow + write exception: preview and staging agree on exact sets!
    const isolatedDoc = PolicyDocumentV1Schema.parse({
      schemaVersion: 1,
      groups: [],
      statements: [
        {
          id: 'ws-finite-allow',
          kind: 'permission',
          state: 'active',
          effect: 'allow',
          grant: { kind: 'ordinary' },
          author: human,
          authority: { kind: 'human', userId: fx.adminId },
          authoredAt: nowIso,
          scope: { subjects: [human], actions: ['tool.use'], resources: [wsTool] },
          lifetime: { anchor: wsAnchor, uses: 1 },
        },
        {
          id: 'ws-write-exc',
          kind: 'permission',
          state: 'active',
          effect: 'allow',
          grant: { kind: 'ordinary' },
          author: human,
          authority: { kind: 'human', userId: fx.adminId },
          authoredAt: nowIso,
          scope: {
            subjects: [human],
            actions: ['action.execute'],
            resources: [
              {
                kind: 'external-action',
                workspaceId: fx.workspaceId,
                actionOrigin: 'connector',
                connectionId: policyDigest('school'),
                actionId: 'update',
                actionVersion: policyDigest('v1'),
              },
            ],
          },
          lifetime: { anchor: wsAnchor },
        },
      ],
    });
    await shutdownAllCoreStorageClients({ drain: true });
    publishServerPolicyDocument(fx.dataRoot, fx.adminId, isolatedDoc);

    const plannedCmp = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
      damageInspector: async () => ({
        damageDigest,
        failedChecks: [DATABASE_CHECK],
      }),
    });
    expect(plannedCmp.canRestore).toBe(true);
    expect(plannedCmp.resets.authorityNarrowing?.status).toBe('planned');
    expect(plannedCmp.resets.authorityNarrowing?.closedWorkAllowGrantIds).toEqual([
      capturedGrantId,
    ]);
    expect(
      plannedCmp.resets.authorityNarrowing?.removedServerPolicyStatements.map((s) => s.id)
    ).toEqual(['ws-finite-allow', 'ws-write-exc']);

    // Staging closes the exact same work allow grant and produces the exact same Server narrowing plan.
    const serverIsolated = await readRestoreServerAuthority(fx.dataRoot, fx.caller, fx.adminId, [
      { userId: fx.adminId, status: 'active' },
    ]);
    const staged = await stageWorkspaceRestoreTreeAsync({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      backupId,
      w7Revision: 3,
      previousGeneration: 1,
      nextGeneration: 2,
      ownerUserId: fx.adminId,
      server: serverIsolated,
      accessChangesDigest: undefined,
      failedChecks: [DATABASE_CHECK],
      restoredBy: { userId: fx.adminId, requestId: randomUUID() },
      expectedPurposes: ['backup', 'preservation'],
      channelsBlocked: false,
    });
    expect(staged.closedWorkAllowGrantIds).toEqual([capturedGrantId]);
    expect(staged.workAllowClosureAuditEventId).toBeTruthy();
    expect(staged.serverPolicyNarrowing?.plan.removed.map((s) => s.id)).toEqual([
      'ws-finite-allow',
      'ws-write-exc',
    ]);
    expect(staged.serverPolicyNarrowing?.plan.blocked).toEqual([]);

    // Staged DB has zero live work allows left and records authority_lost closure!
    const stagedDb = new Database(workspaceGenerationPath(staged.stageDir, fx.workspaceId, 2), {
      readonly: true,
    });
    try {
      expect(listCapturedLiveWorkAllowGrantIdsInTx(createStagingReadTx(stagedDb))).toEqual([]);
      const closure = stagedDb
        .prepare('SELECT cause, audit_event_id FROM work_policy_grant_closures WHERE grant_id = ?')
        .get(capturedGrantId) as { readonly cause: string; readonly audit_event_id: string };
      expect(closure.cause).toBe('authority_lost');
      expect(closure.audit_event_id).toBe(staged.workAllowClosureAuditEventId);
    } finally {
      stagedDb.close();
    }
  });

  it('narrows Server Policy and closes captured work grants on whole-root restore with --replaces none (9000, 9003)', async () => {
    const fx = await createConvertedFixture('Whole Root Harbor');
    const nowIso = '2026-12-28T10:00:00.000Z';
    const human = { kind: 'human', id: fx.adminId } as const;
    const serverAnchor = { owner: { kind: 'server' }, kind: 'server', id: 'server' } as const;
    const wsAnchor = {
      owner: { kind: 'workspace', workspaceId: fx.workspaceId },
      kind: 'workspace',
      id: fx.workspaceId,
    } as const;
    const wsGoalAnchor = {
      owner: { kind: 'workspace', workspaceId: fx.workspaceId },
      kind: 'goal',
      id: 'goal_1',
    } as const;
    const wsContainer = {
      kind: 'container',
      container: {
        owner: { kind: 'workspace', workspaceId: fx.workspaceId },
        kind: 'workspace',
        id: fx.workspaceId,
      },
    } as const;
    const serverContainer = {
      kind: 'container',
      container: {
        owner: { kind: 'server' },
        kind: 'server',
        id: 'server',
      },
    } as const;

    const wholeDoc = PolicyDocumentV1Schema.parse({
      schemaVersion: 1,
      groups: [],
      statements: [
        {
          id: 'ws-delegated-finite-allow',
          kind: 'permission',
          state: 'active',
          effect: 'allow',
          grant: { kind: 'ordinary' },
          author: { kind: 'agent', id: 'goal-coordinator' },
          authority: {
            kind: 'delegation',
            statement: { id: 'goal-root', digest: policyDigest('goal-root') },
          },
          authoredAt: nowIso,
          scope: {
            subjects: [{ kind: 'agent', id: 'goal-worker-1' }],
            actions: ['thread.read'],
            resources: [wsContainer],
          },
          lifetime: { anchor: wsGoalAnchor, uses: 1 },
        },
        {
          id: 'ws-write-exc',
          kind: 'permission',
          state: 'active',
          effect: 'allow',
          grant: { kind: 'ordinary' },
          author: human,
          authority: { kind: 'human', userId: fx.adminId },
          authoredAt: nowIso,
          scope: {
            subjects: [human],
            actions: ['action.execute'],
            resources: [
              {
                kind: 'external-action',
                workspaceId: fx.workspaceId,
                actionOrigin: 'connector',
                connectionId: policyDigest('school'),
                actionId: 'update',
                actionVersion: policyDigest('v1'),
              },
            ],
          },
          lifetime: { anchor: wsAnchor },
        },
        {
          id: 'srv-keep-prohibit',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: human,
          authority: { kind: 'human', userId: fx.adminId },
          authoredAt: nowIso,
          scope: { subjects: [human], actions: ['thread.read'], resources: [serverContainer] },
          lifetime: { anchor: serverAnchor },
        },
      ],
    });

    await shutdownAllCoreStorageClients({ drain: true });
    publishServerPolicyDocument(fx.dataRoot, fx.adminId, wholeDoc);

    // Seed a migrated User DB and a captured live work allow grant in the Workspace DB.
    mkdirSync(join(fx.dataRoot, 'users', fx.adminId, 'db'), { recursive: true });
    const uDb = new Database(userDbPath(fx.dataRoot, fx.adminId));
    try {
      applyNativeScopeMigrations(uDb, 'user');
    } finally {
      uDb.close();
    }
    let capturedGrantId = '';
    const wsDb = new Database(
      workspaceGenerationPath(workspaceLiveDir(fx.dataRoot, fx.workspaceId), fx.workspaceId, 1)
    );
    try {
      capturedGrantId = controlStoreFor(wsDb).write((tx) =>
        seedCapturedLiveWorkAllowGrant(tx, fx.workspaceId, fx.adminId, nowIso)
      );
    } finally {
      wsDb.close();
    }

    const stagingRoot = mkdtempSync(join(tmpdir(), 'openkit-whole-narrow-staging-'));
    roots.push(stagingRoot);
    cpSync(fx.dataRoot, stagingRoot, { recursive: true });

    const report = await reconcileStagedRestoreEndings({
      stagingRoot,
      backupId: 'bak-whole-narrow-1',
      backupCreatedAt: nowIso,
      replacesSource: {
        mode: 'none',
        replacedPath: null,
        lockDistinctPath: null,
        notices: [],
      },
      now: new Date('2026-12-28T10:30:00.000Z'),
    });
    expect(report.replacesMode).toBe('none');

    // Staged Core Policy head advanced via restore-authority-narrowing with decision_id = NULL,
    // keeping srv-keep-prohibit and removing all three lost-continuity allowances.
    const stagedCore = new Database(coreDbPath(stagingRoot), { readonly: true });
    try {
      const tx = createStagingReadTx(stagedCore);
      const headId = readPolicyHeadIdInTx(tx, { kind: 'server' });
      expect(headId).toBeTruthy();
      const revision = readPolicyRevisionInTx(tx, { kind: 'server' }, headId!);
      expect(revision?.origin).toBe('restore-authority-narrowing');
      expect(revision?.restore?.decidingActor).toEqual({
        kind: 'system',
        id: 'openkit-restore',
        responsibleUserId: null,
      });
      expect(revision?.document.statements.map((s) => s.id)).toEqual(['srv-keep-prohibit']);
      const row = stagedCore
        .prepare('SELECT decision_id FROM policy_revisions WHERE revision_id = ?')
        .get(headId!) as { readonly decision_id: string | null };
      expect(row.decision_id).toBeNull();
    } finally {
      stagedCore.close();
    }

    // Staged Workspace DB closed its captured live work allow grant via authority_lost.
    const stagedWs = new Database(
      workspaceGenerationPath(workspaceLiveDir(stagingRoot, fx.workspaceId), fx.workspaceId, 1),
      { readonly: true }
    );
    try {
      expect(listCapturedLiveWorkAllowGrantIdsInTx(createStagingReadTx(stagedWs))).toEqual([]);
      const closure = stagedWs
        .prepare('SELECT cause FROM work_policy_grant_closures WHERE grant_id = ?')
        .get(capturedGrantId) as { readonly cause: string } | undefined;
      expect(closure?.cause).toBe('authority_lost');
    } finally {
      stagedWs.close();
    }
  });

  it('commits Server Policy narrowing atomically inside restoreActivateCommit on damaged single-Workspace restore (dcd83e52, 9003)', async () => {
    const fx = await createConvertedFixture('Damaged Commit Harbor');
    const nowIso = '2026-12-28T10:00:00.000Z';
    const human = { kind: 'human', id: fx.adminId } as const;
    const serverAnchor = { owner: { kind: 'server' }, kind: 'server', id: 'server' } as const;
    const wsAnchor = {
      owner: { kind: 'workspace', workspaceId: fx.workspaceId },
      kind: 'workspace',
      id: fx.workspaceId,
    } as const;
    const wsGoalAnchor = {
      owner: { kind: 'workspace', workspaceId: fx.workspaceId },
      kind: 'goal',
      id: 'goal_2',
    } as const;
    const wsContainer = {
      kind: 'container',
      container: {
        owner: { kind: 'workspace', workspaceId: fx.workspaceId },
        kind: 'workspace',
        id: fx.workspaceId,
      },
    } as const;
    const serverContainer = {
      kind: 'container',
      container: {
        owner: { kind: 'server' },
        kind: 'server',
        id: 'server',
      },
    } as const;

    // Seed captured live work allow grant before backup.
    await shutdownAllCoreStorageClients({ drain: true });
    let capturedGrantId = '';
    const gen1Path = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      1
    );
    const gen1Db = new Database(gen1Path);
    try {
      capturedGrantId = controlStoreFor(gen1Db).write((tx) =>
        seedCapturedLiveWorkAllowGrant(tx, fx.workspaceId, fx.adminId, nowIso)
      );
    } finally {
      gen1Db.close();
    }

    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // Publish Workspace-isolated finite allow + write exception + unrelated Server prohibition.
    await shutdownAllCoreStorageClients({ drain: true });
    publishServerPolicyDocument(
      fx.dataRoot,
      fx.adminId,
      PolicyDocumentV1Schema.parse({
        schemaVersion: 1,
        groups: [],
        statements: [
          {
            id: 'ws-finite-allow',
            kind: 'permission',
            state: 'active',
            effect: 'allow',
            grant: { kind: 'ordinary' },
            author: { kind: 'agent', id: 'goal-coordinator' },
            authority: {
              kind: 'delegation',
              statement: { id: 'goal-root', digest: policyDigest('goal-root') },
            },
            authoredAt: nowIso,
            scope: {
              subjects: [{ kind: 'agent', id: 'goal-worker-1' }],
              actions: ['thread.read'],
              resources: [wsContainer],
            },
            lifetime: { anchor: wsGoalAnchor, uses: 1 },
          },
          {
            id: 'ws-write-exc',
            kind: 'permission',
            state: 'active',
            effect: 'allow',
            grant: { kind: 'ordinary' },
            author: human,
            authority: { kind: 'human', userId: fx.adminId },
            authoredAt: nowIso,
            scope: {
              subjects: [human],
              actions: ['action.execute'],
              resources: [
                {
                  kind: 'external-action',
                  workspaceId: fx.workspaceId,
                  actionOrigin: 'connector',
                  connectionId: policyDigest('school'),
                  actionId: 'update',
                  actionVersion: policyDigest('v1'),
                },
              ],
            },
            lifetime: { anchor: wsAnchor },
          },
          {
            id: 'srv-keep-prohibit',
            kind: 'permission',
            state: 'active',
            effect: 'prohibit',
            grant: { kind: 'ordinary' },
            author: human,
            authority: { kind: 'human', userId: fx.adminId },
            authoredAt: nowIso,
            scope: { subjects: [human], actions: ['thread.read'], resources: [serverContainer] },
            lifetime: { anchor: serverAnchor },
          },
        ],
      })
    );

    // Destroy the archived live Workspace DB so the real damage probe finds DATABASE_CHECK failed!
    writeFileSync(gen1Path, 'not-a-valid-sqlite-database', 'utf8');

    const cmp = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    expect(cmp.coverage.liveDamage.damaged).toBe(true);
    const damageDigest = cmp.coverage.liveDamage.damageDigest!;
    expect(damageDigest).toBeTruthy();

    const acceptedCmp = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
    });
    expect(acceptedCmp.canRestore).toBe(true);
    expect(acceptedCmp.resets.authorityNarrowing?.closedWorkAllowGrantIds).toEqual([
      capturedGrantId,
    ]);
    expect(
      acceptedCmp.resets.authorityNarrowing?.removedServerPolicyStatements.map((s) => s.id)
    ).toEqual(['ws-finite-allow', 'ws-write-exc']);

    const restored = await restoreWorkspaceWithChoice(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      requestId: randomUUID(),
      acceptDamagedState: damageDigest,
      confirmedChoice: acceptedCmp.canonicalChoice!,
    });
    expect(restored.report.disposition).toBe('restored');

    // Verify Core Policy head narrowed atomically with W1 (decision_id = NULL, responsibleUserId = adminId).
    await shutdownAllCoreStorageClients({ drain: true });
    const coreDb = new Database(coreDbPath(fx.dataRoot), { readonly: true });
    try {
      const tx = createStagingReadTx(coreDb);
      const headId = readPolicyHeadIdInTx(tx, { kind: 'server' });
      expect(headId).toBeTruthy();
      const revision = readPolicyRevisionInTx(tx, { kind: 'server' }, headId!);
      expect(revision?.origin).toBe('restore-authority-narrowing');
      expect(revision?.restore?.decidingActor).toEqual({
        kind: 'system',
        id: 'openkit-restore',
        responsibleUserId: fx.adminId,
      });
      expect(revision?.document.statements.map((s) => s.id)).toEqual(['srv-keep-prohibit']);
      const revRow = coreDb
        .prepare('SELECT decision_id FROM policy_revisions WHERE revision_id = ?')
        .get(headId!) as { readonly decision_id: string | null };
      expect(revRow.decision_id).toBeNull();
    } finally {
      coreDb.close();
    }

    // Verify placed gen-2 Workspace DB closed the captured live work allow grant via authority_lost.
    const gen2Db = new Database(
      workspaceGenerationPath(workspaceLiveDir(fx.dataRoot, fx.workspaceId), fx.workspaceId, 2),
      { readonly: true }
    );
    try {
      expect(listCapturedLiveWorkAllowGrantIdsInTx(createStagingReadTx(gen2Db))).toEqual([]);
      const closure = gen2Db
        .prepare('SELECT cause FROM work_policy_grant_closures WHERE grant_id = ?')
        .get(capturedGrantId) as { readonly cause: string } | undefined;
      expect(closure?.cause).toBe('authority_lost');
    } finally {
      gen2Db.close();
    }
  });
});
