import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress } from 'node:zlib';
import { compareCodeUnits, DeploymentIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  WorkspaceBackupIdSchema,
  type WorkspaceSnapshotReport,
  WorkspaceSnapshotReportSchema,
} from '@openkit/protocol/retained';
import { syncCanonicalDirectory, syncCanonicalTree } from '@openkit/storage';
import { z } from 'zod';
import { invalidateWorkspaceMembershipSnapshot } from './auth/identity-port.js';
import { OperationError } from './operation-error.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import {
  readDataRootLayoutMarker,
  resolveDataRootPath,
  workspaceGenerationPath,
} from './storage/fs-layout.js';
import {
  isProvenSqliteSidecarPath,
  isSqliteDatabasePath,
  LIGHT_APP_DB_BASENAME,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  removeUnpublishedWorkspaceGeneration,
} from './storage/migrate.js';
import { CORE_CALLER, type StorageCaller } from './storage/storage-caller.js';
import { workspaceArchiveHeader } from './storage/workspace-archive.js';
import { coreTarget, workspaceTarget } from './storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import {
  cleanupWorkspaceRestoreStagingIfPresent,
  PORTABLE_WORKSPACE_SUBDIRS,
  restorePredecessorDirPath,
  restoreStageDirPath,
  rollbackWorkspaceRestoreFilesIfPresent,
  throwWorkspaceError,
  withWorkspaceMembershipGate,
} from './workspace-provisioning.js';

const DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const InventoryEntrySchema = z.strictObject({
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: DigestSchema,
  mode: z.number().int().nonnegative(),
});

const BackupManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  sourceDeploymentId: DeploymentIdSchema,
  purpose: z.enum(['backup', 'move']),
  capturedRevision: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  inventory: z.array(InventoryEntrySchema),
});

const BackupSealSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  manifestDigest: DigestSchema,
  sealedAt: z.iso.datetime(),
});

type BackupManifest = z.infer<typeof BackupManifestSchema>;

const dataRootPublisherGates = new Map<string, Promise<void>>();

/**
 * Serializes Data Root hot backups against Workspace backup/restore/lifecycle publishers so
 * `backup.create` (RG-TA-10) observes a clean quiescent filesystem & database boundary.
 */
export async function pauseDataRootWorkspacePublishers(dataRoot: string): Promise<() => void> {
  const key = resolveDataRootPath(dataRoot);
  const previous = dataRootPublisherGates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  dataRootPublisherGates.set(key, chained);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (dataRootPublisherGates.get(key) === chained) {
      dataRootPublisherGates.delete(key);
    }
  };
}

/** Runs one Workspace backup/restore publisher while participating in the Data Root pause gate. */
export async function withWorkspacePublisherGate<T>(
  dataRoot: string,
  workspaceId: string,
  fn: () => Promise<T>
): Promise<T> {
  const releaseGlobal = await pauseDataRootWorkspacePublishers(dataRoot);
  try {
    return await withWorkspaceMembershipGate(dataRoot, workspaceId, fn);
  } finally {
    releaseGlobal();
  }
}

function requireAdministratorCaller(caller: StorageCaller): void {
  if (caller.kind !== 'core' && !caller.isDeploymentAdministrator) {
    throw new OperationError(
      'deployment_admin_required',
      'Current deployment administrator authority is required.',
      403
    );
  }
}

function workspaceBackupParentDir(dataRoot: string, workspaceId: string): string {
  return resolveDataRootPath(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
}

function workspaceBackupBundleDir(dataRoot: string, workspaceId: string, backupId: string): string {
  return join(workspaceBackupParentDir(dataRoot, workspaceId), backupId);
}

function toPosixPath(relPath: string): string {
  return relPath.split(sep).join('/');
}

async function sha256File(filePath: string): Promise<{
  readonly bytes: number;
  readonly sha256: string;
  readonly mode: number;
}> {
  const meta = await lstat(filePath);
  if (!meta.isFile() || meta.isSymbolicLink()) {
    throw new OperationError(
      'workspace_backup_invalid',
      'Backup tree contains an unsupported entry.',
      400
    );
  }
  const bytes = await readFile(filePath);
  const hash = createHash('sha256').update(bytes).digest('hex');
  return {
    bytes: bytes.byteLength,
    sha256: `sha256:${hash}`,
    mode: meta.mode & 0o777,
  };
}

async function walkRegularFiles(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const meta = await lstat(fullPath);
      if (meta.isSymbolicLink()) {
        throw new OperationError(
          'workspace_backup_invalid',
          'Backup tree contains an unsupported link.',
          400
        );
      }
      if (meta.isDirectory()) {
        await visit(fullPath);
      } else if (meta.isFile()) {
        results.push(toPosixPath(relative(root, fullPath)));
      }
    }
  };
  await visit(root);
  return results.sort(compareCodeUnits);
}

export async function listLightAppIdsInWorkspace(workspaceRoot: string): Promise<string[]> {
  const lightAppsRoot = join(workspaceRoot, 'light-apps');
  if (!existsSync(lightAppsRoot)) return [];
  const entries = await readdir(lightAppsRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareCodeUnits);
}

export async function withWorkspaceAndAppHolds<T>(
  dataRoot: string,
  workspaceId: string,
  appIds: readonly string[],
  workspaceHoldOptions: {
    readonly closeAndCheckpoint: true;
    readonly preserveSelection?: true;
    readonly nextGeneration?: number;
    readonly selectNextGeneration?: () => number | null | undefined;
  },
  fn: () => Promise<T>
): Promise<T> {
  const client = getCoreStorageClient(dataRoot);
  const appHoldOptions = { closeAndCheckpoint: true, preserveSelection: true } as const;
  return client.withDatabaseHold(
    `workspace:${workspaceId}`,
    async () => {
      const nest = (index: number): Promise<T> => {
        if (index >= appIds.length) return fn();
        return client.withDatabaseHold(
          `app:${workspaceId}:${appIds[index]!}`,
          () => nest(index + 1),
          appHoldOptions
        );
      };
      return nest(0);
    },
    workspaceHoldOptions
  );
}

function buildSnapshotReport(input: {
  readonly command: WorkspaceSnapshotReport['command'];
  readonly disposition: WorkspaceSnapshotReport['disposition'];
  readonly manifest: BackupManifest;
  readonly manifestDigest: string;
  readonly currentRevision?: number | undefined;
  readonly interruptedTurnIds?: readonly string[] | undefined;
}): WorkspaceSnapshotReport {
  const totalBytes = input.manifest.inventory.reduce((sum, entry) => sum + entry.bytes, 0);
  return WorkspaceSnapshotReportSchema.parse({
    command: input.command,
    disposition: input.disposition,
    workspaceId: input.manifest.workspaceId,
    ...(input.currentRevision !== undefined ? { currentRevision: input.currentRevision } : {}),
    capture: {
      workspaceId: input.manifest.workspaceId,
      backupId: input.manifest.backupId,
      sourceDeploymentId: input.manifest.sourceDeploymentId,
      knowledgeBaseIds: [],
      capturedRevision: input.manifest.capturedRevision,
      manifestDigest: input.manifestDigest,
      fileCount: input.manifest.inventory.length,
      totalBytes,
      coverage: {
        includedAuthorities: ['workspace-db', 'workspace-files'],
        snapshotRoots: [...PORTABLE_WORKSPACE_SUBDIRS, 'db'],
        omittedProjections: ['indexes', 'logs', 'projections'],
        omittedVolumes: [],
        externalDependencies: [],
      },
      source: { kind: 'live-workspace' },
      interruptedTurnIds: [...(input.interruptedTurnIds ?? [])],
      unknownEffectTurnIds: [],
    },
    droppedSourceMemberIds: [],
    restrictedRecovery: false,
    nextAction: 'none',
  });
}

async function verifySealedBundleAt(
  dataRoot: string,
  workspaceId: string,
  backupId: string
): Promise<{
  readonly bundleDir: string;
  readonly manifest: BackupManifest;
  readonly manifestDigest: string;
}> {
  const bundleDir = workspaceBackupBundleDir(dataRoot, workspaceId, backupId);
  const manifestPath = join(bundleDir, 'manifest.json');
  const sealPath = join(bundleDir, 'seal.json');
  if (!existsSync(manifestPath) || !existsSync(sealPath)) {
    throw new OperationError('not_found', 'Workspace backup was not found.', 404);
  }
  let manifest: BackupManifest;
  let seal: z.infer<typeof BackupSealSchema>;
  try {
    manifest = BackupManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
    seal = BackupSealSchema.parse(JSON.parse(await readFile(sealPath, 'utf8')));
  } catch (error) {
    throw new OperationError('invalid_request', 'Workspace backup metadata is invalid.', 400, {
      cause: error,
    });
  }
  const expectedDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
  if (
    manifest.workspaceId !== workspaceId ||
    manifest.backupId !== backupId ||
    manifest.sourceDeploymentId !== expectedDeploymentId ||
    seal.workspaceId !== workspaceId ||
    seal.backupId !== backupId ||
    seal.manifestDigest !== manifestDigest
  ) {
    throw new OperationError(
      'invalid_request',
      'Workspace backup seal does not match manifest.',
      400
    );
  }
  const actualFiles = (await walkRegularFiles(bundleDir)).filter(
    (entry) => entry !== 'manifest.json' && entry !== 'seal.json'
  );
  const expectedMap = new Map(manifest.inventory.map((entry) => [entry.path, entry]));
  if (actualFiles.length !== expectedMap.size) {
    throw new OperationError(
      'invalid_request',
      'Workspace backup files do not match manifest inventory.',
      400
    );
  }
  for (const actual of actualFiles) {
    if (!expectedMap.has(actual)) {
      throw new OperationError('invalid_request', 'Workspace backup contains unlisted files.', 400);
    }
  }
  const client = getCoreStorageClient(dataRoot);
  const core = coreTarget(dataRoot);
  for (const entry of manifest.inventory) {
    const filePath = join(bundleDir, entry.path);
    if (!existsSync(filePath)) {
      throw new OperationError(
        'invalid_request',
        'Workspace backup is missing an inventoried file.',
        400
      );
    }
    const observed = await sha256File(filePath);
    if (observed.bytes !== entry.bytes || observed.sha256 !== entry.sha256) {
      throw new OperationError(
        'invalid_request',
        'Workspace backup file failed integrity verification.',
        400
      );
    }
    if (entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH) {
      await client.write(core, workspaceStorageOperations.ops.backupSnapshotWorkerStage, {
        caller: CORE_CALLER,
        task: { kind: 'verify', sqlitePath: filePath, expectedScope: 'workspace' },
      });
    } else if (
      entry.path.startsWith('light-apps/') &&
      entry.path.endsWith(`/${LIGHT_APP_DB_BASENAME}`)
    ) {
      await client.write(core, workspaceStorageOperations.ops.backupSnapshotWorkerStage, {
        caller: CORE_CALLER,
        task: { kind: 'verify', sqlitePath: filePath, expectedScope: 'app' },
      });
    }
  }
  return { bundleDir, manifest, manifestDigest };
}

/** Captures a sealed, verified portable backup of one Workspace off-Main (`workspace.backup-capture`). */
export async function captureWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly purpose: 'backup' | 'move';
    readonly alreadyGated?: boolean | undefined;
  }
): Promise<WorkspaceSnapshotReport> {
  requireAdministratorCaller(input.caller);
  const execute = async (): Promise<WorkspaceSnapshotReport> => {
    try {
      const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
        kind: 'registry',
        workspaceId: input.workspaceId,
      });
      if (
        reg.kind !== 'registry' ||
        !reg.record ||
        reg.record.lifecycleState === 'deleted' ||
        reg.record.activeDbGeneration === null
      ) {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace state does not permit backup capture.',
          409
        );
      }
      const finalBundleDir = workspaceBackupBundleDir(dataRoot, input.workspaceId, input.backupId);
      if (existsSync(finalBundleDir)) {
        const verified = await verifySealedBundleAt(dataRoot, input.workspaceId, input.backupId);
        return buildSnapshotReport({
          command: 'capture',
          disposition: 'sealed',
          manifest: verified.manifest,
          manifestDigest: verified.manifestDigest,
          currentRevision: reg.record.registryRevision,
        });
      }

      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', input.workspaceId);
      const sourceDbPath = workspaceGenerationPath(
        workspaceRoot,
        input.workspaceId,
        reg.record.activeDbGeneration
      );
      const backupParent = workspaceBackupParentDir(dataRoot, input.workspaceId);
      await mkdir(backupParent, { recursive: true });
      const stageDir = await mkdtemp(join(backupParent, 'workspace-capture-'));
      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);

      try {
        const appIds = await listLightAppIdsInWorkspace(workspaceRoot);
        await withWorkspaceAndAppHolds(
          dataRoot,
          input.workspaceId,
          appIds,
          { closeAndCheckpoint: true, preserveSelection: true },
          async () => {
            const destDbPath = join(stageDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH);
            await client.write(core, workspaceStorageOperations.ops.backupSnapshotWorkerStage, {
              caller: CORE_CALLER,
              task: {
                kind: 'snapshot',
                sourcePath: sourceDbPath,
                destinationPath: destDbPath,
                scrubVault: true,
              },
            });

            for (const subdir of PORTABLE_WORKSPACE_SUBDIRS) {
              const srcSubdir = join(workspaceRoot, subdir);
              if (!existsSync(srcSubdir)) continue;
              const relFiles = await walkRegularFiles(srcSubdir);
              const knownLightAppDbFiles =
                subdir === 'light-apps'
                  ? new Set(
                      relFiles.filter(
                        (relFile) =>
                          relFile.endsWith(`/${LIGHT_APP_DB_BASENAME}`) &&
                          !relFile.includes('/snapshots/')
                      )
                    )
                  : new Set<string>();
              for (const relFile of relFiles) {
                if (isProvenSqliteSidecarPath(relFile, knownLightAppDbFiles)) continue;
                const fullRel = `${subdir}/${relFile}`;
                const srcFile = join(srcSubdir, relFile);
                const dstFile = join(stageDir, fullRel);
                await mkdir(dirname(dstFile), { recursive: true });
                if (knownLightAppDbFiles.has(relFile)) {
                  await client.write(
                    core,
                    workspaceStorageOperations.ops.backupSnapshotWorkerStage,
                    {
                      caller: CORE_CALLER,
                      task: {
                        kind: 'snapshot',
                        sourcePath: srcFile,
                        destinationPath: dstFile,
                        scrubVault: false,
                      },
                    }
                  );
                } else {
                  await copyFile(srcFile, dstFile);
                }
              }
            }
          }
        );

        const stagedFiles = await walkRegularFiles(stageDir);
        const inventory: Array<z.infer<typeof InventoryEntrySchema>> = [];
        for (const relPath of stagedFiles) {
          const info = await sha256File(join(stageDir, relPath));
          inventory.push({
            path: relPath,
            bytes: info.bytes,
            sha256: info.sha256,
            mode: info.mode,
          });
        }
        const nowIso = new Date().toISOString();
        const manifest: BackupManifest = BackupManifestSchema.parse({
          schemaVersion: 1,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
          sourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
          purpose: input.purpose,
          capturedRevision: reg.record.registryRevision,
          createdAt: nowIso,
          inventory,
        });
        const manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
        const seal = BackupSealSchema.parse({
          schemaVersion: 1,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
          manifestDigest,
          sealedAt: nowIso,
        });
        await writeFile(join(stageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
        await writeFile(join(stageDir, 'seal.json'), `${JSON.stringify(seal, null, 2)}\n`);
        syncCanonicalTree(stageDir);
        await rename(stageDir, finalBundleDir);
        syncCanonicalDirectory(backupParent);

        return buildSnapshotReport({
          command: 'capture',
          disposition: 'sealed',
          manifest,
          manifestDigest,
          currentRevision: reg.record.registryRevision,
        });
      } catch (error) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      throwWorkspaceError(error);
    }
  };
  return input.alreadyGated
    ? execute()
    : withWorkspacePublisherGate(dataRoot, input.workspaceId, execute);
}

/** Verifies an existing local sealed Workspace backup bundle (`workspace.backup-verify`). */
export async function verifyWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
  }
): Promise<WorkspaceSnapshotReport> {
  requireAdministratorCaller(input.caller);
  try {
    const verified = await verifySealedBundleAt(dataRoot, input.workspaceId, input.backupId);
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: input.workspaceId,
    });
    return buildSnapshotReport({
      command: 'verify',
      disposition: 'verified',
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      ...(reg.kind === 'registry' && reg.record
        ? { currentRevision: reg.record.registryRevision }
        : {}),
    });
  } catch (error) {
    throwWorkspaceError(error);
  }
}

/** Streams a verified sealed Workspace backup bundle as Zstd tar (`workspace.backup-download`). */
export async function downloadWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<Response> {
  requireAdministratorCaller(input.caller);
  try {
    const verified = await verifySealedBundleAt(dataRoot, input.workspaceId, input.backupId);
    const { bundleDir, manifest } = verified;
    const chunks = async function* (): AsyncGenerator<Buffer> {
      for (const metaPath of ['manifest.json', 'seal.json']) {
        const bytes = await readFile(join(bundleDir, metaPath));
        yield workspaceArchiveHeader(metaPath, 'file', bytes.byteLength, 0o600);
        yield bytes;
        if (bytes.byteLength % 512 !== 0) {
          yield Buffer.alloc(512 - (bytes.byteLength % 512));
        }
      }
      for (const entry of manifest.inventory) {
        const bytes = await readFile(join(bundleDir, entry.path));
        yield workspaceArchiveHeader(entry.path, 'file', bytes.byteLength, entry.mode);
        yield bytes;
        if (bytes.byteLength % 512 !== 0) {
          yield Buffer.alloc(512 - (bytes.byteLength % 512));
        }
      }
      yield Buffer.alloc(1024);
    };
    const archive = Readable.from(chunks(), { objectMode: false, highWaterMark: 65536 });
    const compressed = createZstdCompress();
    void pipeline(archive, compressed, { ...(input.signal ? { signal: input.signal } : {}) }).catch(
      () => undefined
    );
    return new Response(Readable.toWeb(compressed) as ReadableStream, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    throwWorkspaceError(error);
  }
}

/**
 * Restores an Archived Workspace into a fresh database generation from its verified local backup
 * (`workspace.backup-restore`): reconciles live membership (A-POL-35), pauses restored schedules
 * (A-STO-22), restores portable files including Light Apps (RG-TA-5), and commits W7 -> W1 atomically.
 */
export async function restoreWorkspaceBackupOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly requestId: string;
    readonly acknowledgeLostSafety: boolean;
  }
): Promise<WorkspaceSnapshotReport> {
  requireAdministratorCaller(input.caller);
  if (!input.acknowledgeLostSafety) {
    throw new OperationError(
      'invalid_request',
      'Workspace restore requires explicit acknowledgement of lost post-backup changes.',
      400
    );
  }
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      if (input.caller.kind !== 'user') {
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403
        );
      }
      const restoreCaller = input.caller;
      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);

      // review-n1-694f1fa66 B2: consult the restore receipt BEFORE checking Archived or entering W7
      // so exact repeats succeed while Active or after re-archive, and mismatched repeats refuse 409.
      const existingReceipt = await client.read(
        core,
        workspaceStorageOperations.ops.restoreReceiptRead,
        {
          caller: restoreCaller,
          query: {
            workspaceId: input.workspaceId,
            backupId: input.backupId,
            requestId: input.requestId,
          },
        }
      );
      if (existingReceipt.status === 'conflict') {
        throw new OperationError(
          'idempotency_key_conflict',
          'The requestId was already used for different command input.',
          409
        );
      }
      if (existingReceipt.status === 'match') {
        const verified = await verifySealedBundleAt(dataRoot, input.workspaceId, input.backupId);
        return buildSnapshotReport({
          command: 'restore',
          disposition: 'restored',
          manifest: verified.manifest,
          manifestDigest: verified.manifestDigest,
          currentRevision: existingReceipt.record.registryRevision,
          interruptedTurnIds: existingReceipt.interruptedTurnIds,
        });
      }

      const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
        kind: 'registry',
        workspaceId: input.workspaceId,
      });
      if (reg.kind !== 'registry' || !reg.record) {
        throw new OperationError('not_found', 'Workspace not found.', 404);
      }
      if (reg.record.lifecycleState !== 'archived') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace must be archived before restore.',
          409
        );
      }

      // Verify the entire backup BEFORE entering W7 so damaged backups leave the Workspace untouched.
      const verified = await verifySealedBundleAt(dataRoot, input.workspaceId, input.backupId);
      const currentTarget = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });

      // review-n1-694f1fa66 A4: refuse restore when predecessor holds an active legal hold (RG-A3).
      const holds = await client.read(
        currentTarget,
        workspaceStorageOperations.ops.deletionHoldCheck,
        { workspaceId: input.workspaceId, caller: CORE_CALLER }
      );
      if (holds.holdRecordIds.length > 0) {
        throw new OperationError(
          'workspace_deletion_blocked',
          'Workspace restore is blocked by active legal holds.',
          409,
          { details: { holdRecordIds: holds.holdRecordIds } }
        );
      }

      // Capture current live membership and invitation authority before replacing generation (A-POL-26/35).
      const currentMembers = await client.read(
        currentTarget,
        workspaceStorageOperations.ops.memberRowsRead,
        { workspaceId: input.workspaceId, caller: restoreCaller }
      );
      const currentInvitations = await client.read(
        currentTarget,
        workspaceStorageOperations.ops.invitationRowsRead,
        { workspaceId: input.workspaceId, caller: restoreCaller }
      );

      // Transition W7: Archived -> Restoring.
      const restoring = await client.write(
        core,
        workspaceStorageOperations.ops.restoreStartCommit,
        {
          caller: restoreCaller,
          start: {
            dataRoot,
            workspaceId: input.workspaceId,
            expectedRegistryRevision: reg.record.registryRevision,
            requestId: input.requestId,
          },
        }
      );
      const restoringRecord = restoring.value;
      const previousGeneration = restoringRecord.activeDbGeneration;
      if (previousGeneration === null) {
        throw new OperationError(
          'recovery_required',
          'Archived Workspace has no predecessor generation.',
          500
        );
      }
      const nextGeneration = previousGeneration + 1;
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', input.workspaceId);
      const nextGenPath = workspaceGenerationPath(workspaceRoot, input.workspaceId, nextGeneration);
      const stageRoot = restoreStageDirPath(workspaceRoot, nextGeneration);
      const predecessorRoot = restorePredecessorDirPath(workspaceRoot, previousGeneration);

      try {
        // Stage fresh generation off-Main with reconciled invitations/members, paused schedules,
        // and interrupted captured Turns (A3, B1).
        const stagedDb = await client.write(
          core,
          workspaceStorageOperations.ops.backupSnapshotWorkerStage,
          {
            caller: CORE_CALLER,
            task: {
              kind: 'stage-restore',
              sourcePortablePath: join(verified.bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH),
              targetGenPath: nextGenPath,
              bundleDir: verified.bundleDir,
              workspaceId: input.workspaceId,
              currentMembers,
              currentInvitations,
              pauseAutomations: true,
            },
          }
        );

        // review-n1-694f1fa66 A1: stage all portable files off to a sibling directory BEFORE
        // touching live subdirectories so any staging error leaves the predecessor untouched.
        await rm(stageRoot, { recursive: true, force: true });
        await mkdir(stageRoot, { recursive: true });
        for (const entry of verified.manifest.inventory) {
          if (entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH) continue;
          const srcFile = join(verified.bundleDir, entry.path);
          const dstFile = join(stageRoot, entry.path);
          await mkdir(dirname(dstFile), { recursive: true });
          await copyFile(srcFile, dstFile);
          if (isSqliteDatabasePath(entry.path)) {
            await chmod(dstFile, 0o600);
          }
        }
        syncCanonicalTree(stageRoot);

        // Hold existing Workspace + Light App DB handles before swapping files & publishing W1.
        // Announce `nextGeneration` ONLY via `selectNextGeneration` AFTER W1 commits so a failed
        // restore never poisons the worker's selected generation floor (review-n1-694f1fa66 A1).
        const existingAppIds = await listLightAppIdsInWorkspace(workspaceRoot);
        const restoredAppIds = await listLightAppIdsInWorkspace(verified.bundleDir);
        const allAppIds = [...new Set([...existingAppIds, ...restoredAppIds])].sort(
          compareCodeUnits
        );

        const activated = await withWorkspaceAndAppHolds(
          dataRoot,
          input.workspaceId,
          allAppIds,
          { closeAndCheckpoint: true, selectNextGeneration: () => nextGeneration },
          async () => {
            await rm(predecessorRoot, { recursive: true, force: true });
            await mkdir(predecessorRoot, { recursive: true });
            try {
              for (const subdir of PORTABLE_WORKSPACE_SUBDIRS) {
                const livePath = join(workspaceRoot, subdir);
                if (existsSync(livePath)) {
                  await rename(livePath, join(predecessorRoot, subdir));
                }
              }
              for (const subdir of PORTABLE_WORKSPACE_SUBDIRS) {
                const stagedPath = join(stageRoot, subdir);
                if (existsSync(stagedPath)) {
                  await rename(stagedPath, join(workspaceRoot, subdir));
                }
              }
              syncCanonicalDirectory(workspaceRoot);

              return await client.write(
                core,
                workspaceStorageOperations.ops.restoreActivateCommit,
                {
                  caller: restoreCaller,
                  activate: {
                    dataRoot,
                    workspaceId: input.workspaceId,
                    backupId: input.backupId,
                    generation: nextGeneration,
                    expectedRegistryRevision: restoringRecord.registryRevision,
                    requestId: input.requestId,
                    interruptedTurnIds: [...(stagedDb.value.interruptedTurnIds ?? [])],
                  },
                }
              );
            } catch (swapOrCommitError) {
              // Roll back all predecessor subdirectories inside the hold before any handle reopens.
              await rollbackWorkspaceRestoreFilesIfPresent(
                workspaceRoot,
                previousGeneration,
                nextGeneration
              );
              throw swapOrCommitError;
            }
          }
        );

        invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
        await cleanupWorkspaceRestoreStagingIfPresent(workspaceRoot);
        if (previousGeneration !== nextGeneration) {
          removeUnpublishedWorkspaceGeneration(
            workspaceGenerationPath(workspaceRoot, input.workspaceId, previousGeneration)
          );
        }
        return buildSnapshotReport({
          command: 'restore',
          disposition: 'restored',
          manifest: verified.manifest,
          manifestDigest: verified.manifestDigest,
          currentRevision: activated.value.registryRevision,
          interruptedTurnIds: stagedDb.value.interruptedTurnIds,
        });
      } catch (error) {
        await rollbackWorkspaceRestoreFilesIfPresent(
          workspaceRoot,
          previousGeneration,
          nextGeneration
        ).catch(() => undefined);
        // Abort back to Archived (W2) and remove only the unpublished candidate generation (A1).
        await client
          .write(core, workspaceStorageOperations.ops.lifecycleAbortCreate, {
            caller: CORE_CALLER,
            abort: {
              dataRoot,
              workspaceId: input.workspaceId,
              expectedRegistryRevision: restoringRecord.registryRevision,
            },
          })
          .catch(() => undefined);
        invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
        throw error;
      }
    } catch (error) {
      throwWorkspaceError(error);
    }
  });
}
