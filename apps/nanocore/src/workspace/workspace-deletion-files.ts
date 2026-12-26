import { lstatSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { syncCanonicalDirectory } from '@openkit/storage';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import type {
  FileWorkerDeletedWorkspace,
  FileWorkerSealClosureInput,
} from '../storage/file-worker-protocol.js';
import {
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import { isProvenSqliteSidecarPath, withReadOnlySqliteInWorker } from '../storage/migrate.js';
import { measureTree, removeTree } from '../storage/stored-trees.js';
import { ownersOf } from '../storage/workspace-copy.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import {
  isLiveLightAppBackupDbPath,
  KEPT_AS_FOUND_FILE,
  type ServerWorkspaceBackupManifest,
  verifyServerWorkspaceBackupSealSync,
  workspaceBackupDir,
} from './workspace-backup-bundle.js';
import { LEFT_OUT_OF_COPIES, verifyReadableBackup } from './workspace-backup-files.js';
import { type BundleShelf, backupsOf, bundlesOn, removeBundle } from './workspace-backup-shelf.js';
import {
  createWorkspaceDeletionClosure,
  readWorkspaceDeletionClosure,
  verifyWorkspaceDeletionClosure,
  workspaceDeletionClosureRoot,
} from './workspace-deletion-evidence.js';

/** Seals the records that outlive a Workspace, from its closed database and what Core knows. */
export function sealWorkspaceDeletionClosure({
  sourceGeneration,
  ...input
}: FileWorkerSealClosureInput): { readonly manifestDigest: string } {
  const root = workspaceLiveDir(input.dataRoot, input.workspaceId);
  return withReadOnlySqliteInWorker(
    workspaceGenerationPath(root, input.workspaceId, sourceGeneration),
    (workspaceSqlite) => {
      const { manifestDigest } = createWorkspaceDeletionClosure({ ...input, workspaceSqlite });
      return { manifestDigest };
    }
  );
}

const closuresOf = (dataRoot: string, workspaceId: string): BundleShelf => ({
  base: join(dataRoot, 'server', 'exports', 'workspace-closures'),
  below: [workspaceId],
});

/** Finds the bundles that a check accepts. One that nobody can read is not Core's to remove. */
function bundlesThat(shelf: BundleShelf, accept: (name: string) => boolean): string[] {
  return bundlesOn(shelf).filter((name) => {
    try {
      return accept(name);
    } catch {
      return false;
    }
  });
}

/**
 * Removes the last copies and closures of an earlier attempt to delete a Workspace. The deletion
 * raises the revision, so a copy of the revision that the Workspace still has was never used.
 */
export function removeUnusedDeletionCopies(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly registryRevision: number;
}): void {
  const { dataRoot, workspaceId, registryRevision } = input;
  const { deploymentId } = readDataRootLayoutMarker(dataRoot);
  const backups = backupsOf(dataRoot, workspaceId);
  const copies = bundlesThat(
    backups,
    (backupId) =>
      verifyServerWorkspaceBackupSealSync({
        bundleDir: workspaceBackupDir(dataRoot, workspaceId, backupId),
        expectedWorkspaceId: workspaceId,
        expectedBackupId: backupId,
        expectedDeploymentId: deploymentId,
        expectedPurposes: ['final'],
      }).manifest.capturedRevision === registryRevision
  );
  for (const backupId of copies) removeBundle(backups, backupId);

  const closures = closuresOf(dataRoot, workspaceId);
  const unused = bundlesThat(
    closures,
    (closureId) =>
      readWorkspaceDeletionClosure(workspaceDeletionClosureRoot(dataRoot, workspaceId, closureId), {
        sourceDeploymentId: deploymentId,
        sourceWorkspaceId: workspaceId,
        closureId,
      }).sourceRegistryRevision === registryRevision
  );
  for (const closureId of unused) removeBundle(closures, closureId);
}

/** Proves that the last copy and the closure of a deleted Workspace are whole and can be read. */
async function verifyWhatRemains(
  victim: Extract<FileWorkerDeletedWorkspace, { edge: 'W8' }>
): Promise<ServerWorkspaceBackupManifest> {
  const { dataRoot, workspaceId, finalBackupId, finalManifestDigest, closureId } = victim;
  const { deploymentId } = readDataRootLayoutMarker(dataRoot);
  const { manifest } = await verifyReadableBackup({
    bundleDir: workspaceBackupDir(dataRoot, workspaceId, finalBackupId),
    expectedWorkspaceId: workspaceId,
    expectedBackupId: finalBackupId,
    expectedDeploymentId: deploymentId,
    expectedPurposes: ['final'],
    expectedSourceGeneration: victim.retiredGeneration,
    expectedManifestDigest: finalManifestDigest,
  });
  verifyWorkspaceDeletionClosure(workspaceDeletionClosureRoot(dataRoot, workspaceId, closureId), {
    sourceDeploymentId: deploymentId,
    sourceWorkspaceId: workspaceId,
    closureId,
    recoveryBackupId: finalBackupId,
    recoveryBackupManifestDigest: finalManifestDigest,
    manifestDigest: victim.closureDigest,
  });
  return manifest;
}

/**
 * Whether the database at the place of a deleted Workspace says that it belongs to that Workspace.
 * When the creation failed, Core can have stopped before it wrote that, so an empty one is enough.
 */
function isDatabaseOf(path: string, workspaceId: string, wasCreated: boolean): boolean {
  if (!wasCreated && lstatSync(path).size === 0) return true;
  return withReadOnlySqliteInWorker(path, (sqlite) => {
    const table = `SELECT 1 FROM sqlite_master WHERE type = 'table'`;
    if (!sqlite.prepare(`${table} AND name = 'control_workspaces'`).get())
      return !wasCreated && !sqlite.prepare(table).get();
    const ids = sqlite.prepare('SELECT id FROM control_workspaces').pluck().all();
    return ids.length > 0 ? ids.every((id) => id === workspaceId) : !wasCreated;
  });
}

/**
 * Names the files at the place of a deleted Workspace that nothing proves to be a part of it.
 * Somebody can put other files there after the deletion, and Core must not remove those.
 */
function foreignFiles(
  root: string,
  workspaceId: string,
  database: string,
  lastCopy: ServerWorkspaceBackupManifest | null
): string[] {
  const isLeftOut = (path: string) => LEFT_OUT_OF_COPIES.has(path.split('/')[0]!);
  const links: string[] = [];
  const { files } = measureTree(root, {
    unchanged: (path) => (isLeftOut(path) ? 'left out' : undefined),
    other: (path) => links.push(path),
  });
  const paths = [...links, ...files.map(({ path }) => path)];
  // The database goes last, so files without it are not the rest of an interrupted removal.
  if (!files.some(({ path }) => path === database)) return paths;

  if (!isDatabaseOf(join(root, database), workspaceId, lastCopy !== null)) return [database];

  const copied = new Map(lastCopy?.inventory.map(({ path, sha256 }) => [path, sha256]));
  const databases = new Set([database, ...[...copied.keys()].filter(isLiveLightAppBackupDbPath)]);
  const isOfWorkspace = ({ path, sha256 }: (typeof files)[number]) =>
    databases.has(path) ||
    isProvenSqliteSidecarPath(path, databases) ||
    // A Workspace whose creation failed has no copy. It holds only what Core wrote.
    (lastCopy ? copied.get(path) === sha256 : ownersOf(WORKSPACE_RECORDS, path).length === 1);
  const known = new Set(files.filter(isOfWorkspace).map(({ path }) => path));
  return paths.filter((path) => !isLeftOut(path) && !known.has(path));
}

/**
 * Removes what is left of a deleted Workspace: the states that were kept as they were found, and
 * the files at its place. Core repeats this until it is done, so each step can follow a fault or a crash. After
 * Core has recorded that nothing is left, whatever stands at the place belongs to somebody else.
 */
export async function removeDeletedWorkspace(
  victim: FileWorkerDeletedWorkspace
): Promise<{ readonly removed: boolean }> {
  const { dataRoot, workspaceId } = victim;
  const root = workspaceLiveDir(dataRoot, workspaceId);
  const place = lstatSync(root, { throwIfNoEntry: false });
  if (victim.isGone) {
    if (!place) return { removed: false };
    throw new WorkerTaskError(
      'recovery_required',
      `Core keeps what stands at the place of the deleted Workspace ${workspaceId}. Somebody put it there after Core had removed that Workspace completely.`
    );
  }
  const backups = backupsOf(dataRoot, workspaceId);
  const keptAsFound = bundlesOn(backups).filter((backupId) =>
    lstatSync(join(workspaceBackupDir(dataRoot, workspaceId, backupId), KEPT_AS_FOUND_FILE), {
      throwIfNoEntry: false,
    })
  );
  if (!place && keptAsFound.length === 0) return { removed: false };

  const lastCopy = victim.edge === 'W8' ? await verifyWhatRemains(victim) : null;
  for (const backupId of keptAsFound) removeBundle(backups, backupId);
  if (!place) return { removed: true };

  const generation = victim.edge === 'W8' ? victim.retiredGeneration : 1;
  const databasePath = workspaceGenerationPath(root, workspaceId, generation);
  const database = relative(root, databasePath).replaceAll(sep, '/');
  const foreign = place.isDirectory() ? foreignFiles(root, workspaceId, database, lastCopy) : ['.'];
  if (foreign.length > 0)
    throw new WorkerTaskError(
      'recovery_required',
      `Core keeps the place of the deleted Workspace ${workspaceId}, because ${foreign.length} files there are not proved to be a part of it, for example "${foreign[0]}".`
    );
  removeTree(root, databasePath);
  syncCanonicalDirectory(dirname(root));
  return { removed: true };
}
