import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { syncCanonicalDirectory } from '@openkit/storage';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { ensureDirectoriesTrackingCreated, removeTree } from './stored-trees.js';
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
