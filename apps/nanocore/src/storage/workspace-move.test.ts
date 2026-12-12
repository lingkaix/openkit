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
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  acceptPlacementTestInvite,
  admitPlacementTestMember,
  createPlacementTestAccount,
  createPlacementTestInvite,
  readMembershipLocationRows,
} from '../test-support/workspace-membership-location.js';
import { getWorkspaceInvitation, getWorkspaceMember } from '../workspace-sharing.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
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
import {
  runWorkspaceRecoveryCli,
  type WorkspaceRecoveryCliReport,
} from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import { readRecoveryExecution } from './workspace-recovery-journal.js';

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
    if (
      table === 'workspace_members' &&
      !db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table)
    ) {
      return [];
    }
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
async function fixture(withSourceInvite = false) {
  const root = mkdtempSync(join(tmpdir(), 'd0-move-'));
  roots.push(root);
  const sourceRoot = join(root, 'source');
  const store = await createDemoStore({ dataRoot: sourceRoot });
  const sourceCore = openCoreDb(sourceRoot);
  const sourceOwner = ensureLocalUser(sourceCore);
  const memberAccount = withSourceInvite ? createPlacementTestAccount(sourceCore) : undefined;
  const sourceMember = memberAccount?.userId ?? account(sourceCore);
  recordWorkspaceOwnerMembership({ coreDb: sourceCore, workspaceId, ownerUserId: sourceOwner });
  const now = new Date().toISOString();
  let sourceInvite: ReturnType<typeof createPlacementTestInvite> | undefined;
  if (memberAccount) {
    const membership = createPlacementTestInvite(
      sourceCore,
      workspaceId,
      sourceOwner,
      memberAccount.email
    );
    expect(acceptPlacementTestInvite(sourceCore, membership)).toMatchObject({ kind: 'accepted' });
    sourceInvite = createPlacementTestInvite(
      sourceCore,
      workspaceId,
      sourceOwner,
      createPlacementTestAccount(sourceCore).email
    );
  } else {
    admitPlacementTestMember(sourceCore, workspaceId, sourceMember, new Date(now));
  }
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
  if (sourceInvite) createPlacementTestAccount(target, sourceInvite.inviteeUserId);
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
    sourceInvite,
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

/**
 * P04: MOVE seeds target members in the candidate generation through the Storage Worker
 * (`workspace-restore.ts` -> `seedMovedWorkspaceMembershipInDb`). A real SQLite trigger in that
 * candidate makes the seed fail inside the actual Worker transaction.
 */
function refuseCandidateMemberSeed() {
  const client = getControlStoreWorkerClient();
  const post = client.coreSharing.bind(client);
  const candidates = new Set<string>();
  const spy = vi.spyOn(client, 'coreSharing').mockImplementation(async (database, input) => {
    const command = input as { command: string; candidateDbPath?: string };
    if (command.command === 'workspace.membership.seed-move' && command.candidateDbPath) {
      candidates.add(command.candidateDbPath);
      const db = new Database(command.candidateDbPath, { fileMustExist: true });
      try {
        db.exec(`CREATE TRIGGER IF NOT EXISTS d0_refuse_members BEFORE INSERT ON workspace_members
        WHEN NEW.workspace_id='${workspaceId}' BEGIN SELECT RAISE(ABORT,'D0_MEMBER_SEED_FAULT'); END`);
      } finally {
        db.close();
      }
    }
    return post(database, input);
  });
  return {
    seeds: () => [...candidates],
    release() {
      spy.mockRestore();
      for (const path of candidates) {
        if (!existsSync(path)) continue;
        const db = new Database(path, { fileMustExist: true });
        try {
          db.exec('DROP TRIGGER IF EXISTS d0_refuse_members');
        } finally {
          db.close();
        }
      }
    },
  };
}

describe('D0-2 identity-preserving MOVE target admission', () => {
  it('P04/W1: MOVE admits only mapped target accounts, never a source invitation', async () => {
    const f = await fixture(true);
    const invite = f.sourceInvite!;
    const source = inventoryRegularFiles(f.bundleRoot);
    await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({ disposition: 'imported' });
    const target = openCoreDb(f.dataRoot);
    try {
      // The same canonical ID and email exist on the target, but were never mapped.
      expect(getWorkspaceMember(target, workspaceId, invite.inviteeUserId)).toBeNull();
      expect(getWorkspaceInvitation(target, invite.invitationId)).toBeNull();
      const selected = workspaceDbPath(f.dataRoot, workspaceId);
      expect(
        readMembershipLocationRows(selected, 'workspace_members')
          ?.map((row) => ({
            id: row.user_id,
            status: row.status,
            invitation: row.invitation_id,
          }))
          .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      ).toEqual(
        [f.targetOwner, f.targetMember]
          .sort()
          .map((id) => ({ id, status: 'active', invitation: null }))
      );
      expect(readMembershipLocationRows(selected, 'workspace_invitations')).toEqual([]);
      expect(
        readMembershipLocationRows(
          join(f.bundleRoot, 'db/workspace.sqlite'),
          'workspace_invitations'
        )
      ).toContainEqual(
        expect.objectContaining({ invitation_id: invite.invitationId, status: 'pending' })
      );
      expect(inventoryRegularFiles(f.bundleRoot)).toEqual(source);
    } finally {
      target.sqlite.close();
    }
  }, 120_000);

  it('W3 preserves pre-existing target files and reaps only the failed MOVE candidate', async () => {
    const f = await fixture();
    const targetRoot = join(f.dataRoot, 'workspaces', workspaceId);
    const targetDb = join(targetRoot, 'db', `ws_${workspaceId}.gen_1.sqlite`);
    mkdirSync(dirname(targetDb), { recursive: true });
    mkdirSync(join(f.dataRoot, 'server', 'backups'), { recursive: true });
    writeFileSync(targetDb, 'pre-existing database');
    const keep = join(targetRoot, 'keep');
    writeFileSync(keep, 'pre-existing file');

    await refuses(f, 'candidate-conflict');

    expect(readFileSync(targetDb, 'utf8')).toBe('pre-existing database');
    expect(readFileSync(keep, 'utf8')).toBe('pre-existing file');
    expect(readdirSync(targetRoot).sort()).toEqual(['db', 'keep']);
    expect(readdirSync(join(f.dataRoot, 'server', 'backups'))).toEqual([]);
    await refuses(f, 'candidate-conflict');
  });

  it('W1 creates a fresh MOVE staging parent and replays the original imported result', async () => {
    const f = await fixture();
    expect(existsSync(join(f.dataRoot, 'server', 'backups'))).toBe(false);

    const first = await runCli(f.argv, () => {}, f);
    expect(first).toMatchObject({ command: 'move-in', disposition: 'imported', workspaceId });
    await expect(runCli(f.argv, () => {}, f)).resolves.toEqual(first);
  });

  it('W1 publishes the rebound MOVE candidate and refuses a changed mapping on replay', async () => {
    const f = await fixture();
    await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({ disposition: 'imported' });

    const threads = rows(workspaceDbPath(f.dataRoot, workspaceId), 'control_threads') as {
      id: string;
      record_json: string;
    }[];
    const mapped = threads.find((thread) => thread.id === f.mappedThread.id)!;
    expect(JSON.parse(mapped.record_json)).toMatchObject({ privateOwnerUserId: f.targetMember });
    await refuses(f, 'request-conflict', f.argv.slice(0, -2));
  });

  it('does not register a MOVE target if the staging parent is not a directory', async () => {
    const f = await fixture();
    const stagingParent = join(f.dataRoot, 'server', 'backups');
    writeFileSync(stagingParent, 'existing file');

    await refuses(f, 'recovery-required');
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([]);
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
      const workspaceDirs = () =>
        readdirSync(join(f.dataRoot, 'workspaces'))
          .filter((name) => name.startsWith('ws_'))
          .sort();
      const beforeDirs = workspaceDirs();
      expect(beforeDirs).toEqual([workspaceId]);
      await refuses(f, 'identity-collision');
      expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(before);
      expect(workspaceDirs()).toEqual(beforeDirs);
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

  /** Frozen W3: a failed import into an absent target commits terminal Deleted under the original key. */
  function expectMoveW3(f: Awaited<ReturnType<typeof fixture>>, seeds: readonly string[]) {
    expect(
      rows(coreDbPath(f.dataRoot), 'workspace_registry').map((row) => {
        const r = row as Record<string, unknown>;
        return [r.workspace_id, r.lifecycle_state, r.active_db_generation];
      })
    ).toEqual([[workspaceId, 'deleted', null]]);
    expect(
      rows(coreDbPath(f.dataRoot), 'idempotency_requests')
        .map((row) => row as Record<string, unknown>)
        .filter((row) => row.command_name === 'workspace.backup-restore')
        .map((row) => [row.request_id, JSON.parse(String(row.response_json))])
    ).toEqual([[f.requestId, { refusal: 'recovery-required' }]]);
    expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(false);
    expect(seeds.length).toBe(1);
    expect(seeds.filter((path) => existsSync(path))).toEqual([]);
  }

  it('WM 438–441: a failed candidate member seed refuses publication and replays on the original key', async () => {
    const f = await fixture();
    const fault = refuseCandidateMemberSeed();
    await refuses(f, 'recovery-required');
    fault.release();
    expectMoveW3(f, fault.seeds());
    const select = [
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--request-id',
      f.requestId,
    ];
    // The exact request replays its committed refusal; finish cannot publish the reaped candidate.
    await refuses(f, 'recovery-required');
    await refuses(f, 'recovery-required', ['finish', ...select]);
    expectMoveW3(f, fault.seeds());
  }, 120_000);

  it('WM 441: after W3 neither abandon nor a later finish or fresh request can publish', async () => {
    const f = await fixture();
    const fault = refuseCandidateMemberSeed();
    await refuses(f, 'recovery-required');
    fault.release();
    const select = [
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--request-id',
      f.requestId,
    ];
    await refuses(f, 'recovery-required', ['abandon', ...select]);
    await refuses(f, 'recovery-required', ['finish', ...select]);
    await refuses(f, 'recovery-required', ['inspect', ...select]);
    // Deleted is terminal: the identity cannot be reused by a new request.
    await refuses(
      f,
      'identity-collision',
      f.argv.map((value) => (value === f.requestId ? randomUUID() : value))
    );
    expectMoveW3(f, fault.seeds());
  }, 120_000);
});
