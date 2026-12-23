import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  ensureCanonicalDirectory,
  measureCanonicalFile,
  syncCanonicalDirectory,
  verifyPrivateFileCopy,
} from '@openkit/storage';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { WorkerTaskError } from './file-worker-error.js';
import type {
  FileWorkerWorkspaceBackupEstimateResult,
  FileWorkerWorkspaceBackupVerifyResult,
} from './file-worker-protocol.js';
import {
  readDataRootLayoutMarker,
  resolveDataRootPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import {
  isProvenSqliteSidecarPath,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  readWorkspaceCopyDatabase,
  snapshotSqliteToPortableCopy,
  verifyPortableSqliteIntegrity,
} from './migrate.js';
import {
  atomicWrite,
  ensureDirectoriesTrackingCreated,
  listRegularExportFilesSync,
  syncInstalledFile,
} from './stored-trees.js';
import { assertWorkspaceArchiveFilePath } from './workspace-archive.js';
import {
  isLiveLightAppBackupDbPath,
  ServerWorkspaceBackupManifestSchema,
  type ServerWorkspaceBackupOmission,
  type ServerWorkspaceBackupPurpose,
  type ServerWorkspaceBackupRequestBinding,
  ServerWorkspaceBackupSealSchema,
  verifyServerWorkspaceBackupBundleSync,
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
} from './workspace-backup-bundle.js';
import {
  leftOutOfCopies,
  UnreadableWorkspaceRecordsError,
  verifyWorkspaceCopy,
  WorkspaceCopy,
} from './workspace-copy.js';

export const LEFT_OUT_OF_COPIES = leftOutOfCopies(WORKSPACE_RECORDS);

export interface WalkedWorkspaceBackupSource {
  readonly workspaceRoot: string;
  readonly selectedWorkspaceDbPath: string;
  readonly selectedWorkspaceDbBytes: number;
  readonly liveLightAppDbs: readonly {
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
  }[];
  readonly regularFiles: readonly {
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }[];
  readonly directories: readonly { readonly path: string; readonly mode: number }[];
  readonly omissions: readonly ServerWorkspaceBackupOmission[];
  readonly totalBytes: number;
  readonly maxFileBytes: number;
}

export function walkWorkspaceSourceForBackupSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly sourceGeneration: number;
}): WalkedWorkspaceBackupSource {
  const workspaceRoot = resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId);
  const rootStat = lstatSync(workspaceRoot, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace root directory is missing or unsafe.'
    );
  }
  assertCanonicalDirectory(workspaceRoot);
  const rootDev = rootStat.dev;

  const selectedWsDbAbs = workspaceGenerationPath(
    workspaceRoot,
    input.workspaceId,
    input.sourceGeneration
  );
  const selectedWsDbRel = relative(workspaceRoot, selectedWsDbAbs).split(sep).join('/');
  const selectedWsDbStat = lstatSync(selectedWsDbAbs, { throwIfNoEntry: false });
  if (!selectedWsDbStat || !selectedWsDbStat.isFile() || selectedWsDbStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Selected Workspace database generation is missing.'
    );
  }
  const selectedWsDbSet = new Set<string>([selectedWsDbRel]);

  // First pass: discover live Light App databases and validate the entire Workspace tree strictly.
  const knownLightAppDbs = new Set<string>();
  const rawRegulars: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }> = [];
  const directories: Array<{ readonly path: string; readonly mode: number }> = [];
  const omissions: ServerWorkspaceBackupOmission[] = [
    { what: 'vault-secret-material', reason: 'vault-scrubbed-on-copy' },
  ];

  const visit = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const meta = lstatSync(childAbs);
      if (meta.dev !== rootDev) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree crosses a filesystem mount at ${childRel}.`
        );
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree contains a symbolic link: ${childRel}.`
        );
      }
      // Top-level checks: explicit disposable projections vs forbidden restore/staging debris.
      if (relPrefix === '') {
        if (
          entry.name === '.restore' ||
          entry.name.startsWith('.restore-stage-gen') ||
          entry.name.startsWith('.restore-predecessor-gen')
        ) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace contains unresolved restore staging directory: ${entry.name}.`
          );
        }
        if (meta.isDirectory() && LEFT_OUT_OF_COPIES.has(entry.name)) {
          omissions.push({
            what: `projection:${entry.name}`,
            reason: 'reconstructible-projection',
          });
          continue;
        }
      }
      // Strict `db/` ownership: only the selected generation file and its exact SQLite sidecars.
      if (relPrefix === 'db' || childRel.startsWith('db/')) {
        if (meta.isDirectory()) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace db directory contains unexpected subdirectory: ${childRel}.`
          );
        }
        if (!meta.isFile()) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace db directory contains unsupported entry: ${childRel}.`
          );
        }
        if (childRel === selectedWsDbRel) {
          continue;
        }
        if (
          isProvenSqliteSidecarPath(childRel, selectedWsDbSet) &&
          !childRel.includes('.creating')
        ) {
          continue;
        }
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace db directory contains unselected generation or staging debris: ${childRel}.`
        );
      }

      if (meta.isDirectory()) {
        assertWorkspaceArchiveFilePath(childRel);
        directories.push({ path: childRel, mode: meta.mode & 0o777 });
        visit(childAbs, childRel);
      } else if (meta.isFile()) {
        assertWorkspaceArchiveFilePath(childRel);
        if (isLiveLightAppBackupDbPath(childRel)) {
          knownLightAppDbs.add(childRel);
        }
        rawRegulars.push({
          relPath: childRel,
          sourcePath: childAbs,
          bytes: meta.size,
          mode: meta.mode & 0o777,
        });
      } else {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree contains unsupported special file: ${childRel}.`
        );
      }
    }
  };
  visit(workspaceRoot, '');

  const liveLightAppDbs: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
  }> = [];
  const regularFiles: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }> = [];
  let totalBytes = selectedWsDbStat.size;
  let maxFileBytes = selectedWsDbStat.size;

  for (const item of rawRegulars) {
    if (knownLightAppDbs.has(item.relPath)) {
      liveLightAppDbs.push({
        relPath: item.relPath,
        sourcePath: item.sourcePath,
        bytes: item.bytes,
      });
      totalBytes += item.bytes;
      if (item.bytes > maxFileBytes) maxFileBytes = item.bytes;
      continue;
    }
    if (isProvenSqliteSidecarPath(item.relPath, knownLightAppDbs)) {
      if (item.relPath.includes('.creating')) {
        throw new WorkerTaskError(
          'recovery_required',
          `Light App contains unresolved staging debris: ${item.relPath}.`
        );
      }
      // Sidecar of an admitted Light App DB is accounted for through SQLite's consistent snapshot.
      continue;
    }
    regularFiles.push(item);
    totalBytes += item.bytes;
    if (item.bytes > maxFileBytes) maxFileBytes = item.bytes;
  }

  return {
    workspaceRoot,
    selectedWorkspaceDbPath: selectedWsDbAbs,
    selectedWorkspaceDbBytes: selectedWsDbStat.size,
    liveLightAppDbs,
    regularFiles,
    directories: directories.sort((a, b) => compareCodeUnits(a.path, b.path)),
    omissions,
    totalBytes,
    maxFileBytes,
  };
}

export function estimateWorkspaceBackupSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly sourceGeneration: number;
}): FileWorkerWorkspaceBackupEstimateResult {
  const walked = walkWorkspaceSourceForBackupSync(input);
  // Account for WAL pages folded into SQLite snapshots + manifest/seal metadata overhead.
  const totalFiles = 1 + walked.liveLightAppDbs.length + walked.regularFiles.length;
  const manifestOverhead = (totalFiles + walked.directories.length) * 512 + 65_536;
  const walSlack = Math.max(
    4 * 1024 * 1024,
    walked.selectedWorkspaceDbBytes +
      walked.liveLightAppDbs.reduce((sum, entry) => sum + entry.bytes, 0)
  );
  return {
    totalPublicationBytes: walked.totalBytes + walSlack + manifestOverhead,
    maxFileBytes: Math.max(walked.maxFileBytes, manifestOverhead),
  };
}

/** Reads a closed copy of a Workspace with the owners of its records. */
export async function requireReadableCopy(input: {
  readonly workspaceId: string;
  readonly root: string;
  readonly databasePath: string;
  /** Every file of the copy, relative to its root. */
  readonly files: Iterable<string>;
  readonly restored?: boolean | undefined;
}): Promise<void> {
  const files = new Set(input.files);
  files.delete(relative(input.root, input.databasePath).replaceAll(sep, '/'));
  try {
    await readWorkspaceCopyDatabase(input.databasePath, (tx) =>
      verifyWorkspaceCopy(
        WORKSPACE_RECORDS,
        new WorkspaceCopy(input.workspaceId, input.root, files, tx, input.restored)
      )
    );
  } catch (error) {
    if (!(error instanceof UnreadableWorkspaceRecordsError)) throw error;
    // The person who asked learns which records are damaged. Only the operator sees the details.
    console.warn(`Workspace ${input.workspaceId}: ${error.message}`, error.cause);
    throw new WorkerTaskError('recovery_required', error.message);
  }
}

/** Proves that a sealed bundle is whole and that Core can read every record in it. */
export async function verifyReadableBackup(
  input: Omit<Parameters<typeof verifyServerWorkspaceBackupBundleSync>[0], 'verifySqlite'>
): Promise<ReturnType<typeof verifyServerWorkspaceBackupBundleSync>> {
  const verified = verifyServerWorkspaceBackupBundleSync({
    ...input,
    verifySqlite: verifyPortableSqliteIntegrity,
  });
  await requireReadableCopy({
    workspaceId: input.expectedWorkspaceId,
    root: verified.bundleDir,
    databasePath: join(verified.bundleDir, ...PORTABLE_WORKSPACE_DB_RELATIVE_PATH.split('/')),
    files: verified.manifest.inventory.map((entry) => entry.path),
  });
  return verified;
}

export async function captureWorkspaceBackupAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly sourceGeneration: number;
  readonly capturedRevision: number;
  readonly purpose: ServerWorkspaceBackupPurpose;
  readonly request: ServerWorkspaceBackupRequestBinding | null;
  readonly knowledgeBaseIds?: readonly string[] | undefined;
  readonly omittedVolumes?: readonly string[] | undefined;
  readonly createdAt: string;
  readonly maxAllowedBytes?: number | undefined;
}): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const walked = walkWorkspaceSourceForBackupSync({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    sourceGeneration: input.sourceGeneration,
  });

  const backupsRoot = resolveDataRootPath(input.dataRoot, 'server', 'backups');
  const createdAncestors = ensureDirectoriesTrackingCreated(input.dataRoot, [
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
  ]);
  const backupParent = join(backupsRoot, 'workspaces', input.workspaceId);
  const finalBundleDir = join(backupParent, input.backupId);
  // Under the Workspace freeze, scan existing sealed backups verifying BOTH manifest AND seal
  // under the same 16 MiB ceiling, failing closed on ANY missing, oversized, unreadable,
  // schema-invalid, or seal-mismatched bundle so damaged metadata never skips a prior request
  // (review2-n1-93062c5e2 A2, review2-n1-8e7dd44fa B1).
  if (input.request !== null) {
    const existingEntries = readdirSync(backupParent, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of existingEntries) {
      const entryAbs = join(backupParent, entry.name);
      const entryMeta = lstatSync(entryAbs);
      if (entryMeta.isSymbolicLink() || !entryMeta.isDirectory()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Unexpected non-directory entry in Workspace backups root requires inspection: ${entry.name}`
        );
      }
      let sealedExisting: ReturnType<typeof verifyServerWorkspaceBackupSealSync>;
      try {
        sealedExisting = verifyServerWorkspaceBackupSealSync({
          bundleDir: entryAbs,
          expectedWorkspaceId: input.workspaceId,
          expectedBackupId: entry.name,
          expectedDeploymentId: marker.deploymentId,
        });
      } catch (inspectError) {
        throw new WorkerTaskError(
          'recovery_required',
          `Existing backup "${entry.name}" failed manifest/seal inspection and requires recovery: ${inspectError instanceof Error ? inspectError.message : 'invalid bundle metadata'}`
        );
      }
      const existingReq = sealedExisting.manifest.request;
      if (
        existingReq !== null &&
        existingReq.command === input.request.command &&
        existingReq.requestId === input.request.requestId &&
        existingReq.actorId === input.request.actorId
      ) {
        if (existingReq.inputHash !== input.request.inputHash) {
          throw new WorkerTaskError(
            'idempotency_key_conflict',
            'A sealed backup already exists for this requestId with different input.'
          );
        }
        throw new WorkerTaskError(
          'recovery_required',
          'A sealed backup already exists for this request without a recorded Core receipt.'
        );
      }
    }
  }
  if (lstatSync(finalBundleDir, { throwIfNoEntry: false })) {
    throw new WorkerTaskError('conflict', 'Workspace backup target already exists.');
  }

  // Stage privately outside `server/backups/workspaces/<ws>` so a crash never leaves unsealed DB files there (RG-TA-6).
  ensureDirectoriesTrackingCreated(backupsRoot, ['.staging', 'workspaces', input.workspaceId]);
  const stagingParent = join(backupsRoot, '.staging', 'workspaces', input.workspaceId);
  const stageDir = join(stagingParent, `stage-${randomUUID()}`);
  mkdirSync(stageDir, { mode: 0o700 });

  const syncedDirs = new Set<string>([stageDir]);
  const ensureStageParent = (filePath: string): void => {
    const parent = dirname(filePath);
    ensureCanonicalDirectory(parent);
    let cursor = parent;
    while (cursor.startsWith(stageDir) && cursor.length >= stageDir.length) {
      syncedDirs.add(cursor);
      const next = dirname(cursor);
      if (next === cursor) break;
      cursor = next;
    }
  };

  try {
    const expectedTargetPaths = new Set<string>();

    // 1. Consistent SQLite snapshot of the selected Workspace DB + Vault scrub on private copy.
    const destWsDbPath = join(stageDir, ...PORTABLE_WORKSPACE_DB_RELATIVE_PATH.split('/'));
    ensureStageParent(destWsDbPath);
    snapshotSqliteToPortableCopy(walked.selectedWorkspaceDbPath, destWsDbPath, {
      scrubVault: true,
    });
    syncInstalledFile(destWsDbPath);
    expectedTargetPaths.add(PORTABLE_WORKSPACE_DB_RELATIVE_PATH);

    // 2. Consistent SQLite snapshots of every live Light App DB (never vacuuming immutable snapshots).
    for (const appDb of walked.liveLightAppDbs) {
      const destPath = join(stageDir, ...appDb.relPath.split('/'));
      ensureStageParent(destPath);
      snapshotSqliteToPortableCopy(appDb.sourcePath, destPath, { scrubVault: false });
      syncInstalledFile(destPath);
      expectedTargetPaths.add(appDb.relPath);
    }

    // 3. Verified streaming copies of every other regular file with exact POSIX modes.
    for (const file of walked.regularFiles) {
      const destPath = join(stageDir, ...file.relPath.split('/'));
      ensureStageParent(destPath);
      const sourceMeasured = measureCanonicalFile(file.sourcePath);
      if (sourceMeasured.byteLength !== file.bytes) {
        throw new WorkerTaskError(
          'recovery_required',
          `Source file changed during Workspace capture: ${file.relPath}`
        );
      }
      await verifyPrivateFileCopy(
        file.sourcePath,
        { byteLength: sourceMeasured.byteLength, contentDigest: sourceMeasured.contentDigest },
        destPath
      );
      chmodSync(destPath, file.mode);
      syncInstalledFile(destPath);
      expectedTargetPaths.add(file.relPath);
    }

    // 4. Recreate every directory (empty AND non-empty) and apply exact POSIX modes bottom-up (A5).
    for (const dir of walked.directories) {
      const destDir = join(stageDir, ...dir.path.split('/'));
      ensureStageParent(destDir);
      if (!lstatSync(destDir, { throwIfNoEntry: false })) {
        mkdirSync(destDir, { mode: 0o700 });
      }
      syncedDirs.add(destDir);
    }
    const bottomUpDirs = [...walked.directories].sort(
      (a, b) => b.path.length - a.path.length || compareCodeUnits(a.path, b.path)
    );
    for (const dir of bottomUpDirs) {
      chmodSync(join(stageDir, ...dir.path.split('/')), dir.mode);
    }

    // 5. Bidirectional source-to-stage verification: build manifest from measured stage bytes and match expectedTargetPaths.
    const stagedFiles = listRegularExportFilesSync(stageDir);
    if (stagedFiles.length !== expectedTargetPaths.size) {
      throw new WorkerTaskError(
        'recovery_required',
        'Workspace capture staged file count does not match walked source.'
      );
    }
    const inventory: Array<{
      readonly path: string;
      readonly bytes: number;
      readonly sha256: string;
      readonly mode: number;
    }> = [];
    let stagedTotalBytes = 0;
    for (const relPath of stagedFiles) {
      if (!expectedTargetPaths.has(relPath)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace capture staged unexpected file: ${relPath}`
        );
      }
      const absPath = join(stageDir, ...relPath.split('/'));
      const stat = lstatSync(absPath);
      const measured = measureCanonicalFile(absPath);
      inventory.push({
        path: relPath,
        bytes: measured.byteLength,
        sha256: measured.contentDigest,
        mode: stat.mode & 0o777,
      });
      stagedTotalBytes += measured.byteLength;
    }

    const combinedOmissions: ServerWorkspaceBackupOmission[] = [
      ...walked.omissions,
      ...(input.omittedVolumes ?? []).map((volumeRef) => ({
        what: `worker-volume:${volumeRef}`,
        reason: 'host-retained-volume-not-in-backup',
      })),
    ];
    const manifest = ServerWorkspaceBackupManifestSchema.parse({
      schemaVersion: 1,
      workspaceId: input.workspaceId,
      backupId: input.backupId,
      sourceDeploymentId: marker.deploymentId,
      sourceGeneration: input.sourceGeneration,
      purpose: input.purpose,
      capturedRevision: input.capturedRevision,
      createdAt: input.createdAt,
      request: input.request,
      ...(input.knowledgeBaseIds ? { knowledgeBaseIds: [...input.knowledgeBaseIds] } : {}),
      inventory,
      directories: walked.directories,
      omissions: combinedOmissions,
    });
    const manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
    const seal = ServerWorkspaceBackupSealSchema.parse({
      schemaVersion: 1,
      workspaceId: input.workspaceId,
      backupId: input.backupId,
      manifestDigest,
      sealedAt: input.createdAt,
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const sealText = `${JSON.stringify(seal, null, 2)}\n`;
    const totalWithMeta =
      stagedTotalBytes +
      Buffer.byteLength(manifestText, 'utf8') +
      Buffer.byteLength(sealText, 'utf8');
    if (input.maxAllowedBytes !== undefined && totalWithMeta > input.maxAllowedBytes) {
      throw new WorkerTaskError(
        'storage_capacity_unavailable',
        'Workspace backup exceeded admitted destination capacity.'
      );
    }

    atomicWrite(join(stageDir, WORKSPACE_BACKUP_MANIFEST_FILE), manifestText);
    atomicWrite(join(stageDir, WORKSPACE_BACKUP_SEAL_FILE), sealText);

    // 6. Verify complete staged bundle (including local reference closure) BEFORE publishing.
    const verified = await verifyReadableBackup({
      bundleDir: stageDir,
      expectedWorkspaceId: input.workspaceId,
      expectedBackupId: input.backupId,
      expectedDeploymentId: marker.deploymentId,
      expectedPurposes: [input.purpose],
      expectedSourceGeneration: input.sourceGeneration,
      expectedRequest: input.request,
    });

    // 7. Sync staged tree bottom-up, publish exclusively by rename, and sync parent + new ancestors.
    const orderedStageDirs = [...syncedDirs].sort(
      (a, b) => b.length - a.length || compareCodeUnits(a, b)
    );
    for (const dir of orderedStageDirs) {
      syncCanonicalDirectory(dir);
    }
    if (lstatSync(finalBundleDir, { throwIfNoEntry: false })) {
      throw new WorkerTaskError('conflict', 'Workspace backup target already exists.');
    }
    renameSync(stageDir, finalBundleDir);
    syncCanonicalDirectory(backupParent);
    for (const ancestor of [...createdAncestors].reverse()) {
      syncCanonicalDirectory(dirname(ancestor));
    }

    return {
      bundleDir: finalBundleDir,
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      manifestSha256: verified.manifestSha256,
      sealSha256: verified.sealSha256,
      manifestByteLength: verified.manifestByteLength,
      sealByteLength: verified.sealByteLength,
      fileCount: verified.fileCount,
      totalBytes: verified.totalBytes,
    };
  } catch (error) {
    try {
      for (const dir of walked.directories) {
        const abs = join(stageDir, ...dir.path.split('/'));
        if (lstatSync(abs, { throwIfNoEntry: false })) {
          chmodSync(abs, 0o700);
        }
      }
      rmSync(stageDir, { recursive: true, force: true });
      syncCanonicalDirectory(stagingParent);
    } catch {
      // Preserve primary capture error.
    }
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : 'Workspace backup capture failed.'
    );
  }
}

export async function verifyWorkspaceBackup(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly expectedPurposes?: readonly ServerWorkspaceBackupPurpose[] | undefined;
  readonly expectedSourceGeneration?: number | undefined;
  readonly expectedRequest?: ServerWorkspaceBackupRequestBinding | null | undefined;
}): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const bundleDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
    input.backupId
  );
  if (
    !lstatSync(bundleDir, { throwIfNoEntry: false }) ||
    !lstatSync(join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE), { throwIfNoEntry: false }) ||
    !lstatSync(join(bundleDir, WORKSPACE_BACKUP_SEAL_FILE), { throwIfNoEntry: false })
  ) {
    throw new WorkerTaskError('not_found', 'Workspace backup was not found.');
  }
  try {
    const verified = await verifyReadableBackup({
      bundleDir,
      expectedWorkspaceId: input.workspaceId,
      expectedBackupId: input.backupId,
      expectedDeploymentId: marker.deploymentId,
      expectedPurposes: input.expectedPurposes,
      expectedSourceGeneration: input.expectedSourceGeneration,
      expectedRequest: input.expectedRequest,
    });
    return {
      bundleDir: verified.bundleDir,
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      manifestSha256: verified.manifestSha256,
      sealSha256: verified.sealSha256,
      manifestByteLength: verified.manifestByteLength,
      sealByteLength: verified.sealByteLength,
      fileCount: verified.fileCount,
      totalBytes: verified.totalBytes,
    };
  } catch (error) {
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'invalid_request',
      error instanceof Error ? error.message : 'Workspace backup verification failed.'
    );
  }
}
