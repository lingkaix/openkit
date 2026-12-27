import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { syncCanonicalDirectory } from '@openkit/storage';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  readWorkspaceCopyDatabase,
} from '../storage/migrate.js';
import { ensureDirectoriesTrackingCreated, removeTree } from '../storage/stored-trees.js';
import { isBackupInspectionEnvironmentError } from './data-root-backup.js';
import {
  lostWorkerFilesOf,
  type ServerWorkspaceBackupPurpose,
  type ServerWorkspaceBackupRequestBinding,
  verifyServerWorkspaceBackupSealSync,
  workspaceBackupDir,
} from './workspace-backup-bundle.js';

/** Where the bundles of one kind and one Workspace are published. */
export interface BundleShelf {
  readonly base: string;
  readonly below: readonly string[];
}

export const backupsOf = (dataRoot: string, workspaceId: string): BundleShelf => ({
  base: join(dataRoot, 'server', 'backups'),
  below: ['workspaces', workspaceId],
});

/** The published bundles of a shelf. Core keeps what it still works on under a dot. */
export function bundlesOn({ base, below }: BundleShelf): string[] {
  const shelf = join(base, ...below);
  if (!lstatSync(shelf, { throwIfNoEntry: false })) return [];
  return readdirSync(shelf).filter((name) => !name.startsWith('.'));
}

/**
 * Removes a published bundle, and returns only when none of its bytes is left. The first step takes
 * it away from everybody who looks for one. After a crash or a failure, only a private directory is
 * left. Core removes that when it starts, or here, when somebody asks for the same bundle again.
 */
export function removeBundle({ base, below }: BundleShelf, name: string): void {
  ensureDirectoriesTrackingCreated(base, ['.staging', ...below]);
  const shelf = join(base, ...below);
  const staging = join(base, '.staging', ...below);
  const prefix = `removed-${name}-`;
  if (lstatSync(join(shelf, name), { throwIfNoEntry: false })) {
    renameSync(join(shelf, name), join(staging, `${prefix}${randomUUID()}`));
    syncCanonicalDirectory(staging);
    syncCanonicalDirectory(shelf);
  }
  for (const entry of readdirSync(staging))
    if (entry.startsWith(prefix)) removeTree(join(staging, entry));
  syncCanonicalDirectory(staging);
}

/** What the sealed manifest of a backup tells. Its files were not read. */
export interface StoredWorkspaceBackup {
  readonly backupId: string;
  readonly purpose: ServerWorkspaceBackupPurpose;
  readonly createdAt: string;
  readonly capturedRevision: number;
  readonly request: ServerWorkspaceBackupRequestBinding | null;
  readonly manifestDigest: string;
  /** How many files of finished Workers were lost when the backup was made. */
  readonly lostWorkerFiles: number;
  readonly asFound?: true;
}

/** Lists the backups of a Workspace, the newest first, and names what is no readable backup. */
export function listWorkspaceBackups({
  dataRoot,
  workspaceId,
}: {
  readonly dataRoot: string;
  readonly workspaceId: string;
}): { readonly backups: StoredWorkspaceBackup[]; readonly unreadable: string[] } {
  const { deploymentId } = readDataRootLayoutMarker(dataRoot);
  const backups: StoredWorkspaceBackup[] = [];
  const unreadable: string[] = [];
  for (const backupId of bundlesOn(backupsOf(dataRoot, workspaceId))) {
    try {
      const { manifest, manifestDigest } = verifyServerWorkspaceBackupSealSync({
        bundleDir: workspaceBackupDir(dataRoot, workspaceId, backupId),
        expectedWorkspaceId: workspaceId,
        expectedBackupId: backupId,
        expectedDeploymentId: deploymentId,
        mayBeAsFound: true,
      });
      const { purpose, createdAt, capturedRevision, request } = manifest;
      const lostWorkerFiles = lostWorkerFilesOf(manifest).length;
      backups.push({
        ...{ backupId, purpose, createdAt, capturedRevision, request, manifestDigest },
        ...(manifest.asFound ? { asFound: true as const } : {}),
        lostWorkerFiles,
      });
    } catch {
      unreadable.push(backupId);
    }
  }
  backups.sort(
    (a, b) => compareCodeUnits(b.createdAt, a.createdAt) || compareCodeUnits(b.backupId, a.backupId)
  );
  return { backups, unreadable };
}

/** Non-secret backup posture summary for one Workspace. */
export interface WorkspaceBackupPostureSummary {
  /** Newest admitted backup timestamp for this Workspace, or null when none is admitted. */
  readonly latestBackupAt: string | null;
  /** Unreadable or unadmitted backups newer than `latestBackupAt`, or all when none is admitted. */
  readonly unreadableNewerCount: number;
}

/**
 * Inspects one Workspace's backups newest-first using the same seal and database-baseline rules
 * as restore, stopping at the first admitted backup. Only unreadable backups newer than that one
 * are counted; host environment errors propagate so posture reports `backup_state_unknown`.
 */
export async function inspectWorkspaceBackupPosture(
  dataRoot: string,
  workspaceId: string
): Promise<WorkspaceBackupPostureSummary> {
  const { backups, unreadable } = listWorkspaceBackups({ dataRoot, workspaceId });
  let latestBackupAt: string | null = null;
  let unreadableNewerCount = 0;
  for (const backup of backups) {
    const dbPath = join(
      workspaceBackupDir(dataRoot, workspaceId, backup.backupId),
      PORTABLE_WORKSPACE_DB_RELATIVE_PATH
    );
    try {
      await readWorkspaceCopyDatabase(dbPath, async () => undefined);
      latestBackupAt = backup.createdAt;
      break;
    } catch (error) {
      if (isBackupInspectionEnvironmentError(error)) throw error;
      unreadableNewerCount += 1;
    }
  }
  const admittedMs = latestBackupAt === null ? null : Date.parse(latestBackupAt);
  for (const backupId of unreadable) {
    if (admittedMs === null || !Number.isFinite(admittedMs)) {
      unreadableNewerCount += 1;
      continue;
    }
    const stat = lstatSync(workspaceBackupDir(dataRoot, workspaceId, backupId), {
      throwIfNoEntry: false,
    });
    if (stat && stat.mtimeMs > admittedMs) unreadableNewerCount += 1;
  }
  return { latestBackupAt, unreadableNewerCount };
}
