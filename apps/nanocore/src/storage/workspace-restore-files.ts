import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  ensureCanonicalDirectory,
  syncCanonicalDirectory,
  verifyPrivateFileCopy,
} from '@openkit/storage';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { WorkerTaskError } from './file-worker-error.js';
import type {
  FileWorkerReverseWorkspaceRestoreResult,
  FileWorkerStageWorkspaceRestoreResult,
  FileWorkerSwapWorkspaceRestoreResult,
  FileWorkerVerifyPlacedRestoreResult,
  FileWorkerWorkspaceRestoreSlotEntry,
} from './file-worker-protocol.js';
import {
  ensureWorkspaceLayoutRoot,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  WORKSPACE_RESTORE_NAMESPACE_DIR,
  workspaceGenerationPath,
  workspaceLiveDir,
  workspaceRestoreCandidateDir,
  workspaceRestorePredecessorDir,
  workspaceRestoreSlotDir,
} from './fs-layout.js';
import {
  finishRestoredWorkspaceGeneration,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  verifyPortableSqliteIntegrity,
  withReadOnlyTxInWorker,
} from './migrate.js';
import {
  ensureDirectoriesTrackingCreated,
  fileState,
  measureTree,
  removeVerifiedVictimTreeSync,
  SQLITE_DIRTY_SIDECAR_SUFFIXES,
  syncInstalledFile,
  syncTreeBottomUpSync,
} from './stored-trees.js';
import {
  isLiveLightAppBackupDbPath,
  type ServerWorkspaceBackupPurpose,
  verifyServerWorkspaceBackupSealSync,
} from './workspace-backup-bundle.js';
import { requireReadableCopy, verifyReadableBackup } from './workspace-backup-files.js';
import { restoreWorkspaceRecords } from './workspace-copy.js';

/**
 * Builds the restore as a private tree beside the live Workspaces. It copies the backup, and then
 * every owner changes what must not come back as it was.
 */
export async function stageWorkspaceRestoreTreeAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly w7Revision: number;
  readonly previousGeneration: number;
  readonly nextGeneration: number;
  readonly restoredBy: { readonly userId: string; readonly requestId: string };
  readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
  readonly maxAllowedBytes?: number | undefined;
}): Promise<FileWorkerStageWorkspaceRestoreResult> {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const bundleDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
    input.backupId
  );
  const verified = await verifyReadableBackup({
    bundleDir,
    expectedWorkspaceId: input.workspaceId,
    expectedBackupId: input.backupId,
    expectedDeploymentId: marker.deploymentId,
    expectedPurposes: input.expectedPurposes,
  });

  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const createdAncestors = ensureDirectoriesTrackingCreated(workspacesDir, [
    WORKSPACE_RESTORE_NAMESPACE_DIR,
    input.workspaceId,
    String(input.w7Revision),
  ]);
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  if (
    lstatSync(stageDir, { throwIfNoEntry: false }) ||
    lstatSync(predecessorDir, { throwIfNoEntry: false })
  ) {
    throw new WorkerTaskError(
      'conflict',
      'Workspace restore slot already contains a candidate or predecessor directory.'
    );
  }
  if (lstatSync(workspacesDir).dev !== lstatSync(slotDir).dev) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore slot does not reside on the same filesystem as live Workspaces.'
    );
  }
  for (const ancestor of [...createdAncestors].reverse()) {
    syncCanonicalDirectory(dirname(ancestor));
  }

  mkdirSync(stageDir, { mode: 0o700 });
  const databasePath = workspaceGenerationPath(stageDir, input.workspaceId, input.nextGeneration);
  const { inventory, directories } = verified.manifest;
  const copied = new Map<string, { readonly state: string; readonly sha256: string }>();
  let copiedBytes = 0;
  for (const entry of inventory) {
    const isDatabase = entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH;
    const target = isDatabase ? `${databasePath}.creating` : join(stageDir, entry.path);
    ensureCanonicalDirectory(dirname(target));
    await verifyPrivateFileCopy(
      join(verified.bundleDir, entry.path),
      { byteLength: entry.bytes, contentDigest: entry.sha256 },
      target
    );
    chmodSync(target, isDatabase || isLiveLightAppBackupDbPath(entry.path) ? 0o600 : entry.mode);
    syncInstalledFile(target);
    if (!isDatabase)
      copied.set(entry.path, {
        state: fileState(lstatSync(target, { bigint: true })),
        sha256: entry.sha256,
      });
    copiedBytes += entry.bytes;
    if (input.maxAllowedBytes !== undefined && copiedBytes > input.maxAllowedBytes) {
      throw new WorkerTaskError(
        'storage_capacity_unavailable',
        'Workspace restore staging exceeded admitted destination capacity.'
      );
    }
  }
  for (const { path } of directories) ensureCanonicalDirectory(join(stageDir, path));
  ensureWorkspaceLayoutRoot(stageDir);

  const interruptedTurnIds: string[] = [];
  const replacedDatabase = workspaceGenerationPath(
    workspaceLiveDir(input.dataRoot, input.workspaceId),
    input.workspaceId,
    input.previousGeneration
  );
  withReadOnlyTxInWorker(replacedDatabase, (replaced) =>
    finishRestoredWorkspaceGeneration(databasePath, (write) =>
      restoreWorkspaceRecords(WORKSPACE_RECORDS, write, {
        workspaceId: input.workspaceId,
        root: stageDir,
        files: new Set(copied.keys()),
        replaced,
        now: new Date().toISOString(),
        restoredBy: input.restoredBy,
        interruptedTurnIds,
      })
    )
  );

  // The deepest directories come first, because a directory of the person can be read-only.
  for (const { path, mode } of [...directories].sort((a, b) => b.path.length - a.path.length))
    chmodSync(join(stageDir, path), mode);
  syncTreeBottomUpSync(stageDir);
  syncCanonicalDirectory(slotDir);

  const staged = measureTree(stageDir, (path, state) => {
    const file = copied.get(path);
    return file?.state === state ? file.sha256 : undefined;
  });
  return {
    stageDir,
    inventoryDigest: staged.digest,
    totalBytes: staged.totalBytes,
    fileCount: staged.files.length,
    interruptedTurnIds,
  };
}

/**
 * Reads the restore at the place of the live Workspace, before Core serves it: it is the tree that
 * the restore built, and its owners can read every record in it. (A-STO-57)
 */
export async function verifyPlacedWorkspaceRestore(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly w7Revision: number;
  readonly predecessorGeneration: number;
  readonly nextGeneration: number;
  readonly expectedManifestDigest: string;
  readonly expectedInventoryDigest: string;
  readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
}): Promise<FileWorkerVerifyPlacedRestoreResult> {
  const { dataRoot, workspaceId, w7Revision } = input;
  verifyServerWorkspaceBackupSealSync({
    bundleDir: resolveDataRootPath(
      dataRoot,
      'server',
      'backups',
      'workspaces',
      workspaceId,
      input.backupId
    ),
    expectedWorkspaceId: workspaceId,
    expectedBackupId: input.backupId,
    expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    expectedPurposes: input.expectedPurposes,
    expectedManifestDigest: input.expectedManifestDigest,
  });

  const liveDir = workspaceLiveDir(dataRoot, workspaceId);
  assertCanonicalDirectory(liveDir);
  const placed = measureTree(liveDir);
  if (placed.digest !== input.expectedInventoryDigest) {
    throw new WorkerTaskError(
      'recovery_required',
      'The restored Workspace is not the one that the restore built.'
    );
  }
  const databasePath = workspaceGenerationPath(liveDir, workspaceId, input.nextGeneration);
  await requireReadableCopy({
    workspaceId,
    root: liveDir,
    databasePath,
    files: placed.files.map(({ path }) => path),
    restored: true,
  });

  const live = lstatSync(liveDir, { bigint: true });
  const database = lstatSync(databasePath, { bigint: true });
  const replaced = lstatSync(
    workspaceGenerationPath(
      workspaceRestorePredecessorDir(dataRoot, workspaceId, w7Revision),
      workspaceId,
      input.predecessorGeneration
    ),
    { bigint: true }
  );
  return {
    placedInventoryDigest: placed.digest,
    fileCount: placed.files.length,
    totalBytes: placed.totalBytes,
    placementProof: {
      w7Revision,
      sourceManifestDigest: input.expectedManifestDigest,
      placedInventoryDigest: placed.digest,
      liveDev: live.dev.toString(),
      liveIno: live.ino.toString(),
      dbDev: database.dev.toString(),
      dbIno: database.ino.toString(),
      dbSize: Number(database.size),
      predecessorDbDev: replaced.dev.toString(),
      predecessorDbIno: replaced.ino.toString(),
    },
  };
}

export function inspectWorkspaceRootGenerationSync(
  dirPath: string,
  workspaceId: string,
  expectedGeneration: number,
  expectedDev: number
): 'absent' | 'intact' | 'other-or-invalid' {
  const stat = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!stat) return 'absent';
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== expectedDev) {
    throw new WorkerTaskError('recovery_required', `Workspace restore path is unsafe: ${dirPath}`);
  }
  assertCanonicalDirectory(dirPath);
  const dbPath = workspaceGenerationPath(dirPath, workspaceId, expectedGeneration);
  const dbStat = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!dbStat) return 'other-or-invalid';
  if (!dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.dev !== expectedDev) {
    throw new WorkerTaskError(
      'recovery_required',
      `Workspace generation file is unsafe: ${dbPath}`
    );
  }
  try {
    verifyPortableSqliteIntegrity(dbPath, 'workspace');
    return 'intact';
  } catch {
    return 'other-or-invalid';
  }
}

export function swapWorkspaceRestoreRootsSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly previousGeneration: number;
  readonly nextGeneration: number;
}): FileWorkerSwapWorkspaceRestoreResult {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const wsDev = lstatSync(workspacesDir).dev;
  const slotStat = lstatSync(slotDir, { throwIfNoEntry: false });
  if (!slotStat || !slotStat.isDirectory() || slotStat.isSymbolicLink() || slotStat.dev !== wsDev) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore slot is missing or crosses a filesystem boundary.'
    );
  }
  if (lstatSync(predecessorDir, { throwIfNoEntry: false })) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore predecessor location is already occupied.'
    );
  }
  if (
    inspectWorkspaceRootGenerationSync(
      liveDir,
      input.workspaceId,
      input.previousGeneration,
      wsDev
    ) !== 'intact'
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Live predecessor Workspace root failed integrity check before swap.'
    );
  }
  // Two whole-root atomic renames on the same filesystem, syncing both parents after EACH rename.
  renameSync(liveDir, predecessorDir);
  syncCanonicalDirectory(workspacesDir);
  syncCanonicalDirectory(slotDir);

  renameSync(stageDir, liveDir);
  syncCanonicalDirectory(workspacesDir);
  syncCanonicalDirectory(slotDir);

  return { liveDir, predecessorDir };
}

export function inspectAndReverseWorkspaceRestoreSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly predecessorGeneration: number;
  readonly candidateGeneration: number;
}): FileWorkerReverseWorkspaceRestoreResult {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const wsDev = lstatSync(workspacesDir).dev;
  const slotStat = lstatSync(slotDir, { throwIfNoEntry: false });
  if (slotStat) {
    if (!slotStat.isDirectory() || slotStat.isSymbolicLink() || slotStat.dev !== wsDev) {
      throw new WorkerTaskError('recovery_required', 'Workspace restore slot is unsafe.');
    }
    assertCanonicalDirectory(slotDir);
  }

  const livePred = inspectWorkspaceRootGenerationSync(
    liveDir,
    input.workspaceId,
    input.predecessorGeneration,
    wsDev
  );
  const liveCand = inspectWorkspaceRootGenerationSync(
    liveDir,
    input.workspaceId,
    input.candidateGeneration,
    wsDev
  );
  const predAtP = inspectWorkspaceRootGenerationSync(
    predecessorDir,
    input.workspaceId,
    input.predecessorGeneration,
    wsDev
  );
  const stageStat = lstatSync(stageDir, { throwIfNoEntry: false });
  if (
    stageStat &&
    (!stageStat.isDirectory() || stageStat.isSymbolicLink() || stageStat.dev !== wsDev)
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore candidate directory is unsafe.'
    );
  }
  const hasS = stageStat !== undefined;

  // Layout 1: L holds intact predecessor, P is absent (S absent or privately staged).
  if (livePred === 'intact' && predAtP === 'absent') {
    syncCanonicalDirectory(workspacesDir);
    if (slotStat) syncCanonicalDirectory(slotDir);
    return { outcome: 'predecessor-at-live', hasCandidateStage: hasS };
  }

  // Layout 2: P holds intact predecessor, L is absent, S holds candidate.
  if (predAtP === 'intact' && livePred === 'absent' && liveCand === 'absent' && hasS) {
    renameSync(predecessorDir, liveDir);
    syncCanonicalDirectory(workspacesDir);
    syncCanonicalDirectory(slotDir);
    if (
      inspectWorkspaceRootGenerationSync(
        liveDir,
        input.workspaceId,
        input.predecessorGeneration,
        wsDev
      ) !== 'intact'
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        'Predecessor failed verification after moving P back to L.'
      );
    }
    return { outcome: 'predecessor-at-live', hasCandidateStage: true };
  }

  // Layout 3: P holds intact predecessor, L holds candidate, S is absent.
  if (predAtP === 'intact' && liveCand === 'intact' && !hasS) {
    renameSync(liveDir, stageDir);
    syncCanonicalDirectory(workspacesDir);
    syncCanonicalDirectory(slotDir);

    renameSync(predecessorDir, liveDir);
    syncCanonicalDirectory(workspacesDir);
    syncCanonicalDirectory(slotDir);

    if (
      inspectWorkspaceRootGenerationSync(
        liveDir,
        input.workspaceId,
        input.predecessorGeneration,
        wsDev
      ) !== 'intact'
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        'Predecessor failed verification after restoring Layout 3.'
      );
    }
    return { outcome: 'predecessor-at-live', hasCandidateStage: true };
  }

  // Any other combination is contradictory, missing, or damaged — hold all bytes for inspection.
  throw new WorkerTaskError(
    'recovery_required',
    `Contradictory Workspace restore layout for ${input.workspaceId} at W7 revision ${input.w7Revision}.`
  );
}

export function retireWorkspaceRestoreSlotSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly victim: 'predecessor' | 'candidate';
  readonly expectedGeneration: number;
}): void {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const wsDev = lstatSync(workspacesDir).dev;
  const restoreRoot = join(workspacesDir, WORKSPACE_RESTORE_NAMESPACE_DIR);
  const wsRestoreDir = join(restoreRoot, input.workspaceId);
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const victimDir =
    input.victim === 'predecessor'
      ? workspaceRestorePredecessorDir(input.dataRoot, input.workspaceId, input.w7Revision)
      : workspaceRestoreCandidateDir(input.dataRoot, input.workspaceId, input.w7Revision);

  const slotStat = lstatSync(slotDir, { throwIfNoEntry: false });
  if (!slotStat) return;
  if (!slotStat.isDirectory() || slotStat.isSymbolicLink() || slotStat.dev !== wsDev) {
    throw new WorkerTaskError('recovery_required', 'Workspace restore slot is unsafe to retire.');
  }
  assertCanonicalDirectory(slotDir);

  const victimStat = lstatSync(victimDir, { throwIfNoEntry: false });
  if (victimStat) {
    if (!victimStat.isDirectory() || victimStat.isSymbolicLink() || victimStat.dev !== wsDev) {
      throw new WorkerTaskError(
        'recovery_required',
        'Restore victim directory is unsafe to retire.'
      );
    }
    // If the db directory still exists inside the victim (not yet partially removed), confirm it does not hold another generation.
    const victimDbDir = join(victimDir, 'db');
    const victimDbDirStat = lstatSync(victimDbDir, { throwIfNoEntry: false });
    if (victimDbDirStat && victimDbDirStat.isDirectory() && !victimDbDirStat.isSymbolicLink()) {
      const expectedBase = relative(
        victimDbDir,
        workspaceGenerationPath(victimDir, input.workspaceId, input.expectedGeneration)
      );
      for (const entry of readdirSync(victimDbDir, { withFileTypes: true })) {
        const matchesExpected =
          entry.name === expectedBase ||
          SQLITE_DIRTY_SIDECAR_SUFFIXES.some((suffix) => entry.name === `${expectedBase}${suffix}`);
        if (!matchesExpected) {
          throw new WorkerTaskError(
            'recovery_required',
            `Restore victim db directory contains unexpected generation file: ${entry.name}`
          );
        }
      }
    }
    removeVerifiedVictimTreeSync(victimDir, wsDev);
    syncCanonicalDirectory(slotDir);
  }

  // Prune empty slot and empty per-Workspace restore parent cleanly.
  if (readdirSync(slotDir).length === 0) {
    rmdirSync(slotDir);
    syncCanonicalDirectory(wsRestoreDir);
  }
  if (
    lstatSync(wsRestoreDir, { throwIfNoEntry: false }) &&
    readdirSync(wsRestoreDir).length === 0
  ) {
    rmdirSync(wsRestoreDir);
    syncCanonicalDirectory(restoreRoot);
  }
}

export function listWorkspaceRestoreSlotsSync(input: {
  readonly dataRoot: string;
}): readonly FileWorkerWorkspaceRestoreSlotEntry[] {
  const restoreRoot = resolveDataRootPath(
    input.dataRoot,
    'workspaces',
    WORKSPACE_RESTORE_NAMESPACE_DIR
  );
  const rootStat = lstatSync(restoreRoot, { throwIfNoEntry: false });
  if (!rootStat) return [];
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'workspaces/.restore is not a canonical directory.'
    );
  }
  assertCanonicalDirectory(restoreRoot);
  const slots: FileWorkerWorkspaceRestoreSlotEntry[] = [];
  for (const wsEntry of readdirSync(restoreRoot, { withFileTypes: true }).sort((a, b) =>
    compareCodeUnits(a.name, b.name)
  )) {
    if (!wsEntry.isDirectory() || wsEntry.isSymbolicLink()) continue;
    const wsDir = join(restoreRoot, wsEntry.name);
    for (const revEntry of readdirSync(wsDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (!revEntry.isDirectory() || revEntry.isSymbolicLink()) continue;
      if (!/^[1-9]\d*$/.test(revEntry.name)) continue;
      const w7Revision = Number(revEntry.name);
      const slotDir = join(wsDir, revEntry.name);
      slots.push({
        workspaceId: wsEntry.name,
        w7Revision,
        hasCandidate: Boolean(lstatSync(join(slotDir, 'candidate'), { throwIfNoEntry: false })),
        hasPredecessor: Boolean(lstatSync(join(slotDir, 'predecessor'), { throwIfNoEntry: false })),
      });
    }
  }
  return slots;
}
