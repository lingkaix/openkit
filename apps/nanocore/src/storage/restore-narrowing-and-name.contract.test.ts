// openkit-test-platform: posix

import { ExistingConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import { configStorageOperations } from '../storage-operations/config.js';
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
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import { bootConfigPath } from '../config/boot-config.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  narrowPolicyOnRestoreInTx,
  planPolicyRestoreNarrowing,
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
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { reconcileStagedRestoreEndings } from '../workspace/data-root-restore-endings.js';
import { compare as buildRestorePreview } from '../workspace/restore-report.js';
import { DATABASE_CHECK } from '../workspace/workspace-backup-bundle.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import {
  finishWorkspaceRestoreAttempt,
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { stageWorkspaceRestoreTreeAsync } from '../workspace/workspace-restore-files.js';
import {
  placeRestore,
  readRestoreServerAuthority,
  restoreBudget,
} from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { controlStoreFor, type StorageWriteTx } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  executeRegisteredStorageWrite,
  storageIdempotencyKey,
} from './core-write-operation-table.js';
import { listDataRootEntitiesReadOnly, openCoreDb } from './db.js';
import {
  fileWorkerEnsureWorkspaceKnowledgeConfig,
  fileWorkerKeepWorkspaceAsFound,
  fileWorkerSwapWorkspaceRestoreRoots,
  fileWorkerVerifyPlacedWorkspaceRestore,
  fileWorkerVerifyWorkspaceBackup,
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
import { CORE_CALLER, EMPTY_CLOSED_THREADS, type UserStorageCaller } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { exportWorkspaceRecords, WorkspaceCopy } from './workspace-copy.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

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
  ensureLayout(dataRoot);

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
    ).rejects.toThrow(/earlier release/);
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
          expectedReadSet: ExistingConfigReadSetSchema.parse(
            (
              await client.read(
                target,
                configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
                {
                  key: {
                    scopeKind: 'workspace',
                    ownerId: fx.workspaceId,
                    kind: 'workspace.settings',
                    instanceId: 'default',
                  },
                }
              )
            ).readSet
          ),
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

describe('SUP-RESTORE-HEAD-BINDING-1228 (7604f8d1, 0b7a1991, 58dc0f84)', () => {
  const emptyDoc = PolicyDocumentV1Schema.parse({
    schemaVersion: 1,
    groups: [],
    statements: [],
  });

  function readServerHeadId(dataRoot: string): string {
    const db = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const head = readPolicyHeadIdInTx(createStagingReadTx(db), { kind: 'server' });
      expect(head).toBeTruthy();
      return head!;
    } finally {
      db.close();
    }
  }

  function makeIsolatedFiniteAllowDoc(workspaceId: string, adminId: string, statementId: string) {
    const nowIso = '2026-12-28T10:00:00.000Z';
    return PolicyDocumentV1Schema.parse({
      schemaVersion: 1,
      groups: [],
      statements: [
        {
          id: statementId,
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
            resources: [
              {
                kind: 'container',
                container: {
                  owner: { kind: 'workspace', workspaceId },
                  kind: 'workspace',
                  id: workspaceId,
                },
              },
            ],
          },
          lifetime: {
            anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'goal', id: 'goal_2' },
            uses: 1,
          },
        },
        {
          id: 'srv-keep-prohibit',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: adminId },
          authority: { kind: 'human', userId: adminId },
          authoredAt: nowIso,
          scope: {
            subjects: [{ kind: 'human', id: adminId }],
            actions: ['thread.read'],
            resources: [
              {
                kind: 'container',
                container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
              },
            ],
          },
          lifetime: {
            anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
          },
        },
      ],
    });
  }

  it('refuses Server Policy head changes (incl. equal document under a new head) and changed removals at both W7 and W1 boundaries for sound and no-removal damaged restores', async () => {
    const fx = await createConvertedFixture('Head Binding Harbor');
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // 1. Sound restore: preview at head rev-1, then advance to rev-2 with an EQUAL empty document.
    const rev1 = readServerHeadId(fx.dataRoot);
    const soundPreview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    expect(soundPreview.canRestore).toBe(true);
    expect(soundPreview.resets.authorityNarrowing).toBeUndefined();

    await shutdownAllCoreStorageClients({ drain: true });
    const rev2 = publishServerPolicyDocument(fx.dataRoot, fx.adminId, emptyDoc);
    expect(rev2).not.toBe(rev1);

    await expect(
      restoreWorkspaceWithChoice(fx.dataRoot, {
        ...fx.restore,
        workspaceId: fx.workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: soundPreview.canonicalChoice!,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });

    // 2. W7 Core transaction boundary: stale head rev-1 (equal doc to rev-2) and wrong plan digest both fail before W7.
    const freshSoundPreview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    expect(freshSoundPreview.canRestore).toBe(true);
    const w7ReqId = randomUUID();
    const soundCommand = {
      workspaceId: fx.workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      confirmedChoice: freshSoundPreview.canonicalChoice!,
    };
    const preservationBackupId = allocateEntityId('wsbak');
    const client = getCoreStorageClient(fx.dataRoot);
    const preservation = await client.withWorkspaceFreeze(fx.workspaceId, (withinFreeze) =>
      captureWorkspaceBackupOffMain(fx.dataRoot, {
        caller: CORE_CALLER,
        workspaceId: fx.workspaceId,
        backupId: preservationBackupId,
        purpose: 'preservation',
        withinFreeze,
        requestBinding: {
          command: 'workspace.backup-restore',
          requestId: w7ReqId,
          actorId: fx.adminId,
          inputHash: sha256CanonicalJson(soundCommand),
        },
      })
    );
    const soundDigest = workspaceRestoreServerPolicyNarrowingDigest(
      { finite: [], writes: [] },
      { removed: [], blocked: [] }
    );
    await expect(
      client.write(coreTarget(fx.dataRoot), workspaceStorageOperations.ops.restoreStartCommit, {
        caller: fx.caller,
        actor: fx.restore.actor,
        start: {
          ...soundCommand,
          dataRoot: fx.dataRoot,
          expectedRegistryRevision: freshSoundPreview.live.registryRevision,
          requestId: w7ReqId,
          sourceManifestDigest: freshSoundPreview.backup.manifestDigest,
          preservationBackupId,
          preservationManifestDigest: preservation.capture!.manifestDigest,
          expectedServerPolicyHeadRevisionId: rev1,
          serverPolicyNarrowingDigest: soundDigest,
        },
      })
    ).rejects.toMatchObject({ code: 'conflict' });

    const wrongPlanDigest = workspaceRestoreServerPolicyNarrowingDigest(
      { finite: [{ kind: 'workspace', workspaceId: fx.workspaceId }], writes: [] },
      { removed: [], blocked: [] }
    );
    await expect(
      client.write(coreTarget(fx.dataRoot), workspaceStorageOperations.ops.restoreStartCommit, {
        caller: fx.caller,
        actor: fx.restore.actor,
        start: {
          ...soundCommand,
          dataRoot: fx.dataRoot,
          expectedRegistryRevision: freshSoundPreview.live.registryRevision,
          requestId: w7ReqId,
          sourceManifestDigest: freshSoundPreview.backup.manifestDigest,
          preservationBackupId,
          preservationManifestDigest: preservation.capture!.manifestDigest,
          expectedServerPolicyHeadRevisionId: rev2,
          serverPolicyNarrowingDigest: wrongPlanDigest,
        },
      })
    ).rejects.toMatchObject({ code: 'conflict' });

    // 3. No-removal damaged restore: commit W7 at rev-2 (empty policy -> 0 removals), then advance to rev-3 (equal doc)
    //    and then rev-4 (new Workspace finite allow -> changed removals); both fail BEFORE swap!
    const gen1Path = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      1
    );
    writeFileSync(gen1Path, 'corrupt-db-bytes', 'utf8');
    const dmgProbe = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const damageDigest = dmgProbe.coverage.liveDamage.damageDigest!;
    const dmgPreview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
    });
    expect(dmgPreview.canRestore).toBe(true);
    expect(dmgPreview.resets.authorityNarrowing?.removedServerPolicyStatements).toEqual([]);

    const dmgReqId = randomUUID();
    const dmgCommand = {
      workspaceId: fx.workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      acceptDamagedState: damageDigest,
      confirmedChoice: dmgPreview.canonicalChoice!,
    };
    const dmgPreservationId = allocateEntityId('wsbak');
    const dmgKept = await fileWorkerKeepWorkspaceAsFound({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      sourceGeneration: 1,
      capturedRevision: dmgPreview.live.registryRevision,
      backupId: dmgPreservationId,
      purpose: 'preservation',
      request: {
        command: 'workspace.backup-restore',
        requestId: dmgReqId,
        actorId: fx.adminId,
        inputHash: sha256CanonicalJson(dmgCommand),
      },
      createdAt: new Date().toISOString(),
      damageDigest,
      failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
    });
    const noOpLoss = {
      finite: [{ kind: 'workspace' as const, workspaceId: fx.workspaceId }],
      writes: [{ workspaceId: fx.workspaceId }],
    };
    const noOpDigest = workspaceRestoreServerPolicyNarrowingDigest(noOpLoss, {
      removed: [],
      blocked: [],
    });
    const w7 = await client.write(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreStartCommit,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        start: {
          ...dmgCommand,
          dataRoot: fx.dataRoot,
          expectedRegistryRevision: dmgPreview.live.registryRevision,
          requestId: dmgReqId,
          sourceManifestDigest: dmgPreview.backup.manifestDigest,
          preservationBackupId: dmgPreservationId,
          preservationManifestDigest: dmgKept.manifestDigest,
          expectedServerPolicyHeadRevisionId: rev2,
          serverPolicyNarrowingDigest: noOpDigest,
        },
      }
    );

    // Advance Policy head rev-2 -> rev-3 with EQUAL empty document -> placeRestore must refuse BEFORE swap.
    await shutdownAllCoreStorageClients({ drain: true });
    const rev3 = publishServerPolicyDocument(fx.dataRoot, fx.adminId, emptyDoc);
    expect(rev3).not.toBe(rev2);
    const verifiedSource = await fileWorkerVerifyWorkspaceBackup({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      backupId,
      expectedPurposes: ['backup', 'preservation'],
    });
    await expect(
      placeRestore(fx.dataRoot, {
        ...fx.restore,
        command: dmgCommand,
        requestId: dmgReqId,
        replaced: w7.value,
        verified: {
          manifestDigest: verifiedSource.manifestDigest,
          totalBytes: verifiedSource.totalBytes,
        },
        preservationBackupId: dmgPreservationId,
        preservationManifestDigest: dmgKept.manifestDigest,
        failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
        channelsBlocked: () => false,
        fileAdmission: undefined,
        budget: restoreBudget(),
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });

    // Advance Policy head rev-3 -> rev-4 adding a Workspace finite allow (changed removals) -> also refused BEFORE swap!
    await shutdownAllCoreStorageClients({ drain: true });
    publishServerPolicyDocument(
      fx.dataRoot,
      fx.adminId,
      makeIsolatedFiniteAllowDoc(fx.workspaceId, fx.adminId, 'ws-added-after-w7')
    );
    await expect(
      placeRestore(fx.dataRoot, {
        ...fx.restore,
        command: dmgCommand,
        requestId: dmgReqId,
        replaced: w7.value,
        verified: {
          manifestDigest: verifiedSource.manifestDigest,
          totalBytes: verifiedSource.totalBytes,
        },
        preservationBackupId: dmgPreservationId,
        preservationManifestDigest: dmgKept.manifestDigest,
        failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
        channelsBlocked: () => false,
        fileAdmission: undefined,
        budget: restoreBudget(),
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(existsSync(gen1Path)).toBe(true);
    expect(
      existsSync(
        workspaceGenerationPath(workspaceLiveDir(fx.dataRoot, fx.workspaceId), fx.workspaceId, 2)
      )
    ).toBe(false);
  });

  it('distinguishes recovery finisher from original requester, refuses unbound finish requests, and lets a valid second admin finish after requester loses authority', async () => {
    const fx = await createConvertedFixture('Finisher Distinction Harbor');
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // Seed second deployment administrator adminB.
    await shutdownAllCoreStorageClients({ drain: true });
    const adminBId = allocateEntityId('usr');
    const revBefore = publishServerPolicyDocument(
      fx.dataRoot,
      fx.adminId,
      makeIsolatedFiniteAllowDoc(fx.workspaceId, fx.adminId, 'ws-finite-finish')
    );
    {
      const coreDb = new Database(coreDbPath(fx.dataRoot));
      try {
        coreDb
          .prepare(
            `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
             VALUES (?, 'Second Admin', 'admin2@example.test', 1, 'human', 'active', 1734825600000, 1734825600000)`
          )
          .run(adminBId);
      } finally {
        coreDb.close();
      }
    }
    const callerB: UserStorageCaller = {
      kind: 'user',
      userId: adminBId,
      isDeploymentAdministrator: true,
      closed: EMPTY_CLOSED_THREADS,
    };
    const actorB = seedRestoreActor(fx.dataRoot, callerB);
    const restoreB = { caller: callerB, actor: actorB, recheck: async () => undefined };

    // Damage gen-1 and commit W7 as adminA (stopping before W1).
    const gen1Path = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      1
    );
    writeFileSync(gen1Path, 'corrupt-before-finish', 'utf8');
    const dmgProbe = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const damageDigest = dmgProbe.coverage.liveDamage.damageDigest!;
    const dmgPreview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
    });
    expect(dmgPreview.canRestore).toBe(true);

    const w7ReqId = randomUUID();
    const dmgCommand = {
      workspaceId: fx.workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      acceptDamagedState: damageDigest,
      confirmedChoice: dmgPreview.canonicalChoice!,
    };
    const preservationBackupId = allocateEntityId('wsbak');
    const client = getCoreStorageClient(fx.dataRoot);
    const kept = await fileWorkerKeepWorkspaceAsFound({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      sourceGeneration: 1,
      capturedRevision: dmgPreview.live.registryRevision,
      backupId: preservationBackupId,
      purpose: 'preservation',
      request: {
        command: 'workspace.backup-restore',
        requestId: w7ReqId,
        actorId: fx.adminId,
        inputHash: sha256CanonicalJson(dmgCommand),
      },
      createdAt: new Date().toISOString(),
      damageDigest,
      failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
    });
    const loss = {
      finite: [{ kind: 'workspace' as const, workspaceId: fx.workspaceId }],
      writes: [{ workspaceId: fx.workspaceId }],
    };
    const plan = {
      removed: dmgPreview.resets.authorityNarrowing!.removedServerPolicyStatements,
      blocked: [],
    };
    const w7 = await client.write(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreStartCommit,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        start: {
          ...dmgCommand,
          dataRoot: fx.dataRoot,
          expectedRegistryRevision: dmgPreview.live.registryRevision,
          requestId: w7ReqId,
          sourceManifestDigest: dmgPreview.backup.manifestDigest,
          preservationBackupId,
          preservationManifestDigest: kept.manifestDigest,
          expectedServerPolicyHeadRevisionId: revBefore,
          serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(loss, plan),
        },
      }
    );
    const restoreOriginalKey = workspaceRestoreW7OriginalKey(fx.workspaceId, fx.adminId, w7ReqId);

    // Revoke adminA's deployment admin token so adminA can no longer act.
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const coreDb = new Database(coreDbPath(fx.dataRoot));
      try {
        coreDb
          .prepare(
            `UPDATE openkit_access_tokens
             SET status = 'revoked', revoked_at = '2026-12-28T11:00:00.000Z'
             WHERE owner_user_id = ?`
          )
          .run(fx.adminId);
      } finally {
        coreDb.close();
      }
    }

    // Calling placeRestore directly as adminB with an UNBOUND finish requestId fails in restoreActivateCommit.
    const verifiedSource = await fileWorkerVerifyWorkspaceBackup({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      backupId,
      expectedPurposes: ['backup', 'preservation'],
    });
    await expect(
      placeRestore(fx.dataRoot, {
        ...restoreB,
        command: dmgCommand,
        requestId: w7ReqId,
        finish: { requestId: randomUUID(), requestedBy: fx.adminId },
        replaced: w7.value,
        verified: {
          manifestDigest: verifiedSource.manifestDigest,
          totalBytes: verifiedSource.totalBytes,
        },
        preservationBackupId,
        preservationManifestDigest: kept.manifestDigest,
        failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
        channelsBlocked: () => false,
        fileAdmission: undefined,
        budget: restoreBudget(),
      })
    ).rejects.toMatchObject({ code: 'conflict' });

    // Now finish properly through finishWorkspaceRestoreAttempt as adminB -> binds recoveryFinishRequest and succeeds!
    const finishReqId = randomUUID();
    const finished = await finishWorkspaceRestoreAttempt(fx.dataRoot, {
      ...restoreB,
      workspaceId: fx.workspaceId,
      restoreOriginalKey,
      w7Revision: w7.value.registryRevision,
      requestId: finishReqId,
    });
    expect(finished.report.disposition).toBe('restored');
    expect(finished.attempt.attempt.requestedBy).toBe(fx.adminId);
    expect(finished.attempt.attempt.finishedBy).toEqual({
      id: adminBId,
      requestId: finishReqId,
    });

    await shutdownAllCoreStorageClients({ drain: true });
    const coreDb = new Database(coreDbPath(fx.dataRoot), { readonly: true });
    try {
      const headId = readPolicyHeadIdInTx(createStagingReadTx(coreDb), { kind: 'server' });
      expect(headId).not.toBe(revBefore);
      const narrowedRev = readPolicyRevisionInTx(
        createStagingReadTx(coreDb),
        { kind: 'server' },
        headId!
      );
      expect(narrowedRev?.origin).toBe('restore-authority-narrowing');
      expect(narrowedRev?.document.statements.map((s) => s.id)).toEqual(['srv-keep-prohibit']);
      const finishAudit = coreDb
        .prepare(
          `SELECT actor_json, subject_json, request_id
           FROM audit_events
           WHERE workspace_id = ? AND action = 'workspace.recovery-finish' AND outcome = 'succeeded'`
        )
        .get(fx.workspaceId) as
        | {
            readonly actor_json: string;
            readonly subject_json: string | null;
            readonly request_id: string | null;
          }
        | undefined;
      expect(finishAudit?.request_id).toBe(finishReqId);
      expect(JSON.parse(finishAudit!.actor_json)).toEqual({ kind: 'user', id: adminBId });
      expect(JSON.parse(finishAudit!.subject_json!)).toEqual({ kind: 'user', id: fx.adminId });
    } finally {
      coreDb.close();
    }
  });

  it('rolls back W1, Policy narrowing, Audit, and receipt with zero partial effects when credential expires in beforeCommit', async () => {
    const fx = await createConvertedFixture('PreCommit Expiry Harbor');
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    await shutdownAllCoreStorageClients({ drain: true });
    const revBefore = publishServerPolicyDocument(
      fx.dataRoot,
      fx.adminId,
      makeIsolatedFiniteAllowDoc(fx.workspaceId, fx.adminId, 'ws-finite-expiry')
    );

    const gen1Path = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      1
    );
    writeFileSync(gen1Path, 'corrupt-expiry-test', 'utf8');
    const dmgProbe = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const damageDigest = dmgProbe.coverage.liveDamage.damageDigest!;
    const dmgPreview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
    });
    const w7ReqId = randomUUID();
    const dmgCommand = {
      workspaceId: fx.workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      acceptDamagedState: damageDigest,
      confirmedChoice: dmgPreview.canonicalChoice!,
    };
    const preservationBackupId = allocateEntityId('wsbak');
    const client = getCoreStorageClient(fx.dataRoot);
    const kept = await fileWorkerKeepWorkspaceAsFound({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      sourceGeneration: 1,
      capturedRevision: dmgPreview.live.registryRevision,
      backupId: preservationBackupId,
      purpose: 'preservation',
      request: {
        command: 'workspace.backup-restore',
        requestId: w7ReqId,
        actorId: fx.adminId,
        inputHash: sha256CanonicalJson(dmgCommand),
      },
      createdAt: new Date().toISOString(),
      damageDigest,
      failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
    });
    const loss = {
      finite: [{ kind: 'workspace' as const, workspaceId: fx.workspaceId }],
      writes: [{ workspaceId: fx.workspaceId }],
    };
    const plan = {
      removed: dmgPreview.resets.authorityNarrowing!.removedServerPolicyStatements,
      blocked: [],
    };
    const w7 = await client.write(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreStartCommit,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        start: {
          ...dmgCommand,
          dataRoot: fx.dataRoot,
          expectedRegistryRevision: dmgPreview.live.registryRevision,
          requestId: w7ReqId,
          sourceManifestDigest: dmgPreview.backup.manifestDigest,
          preservationBackupId,
          preservationManifestDigest: kept.manifestDigest,
          expectedServerPolicyHeadRevisionId: revBefore,
          serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(loss, plan),
        },
      }
    );

    // Stage, swap, and verify candidate gen-2 on disk so restoreActivateCommit reaches COMMIT.
    const verifiedSource = await fileWorkerVerifyWorkspaceBackup({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      backupId,
      expectedPurposes: ['backup', 'preservation'],
    });
    const server = await readRestoreServerAuthority(fx.dataRoot, fx.caller, fx.adminId, [
      { userId: fx.adminId, status: 'active' },
    ]);
    const staged = await stageWorkspaceRestoreTreeAsync({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      w7Revision: w7.value.registryRevision,
      backupId,
      previousGeneration: 1,
      nextGeneration: 2,
      restoredBy: { userId: fx.adminId, requestId: w7ReqId },
      ownerUserId: fx.adminId,
      server,
      accessChangesDigest: dmgCommand.confirmedChoice.accessChangesDigest,
      failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
      expectedPurposes: ['backup', 'preservation'],
      channelsBlocked: false,
    });
    await fileWorkerSwapWorkspaceRestoreRoots({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      w7Revision: w7.value.registryRevision,
      previousGeneration: 1,
      nextGeneration: 2,
    });
    const placed = await fileWorkerVerifyPlacedWorkspaceRestore({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      w7Revision: w7.value.registryRevision,
      backupId,
      predecessorGeneration: 1,
      nextGeneration: 2,
      expectedManifestDigest: verifiedSource.manifestDigest,
      expectedInventoryDigest: staged.inventoryDigest,
      expectedPurposes: ['backup', 'preservation'],
    });

    await shutdownAllCoreStorageClients({ drain: true });

    // Set admin token to expire at T0 + 30s; advance fake clock by 60s right before SQLite COMMIT.
    const t0 = new Date('2026-12-28T12:00:00.000Z');
    const coreDb = new Database(coreDbPath(fx.dataRoot));
    try {
      coreDb
        .prepare('UPDATE openkit_access_tokens SET expires_at = ? WHERE owner_user_id = ?')
        .run(new Date(t0.getTime() + 30_000).toISOString(), fx.adminId);
      const serverUsers = coreDb
        .prepare('SELECT id AS userId, status FROM users ORDER BY id')
        .all() as { userId: string; status: 'active' | 'disabled' }[];
      const authorityDigest = `sha256:${sha256CanonicalJson({
        ownerUserId: fx.adminId,
        serverUsers,
      })}`;
      const restoreOriginalKey = workspaceRestoreW7OriginalKey(fx.workspaceId, fx.adminId, w7ReqId);

      vi.useFakeTimers();
      vi.setSystemTime(t0);
      const registry = createStorageOperationRegistry([workspaceStorageOperations]);
      let beforeCommitRan = false;
      let caughtError: unknown;
      try {
        try {
          executeRegisteredStorageWrite(
            registry,
            coreDb,
            coreTarget(fx.dataRoot).dbKey,
            'core',
            undefined,
            workspaceStorageOperations.ops.restoreActivateCommit.op,
            {
              caller: fx.caller,
              actor: fx.restore.actor,
              activate: {
                ...dmgCommand,
                dataRoot: fx.dataRoot,
                sourceManifestDigest: verifiedSource.manifestDigest,
                authorityDigest,
                preservationBackupId,
                preservationManifestDigest: kept.manifestDigest,
                restoreOriginalKey,
                placedInventoryDigest: placed.placedInventoryDigest,
                placementProof: placed.placementProof,
                generation: 2,
                expectedRegistryRevision: w7.value.registryRevision,
                requestId: w7ReqId,
                interruptedTurnIds: [...staged.interruptedTurnIds],
                vault: staged.vault,
                expectedServerPolicyHeadRevisionId: revBefore,
                serverPolicyNarrowing: {
                  expectedHeadRevisionId: revBefore,
                  loss,
                  plan: {
                    removed: [...plan.removed],
                    blocked: [...plan.blocked],
                  },
                },
              },
            },
            {
              dataRoot: fx.dataRoot,
              beforeCommit: () => {
                beforeCommitRan = true;
                vi.advanceTimersByTime(60_000);
              },
            }
          );
        } catch (error) {
          caughtError = error;
        }
      } finally {
        vi.useRealTimers();
      }
      expect(beforeCommitRan).toBe(true);
      expect(caughtError).toMatchObject({
        code: 'deployment_admin_required',
        diagnostic: {
          check: 'workspace-restore-before-commit',
          stage: 'commit',
        },
      });

      // Verify ZERO partial effects committed!
      const reg = coreDb
        .prepare(
          'SELECT lifecycle_state, active_db_generation FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(fx.workspaceId) as { lifecycle_state: string; active_db_generation: number };
      expect(reg).toEqual({ lifecycle_state: 'restoring', active_db_generation: 1 });
      const w1Count = (
        coreDb
          .prepare(
            "SELECT COUNT(*) AS c FROM lifecycle_original_commits WHERE edge_id = 'W1' AND original_key LIKE 'workspace-w1-restore:%' AND json_extract(intent_json, '$.subjectId') = ?"
          )
          .get(fx.workspaceId) as { c: number }
      ).c;
      expect(w1Count).toBe(0);
      expect(readPolicyHeadIdInTx(createStagingReadTx(coreDb), { kind: 'server' })).toBe(revBefore);
      const narrowingRevs = (
        coreDb
          .prepare(
            "SELECT COUNT(*) AS c FROM policy_revisions WHERE origin = 'restore-authority-narrowing'"
          )
          .get() as { c: number }
      ).c;
      expect(narrowingRevs).toBe(0);
      const restoreAudits = (
        coreDb
          .prepare(
            "SELECT COUNT(*) AS c FROM audit_events WHERE action IN ('workspace.backup-restore', 'policy.restore-authority-narrowing')"
          )
          .get() as { c: number }
      ).c;
      expect(restoreAudits).toBe(0);
      const receipts = (
        coreDb
          .prepare(
            "SELECT COUNT(*) AS c FROM idempotency_requests WHERE command_name = 'workspace.restore'"
          )
          .get() as { c: number }
      ).c;
      expect(receipts).toBe(0);
    } finally {
      coreDb.close();
    }
  });

  it('verifies historical W1 Policy proof across later publications and pruned receipts without current-head equality, and refuses damaged or orphan proof', async () => {
    const fx = await createConvertedFixture('Historical Proof Harbor');
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    await shutdownAllCoreStorageClients({ drain: true });
    const rev1 = publishServerPolicyDocument(
      fx.dataRoot,
      fx.adminId,
      makeIsolatedFiniteAllowDoc(fx.workspaceId, fx.adminId, 'ws-finite-history')
    );

    const gen1Path = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      1
    );
    writeFileSync(gen1Path, 'corrupt-historical-proof', 'utf8');
    const dmgProbe = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const damageDigest = dmgProbe.coverage.liveDamage.damageDigest!;
    const dmgPreview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
    });
    const reqId = randomUUID();
    const restored = await restoreWorkspaceWithChoice(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      requestId: reqId,
      acceptDamagedState: damageDigest,
      confirmedChoice: dmgPreview.canonicalChoice!,
    });
    expect(restored.report.disposition).toBe('restored');
    const rev2 = readServerHeadId(fx.dataRoot);
    expect(rev2).not.toBe(rev1);

    // Publish a LATER Server Policy rev-3 so rev-2 is NO LONGER today's head!
    await shutdownAllCoreStorageClients({ drain: true });
    const rev3 = publishServerPolicyDocument(fx.dataRoot, fx.adminId, emptyDoc);
    expect(rev3).not.toBe(rev2);

    const client = getCoreStorageClient(fx.dataRoot);
    const query = {
      workspaceId: fx.workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      acceptDamagedState: damageDigest,
      confirmedChoice: dmgPreview.canonicalChoice!,
      requestId: reqId,
    };

    // Live replay still succeeds even though policy_heads === rev-3 !== rev-2!
    const liveReplay = await client.read(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreReceiptRead,
      { caller: fx.caller, actor: fx.restore.actor, query }
    );
    expect(liveReplay.status).toBe('match');

    const lookup = await client.read(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreOriginalLookup,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        query: {
          workspaceId: fx.workspaceId,
          restoreOriginalKey: restored.attemptKey.restoreOriginalKey,
          w7Revision: restored.attemptKey.w7Revision,
        },
      }
    );
    expect(lookup.w1?.serverPolicyNarrowing).toMatchObject({
      outcome: 'narrowed',
      expectedHeadRevisionId: rev1,
      successorRevisionId: rev2,
    });

    // Age W1 committed_at past DEFAULT_IDEMPOTENCY_TTL_MS and prune the idempotency receipt!
    await shutdownAllCoreStorageClients({ drain: true });
    const oldTime = new Date(Date.now() - DEFAULT_IDEMPOTENCY_TTL_MS - 60_000).toISOString();
    {
      const coreDb = new Database(coreDbPath(fx.dataRoot));
      try {
        coreDb
          .prepare(
            "UPDATE lifecycle_original_commits SET committed_at = ? WHERE edge_id = 'W1' AND request_id = ?"
          )
          .run(oldTime, reqId);
        coreDb
          .prepare("DELETE FROM idempotency_requests WHERE command_name = 'workspace.restore'")
          .run();
      } finally {
        coreDb.close();
      }
    }

    // Post-expiry & post-pruning replay STILL succeeds against historical policy_revisions!
    const prunedReplay = await getCoreStorageClient(fx.dataRoot).read(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreReceiptRead,
      { caller: fx.caller, actor: fx.restore.actor, query }
    );
    expect(prunedReplay.status).toBe('match');

    // Contradicting/missing historical Policy successor proof on W1 refuses replay with 409 recovery_required!
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const coreDb = new Database(coreDbPath(fx.dataRoot));
      try {
        const w1Row = coreDb
          .prepare(
            "SELECT original_key, intent_json FROM lifecycle_original_commits WHERE edge_id = 'W1' AND request_id = ?"
          )
          .get(reqId) as { readonly original_key: string; readonly intent_json: string };
        const tampered = JSON.parse(w1Row.intent_json) as {
          serverPolicyNarrowing: { successorRevisionId: string };
        };
        tampered.serverPolicyNarrowing.successorRevisionId = `sha256:${'0'.repeat(64)}`;
        coreDb
          .prepare(
            'UPDATE lifecycle_original_commits SET intent_json = ?, receipt_digest = ? WHERE original_key = ?'
          )
          .run(JSON.stringify(tampered), sha256CanonicalJson(tampered), w1Row.original_key);
      } finally {
        coreDb.close();
      }
    }
    await expect(
      getCoreStorageClient(fx.dataRoot).read(
        coreTarget(fx.dataRoot),
        workspaceStorageOperations.ops.restoreReceiptRead,
        { caller: fx.caller, actor: fx.restore.actor, query }
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Separately, on a completed sound restore (outcome 'not_needed'), an orphan narrowing revision refuses replay!
    const fxSound = await createConvertedFixture('Orphan Proof Harbor');
    const soundBackupId = await fxSound.backupNow();
    await fxSound.archiveNow();
    const soundPreview = await inspectWorkspaceRestoreComparison(fxSound.dataRoot, {
      ...fxSound.restore,
      workspaceId: fxSound.workspaceId,
      backupId: soundBackupId,
    });
    const soundReqId = randomUUID();
    const soundRestored = await restoreWorkspaceWithChoice(fxSound.dataRoot, {
      ...fxSound.restore,
      workspaceId: fxSound.workspaceId,
      backupId: soundBackupId,
      requestId: soundReqId,
      confirmedChoice: soundPreview.canonicalChoice!,
    });
    expect(soundRestored.report.disposition).toBe('restored');
    await shutdownAllCoreStorageClients({ drain: true });
    const orphanHead = publishServerPolicyDocument(
      fxSound.dataRoot,
      fxSound.adminId,
      makeIsolatedFiniteAllowDoc(fxSound.workspaceId, fxSound.adminId, 'ws-orphan-allow')
    );
    {
      const coreDb = new Database(coreDbPath(fxSound.dataRoot));
      try {
        controlStoreFor(coreDb).write((tx) => {
          const doc = readPolicyRevisionInTx(tx, { kind: 'server' }, orphanHead)!.document;
          const loss = {
            finite: [{ kind: 'workspace' as const, workspaceId: fxSound.workspaceId }],
            writes: [],
          };
          const plan = planPolicyRestoreNarrowing(doc, loss, fxSound.workspaceId);
          // Use the real narrowing helper to insert a contradictory orphan narrowing revision for soundReqId.
          narrowPolicyOnRestoreInTx(tx, {
            expectedHeadRevisionId: orphanHead,
            loss,
            plan,
            restore: {
              kind: 'workspace',
              workspaceId: fxSound.workspaceId,
              generation: 2,
              requestedBy: fxSound.adminId,
              requestId: soundReqId,
            },
            now: '2026-12-28T12:30:00.000Z',
          });
        });
      } finally {
        coreDb.close();
      }
    }
    await expect(
      getCoreStorageClient(fxSound.dataRoot).read(
        coreTarget(fxSound.dataRoot),
        workspaceStorageOperations.ops.restoreReceiptRead,
        {
          caller: fxSound.caller,
          actor: fxSound.restore.actor,
          query: {
            workspaceId: fxSound.workspaceId,
            backupId: soundBackupId,
            acknowledgeLostSafety: true,
            confirmedChoice: soundPreview.canonicalChoice!,
            requestId: soundReqId,
          },
        }
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
  });

  it('preserves completed legacy W7/W1 records and refuses unsupported versions, unknown fields, missing v2 proof, and mixed legacy/v2 pairs', async () => {
    const fx = await createConvertedFixture('Legacy Compatibility Harbor');
    const backupId = await fx.backupNow();
    await fx.archiveNow();
    const preview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const reqId = randomUUID();
    const restored = await restoreWorkspaceWithChoice(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      requestId: reqId,
      confirmedChoice: preview.canonicalChoice!,
    });
    const w7Key = restored.attemptKey.restoreOriginalKey;
    const w7Rev = restored.attemptKey.w7Revision;

    await shutdownAllCoreStorageClients({ drain: true });
    const coreDb = new Database(coreDbPath(fx.dataRoot));
    let originalW7Json = '';
    let originalW1Json = '';
    let w1Key = '';
    const oldTime = new Date(Date.now() - DEFAULT_IDEMPOTENCY_TTL_MS - 60_000).toISOString();
    try {
      const w7Row = coreDb
        .prepare('SELECT intent_json FROM lifecycle_original_commits WHERE original_key = ?')
        .get(w7Key) as { intent_json: string };
      const w1Row = coreDb
        .prepare(
          "SELECT original_key, intent_json FROM lifecycle_original_commits WHERE edge_id = 'W1' AND json_extract(intent_json, '$.restoreOriginalKey') = ?"
        )
        .get(w7Key) as { original_key: string; intent_json: string };
      originalW7Json = w7Row.intent_json;
      originalW1Json = w1Row.intent_json;
      w1Key = w1Row.original_key;
      coreDb
        .prepare('UPDATE lifecycle_original_commits SET committed_at = ? WHERE original_key = ?')
        .run(oldTime, w1Key);
      coreDb
        .prepare("DELETE FROM idempotency_requests WHERE command_name = 'workspace.restore'")
        .run();
    } finally {
      coreDb.close();
    }

    const rewriteIntent = (key: string, obj: Record<string, unknown>) => {
      const db = new Database(coreDbPath(fx.dataRoot));
      try {
        const json = JSON.stringify(obj);
        db.prepare(
          'UPDATE lifecycle_original_commits SET intent_json = ?, receipt_digest = ? WHERE original_key = ?'
        ).run(json, sha256CanonicalJson(obj), key);
      } finally {
        db.close();
      }
    };

    const readLookup = () =>
      getCoreStorageClient(fx.dataRoot).read(
        coreTarget(fx.dataRoot),
        workspaceStorageOperations.ops.restoreOriginalLookup,
        {
          caller: fx.caller,
          actor: fx.restore.actor,
          query: { workspaceId: fx.workspaceId, restoreOriginalKey: w7Key, w7Revision: w7Rev },
        }
      );

    // 1. Completed legacy W7 + legacy W1 (no intentVersion) -> preserved and readable!
    const legacyW7 = { ...(JSON.parse(originalW7Json) as Record<string, unknown>) };
    delete legacyW7.intentVersion;
    delete legacyW7.serverPolicyHeadRevisionId;
    delete legacyW7.serverPolicyNarrowingDigest;
    const legacyW1 = { ...(JSON.parse(originalW1Json) as Record<string, unknown>) };
    delete legacyW1.intentVersion;
    delete legacyW1.serverPolicyHeadRevisionId;
    delete legacyW1.serverPolicyNarrowingDigest;
    delete legacyW1.serverPolicyNarrowing;
    rewriteIntent(w7Key, legacyW7);
    rewriteIntent(w1Key, legacyW1);
    const legacyResult = await readLookup();
    expect(legacyResult.w7?.serverPolicyHeadRevisionId).toBeNull();
    expect(legacyResult.w1?.toGeneration).toBe(2);

    // 2. Mixed legacy W7 + v2 W1 -> refused (publication-version)!
    await shutdownAllCoreStorageClients({ drain: true });
    rewriteIntent(w1Key, JSON.parse(originalW1Json) as Record<string, unknown>);
    await expect(readLookup()).rejects.toMatchObject({ code: 'recovery_required' });

    // 3. Unknown field on W7 -> refused (original-shape)!
    await shutdownAllCoreStorageClients({ drain: true });
    rewriteIntent(w7Key, {
      ...(JSON.parse(originalW7Json) as Record<string, unknown>),
      unexpectedField: 'boom',
    });
    await expect(readLookup()).rejects.toMatchObject({ code: 'recovery_required' });

    // 4. Unsupported intentVersion: 3 -> refused (original-shape)!
    await shutdownAllCoreStorageClients({ drain: true });
    rewriteIntent(w7Key, {
      ...(JSON.parse(originalW7Json) as Record<string, unknown>),
      intentVersion: 3,
    });
    await expect(readLookup()).rejects.toMatchObject({ code: 'recovery_required' });

    // 5. v2 W7 missing required serverPolicyHeadRevisionId -> refused (original-shape)!
    await shutdownAllCoreStorageClients({ drain: true });
    const missingHeadW7 = { ...(JSON.parse(originalW7Json) as Record<string, unknown>) };
    delete missingHeadW7.serverPolicyHeadRevisionId;
    rewriteIntent(w7Key, missingHeadW7);
    await expect(readLookup()).rejects.toMatchObject({ code: 'recovery_required' });
  });

  it('refuses an Audit-only orphan on a proved no-op restore while keeping a separate valid attempt by the same requester with a different requestId valid (8c578688)', async () => {
    const fx = await createConvertedFixture('NoOp Audit Orphan Harbor');
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // 1. Proved no-op damaged restore (empty Server Policy -> 0 removals, outcome: 'no_op').
    const head1 = readServerHeadId(fx.dataRoot);
    const gen1Path = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      1
    );
    writeFileSync(gen1Path, 'corrupt-noop-attempt-1', 'utf8');
    const dmgProbe1 = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const damageDigest1 = dmgProbe1.coverage.liveDamage.damageDigest!;
    const dmgPreview1 = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest1,
    });
    expect(dmgPreview1.canRestore).toBe(true);
    expect(dmgPreview1.resets.authorityNarrowing?.removedServerPolicyStatements).toEqual([]);

    const reqId1 = randomUUID();
    const attempt1 = await restoreWorkspaceWithChoice(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      requestId: reqId1,
      acceptDamagedState: damageDigest1,
      confirmedChoice: dmgPreview1.canonicalChoice!,
    });
    expect(attempt1.report.disposition).toBe('restored');

    // Verify attempt 1 recorded outcome: 'no_op' with expectedHeadRevisionId === head1.
    const lookup1Before = await getCoreStorageClient(fx.dataRoot).read(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreOriginalLookup,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        query: {
          workspaceId: fx.workspaceId,
          restoreOriginalKey: attempt1.attemptKey.restoreOriginalKey,
          w7Revision: attempt1.attemptKey.w7Revision,
        },
      }
    );
    expect(lookup1Before.w1?.serverPolicyNarrowing).toEqual({
      outcome: 'no_op',
      expectedHeadRevisionId: head1,
    });

    // 2. Archive and complete a SECOND valid attempt by the SAME requester with a DIFFERENT requestId (narrowed).
    await fx.archiveNow();
    await shutdownAllCoreStorageClients({ drain: true });
    const head2 = publishServerPolicyDocument(
      fx.dataRoot,
      fx.adminId,
      makeIsolatedFiniteAllowDoc(fx.workspaceId, fx.adminId, 'ws-second-attempt-allow')
    );
    const gen2Path = workspaceGenerationPath(
      workspaceLiveDir(fx.dataRoot, fx.workspaceId),
      fx.workspaceId,
      2
    );
    writeFileSync(gen2Path, 'corrupt-attempt-2', 'utf8');
    const dmgProbe2 = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const damageDigest2 = dmgProbe2.coverage.liveDamage.damageDigest!;
    const dmgPreview2 = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest2,
    });
    expect(dmgPreview2.canRestore).toBe(true);

    const reqId2 = randomUUID();
    expect(reqId2).not.toBe(reqId1);
    const attempt2 = await restoreWorkspaceWithChoice(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      requestId: reqId2,
      acceptDamagedState: damageDigest2,
      confirmedChoice: dmgPreview2.canonicalChoice!,
    });
    expect(attempt2.report.disposition).toBe('restored');
    const narrowedHead2 = readServerHeadId(fx.dataRoot);
    expect(narrowedHead2).not.toBe(head2);

    // Both attempt 1 (no-op) and attempt 2 (narrowed, same requester, different requestId) verify cleanly!
    const client = getCoreStorageClient(fx.dataRoot);
    const replay1Ok = await client.read(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreReceiptRead,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        query: {
          workspaceId: fx.workspaceId,
          backupId,
          acknowledgeLostSafety: true,
          acceptDamagedState: damageDigest1,
          confirmedChoice: dmgPreview1.canonicalChoice!,
          requestId: reqId1,
        },
      }
    );
    expect(replay1Ok.status).toBe('match');
    const replay2Ok = await client.read(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreReceiptRead,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        query: {
          workspaceId: fx.workspaceId,
          backupId,
          acknowledgeLostSafety: true,
          acceptDamagedState: damageDigest2,
          confirmedChoice: dmgPreview2.canonicalChoice!,
          requestId: reqId2,
        },
      }
    );
    expect(replay2Ok.status).toBe('match');

    // 3. Insert an Audit-only orphan (policy.restore-authority-narrowing Audit with NO policy_revisions row) for attempt 1 (no_op).
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const coreDb = new Database(coreDbPath(fx.dataRoot));
      try {
        controlStoreFor(coreDb).write((tx) => {
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: fx.adminId },
              subject: { kind: 'user', id: fx.adminId },
              category: 'system',
              action: 'policy.restore-authority-narrowing',
              outcome: 'succeeded',
              now: new Date('2026-12-28T12:40:00.000Z'),
              resource: `workspace:${fx.workspaceId}`,
              resourceRevision: 2,
              requestId: reqId1,
              permissionDecisionId: null,
              summary: 'Orphan Audit-only narrowing event for proved no-op restore.',
            })
          );
        });
      } finally {
        coreDb.close();
      }
    }

    // Attempt 1 (no_op) now refuses with 409 recovery_required due to the Audit-only orphan!
    await expect(
      getCoreStorageClient(fx.dataRoot).read(
        coreTarget(fx.dataRoot),
        workspaceStorageOperations.ops.restoreReceiptRead,
        {
          caller: fx.caller,
          actor: fx.restore.actor,
          query: {
            workspaceId: fx.workspaceId,
            backupId,
            acknowledgeLostSafety: true,
            acceptDamagedState: damageDigest1,
            confirmedChoice: dmgPreview1.canonicalChoice!,
            requestId: reqId1,
          },
        }
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Attempt 2 (same requester, different requestId) STILL succeeds independently!
    const replay2StillOk = await getCoreStorageClient(fx.dataRoot).read(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreReceiptRead,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        query: {
          workspaceId: fx.workspaceId,
          backupId,
          acknowledgeLostSafety: true,
          acceptDamagedState: damageDigest2,
          confirmedChoice: dmgPreview2.canonicalChoice!,
          requestId: reqId2,
        },
      }
    );
    expect(replay2StillOk.status).toBe('match');
  });

  // Finish-receipt lifetime, 7-day interval, and expired-retention parity (A-PRT-106, A-PRT-109, 8ae6bed1, ae1aa7e6).
  const setupDamagedAttempt = async (label: string) => {
    const fx = await createConvertedFixture(label);
    const adminBId = allocateEntityId('usr');
    const adminBAt = new Date(1734825600000);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const coreDb = new Database(coreDbPath(fx.dataRoot));
      try {
        controlStoreFor(coreDb).write((tx) => {
          applyControlBetterAuthInTx(
            tx,
            {
              kind: 'human-create',
              requireBootstrap: false,
              record: {
                id: adminBId,
                displayName: 'Admin Two',
                email: 'admin2@example.test',
                emailVerified: true,
                image: null,
                createdAt: adminBAt,
                updatedAt: adminBAt,
                kind: 'human',
                lastSeenAt: null,
                status: 'active',
                disabledAt: null,
              },
            },
            adminBAt
          );
        });
      } finally {
        coreDb.close();
      }
    }
    const callerB = {
      kind: 'user' as const,
      userId: adminBId,
      isDeploymentAdministrator: true,
      closed: EMPTY_CLOSED_THREADS,
    };
    const restoreB = {
      caller: callerB,
      actor: seedRestoreActor(fx.dataRoot, callerB),
      recheck: async () => {},
    };

    const backupId = await fx.backupNow();
    await fx.archiveNow();
    await shutdownAllCoreStorageClients({ drain: true });
    const revBefore = publishServerPolicyDocument(
      fx.dataRoot,
      fx.adminId,
      makeIsolatedFiniteAllowDoc(fx.workspaceId, fx.adminId, 'ws-finite-receipt')
    );

    // Damage live Workspace DB so W1 must run Policy narrowing if allowed to commit.
    writeFileSync(
      workspaceGenerationPath(workspaceLiveDir(fx.dataRoot, fx.workspaceId), fx.workspaceId, 1),
      'corrupt-live-db-bytes',
      'utf8'
    );
    const dmgProbe = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
    });
    const damageDigest = dmgProbe.coverage.liveDamage.damageDigest!;
    const dmgPreview = await inspectWorkspaceRestoreComparison(fx.dataRoot, {
      ...fx.restore,
      workspaceId: fx.workspaceId,
      backupId,
      acceptDamagedState: damageDigest,
    });
    expect(dmgPreview.canRestore).toBe(true);
    const w7ReqId = randomUUID();
    const dmgCommand = {
      workspaceId: fx.workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
      acceptDamagedState: damageDigest,
      confirmedChoice: dmgPreview.canonicalChoice!,
    };
    const preservationBackupId = allocateEntityId('wsbak');
    const kept = await fileWorkerKeepWorkspaceAsFound({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      sourceGeneration: 1,
      capturedRevision: dmgPreview.live.registryRevision,
      backupId: preservationBackupId,
      purpose: 'preservation',
      request: {
        command: 'workspace.backup-restore',
        requestId: w7ReqId,
        actorId: fx.adminId,
        inputHash: sha256CanonicalJson(dmgCommand),
      },
      createdAt: new Date().toISOString(),
      damageDigest,
      failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
    });
    const loss = {
      finite: [{ kind: 'workspace' as const, workspaceId: fx.workspaceId }],
      writes: [{ workspaceId: fx.workspaceId }],
    };
    const plan = {
      removed: dmgPreview.resets.authorityNarrowing!.removedServerPolicyStatements,
      blocked: [],
    };
    const w7 = await getCoreStorageClient(fx.dataRoot).write(
      coreTarget(fx.dataRoot),
      workspaceStorageOperations.ops.restoreStartCommit,
      {
        caller: fx.caller,
        actor: fx.restore.actor,
        start: {
          ...dmgCommand,
          dataRoot: fx.dataRoot,
          expectedRegistryRevision: dmgPreview.live.registryRevision,
          requestId: w7ReqId,
          sourceManifestDigest: dmgPreview.backup.manifestDigest,
          preservationBackupId,
          preservationManifestDigest: kept.manifestDigest,
          expectedServerPolicyHeadRevisionId: revBefore,
          serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(loss, plan),
        },
      }
    );
    const restoreOriginalKey = workspaceRestoreW7OriginalKey(fx.workspaceId, fx.adminId, w7ReqId);
    const verifiedSource = await fileWorkerVerifyWorkspaceBackup({
      dataRoot: fx.dataRoot,
      workspaceId: fx.workspaceId,
      backupId,
      expectedPurposes: ['backup', 'preservation'],
    });

    const bindFinish = async (finishReqId: string) => {
      await getCoreStorageClient(fx.dataRoot).write(
        coreTarget(fx.dataRoot),
        workspaceStorageOperations.ops.recoveryFinishRequest,
        {
          caller: callerB,
          actor: restoreB.actor,
          workspaceId: fx.workspaceId,
          requestId: finishReqId,
          restoreOriginalKey,
          w7Revision: w7.value.registryRevision,
        }
      );
    };

    const attemptPlace = (finishReqId: string) =>
      placeRestore(fx.dataRoot, {
        ...restoreB,
        command: dmgCommand,
        requestId: w7ReqId,
        finish: { requestId: finishReqId, requestedBy: fx.adminId },
        replaced: w7.value,
        verified: {
          manifestDigest: verifiedSource.manifestDigest,
          totalBytes: verifiedSource.totalBytes,
        },
        preservationBackupId,
        preservationManifestDigest: kept.manifestDigest,
        failedChecks: dmgPreview.coverage.liveDamage.failedChecks,
        channelsBlocked: () => false,
        fileAdmission: undefined,
        budget: restoreBudget(),
      });

    return {
      fx,
      adminBId,
      revBefore,
      restoreOriginalKey,
      bindFinish,
      attemptPlace,
    };
  };

  const assertNoW1NarrowingOrSuccessAudit = (
    dataRoot: string,
    workspaceId: string,
    revBefore: string,
    finishReqId: string
  ) => {
    const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const readTx = createStagingReadTx(coreDb);
      expect(readPolicyHeadIdInTx(readTx, { kind: 'server' })).toBe(revBefore);
      const w1Count = readTx.get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM lifecycle_original_commits
         WHERE object_name = 'Workspace' AND edge_id = 'W1'
           AND original_key LIKE ?`,
        `workspace-w1-restore:${workspaceId}:%`
      );
      expect(w1Count?.count).toBe(0);
      const successFinishAudit = readTx.get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM audit_events
         WHERE workspace_id = ? AND action = 'workspace.recovery-finish'
           AND request_id = ? AND outcome = 'succeeded'`,
        workspaceId,
        finishReqId
      );
      expect(successFinishAudit?.count).toBe(0);
    } finally {
      coreDb.close();
    }
  };

  it('refuses early finish-receipt loss during its TTL with recovery_required before W1, Policy narrowing, or success Audit', async () => {
    const a1 = await setupDamagedAttempt('Finish Receipt Early Loss Harbor');
    const earlyLossReqId = randomUUID();
    await a1.bindFinish(earlyLossReqId);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const key = storageIdempotencyKey('workspace.recovery-finish', earlyLossReqId, {
        workspaceId: a1.fx.workspaceId,
        actorId: a1.adminBId,
      });
      const coreDb = new Database(coreDbPath(a1.fx.dataRoot));
      try {
        coreDb.prepare('DELETE FROM idempotency_requests WHERE request_key = ?').run(key);
      } finally {
        coreDb.close();
      }
    }
    await expect(a1.attemptPlace(earlyLossReqId)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    await shutdownAllCoreStorageClients({ drain: true });
    assertNoW1NarrowingOrSuccessAudit(
      a1.fx.dataRoot,
      a1.fx.workspaceId,
      a1.revBefore,
      earlyLossReqId
    );
  });

  it('refuses a malformed live finish-receipt interval with recovery_required before W1, Policy narrowing, or success Audit', async () => {
    const a2 = await setupDamagedAttempt('Finish Receipt Malformed Interval Harbor');
    const badIntervalReqId = randomUUID();
    await a2.bindFinish(badIntervalReqId);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const key = storageIdempotencyKey('workspace.recovery-finish', badIntervalReqId, {
        workspaceId: a2.fx.workspaceId,
        actorId: a2.adminBId,
      });
      const coreDb = new Database(coreDbPath(a2.fx.dataRoot));
      try {
        const row = coreDb
          .prepare('SELECT created_at FROM idempotency_requests WHERE request_key = ?')
          .get(key) as { readonly created_at: string };
        const bogusExpiresAt = new Date(Date.parse(row.created_at) + 60_000).toISOString();
        coreDb
          .prepare('UPDATE idempotency_requests SET expires_at = ? WHERE request_key = ?')
          .run(bogusExpiresAt, key);
      } finally {
        coreDb.close();
      }
    }
    await expect(a2.attemptPlace(badIntervalReqId)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    await shutdownAllCoreStorageClients({ drain: true });
    assertNoW1NarrowingOrSuccessAudit(
      a2.fx.dataRoot,
      a2.fx.workspaceId,
      a2.revBefore,
      badIntervalReqId
    );
  });

  it('completes recovery finish when a genuinely expired finish receipt with the seven-day interval is still retained alongside its aged request Audit', async () => {
    const a3 = await setupDamagedAttempt('Finish Receipt Expired Retained Harbor');
    const expiredRetainedReqId = randomUUID();
    await a3.bindFinish(expiredRetainedReqId);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const key = storageIdempotencyKey('workspace.recovery-finish', expiredRetainedReqId, {
        workspaceId: a3.fx.workspaceId,
        actorId: a3.adminBId,
      });
      const createdAtMs = Date.now() - DEFAULT_IDEMPOTENCY_TTL_MS - 86_400_000;
      const createdAtIso = new Date(createdAtMs).toISOString();
      const expiresAtIso = new Date(createdAtMs + DEFAULT_IDEMPOTENCY_TTL_MS).toISOString();
      const coreDb = new Database(coreDbPath(a3.fx.dataRoot));
      try {
        coreDb
          .prepare(
            'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_key = ?'
          )
          .run(createdAtIso, expiresAtIso, key);
        coreDb
          .prepare(
            `UPDATE audit_events SET created_at = ?
             WHERE workspace_id = ? AND action = 'workspace.recovery-finish.request' AND request_id = ?`
          )
          .run(createdAtIso, a3.fx.workspaceId, expiredRetainedReqId);
      } finally {
        coreDb.close();
      }
    }
    const expiredDone = await a3.attemptPlace(expiredRetainedReqId);
    expect(expiredDone.currentRevision).toBeGreaterThan(0);
  });

  it('completes recovery finish under durable aged request Audit evidence after an expired finish receipt is pruned', async () => {
    const a4 = await setupDamagedAttempt('Finish Receipt Pruned Harbor');
    const prunedReqId = randomUUID();
    await a4.bindFinish(prunedReqId);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const key = storageIdempotencyKey('workspace.recovery-finish', prunedReqId, {
        workspaceId: a4.fx.workspaceId,
        actorId: a4.adminBId,
      });
      const oldCreatedIso = new Date(
        Date.now() - DEFAULT_IDEMPOTENCY_TTL_MS - 86_400_000
      ).toISOString();
      const coreDb = new Database(coreDbPath(a4.fx.dataRoot));
      try {
        coreDb.prepare('DELETE FROM idempotency_requests WHERE request_key = ?').run(key);
        coreDb
          .prepare(
            `UPDATE audit_events SET created_at = ?
             WHERE workspace_id = ? AND action = 'workspace.recovery-finish.request' AND request_id = ?`
          )
          .run(oldCreatedIso, a4.fx.workspaceId, prunedReqId);
      } finally {
        coreDb.close();
      }
    }
    const prunedDone = await a4.attemptPlace(prunedReqId);
    expect(prunedDone.currentRevision).toBeGreaterThan(0);
  });

  it('treats a retained expired finish receipt with mismatched payload identically to a pruned receipt when its request Audit is past TTL', async () => {
    // A-PRT-109 retained-expiry parity (ae1aa7e6): a genuinely expired retained row with a
    // different response_id/input_hash alongside a legitimately old durable Audit MUST behave
    // identically to a pruned row (succeeds, never returns 409 conflict from expired payload),
    // while verifying the expired row is still present in idempotency_requests at the read.
    const a5 = await setupDamagedAttempt('Finish Receipt Expired Mismatch Parity Harbor');
    const expiredMismatchReqId = randomUUID();
    await a5.bindFinish(expiredMismatchReqId);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const key = storageIdempotencyKey('workspace.recovery-finish', expiredMismatchReqId, {
        workspaceId: a5.fx.workspaceId,
        actorId: a5.adminBId,
      });
      const oldCreatedMs = Date.now() - DEFAULT_IDEMPOTENCY_TTL_MS - 86_400_000;
      const oldCreatedIso = new Date(oldCreatedMs).toISOString();
      const oldExpiresIso = new Date(oldCreatedMs + DEFAULT_IDEMPOTENCY_TTL_MS).toISOString();
      const coreDb = new Database(coreDbPath(a5.fx.dataRoot));
      try {
        coreDb
          .prepare(
            `UPDATE idempotency_requests
             SET created_at = ?, expires_at = ?, response_id = ?, input_hash = ?
             WHERE request_key = ?`
          )
          .run(
            oldCreatedIso,
            oldExpiresIso,
            'workspace-w7-restore:expired-other-attempt',
            'sha256:000000000000000000000000000000000000000000000000000000000000dead',
            key
          );
        coreDb
          .prepare(
            `UPDATE audit_events SET created_at = ?
             WHERE workspace_id = ? AND action = 'workspace.recovery-finish.request' AND request_id = ?`
          )
          .run(oldCreatedIso, a5.fx.workspaceId, expiredMismatchReqId);
        // Confirm the expired row is still physically present before the deciding W1 read.
        const present = coreDb
          .prepare('SELECT 1 AS ok FROM idempotency_requests WHERE request_key = ?')
          .get(key) as { readonly ok: number } | undefined;
        expect(present?.ok).toBe(1);
      } finally {
        coreDb.close();
      }
    }
    const expiredMismatchDone = await a5.attemptPlace(expiredMismatchReqId);
    expect(expiredMismatchDone.currentRevision).toBeGreaterThan(0);
  });

  it('refuses a retained expired finish receipt against a still-recent request Audit with recovery_required before W1, Policy narrowing, or success Audit', async () => {
    // A-PRT-109 retained expired receipt against a still-recent request Audit MUST refuse
    // 409 recovery_required (same early-loss rule as an absent receipt) with zero W1/narrowing/Audit!
    const a6 = await setupDamagedAttempt('Finish Receipt Expired Recent Audit Harbor');
    const expiredRecentReqId = randomUUID();
    await a6.bindFinish(expiredRecentReqId);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const key = storageIdempotencyKey('workspace.recovery-finish', expiredRecentReqId, {
        workspaceId: a6.fx.workspaceId,
        actorId: a6.adminBId,
      });
      const oldCreatedMs = Date.now() - DEFAULT_IDEMPOTENCY_TTL_MS - 86_400_000;
      const oldCreatedIso = new Date(oldCreatedMs).toISOString();
      const oldExpiresIso = new Date(oldCreatedMs + DEFAULT_IDEMPOTENCY_TTL_MS).toISOString();
      const coreDb = new Database(coreDbPath(a6.fx.dataRoot));
      try {
        // Age ONLY the receipt row (keeping valid 7d interval), leaving the request Audit recent!
        coreDb
          .prepare(
            'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_key = ?'
          )
          .run(oldCreatedIso, oldExpiresIso, key);
      } finally {
        coreDb.close();
      }
    }
    await expect(a6.attemptPlace(expiredRecentReqId)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    await shutdownAllCoreStorageClients({ drain: true });
    assertNoW1NarrowingOrSuccessAudit(
      a6.fx.dataRoot,
      a6.fx.workspaceId,
      a6.revBefore,
      expiredRecentReqId
    );
  });

  it('refuses a live finish receipt with mismatched payload with conflict before W1, Policy narrowing, or success Audit', async () => {
    const a7 = await setupDamagedAttempt('Finish Receipt Live Mismatch Harbor');
    const liveMismatchReqId = randomUUID();
    await a7.bindFinish(liveMismatchReqId);
    await shutdownAllCoreStorageClients({ drain: true });
    {
      const key = storageIdempotencyKey('workspace.recovery-finish', liveMismatchReqId, {
        workspaceId: a7.fx.workspaceId,
        actorId: a7.adminBId,
      });
      const coreDb = new Database(coreDbPath(a7.fx.dataRoot));
      try {
        coreDb
          .prepare('UPDATE idempotency_requests SET response_id = ? WHERE request_key = ?')
          .run('workspace-w7-restore:live-other-attempt', key);
      } finally {
        coreDb.close();
      }
    }
    await expect(a7.attemptPlace(liveMismatchReqId)).rejects.toMatchObject({
      code: 'conflict',
    });
    await shutdownAllCoreStorageClients({ drain: true });
    assertNoW1NarrowingOrSuccessAudit(
      a7.fx.dataRoot,
      a7.fx.workspaceId,
      a7.revBefore,
      liveMismatchReqId
    );
  });
});
