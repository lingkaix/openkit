import { randomBytes, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fsPromises from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import {
  ensureCanonicalDirectory,
  readLayoutDirectory,
  syncCanonicalDirectory,
  syncCanonicalTree,
} from '@openkit/storage';
import {
  acquireAdmissionDataRootLock,
  acquireDataRootLock,
  acquireReadOnlyDataRootLock,
  type DataRootLock,
  DataRootLockError,
  dataRootLockPath,
  promoteAdmissionDataRootLock,
  rebindDataRootLock,
  releaseReplacedDataRootLock,
  retainDataRootLock,
} from '../bootstrap/lock.js';
import { classifyDataRootBackupPath } from '../storage/backup-set.js';
import {
  canonicalDatabasesAreAtRest,
  findUncleanDatabaseScopes,
} from '../storage/cold-databases.js';
import { withDataRootReplacementExclusion } from '../storage/core-write-entry.js';
import {
  assertDataRootRestoreRecoveryClear,
  invalidateWorkspaceLifecycleProjection,
  listDataRootEntitiesReadOnly,
} from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { measurePeakSqliteFamilyBytes } from '../storage/migrate.js';
import {
  assertTargetOwnersCovered,
  DATA_ROOT_BACKUP_MANIFEST_FILE,
  isAdmittedDataRootDatabasePath,
  prepareStagedDatabases,
  type VerifiedDataRootBackup,
  verifyDataRootBackup,
} from './data-root-backup.js';
import {
  type RestoreReconciliationReport,
  reconcileStagedRestoreEndings,
  resolveReplacesSource,
} from './data-root-restore-endings.js';

const STOPPED_HOLD_GUIDE = 'See Recover A Stopped Restore Hold in the NanoCore operations guide.';
const UNREADABLE_REPLACED_INVENTORY_NOTE =
  'The Workspaces and Users that exist only in the replaced Data Root could not be listed; inspect the kept directory before you remove it.';

/** Workspace that existed in the replaced Data Root and is absent from the restored Data Root. */
export interface ReplacedDataRootWorkspace {
  readonly id: string;
  readonly name: string | null;
  readonly lifecycleState: string;
}

/** User that existed in the replaced Data Root and is absent from the restored Data Root. */
export interface ReplacedDataRootUser {
  readonly id: string;
  readonly displayName: string;
  readonly status: string;
}

/** Operator summary for the replaced Data Root kept beside the restored target. */
export interface ReplacedDataRootInfo {
  readonly path: string;
  readonly sizeBytes: number | null;
  readonly removeCommand: string;
  readonly inventoryStatus: 'listed' | 'unreadable';
  readonly inventoryNote: string | null;
  readonly workspacesOnlyInReplaced: readonly ReplacedDataRootWorkspace[];
  readonly usersOnlyInReplaced: readonly ReplacedDataRootUser[];
}

/** Verified restore result including the kept replaced Data Root and access reconciliation report. */
export interface RestoreDataRootBackupResult extends VerifiedDataRootBackup {
  /** Kept copy of the replaced Data Root beside the target, or null when restoring onto an empty target. */
  readonly replacedDataRoot: ReplacedDataRootInfo | null;
  /** Access-ending reconciliation counts, Audit event ID, and operator notices. */
  readonly reconciliation: RestoreReconciliationReport;
}

/** Input for restoring one verified data-root backup. */
export interface RestoreDataRootBackupInput {
  /** Backup root to verify and restore from. */
  backupRoot: string;
  /** Target data root to replace. */
  dataRoot: string;
  /** Optional same-filesystem staging root. Defaults beside `dataRoot`. */
  stagingRoot?: string;
  /** Exclusive target lock whose ownership restore extends to the staged publication inode. */
  targetLock?: DataRootLock;
  /** Admission lock held before backup admission; always validated, promoted, and retained under replacement exclusion. */
  admissionLock?: DataRootLock;
  /** When true, acquires a new runtime lock under replacement exclusion when no target directory existed yet. */
  promoteTargetLock?: boolean;
  /** Whether the target held existing deployment data before the CLI created its lock directory. */
  replaceExistingTarget?: boolean;
  /** Explicit replaced Data Root path or `'none'` when the target does not identify the same deployment. */
  replaces?: string;
  /** Unreadable owner identifiers explicitly accepted for backup access by the operator. */
  allowBackupAccessFor?: readonly string[];
}

interface RestoreInProgressMarker {
  readonly dataRoot: string;
  readonly replacedRoot: string | null;
  readonly stagingRoot: string;
  readonly backupId: string;
}

/**
 * Returns true when `dataRoot` contains at least one non-directory entry (or cannot be proved empty).
 *
 * A directory tree with only empty subdirectories (such as a lock shell left by an earlier failed
 * run) is treated as empty; unreadable entries fail closed as non-empty so restore never discards
 * an existing deployment.
 */
export function hasExistingDataRootContent(dataRoot: string): boolean {
  return hasDataRootContentExceptLock(dataRoot, false);
}

/** True when `dataRoot` holds any file/non-directory entry (optionally ignoring only `server/runtime/nanocore.lock`). */
function hasDataRootContentExceptLock(dataRoot: string, ignoreRuntimeLock: boolean): boolean {
  let entry: fsSync.Stats | undefined;
  try {
    entry = fsSync.lstatSync(dataRoot, { throwIfNoEntry: false });
  } catch {
    return true;
  }
  if (!entry) return false;
  if (!entry.isDirectory()) return true;
  const runtimeLockPath = ignoreRuntimeLock ? dataRootLockPath(dataRoot) : null;
  const pending = [dataRoot];
  while (pending.length > 0) {
    const current = pending.pop()!;
    try {
      for (const name of fsSync.readdirSync(current)) {
        const childPath = join(current, name);
        const stat = fsSync.lstatSync(childPath);
        if (stat.isDirectory()) {
          pending.push(childPath);
        } else if (!(runtimeLockPath !== null && childPath === runtimeLockPath && stat.isFile())) {
          return true;
        }
      }
    } catch {
      return true;
    }
  }
  return false;
}

export { assertDataRootRestoreRecoveryClear };

/** Backup root and verified inventory admitted for restore before touching the destination. */
export interface AdmittedDataRootBackup {
  readonly backupRoot: string;
  readonly verified: VerifiedDataRootBackup;
}

/**
 * Resolves a backup root and runs the shared backup verification owner before touching any
 * destination directory or lock file.
 */
export async function admitBackupForRestore(
  backupRootInput: string
): Promise<AdmittedDataRootBackup> {
  const backupRoot = await fsPromises.realpath(backupRootInput);
  const verified = await verifyDataRootBackup(backupRoot);
  return { backupRoot, verified };
}

/**
 * Restores one verified backup by replacing the target data root and keeping any replaced root.
 *
 * @param input Backup root, target data root, optional staging root, and optional exclusive target lock.
 * @returns Parsed backup manifest, checked inventory paths, and kept replaced-root report when applicable.
 * @throws Error when backup verification, free space, or staged replacement fails.
 */
export async function restoreDataRootBackup(
  input: RestoreDataRootBackupInput
): Promise<RestoreDataRootBackupResult> {
  const admitted = await admitBackupForRestore(input.backupRoot);
  return restoreAdmittedDataRootBackup(input, admitted);
}

/** Restores an already admitted backup without repeating inventory or baseline verification. */
export async function restoreAdmittedDataRootBackup(
  input: RestoreDataRootBackupInput,
  admitted: AdmittedDataRootBackup
): Promise<RestoreDataRootBackupResult> {
  const { backupRoot, verified } = admitted;
  const stagingInput = input.stagingRoot ?? `${input.dataRoot}.restore-staging`;
  // Resolve the parent while keeping the leaf entry that removal will act on.
  const stagingRoot = join(await resolveRestorePath(dirname(stagingInput)), basename(stagingInput));
  const previousRoot = `${input.dataRoot}.restore-previous`;
  const inProgressPath = `${input.dataRoot}.restore-in-progress`;
  const targetParent = dirname(resolve(input.dataRoot));
  const stagingParent = dirname(stagingRoot);
  const replacedId = allocateUniqueReplacedId(input.dataRoot);
  const replacedRoot = `${input.dataRoot}.replaced-${replacedId}`;
  const emptyLockShell = `${input.dataRoot}.restore-empty-lock-${replacedId}`;

  await assertRestorePathsSeparate(
    input.backupRoot,
    backupRoot,
    stagingRoot,
    input.dataRoot,
    previousRoot,
    replacedRoot,
    inProgressPath
  );
  assertDataRootRestoreRecoveryClear(input.dataRoot);

  const swapState: {
    replaceExistingTarget: boolean;
    predecessor: 'original' | 'unacknowledged' | 'moved';
    published: boolean;
  } = {
    replaceExistingTarget: false,
    predecessor: 'original',
    published: false,
  };
  let activeTargetLock: DataRootLock | undefined = input.targetLock;
  let promotedTargetLock: DataRootLock | undefined;
  let directTargetLock: DataRootLock | undefined;
  let publicationLock: DataRootLock | undefined;
  let replacesLock: DataRootLock | undefined;
  let releaseTargetLockRetention: (() => void) | undefined;
  let targetLockReleased = false;
  let reconciliation!: RestoreReconciliationReport;

  try {
    if (activeTargetLock && input.admissionLock) {
      throw new Error('Restore accepts either targetLock or admissionLock, not both.');
    }
    if (
      !activeTargetLock &&
      !input.admissionLock &&
      fsSync.lstatSync(input.dataRoot, { throwIfNoEntry: false })?.isDirectory()
    ) {
      try {
        directTargetLock = acquireAdmissionDataRootLock(input.dataRoot);
      } catch (lockError) {
        if (lockError instanceof DataRootLockError) {
          throw new Error(
            `Refusing to restore while NanoCore appears to be running: ${dataRootLockPath(input.dataRoot)}`,
            { cause: lockError }
          );
        }
        throw lockError;
      }
    }

    await withDataRootReplacementExclusion(input.dataRoot, async () => {
      swapState.replaceExistingTarget =
        input.replaceExistingTarget ?? hasExistingDataRootContent(input.dataRoot);

      if ((input.promoteTargetLock || input.admissionLock) && !activeTargetLock) {
        const lockPath = dataRootLockPath(input.dataRoot);
        try {
          if (input.admissionLock) {
            promotedTargetLock = promoteAdmissionDataRootLock(input.admissionLock, input.dataRoot, {
              bootId: randomUUID(),
            });
          } else {
            ensureCanonicalDirectory(dirname(lockPath), 0o777, 'retry-creation');
            promotedTargetLock = acquireDataRootLock(input.dataRoot, { bootId: randomUUID() });
            if (
              !swapState.replaceExistingTarget &&
              hasDataRootContentExceptLock(input.dataRoot, true)
            ) {
              swapState.replaceExistingTarget = true;
            }
          }
          activeTargetLock = promotedTargetLock;
        } catch (lockError) {
          if (lockError instanceof DataRootLockError) {
            throw new Error(
              `Refusing to restore while NanoCore appears to be running: ${lockPath}`,
              { cause: lockError }
            );
          }
          throw lockError;
        }
      }

      if (activeTargetLock) {
        const retention = retainDataRootLock(activeTargetLock, input.dataRoot);
        if (!retention) throw new Error('Restore target lock does not match the target data root.');
        releaseTargetLockRetention = retention;
      }

      const moveAsidePath = swapState.replaceExistingTarget ? replacedRoot : emptyLockShell;

      ensureCanonicalDirectory(targetParent, 0o777, 'retry-creation');
      if (stagingParent !== targetParent)
        ensureCanonicalDirectory(stagingParent, 0o777, 'retry-creation');

      // Resolve --replaces under exclusion before copying so bad sources fail fast and free-space checks include private inspection copies.
      const replacesSource = resolveReplacesSource({
        backupRoot,
        dataRoot: input.dataRoot,
        stagingRoot,
        replaceExistingTarget: swapState.replaceExistingTarget,
        sourceDeploymentId: verified.manifest.sourceDeploymentId,
        replaces: input.replaces,
      });

      // Remove any leftover staging tree from an interrupted copy before measuring free disk space.
      fsSync.rmSync(stagingRoot, { recursive: true, force: true });
      const admittedDatabases = new Set<string>(
        verified.manifest.contentInventory
          .map(({ path }) => path)
          .filter(isAdmittedDataRootDatabasePath)
      );
      const stagedInventory = verified.manifest.contentInventory.filter(
        ({ path }) =>
          classifyDataRootBackupPath(path, { kind: 'file', admittedDatabases }).action === 'include'
      );
      await assertRestoreFreeSpace(
        stagingParent,
        backupRoot,
        stagedInventory,
        replacesSource.replacedPath
      );
      copyFilteredDataRootBackupTree(backupRoot, stagingRoot, admittedDatabases);

      try {
        if (
          readDataRootLayoutMarker(stagingRoot).deploymentId !==
          verified.manifest.sourceDeploymentId
        )
          throw new Error('Backup manifest deployment does not match the staged Data Root.');
        await prepareStagedDatabases(stagingRoot, stagedInventory);
        if (replacesSource.mode === 'target') {
          await assertTargetOwnersCovered(stagedInventory, input.dataRoot);
        }
        if (replacesSource.lockDistinctPath) {
          assertPathOutsideRoot(
            replacesSource.lockDistinctPath,
            stagingRoot,
            'Replaced data root must be outside the restore staging root.'
          );
          assertPathOutsideRoot(
            replacesSource.lockDistinctPath,
            backupRoot,
            'Replaced data root must be outside the backup root.'
          );
          assertPathOutsideRoot(
            replacesSource.lockDistinctPath,
            replacedRoot,
            'Replaced data root must be separate from the newly kept replaced data root.'
          );
          try {
            replacesLock = acquireReadOnlyDataRootLock(replacesSource.lockDistinctPath);
          } catch (lockError) {
            if (lockError instanceof DataRootLockError) {
              throw new Error(
                `Refusing to restore because the replaced Data Root appears to be in use by NanoCore: ${replacesSource.lockDistinctPath}`,
                { cause: lockError }
              );
            }
            throw lockError;
          }
        }
        const backupCreatedAt = verified.manifest.backupCompletedAt ?? verified.manifest.createdAt;
        reconciliation = await reconcileStagedRestoreEndings({
          stagingRoot,
          replacesSource,
          backupId: verified.manifest.id,
          backupCreatedAt,
          backupStartedAt: verified.manifest.backupStartedAt ?? verified.manifest.createdAt,
          allowBackupAccessFor: input.allowBackupAccessFor,
        });
        if (activeTargetLock) {
          const publicationLockPath = dataRootLockPath(stagingRoot);
          ensureCanonicalDirectory(dirname(publicationLockPath), 0o777, 'retry-creation');
          publicationLock = acquireDataRootLock(stagingRoot, { bootId: randomUUID() });
        }
        try {
          invalidateWorkspaceLifecycleProjection(input.dataRoot);
          if (!(await canonicalDatabasesAreAtRest(stagingRoot))) {
            const unsettled = await findUncleanDatabaseScopes(stagingRoot);
            const scopeDetail =
              unsettled && unsettled.length > 0 ? ` (${unsettled.join(', ')})` : '';
            throw new Error(
              `Staged restore backup is not proved closed at rest${scopeDetail}: ${resolve(stagingRoot)}`
            );
          }
          syncCanonicalTree(stagingRoot);
          syncCanonicalDirectory(stagingParent);

          writeRestoreInProgressMarker(inProgressPath, {
            dataRoot: resolve(input.dataRoot),
            replacedRoot: swapState.replaceExistingTarget ? resolve(replacedRoot) : null,
            stagingRoot: resolve(stagingRoot),
            backupId: verified.manifest.id,
          });
          syncCanonicalDirectory(targetParent);

          if (fsSync.existsSync(input.dataRoot)) {
            fsSync.renameSync(input.dataRoot, moveAsidePath);
            swapState.predecessor = 'unacknowledged';
            if (activeTargetLock) rebindDataRootLock(activeTargetLock, moveAsidePath);
            if (swapState.replaceExistingTarget) enforcePrivateDirectoryMode(replacedRoot);
            syncCanonicalDirectory(targetParent);
            swapState.predecessor = 'moved';
          }
          fsSync.renameSync(stagingRoot, input.dataRoot);
          swapState.published = true;
          if (publicationLock) rebindDataRootLock(publicationLock, input.dataRoot);
        } catch (error) {
          if (swapState.published) {
            const keptDetail =
              swapState.replaceExistingTarget && swapState.predecessor === 'moved'
                ? ` and kept the replaced Data Root complete at ${resolve(replacedRoot)}`
                : '';
            throw new Error(
              `Restore published ${resolve(input.dataRoot)}${keptDetail}, but finishing lock rebind failed. ${STOPPED_HOLD_GUIDE}`,
              { cause: error }
            );
          }
          if (swapState.predecessor === 'unacknowledged') {
            const keptTarget = resolve(moveAsidePath);
            throw new Error(
              `Restore stopped while moving the replaced Data Root to ${keptTarget}; staging tree remains at ${resolve(stagingRoot)}. Recovery is required. ${STOPPED_HOLD_GUIDE}`,
              { cause: error }
            );
          }
          if (swapState.predecessor === 'moved' && !swapState.published) {
            try {
              fsSync.renameSync(moveAsidePath, input.dataRoot);
              if (activeTargetLock) rebindDataRootLock(activeTargetLock, input.dataRoot);
              syncCanonicalDirectory(targetParent);
              fsSync.rmSync(stagingRoot, { recursive: true, force: true });
              removeRestoreInProgressMarker(inProgressPath, targetParent);
            } catch (rollbackError) {
              const keptTarget = resolve(moveAsidePath);
              throw new Error(
                `Restore failed before publishing ${resolve(input.dataRoot)} and rolling back failed. The replaced Data Root remains complete at ${keptTarget}; staging tree remains at ${resolve(stagingRoot)}. ${STOPPED_HOLD_GUIDE}`,
                { cause: rollbackError }
              );
            }
            throw error;
          }
          throw error;
        }

        // Either parent sync can fail after publication. Keep the marker until both succeed.
        try {
          syncCanonicalDirectory(targetParent);
          if (stagingParent !== targetParent) syncCanonicalDirectory(stagingParent);
        } catch (syncError) {
          const keptDetail =
            swapState.replaceExistingTarget && swapState.predecessor === 'moved'
              ? ` and kept the replaced Data Root complete at ${resolve(replacedRoot)}`
              : '';
          throw new Error(
            `Restore published ${resolve(input.dataRoot)}${keptDetail}, but syncing the parent directory failed. ${STOPPED_HOLD_GUIDE}`,
            { cause: syncError }
          );
        }

        // Release the lock on the moved-aside root before removing the empty shell or measuring the kept root.
        if (activeTargetLock && !targetLockReleased) {
          releaseTargetLockRetention?.();
          releaseTargetLockRetention = undefined;
          releaseReplacedDataRootLock(activeTargetLock);
          targetLockReleased = true;
        }
        if (directTargetLock) {
          directTargetLock.release();
          directTargetLock = undefined;
        }

        if (!swapState.replaceExistingTarget && swapState.predecessor === 'moved') {
          const shellHasContent = hasDataRootContentExceptLock(
            emptyLockShell,
            Boolean(activeTargetLock)
          );
          if (shellHasContent) {
            fsSync.renameSync(emptyLockShell, replacedRoot);
            enforcePrivateDirectoryMode(replacedRoot);
            syncCanonicalDirectory(targetParent);
            swapState.replaceExistingTarget = true;
          } else {
            fsSync.rmSync(emptyLockShell, { recursive: true, force: true });
          }
        }
        removeRestoreInProgressMarker(inProgressPath, targetParent);
      } catch (error) {
        if (!swapState.published && swapState.predecessor === 'original') {
          fsSync.rmSync(stagingRoot, { recursive: true, force: true });
          removeRestoreInProgressMarker(inProgressPath, targetParent);
        }
        throw error;
      }
    });

    const replacedDataRoot =
      swapState.replaceExistingTarget && swapState.predecessor === 'moved'
        ? await buildReplacedDataRootInfo(resolve(replacedRoot), resolve(input.dataRoot))
        : null;

    return { ...verified, replacedDataRoot, reconciliation };
  } finally {
    try {
      if (replacesLock) replacesLock.release();
    } finally {
      try {
        if (publicationLock) releaseReplacedDataRootLock(publicationLock);
      } finally {
        try {
          if (promotedTargetLock && !targetLockReleased) {
            releaseReplacedDataRootLock(promotedTargetLock);
          }
        } finally {
          try {
            if (directTargetLock) directTargetLock.release();
          } finally {
            releaseTargetLockRetention?.();
          }
        }
      }
    }
  }
}

/** Verifies destination free space before copying or moving any files, including private inspection copies. */
async function assertRestoreFreeSpace(
  stagingParent: string,
  backupRoot: string,
  stagedInventory: readonly { readonly bytes: number }[],
  replacedRoot: string | null
): Promise<void> {
  const manifestPath = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
  const manifestBytes = BigInt(fsSync.lstatSync(manifestPath).size);
  const backupBytes = stagedInventory.reduce(
    (sum, entry) => sum + BigInt(entry.bytes),
    manifestBytes
  );
  const backupPeakDbBytes = measurePeakSqliteFamilyBytes(backupRoot);
  const replacedPeakDbBytes = measurePeakSqliteFamilyBytes(replacedRoot);
  let peakPrivateCopyBytes = backupPeakDbBytes;
  if (replacedPeakDbBytes > peakPrivateCopyBytes) {
    peakPrivateCopyBytes = replacedPeakDbBytes;
  }
  const requiredBytes = backupBytes + peakPrivateCopyBytes;
  const stats = await fsPromises.statfs(stagingParent, { bigint: true });
  const availableBytes = stats.bsize > 0n && stats.bavail >= 0n ? stats.bavail * stats.bsize : 0n;
  if (stats.bsize <= 0n || stats.bavail < 0n || availableBytes < requiredBytes) {
    throw new Error(
      `Not enough free disk space on ${stagingParent} to restore while keeping the replaced Data Root: ${requiredBytes} bytes required, ${availableBytes} bytes available. Free space or remove an older kept replaced Data Root, then try again.`
    );
  }
}

const REPLACED_STAMP_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{8}$/;

/** Formats epoch milliseconds as compact UTC `YYYYMMDDTHHMMSSZ` (16-char fixed-width lexical order). */
function formatUtcStamp(epochMs: number): string {
  return new Date(epochMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** Advances one `YYYYMMDDTHHMMSSZ` stamp by one UTC second. */
function incrementUtcStampSecond(stamp: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp);
  if (!match) throw new Error(`Invalid UTC restore stamp: ${stamp}`);
  const ms = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]) + 1
  );
  return formatUtcStamp(ms);
}

/**
 * Returns the kept replaced Data Root that was replaced last beside `dataRoot`, by lexical order
 * of its `<data-root>.replaced-<YYYYMMDDTHHMMSSZ>-<8hex>` name, independent of filesystem timestamps.
 */
export function findLatestKeptReplacedRoot(dataRoot: string): string | null {
  const resolved = resolve(dataRoot);
  const targetParent = dirname(resolved);
  const prefix = `${basename(resolved)}.replaced-`;
  const candidates = readLayoutDirectory(targetParent)
    .map((entry) => entry.name)
    .filter((name) => name.startsWith(prefix) && REPLACED_STAMP_RE.test(name.slice(prefix.length)))
    .sort(compareCodeUnits);
  const latest = candidates.at(-1);
  return latest ? join(targetParent, latest) : null;
}

/**
 * Allocates a unique `<YYYYMMDDTHHMMSSZ>-<8hex>` suffix whose UTC second is the later of now
 * and one second after the last kept replaced root, so lexical order matches replacement order.
 */
function allocateUniqueReplacedId(dataRoot: string): string {
  const latest = findLatestKeptReplacedRoot(dataRoot);
  let stamp = formatUtcStamp(Date.now());
  if (latest) {
    const prefix = `${basename(resolve(dataRoot))}.replaced-`;
    const latestStamp = basename(latest).slice(prefix.length, prefix.length + 16);
    const minNextStamp = incrementUtcStampSecond(latestStamp);
    if (compareCodeUnits(minNextStamp, stamp) > 0) {
      stamp = minNextStamp;
    }
  }
  return `${stamp}-${randomBytes(4).toString('hex')}`;
}

/** Strips any group or world permissions from the kept root without widening owner bits. */
function enforcePrivateDirectoryMode(directory: string): void {
  const mode = fsSync.lstatSync(directory).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    fsSync.chmodSync(directory, mode & 0o700);
  }
}

/** Writes and fsyncs the in-progress restore hold marker. */
function writeRestoreInProgressMarker(path: string, marker: RestoreInProgressMarker): void {
  const fd = fsSync.openSync(path, 'wx', 0o600);
  try {
    fsSync.writeFileSync(fd, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    fsSync.fsyncSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
}

/** Removes the in-progress restore hold marker when present and syncs its parent directory. */
function removeRestoreInProgressMarker(path: string, targetParent: string): void {
  if (!fsSync.existsSync(path)) return;
  fsSync.rmSync(path, { force: true });
  syncCanonicalDirectory(targetParent);
}

/** Builds the operator report for the kept replaced Data Root without ever failing the restore. */
async function buildReplacedDataRootInfo(
  replacedRoot: string,
  restoredRoot: string
): Promise<ReplacedDataRootInfo> {
  const sizeBytes = measureRegularTreeBytes(replacedRoot);
  const removeCommand = `rm -rf -- ${shellQuotePosix(replacedRoot)}`;
  try {
    const [replacedListing, restoredListing] = await Promise.all([
      listDataRootEntitiesReadOnly(replacedRoot),
      listDataRootEntitiesReadOnly(restoredRoot),
    ]);
    if (!replacedListing || !restoredListing) {
      return {
        path: replacedRoot,
        sizeBytes,
        removeCommand,
        inventoryStatus: 'unreadable',
        inventoryNote: UNREADABLE_REPLACED_INVENTORY_NOTE,
        workspacesOnlyInReplaced: [],
        usersOnlyInReplaced: [],
      };
    }
    const restoredWorkspaceIds = new Set(restoredListing.workspaces.map((entry) => entry.id));
    const restoredUserIds = new Set(restoredListing.users.map((entry) => entry.id));
    return {
      path: replacedRoot,
      sizeBytes,
      removeCommand,
      inventoryStatus: 'listed',
      inventoryNote: null,
      workspacesOnlyInReplaced: replacedListing.workspaces.filter(
        (entry) => !restoredWorkspaceIds.has(entry.id)
      ),
      usersOnlyInReplaced: replacedListing.users.filter((entry) => !restoredUserIds.has(entry.id)),
    };
  } catch {
    return {
      path: replacedRoot,
      sizeBytes,
      removeCommand,
      inventoryStatus: 'unreadable',
      inventoryNote: UNREADABLE_REPLACED_INVENTORY_NOTE,
      workspacesOnlyInReplaced: [],
      usersOnlyInReplaced: [],
    };
  }
}

/** Sums regular-file bytes in a directory tree without following symlinks; returns null when unreadable. */
function measureRegularTreeBytes(root: string): number | null {
  let total = 0;
  const pending = [root];
  try {
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const entry of fsSync.readdirSync(current, { withFileTypes: true })) {
        const entryPath = join(current, entry.name);
        const stat = fsSync.lstatSync(entryPath);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          pending.push(entryPath);
        } else if (stat.isFile()) {
          total += stat.size;
        }
      }
    }
    return total;
  } catch {
    return null;
  }
}

/** Single-quotes a POSIX path safely for operator shell commands. */
function shellQuotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Rejects paths that are equal to or nested under a root.
 *
 * @param path Candidate path.
 * @param root Root path that must not contain the candidate.
 * @param message Error message.
 * @throws Error when the candidate is equal to or inside the root.
 */
function assertPathOutsideRoot(path: string, root: string, message: string): void {
  const candidate = resolve(path);
  const parent = resolve(root);
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;

  if (candidate === parent || candidate.startsWith(prefix)) {
    throw new Error(message);
  }
}

/**
 * Refuses overlapping restore paths before restore creates, clears or moves any of them.
 *
 * Invariant: after resolving aliases, the backup and every entry its supplied path traverses lie
 * outside each restore root, and the restore roots lie outside the backup and each other. A parent
 * component applies to the directory reached after the preceding alias, as the operating system does.
 * Publication renames staging and the target away, so no entry the supplied target traverses is
 * staging or lies inside it, and no entry its parent traverses is the target or lies inside it.
 * Every entry the derived predecessor, replaced root, and hold marker traverse before their leaf
 * is also a target entry, and the root comparisons cover those leaves.
 */
async function assertRestorePathsSeparate(
  backupInput: string,
  backupRoot: string,
  stagingRoot: string,
  targetRoot: string,
  previousRoot: string,
  replacedRoot: string,
  inProgressPath: string
): Promise<void> {
  const backupEntries = [...(await traversedPathEntries(backupInput)), backupRoot];
  const restoreRoots = [
    ['Restore staging root', stagingRoot],
    ['Target data root', targetRoot],
    ['Predecessor root', previousRoot],
    ['Replaced data root', replacedRoot],
    ['Restore hold marker', inProgressPath],
  ] as const;
  const roots: [string, string][] = [];
  for (const [name, path] of restoreRoots) {
    // Compare both the entry restore acts on and, for an alias, its destination.
    const entry = join(await resolveRestorePath(dirname(path)), basename(path));
    roots.push([name, entry], [name, await resolveRestorePath(entry)]);
  }

  for (const [name, root] of roots) {
    for (const entry of backupEntries) {
      assertPathOutsideRoot(entry, root, `Backup root must be outside the ${name.toLowerCase()}.`);
    }
    assertPathOutsideRoot(root, backupRoot, `${name} must be outside the backup root.`);
    for (const [otherName, other] of roots) {
      const message = `${name} must be separate from the ${otherName.toLowerCase()}.`;
      if (otherName !== name) assertPathOutsideRoot(root, other, message);
    }
  }
  const message = 'Target data root lookup must not pass through the restore staging root.';
  for (const entry of await traversedPathEntries(targetRoot)) {
    assertPathOutsideRoot(entry, stagingRoot, message);
  }
  const targetEntry = join(await resolveRestorePath(dirname(targetRoot)), basename(targetRoot));
  const targetMessage = 'Target data root lookup must not pass through the target data root.';
  for (const entry of await traversedPathEntries(dirname(targetRoot))) {
    assertPathOutsideRoot(entry, targetEntry, targetMessage);
  }
}

/**
 * Lists the start directory and each entry the operating system visits to resolve a path.
 *
 * A missing entry can appear later only as a directory that restore creates, so the walk continues
 * through it as an ordinary directory.
 *
 * @param path Path as supplied.
 * @returns Entries in visit order, including the entries inside each followed alias.
 */
async function traversedPathEntries(path: string): Promise<string[]> {
  const separator = sep === '\\' ? /[\\/]/ : sep;
  const pathRoot = parse(path).root;
  let directory = pathRoot ? resolve(pathRoot) : process.cwd();
  const entries = [directory];
  const pending = path.slice(pathRoot.length).split(separator);
  let links = 0;

  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    const entry = join(directory, name);
    entries.push(entry);
    const stat = await fsPromises.lstat(entry).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat?.isSymbolicLink()) {
      directory = entry;
      continue;
    }
    // Linux follows at most 40 links in one resolution.
    if (++links > 40) throw new Error(`Restore path follows too many aliases: ${path}`);
    const target = await fsPromises.readlink(entry);
    const targetRoot = parse(target).root;
    if (targetRoot) directory = resolve(targetRoot);
    pending.unshift(...target.slice(targetRoot.length).split(separator));
  }
  return entries;
}

/** Resolves the existing portion of a restore path before appending any missing leaf entries. */
async function resolveRestorePath(path: string): Promise<string> {
  try {
    return await fsPromises.realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error;
    return join(await resolveRestorePath(parent), basename(path));
  }
}

/**
 * Copies only the non-rebuildable backup set from a verified backup tree into staging, preserving
 * regular-file and directory modes while stripping legacy excluded directories, exact DB -shm
 * sidecars, and empty bootstrap-token files from released v1 backups through storage/backup-set.ts.
 */
function copyFilteredDataRootBackupTree(
  sourceRoot: string,
  destinationRoot: string,
  admittedDatabases: ReadonlySet<string>
): void {
  const source = resolve(sourceRoot);
  const destination = resolve(destinationRoot);
  const rootStat = fsSync.lstatSync(source);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Copy source must be a real directory: ${source}`);
  }
  fsSync.rmSync(destination, { recursive: true, force: true });
  fsSync.mkdirSync(dirname(destination), { recursive: true });
  fsSync.mkdirSync(destination, { mode: 0o700 });
  fsSync.chmodSync(destination, 0o700);

  const directories: Array<{ readonly path: string; readonly mode: number }> = [
    { path: destination, mode: rootStat.mode & 0o7777 },
  ];

  const visit = (relDir: string): void => {
    const srcDir = relDir ? join(source, relDir) : source;
    const names = fsSync.readdirSync(srcDir).sort(compareCodeUnits);
    for (const name of names) {
      const relPath = relDir ? `${relDir}/${name}` : name;
      const srcPath = join(source, relPath);
      const destPath = join(destination, relPath);
      const stat = fsSync.lstatSync(srcPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Copy source contains symbolic link: ${srcPath}`);
      }
      if (stat.isDirectory()) {
        const decision = classifyDataRootBackupPath(relPath, {
          kind: 'directory',
          admittedDatabases,
        });
        if (decision.action === 'refuse') {
          throw new Error(`Cannot restore unresolved backup path: ${relPath}`);
        }
        if (decision.action === 'exclude') continue;
        if (relPath === 'workspaces/.restore') {
          // Empty restore namespace in an older backup is harmless; visit inside so any leftover slot refuses.
          visit(relPath);
          continue;
        }
        fsSync.mkdirSync(destPath, { mode: 0o700 });
        directories.push({ path: destPath, mode: stat.mode & 0o7777 });
        visit(relPath);
      } else if (stat.isFile()) {
        const decision = classifyDataRootBackupPath(relPath, {
          kind: 'file',
          admittedDatabases,
        });
        if (decision.action === 'refuse') {
          throw new Error(`Cannot restore unresolved backup path: ${relPath}`);
        }
        if (decision.action === 'exclude') continue;
        fsSync.copyFileSync(srcPath, destPath);
        fsSync.chmodSync(destPath, stat.mode & 0o7777);
      } else {
        throw new Error(`Copy source contains unsupported file type: ${srcPath}`);
      }
    }
  };
  visit('');

  for (const directory of directories.reverse()) {
    fsSync.chmodSync(directory.path, directory.mode);
  }
}
