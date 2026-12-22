// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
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
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernelOperations } from './generative-kernel/commands.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { getTurn, workspaceHistory } from './runtime/work-history.js';
import { createThread, createTurn, endTurn } from './runtime/work-history-writes.js';
import { prepareDatabases } from './storage/boot-preparation.js';
import { controlStoreFor } from './storage/control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './storage/core-write-entry.js';
import { createDataRootAdminOperationImplementations } from './storage/data-root-admin-operations.js';
import { openCoreDb } from './storage/db.js';
import { ensureLayout, serverStoragePath, workspaceGenerationPath } from './storage/fs-layout.js';
import { runLifecycleTransition } from './storage/lifecycle-commit-p03.js';
import { applyScopedMigrations } from './storage/migrate.js';
import { CORE_CALLER, type UserStorageCaller } from './storage/storage-caller.js';
import { coreTarget, workspaceTarget } from './storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import {
  existingWorkspaceDeletionClosureRoot,
  verifyWorkspaceDeletionClosure,
} from './workspace-deletion-evidence.js';
import {
  archiveWorkspaceOffMain,
  deleteWorkspaceOffMain,
  recoverWorkspaceLifecyclesOffMain,
  unarchiveWorkspaceOffMain,
} from './workspace-lifecycle-service.js';
import {
  createWorkspaceOffMain,
  deriveWorkspaceInvitationId,
  readWorkspaceMemberStatusOffMain,
} from './workspace-provisioning.js';
import {
  captureWorkspaceBackupOffMain,
  pauseDataRootWorkspacePublishers,
  restoreWorkspaceBackupOffMain,
} from './workspace-snapshot-service.js';

const tempRoots: string[] = [];

function createTestRoot(): {
  readonly dataRoot: string;
  readonly seedUser: (userId: string, email: string) => void;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-w3-reg-'));
  tempRoots.push(dataRoot, `${dataRoot}.backups`);
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  applyScopedMigrations({ scope: 'core', sqlite: core.sqlite, dataRoot });
  core.sqlite.close();

  const seedUser = (userId: string, email: string) => {
    const db = openCoreDb(dataRoot);
    try {
      db.sqlite
        .prepare(
          `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
           VALUES (?, ?, ?, 1, 'human', 'active', 1734825600000, 1734825600000)`
        )
        .run(userId, email.split('@')[0]!, email);
    } finally {
      db.sqlite.close();
    }
  };

  return { dataRoot, seedUser };
}

function makeUserCaller(
  userId: string,
  options: { readonly isDeploymentAdministrator?: boolean } = {}
): UserStorageCaller {
  return {
    kind: 'user',
    userId,
    isDeploymentAdministrator: Boolean(options.isDeploymentAdministrator),
  };
}

function makeAdmittedContext(userId: string, isAdmin = false): AdmittedOperationContext {
  return {
    kind: 'public',
    delivery: 'human',
    actorRef: { kind: 'user', id: userId },
    caller: makeUserCaller(userId, { isDeploymentAdministrator: isAdmin }),
  } as AdmittedOperationContext;
}

function insertLegalHold(dataRoot: string, workspaceId: string, generation = 1): void {
  const wsDbFile = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  const sqlite = new Database(wsDbFile);
  try {
    sqlite
      .prepare(
        `INSERT INTO evidence_bundles (
           evidence_bundle_id, workspace_id, source_kind, summary,
           raw_evidence_refs_json, redacted_evidence_refs_json, content_digests_json,
           retention_class, sensitivity_class, import_status, required_features_json, created_at
         ) VALUES (?, ?, 'operator', 'Active Hold', '[]', '[]', '{}', 'legal-hold', 'internal', 'native', '[]', ?)`
      )
      .run(`evb_${randomUUID()}`, workspaceId, new Date().toISOString());
  } finally {
    sqlite.close();
  }
}

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workspace W-3 review-n1-694f1fa66 regressions (A1-A7, B1-B2)', () => {
  it('A1 + A7: preserves predecessor Light App rows without precondition error on failed restore, and runs backup.create/verify with zero SQLite prepares on Main', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const ctx = makeAdmittedContext(adminId, true);

    const created = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'App Restore Workspace',
    });
    const workspaceId = created.id;

    // Create a Light App and write 'before'.
    const kernel = createKernelOperations(dataRoot);
    const app = await kernel['kernel.apps.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Contacts',
        purpose: 'Contacts app',
        collections: [
          {
            name: 'contacts',
            type: 'base',
            description: 'Contacts.',
            fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
            indexes: [],
          },
        ],
      },
      ctx
    );
    await kernel['kernel.records.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        appId: app.appId,
        collection: 'contacts',
        schemaRevision: 1,
        data: { note: 'before' },
      },
      ctx
    );

    const backupId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      purpose: 'backup',
    });

    // A7: count better-sqlite3 prepares on Main during composed backup.create and backup.verify with a real Light App + Workspace capture.
    const dataRootOps = createDataRootAdminOperationImplementations(
      dataRoot,
      undefined,
      pauseDataRootWorkspacePublishers
    );
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
    try {
      const drBackup = await dataRootOps['backup.create']({});
      expect(prepareSpy.mock.calls.length).toBe(0);
      await dataRootOps['backup.verify']({ backupId: drBackup.backupId });
      expect(prepareSpy.mock.calls.length).toBe(0);
    } finally {
      prepareSpy.mockRestore();
    }

    // Write 'after' post-backup and archive.
    await kernel['kernel.records.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        appId: app.appId,
        collection: 'contacts',
        schemaRevision: 1,
        data: { note: 'after' },
      },
      ctx
    );
    const beforeArchive = await kernel['kernel.records.list'](
      { workspaceId, appId: app.appId, collection: 'contacts', schemaRevision: 1 },
      ctx
    );
    expect(beforeArchive.items.map((row) => row.data.note).sort()).toEqual(['after', 'before']);

    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });

    // A1: inject failure on Core workspace.backup-restore audit insert so W1 aborts.
    const coreDb = openCoreDb(dataRoot);
    try {
      coreDb.sqlite.exec(`
        CREATE TRIGGER fail_restore_audit
        BEFORE INSERT ON audit_events
        WHEN NEW.action = 'workspace.backup-restore'
        BEGIN
          SELECT RAISE(ABORT, 'injected_restore_audit_failure');
        END;
      `);
    } finally {
      coreDb.sqlite.close();
    }

    await expect(
      restoreWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: true,
      })
    ).rejects.toThrow();

    // Remove the injected trigger and verify Archived still selects gen 1, gen 2 is gone,
    // and unarchive + immediate Light App read succeeds WITHOUT shutdown and STILL has both rows!
    const coreDbDrop = openCoreDb(dataRoot);
    try {
      coreDbDrop.sqlite.exec('DROP TRIGGER fail_restore_audit;');
    } finally {
      coreDbDrop.sqlite.close();
    }

    const regAfterFail = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    expect(regAfterFail.kind === 'registry' && regAfterFail.record?.lifecycleState).toBe(
      'archived'
    );
    expect(regAfterFail.kind === 'registry' && regAfterFail.record?.activeDbGeneration).toBe(1);
    expect(
      existsSync(workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 2))
    ).toBe(false);

    await unarchiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });
    const afterFailedRestore = await kernel['kernel.records.list'](
      { workspaceId, appId: app.appId, collection: 'contacts', schemaRevision: 1 },
      ctx
    );
    expect(afterFailedRestore.items.map((row) => row.data.note).sort()).toEqual([
      'after',
      'before',
    ]);

    // Control: clean restore now selects gen 2 and returns only 'before'.
    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });
    const restoreReqId = randomUUID();
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      requestId: restoreReqId,
      acknowledgeLostSafety: true,
    });
    expect(restored.disposition).toBe('restored');
    const afterCleanRestore = await kernel['kernel.records.list'](
      { workspaceId, appId: app.appId, collection: 'contacts', schemaRevision: 1 },
      ctx
    );
    expect(afterCleanRestore.items.map((row) => row.data.note)).toEqual(['before']);

    // B2: exact repeat succeeds while Active AND after re-archive; different backupId refuses 409.
    const repeatWhileActive = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      requestId: restoreReqId,
      acknowledgeLostSafety: true,
    });
    expect(repeatWhileActive.disposition).toBe('restored');

    await expect(
      restoreWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: allocateEntityId('wsbak'),
        requestId: restoreReqId,
        acknowledgeLostSafety: true,
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });
    const repeatAfterRearchive = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      requestId: restoreReqId,
      acknowledgeLostSafety: true,
    });
    expect(repeatAfterRearchive.disposition).toBe('restored');
    const regAfterRepeat = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    expect(regAfterRepeat.kind === 'registry' && regAfterRepeat.record?.activeDbGeneration).toBe(2);
  });

  it('A2 + A3 + B1: captures/restores catalog/evidence/runtime, keeps revoked invitations revoked, and interrupts captured running Turns', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    const inviteeId = allocateEntityId('usr');
    seedUser(adminId, 'admin2@example.com');
    seedUser(inviteeId, 'invitee@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const invitee = makeUserCaller(inviteeId);

    const created = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Catalog Invite Turn Workspace',
    });
    const workspaceId = created.id;
    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);

    // A2: seed catalog/catalog.json rev 1, evidence, and runtime launch files.
    mkdirSync(join(workspaceRoot, 'catalog'), { recursive: true });
    mkdirSync(join(workspaceRoot, 'evidence', 'bundles'), { recursive: true });
    mkdirSync(join(workspaceRoot, 'runtime', 'launches'), { recursive: true });
    writeFileSync(join(workspaceRoot, 'catalog', 'catalog.json'), '{"revision":1}\n');
    writeFileSync(join(workspaceRoot, 'evidence', 'bundles', 'ev1.json'), '{"ok":true}\n');
    writeFileSync(join(workspaceRoot, 'runtime', 'launches', 'l1.json'), '{"launch":1}\n');

    // A3: create a pending invitation before backup.
    const client = getCoreStorageClient(dataRoot);
    const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const inviteReqId = randomUUID();
    const invitationId = deriveWorkspaceInvitationId(workspaceId, adminId, inviteReqId);
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationCreate, {
      caller: admin,
      create: {
        workspaceId,
        invitationId,
        requestId: inviteReqId,
        inviteeUserId: inviteeId,
        inviteeActive: true,
        codeDigest: null,
        expiresAt: null,
      },
    });

    // B1: create a real Running Turn before backup.
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const wsOwner = { kind: 'workspace' as const, workspaceId };
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const nowIso = new Date().toISOString();
    await createThread(history, {
      id: threadId,
      owner: wsOwner,
      name: 'Captured Work Thread',
      status: 'active',
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt: nowIso,
      updatedAt: nowIso,
      preview: 'running work',
    } as never);
    await createTurn(history, {
      turn: {
        id: turnId,
        threadId,
        owner: wsOwner,
        triggerActor: { kind: 'user', id: adminId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'running work',
      start: true,
    });

    // Capture backup while catalog=1, invitation=pending, turn=Running.
    const backupId = allocateEntityId('wsbak');
    const captured = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      purpose: 'backup',
    });
    expect(captured.capture?.coverage.snapshotRoots).toContain('catalog');
    expect(
      existsSync(
        join(
          dataRoot,
          'server',
          'backups',
          'workspaces',
          workspaceId,
          backupId,
          'catalog',
          'catalog.json'
        )
      )
    ).toBe(true);

    // Advance catalog to rev 2, revoke the invitation, and end the Turn cleanly.
    writeFileSync(join(workspaceRoot, 'catalog', 'catalog.json'), '{"revision":2}\n');
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationRevoke, {
      caller: admin,
      transition: {
        workspaceId,
        invitationId,
        requestId: randomUUID(),
        expectedRevision: 1,
      },
    });
    await expect(
      client.write(wsTarget, workspaceStorageOperations.ops.invitationAccept, {
        caller: invitee,
        transition: {
          workspaceId,
          invitationId,
          requestId: randomUUID(),
          expectedRevision: 1,
        },
      })
    ).rejects.toThrow();
    await endTurn(history, turnId, { outcome: 'completed', completedAt: new Date().toISOString() });

    // Archive and restore backup.
    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });
    const restoreReqId = randomUUID();
    const restored = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      requestId: restoreReqId,
      acknowledgeLostSafety: true,
    });

    // A2: catalog reverted to rev 1 (and evidence/runtime preserved).
    expect(readFileSync(join(workspaceRoot, 'catalog', 'catalog.json'), 'utf8')).toBe(
      '{"revision":1}\n'
    );
    expect(readFileSync(join(workspaceRoot, 'evidence', 'bundles', 'ev1.json'), 'utf8')).toBe(
      '{"ok":true}\n'
    );
    expect(readFileSync(join(workspaceRoot, 'runtime', 'launches', 'l1.json'), 'utf8')).toBe(
      '{"launch":1}\n'
    );

    // A3: revoked invitation stays revoked at both revision 1 and revision 2; invitee is NOT active.
    const wsTargetGen2 = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    for (const expectedRevision of [1, 2]) {
      await expect(
        client.write(wsTargetGen2, workspaceStorageOperations.ops.invitationAccept, {
          caller: invitee,
          transition: {
            workspaceId,
            invitationId,
            requestId: randomUUID(),
            expectedRevision,
          },
        })
      ).rejects.toThrow();
    }
    const inviteeMembership = await readWorkspaceMemberStatusOffMain(
      dataRoot,
      workspaceId,
      inviteeId
    );
    expect(inviteeMembership).toBeNull();

    // W1/T10: captured Running work fails. Replay preserves the exact interruption list.
    expect(restored.capture?.interruptedTurnIds).toContain(turnId);
    const restoredTurn = await getTurn(workspaceHistory(dataRoot, workspaceId, admin), turnId);
    expect(restoredTurn.status).toBe('failed');
    expect(restoredTurn.error?.code).toBe('restored_from_snapshot');
    expect(restoredTurn.completedAt).not.toBeNull();

    const replayWhileActive = await restoreWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      requestId: restoreReqId,
      acknowledgeLostSafety: true,
    });
    expect(replayWhileActive.capture?.interruptedTurnIds).toEqual([turnId]);
  });

  it('A4 + A5 + A6: blocks restore and direct W8 delete under legal holds, requires verified backup & closure on W8, and writes verified closure + catalog backup on normal delete', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin3@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    // Part 1 (A4 + A5 held): Workspace with legal hold blocks restore AND direct W8 commit.
    const heldWs = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Held Workspace',
    });
    const heldWorkspaceId = heldWs.id;
    const backupId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: heldWorkspaceId,
      backupId,
      purpose: 'backup',
    });
    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId: heldWorkspaceId,
    });
    insertLegalHold(dataRoot, heldWorkspaceId, 1);

    const heldReg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: heldWorkspaceId,
    });
    expect(heldReg.kind === 'registry' && heldReg.record?.lifecycleState).toBe('archived');
    const heldRev = heldReg.kind === 'registry' ? heldReg.record!.registryRevision : 0;

    // A4: restore service AND direct W7 both refuse under legal hold.
    await expect(
      restoreWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: heldWorkspaceId,
        backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: true,
      })
    ).rejects.toMatchObject({ code: 'workspace_deletion_blocked', status: 409 });

    await expect(
      client.write(core, workspaceStorageOperations.ops.restoreStartCommit, {
        caller: admin,
        start: {
          dataRoot,
          workspaceId: heldWorkspaceId,
          expectedRegistryRevision: heldRev,
          requestId: randomUUID(),
        },
      })
    ).rejects.toMatchObject({ code: 'workspace_deletion_blocked' });

    // A5: direct W8 commit with unused backup/closure IDs refuses under legal hold; recovery does not reap it.
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleDeleteCommit, {
        caller: admin,
        del: {
          dataRoot,
          workspaceId: heldWorkspaceId,
          expectedRegistryRevision: heldRev,
          requestId: randomUUID(),
          recoveryBackupId: allocateEntityId('wsbak'),
          closureId: `wsc_${randomUUID()}`,
          evidence: {
            kind: 'closed',
            workspaceId: heldWorkspaceId,
            registryRevision: heldRev,
            generation: 1,
          },
        },
      })
    ).rejects.toMatchObject({ code: 'workspace_deletion_blocked' });

    await recoverWorkspaceLifecyclesOffMain(dataRoot);
    expect(
      existsSync(
        workspaceGenerationPath(join(dataRoot, 'workspaces', heldWorkspaceId), heldWorkspaceId, 1)
      )
    ).toBe(true);

    // Part 2 (A5 unheld + A6 + A2 delete): unheld Workspace still refuses direct W8 without real backup & closure,
    // and normal deleteWorkspaceOffMain writes verified closure + catalog backup and cleans root.
    const cleanWs = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Clean Delete Workspace',
    });
    const cleanWorkspaceId = cleanWs.id;
    const cleanRoot = join(dataRoot, 'workspaces', cleanWorkspaceId);
    mkdirSync(join(cleanRoot, 'catalog'), { recursive: true });
    writeFileSync(join(cleanRoot, 'catalog', 'catalog.json'), '{"revision":3}\n');
    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId: cleanWorkspaceId,
    });

    const cleanReg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: cleanWorkspaceId,
    });
    const cleanRev = cleanReg.kind === 'registry' ? cleanReg.record!.registryRevision : 0;

    // Direct W8 without backup/closure refuses recovery_required.
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleDeleteCommit, {
        caller: admin,
        del: {
          dataRoot,
          workspaceId: cleanWorkspaceId,
          expectedRegistryRevision: cleanRev,
          requestId: randomUUID(),
          recoveryBackupId: allocateEntityId('wsbak'),
          closureId: `wsc_${randomUUID()}`,
          evidence: {
            kind: 'closed',
            workspaceId: cleanWorkspaceId,
            registryRevision: cleanRev,
            generation: 1,
          },
        },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Normal delete succeeds, produces verified closure & catalog-bearing final backup, and removes root.
    const deleteReqId = randomUUID();
    const deleted = await deleteWorkspaceOffMain(dataRoot, {
      caller: admin,
      workspaceId: cleanWorkspaceId,
      expectedRegistryRevision: cleanRev,
      confirmation: `permanently-delete-workspace:${cleanWorkspaceId}:${cleanRev}`,
      requestId: deleteReqId,
    });
    expect(deleted.status).toBe('deleted');
    expect(deleted.phase).toBe('cleaned');
    expect(existsSync(cleanRoot)).toBe(false);

    // A2: final recovery backup contains catalog/catalog.json.
    const finalBackupDir = join(
      dataRoot,
      'server',
      'backups',
      'workspaces',
      cleanWorkspaceId,
      deleted.recoveryBackupId
    );
    expect(readFileSync(join(finalBackupDir, 'catalog', 'catalog.json'), 'utf8')).toBe(
      '{"revision":3}\n'
    );
    const seal = JSON.parse(readFileSync(join(finalBackupDir, 'seal.json'), 'utf8')) as {
      readonly manifestDigest: string;
    };

    // A6: closure directory exists under workspace-deletion-evidence owner and passes verification.
    const closureRoot = existingWorkspaceDeletionClosureRoot(
      dataRoot,
      cleanWorkspaceId,
      deleted.closureId
    );
    const verifiedClosure = verifyWorkspaceDeletionClosure({
      closureRoot,
      workspaceId: cleanWorkspaceId,
      requestId: deleteReqId,
      originalOwnerUserId: adminId,
      sourceRegistryRevision: cleanRev,
      closureId: deleted.closureId,
      recoveryBackupId: deleted.recoveryBackupId,
      recoveryBackupManifestDigest: seal.manifestDigest,
    });
    expect(verifiedClosure.closureId).toBe(deleted.closureId);
    expect(verifiedClosure.sourceWorkspaceId).toBe(cleanWorkspaceId);
  });

  it('review2-n1-40603bb73 A4 + A5: preserves user -journal/-wal files in backups and refuses W5 drain when an initialized NanoHost store is lost', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin4@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const ctx = makeAdmittedContext(adminId, true);

    // A4: user files ending in -journal, -wal, -shm, or .sqlite-journal with no adjacent DB MUST be preserved in final backup,
    // while a proven Light App data.sqlite-wal sidecar is excluded.
    const created = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Journal User Files Workspace',
    });
    const workspaceId = created.id;
    const wsRoot = join(dataRoot, 'workspaces', workspaceId);
    mkdirSync(join(wsRoot, 'files'), { recursive: true });
    writeFileSync(join(wsRoot, 'files', 'work-journal'), 'daily journal notes\n');
    writeFileSync(join(wsRoot, 'files', 'notes-wal'), 'user wal notes\n');
    writeFileSync(join(wsRoot, 'files', 'orphan.sqlite-journal'), 'not a real db sidecar\n');

    const kernel = createKernelOperations(dataRoot);
    const app = await kernel['kernel.apps.create'](
      {
        workspaceId,
        requestId: randomUUID(),
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Notes',
        purpose: 'Notes app',
        collections: [
          {
            name: 'notes',
            type: 'base',
            description: 'Notes.',
            fields: [{ name: 'text', type: 'text', required: true, description: 'Text.' }],
            indexes: [],
          },
        ],
      },
      ctx
    );
    writeFileSync(join(wsRoot, 'light-apps', app.appId, 'data.sqlite-wal'), 'sidecar-junk');

    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });
    const regBeforeDelete = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    const revBeforeDelete =
      regBeforeDelete.kind === 'registry' ? regBeforeDelete.record!.registryRevision : 0;
    const deleted = await deleteWorkspaceOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      expectedRegistryRevision: revBeforeDelete,
      confirmation: `permanently-delete-workspace:${workspaceId}:${revBeforeDelete}`,
      requestId: randomUUID(),
    });
    expect(deleted.phase).toBe('cleaned');
    const finalBackupDir = join(
      dataRoot,
      'server',
      'backups',
      'workspaces',
      workspaceId,
      deleted.recoveryBackupId
    );
    expect(readFileSync(join(finalBackupDir, 'files', 'work-journal'), 'utf8')).toBe(
      'daily journal notes\n'
    );
    expect(readFileSync(join(finalBackupDir, 'files', 'notes-wal'), 'utf8')).toBe(
      'user wal notes\n'
    );
    expect(readFileSync(join(finalBackupDir, 'files', 'orphan.sqlite-journal'), 'utf8')).toBe(
      'not a real db sidecar\n'
    );
    expect(existsSync(join(finalBackupDir, 'light-apps', app.appId, 'data.sqlite'))).toBe(true);
    expect(existsSync(join(finalBackupDir, 'light-apps', app.appId, 'data.sqlite-wal'))).toBe(
      false
    );

    // A5: an initialized NanoHost store moved offline MUST refuse W5 drain (never count as 0 participants).
    await shutdownAllCoreStorageClients();
    await prepareDatabases(dataRoot, { freshInitialization: true });
    const hostDbPath = serverStoragePath(dataRoot, 'nanohost');
    expect(existsSync(hostDbPath)).toBe(true);

    const hostedWs = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Hosted Drain Workspace',
    });
    const hostSeed = new Database(hostDbPath);
    try {
      hostSeed.exec(`INSERT INTO nanohost_runtime_targets(target_id,identity_id,deployment_id,connection_generation,predecessor_fenced,ready,fresh_empty,physical_epoch,receipt_store_id,observed_at,slot_count,lifecycle_state)
        VALUES('target1','identity1','deployment1',1,1,0,0,'epoch1','store1','2026-12-22T01:00:00.000Z',2,'Fenced');
      INSERT INTO sandbox_runtime_records(sandbox_runtime_id,runtime_target_id,origin_physical_epoch,sandbox_binding_ref,sandbox_integration_binding_ref,sandbox_compatibility_key,image_digest,environment_class,max_open_sessions,max_harnesses,max_active_turns,lifecycle_state,health_state,drain_state,cleanup_state,created_at,updated_at,membership_revision,whole_retirement_pinned)
        VALUES('inc_1','target1','epoch1','binding1','integration1','compat1','image1','test',2,2,1,'lost','unknown','draining','unknown','2026-12-22T01:00:00.000Z','2026-12-22T01:00:00.000Z',1,1)`);
      hostSeed
        .prepare(
          `INSERT INTO sandbox_participants (
             workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
             agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
             principal_id, role, sharing_group, exposure_digest, exposure_version,
             physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
             attempt_id, harness_handle_id, harness_instance_id, harness_sequence, state, schema_version
           ) VALUES (
             ?, 1, 'sbx_1', 'inc_1', 'part_1',
             'ag_1', 'th_1', 'tu_1', 'occ_1', 1,
             ?, 'worker', 'default', 'sha256:0000', 'v1',
             'pg_1', 'launch_1', 'sha256:1111', 'place_1',
             'att_1', 'hh_1', 'hi_1', 1, 'claimed', 1
           )`
        )
        .run(hostedWs.id, adminId);
    } finally {
      hostSeed.close();
    }

    const hostedRequestId = randomUUID();
    // Active claimed participant blocks archive -> Workspace stays Archiving.
    await expect(
      archiveWorkspaceOffMain(dataRoot, {
        requestId: hostedRequestId,
        caller: admin,
        workspaceId: hostedWs.id,
      })
    ).rejects.toThrow();
    const regArchiving = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: hostedWs.id,
    });
    expect(regArchiving.kind === 'registry' && regArchiving.record?.lifecycleState).toBe(
      'archiving'
    );
    const archivingRev =
      regArchiving.kind === 'registry' ? regArchiving.record!.registryRevision : 0;

    // Move the recorded NanoHost DB offline (even before boot quarantine) -> BOTH archiveWorkspaceOffMain
    // and direct lifecycleArchiveFinish(W5) MUST refuse recovery_required and never count as 0 participants.
    await shutdownAllCoreStorageClients();
    const offlinePath = `${hostDbPath}.offline`;
    renameSync(hostDbPath, offlinePath);

    await expect(
      archiveWorkspaceOffMain(dataRoot, {
        requestId: hostedRequestId,
        caller: admin,
        workspaceId: hostedWs.id,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    const client = getCoreStorageClient(dataRoot);
    await expect(
      client.withWorkspaceFreeze(hostedWs.id, () =>
        client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.lifecycleArchiveFinish, {
          caller: admin,
          commit: {
            dataRoot,
            workspaceId: hostedWs.id,
            edgeId: 'W5',
            expectedRegistryRevision: archivingRev,
            requestId: hostedRequestId,
            evidence: {
              kind: 'drained',
              workspaceId: hostedWs.id,
              registryRevision: archivingRev,
              generation: 1,
              unfinishedWork: 0,
              unfinishedHosting: 0,
              databaseClosed: true,
            },
          },
        })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    const regStillArchiving = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: hostedWs.id,
    });
    expect(regStillArchiving.kind === 'registry' && regStillArchiving.record?.lifecycleState).toBe(
      'archiving'
    );

    // J2 alone does not prove the Lost incarnation reached Stopped.
    await shutdownAllCoreStorageClients();
    renameSync(offlinePath, hostDbPath);
    const hostClear = new Database(hostDbPath);
    try {
      const store = controlStoreFor(hostClear);
      const member = { sandboxIncarnation: 'inc_1', participantId: 'part_1' };
      const subjectKey = {
        workspaceId: hostedWs.id,
        dbGeneration: 1,
        sandboxId: 'sbx_1',
        ...member,
      };
      store.write(
        (tx) => {
          runLifecycleTransition(tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey,
            expectedVersion: 1,
            originalKey: 'close:part_1',
            committedAt: new Date().toISOString(),
            evidence: { kind: 'participant-close', ...member, closeRef: 'retire:part_1' },
            decide: () => ({ authorized: true, patch: { harnessSequence: 2 } }),
          });
          runLifecycleTransition(tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J2',
            subjectKey,
            expectedVersion: 2,
            originalKey: 'disposed:part_1',
            committedAt: new Date().toISOString(),
            evidence: {
              kind: 'participant-dispose',
              ...member,
              workspaceCleanupVerified: true,
              proof: { kind: 'whole-cover', hostFenced: true },
            },
            decide: () => ({
              authorized: true,
              patch: { harnessSequence: 3, turnOccupied: false },
            }),
          });
        },
        { scope: 'nanohost', ownerModule: 'Execution', allowedObjects: ['SandboxParticipant'] }
      );
      await expect(
        archiveWorkspaceOffMain(dataRoot, {
          requestId: hostedRequestId,
          caller: admin,
          workspaceId: hostedWs.id,
        })
      ).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict' });
      store.write(
        (tx) =>
          runLifecycleTransition(tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S13',
            subjectKey: { sandboxRuntimeId: 'inc_1' },
            expectedVersion: 1,
            originalKey: 'stopped:inc_1',
            committedAt: new Date().toISOString(),
            evidence: {
              kind: 'sandbox-lost-stopped',
              sandboxRuntimeId: 'inc_1',
              workspaceCleanupVerified: true,
              proof: { kind: 'host-fenced' },
            },
            decide: () => ({ authorized: true, patch: { updatedAt: new Date().toISOString() } }),
          }),
        { scope: 'nanohost', ownerModule: 'Execution', allowedObjects: ['Sandbox'] }
      );
    } finally {
      hostClear.close();
    }
    const archivedAfterRecovery = await archiveWorkspaceOffMain(dataRoot, {
      requestId: hostedRequestId,
      caller: admin,
      workspaceId: hostedWs.id,
    });
    expect(archivedAfterRecovery.state).toBe('archived');

    // Also prove the exact boot-quarantined path: move NanoHost offline, run prepareDatabases, and refuse archive.
    const hostedWs2 = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Hosted Boot Quarantine Workspace',
    });
    await shutdownAllCoreStorageClients();
    renameSync(hostDbPath, offlinePath);
    await prepareDatabases(dataRoot, { freshInitialization: false });
    await expect(
      archiveWorkspaceOffMain(dataRoot, {
        requestId: randomUUID(),
        caller: admin,
        workspaceId: hostedWs2.id,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });
});
