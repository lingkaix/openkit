// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { FileAdmissionError, FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { inventoryRegularFiles, writeHotDataRootBackup } from './data-root-backup.js';
import { type CoreDb, openCoreDb } from './db.js';
import { coreDbPath, readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { WORKSPACE_BACKUP_DATABASE_FORMATS } from './workspace-backup.js';
import {
  parseWorkspaceBackupManifest,
  withVerifiedWorkspaceBackupBundle,
} from './workspace-backup-bundle.js';
import { moveOutWorkspace } from './workspace-move.js';
import {
  runWorkspaceRecoveryCli,
  type WorkspaceRecoveryCliReport,
} from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import { readRecoveryExecution } from './workspace-recovery-journal.js';
import { admitWorkspaceBackup } from './workspace-restore.js';

const workspaceId = DEMO_WORKSPACE_ID;
const release = { releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) };
const roots: string[] = [];
// Same production function, with the coordinator's optional release-path dependency contract.
const runCli: (
  argv: readonly string[],
  write?: (line: string) => void,
  deps?: { releaseIdentityPath?: string }
) => Promise<WorkspaceRecoveryCliReport> = runWorkspaceRecoveryCli;
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Hashes fixture-owned bytes independently of the bundle parser. */
function sha(bytes: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Reads retained rows without creating or migrating an absent authority. */
function rows(path: string, table: string): unknown[] {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
  } finally {
    db.close();
  }
}

/** Copies a stopped owner's actual files, preserving required modes and omitting empty directories. */
function copyInventory(source: string, target: string, sourceDatabase: string, relative = '') {
  const result: { path: string; bytes: number; sha256: string; mode: number }[] = [];
  for (const name of readdirSync(join(source, relative)).sort()) {
    const path = relative ? `${relative}/${name}` : name;
    if (/^(indexes|logs|projections)(\/|$)/.test(path)) continue;
    const from = join(source, path);
    const stat = statSync(from);
    if (stat.isDirectory()) result.push(...copyInventory(source, target, sourceDatabase, path));
    else {
      expect(stat.isFile()).toBe(true);
      const entryPath = from === sourceDatabase ? 'db/workspace.sqlite' : path;
      const to = join(target, entryPath);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      copyFileSync(from, to);
      chmodSync(to, stat.mode & 0o777);
      const bytes = readFileSync(to);
      result.push({
        path: entryPath,
        bytes: bytes.length,
        sha256: sha(bytes),
        mode: stat.mode & 0o777,
      });
    }
  }
  return result;
}

/** Seeds an ordinary active account in the same canonical table used by identity fixtures. */
function account(db: CoreDb) {
  const id = allocateEntityId('usr');
  db.sqlite
    .prepare(`INSERT INTO users (id, kind, display_name, email, email_verified, created_at, updated_at, status)
    VALUES (?, 'human', 'MOVE fixture', ?, 0, ?, ?, 'active')`)
    .run(id, `${id}@example.invalid`, Date.now(), Date.now());
  return id;
}

/** Seals actual source snapshots independently of the D0 capture or move-out implementation. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'd0-move-'));
  roots.push(root);
  const sourceRoot = join(root, 'source');
  const store = await createDemoStore({ dataRoot: sourceRoot });
  const sourceCore = openCoreDb(sourceRoot);
  const sourceOwner = ensureLocalUser(sourceCore);
  const sourceMember = account(sourceCore);
  recordWorkspaceOwnerMembership({ coreDb: sourceCore, workspaceId, ownerUserId: sourceOwner });
  const now = new Date().toISOString();
  sourceCore.sqlite
    .prepare(`INSERT INTO workspace_members
    (workspace_id,user_id,status,invitation_id,joined_at,removed_at,revision,created_at,updated_at)
    VALUES (?,?,'active',NULL,?,NULL,1,?,?)`)
    .run(workspaceId, sourceMember, now, now, now);
  await openAdmittedTestNanoHost(sourceCore);
  sourceCore.sqlite.close();
  const mappedThread = await store.createThread(
    workspaceId,
    'Explicitly mapped private history',
    undefined,
    'conversation',
    { visibility: 'private', privateOwnerUserId: sourceMember }
  );
  const unmappedThread = await store.createThread(
    workspaceId,
    'Unmapped private history',
    undefined,
    'conversation',
    { visibility: 'private', privateOwnerUserId: sourceOwner }
  );
  await shutdownControlStoreWorkerClient();
  const sourceDeploymentId = readDataRootLayoutMarker(sourceRoot).deploymentId;
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: sourceRoot,
    scope: { kind: 'workspace', workspaceId },
  });
  const parent = join(root, 'parent');
  await writeHotDataRootBackup({
    dataRoot: sourceRoot,
    backupRoot: parent,
    backupId: allocateEntityId('drb'),
    sourceDeploymentId,
    startedAt: now,
    completedAt: now,
  });
  const bundleRoot = join(root, 'bundle');
  mkdirSync(bundleRoot, { mode: 0o700 });
  const inventory = copyInventory(
    join(parent, 'workspaces', workspaceId),
    bundleRoot,
    workspaceDbPath(parent, workspaceId)
  );
  const sourceDb = new Database(workspaceDbPath(sourceRoot, workspaceId), {
    readonly: true,
    fileMustExist: true,
  });
  let capturedRevision: number;
  try {
    capturedRevision = sourceDb
      .prepare('SELECT revision FROM control_workspaces WHERE id=?')
      .pluck()
      .get(workspaceId) as number;
  } finally {
    sourceDb.close();
  }
  const manifest = parseWorkspaceBackupManifest({
    format: 'openkit-workspace-backup',
    version: 1,
    purpose: 'move',
    backupId: allocateEntityId('wsbak'),
    workspaceId,
    sourceDeploymentId,
    knowledgeBaseIds: [knowledgeBaseId],
    capturedRevision,
    priorMoves: [],
    release: { version: release.releaseTag, buildId: release.sourceCommit },
    requiredFeatures: [],
    databaseFormats: [
      {
        path: 'db/workspace.sqlite',
        markers: { 'drizzle.workspace': WORKSPACE_BACKUP_DATABASE_FORMATS['drizzle.workspace']! },
      },
    ],
    capture: { startedAt: now, completedAt: now, consistency: 'quiescent' },
    inventory,
    inventoryDigest: sha(JSON.stringify(inventory)),
    coverage: {
      includedAuthorities: ['workspace-control', 'workspace-content', 'knowledge'],
      snapshotRoots: ['db', 'knowledge', 'evidence', 'config'],
      omittedProjections: ['indexes', 'logs', 'projections'],
      omittedVolumes: [],
      externalDependencies: [],
    },
    accounts: {
      ownerId: sourceOwner,
      memberIds: [sourceOwner, sourceMember],
      privateAudienceRefs: [sourceOwner, sourceMember],
    },
  });
  const raw = JSON.stringify(manifest);
  writeFileSync(join(bundleRoot, 'manifest.json'), raw, { mode: 0o600 });
  writeFileSync(
    join(bundleRoot, 'seal.json'),
    JSON.stringify({
      format: 'openkit-workspace-backup-seal',
      version: 1,
      backupId: manifest.backupId,
      purpose: 'move',
      manifestDigest: sha(raw),
    }),
    { mode: 0o600 }
  );
  const releaseIdentityPath = join(root, 'release-identity.json');
  writeFileSync(releaseIdentityPath, JSON.stringify(release), { mode: 0o600 });
  mkdirSync(join(root, 'staging'));
  await withVerifiedWorkspaceBackupBundle(
    {
      bundleRoot,
      stagingParent: join(root, 'staging'),
      admission: new FileStorageAdmission(root, () => 0n),
      expectedRelease: manifest.release,
      supportedDatabaseFormats: WORKSPACE_BACKUP_DATABASE_FORMATS,
    },
    async (verified) => {
      expect(verified.manifest).toEqual(manifest);
    }
  );
  const dataRoot = join(root, 'target');
  const target = openCoreDb(dataRoot);
  applyMigrations(target);
  ensureLocalUser(target);
  const targetOwner = account(target);
  const targetMember = account(target);
  await openAdmittedTestNanoHost(target);
  await shutdownControlStoreWorkerClient();
  target.sqlite.close();
  const requestId = randomUUID();
  const argv = [
    'move-in',
    '--data-root',
    dataRoot,
    '--bundle-root',
    bundleRoot,
    '--request-id',
    requestId,
    '--target-owner-id',
    targetOwner,
    '--member-map',
    `${sourceMember}=${targetMember}`,
  ];
  return {
    root,
    sourceRoot,
    dataRoot,
    sourceOwner,
    sourceMember,
    targetOwner,
    targetMember,
    mappedThread,
    unmappedThread,
    knowledgeBaseId,
    bundleRoot,
    manifest,
    manifestDigest: sha(raw),
    requestId,
    releaseIdentityPath,
    argv,
  };
}

/** Retains one real prepared MOVE before any whole-tree placement. */
async function heldMoveFixture() {
  const f = await fixture();
  let placed = false;
  await expect(
    admitWorkspaceBackup(
      {
        command: 'move-in',
        dataRoot: f.dataRoot,
        bundleRoot: f.bundleRoot,
        requestId: f.requestId,
        targetOwnerId: f.targetOwner,
        memberMappings: [{ sourceAccountId: f.sourceMember, targetAccountId: f.targetMember }],
        expectedRelease: f.manifest.release,
      },
      {
        atBoundary(boundary) {
          if (boundary !== 'after-target-rename') return;
          placed = true;
        },
      }
    )
  ).rejects.toMatchObject({
    code: 'recovery-required',
    message: expect.stringContaining('openkit-restore workspace abandon'),
  });
  expect(placed).toBe(false);
  return f;
}

/** Exact public refusal, with no untrusted text or success line. */
async function refuses(f: Awaited<ReturnType<typeof fixture>>, code: string, argv = f.argv) {
  const output: string[] = [];
  const error: unknown = await runCli(argv, (line) => output.push(line), f).catch(
    (value: unknown) => value
  );
  expect(error).toBeInstanceOf(WorkspaceRecoveryError);
  expect((error as WorkspaceRecoveryError).code).toBe(code);
  expect(output).toEqual([]);
  expect(String(error)).not.toContain(f.root);
}

/** A real SQLite trigger makes member registration fail inside the actual Core transaction. */
function refuseMemberCommit(dataRoot: string) {
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    db.exec(`CREATE TRIGGER d0_refuse_members BEFORE INSERT ON workspace_members
    WHEN NEW.workspace_id='${workspaceId}' BEGIN SELECT RAISE(ABORT,'D0_MEMBER_COMMIT_FAULT'); END`);
  } finally {
    db.close();
  }
}

describe('D0-2 identity-preserving MOVE target admission', () => {
  it('uses the source server.fileReserveBytes before stopped MOVE verification', async () => {
    const f = await fixture();
    mkdirSync(join(f.sourceRoot, 'config'), { recursive: true });
    writeFileSync(
      join(f.sourceRoot, 'config/server.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        server: { fileReserveBytes: 2_000_000_000 },
      })
    );
    // Source MOVE needs a prepared local capture, without a transferable seal yet.
    rmSync(join(f.bundleRoot, 'seal.json'));
    const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
    const original = fs.statfsSync;
    const capacity = vi.spyOn(fs, 'statfsSync').mockImplementation((path, options) => ({
      ...original(path, options as { bigint: true }),
      bavail: 1_500_000_000n,
      bsize: 1n,
    }));
    syncBuiltinESMExports();
    const reserve = FileStorageAdmission.prototype.reserve;
    let capacityRefused = false;
    const observe = vi
      .spyOn(FileStorageAdmission.prototype, 'reserve')
      .mockImplementation(function (this: FileStorageAdmission, ...args) {
        try {
          return reserve.apply(this, args);
        } catch (error) {
          if (error instanceof FileAdmissionError && error.code === 'storage_capacity_unavailable')
            capacityRefused = true;
          throw error;
        }
      });
    const before = rows(coreDbPath(f.sourceRoot), 'control_executions');
    try {
      await expect(
        moveOutWorkspace({
          dataRoot: f.sourceRoot,
          workspaceId,
          backupId: f.manifest.backupId,
          bundleRoot: f.bundleRoot,
          expectedRevision: f.manifest.capturedRevision,
          expectedRelease: f.manifest.release,
        })
      ).rejects.toMatchObject({ code: 'capacity-exceeded' });
      expect(capacityRefused).toBe(true);
      expect(rows(coreDbPath(f.sourceRoot), 'control_executions')).toEqual(before);
    } finally {
      observe.mockRestore();
      capacity.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('uses the target server.fileReserveBytes for stopped MOVE admission', async () => {
    const f = await fixture();
    mkdirSync(join(f.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(f.dataRoot, 'config/server.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        server: { fileReserveBytes: 2_000_000_000 },
      })
    );
    const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
    const original = fs.statfsSync;
    const capacity = vi.spyOn(fs, 'statfsSync').mockImplementation((path, options) => ({
      ...original(path, options as { bigint: true }),
      bavail: 1_500_000_000n,
      bsize: 1n,
    }));
    syncBuiltinESMExports();
    try {
      await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
        code: 'capacity-exceeded',
      });
      expect(existsSync(workspaceDbPath(f.dataRoot, workspaceId))).toBe(false);
    } finally {
      capacity.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('holds an exact mapped MOVE candidate without publishing the legacy whole tree', async () => {
    const f = await fixture();
    const output: string[] = [];
    const source = inventoryRegularFiles(f.bundleRoot);
    const refuse = () => runCli(f.argv, (line) => output.push(line), f);
    await expect(refuse()).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('openkit-restore workspace abandon'),
    });
    expect(output).toEqual([]);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual([]);
    expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);

    const core = openCoreDb(f.dataRoot);
    let candidate: string;
    try {
      const owned = readRecoveryExecution(core, f.requestId);
      expect(owned).toMatchObject({
        state: 'prepared',
        proof: {
          input: {
            targetOwnerId: f.targetOwner,
            memberMappings: [{ sourceAccountId: f.sourceMember, targetAccountId: f.targetMember }],
          },
          capture: {
            backupId: f.manifest.backupId,
            manifestDigest: f.manifestDigest,
            sourceDeploymentId: f.manifest.sourceDeploymentId,
            knowledgeBaseIds: [f.knowledgeBaseId],
          },
        },
      });
      candidate = owned!.candidate_ref;
    } finally {
      core.sqlite.close();
    }
    // Inspect the exact sealed bytes without creating SQLite sidecars in the owned proof.
    const observedPath = join(f.root, 'prepared-move-observation.sqlite');
    writeFileSync(observedPath, readFileSync(join(candidate, 'db', 'workspace.sqlite')));
    const db = new Database(observedPath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const content = (table: 'control_workspaces' | 'control_threads', id: string) =>
        JSON.parse(
          String(db.prepare(`SELECT record_json FROM ${table} WHERE id = ?`).pluck().get(id))
        );
      expect(content('control_workspaces', workspaceId)).toMatchObject({
        id: workspaceId,
        importedFrom: {
          sourceWorkspaceId: workspaceId,
          sourceDeploymentId: f.manifest.sourceDeploymentId,
          manifestDigest: f.manifestDigest,
        },
      });
      expect(content('control_threads', f.mappedThread.id)).toMatchObject({
        visibility: 'private',
        privateOwnerUserId: f.targetMember,
      });
      expect(content('control_threads', f.unmappedThread.id)).toMatchObject({
        visibility: 'private',
        privateOwnerUserId: f.sourceOwner,
      });
    } finally {
      db.close();
    }
    expect(
      readDefaultKnowledgeBaseId({
        dataRoot: dirname(dirname(candidate)),
        scope: { kind: 'workspace', workspaceId },
      })
    ).toBe(f.knowledgeBaseId);
    const select = [
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--request-id',
      f.requestId,
    ];
    await refuses(f, 'recovery-required', ['finish', ...select]);
    await expect(runCli(['abandon', ...select], () => {}, f)).resolves.toMatchObject({
      disposition: 'abandoned',
      selection: { kind: 'admission', requestId: f.requestId },
    });
    expect(inventoryRegularFiles(f.bundleRoot)).toEqual(source);
    expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual([]);
  }, 120_000);

  it.each([
    'absent owner',
    'inactive owner',
    'inactive member',
    'unknown source member',
    'duplicate source map',
  ] as const)(
    'WM 419–421: %s refuses mapping-refused without target registration',
    async (fault) => {
      const f = await fixture();
      let argv = f.argv;
      const core = openCoreDb(f.dataRoot);
      try {
        if (fault === 'absent owner')
          argv = argv.map((value) => (value === f.targetOwner ? allocateEntityId('usr') : value));
        if (fault === 'inactive owner' || fault === 'inactive member') {
          core.sqlite.transaction(() =>
            disableCanonicalUser(core, fault === 'inactive owner' ? f.targetOwner : f.targetMember)
          )();
        }
        if (fault === 'unknown source member')
          argv = [
            ...argv.slice(0, -2),
            '--member-map',
            `${allocateEntityId('usr')}=${f.targetMember}`,
          ];
        if (fault === 'duplicate source map')
          argv = [...argv, '--member-map', `${f.sourceMember}=${f.targetOwner}`];
      } finally {
        core.sqlite.close();
      }
      const members = rows(coreDbPath(f.dataRoot), 'workspace_members');
      await refuses(f, 'mapping-refused', argv);
      expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
      expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual(members);
      expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
    },
    120_000
  );

  it.each(['registry', 'unregistered final directory'] as const)(
    'WM 405, 435, 441: unrelated %s collision refuses identity-collision without reminting',
    async (collision) => {
      const f = await fixture();
      if (collision === 'registry') {
        const core = openCoreDb(f.dataRoot);
        recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: f.targetOwner });
        core.sqlite.close();
      } else {
        cpSync(
          join(f.sourceRoot, 'workspaces', workspaceId),
          join(f.dataRoot, 'workspaces', workspaceId),
          { recursive: true }
        );
      }
      const before = rows(coreDbPath(f.dataRoot), 'workspace_registry');
      await refuses(f, 'identity-collision');
      expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(before);
      expect(
        readdirSync(join(f.dataRoot, 'workspaces')).filter((name) => name.startsWith('ws_'))
      ).toEqual(collision === 'registry' ? [] : [workspaceId]);
    },
    120_000
  );

  it('WM 434–435: an exact held MOVE retry leaves the candidate private after mapping revocation', async () => {
    const f = await fixture();
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('openkit-restore workspace abandon'),
    });
    const core = openCoreDb(f.dataRoot);
    const prepared = readRecoveryExecution(core, f.requestId);
    expect(prepared).toMatchObject({ state: 'prepared' });
    const candidate = inventoryRegularFiles(prepared!.candidate_ref);
    core.sqlite.transaction(() => disableCanonicalUser(core, f.targetMember))();
    try {
      writeFileSync(join(f.bundleRoot, 'seal.json'), 'AFTER-PREPARE-DAMAGE');
      await refuses(f, 'mapping-refused');
      expect(readRecoveryExecution(core, f.requestId)).toEqual(prepared);
      expect(inventoryRegularFiles(prepared!.candidate_ref)).toEqual(candidate);
      expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
      expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual([]);
      expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
    } finally {
      core.sqlite.close();
    }
  }, 120_000);

  it('WM 434–435: changed owner under a held MOVE request refuses request-conflict', async () => {
    const f = await fixture();
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('openkit-restore workspace abandon'),
    });
    await refuses(
      f,
      'request-conflict',
      f.argv.map((value) => (value === f.targetOwner ? f.targetMember : value))
    );
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual([]);
  }, 120_000);

  it('WM 438–441: deferred MOVE never reaches member registration, even on exact finish', async () => {
    const f = await fixture();
    refuseMemberCommit(f.dataRoot);
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('openkit-restore workspace abandon'),
    });
    const registry = () => rows(coreDbPath(f.dataRoot), 'workspace_registry');
    const members = () => rows(coreDbPath(f.dataRoot), 'workspace_members');
    expect(registry()).toEqual([]);
    expect(members()).toEqual([]);
    const select = [
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--request-id',
      f.requestId,
    ];
    await expect(runCli(['inspect', ...select], () => {}, f)).resolves.toMatchObject({
      command: 'inspect',
      disposition: 'quarantined',
      workspaceId,
      selection: { kind: 'admission', requestId: f.requestId },
      nextAction: 'abandon',
    });
    const core = new Database(coreDbPath(f.dataRoot), { fileMustExist: true });
    try {
      core.exec('DROP TRIGGER d0_refuse_members');
    } finally {
      core.close();
    }
    await expect(runCli(['finish', ...select], () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('openkit-restore workspace abandon'),
    });
    expect(registry()).toEqual([]);
    expect(members()).toEqual([]);
    expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
  }, 120_000);

  it('preserves the complete prepared MOVE tuple across exact finish refusal', async () => {
    const f = await heldMoveFixture();
    const corePath = coreDbPath(f.dataRoot);
    const tuple = () =>
      Object.fromEntries(
        [
          'control_executions',
          'control_execution_steps',
          'workspace_registry',
          'workspace_members',
          'audit_events',
        ].map((table) => [table, rows(corePath, table)])
      );
    const core = openCoreDb(f.dataRoot);
    try {
      const admission = readRecoveryExecution(core, f.requestId)!;
      expect(admission).toMatchObject({ state: 'prepared' });
      const candidate = inventoryRegularFiles(admission.candidate_ref);
      const sealed = inventoryRegularFiles(f.bundleRoot);
      const before = tuple();
      expect(before.workspace_registry).toEqual([]);
      expect(before.workspace_members).toEqual([]);
      const select = [
        '--data-root',
        f.dataRoot,
        '--workspace-id',
        workspaceId,
        '--request-id',
        f.requestId,
      ];
      const finish = () => runCli(['finish', ...select], () => {}, f);
      await expect(finish()).rejects.toMatchObject({
        code: 'recovery-required',
        message: expect.stringContaining('openkit-restore workspace abandon'),
      });
      await expect(finish()).rejects.toMatchObject({ code: 'recovery-required' });
      expect(tuple()).toEqual(before);
      expect(inventoryRegularFiles(admission.candidate_ref)).toEqual(candidate);
      expect(inventoryRegularFiles(f.bundleRoot)).toEqual(sealed);
      expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
    } finally {
      core.sqlite.close();
    }
  }, 120_000);

  it.each(['owner', 'member'] as const)(
    'refuses the selected MOVE when its mapped %s is disabled before exact finish',
    async (accountKind) => {
      const f = await heldMoveFixture();
      const core = openCoreDb(f.dataRoot);
      const writer = getControlStoreWorkerClient();
      const registration = vi.spyOn(writer, 'recoveryTargetRegistration');
      try {
        const admission = readRecoveryExecution(core, f.requestId)!;
        expect(admission).toMatchObject({ state: 'prepared' });
        const before = inventoryRegularFiles(admission.candidate_ref);
        core.sqlite
          .transaction(() =>
            disableCanonicalUser(core, accountKind === 'owner' ? f.targetOwner : f.targetMember)
          )
          .immediate();
        await refuses(f, 'mapping-refused', [
          'finish',
          '--data-root',
          f.dataRoot,
          '--workspace-id',
          workspaceId,
          '--request-id',
          f.requestId,
        ]);
        expect(registration).not.toHaveBeenCalled();
        expect(readRecoveryExecution(core, f.requestId)).toEqual(admission);
        expect(inventoryRegularFiles(admission.candidate_ref)).toEqual(before);
        expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
        expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual([]);
        expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
      } finally {
        registration.mockRestore();
        core.sqlite.close();
      }
    },
    120_000
  );

  it('WM 441: abandon closes an owned unregistered candidate before a later finish can publish', async () => {
    const f = await fixture();
    refuseMemberCommit(f.dataRoot);
    await refuses(f, 'recovery-required');
    const select = [
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--request-id',
      f.requestId,
    ];
    await expect(runCli(['abandon', ...select], () => {}, f)).resolves.toMatchObject({
      command: 'abandon',
      disposition: 'abandoned',
      workspaceId,
      nextAction: 'none',
    });
    await refuses(f, 'request-conflict', ['finish', ...select]);
    await expect(runCli(['inspect', ...select], () => {}, f)).resolves.toMatchObject({
      disposition: 'abandoned',
      selection: { kind: 'admission', requestId: f.requestId },
    });
    expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual([]);
  }, 120_000);
});
