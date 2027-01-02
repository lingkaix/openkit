// openkit-test-platform: posix

import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { zstdDecompressSync } from 'node:zlib';
import {
  AgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
} from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import {
  commandSender,
  createCatalogOperationImplementations,
} from '../catalog/catalog-operations.js';
import { readSupplyCatalogDocumentInTx } from '../catalog/supply-catalog-sql.js';
import { importSkillOffMain, readWorkspaceCatalogOffMain } from '../catalog/supply-storage.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { withUploadedFile } from '../files/artifacts.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { getTurn, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { importArtifact } from '../history/workspace-artifacts.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { createKnowledgeOperationImplementations } from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { readTeamToolSupply } from '../runtime/team-tools.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { reviewedStorageRestore } from '../test-support/confirmed-workspace-restore.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { createDataRootAdminOperationImplementations } from '../workspace/data-root-admin-operations.js';
import {
  ServerWorkspaceBackupManifestSchema,
  verifyServerWorkspaceBackupBundleSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
  workspaceBackupDir,
} from '../workspace/workspace-backup-bundle.js';
import {
  verifyWorkspaceDeletionClosure,
  workspaceDeletionClosureRoot,
} from '../workspace/workspace-deletion-evidence.js';
import {
  archiveWorkspaceOffMain,
  deleteWorkspaceOffMain,
  recoverWorkspaceLifecyclesOffMain,
  unarchiveWorkspaceOffMain,
} from '../workspace/workspace-lifecycle-service.js';
import {
  createWorkspaceOffMain,
  deriveWorkspaceInvitationId,
  readWorkspaceMemberStatusOffMain,
  recoverRestoringWorkspaces,
} from '../workspace/workspace-provisioning.js';
import {
  inspectWorkspaceCurrentHolds,
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import {
  admittedServerPolicyWithHead,
  readRestoreServerAuthority,
} from '../workspace/workspace-restore-steps.js';
import {
  captureWorkspaceBackupOffMain,
  downloadWorkspaceBackupOffMain,
  verifyWorkspaceBackupOffMain,
} from '../workspace/workspace-snapshot-service.js';
import {
  type CoreWorkspaceRegistryReadResult,
  readCoreWorkspaceRegistryOffMain,
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from '../workspace/workspace-storage-operations.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { storageIdempotencyKey } from './core-write-operation-table.js';
import { openCoreDb, readDataRootDeploymentId } from './db.js';
import * as fileWorkerClient from './file-worker-client.js';
import {
  ensureLayout,
  serverStoragePath,
  workspaceGenerationPath,
  workspaceLiveDir,
  workspaceRestoreCandidateDir,
  workspaceRestorePredecessorDir,
  workspaceRestoreSlotDir,
} from './fs-layout.js';
import { runLifecycleTransition } from './lifecycle-commit-p03.js';
import {
  applyMigrations,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  withPrivateReadOnlyDatabase,
} from './migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS, type UserStorageCaller } from './storage-caller.js';
import { seedFixtureSession } from './test-support/storage-fixture.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { coreTarget, nanohostTarget, workspaceTarget } from './workspace-target.js';

const tempRoots: string[] = [];

function createTestRoot(_options?: { readonly currentRoot?: boolean }): {
  readonly dataRoot: string;
  readonly seedUser: (userId: string, email: string) => void;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-w3-reg-'));
  tempRoots.push(dataRoot, `${dataRoot}.backups`);
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  applyMigrations(core);
  controlStoreFor(core.sqlite).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
  );
  core.sqlite.close();

  const seedUser = (userId: string, email: string) => {
    const db = openCoreDb(dataRoot);
    try {
      const createdAt = new Date(1734825600000);
      controlStoreFor(db.sqlite).write((tx) => {
        const created = applyControlBetterAuthInTx(
          tx,
          {
            kind: 'human-create',
            requireBootstrap: false,
            record: {
              id: userId,
              displayName: email.split('@')[0]!,
              email,
              emailVerified: true,
              image: null,
              createdAt,
              updatedAt: createdAt,
              kind: 'human',
              lastSeenAt: null,
              status: 'active',
              disabledAt: null,
            },
          },
          createdAt
        );
        if (!created.ok) {
          throw new Error(`Fixture User creation refused: ${created.refusal}`);
        }
      });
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

function makeAdmittedContext(
  userId: string,
  isAdmin = false
): Extract<AdmittedOperationContext, { kind: 'public' }> {
  return {
    kind: 'public',
    delivery: 'human',
    modelRole: null,
    actor: { kind: 'local', userId },
    actorRef: { kind: 'user', id: userId },
    caller: makeUserCaller(userId, { isDeploymentAdministrator: isAdmin }),
    scope: { kind: 'server' },
  };
}

async function importBackupSkill(
  dataRoot: string,
  workspaceId: string,
  importer: ReturnType<typeof seedFixtureSession>,
  skill: { displayName: string; markdown: string; expectedRevision: number; id?: string }
) {
  const { readSet, revision } = await readWorkspaceCatalogOffMain(
    dataRoot,
    workspaceId,
    importer.caller
  );
  expect(revision).toBe(skill.expectedRevision);
  const tree = [
    {
      kind: 'file' as const,
      path: 'SKILL.md',
      contentBase64: Buffer.from(skill.markdown).toString('base64'),
    },
  ];
  const { value } = await importSkillOffMain(dataRoot, {
    caller: importer.caller,
    sender: commandSender(importer),
    publicInput: {
      requestId: randomUUID(),
      workspaceId,
      activate: true,
      displayName: skill.displayName,
      ...(skill.id === undefined ? {} : { id: skill.id }),
      expectedReadSet: readSet,
      tree,
    },
    tree,
  });
  expect(value.revision).toBe(skill.expectedRevision + 1);
  return value;
}

async function readSeededCatalog(
  dataRoot: string,
  workspaceId: string,
  caller: UserStorageCaller,
  skill: Awaited<ReturnType<typeof importBackupSkill>>
) {
  // The read set authorizes the next edit and is not part of the captured catalog.
  const { readSet: _readSet, ...catalog } = await readWorkspaceCatalogOffMain(
    dataRoot,
    workspaceId,
    caller
  );
  expect(catalog.revision).toBe(skill.revision);
  expect(catalog.skills.entries).toContainEqual(
    expect.objectContaining({ id: skill.version.entryId, currentDigest: skill.version.digest })
  );
  return catalog;
}

function readBackupCatalog(
  dataRoot: string,
  registry: CoreWorkspaceRegistryReadResult,
  backupId: string
) {
  if (registry.kind !== 'registry' || !registry.record?.activeDbGeneration) {
    throw new Error('Missing selected Workspace generation at capture.');
  }
  const { workspaceId, activeDbGeneration } = registry.record;
  const { bundleDir } = verifyServerWorkspaceBackupBundleSync({
    bundleDir: workspaceBackupDir(dataRoot, workspaceId, backupId),
    expectedWorkspaceId: workspaceId,
    expectedBackupId: backupId,
    expectedSourceGeneration: activeDbGeneration,
    expectedDeploymentId: readDataRootDeploymentId(dataRoot),
  });
  const database = join(bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH);
  return withPrivateReadOnlyDatabase(database, (tx) =>
    readSupplyCatalogDocumentInTx(tx, { kind: 'workspace', workspaceId })
  );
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
         ) VALUES (?, ?, 'operator', 'Active Hold', '[]', '[]', '[]', 'legal-hold', 'internal', 'collected', '[]', ?)`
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
    const actor = seedRestoreActor(dataRoot, admin);
    const ctx = makeAdmittedContext(adminId, true);

    const created = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'App Restore Workspace',
    });
    const workspaceId = created.id;

    // Create a Light App and write 'before'.
    const kernel = createKernelOperations(dataRoot, () => false);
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
      requestId: randomUUID(),
    });

    // A7: count better-sqlite3 prepares on Main during composed backup.create and backup.verify with a real Light App + Workspace capture.
    const dataRootOps = createDataRootAdminOperationImplementations(
      dataRoot,
      new FileStorageAdmission(dataRoot, () => 0n)
    );
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
    try {
      const drBackup = await dataRootOps['backup.create']();
      expect(prepareSpy.mock.calls.length).toBe(0);
      await dataRootOps['backup.verify'](
        { backupId: drBackup.backupId },
        { signal: new AbortController().signal }
      );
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
      modelRole: null,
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
      restoreWorkspaceWithChoice(dataRoot, {
        ...(await reviewedStorageRestore(dataRoot, {
          caller: admin,
          actor,
          recheck: async () => {},
          workspaceId,
          backupId,
        })),
        requestId: randomUUID(),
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
      modelRole: null,
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });
    const restoreReqId = randomUUID();
    const { report: restored } = await restoreWorkspaceWithChoice(dataRoot, {
      ...(await reviewedStorageRestore(dataRoot, {
        caller: admin,
        actor,
        recheck: async () => {},
        workspaceId,
        backupId,
      })),
      requestId: restoreReqId,
    });
    expect(restored.disposition).toBe('restored');
    const afterCleanRestore = await kernel['kernel.records.list'](
      { workspaceId, appId: app.appId, collection: 'contacts', schemaRevision: 1 },
      ctx
    );
    expect(afterCleanRestore.items.map((row) => row.data.note)).toEqual(['before']);
  });

  it('A2 + A3 + B1: captures/restores catalog/evidence/runtime, keeps revoked invitations revoked, and interrupts captured running Turns', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    const inviteeId = allocateEntityId('usr');
    seedUser(adminId, 'admin2@example.com');
    seedUser(inviteeId, 'invitee@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);
    const invitee = makeUserCaller(inviteeId);

    const created = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Catalog Invite Turn Workspace',
    });
    const workspaceId = created.id;
    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);

    const importer = seedFixtureSession(dataRoot, adminId, 'administrator');
    const skillV1 = await importBackupSkill(dataRoot, workspaceId, importer, {
      displayName: 'Alpha Skill',
      expectedRevision: 0,
      markdown: '---\nname: alpha-skill\ndescription: Alpha v1 skill\n---\n# Alpha v1\n',
    });
    const catalogRev1 = await readSeededCatalog(dataRoot, workspaceId, admin, skillV1);
    mkdirSync(join(workspaceRoot, 'evidence', 'backend', 'evb_1'), { recursive: true });
    mkdirSync(join(workspaceRoot, 'runtime', 'launches'), { recursive: true });
    writeFileSync(
      join(workspaceRoot, 'evidence', 'backend', 'evb_1', 'events.jsonl'),
      '{"ok":true}\n'
    );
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

    // B1: create a real Running Turn -> live capture MUST refuse (review2-n1-93062c5e2 A3),
    // and separately prepare a sealed historical fixture to keep W1 restore sanitation coverage.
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

    // Live capture while a Turn is running refuses 409 workspace_lifecycle_conflict.
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'workspace_lifecycle_conflict' });

    // Prepare a sealed historical backup fixture containing catalog rev 1, pending invite, Running Turn.
    const backupId = allocateEntityId('wsbak');
    const regSnap = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    if (
      regSnap.kind !== 'registry' ||
      !regSnap.record ||
      regSnap.record.activeDbGeneration === null
    ) {
      throw new Error('Missing Workspace registry for historical fixture.');
    }
    await client.withWorkspaceFreeze(workspaceId, async () => {
      await fileWorkerClient.fileWorkerCaptureWorkspaceBackup({
        dataRoot,
        workspaceId,
        backupId,
        sourceGeneration: regSnap.record!.activeDbGeneration!,
        capturedRevision: regSnap.record!.registryRevision,
        purpose: 'backup',
        request: null,
        createdAt: new Date().toISOString(),
      });
    });
    expect(await readBackupCatalog(dataRoot, regSnap, backupId)).toEqual(catalogRev1);

    // Advance catalog to rev 2 via real Skill update, revoke the invitation, and end the Turn cleanly.
    await importBackupSkill(dataRoot, workspaceId, importer, {
      id: skillV1.version.entryId,
      displayName: 'Alpha Skill',
      expectedRevision: 1,
      markdown: '---\nname: alpha-skill\ndescription: Alpha v2 skill\n---\n# Alpha v2\n',
    });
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
      modelRole: null,
      requestId: randomUUID(),
      caller: admin,
      workspaceId,
    });
    const restoreReqId = randomUUID();
    const choice = await reviewedStorageRestore(dataRoot, {
      caller: admin,
      actor,
      recheck: async () => {},
      workspaceId,
      backupId,
    });
    const { report: restored, attemptKey } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choice,
      requestId: restoreReqId,
    });

    // A2: catalog reverted to rev 1 (and evidence/runtime preserved).
    expect(await readSeededCatalog(dataRoot, workspaceId, admin, skillV1)).toEqual(catalogRev1);
    expect(
      readFileSync(join(workspaceRoot, 'evidence', 'backend', 'evb_1', 'events.jsonl'), 'utf8')
    ).toBe('{"ok":true}\n');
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

    // A-STO-32: captured Running work fails. The completed attempt records the interruptions.
    expect(restored.capture?.interruptedTurnIds).toContain(turnId);
    const restoredTurn = await getTurn(
      workspaceHistory(dataRoot, workspaceId, { ...admin, closed: EMPTY_CLOSED_THREADS }),
      turnId
    );
    expect(restoredTurn.status).toBe('failed');
    expect(restoredTurn.error?.code).toBe('restored_from_snapshot');
    expect(restoredTurn.completedAt).not.toBeNull();

    const replay = await restoreWorkspaceWithChoice(dataRoot, {
      ...choice,
      requestId: restoreReqId,
    });
    expect(replay.attemptKey).toEqual(attemptKey);
    expect(replay).toMatchObject({
      attempt: {
        attempt: { restoreOriginalKey: attemptKey.restoreOriginalKey },
        outcome: { kind: 'completed', interruptedTurnIds: [turnId] },
      },
    });
  });

  it('A4 + A5 + A6: blocks restore and direct W8 delete under legal holds, requires verified backup & closure on W8, and writes verified closure + catalog backup on normal delete', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin3@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);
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
    const heldBackup = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: heldWorkspaceId,
      backupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      requestId: randomUUID(),
      caller: admin,
      workspaceId: heldWorkspaceId,
    });
    const beforeHold = await reviewedStorageRestore(dataRoot, {
      caller: admin,
      actor,
      recheck: async () => {},
      workspaceId: heldWorkspaceId,
      backupId,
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
      restoreWorkspaceWithChoice(dataRoot, {
        ...beforeHold,
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'workspace_deletion_blocked', status: 409 });

    const heldServerPolicy = await admittedServerPolicyWithHead(dataRoot);
    expect(heldServerPolicy.headRevisionId).not.toBeNull();
    await expect(
      client.write(core, workspaceStorageOperations.ops.restoreStartCommit, {
        caller: admin,
        actor,
        start: {
          dataRoot,
          workspaceId: heldWorkspaceId,
          expectedRegistryRevision: heldRev,
          requestId: randomUUID(),
          backupId: backupId,
          acknowledgeLostSafety: true,
          sourceManifestDigest: heldBackup.capture!.manifestDigest,
          preservationBackupId: allocateEntityId('wsbak'),
          preservationManifestDigest: heldBackup.capture!.manifestDigest,
          expectedServerPolicyHeadRevisionId: heldServerPolicy.headRevisionId!,
          serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
            { finite: [], writes: [] },
            { removed: [], blocked: [] }
          ),
        },
      })
    ).rejects.toMatchObject({ code: 'workspace_deletion_blocked' });

    // A5: direct W8 commit with unused backup/closure IDs refuses under legal hold; recovery does not reap it.
    await expect(
      client.withWorkspaceFreeze(heldWorkspaceId, () =>
        client.write(core, workspaceStorageOperations.ops.lifecycleDeleteCommit, {
          caller: admin,
          del: {
            dataRoot,
            workspaceId: heldWorkspaceId,
            expectedRegistryRevision: heldRev,
            requestId: randomUUID(),
            recoveryBackupId: allocateEntityId('wsbak'),
            closureId: `wsc_${randomUUID()}`,
            recoveryBackupManifestDigest: `sha256:${'0'.repeat(64)}`,
            closureDigest: `sha256:${'0'.repeat(64)}`,
            evidence: {
              kind: 'closed',
              workspaceId: heldWorkspaceId,
              registryRevision: heldRev,
              generation: 1,
            },
          },
        })
      )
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
    const importer = seedFixtureSession(dataRoot, adminId, 'administrator');
    const cleanSkill = await importBackupSkill(dataRoot, cleanWorkspaceId, importer, {
      displayName: 'Delete Backup Skill',
      expectedRevision: 0,
      markdown:
        '---\nname: delete-backup-skill\ndescription: Kept in final backup\n---\n# Delete\n',
    });
    const cleanCatalog = await readSeededCatalog(dataRoot, cleanWorkspaceId, admin, cleanSkill);
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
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
      client.withWorkspaceFreeze(cleanWorkspaceId, () =>
        client.write(core, workspaceStorageOperations.ops.lifecycleDeleteCommit, {
          caller: admin,
          del: {
            dataRoot,
            workspaceId: cleanWorkspaceId,
            expectedRegistryRevision: cleanRev,
            requestId: randomUUID(),
            recoveryBackupId: allocateEntityId('wsbak'),
            closureId: `wsc_${randomUUID()}`,
            recoveryBackupManifestDigest: `sha256:${'0'.repeat(64)}`,
            closureDigest: `sha256:${'0'.repeat(64)}`,
            evidence: {
              kind: 'closed',
              workspaceId: cleanWorkspaceId,
              registryRevision: cleanRev,
              generation: 1,
            },
          },
        })
      )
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

    expect(await readBackupCatalog(dataRoot, cleanReg, deleted.recoveryBackupId)).toEqual(
      cleanCatalog
    );
    const finalBackupDir = workspaceBackupDir(dataRoot, cleanWorkspaceId, deleted.recoveryBackupId);
    const seal = JSON.parse(readFileSync(join(finalBackupDir, 'seal.json'), 'utf8')) as {
      readonly manifestDigest: string;
    };

    // A6: closure directory exists under workspace-deletion-evidence owner and passes verification.
    const verifiedClosure = verifyWorkspaceDeletionClosure(
      workspaceDeletionClosureRoot(dataRoot, cleanWorkspaceId, deleted.closureId),
      {
        sourceWorkspaceId: cleanWorkspaceId,
        deletionRequestId: deleteReqId,
        originalOwnerUserId: adminId,
        sourceRegistryRevision: cleanRev,
        recoveryBackupId: deleted.recoveryBackupId,
        recoveryBackupManifestDigest: seal.manifestDigest,
      }
    );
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

    const kernel = createKernelOperations(dataRoot, () => false);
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
      modelRole: null,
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
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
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
    // A claimed participant holds the archive, and the Workspace stays Archiving.
    const archiveHosted = () =>
      archiveWorkspaceOffMain(dataRoot, {
        modelRole: null,
        requestId: hostedRequestId,
        caller: admin,
        workspaceId: hostedWs.id,
      });
    expect((await archiveHosted()).state).toBe('archiving');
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
        modelRole: null,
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
      store.write((tx) => {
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
      });
      expect((await archiveHosted()).state).toBe('archiving');
      store.write((tx) =>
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
        })
      );
    } finally {
      hostClear.close();
    }
    const archivedAfterRecovery = await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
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
    await prepareDatabases(dataRoot, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    await expect(
      archiveWorkspaceOffMain(dataRoot, {
        modelRole: null,
        requestId: randomUUID(),
        caller: admin,
        workspaceId: hostedWs2.id,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('captures walk-from-root inventory with hidden files, suffix lookalikes, modes, empty dirs, private staging, streaming download, and strict refusals (Commit 2A)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin-2a-walk@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Walk Root Workspace',
    });
    const workspaceId = ws.id;
    const wsRoot = join(dataRoot, 'workspaces', workspaceId);

    // Seed hidden file, custom user root, empty dir with mode, suffix lookalikes, user .sqlite, and disposable projection.
    mkdirSync(join(wsRoot, 'files', 'custom-notes', 'empty-bucket'), {
      recursive: true,
      mode: 0o750,
    });
    chmodSync(join(wsRoot, 'files', 'custom-notes', 'empty-bucket'), 0o750);
    const hiddenPath = join(wsRoot, 'files', 'custom-notes', '.hidden-env');
    writeFileSync(hiddenPath, 'SECRET_LIKE_USER_NOTE=1\n');
    chmodSync(hiddenPath, 0o640);
    mkdirSync(join(wsRoot, 'files'), { recursive: true });
    writeFileSync(join(wsRoot, 'files', 'report-wal'), 'user-wal-lookalike');
    writeFileSync(join(wsRoot, 'files', 'notes-journal'), 'user-journal-lookalike');
    writeFileSync(join(wsRoot, 'files', 'draft.creating'), 'user-creating-lookalike');
    writeFileSync(join(wsRoot, 'files', 'user-export.sqlite'), 'plain-user-sqlite-bytes');
    writeFileSync(join(wsRoot, 'files', 'cache-shm'), 'user-shm-lookalike');
    mkdirSync(join(wsRoot, 'indexes'), { recursive: true });
    writeFileSync(join(wsRoot, 'indexes', 'disposable.idx'), 'projection-bytes');

    const backupId = allocateEntityId('wsbak');
    const requestId = randomUUID();
    const captured = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      purpose: 'backup',
      requestId,
      fileAdmission,
    });
    expect(captured.disposition).toBe('sealed');
    expect(captured.capture?.coverage.omittedProjections).toEqual(['indexes', 'logs']);

    const backupParent = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
    expect(readdirSync(backupParent)).toEqual([backupId]);
    const bundleDir = join(backupParent, backupId);
    const manifest = ServerWorkspaceBackupManifestSchema.parse(
      JSON.parse(readFileSync(join(bundleDir, 'manifest.json'), 'utf8'))
    );
    expect(manifest.sourceGeneration).toBe(1);
    expect(manifest.purpose).toBe('backup');
    expect(manifest.request?.command).toBe('workspace.backup-capture');
    expect(manifest.request?.requestId).toBe(requestId);
    expect(manifest.request?.actorId).toBe(adminId);
    const paths = new Set(manifest.inventory.map((entry) => entry.path));
    expect(paths.has('files/custom-notes/.hidden-env')).toBe(true);
    expect(paths.has('files/report-wal')).toBe(true);
    expect(paths.has('files/notes-journal')).toBe(true);
    expect(paths.has('files/draft.creating')).toBe(true);
    expect(paths.has('files/user-export.sqlite')).toBe(true);
    expect(paths.has('files/cache-shm')).toBe(true);
    expect(paths.has('indexes/disposable.idx')).toBe(false);
    expect(
      manifest.directories.find((dir) => dir.path === 'files/custom-notes/empty-bucket')?.mode
    ).toBe(0o750);
    expect(manifest.omissions).toContainEqual({
      what: 'projection:indexes',
      reason: 'reconstructible-projection',
    });
    expect(readFileSync(join(bundleDir, 'files', 'report-wal'), 'utf8')).toBe('user-wal-lookalike');
    expect(readFileSync(join(bundleDir, 'files', 'user-export.sqlite'), 'utf8')).toBe(
      'plain-user-sqlite-bytes'
    );

    const verified = await verifyWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
    });
    expect(verified.disposition).toBe('verified');

    // Streaming download returns chunks incrementally and cancels cleanly on AbortSignal.
    const streamed = await downloadWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
    });
    expect(streamed.status).toBe(200);
    const reader = streamed.body!.getReader();
    let streamedLen = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      streamedLen += next.value.byteLength;
    }
    expect(streamedLen).toBeGreaterThan(200);

    // Unselected generation file, symlink, and unresolved .restore debris all fail closed.
    const strayGenPath = workspaceGenerationPath(wsRoot, workspaceId, 2);
    writeFileSync(strayGenPath, 'stray-generation');
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    unlinkSync(strayGenPath);

    const linkPath = join(wsRoot, 'files', 'escape-link');
    symlinkSync('/etc/hosts', linkPath);
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    unlinkSync(linkPath);

    const restoreDebris = join(wsRoot, '.restore');
    mkdirSync(restoreDebris, { recursive: true });
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    rmSync(restoreDebris, { recursive: true, force: true });
  });

  it('enforces backup-capture requestId receipts, conflicts, unreceipted-seal detection, day-8 expiry, and move refusal (Commit 2A)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin-2a-receipt@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Receipt Capture Workspace',
    });
    const workspaceId = ws.id;
    const bak1 = allocateEntityId('wsbak');
    const bak2 = allocateEntityId('wsbak');
    const req1 = randomUUID();

    // Missing requestId on public capture is refused 400.
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak1,
        purpose: 'backup',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    const captureSpy = vi.spyOn(fileWorkerClient, 'fileWorkerCaptureWorkspaceBackup');
    try {
      const first = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak1,
        purpose: 'backup',
        requestId: req1,
      });
      expect(first.disposition).toBe('sealed');
      expect(captureSpy).toHaveBeenCalledTimes(1);

      // Exact repeat replays the verified backup without recapturing.
      const replay = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak1,
        purpose: 'backup',
        requestId: req1,
      });
      expect(replay.capture?.manifestDigest).toBe(first.capture?.manifestDigest);
      expect(captureSpy).toHaveBeenCalledTimes(1);
    } finally {
      captureSpy.mockRestore();
    }

    // Changed input with the same requestId conflicts 409.
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak1,
        purpose: 'move',
        requestId: req1,
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak2,
        purpose: 'backup',
        requestId: req1,
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // A different requestId cannot adopt an already-sealed backupId.
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak1,
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });

    // Day-8 receipt expiry with retained audit refuses recovery_required instead of replaying or recapturing.
    await shutdownAllCoreStorageClients();
    const coreExpiryDb = openCoreDb(dataRoot);
    try {
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      coreExpiryDb.sqlite
        .prepare(
          `UPDATE idempotency_requests SET expires_at = ? WHERE command_name = 'workspace.backup-capture'`
        )
        .run(eightDaysAgo);
    } finally {
      coreExpiryDb.sqlite.close();
    }
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak1,
        purpose: 'backup',
        requestId: req1,
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });

    // Crash between rename and Core receipt commit: deleting receipt + audit leaves sealed manifest with req1.
    await shutdownAllCoreStorageClients();
    const coreUnreceiptedDb = openCoreDb(dataRoot);
    try {
      coreUnreceiptedDb.sqlite
        .prepare(`DELETE FROM idempotency_requests WHERE command_name = 'workspace.backup-capture'`)
        .run();
      coreUnreceiptedDb.sqlite
        .prepare(
          `DELETE FROM audit_events WHERE action = 'workspace.backup-capture' AND request_id = ?`
        )
        .run(req1);
    } finally {
      coreUnreceiptedDb.sqlite.close();
    }
    // The same request finds the backup that it sealed; changed input is a conflict.
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak1,
        purpose: 'backup',
        requestId: req1,
      })
    ).resolves.toMatchObject({ disposition: 'sealed', capture: { backupId: bak1 } });
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId: bak2,
        purpose: 'backup',
        requestId: req1,
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // A 'move' backup cannot satisfy workspace.backup-restore.
    const moveBackupId = allocateEntityId('wsbak');
    const moved = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId: moveBackupId,
      purpose: 'move',
      requestId: randomUUID(),
    });
    expect(moved.capture?.coverage.externalDependencies).toContainEqual({
      kind: 'vault',
      reference: 'workspace-vault',
      availability: 'omitted',
    });
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId,
      requestId: randomUUID(),
    });
    const move = await inspectWorkspaceRestoreComparison(dataRoot, {
      caller: admin,
      actor,
      recheck: async () => {},
      workspaceId,
      backupId: moveBackupId,
    });
    expect(move.canRestore).toBe(false);
    expect(move.blockers).toContainEqual(
      expect.objectContaining({ code: 'backup_not_restorable' })
    );
    expect(move.canonicalChoice).toMatchObject({ workspaceId, backupId: moveBackupId });
    const registry = () =>
      readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId });
    const before = await registry();
    expect(before).toMatchObject({ record: { lifecycleState: 'archived' } });
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        caller: admin,
        actor,
        recheck: async () => {},
        workspaceId,
        backupId: moveBackupId,
        requestId: randomUUID(),
        confirmedChoice: move.canonicalChoice!,
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: expect.stringMatching(/purpose.*move/i),
    });
    expect(await registry()).toEqual(before);
  });

  it('lets other work take turns during capture, verify, and download (Commit 2A)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin-2a-latency@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Freeze & Latency Workspace',
    });
    const workspaceId = ws.id;

    // Seed ~8 MiB of incompressible user files so capture, verify, and download have real bytes.
    const wsRoot = join(dataRoot, 'workspaces', workspaceId);
    mkdirSync(join(wsRoot, 'files'), { recursive: true });
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(join(wsRoot, 'files', `blob-${i}.bin`), randomBytes(1024 * 1024));
    }

    const backupId = allocateEntityId('wsbak');
    const turnsDuring = async (run: () => Promise<void>) => {
      const turns: number[] = [];
      let working = true;
      const others = (async () => {
        while (working) {
          const from = performance.now();
          await new Promise((resolve) => setTimeout(resolve, 2));
          turns.push(performance.now() - from - 2);
        }
      })();
      try {
        await run();
      } finally {
        working = false;
        await others;
      }
      return turns.length;
    };
    const captureTurns = await turnsDuring(async () => {
      const captured = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId,
        purpose: 'backup',
        requestId: randomUUID(),
        fileAdmission,
      });
      expect(captured.disposition).toBe('sealed');
    });
    const verifyTurns = await turnsDuring(async () => {
      for (let i = 0; i < 4; i += 1) {
        const verified = await verifyWorkspaceBackupOffMain(dataRoot, {
          caller: admin,
          workspaceId,
          backupId,
        });
        expect(verified.disposition).toBe('verified');
      }
    });
    let streamedBytes = 0;
    const downloadTurns = await turnsDuring(async () => {
      const downloaded = await downloadWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId,
        backupId,
      });
      expect(downloaded.status).toBe(200);
      const downloadReader = downloaded.body!.getReader();
      for (;;) {
        const next = await downloadReader.read();
        if (next.done) break;
        streamedBytes += next.value.byteLength;
      }
    });
    process.stdout.write(
      `backup-turns capture=${captureTurns} verify=${verifyTurns} download=${downloadTurns}\n`
    );
    expect(streamedBytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(captureTurns).toBeGreaterThan(20);
    // The helper always finishes the timer that was already waiting, so a step that holds
    // the main thread still counts 1. Four verifies of this backup are counted together
    // and have counted 44 and 51.
    expect(verifyTurns).toBeGreaterThan(10);
    expect(downloadTurns).toBeGreaterThan(20);
  });

  it('performs whole-root restore with preservation backup, unified W7/W1 intent_json, schedule auth clearing, config reload, replay, and day-8 expiry (Commit 2B)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin-2b-restore@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);
    const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Restore V1 Name',
    });
    const workspaceId = ws.id;
    const wsRoot = workspaceLiveDir(dataRoot, workspaceId);

    // Seed custom user root, empty dir with mode, shared file, and a paused schedule with stale authorization.
    mkdirSync(join(wsRoot, 'files', 'custom-notes', 'empty-v1'), { recursive: true, mode: 0o750 });
    chmodSync(join(wsRoot, 'files', 'custom-notes', 'empty-v1'), 0o750);
    writeFileSync(join(wsRoot, 'files', 'custom-notes', 'only-in-backup.txt'), 'v1-only');
    mkdirSync(join(wsRoot, 'files'), { recursive: true });
    writeFileSync(join(wsRoot, 'files', 'shared.txt'), 'v1-shared-bytes');
    await shutdownAllCoreStorageClients();
    const wsDb1 = new Database(workspaceGenerationPath(wsRoot, workspaceId, 1));
    try {
      wsDb1
        .prepare(
          `INSERT INTO recurring_schedules (
             schema_version, id, workspace_id, responsible_user_id, status, revision, next_scheduled_at, record_json
           ) VALUES (1, 'auto_01a29bf6-0000-7000-8000-000000000001', ?, ?, 'active', 1, NULL, ?)`
        )
        .run(
          workspaceId,
          adminId,
          JSON.stringify({
            schemaVersion: 1,
            id: 'auto_01a29bf6-0000-7000-8000-000000000001',
            workspaceId,
            name: 'Daily report',
            threadId: allocateEntityId('th'),
            intervalSeconds: 86_400,
            prompt: 'Write the daily report.',
            responsibleUserId: adminId,
            actor: {
              kind: 'automation',
              id: 'auto_01a29bf6-0000-7000-8000-000000000001',
              responsibleUserId: adminId,
            },
            status: 'active',
            revision: 1,
            authorization: { userId: adminId, revision: 1 },
            nextScheduledAt: null,
            greatestAccountedScheduledAt: null,
            createdAt: '2026-12-22T00:00:00.000Z',
            updatedAt: '2026-12-22T00:00:00.000Z',
            deletedAt: null,
          })
        );
    } finally {
      wsDb1.close();
    }

    const backupId = allocateEntityId('wsbak');
    const captured = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId,
      backupId,
      purpose: 'backup',
      requestId: randomUUID(),
      fileAdmission,
    });
    expect(captured.disposition).toBe('sealed');

    // Mutate live tree post-backup: overwrite shared.txt, remove only-in-backup.txt, add extra-root/later-only.txt.
    writeFileSync(join(wsRoot, 'files', 'shared.txt'), 'v2-post-backup-bytes');
    unlinkSync(join(wsRoot, 'files', 'custom-notes', 'only-in-backup.txt'));
    mkdirSync(join(wsRoot, 'files', 'extra-root'), { recursive: true });
    writeFileSync(
      join(wsRoot, 'files', 'extra-root', 'later-only.txt'),
      'must-disappear-after-restore'
    );

    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId,
      requestId: randomUUID(),
    });

    const reloaded: string[] = [];
    const restoreReqId = randomUUID();
    const choice = await reviewedStorageRestore(dataRoot, {
      caller: admin,
      actor,
      recheck: async () => {},
      workspaceId,
      backupId,
    });
    const { report: restored } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choice,
      requestId: restoreReqId,
      fileAdmission,
      reloadRecoveredWorkspace: (id) => {
        reloaded.push(id);
      },
    });
    expect(restored.disposition).toBe('restored');
    expect(reloaded).toEqual([workspaceId]);

    // Whole-root verification: backup content returned, post-backup root completely gone, gen 2 active, gen 1 gone from L.
    expect(readFileSync(join(wsRoot, 'files', 'shared.txt'), 'utf8')).toBe('v1-shared-bytes');
    expect(readFileSync(join(wsRoot, 'files', 'custom-notes', 'only-in-backup.txt'), 'utf8')).toBe(
      'v1-only'
    );
    expect(existsSync(join(wsRoot, 'files', 'extra-root'))).toBe(false);
    expect(existsSync(workspaceGenerationPath(wsRoot, workspaceId, 2))).toBe(true);
    expect(existsSync(workspaceGenerationPath(wsRoot, workspaceId, 1))).toBe(false);
    expect(existsSync(join(dataRoot, 'workspaces', '.restore', workspaceId))).toBe(false);

    // A restored schedule does not run again before a person turns it on.
    await shutdownAllCoreStorageClients();
    const wsDb2 = new Database(workspaceGenerationPath(wsRoot, workspaceId, 2), { readonly: true });
    try {
      const sch = wsDb2
        .prepare('SELECT record_json FROM recurring_schedules WHERE id = ?')
        .get('auto_01a29bf6-0000-7000-8000-000000000001') as { record_json: string };
      expect(JSON.parse(sch.record_json)).toMatchObject({ status: 'paused', authorization: null });
    } finally {
      wsDb2.close();
    }

    // Verify unified W7 and W1 intent_json AND fresh preservation backup of predecessor gen 1 containing later-only.txt.
    const coreDb = openCoreDb(dataRoot);
    let preservationBackupId: string;
    try {
      const w7Row = coreDb.sqlite
        .prepare(
          `SELECT intent_json FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = 'W7' AND request_id = ?`
        )
        .get(restoreReqId) as { intent_json: string };
      const w7 = JSON.parse(w7Row.intent_json);
      expect(w7).toMatchObject({
        command: 'workspace.backup-restore',
        requestId: restoreReqId,
        actor: { kind: 'user', id: adminId },
        fromGeneration: 1,
        toGeneration: 1,
        sourceBackupId: backupId,
        sourceManifestDigest: captured.capture!.manifestDigest,
      });
      preservationBackupId = w7.preservationBackupId;

      const w1Row = coreDb.sqlite
        .prepare(
          `SELECT intent_json FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = 'W1' AND request_id = ?`
        )
        .get(restoreReqId) as { intent_json: string };
      const w1 = JSON.parse(w1Row.intent_json);
      expect(w1).toMatchObject({
        command: 'workspace.backup-restore',
        requestId: restoreReqId,
        actor: { kind: 'user', id: adminId },
        fromGeneration: 1,
        toGeneration: 2,
        restoreOriginalKey: workspaceRestoreW7OriginalKey(workspaceId, adminId, restoreReqId),
        sourceBackupId: backupId,
        preservationBackupId,
      });
    } finally {
      coreDb.sqlite.close();
    }

    const presDir = join(
      dataRoot,
      'server',
      'backups',
      'workspaces',
      workspaceId,
      preservationBackupId
    );
    const presManifest = ServerWorkspaceBackupManifestSchema.parse(
      JSON.parse(readFileSync(join(presDir, 'manifest.json'), 'utf8'))
    );
    expect(presManifest.purpose).toBe('preservation');
    expect(presManifest.sourceGeneration).toBe(1);
    expect(readFileSync(join(presDir, 'files', 'extra-root', 'later-only.txt'), 'utf8')).toBe(
      'must-disappear-after-restore'
    );

    // Exact replay works even after re-archiving; changed backupId conflicts 409; day-8 expiry refuses recovery_required.
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId,
      requestId: randomUUID(),
    });
    const { report: replayed } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choice,
      requestId: restoreReqId,
    });
    expect(replayed.disposition).toBe('restored');
    const regStillArchived = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    expect(regStillArchived.kind === 'registry' && regStillArchived.record?.lifecycleState).toBe(
      'archived'
    );

    expect(
      regStillArchived.kind === 'registry' && regStillArchived.record?.activeDbGeneration
    ).toBe(2);

    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...(await reviewedStorageRestore(dataRoot, {
          caller: admin,
          actor,
          recheck: async () => {},
          workspaceId,
          backupId: preservationBackupId,
        })),
        requestId: restoreReqId,
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    await shutdownAllCoreStorageClients();
    const expireDb = openCoreDb(dataRoot);
    try {
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      expireDb.sqlite
        .prepare(
          `UPDATE idempotency_requests SET expires_at = ? WHERE command_name = 'workspace.restore'`
        )
        .run(eightDaysAgo);
    } finally {
      expireDb.sqlite.close();
    }
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...choice,
        requestId: restoreReqId,
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
  });

  it('recovers Layout 2 & 3 crashes, quarantines contradictory restore layouts without touching siblings, and never rolls back after a lost W1 reply (Commit 2B)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'admin-2b-crash@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);
    const core = coreTarget(dataRoot);

    const sibling = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Healthy Sibling',
    });

    // Helper: create Workspace, capture backup, mutate live file, archive, commit W7, stage S + gen 2.
    const setupW7WithStagedCandidate = async (label: string) => {
      const freshClient = getCoreStorageClient(dataRoot);
      const ws = await createWorkspaceOffMain(dataRoot, {
        caller: admin,
        requestId: randomUUID(),
        name: label,
      });
      const wsRoot = workspaceLiveDir(dataRoot, ws.id);
      mkdirSync(join(wsRoot, 'files'), { recursive: true });
      writeFileSync(join(wsRoot, 'files', 'marker.txt'), `${label}-v1`);
      const bakId = allocateEntityId('wsbak');
      const cap = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bakId,
        purpose: 'backup',
        requestId: randomUUID(),
      });
      writeFileSync(join(wsRoot, 'files', 'marker.txt'), `${label}-v2-predecessor`);
      await archiveWorkspaceOffMain(dataRoot, {
        modelRole: null,
        caller: admin,
        workspaceId: ws.id,
        requestId: randomUUID(),
      });
      const pre = await freshClient.read(
        core,
        workspaceStorageOperations.ops.restorePreflightRead,
        {
          caller: admin,
          actor,
          preflight: { dataRoot, workspaceId: ws.id },
        }
      );
      const reqId = randomUUID();
      const presId = allocateEntityId('wsbak');
      const restoreCommand = {
        workspaceId: ws.id,
        backupId: bakId,
        acknowledgeLostSafety: true as const,
      };
      const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
      expect(serverPolicy.headRevisionId).not.toBeNull();
      const w7 = await freshClient.withWorkspaceFreeze(ws.id, async (withinFreeze) => {
        const preservation = await captureWorkspaceBackupOffMain(dataRoot, {
          caller: CORE_CALLER,
          workspaceId: ws.id,
          backupId: presId,
          purpose: 'preservation',
          requestBinding: {
            command: 'workspace.backup-restore',
            requestId: reqId,
            actorId: adminId,
            inputHash: sha256CanonicalJson(restoreCommand),
          },
          withinFreeze,
        });
        return freshClient.write(core, workspaceStorageOperations.ops.restoreStartCommit, {
          caller: admin,
          actor,
          start: {
            ...restoreCommand,
            dataRoot,
            expectedRegistryRevision: pre.record.registryRevision,
            requestId: reqId,
            sourceManifestDigest: cap.capture!.manifestDigest,
            preservationBackupId: presId,
            preservationManifestDigest: preservation.capture!.manifestDigest,
            expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
            serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
              { finite: [], writes: [] },
              { removed: [], blocked: [] }
            ),
          },
        });
      });
      const w7Rev = w7.value.registryRevision;
      const { record, serverUsers } = await freshClient.read(
        core,
        workspaceStorageOperations.ops.restoreInventoryRead,
        {
          caller: admin,
          actor,
          query: { workspaceId: ws.id },
        }
      );
      expect(record).toMatchObject({ registryRevision: w7Rev, ownerUserId: adminId });
      await fileWorkerClient.fileWorkerStageWorkspaceRestoreTree({
        server: await readRestoreServerAuthority(dataRoot, admin, adminId, serverUsers),
        accessChangesDigest: undefined,
        dataRoot,
        workspaceId: ws.id,
        backupId: bakId,
        w7Revision: w7Rev,
        previousGeneration: 1,
        nextGeneration: 2,
        restoredBy: { userId: adminId, requestId: reqId },
        ownerUserId: adminId,
        channelsBlocked: false,
        failedChecks: [],
        expectedPurposes: ['backup', 'preservation'],
      });
      return { workspaceId: ws.id, w7Rev, wsRoot, bakId, cap };
    };

    // 1. Layout 2 crash: L moved to P, S still at candidate, L absent -> boot moves P -> L, W2 Archived, S retired.
    const l2 = await setupW7WithStagedCandidate('Layout2');
    await shutdownAllCoreStorageClients();
    renameSync(l2.wsRoot, workspaceRestorePredecessorDir(dataRoot, l2.workspaceId, l2.w7Rev));
    expect(existsSync(l2.wsRoot)).toBe(false);
    await recoverRestoringWorkspaces(dataRoot);
    expect(readFileSync(join(l2.wsRoot, 'files', 'marker.txt'), 'utf8')).toBe(
      'Layout2-v2-predecessor'
    );
    expect(existsSync(workspaceRestoreSlotDir(dataRoot, l2.workspaceId, l2.w7Rev))).toBe(false);
    const l2Reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: l2.workspaceId,
    });
    expect(l2Reg.kind === 'registry' && l2Reg.record?.lifecycleState).toBe('archived');
    expect(l2Reg.kind === 'registry' && l2Reg.record?.activeDbGeneration).toBe(1);

    // 2. Layout 3 crash: L moved to P, S moved to L, W1 not committed -> boot moves L -> S, P -> L, W2 Archived, S retired.
    const l3 = await setupW7WithStagedCandidate('Layout3');
    await fileWorkerClient.fileWorkerSwapWorkspaceRestoreRoots({
      dataRoot,
      workspaceId: l3.workspaceId,
      w7Revision: l3.w7Rev,
      previousGeneration: 1,
      nextGeneration: 2,
    });
    await shutdownAllCoreStorageClients();
    await recoverRestoringWorkspaces(dataRoot);
    expect(readFileSync(join(l3.wsRoot, 'files', 'marker.txt'), 'utf8')).toBe(
      'Layout3-v2-predecessor'
    );
    expect(existsSync(workspaceRestoreSlotDir(dataRoot, l3.workspaceId, l3.w7Rev))).toBe(false);
    const l3Reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: l3.workspaceId,
    });
    expect(l3Reg.kind === 'registry' && l3Reg.record?.lifecycleState).toBe('archived');
    expect(l3Reg.kind === 'registry' && l3Reg.record?.activeDbGeneration).toBe(1);

    // 3. Contradictory layout: both L (candidate) AND S exist alongside P -> hold ALL bytes, quarantine ONLY bad WS, sibling healthy.
    const bad = await setupW7WithStagedCandidate('Contradictory');
    await fileWorkerClient.fileWorkerSwapWorkspaceRestoreRoots({
      dataRoot,
      workspaceId: bad.workspaceId,
      w7Revision: bad.w7Rev,
      previousGeneration: 1,
      nextGeneration: 2,
    });
    mkdirSync(workspaceRestoreCandidateDir(dataRoot, bad.workspaceId, bad.w7Rev), {
      recursive: true,
    });
    await shutdownAllCoreStorageClients();
    await recoverRestoringWorkspaces(dataRoot);
    expect(isScopeAdmitted(dataRoot, 'workspace', bad.workspaceId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', sibling.id)).toBe(true);
    expect(existsSync(workspaceRestorePredecessorDir(dataRoot, bad.workspaceId, bad.w7Rev))).toBe(
      true
    );

    // 4. Lost W1 reply: W1 actually commits, then client.write throws ControlStoreWorkerError('worker-stopped', 'unknown') ->
    //    ordered Core readback sees W1 committed, NEVER rolls back P, retires P, and returns 'restored' with gen 2 active!
    const lost = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'LostW1Reply',
    });
    const lostRoot = workspaceLiveDir(dataRoot, lost.id);
    mkdirSync(join(lostRoot, 'files'), { recursive: true });
    writeFileSync(join(lostRoot, 'files', 'note.txt'), 'from-backup-gen2');
    const lostBakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: lost.id,
      backupId: lostBakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    writeFileSync(join(lostRoot, 'files', 'note.txt'), 'from-predecessor-gen1');
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId: lost.id,
      requestId: randomUUID(),
    });
    const lostClient = getCoreStorageClient(dataRoot);
    const origWrite = lostClient.write.bind(lostClient);
    let droppedOnce = false;
    const writeSpy = vi
      .spyOn(lostClient, 'write')
      .mockImplementation(async (target, op, payload, opts) => {
        const res = await origWrite(target, op, payload, opts);
        if (op.op === workspaceStorageOperations.ops.restoreActivateCommit.op && !droppedOnce) {
          droppedOnce = true;
          throw new ControlStoreWorkerError('commit-unknown', 'unknown');
        }
        return res;
      });
    try {
      const { report: res } = await restoreWorkspaceWithChoice(dataRoot, {
        ...(await reviewedStorageRestore(dataRoot, {
          caller: admin,
          actor,
          recheck: async () => {},
          workspaceId: lost.id,
          backupId: lostBakId,
        })),
        requestId: randomUUID(),
      });
      expect(res.disposition).toBe('restored');
      expect(droppedOnce).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
    expect(readFileSync(join(lostRoot, 'files', 'note.txt'), 'utf8')).toBe('from-backup-gen2');
    expect(existsSync(join(dataRoot, 'workspaces', '.restore', lost.id))).toBe(false);
    const lostReg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: lost.id,
    });
    expect(lostReg.kind === 'registry' && lostReg.record?.lifecycleState).toBe('active');
    expect(lostReg.kind === 'registry' && lostReg.record?.activeDbGeneration).toBe(2);
  });

  it('review2-n1-93062c5e2 A1: refuses incomplete Light App store and incomplete Skill snapshot at capture and verification', async () => {
    const { dataRoot, seedUser } = createTestRoot({ currentRoot: true });
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev9306-a1@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const ctx = makeAdmittedContext(adminId, true);
    const kernel = createKernelOperations(dataRoot, () => false);

    // Part 1: Light App missing its data.sqlite refuses capture AND refuses tampered verification.
    const appWs = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'A1 Light App Closure',
    });
    const createdApp = (await kernel['kernel.apps.create'](
      {
        workspaceId: appWs.id,
        requestId: randomUUID(),
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Tracker',
        purpose: 'Track items',
        collections: [
          {
            name: 'tasks',
            type: 'base',
            description: 'Tasks',
            fields: [{ name: 'title', type: 'text', required: true, description: 'Title' }],
            indexes: [],
          },
        ],
      },
      ctx
    )) as { readonly appId: string };
    await kernel['kernel.records.create'](
      {
        workspaceId: appWs.id,
        appId: createdApp.appId,
        collection: 'tasks',
        schemaRevision: 1,
        requestId: randomUUID(),
        data: { title: 'first' },
      },
      ctx
    );
    await shutdownAllCoreStorageClients();

    const appDbPath = join(
      dataRoot,
      'workspaces',
      appWs.id,
      'light-apps',
      createdApp.appId,
      'data.sqlite'
    );
    const movedAppDb = join(dataRoot, 'moved-app-db.tmp');
    renameSync(appDbPath, movedAppDb);
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: appWs.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toThrow();
    const appBackupsParent = join(dataRoot, 'server', 'backups', 'workspaces', appWs.id);
    expect(existsSync(appBackupsParent) ? readdirSync(appBackupsParent) : []).toEqual([]);

    // Restore data.sqlite -> capture succeeds; resealing a tampered bundle omitting data.sqlite fails verify.
    renameSync(movedAppDb, appDbPath);
    const appBakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: appWs.id,
      backupId: appBakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    const appBundleDir = join(appBackupsParent, appBakId);
    const tamperedAppRel = `light-apps/${createdApp.appId}/data.sqlite`;
    unlinkSync(join(appBundleDir, ...tamperedAppRel.split('/')));
    const rawAppManifest = JSON.parse(
      readFileSync(join(appBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE), 'utf8')
    ) as { inventory: Array<{ path: string }> };
    rawAppManifest.inventory = rawAppManifest.inventory.filter((e) => e.path !== tamperedAppRel);
    writeFileSync(
      join(appBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE),
      `${JSON.stringify(rawAppManifest, null, 2)}\n`
    );
    const rawAppSeal = JSON.parse(
      readFileSync(join(appBundleDir, WORKSPACE_BACKUP_SEAL_FILE), 'utf8')
    ) as { manifestDigest: string };
    rawAppSeal.manifestDigest = `sha256:${sha256CanonicalJson(rawAppManifest)}`;
    writeFileSync(
      join(appBundleDir, WORKSPACE_BACKUP_SEAL_FILE),
      `${JSON.stringify(rawAppSeal, null, 2)}\n`
    );
    await expect(
      verifyWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: appWs.id,
        backupId: appBakId,
      })
    ).rejects.toThrow();

    // Part 2: Retained Skill missing SKILL.md refuses capture AND refuses tampered verification.
    const skillWs = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'A1 Skill Closure',
    });
    const importer = seedFixtureSession(dataRoot, adminId, 'administrator');
    const { value: imported } = await importSkillOffMain(dataRoot, {
      caller: importer.caller,
      sender: commandSender(importer),
      publicInput: {
        requestId: randomUUID(),
        workspaceId: skillWs.id,
        activate: true,
        displayName: 'Review Skill',
        expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, skillWs.id, admin)).readSet,
      },
      tree: [
        {
          kind: 'file',
          path: 'SKILL.md',
          contentBase64: Buffer.from(
            '---\nname: review-skill\ndescription: Review closure skill\n---\n# Review Skill\n'
          ).toString('base64'),
        },
      ],
    });
    const skillCatalog = await readWorkspaceCatalogOffMain(dataRoot, skillWs.id, admin);
    expect(skillCatalog.skills.versions).toContainEqual(
      expect.objectContaining({
        entryId: imported.version.entryId,
        digest: imported.version.digest,
        contentState: 'retained',
      })
    );
    const digestHex = imported.version.digest.slice('sha256:'.length);
    const skillMdRel = `catalog/skill-snapshots/${imported.version.entryId}/${digestHex}/SKILL.md`;
    const skillMdAbs = join(dataRoot, 'workspaces', skillWs.id, ...skillMdRel.split('/'));
    const movedSkillMd = join(dataRoot, 'moved-skill.md');
    renameSync(skillMdAbs, movedSkillMd);
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: skillWs.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toThrow();
    const skillBackupsParent = join(dataRoot, 'server', 'backups', 'workspaces', skillWs.id);
    expect(existsSync(skillBackupsParent) ? readdirSync(skillBackupsParent) : []).toEqual([]);

    renameSync(movedSkillMd, skillMdAbs);
    const skillBakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: skillWs.id,
      backupId: skillBakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    const skillBundleDir = join(skillBackupsParent, skillBakId);
    unlinkSync(join(skillBundleDir, ...skillMdRel.split('/')));
    const rawSkillManifest = JSON.parse(
      readFileSync(join(skillBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE), 'utf8')
    ) as { inventory: Array<{ path: string }> };
    rawSkillManifest.inventory = rawSkillManifest.inventory.filter((e) => e.path !== skillMdRel);
    writeFileSync(
      join(skillBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE),
      `${JSON.stringify(rawSkillManifest, null, 2)}\n`
    );
    const rawSkillSeal = JSON.parse(
      readFileSync(join(skillBundleDir, WORKSPACE_BACKUP_SEAL_FILE), 'utf8')
    ) as { manifestDigest: string };
    rawSkillSeal.manifestDigest = `sha256:${sha256CanonicalJson(rawSkillManifest)}`;
    writeFileSync(
      join(skillBundleDir, WORKSPACE_BACKUP_SEAL_FILE),
      `${JSON.stringify(rawSkillSeal, null, 2)}\n`
    );
    await expect(
      verifyWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: skillWs.id,
        backupId: skillBakId,
      })
    ).rejects.toThrow();
  });

  it('review2-n1-93062c5e2 A2: enforces one 16 MiB metadata bound and fails closed on corrupt manifests during request recovery', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev9306-a2@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'A2 Large Manifest Recovery',
    });

    const req1 = randomUUID();
    const bak1 = allocateEntityId('wsbak');
    const bak2 = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bak1,
      purpose: 'backup',
      requestId: req1,
    });

    // Pad manifest.json with > 4 MiB trailing whitespace (< 16 MiB) without changing canonical digest.
    const backupParent = join(dataRoot, 'server', 'backups', 'workspaces', ws.id);
    const manifestPath = join(backupParent, bak1, WORKSPACE_BACKUP_MANIFEST_FILE);
    const origManifestText = readFileSync(manifestPath, 'utf8');
    const padded = `${origManifestText}${' '.repeat(4_300_000)}\n`;
    writeFileSync(manifestPath, padded);
    const verifiedPadded = await verifyWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bak1,
    });
    expect(verifiedPadded.disposition).toBe('verified');

    // Simulate pre-receipt crash (delete Core receipt + audit), then retry same (actor, req1) with bak2.
    await shutdownAllCoreStorageClients();
    const coreDb = openCoreDb(dataRoot);
    try {
      coreDb.sqlite
        .prepare(`DELETE FROM idempotency_requests WHERE command_name = 'workspace.backup-capture'`)
        .run();
      coreDb.sqlite
        .prepare(
          `DELETE FROM audit_events WHERE action = 'workspace.backup-capture' AND request_id = ?`
        )
        .run(req1);
    } finally {
      coreDb.sqlite.close();
    }

    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bak2,
        purpose: 'backup',
        requestId: req1,
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    expect(readdirSync(backupParent)).toEqual([bak1]);

    // Padding valid manifest JSON past the 16 MiB metadata bound must fail verification and recovery.
    const oversizedSpaces = 16 * 1024 * 1024 + 1 - Buffer.byteLength(origManifestText, 'utf8');
    writeFileSync(manifestPath, `${origManifestText}${' '.repeat(oversizedSpaces)}`);
    await expect(
      verifyWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bak1,
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bak2,
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(readdirSync(backupParent)).toEqual([bak1]);

    // Corrupting the manifest makes inspection uncertain -> fail closed with 409 recovery_required, never skip.
    writeFileSync(manifestPath, '{corrupt');
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bak2,
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(readdirSync(backupParent)).toEqual([bak1]);
  });

  it('review2-n1-93062c5e2 A3 + A4: refuses live capture during unsettled work, then binds retained Host volumes in manifest and reports across capture, verify, and replay', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev9306-a3a4@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'A3 A4 Host Coverage',
    });

    // A3: start a Running Turn -> live capture refuses with 409 workspace_lifecycle_conflict.
    const history = workspaceHistory(dataRoot, ws.id, CORE_CALLER);
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const nowIso = new Date().toISOString();
    await createThread(history, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: ws.id },
      name: 'Active Work',
      status: 'active',
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt: nowIso,
      updatedAt: nowIso,
      preview: 'work',
    } as never);
    await createTurn(history, {
      turn: {
        id: turnId,
        threadId,
        owner: { kind: 'workspace', workspaceId: ws.id },
        triggerActor: { kind: 'user', id: adminId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'work',
      start: true,
    });
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'workspace_lifecycle_conflict' });
    await endTurn(history, turnId, { outcome: 'completed', completedAt: new Date().toISOString() });

    // A4: seed a real idle retained NanoHost Worker volume (not attached to any live Sandbox).
    const hostId = 'host_a4_volume_test';
    const physicalEpoch = allocateEntityId('hepoch');
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: hostId,
      identityId: hostId,
      deploymentId: 'dep_a4',
      observedAt: '2026-12-22T01:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: hostId,
      identityId: hostId,
      deploymentId: 'dep_a4',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch,
      receiptStoreId: 'a'.repeat(64),
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T01:00:05.000Z',
    });
    const work = {
      workspaceId: ws.id,
      threadId,
      responsibleUserId: adminId,
      purpose: 'work' as const,
      layout: {
        family: 'openkit-base',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'x86_64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      } satisfies WorkerStorageLayout,
    };
    const volumeRef = 'vol_retained_a4_1';
    const { contributorRef } = prepareWorkerStorageContributor(
      { storageRef: volumeRef, workspaceId: ws.id, contributors: [] },
      work,
      '2026-12-22T01:01:00.000Z',
      1
    );
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      ...work,
      storageRef: volumeRef,
      expectedRevision: 1,
      deploymentId: 'dep_a4',
      runtimeTargetId: hostId,
      launchId: 'launch_a4',
      sandboxBindingRef: 'bind_a4',
      authorizedContributorRefs: [contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId: allocateEntityId('sbxi'),
        sandboxBindingRef: 'bind_a4',
        sandboxIntegrationBindingRef: 'int_a4',
        sandboxCompatibilityKey: 'compat_a4',
        originPhysicalEpoch: physicalEpoch,
        imageDigest: `sha256:${'b'.repeat(64)}`,
        createRequestId: 'req_a4',
        allocDeadlineAt: '2026-12-22T01:10:00.000Z',
        maxActiveTurns: 1,
      },
      now: '2026-12-22T01:01:00.000Z',
    });
    // While Sandbox is still allocating, live capture MUST refuse (active hosting).
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ status: 409, code: 'workspace_lifecycle_conflict' });

    // Detach volume to idle (no live Sandbox) -> retained volume stays omitted in backup coverage!
    await shutdownAllCoreStorageClients();
    const hostDb = new Database(nanohostTarget(dataRoot).dbPath);
    try {
      hostDb
        .prepare(
          `UPDATE sandbox_runtime_records SET lifecycle_state = 'stopped' WHERE sandbox_binding_ref = 'bind_a4'`
        )
        .run();
      hostDb
        .prepare(
          `UPDATE worker_storage_bindings SET state = 'idle', current_sandbox_binding_ref = NULL, current_work_slot_ref = NULL WHERE storage_ref = ?`
        )
        .run(volumeRef);
    } finally {
      hostDb.close();
    }

    const reqId = randomUUID();
    const bakId = allocateEntityId('wsbak');
    const captured = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
      purpose: 'backup',
      requestId: reqId,
    });
    const verified = await verifyWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
    });
    const replayed = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
      purpose: 'backup',
      requestId: reqId,
    });

    for (const report of [captured, verified, replayed]) {
      expect(report.capture?.coverage.omittedVolumes).toEqual([volumeRef]);
      expect(report.capture?.coverage.externalDependencies).toEqual([
        { kind: 'worker-volume', reference: volumeRef, availability: 'omitted' },
      ]);
    }
  });

  it('review2-n1-93062c5e2 A5 + B2: preserves nonempty nested directory modes through capture, verify, tar download, and restore; fails download stream on same-size mutation', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev9306-a5b2@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);
    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'A5 B2 Modes and Stream',
    });
    const wsRoot = workspaceLiveDir(dataRoot, ws.id);
    const notesDir = join(wsRoot, 'files', 'custom-notes');
    const nestedDir = join(notesDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const noteFile = join(nestedDir, 'entry.txt');
    writeFileSync(noteFile, 'exact-16-bytes!!');
    chmodSync(noteFile, 0o640);
    chmodSync(nestedDir, 0o750);
    chmodSync(notesDir, 0o750);

    const bakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });

    // Sealed bundle directories preserve 0o750 on disk and verify checks exact directory modes.
    const bundleDir = join(dataRoot, 'server', 'backups', 'workspaces', ws.id, bakId);
    const bundleNotesDir = join(bundleDir, 'files', 'custom-notes');
    const bundleNestedDir = join(bundleNotesDir, 'nested');
    expect(lstatSync(bundleNotesDir).mode & 0o777).toBe(0o750);
    expect(lstatSync(bundleNestedDir).mode & 0o777).toBe(0o750);

    chmodSync(bundleNotesDir, 0o700);
    await expect(
      verifyWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bakId,
      })
    ).rejects.toThrow();
    chmodSync(bundleNotesDir, 0o750);

    // Download tar stream headers emit 0o750 for both nonempty directories.
    const downloadResp = await downloadWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
    });
    const compressed = Buffer.from(await downloadResp.arrayBuffer());
    const tarBuf = zstdDecompressSync(compressed);
    const tarDirModes = new Map<string, number>();
    for (let offset = 0; offset + 512 <= tarBuf.length; ) {
      const header = tarBuf.subarray(offset, offset + 512);
      if (header.every((byte) => byte === 0)) break;
      const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
      const fullName = prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw;
      const modeOct = header.subarray(100, 108).toString('utf8').replace(/\0.*$/, '').trim();
      const sizeOct = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
      const typeFlag = header.subarray(156, 157).toString('utf8');
      const size = sizeOct ? Number.parseInt(sizeOct, 8) : 0;
      if (typeFlag === '5') {
        tarDirModes.set(fullName, Number.parseInt(modeOct, 8));
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    expect(tarDirModes.get('files/custom-notes/')).toBe(0o750);
    expect(tarDirModes.get('files/custom-notes/nested/')).toBe(0o750);

    // B2 + review2-n1-8e7dd44fa A2: same-size mutation between off-Main prepare and reading the
    // member fails the stream strictly inside the file worker (no Main-thread hashing).
    const origPrepare = fileWorkerClient.fileWorkerPrepareBackupDownloadStream;
    const bundleNotePath = join(bundleNestedDir, 'entry.txt');
    const prepareSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerPrepareBackupDownloadStream')
      .mockImplementationOnce(async (req, signal) => {
        const res = await origPrepare(req, signal);
        // Same byte length (16 bytes), different content, mutated in the timing window after verification.
        writeFileSync(bundleNotePath, 'TAMPERED-BYTES!!');
        chmodSync(bundleNotePath, 0o640);
        return res;
      });
    try {
      const resp = await downloadWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bakId,
      });
      await expect(resp.arrayBuffer()).rejects.toThrow(/changed during stream/i);
    } finally {
      prepareSpy.mockRestore();
      // Put original bytes back so restore test below uses the intact sealed bundle.
      writeFileSync(bundleNotePath, 'exact-16-bytes!!');
      chmodSync(bundleNotePath, 0o640);
    }

    // Restore preserves 0o750 on nonempty nested directories.
    chmodSync(notesDir, 0o700);
    chmodSync(nestedDir, 0o700);
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId: ws.id,
      requestId: randomUUID(),
    });
    await restoreWorkspaceWithChoice(dataRoot, {
      ...(await reviewedStorageRestore(dataRoot, {
        caller: admin,
        actor,
        recheck: async () => {},
        workspaceId: ws.id,
        backupId: bakId,
      })),
      requestId: randomUUID(),
    });
    expect(lstatSync(notesDir).mode & 0o777).toBe(0o750);
    expect(lstatSync(nestedDir).mode & 0o777).toBe(0o750);
  });

  it('disables restored Workspace MCP servers while preserving declarations and backup, and requires explicit re-authorization per server', async () => {
    const { dataRoot, seedUser } = createTestRoot({ currentRoot: true });
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev-b3b9-a1@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);
    const adminCtx = seedFixtureSession(dataRoot, adminId, 'administrator');

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Restore Config Off-Main',
    });

    const catalogOps = createCatalogOperationImplementations({
      dataRoot,
      runtimeConfig: await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false }),
    });
    const runCatalog = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'workspace', workspaceId: ws.id, memberUserIds: [adminId] },
        fn
      );

    // Seed two enabled Workspace MCP servers through the SQLite Supply owner before capture.
    await runCatalog(async () =>
      catalogOps['catalog.mcp-create'](
        {
          workspaceId: ws.id,
          requestId: randomUUID(),
          expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, ws.id, admin)).readSet,
          id: 'mcp-echo',
          displayName: 'Echo MCP',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'https://echo.example.test/mcp' },
        },
        adminCtx
      )
    );
    await runCatalog(async () =>
      catalogOps['catalog.mcp-create'](
        {
          workspaceId: ws.id,
          requestId: randomUUID(),
          expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, ws.id, admin)).readSet,
          id: 'mcp-beta',
          displayName: 'Beta MCP',
          allowedTools: ['beta'],
          declaration: { kind: 'http', endpoint: 'https://beta.example.test/mcp' },
        },
        adminCtx
      )
    );
    const createdCatalog = await readWorkspaceCatalogOffMain(dataRoot, ws.id, admin);
    const echoInitialBinding = createdCatalog.mcp.bindings.find((b) => b.entryId === 'mcp-echo')!;
    const betaInitialBinding = createdCatalog.mcp.bindings.find((b) => b.entryId === 'mcp-beta')!;
    await runCatalog(() =>
      catalogOps['catalog.mcp-binding'](
        {
          workspaceId: ws.id,
          requestId: randomUUID(),
          mcpId: 'mcp-echo',
          expectedReadSet: createdCatalog.readSet,
          bindingRevision: echoInitialBinding.revision,
          allowedTools: ['echo'],
          enabled: true,
          schemaPolicy: echoInitialBinding.schemaPolicy,
          timeoutMs: echoInitialBinding.timeoutMs,
        },
        adminCtx
      )
    );
    await runCatalog(async () =>
      catalogOps['catalog.mcp-binding'](
        {
          workspaceId: ws.id,
          requestId: randomUUID(),
          mcpId: 'mcp-beta',
          expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, ws.id, admin)).readSet,
          bindingRevision: betaInitialBinding.revision,
          allowedTools: ['beta'],
          enabled: true,
          schemaPolicy: betaInitialBinding.schemaPolicy,
          timeoutMs: betaInitialBinding.timeoutMs,
        },
        adminCtx
      )
    );
    const preBackupCatalog = await readWorkspaceCatalogOffMain(dataRoot, ws.id, admin);
    expect(
      [...preBackupCatalog.mcp.bindings]
        .sort((a, b) => a.entryId.localeCompare(b.entryId))
        .map((b) => ({ id: b.entryId, enabled: b.enabled }))
    ).toEqual([
      { id: 'mcp-beta', enabled: true },
      { id: 'mcp-echo', enabled: true },
    ]);
    const supplySignal = new AbortController().signal;
    const preBackupSupplied = await readTeamToolSupply(
      dataRoot,
      ws.id,
      ['mcp-echo', 'mcp-beta'],
      supplySignal
    );
    expect(preBackupSupplied.supplied.map((entry) => entry.id)).toEqual(['mcp-echo', 'mcp-beta']);

    const bakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    const backupBundleDir = join(dataRoot, 'server', 'backups', 'workspaces', ws.id, bakId);
    const backupManifestBefore = readFileSync(
      join(backupBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE),
      'utf8'
    );
    const backupSealBefore = readFileSync(
      join(backupBundleDir, WORKSPACE_BACKUP_SEAL_FILE),
      'utf8'
    );

    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId: ws.id,
      requestId: randomUUID(),
    });
    const { report: restored } = await restoreWorkspaceWithChoice(dataRoot, {
      ...(await reviewedStorageRestore(dataRoot, {
        caller: admin,
        actor,
        recheck: async () => {},
        workspaceId: ws.id,
        backupId: bakId,
      })),
      requestId: randomUUID(),
    });
    expect(restored.disposition).toBe('restored');
    expect(isScopeAdmitted(dataRoot, 'workspace', ws.id)).toBe(true);

    // (a) Restore switches every restored Workspace MCP server off while keeping its declaration,
    // and leaves the captured backup bundle untouched.
    expect(readFileSync(join(backupBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE), 'utf8')).toBe(
      backupManifestBefore
    );
    expect(readFileSync(join(backupBundleDir, WORKSPACE_BACKUP_SEAL_FILE), 'utf8')).toBe(
      backupSealBefore
    );
    const backupVerifiedAfterRestore = await verifyWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
    });
    expect(backupVerifiedAfterRestore.disposition).toBe('verified');

    const restoredCatalog = await readWorkspaceCatalogOffMain(dataRoot, ws.id, admin);
    expect(
      [...restoredCatalog.mcp.entries]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((entry) => ({
          id: entry.id,
          displayName: entry.displayName,
        }))
    ).toEqual([
      { id: 'mcp-beta', displayName: 'Beta MCP' },
      { id: 'mcp-echo', displayName: 'Echo MCP' },
    ]);
    expect(
      [...restoredCatalog.mcp.versions]
        .sort((a, b) => a.entryId.localeCompare(b.entryId))
        .map((version) => ({
          entryId: version.entryId,
          declaration: version.declaration,
        }))
    ).toEqual([
      {
        entryId: 'mcp-beta',
        declaration: { kind: 'http', endpoint: 'https://beta.example.test/mcp', headers: {} },
      },
      {
        entryId: 'mcp-echo',
        declaration: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
      },
    ]);
    expect(
      [...restoredCatalog.mcp.bindings]
        .sort((a, b) => a.entryId.localeCompare(b.entryId))
        .map((binding) => ({
          id: binding.entryId,
          enabled: binding.enabled,
        }))
    ).toEqual([
      { id: 'mcp-beta', enabled: false },
      { id: 'mcp-echo', enabled: false },
    ]);

    // (b) Worker tool supply refuses each restored server until it is explicitly re-authorized.
    await expect(
      readTeamToolSupply(dataRoot, ws.id, ['mcp-echo'], supplySignal)
    ).rejects.toMatchObject({ status: 409, code: 'mcp-server-unavailable' });
    await expect(
      readTeamToolSupply(dataRoot, ws.id, ['mcp-beta'], supplySignal)
    ).rejects.toMatchObject({ status: 409, code: 'mcp-server-unavailable' });

    // (c) Re-authorizing ONLY mcp-echo through catalog.mcp-binding enables ONLY mcp-echo
    // while leaving mcp-beta disabled and refused.
    const echoBinding = restoredCatalog.mcp.bindings.find((b) => b.entryId === 'mcp-echo')!;
    await runCatalog(() =>
      catalogOps['catalog.mcp-binding'](
        {
          workspaceId: ws.id,
          requestId: randomUUID(),
          mcpId: 'mcp-echo',
          expectedReadSet: restoredCatalog.readSet,
          bindingRevision: echoBinding.revision,
          allowedTools: echoBinding.allowedTools,
          enabled: true,
          schemaPolicy: echoBinding.schemaPolicy,
          timeoutMs: echoBinding.timeoutMs,
        },
        adminCtx
      )
    );
    const afterReauthCatalog = await readWorkspaceCatalogOffMain(dataRoot, ws.id, admin);
    expect(
      [...afterReauthCatalog.mcp.bindings]
        .sort((a, b) => a.entryId.localeCompare(b.entryId))
        .map((binding) => ({
          id: binding.entryId,
          enabled: binding.enabled,
        }))
    ).toEqual([
      { id: 'mcp-beta', enabled: false },
      { id: 'mcp-echo', enabled: true },
    ]);
    const suppliedEcho = await readTeamToolSupply(dataRoot, ws.id, ['mcp-echo'], supplySignal);
    expect(suppliedEcho.supplied.map((entry) => entry.id)).toEqual(['mcp-echo']);
    await expect(
      readTeamToolSupply(dataRoot, ws.id, ['mcp-beta'], supplySignal)
    ).rejects.toMatchObject({ status: 409, code: 'mcp-server-unavailable' });
  });

  it('fences only the restored Workspace when its reload fails after the restore commits, and a replay neither reloads again nor lifts the fence', async () => {
    const { dataRoot, seedUser } = createTestRoot({ currentRoot: true });
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'restore-reload-fence@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);
    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Restored',
    });
    const peer = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Peer',
    });
    const bakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    const generationOf = async (workspaceId: string) => {
      const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
        kind: 'registry',
        workspaceId,
      });
      return reg.kind === 'registry' ? reg.record : undefined;
    };
    const before = await generationOf(ws.id);
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId: ws.id,
      requestId: randomUUID(),
    });

    const failingReqId = randomUUID();
    let reloadCalls = 0;
    const reviewed = await reviewedStorageRestore(dataRoot, {
      caller: admin,
      actor,
      recheck: async () => {},
      workspaceId: ws.id,
      backupId: bakId,
    });
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...reviewed,
        requestId: failingReqId,
        reloadRecoveredWorkspace: () => {
          reloadCalls += 1;
          if (reloadCalls === 1) {
            throw new Error('one-shot forced reload failure');
          }
        },
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(reloadCalls).toBe(1);
    // The restore stays committed; only the restored Workspace is fenced.
    const committed = await generationOf(ws.id);
    expect(committed?.lifecycleState).toBe('active');
    expect(committed?.activeDbGeneration).toBeGreaterThan(before?.activeDbGeneration ?? 0);
    expect(isScopeAdmitted(dataRoot, 'workspace', ws.id)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', peer.id)).toBe(true);
    expect((await generationOf(peer.id))?.lifecycleState).toBe('active');

    // A-PRT-105: the same request answers from the records without repeating the reload.
    const replay = await restoreWorkspaceWithChoice(dataRoot, {
      ...reviewed,
      requestId: failingReqId,
      reloadRecoveredWorkspace: () => {
        reloadCalls += 1;
      },
    });
    expect(replay.attemptKey).toEqual({
      workspaceId: ws.id,
      requestedBy: adminId,
      requestId: failingReqId,
      restoreOriginalKey: workspaceRestoreW7OriginalKey(ws.id, adminId, failingReqId),
      w7Revision: reviewed.confirmedChoice.targetRegistryRevision + 1,
    });
    expect(replay.attempt).toMatchObject({
      state: 'completed',
      source: { backupId: bakId },
      outcome: {
        kind: 'completed',
        toGeneration: committed?.activeDbGeneration,
        toRevision: committed?.registryRevision,
      },
    });
    expect(replay.report).toMatchObject({
      disposition: 'restored',
      nextAction: 'inspect',
      currentRevision: committed?.registryRevision,
    });
    expect(reloadCalls).toBe(1);
    expect(await generationOf(ws.id)).toMatchObject({
      lifecycleState: 'active',
      activeDbGeneration: committed?.activeDbGeneration,
      registryRevision: committed?.registryRevision,
    });
    const holds = await inspectWorkspaceCurrentHolds(dataRoot, {
      caller: admin,
      actor,
      recheck: reviewed.recheck,
      workspaceId: ws.id,
    });
    expect(holds.scopeAdmitted).toBe(false);
    expect(holds.admissionFailureCheck).toBe('recovery');
    expect(isScopeAdmitted(dataRoot, 'workspace', ws.id)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', peer.id)).toBe(true);
  });

  it('review2-n1-b3b95754f A2: reverses a lost W7 reply live under freeze and enforces monotonic restore budget before W1', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev-b3b9-a2@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Lost W7 And Budget',
    });
    const wsRoot = workspaceLiveDir(dataRoot, ws.id);
    mkdirSync(join(wsRoot, 'files'), { recursive: true });
    writeFileSync(join(wsRoot, 'files', 'note.txt'), 'backup-v1');
    const bakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    writeFileSync(join(wsRoot, 'files', 'note.txt'), 'predecessor-v2');
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId: ws.id,
      requestId: randomUUID(),
    });

    // Part 1: Lost W7 reply (W7 commits, then write throws unknown worker-stopped) ->
    // ordered inspection matches exact W7 original and reverses LIVE back to Archived gen 1!
    const client = getCoreStorageClient(dataRoot);
    const origWrite = client.write.bind(client);
    let droppedW7 = false;
    const w7Spy = vi
      .spyOn(client, 'write')
      .mockImplementation(async (target, op, payload, opts) => {
        const res = await origWrite(target, op, payload, opts);
        if (op.op === workspaceStorageOperations.ops.restoreStartCommit.op && !droppedW7) {
          droppedW7 = true;
          throw new ControlStoreWorkerError('commit-unknown', 'unknown');
        }
        return res;
      });
    try {
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...(await reviewedStorageRestore(dataRoot, {
            caller: admin,
            actor,
            recheck: async () => {},
            workspaceId: ws.id,
            backupId: bakId,
          })),
          requestId: randomUUID(),
        })
      ).rejects.toThrow();
      expect(droppedW7).toBe(true);
    } finally {
      w7Spy.mockRestore();
    }
    const regAfterLostW7 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfterLostW7.kind === 'registry' && regAfterLostW7.record?.lifecycleState).toBe(
      'archived'
    );
    expect(regAfterLostW7.kind === 'registry' && regAfterLostW7.record?.activeDbGeneration).toBe(1);
    expect(readFileSync(join(wsRoot, 'files', 'note.txt'), 'utf8')).toBe('predecessor-v2');

    // Part 2: Monotonic restore budget expiry before W1 reverses cleanly back to Archived gen 1.
    const origStage = fileWorkerClient.fileWorkerStageWorkspaceRestoreTree;
    const slowStageSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerStageWorkspaceRestoreTree')
      .mockImplementationOnce(async (req, signal) => {
        if (signal && !signal.aborted) {
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true })
          );
        }
        return origStage(req, signal);
      });
    try {
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...(await reviewedStorageRestore(dataRoot, {
            caller: admin,
            actor,
            recheck: async () => {},
            workspaceId: ws.id,
            backupId: bakId,
          })),
          requestId: randomUUID(),
          restoreBudgetMs: 30,
        })
      ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    } finally {
      slowStageSpy.mockRestore();
    }
    const regAfterBudget = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfterBudget.kind === 'registry' && regAfterBudget.record?.lifecycleState).toBe(
      'archived'
    );
    expect(regAfterBudget.kind === 'registry' && regAfterBudget.record?.activeDbGeneration).toBe(1);
    expect(readFileSync(join(wsRoot, 'files', 'note.txt'), 'utf8')).toBe('predecessor-v2');

    // review2-n1-5f8803c28 B1: an expired monotonic deadline at the forwarded W1 activation write causes W1 itself to refuse and reverse live back to Archived gen 1.
    let delayedW1 = false;
    const budgetStartNs = process.hrtime.bigint();
    const w1BudgetMs = 10_000;
    const w1DelaySpy = vi
      .spyOn(client, 'write')
      .mockImplementation(async (target, op, payload, opts) => {
        if (op.op === workspaceStorageOperations.ops.restoreActivateCommit.op && !delayedW1) {
          delayedW1 = true;
          const req = payload as {
            activate: { deadlineMonotonicNs?: string } & Record<string, unknown>;
          } & Record<string, unknown>;
          expect(req.activate.deadlineMonotonicNs).toBeDefined();
          const forwardedDeadlineNs = BigInt(req.activate.deadlineMonotonicNs!);
          expect(forwardedDeadlineNs).toBeGreaterThan(budgetStartNs);
          expect(forwardedDeadlineNs).toBeLessThanOrEqual(
            process.hrtime.bigint() + BigInt(w1BudgetMs) * 1_000_000n
          );
          return origWrite(
            target,
            op,
            {
              ...req,
              activate: {
                ...req.activate,
                deadlineMonotonicNs: (process.hrtime.bigint() - 1n).toString(),
              },
            },
            opts
          );
        }
        return origWrite(target, op, payload, opts);
      });
    try {
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...(await reviewedStorageRestore(dataRoot, {
            caller: admin,
            actor,
            recheck: async () => {},
            workspaceId: ws.id,
            backupId: bakId,
          })),
          requestId: randomUUID(),
          restoreBudgetMs: w1BudgetMs,
        })
      ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
      expect(delayedW1).toBe(true);
    } finally {
      w1DelaySpy.mockRestore();
    }
    const regAfterLateW1 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfterLateW1.kind === 'registry' && regAfterLateW1.record?.lifecycleState).toBe(
      'archived'
    );
    expect(regAfterLateW1.kind === 'registry' && regAfterLateW1.record?.activeDbGeneration).toBe(1);
    expect(readFileSync(join(wsRoot, 'files', 'note.txt'), 'utf8')).toBe('predecessor-v2');
  });

  it('review2-n1-b3b95754f A3 + B1: refuses incomplete placed inventory before W1 and reserves full DB bytes across staging', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev-b3b9-a3b1@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const actor = seedRestoreActor(dataRoot, admin);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Placed Inventory And Capacity',
    });
    const wsRoot = workspaceLiveDir(dataRoot, ws.id);
    mkdirSync(join(wsRoot, 'files'), { recursive: true });
    writeFileSync(join(wsRoot, 'files', 'shared.txt'), 'critical-user-bytes');
    const bakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    const bigPayloadPath = join(wsRoot, 'files', 'staging-capacity-payload.bin');
    writeFileSync(bigPayloadPath, Buffer.alloc(6 * 1024 * 1024, 0x5a));
    const bigBakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bigBakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    unlinkSync(bigPayloadPath);
    writeFileSync(join(wsRoot, 'files', 'shared.txt'), 'newer-predecessor-bytes');
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: admin,
      workspaceId: ws.id,
      requestId: randomUUID(),
    });

    // A3 probe 1: remove files/shared.txt right after swap (caught by file-worker final inventory check).
    const origSwap = fileWorkerClient.fileWorkerSwapWorkspaceRestoreRoots;
    const swapProbe = vi
      .spyOn(fileWorkerClient, 'fileWorkerSwapWorkspaceRestoreRoots')
      .mockImplementationOnce(async (req, signal) => {
        const res = await origSwap(req, signal);
        unlinkSync(join(wsRoot, 'files', 'shared.txt'));
        return res;
      });
    try {
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...(await reviewedStorageRestore(dataRoot, {
            caller: admin,
            actor,
            recheck: async () => {},
            workspaceId: ws.id,
            backupId: bakId,
          })),
          requestId: randomUUID(),
        })
      ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    } finally {
      swapProbe.mockRestore();
    }
    expect(readFileSync(join(wsRoot, 'files', 'shared.txt'), 'utf8')).toBe(
      'newer-predecessor-bytes'
    );
    const regAfterProbe1 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfterProbe1.kind === 'registry' && regAfterProbe1.record?.lifecycleState).toBe(
      'archived'
    );

    // review2-n1-5f8803c28 B2: W1 binds the file worker's placementProof in O(1) without walking
    // the whole inventory; mutating the proof or candidate DB right before W1 refuses and reverses live.
    const client = getCoreStorageClient(dataRoot);
    const origWrite = client.write.bind(client);
    let tamperedProofAtW1 = false;
    const w1Probe = vi
      .spyOn(client, 'write')
      .mockImplementation(async (target, op, payload, opts) => {
        if (
          op.op === workspaceStorageOperations.ops.restoreActivateCommit.op &&
          !tamperedProofAtW1
        ) {
          tamperedProofAtW1 = true;
          const req = payload as {
            caller: unknown;
            activate: { placementProof: { dbIno: string } } & Record<string, unknown>;
          };
          return origWrite(
            target,
            op,
            {
              ...req,
              activate: {
                ...req.activate,
                placementProof: {
                  ...req.activate.placementProof,
                  dbIno: '999999999999',
                },
              },
            },
            opts
          );
        }
        return origWrite(target, op, payload, opts);
      });
    try {
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...(await reviewedStorageRestore(dataRoot, {
            caller: admin,
            actor,
            recheck: async () => {},
            workspaceId: ws.id,
            backupId: bakId,
          })),
          requestId: randomUUID(),
        })
      ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
      expect(tamperedProofAtW1).toBe(true);
    } finally {
      w1Probe.mockRestore();
    }
    expect(readFileSync(join(wsRoot, 'files', 'shared.txt'), 'utf8')).toBe(
      'newer-predecessor-bytes'
    );
    const regAfterProbe2 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfterProbe2.kind === 'registry' && regAfterProbe2.record?.lifecycleState).toBe(
      'archived'
    );

    // B1: fileAdmission fits the small preservation backup and commits W7, then refuses staging when 20 MiB cannot cover both staging and publication bytes of the 6+ MiB backup.
    const backupsDir = join(dataRoot, 'server', 'backups', 'workspaces', ws.id);
    const backupsBeforeCapacity = new Set(readdirSync(backupsDir));
    const stagingTightAdmission = new FileStorageAdmission(
      dataRoot,
      () => 0n,
      () => 20n * 1024n * 1024n
    );
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...(await reviewedStorageRestore(dataRoot, {
          caller: admin,
          actor,
          recheck: async () => {},
          workspaceId: ws.id,
          backupId: bigBakId,
        })),
        requestId: randomUUID(),
        fileAdmission: stagingTightAdmission,
      })
    ).rejects.toMatchObject({ status: 507, code: 'storage_capacity_unavailable' });
    const backupsAfterCapacity = readdirSync(backupsDir).filter(
      (name) => !name.startsWith('.') && !backupsBeforeCapacity.has(name)
    );
    expect(backupsAfterCapacity.length).toBeGreaterThanOrEqual(1);
    const regAfterCapacity = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfterCapacity.kind === 'registry' && regAfterCapacity.record?.lifecycleState).toBe(
      'archived'
    );
    expect(
      regAfterCapacity.kind === 'registry' && regAfterCapacity.record?.activeDbGeneration
    ).toBe(1);
    expect(readFileSync(join(wsRoot, 'files', 'shared.txt'), 'utf8')).toBe(
      'newer-predecessor-bytes'
    );
  });

  it('review2-n1-b3b95754f B2: scopes restore originals, prior-effect checks, and day-8 replay to actor + Workspace', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminAId = allocateEntityId('usr');
    const adminBId = allocateEntityId('usr');
    seedUser(adminAId, 'rev-b3b9-b2a@example.com');
    seedUser(adminBId, 'rev-b3b9-b2b@example.com');
    const adminA = makeUserCaller(adminAId, { isDeploymentAdministrator: true });
    const adminB = makeUserCaller(adminBId, { isDeploymentAdministrator: true });
    const actorA = seedRestoreActor(dataRoot, adminA);
    const actorB = seedRestoreActor(dataRoot, adminB);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: adminA,
      requestId: randomUUID(),
      name: 'Two-Admin Restore Scope',
    });
    const ws2 = await createWorkspaceOffMain(dataRoot, {
      caller: adminA,
      requestId: randomUUID(),
      name: 'Second Workspace Restore Scope',
    });
    const bak1 = allocateEntityId('wsbak');
    const bak2 = allocateEntityId('wsbak');
    const ws2Bak = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: adminA,
      workspaceId: ws.id,
      backupId: bak1,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: adminA,
      workspaceId: ws.id,
      backupId: bak2,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: adminA,
      workspaceId: ws2.id,
      backupId: ws2Bak,
      purpose: 'backup',
      requestId: randomUUID(),
    });

    const sharedReqId = randomUUID();
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: adminA,
      workspaceId: ws.id,
      requestId: randomUUID(),
    });
    const choiceA = await reviewedStorageRestore(dataRoot, {
      caller: adminA,
      actor: actorA,
      recheck: async () => {},
      workspaceId: ws.id,
      backupId: bak1,
    });
    const { report: resA } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choiceA,
      requestId: sharedReqId,
    });
    expect(resA.disposition).toBe('restored');

    // Same Admin A restores a second Workspace with the EXACT SAME requestId -> Workspace scoping prevents collision.
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: adminA,
      workspaceId: ws2.id,
      requestId: randomUUID(),
    });
    const choiceAWs2 = await reviewedStorageRestore(dataRoot, {
      caller: adminA,
      actor: actorA,
      recheck: async () => {},
      workspaceId: ws2.id,
      backupId: ws2Bak,
    });
    const { report: resAWs2 } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choiceAWs2,
      requestId: sharedReqId,
    });
    expect(resAWs2.disposition).toBe('restored');
    const regWs2 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws2.id,
    });
    expect(regWs2.kind === 'registry' && regWs2.record?.activeDbGeneration).toBe(2);
    expect(workspaceRestoreW7OriginalKey(ws.id, adminAId, sharedReqId)).not.toBe(
      workspaceRestoreW7OriginalKey(ws2.id, adminAId, sharedReqId)
    );

    // Re-archive, then Admin B restores with the EXACT SAME caller-local requestId -> no collision!
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      caller: adminB,
      workspaceId: ws.id,
      requestId: randomUUID(),
    });
    const changedA = await reviewedStorageRestore(dataRoot, {
      caller: adminA,
      actor: actorA,
      recheck: async () => {},
      workspaceId: ws.id,
      backupId: bak2,
    });
    const choiceB = await reviewedStorageRestore(dataRoot, {
      caller: adminB,
      actor: actorB,
      recheck: async () => {},
      workspaceId: ws.id,
      backupId: bak2,
    });
    const { report: resB } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choiceB,
      requestId: sharedReqId,
    });
    expect(resB.disposition).toBe('restored');
    const regAfterB = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfterB.kind === 'registry' && regAfterB.record?.activeDbGeneration).toBe(3);

    // Changed input for Admin A conflicts; exact replay for Admin B succeeds.
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...changedA,
        requestId: sharedReqId,
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    const { report: replayB } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choiceB,
      requestId: sharedReqId,
    });
    expect(replayB.disposition).toBe('restored');

    // Day-8 expiry on ONLY Admin A's receipt refuses recovery_required for Admin A without affecting Admin B.
    await shutdownAllCoreStorageClients();
    const coreDb = openCoreDb(dataRoot);
    try {
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      const adminARequestKey = storageIdempotencyKey('workspace.restore', sharedReqId, {
        workspaceId: ws.id,
        actorId: adminAId,
      });
      coreDb.sqlite
        .prepare(
          `UPDATE idempotency_requests
           SET expires_at = ?
           WHERE request_key = ?`
        )
        .run(eightDaysAgo, adminARequestKey);
    } finally {
      coreDb.sqlite.close();
    }
    await expect(
      restoreWorkspaceWithChoice(dataRoot, {
        ...choiceA,
        requestId: sharedReqId,
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    const { report: replayBStillValid } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choiceB,
      requestId: sharedReqId,
    });
    expect(replayBStillValid.disposition).toBe('restored');
    const { report: replayAWs2StillValid } = await restoreWorkspaceWithChoice(dataRoot, {
      ...choiceAWs2,
      requestId: sharedReqId,
    });
    expect(replayAWs2StillValid.disposition).toBe('restored');
  });

  it('review2-n1-8e7dd44fa A1: refuses 1-byte same-length tampering of Artifact payloads, file-backed work bodies, and Knowledge raw sources at capture and resealed verify', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev-8e7d-a1@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Owner Digest Closure',
    });
    const wsRoot = workspaceLiveDir(dataRoot, ws.id);

    // 1. Artifact file (6 bytes): 1-byte flip keeping exact length & mode refuses capture AND resealed verify.
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    const originalPayload = Buffer.from('abc123', 'utf8');
    const payloadDigest = `sha256:${sha256Hex(originalPayload)}`;
    const scope = workspaceHistory(dataRoot, ws.id, admin);
    const imported = await withUploadedFile(
      {
        dataRoot,
        workspaceId: ws.id,
        admission,
        source: Readable.from([originalPayload]),
        byteLength: originalPayload.byteLength,
        contentDigest: payloadDigest,
      },
      (payloadPath) =>
        importArtifact(scope, {
          actor: { kind: 'user', id: adminId },
          requestId: randomUUID(),
          title: 'Six Byte File',
          mediaType: 'text/plain',
          byteLength: originalPayload.byteLength,
          contentDigest: payloadDigest,
          payloadPath,
        })
    );
    const artifactPayloadPath = join(
      wsRoot,
      'artifacts',
      imported.artifactId,
      'versions',
      String(imported.artifactVersion),
      'payload'
    );
    const origArtMode = lstatSync(artifactPayloadPath).mode & 0o777;
    chmodSync(artifactPayloadPath, 0o600);
    writeFileSync(artifactPayloadPath, 'abc124', 'utf8');
    chmodSync(artifactPayloadPath, origArtMode);

    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toThrow();
    const backupsRoot = join(dataRoot, 'server', 'backups', 'workspaces', ws.id);
    expect(existsSync(backupsRoot) ? readdirSync(backupsRoot) : []).toEqual([]);

    // Restore original Artifact bytes -> capture succeeds.
    chmodSync(artifactPayloadPath, 0o600);
    writeFileSync(artifactPayloadPath, originalPayload);
    chmodSync(artifactPayloadPath, origArtMode);

    const goodBakId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: goodBakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    // Tamper the Artifact payload INSIDE the sealed backup AND rewrite manifest.json + seal.json
    // to match the tampered file without touching the Workspace DB -> verify MUST still refuse!
    const goodBundleDir = join(backupsRoot, goodBakId);
    const bundleArtRel = `artifacts/${imported.artifactId}/versions/${imported.artifactVersion}/payload`;
    const bundleArtAbs = join(goodBundleDir, ...bundleArtRel.split('/'));
    const bundleArtMode = lstatSync(bundleArtAbs).mode & 0o777;
    chmodSync(bundleArtAbs, 0o600);
    writeFileSync(bundleArtAbs, 'abc124', 'utf8');
    chmodSync(bundleArtAbs, bundleArtMode);
    const manifestPath = join(goodBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      inventory: Array<{ path: string; sha256: string }>;
    };
    const fileEntry = manifest.inventory.find((entry) => entry.path === bundleArtRel);
    expect(fileEntry).toBeDefined();
    fileEntry!.sha256 = `sha256:${sha256Hex('abc124')}`;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const sealPath = join(goodBundleDir, WORKSPACE_BACKUP_SEAL_FILE);
    const seal = JSON.parse(readFileSync(sealPath, 'utf8')) as { manifestDigest: string };
    seal.manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
    writeFileSync(sealPath, `${JSON.stringify(seal, null, 2)}\n`, 'utf8');
    await expect(
      verifyWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: goodBakId,
      })
    ).rejects.toThrow();

    // 2. File-backed work ContentBody (>64 KiB under evidence/backend/sha256/): 1-byte flip refuses capture.
    const coreScope = workspaceHistory(dataRoot, ws.id, CORE_CALLER);
    const threadId = allocateEntityId('th');
    const now = new Date().toISOString();
    await createThread(coreScope, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: ws.id },
      name: 'Large Body Thread',
      status: 'active',
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt: now,
      updatedAt: now,
      preview: 'large body',
    } as never);
    const turnId = allocateEntityId('tu');
    await createTurn(coreScope, {
      turn: {
        id: turnId,
        owner: { kind: 'workspace', workspaceId: ws.id },
        threadId,
        triggerActor: { kind: 'user', id: adminId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'large body',
      start: true,
    });
    await recordTurn(coreScope, turnId, {
      requestId: randomUUID(),
      items: [
        {
          id: allocateEntityId('it'),
          owner: { kind: 'workspace', workspaceId: ws.id },
          threadId,
          turnId,
          type: 'user-message',
          status: 'completed',
          actor: { kind: 'user', id: adminId },
          text: 'A'.repeat(70_000),
          createdAt: now,
          completedAt: now,
        },
      ],
    });
    await endTurn(coreScope, turnId, { outcome: 'completed', completedAt: now });

    const shaDir = join(wsRoot, 'evidence', 'backend', 'sha256');
    const bodyFiles = readdirSync(shaDir);
    expect(bodyFiles.length).toBeGreaterThanOrEqual(1);
    const bodyFilePath = join(shaDir, bodyFiles[0]!);
    const origBodyBytes = readFileSync(bodyFilePath);
    const origBodyMode = lstatSync(bodyFilePath).mode & 0o777;
    const tamperedBody = Buffer.from(origBodyBytes);
    tamperedBody[tamperedBody.length - 1] = tamperedBody[tamperedBody.length - 1]! ^ 0x01;
    chmodSync(bodyFilePath, 0o600);
    writeFileSync(bodyFilePath, tamperedBody);
    chmodSync(bodyFilePath, origBodyMode);
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toThrow();
    chmodSync(bodyFilePath, 0o600);
    writeFileSync(bodyFilePath, origBodyBytes);
    chmodSync(bodyFilePath, origBodyMode);

    // 3. Knowledge managed raw source file: 1-byte flip keeping exact length & mode refuses capture.
    const kbOps = createKnowledgeOperationImplementations({
      dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const kbContext = makeAdmittedContext(adminId, true);
    await kbOps['knowledge.source.register'](
      {
        workspaceId: ws.id,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Managed Source',
        content: 'source-bytes-v1',
      },
      kbContext
    );
    const sourcesRoot = join(wsRoot, 'knowledge', 'raw', 'sources');
    const sourceDirs = readdirSync(sourcesRoot);
    expect(sourceDirs.length).toBeGreaterThanOrEqual(1);
    const sourceDirPath = join(sourcesRoot, sourceDirs[0]!);
    const rawFiles = readdirSync(sourceDirPath);
    expect(rawFiles.length).toBeGreaterThanOrEqual(1);
    const rawFilePath = join(sourceDirPath, rawFiles[0]!);
    const origRawBytes = readFileSync(rawFilePath);
    const origRawMode = lstatSync(rawFilePath).mode & 0o777;
    const tamperedRaw = Buffer.from(origRawBytes);
    tamperedRaw[tamperedRaw.length - 1] = tamperedRaw[tamperedRaw.length - 1]! ^ 0x01;
    chmodSync(rawFilePath, 0o600);
    writeFileSync(rawFilePath, tamperedRaw);
    chmodSync(rawFilePath, origRawMode);
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toThrow();
    chmodSync(rawFilePath, 0o600);
    writeFileSync(rawFilePath, origRawBytes);
    chmodSync(rawFilePath, origRawMode);

    // Once restored, capture succeeds cleanly across Artifact + large ContentBody + Knowledge source.
    const cleanBakId = allocateEntityId('wsbak');
    const captured = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: cleanBakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    expect(captured.disposition).toBe('sealed');
    const verified = await verifyWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: cleanBakId,
    });
    expect(verified.disposition).toBe('verified');
  });

  it('review2-n1-8e7dd44fa B1: refuses retry with recovery_required when an unreceipted bundle manifest requestId disagrees with its seal', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev-8e7d-b1@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Seal Mismatch Recovery Scan',
    });
    const reqId = randomUUID();
    const bak1 = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: bak1,
      purpose: 'backup',
      requestId: reqId,
    });

    // Model pre-receipt cut (delete receipt + audit) and alter manifest.json request.requestId
    // to another valid UUID WITHOUT updating seal.json.
    await shutdownAllCoreStorageClients();
    const coreDb = openCoreDb(dataRoot);
    try {
      expect(
        coreDb.sqlite
          .prepare(
            "DELETE FROM idempotency_requests WHERE command_name = 'workspace.backup-capture' AND request_id = ?"
          )
          .run(reqId).changes
      ).toBe(1);
      expect(
        coreDb.sqlite
          .prepare(
            "DELETE FROM audit_events WHERE action = 'workspace.backup-capture' AND request_id = ?"
          )
          .run(reqId).changes
      ).toBe(1);
    } finally {
      coreDb.sqlite.close();
    }
    const backupsRoot = join(dataRoot, 'server', 'backups', 'workspaces', ws.id);
    const manifestPath = join(backupsRoot, bak1, WORKSPACE_BACKUP_MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      request: { requestId: string };
    };
    manifest.request.requestId = randomUUID();
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // Verification refuses the damaged bundle.
    await expect(
      verifyWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bak1,
      })
    ).rejects.toThrow();

    // Repeating the original request with another backupId MUST fail closed with recovery_required
    // and MUST NOT publish a second backup directory.
    const bak2 = allocateEntityId('wsbak');
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: bak2,
        purpose: 'backup',
        requestId: reqId,
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(readdirSync(backupsRoot)).toEqual([bak1]);
  });

  it('review2-n1-a39ecfd4d A1: verifies retained Worker transcript, capture-raw, and AEP snapshot files against owner digests while preserving absent, failed, withheld, quarantined, and expired records', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev-a39e-a1@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Retained Evidence Closure Workspace',
    });

    const now = new Date().toISOString();
    const history = workspaceHistory(dataRoot, ws.id, CORE_CALLER);
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    await createThread(history, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: ws.id },
      name: 'Worker Transcript Thread',
      status: 'active',
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt: now,
      updatedAt: now,
      preview: 'Run worker task',
    } as never);
    await createTurn(history, {
      turn: {
        id: turnId,
        threadId,
        owner: { kind: 'workspace', workspaceId: ws.id },
        triggerActor: { kind: 'user', id: adminId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Run worker task',
      start: true,
    });
    await endTurn(history, turnId, { outcome: 'completed', completedAt: now });

    await shutdownAllCoreStorageClients();

    const wsLiveRoot = workspaceLiveDir(dataRoot, ws.id);
    const wsDbFile = workspaceGenerationPath(wsLiveRoot, ws.id, 1);

    // 1. Seed a valid redacted AEP snapshot file under runtime/launches/<launchId>/aep-snapshots/.
    const launchId = allocateEntityId('launch');
    const packageSnapshotId = `aepsnap_${turnId}_${launchId}`;
    const aepSnapshot = redactAgentEnvironmentPackageSnapshot(
      AgentEnvironmentPackageSchema.parse({
        schemaVersion: 1,
        packageId: `aepkg_${turnId}`,
        snapshotId: packageSnapshotId,
        createdAt: now,
        scope: {
          workspaceId: ws.id,
          threadId,
          turnId,
          launchId,
          triggerActor: { kind: 'user', id: adminId },
          requestId: randomUUID(),
        },
        agent: {
          agentId: 'worker-alpha',
          profileId: 'coder',
          displayName: 'Codex Worker',
          runtimeKind: 'codex',
          runtimeVersion: '0.153.4',
          profileKind: 'coder',
          instructions: [],
          capabilityRequests: ['llm'],
        },
        runtime: {
          image: {
            kind: 'reference',
            ref: 'ghcr.io/openkit/codex-worker:2026-06-16',
            pullPolicy: 'if-not-present',
          },
          binaries: [{ id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' }],
          command: {
            argv: ['openkit-worker-shim'],
            workingDirectory: '/workspace',
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          },
          process: { user: 'openkit-worker', group: 'openkit-worker', umask: '0022' },
          session: { reuse: 'never', resumeHandleRef: null },
        },
        workspace: {
          root: '/workspace',
          inputs: [],
          generatedFiles: [],
          outputs: [],
        },
        supply: { skills: [], mcpServers: [], services: [] },
        control: {
          protocol: 'openkit-worker-control-v1',
          mode: 'sandbox-integration',
          bindings: {
            capabilities: {
              pathPrefix: '/capabilities/',
              tokenRef: 'runtime://openkit/capability-token',
            },
            inference: {
              pathPrefix: '/inference/',
              tokenRef: 'runtime://openkit/inference-token',
            },
            workerControl: {
              pathPrefix: '/worker-control/',
              tokenRef: 'runtime://openkit/worker-control-token',
            },
          },
          transcript: {
            root: `/openkit/threads/${threadId}/codex/capture/${turnId}`,
            eventsPath: `/openkit/threads/${threadId}/codex/capture/${turnId}/events.jsonl`,
            itemsPath: `/openkit/threads/${threadId}/codex/capture/${turnId}/items.jsonl`,
            flush: 'line',
            import: 'turn-end',
            required: true,
          },
          channels: {
            events: 'batch',
            artifacts: 'batch',
            heartbeats: true,
            logs: 'summary-only',
          },
          events: ['worker.ready', 'turn.started', 'item.created', 'turn.completed'],
          adapter: { kind: 'openkit-worker-shim', targetRuntime: 'codex' },
        },
        capabilities: {
          protocol: 'openkit-worker-capability-v1',
          mode: 'disabled',
          routes: [],
        },
        vault: { references: [], grants: [] },
        policy: {
          snapshotId: 'worker_turn_launch_policy',
          filesystem: { default: 'deny', rules: [] },
          network: { default: 'deny', rules: [] },
          process: { default: 'deny', rules: [] },
          inference: { allowedProviderInstanceIds: ['provider_openai_default'] },
          secrets: { visibility: 'placeholder-only' },
          artifacts: { outputsMustBeDeclared: true },
        },
        llm: {
          mode: 'gateway',
          preferredLogicalModelId: 'gpt-5',
          routes: [
            {
              id: 'default-openai',
              providerInstanceId: 'provider_openai_default',
              model: 'gpt-5',
              endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
              credentialVisibility: 'placeholder',
            },
          ],
        },
        resources: {
          cpu: { maxCores: 2 },
          memory: { maxBytes: 4_294_967_296 },
          wallClock: { maxSeconds: 3600 },
        },
        observability: {
          captureCoverage: { scope: 'server', value: 'off' },
          audit: { required: true, formats: { preferred: 'ocsf-json' } },
          evidence: { collectBackendLogs: true, collectSessionFiles: true },
        },
        backend: {
          preferred: 'openshell',
          allowedKinds: ['openshell'],
          requiredCapabilities: ['container', 'transcript-sink'],
          degrade: { allowHostMode: false, allowMissingAudit: false },
        },
        extensions: {},
      })
    );
    const aepDigest = sha256Hex(JSON.stringify(aepSnapshot));
    const aepPolicyDigest = `sha256:${sha256Hex(JSON.stringify(aepSnapshot.policy))}`;
    const aepDir = join(wsLiveRoot, 'runtime', 'launches', launchId, 'aep-snapshots');
    mkdirSync(aepDir, { recursive: true });
    const aepPath = join(aepDir, `${packageSnapshotId}.json`);
    const origAepBytes = Buffer.from(
      `${JSON.stringify(
        writeRetainedV1({
          snapshotId: packageSnapshotId,
          workspaceId: ws.id,
          turnId,
          threadId,
          launchId,
          agentId: 'worker-alpha',
          packageId: `aepkg_${turnId}`,
          runtimeKind: 'codex',
          backendKind: 'openshell',
          contentDigest: aepDigest,
          snapshot: aepSnapshot,
          createdAt: now,
        }),
        null,
        2
      )}\n`,
      'utf8'
    );
    writeFileSync(aepPath, origAepBytes);

    // 2. Seed retained Worker transcript files (verified + quarantined + withheld) + capture-raw.
    const verifiedBundleId = `evb_${sha256Hex(`worker-transcript:${packageSnapshotId}`).slice(0, 24)}`;
    const eventsBytes = Buffer.from(
      '{"type":"turn.started","seq":1}\n{"type":"turn.done","seq":2}\n'
    );
    const itemsBytes = Buffer.from('{"id":"itm_1","text":"Every line of this stays."}\n');
    const eventsDigest = `sha256:${sha256Hex(eventsBytes)}`;
    const itemsDigest = `sha256:${sha256Hex(itemsBytes)}`;
    const verifiedBundleDir = join(wsLiveRoot, 'evidence', 'backend', verifiedBundleId);
    mkdirSync(verifiedBundleDir, { recursive: true });
    const liveEventsPath = join(verifiedBundleDir, 'events.jsonl');
    const liveItemsPath = join(verifiedBundleDir, 'items.jsonl');
    writeFileSync(liveEventsPath, eventsBytes);
    writeFileSync(liveItemsPath, itemsBytes);
    chmodSync(liveEventsPath, 0o444);
    chmodSync(liveItemsPath, 0o444);

    // Quarantined bundle (invalid UTF-8 bytes kept in quarantine).
    const quarantinedBundleId = `evb_${sha256Hex('worker-transcript:quarantined').slice(0, 24)}`;
    const quarantinedBytes = Buffer.from([0xff, 0x0a]);
    const quarantinedDigest = `sha256:${sha256Hex(quarantinedBytes)}`;
    const quarantinedDir = join(wsLiveRoot, 'evidence', 'backend', quarantinedBundleId);
    mkdirSync(quarantinedDir, { recursive: true });
    writeFileSync(join(quarantinedDir, 'events.jsonl'), quarantinedBytes);
    chmodSync(join(quarantinedDir, 'events.jsonl'), 0o444);

    // Withheld case: events.jsonl kept, items.jsonl withheld (listed in runtime_evidence downloadManifest, NOT in bundle or on disk).
    const withheldBundleId = `evb_${sha256Hex('worker-transcript:withheld').slice(0, 24)}`;
    const withheldEventsBytes = Buffer.from('{"type":"turn.started","seq":1}\n');
    const withheldEventsDigest = `sha256:${sha256Hex(withheldEventsBytes)}`;
    const withheldItemsDigest = `sha256:${sha256Hex('secret-token-withheld')}`;
    const withheldDir = join(wsLiveRoot, 'evidence', 'backend', withheldBundleId);
    mkdirSync(withheldDir, { recursive: true });
    writeFileSync(join(withheldDir, 'events.jsonl'), withheldEventsBytes);
    chmodSync(join(withheldDir, 'events.jsonl'), 0o444);

    // workspace-capture-raw bundle.
    const collectionId = `turn-end-${sha256Hex('capture-raw-test')}`;
    const captureBundleId = `evb_capture_${collectionId}`;
    const captureCompleteBytes = Buffer.from('capture-candidate-payload-bytes');
    const captureCompleteDigest = `sha256:${sha256Hex(captureCompleteBytes)}`;
    const captureDir = join(wsLiveRoot, 'evidence', 'backend', 'workspace-capture', collectionId);
    mkdirSync(captureDir, { recursive: true });
    const liveCaptureCompletePath = join(captureDir, 'complete');
    writeFileSync(liveCaptureCompletePath, captureCompleteBytes);
    writeFileSync(
      join(captureDir, 'collection.json'),
      JSON.stringify(
        writeRetainedV1({
          identity: { workspaceId: ws.id, collectionId },
          result: {
            outcome: 'candidate',
            sha256: captureCompleteDigest,
            byteLength: captureCompleteBytes.byteLength,
          },
        })
      ),
      'utf8'
    );

    // Expired bundle (no raw files on disk, rawEvidenceRefs = []).
    const expiredBundleId = `evb_${sha256Hex('expired-bundle').slice(0, 24)}`;

    const wsDb = new Database(wsDbFile);
    try {
      const insertBundle = wsDb.prepare(
        `INSERT INTO evidence_bundles (
           schema_version, evidence_bundle_id, workspace_id, thread_id, goal_id, turn_id,
           launch_id, backend_type, source_kind, summary, raw_evidence_refs_json,
           redacted_evidence_refs_json, content_digests_json, retention_class,
           sensitivity_class, import_status, required_features_json, created_at
         ) VALUES (1, ?, ?, ?, NULL, ?, ?, 'nanohost', ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)`
      );
      insertBundle.run(
        verifiedBundleId,
        ws.id,
        threadId,
        turnId,
        launchId,
        'worker-transcript',
        'Verified worker transcript',
        JSON.stringify([
          { kind: 'worker-transcript', ref: 'events.jsonl' },
          { kind: 'worker-transcript', ref: 'items.jsonl' },
        ]),
        JSON.stringify([eventsDigest, itemsDigest]),
        'restricted-raw',
        'restricted',
        'verified',
        JSON.stringify(['evidence.bundle.v1', 'worker.runtime-provenance.v1']),
        now
      );
      insertBundle.run(
        quarantinedBundleId,
        ws.id,
        threadId,
        turnId,
        launchId,
        'worker-transcript',
        'Quarantined worker transcript',
        JSON.stringify([{ kind: 'worker-transcript', ref: 'events.jsonl' }]),
        JSON.stringify([quarantinedDigest]),
        'restricted-raw',
        'restricted',
        'quarantined',
        JSON.stringify(['evidence.bundle.v1', 'worker.runtime-provenance.v1']),
        now
      );
      insertBundle.run(
        withheldBundleId,
        ws.id,
        threadId,
        turnId,
        launchId,
        'worker-transcript',
        'Partially kept worker transcript (items.jsonl withheld)',
        JSON.stringify([{ kind: 'worker-transcript', ref: 'events.jsonl' }]),
        JSON.stringify([withheldEventsDigest]),
        'restricted-raw',
        'restricted',
        'verified',
        JSON.stringify(['evidence.bundle.v1', 'worker.runtime-provenance.v1']),
        now
      );
      insertBundle.run(
        captureBundleId,
        ws.id,
        threadId,
        turnId,
        launchId,
        'workspace-capture-raw',
        'Original capture source',
        JSON.stringify([
          {
            kind: 'workspace-capture-raw',
            ref: `evidence/backend/workspace-capture/${collectionId}/complete`,
          },
          {
            kind: 'workspace-capture-raw',
            ref: `evidence/backend/workspace-capture/${collectionId}/collection.json`,
          },
        ]),
        JSON.stringify([captureCompleteDigest]),
        'restricted-raw',
        'restricted',
        'collected',
        JSON.stringify([]),
        now
      );
      insertBundle.run(
        expiredBundleId,
        ws.id,
        threadId,
        turnId,
        null,
        'worker-transcript',
        'Expired transcript',
        JSON.stringify([]),
        JSON.stringify([`sha256:${sha256Hex('expired transcript')}`]),
        'restricted-raw',
        'restricted',
        'expired',
        JSON.stringify([]),
        now
      );

      const insertRuntimeEvidence = wsDb.prepare(
        `INSERT INTO runtime_evidence (
           schema_version, runtime_evidence_id, workspace_id, thread_id, turn_id, goal_id,
           task_id, launch_id, backend_type, backend_version, placement, phase, summary,
           policy_digest, worker_image, sandbox_summary, capability_summary,
           upload_manifest_json, download_manifest_json, transcript_summary,
           workspace_change_summary, control_summary, outcome, exit_code, signal,
           stop_reason, error_code, error_message, redacted_stdout_summary,
           redacted_stderr_summary, evidence_bundle_ids_json, content_digests_json,
           required_features_json, created_at, started_at, completed_at, collected_at
         ) VALUES (
           1, ?, ?, ?, ?, NULL, NULL, ?, 'nanohost', NULL, 'unknown', 'transcript-collection',
           ?, ?, NULL, NULL, NULL, '[]', ?, ?, NULL, NULL, ?, NULL, NULL, NULL, ?, NULL,
           NULL, NULL, ?, ?, ?, ?, NULL, NULL, ?
         )`
      );
      // Verified transcript runtime evidence linking verifiedBundleId + AEP snapshot policyDigest.
      insertRuntimeEvidence.run(
        verifiedBundleId.replace('evb_', 'rte_'),
        ws.id,
        threadId,
        turnId,
        launchId,
        'Transcript matches live reports.',
        aepPolicyDigest,
        JSON.stringify([
          { path: 'events.jsonl', size: eventsBytes.byteLength, digest: eventsDigest },
          { path: 'items.jsonl', size: itemsBytes.byteLength, digest: itemsDigest },
        ]),
        `events.jsonl: kept. items.jsonl: kept. Package ${packageSnapshotId}.`,
        'succeeded',
        null,
        JSON.stringify([verifiedBundleId]),
        JSON.stringify([eventsDigest, itemsDigest]),
        JSON.stringify(['runtime.evidence.v1', 'worker.runtime-provenance.v1']),
        now,
        now
      );
      // Withheld transcript runtime evidence (items.jsonl withheld -> in downloadManifest, NOT on disk).
      insertRuntimeEvidence.run(
        withheldBundleId.replace('evb_', 'rte_'),
        ws.id,
        threadId,
        turnId,
        launchId,
        'items.jsonl withheld due to credential.',
        null, // The package could not be read then.
        JSON.stringify([
          {
            path: 'events.jsonl',
            size: withheldEventsBytes.byteLength,
            digest: withheldEventsDigest,
          },
          { path: 'items.jsonl', size: 21, digest: withheldItemsDigest },
        ]),
        `events.jsonl: kept. items.jsonl: arrived, not kept (contains_credential). Package ${packageSnapshotId}.`,
        'succeeded',
        null,
        JSON.stringify([withheldBundleId]),
        JSON.stringify([withheldEventsDigest, withheldItemsDigest]),
        JSON.stringify(['runtime.evidence.v1', 'worker.runtime-provenance.v1']),
        now,
        now
      );
      // Absent / failed transcript runtime evidence (0 bundles kept).
      insertRuntimeEvidence.run(
        `rte_${sha256Hex('absent-rte').slice(0, 24)}`,
        ws.id,
        threadId,
        turnId,
        launchId,
        'Worker wrote no transcript files.',
        null,
        JSON.stringify([]),
        `events.jsonl: the Worker wrote none. Package ${packageSnapshotId}.`,
        'failed',
        'worker_transcript_missing',
        JSON.stringify([]),
        JSON.stringify([]),
        JSON.stringify(['runtime.evidence.v1', 'worker.runtime-provenance.v1']),
        now,
        now
      );
    } finally {
      wsDb.close();
    }

    // Baseline: clean capture + verify MUST succeed across all retained + absent/failed/withheld/quarantined/expired records.
    const cleanBakId = allocateEntityId('wsbak');
    const cleanCapture = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: cleanBakId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    expect(cleanCapture.disposition).toBe('sealed');
    const cleanVerify = await verifyWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: cleanBakId,
    });
    expect(cleanVerify.disposition).toBe('verified');

    const backupsRoot = join(dataRoot, 'server', 'backups', 'workspaces', ws.id);

    const tamperedEvents = Buffer.from(eventsBytes);
    tamperedEvents[0] = tamperedEvents[0]! ^ 0x01;

    // Same-length 1-byte tamper INSIDE sealed backup WITH matching rewritten manifest.json + seal.json MUST STILL fail verify.
    const sealedBundleDir = join(backupsRoot, cleanBakId);
    const sealedEventsRel = `evidence/backend/${verifiedBundleId}/events.jsonl`;
    const sealedEventsPath = join(sealedBundleDir, ...sealedEventsRel.split('/'));
    const sealedManifestPath = join(sealedBundleDir, WORKSPACE_BACKUP_MANIFEST_FILE);
    const sealedSealPath = join(sealedBundleDir, WORKSPACE_BACKUP_SEAL_FILE);
    const origManifestText = readFileSync(sealedManifestPath, 'utf8');
    const origSealText = readFileSync(sealedSealPath, 'utf8');
    chmodSync(sealedEventsPath, 0o600);
    writeFileSync(sealedEventsPath, tamperedEvents);
    chmodSync(sealedEventsPath, 0o444);
    const rewrittenManifest = JSON.parse(origManifestText) as {
      inventory: Array<{ path: string; sha256: string; bytes: number }>;
    };
    const evEntry = rewrittenManifest.inventory.find((entry) => entry.path === sealedEventsRel);
    expect(evEntry).toBeDefined();
    evEntry!.sha256 = `sha256:${sha256Hex(tamperedEvents)}`;
    const rewrittenManifestText = `${JSON.stringify(rewrittenManifest, null, 2)}\n`;
    writeFileSync(sealedManifestPath, rewrittenManifestText, 'utf8');
    const rewrittenSeal = JSON.parse(origSealText) as { manifestDigest: string };
    rewrittenSeal.manifestDigest = `sha256:${sha256CanonicalJson(rewrittenManifest)}`;
    writeFileSync(sealedSealPath, `${JSON.stringify(rewrittenSeal, null, 2)}\n`, 'utf8');

    await expect(
      verifyWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: cleanBakId,
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'recovery_required',
    });

    // Restore sealed backup and confirm verify passes again.
    chmodSync(sealedEventsPath, 0o600);
    writeFileSync(sealedEventsPath, eventsBytes);
    chmodSync(sealedEventsPath, 0o444);
    writeFileSync(sealedManifestPath, origManifestText, 'utf8');
    writeFileSync(sealedSealPath, origSealText, 'utf8');
    expect(
      (
        await verifyWorkspaceBackupOffMain(dataRoot, {
          caller: admin,
          workspaceId: ws.id,
          backupId: cleanBakId,
        })
      ).disposition
    ).toBe('verified');

    // Same-length 1-byte tamper of workspace-capture-raw complete file MUST fail capture.
    const tamperedCapture = Buffer.from(captureCompleteBytes);
    tamperedCapture[0] = tamperedCapture[0]! ^ 0x01;
    writeFileSync(liveCaptureCompletePath, tamperedCapture);
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toThrow();
    writeFileSync(liveCaptureCompletePath, captureCompleteBytes);

    // Same-length 1-byte tamper of retained AEP snapshot MUST fail capture.
    const tamperedAepText = origAepBytes.toString('utf8').replace('worker-alpha', 'worker-alphb');
    expect(Buffer.byteLength(tamperedAepText, 'utf8')).toBe(origAepBytes.byteLength);
    writeFileSync(aepPath, tamperedAepText, 'utf8');
    await expect(
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestId: randomUUID(),
      })
    ).rejects.toThrow();
    writeFileSync(aepPath, origAepBytes);

    // Final capture after full restore succeeds.
    const finalBakId = allocateEntityId('wsbak');
    expect(
      (
        await captureWorkspaceBackupOffMain(dataRoot, {
          caller: admin,
          workspaceId: ws.id,
          backupId: finalBakId,
          purpose: 'backup',
          requestId: randomUUID(),
        })
      ).disposition
    ).toBe('sealed');
  });

  it('review2-n1-a39ecfd4d B1: reclaiming aborted download preparations preserves worker stream capacity without restarting the file worker', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'rev-a39e-b1@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Download Abort Capacity Workspace',
    });
    const backupId = allocateEntityId('wsbak');
    const captured = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    expect(captured.disposition).toBe('sealed');

    // Control: ordinary download returns 200 and streams valid Zstd tar archive.
    const controlRes = await downloadWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId,
    });
    expect(controlRes.status).toBe(200);
    const controlBytes = Buffer.from(await controlRes.arrayBuffer());
    expect(zstdDecompressSync(controlBytes).byteLength).toBeGreaterThan(0);

    // Sequential 64 immediately-aborted downloads (exact reviewer reproducer).
    for (let i = 0; i < 64; i += 1) {
      const controller = new AbortController();
      const pending = downloadWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId,
        signal: controller.signal,
      });
      controller.abort();
      await expect(pending).rejects.toThrow();
    }

    // Concurrent 64 immediately-aborted downloads as well.
    const concurrentControllers = Array.from({ length: 64 }, () => new AbortController());
    const concurrentPending = concurrentControllers.map((controller) =>
      downloadWorkspaceBackupOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        backupId,
        signal: controller.signal,
      })
    );
    for (const controller of concurrentControllers) controller.abort();
    const settled = await Promise.allSettled(concurrentPending);
    expect(settled.every((result) => result.status === 'rejected')).toBe(true);

    // Without restarting the file worker, the next ordinary download MUST succeed cleanly.
    const followUpRes = await downloadWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId,
    });
    expect(followUpRes.status).toBe(200);
    const followUpBytes = Buffer.from(await followUpRes.arrayBuffer());
    expect(zstdDecompressSync(followUpBytes).byteLength).toBeGreaterThan(0);
  });

  it('gaps Part 5 + review2-n1-40603bb73 A3: single-freeze fresh final deletion ignores preplaced backups, captures same-revision and post-rearchive changes, replays exact IDs, and refuses expired receipts', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'part5-a3@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    // Part A (review2-n1-40603bb73 A3): fail after final backup seals at rev R1, unarchive,
    // advance catalog rev 1 -> 2, rearchive at rev R2, resubmit SAME requestId -> fresh backup
    // captures catalog rev 2 and NEVER reuses the stale rev R1 backup.
    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Part 5 A3 Workspace',
    });
    const wsRoot = workspaceLiveDir(dataRoot, ws.id);
    const importer = seedFixtureSession(dataRoot, adminId, 'administrator');
    await importBackupSkill(dataRoot, ws.id, importer, {
      displayName: 'Skill Rev 1',
      expectedRevision: 0,
      markdown: '---\nname: skill-rev-1\ndescription: v1\n---\n# v1\n',
    });
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      requestId: randomUUID(),
      caller: admin,
      workspaceId: ws.id,
    });
    const reg1 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    const rev1 = reg1.kind === 'registry' ? reg1.record!.registryRevision : 0;

    // Preplace a valid sealed backup at the old deterministic backup ID that pre-Part-5 code derived.
    const deleteReqId = randomUUID();
    const legacyHex = sha256CanonicalJson(['workspace-delete-backup', ws.id, deleteReqId]).slice(
      0,
      32
    );
    const legacyVariant = ((Number.parseInt(legacyHex.slice(16, 18), 16) & 0x3f) | 0x80)
      .toString(16)
      .padStart(2, '0');
    const preplacedLegacyId = `wsbak_${legacyHex.slice(0, 8)}-${legacyHex.slice(8, 12)}-7${legacyHex.slice(13, 16)}-${legacyVariant}${legacyHex.slice(18, 20)}-${legacyHex.slice(20, 32)}`;
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: preplacedLegacyId,
      purpose: 'backup',
      requestId: randomUUID(),
    });

    // The first attempt ends after its final copy is sealed.
    const failOnceSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerSealWorkspaceDeletionClosure')
      .mockRejectedValueOnce(new Error('Injected failure before closure stage.'));
    await expect(
      deleteWorkspaceOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        expectedRegistryRevision: rev1,
        confirmation: `permanently-delete-workspace:${ws.id}:${rev1}`,
        requestId: deleteReqId,
      })
    ).rejects.toMatchObject({
      code: 'recovery_required',
      cause: { message: 'Injected failure before closure stage.' },
    });
    failOnceSpy.mockRestore();

    const backupsAfterFail = readdirSync(
      join(dataRoot, 'server', 'backups', 'workspaces', ws.id)
    ).filter((name) => !name.startsWith('.'));
    expect(backupsAfterFail).toContain(preplacedLegacyId);
    const rev1FinalBackupId = backupsAfterFail.find((id) => id !== preplacedLegacyId)!;
    expect(rev1FinalBackupId).toBeTruthy();

    // Capture a sealed final backup at rev1 bound to the upcoming rev2 delete request so the W8 check reaches the capturedRevision check past seal verification.
    const staleRevW8ReqId = randomUUID();
    const staleRev1FinalId = allocateEntityId('wsbak');
    const expectedRev2 = rev1 + 3;
    const staleRev1Capture = await client.withWorkspaceFreeze(ws.id, (withinFreeze) =>
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId: ws.id,
        backupId: staleRev1FinalId,
        purpose: 'final',
        requestBinding: {
          command: 'workspace.delete',
          requestId: staleRevW8ReqId,
          actorId: adminId,
          inputHash: sha256CanonicalJson({
            workspaceId: ws.id,
            expectedRegistryRevision: expectedRev2,
          }),
        },
        withinFreeze,
      })
    );
    expect(staleRev1Capture.capture?.manifestDigest).toBeTruthy();

    // Unarchive, advance catalog revision, rearchive -> rev2, AND edit a user file at rev2.
    await unarchiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: admin,
      workspaceId: ws.id,
    });
    const latestSkill = await importBackupSkill(dataRoot, ws.id, importer, {
      displayName: 'Skill Rev 2',
      expectedRevision: 1,
      markdown: '---\nname: skill-rev-2\ndescription: v2\n---\n# v2\n',
    });
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      requestId: randomUUID(),
      caller: admin,
      workspaceId: ws.id,
    });
    const reg2 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    const rev2 = reg2.kind === 'registry' ? reg2.record!.registryRevision : 0;
    expect(rev2).toBe(expectedRev2);

    // Mutate a file at the SAME archived revision rev2 before deletion.
    mkdirSync(join(wsRoot, 'files'), { recursive: true });
    writeFileSync(join(wsRoot, 'files', 'same-rev-edit.txt'), 'latest-bytes-at-rev2\n');
    const latestCatalog = await readSeededCatalog(dataRoot, ws.id, admin, latestSkill);

    // Direct W8 pointing at the stale rev1 backup with valid seal and closure MUST be refused for revision mismatch.
    const staleClosureId = `wsc_${randomUUID()}`;
    const staleClosureRecords = await client.read(
      core,
      workspaceStorageOperations.ops.deletionClosureRecords,
      { caller: CORE_CALLER, workspaceId: ws.id }
    );
    const { manifestDigest: staleClosureDigest } =
      await fileWorkerClient.fileWorkerSealWorkspaceDeletionClosure({
        dataRoot,
        workspaceId: ws.id,
        requestId: staleRevW8ReqId,
        originalOwnerUserId: reg2.kind === 'registry' ? reg2.record!.ownerUserId : adminId,
        sourceRegistryRevision: rev2,
        sourceGeneration: 1,
        closureId: staleClosureId,
        cutoffTimestamp: new Date().toISOString(),
        recoveryBackupId: staleRev1FinalId,
        recoveryBackupManifestDigest: staleRev1Capture.capture!.manifestDigest,
        core: staleClosureRecords,
      });
    await expect(
      client.withWorkspaceFreeze(ws.id, () =>
        client.write(core, workspaceStorageOperations.ops.lifecycleDeleteCommit, {
          caller: admin,
          del: {
            dataRoot,
            workspaceId: ws.id,
            expectedRegistryRevision: rev2,
            requestId: staleRevW8ReqId,
            recoveryBackupId: staleRev1FinalId,
            closureId: staleClosureId,
            recoveryBackupManifestDigest: staleRev1Capture.capture!.manifestDigest,
            closureDigest: staleClosureDigest,
            evidence: {
              kind: 'closed',
              workspaceId: ws.id,
              registryRevision: rev2,
              generation: 1,
            },
          },
        })
      )
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });

    // Newly authorized delete request at rev2 (also with a preplaced backup at its old deterministic ID)
    // allocates brand-new fresh backup + closure capturing rev2 catalog + latest file bytes.
    const freshDeleteReqId = randomUUID();
    const freshLegacyHex = sha256CanonicalJson([
      'workspace-delete-backup',
      ws.id,
      freshDeleteReqId,
    ]).slice(0, 32);
    const freshLegacyVariant = ((Number.parseInt(freshLegacyHex.slice(16, 18), 16) & 0x3f) | 0x80)
      .toString(16)
      .padStart(2, '0');
    const preplacedFreshLegacyId = `wsbak_${freshLegacyHex.slice(0, 8)}-${freshLegacyHex.slice(8, 12)}-7${freshLegacyHex.slice(13, 16)}-${freshLegacyVariant}${freshLegacyHex.slice(18, 20)}-${freshLegacyHex.slice(20, 32)}`;
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      backupId: preplacedFreshLegacyId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    // Mutate file AGAIN at the SAME archived revision rev2 after preplacedFreshLegacyId was sealed.
    writeFileSync(join(wsRoot, 'files', 'same-rev-edit.txt'), 'latest-bytes-after-preplace\n');

    const deleted = await deleteWorkspaceOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      expectedRegistryRevision: rev2,
      confirmation: `permanently-delete-workspace:${ws.id}:${rev2}`,
      requestId: freshDeleteReqId,
    });
    expect(deleted.status).toBe('deleted');
    expect(deleted.phase).toBe('cleaned');
    expect(deleted.recoveryBackupId).not.toBe(preplacedLegacyId);
    expect(deleted.recoveryBackupId).not.toBe(preplacedFreshLegacyId);
    expect(deleted.recoveryBackupId).not.toBe(rev1FinalBackupId);
    expect(existsSync(wsRoot)).toBe(false);

    const finalDir = workspaceBackupDir(dataRoot, ws.id, deleted.recoveryBackupId);
    expect(await readBackupCatalog(dataRoot, reg2, deleted.recoveryBackupId)).toEqual(
      latestCatalog
    );
    expect(readFileSync(join(finalDir, 'files', 'same-rev-edit.txt'), 'utf8')).toBe(
      'latest-bytes-after-preplace\n'
    );
    // Preplaced and earlier backups remain untouched on disk.
    expect(
      existsSync(join(dataRoot, 'server', 'backups', 'workspaces', ws.id, preplacedLegacyId))
    ).toBe(true);
    expect(
      existsSync(join(dataRoot, 'server', 'backups', 'workspaces', ws.id, preplacedFreshLegacyId))
    ).toBe(true);
    expect(
      existsSync(join(dataRoot, 'server', 'backups', 'workspaces', ws.id, rev1FinalBackupId))
    ).toBe(true);

    // Exact replay returns the exact committed IDs without taking another backup.
    const backupCountBeforeReplay = readdirSync(
      join(dataRoot, 'server', 'backups', 'workspaces', ws.id)
    ).length;
    const replayed = await deleteWorkspaceOffMain(dataRoot, {
      caller: admin,
      workspaceId: ws.id,
      expectedRegistryRevision: rev2,
      confirmation: `permanently-delete-workspace:${ws.id}:${rev2}`,
      requestId: freshDeleteReqId,
    });
    expect(replayed).toEqual(deleted);
    expect(readdirSync(join(dataRoot, 'server', 'backups', 'workspaces', ws.id)).length).toBe(
      backupCountBeforeReplay
    );

    // Expired receipt on freshDeleteReqId refuses 409 recovery_required.
    await shutdownAllCoreStorageClients();
    const coreDb = openCoreDb(dataRoot);
    try {
      const key = storageIdempotencyKey('workspace.delete', freshDeleteReqId, {
        workspaceId: ws.id,
        actorId: adminId,
      });
      coreDb.sqlite
        .prepare('UPDATE idempotency_requests SET expires_at = ? WHERE request_key = ?')
        .run('2020-01-01T00:00:00.000Z', key);
    } finally {
      coreDb.sqlite.close();
    }
    await expect(
      deleteWorkspaceOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        expectedRegistryRevision: rev2,
        confirmation: `permanently-delete-workspace:${ws.id}:${rev2}`,
        requestId: freshDeleteReqId,
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
  });

  it('gaps Part 5 + 93062c5e2 B1: enforces whileFrozen and low-space admission refusal, and holds a deleted row without a terminal original', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'part5-safety@example.com');
    const admin = makeUserCaller(adminId, { isDeploymentAdministrator: true });
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Part 5 Safety Workspace',
    });
    const wsRoot = workspaceLiveDir(dataRoot, ws.id);
    await archiveWorkspaceOffMain(dataRoot, {
      modelRole: null,
      requestId: randomUUID(),
      caller: admin,
      workspaceId: ws.id,
    });
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    const rev = reg.kind === 'registry' ? reg.record!.registryRevision : 0;

    // 1. W8 outside a freeze is refused even when the final backup and closure are valid.
    const unfrozenReqId = randomUUID();
    const unfrozenBackupId = allocateEntityId('wsbak');
    const unfrozenClosureId = `wsc_${randomUUID()}`;
    const unfrozenBackup = await client.withWorkspaceFreeze(ws.id, (withinFreeze) =>
      captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId: ws.id,
        backupId: unfrozenBackupId,
        purpose: 'final',
        requestBinding: {
          command: 'workspace.delete',
          requestId: unfrozenReqId,
          actorId: adminId,
          inputHash: sha256CanonicalJson({
            workspaceId: ws.id,
            expectedRegistryRevision: rev,
          }),
        },
        withinFreeze,
      })
    );
    const unfrozenClosureRecords = await client.read(
      core,
      workspaceStorageOperations.ops.deletionClosureRecords,
      { caller: CORE_CALLER, workspaceId: ws.id }
    );
    const { manifestDigest: unfrozenClosureDigest } =
      await fileWorkerClient.fileWorkerSealWorkspaceDeletionClosure({
        dataRoot,
        workspaceId: ws.id,
        requestId: unfrozenReqId,
        originalOwnerUserId: reg.kind === 'registry' ? reg.record!.ownerUserId : adminId,
        sourceRegistryRevision: rev,
        sourceGeneration: 1,
        closureId: unfrozenClosureId,
        cutoffTimestamp: new Date().toISOString(),
        recoveryBackupId: unfrozenBackupId,
        recoveryBackupManifestDigest: unfrozenBackup.capture!.manifestDigest,
        core: unfrozenClosureRecords,
      });
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleDeleteCommit, {
        caller: admin,
        del: {
          dataRoot,
          workspaceId: ws.id,
          expectedRegistryRevision: rev,
          requestId: unfrozenReqId,
          recoveryBackupId: unfrozenBackupId,
          closureId: unfrozenClosureId,
          recoveryBackupManifestDigest: unfrozenBackup.capture!.manifestDigest,
          closureDigest: unfrozenClosureDigest,
          evidence: { kind: 'closed', workspaceId: ws.id, registryRevision: rev, generation: 1 },
        },
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });

    // 3. Low-space fileAdmission refuses deletion BEFORE sealing or committing W8, keeping live root intact.
    const tinyAdmission = new FileStorageAdmission(
      dataRoot,
      () => 0n,
      () => 64n
    );
    await expect(
      deleteWorkspaceOffMain(dataRoot, {
        caller: admin,
        workspaceId: ws.id,
        expectedRegistryRevision: rev,
        confirmation: `permanently-delete-workspace:${ws.id}:${rev}`,
        requestId: randomUUID(),
        fileAdmission: tinyAdmission,
      })
    ).rejects.toMatchObject({ status: 507, code: 'storage_capacity_unavailable' });
    expect(existsSync(wsRoot)).toBe(true);
    const stillArchived = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(stillArchived.kind === 'registry' && stillArchived.record?.lifecycleState).toBe(
      'archived'
    );

    // 5. Deleted row with NO terminal W8/W3 original in lifecycle_original_commits is held, never swept.
    const orphanWs = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Orphan Deleted Hold',
    });
    const orphanRoot = workspaceLiveDir(dataRoot, orphanWs.id);
    await shutdownAllCoreStorageClients();
    const coreDb = openCoreDb(dataRoot);
    try {
      coreDb.sqlite
        .prepare(
          `UPDATE workspace_registry
           SET status = 'deleted', lifecycle_state = 'deleted', active_db_generation = NULL
           WHERE workspace_id = ?`
        )
        .run(orphanWs.id);
    } finally {
      coreDb.sqlite.close();
    }
    await recoverWorkspaceLifecyclesOffMain(dataRoot);
    expect(existsSync(orphanRoot)).toBe(true);
  });
});
