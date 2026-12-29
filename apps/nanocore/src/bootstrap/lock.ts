import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { ensureCanonicalDirectory, readCanonicalTextFile } from '@openkit/storage';
import { resolveDataRootPath } from '../storage/fs-layout.js';

const LOCK_FILE_NAME = 'nanocore.lock';
const LOCK_CONFLICT_EXIT_CODE = 75;
const HOST_OPERATOR_LOCK_BOOT_ID_PATTERN =
  /^operator-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** Verified active kernel-locked host-operator lock identity for one Data Root. */
export interface VerifiedHostOperatorDataRootLock {
  readonly bootId: string;
  readonly pid: number;
}

/** Input for acquiring the data-root instance lock. */
export interface DataRootLockInput {
  /** Boot id for the process that owns the lock. */
  bootId: string;
  /** Optional process id override for diagnostic metadata in tests. */
  pid?: number;
  /** Optional clock override for tests. */
  now?: () => string;
}

/** Active data-root lock handle. */
export interface DataRootLock {
  /** Summary of how the lock was acquired. */
  acquisition: DataRootLockAcquisition;
  /** Absolute lockfile path, also used for diagnostic metadata. */
  path: string;
  /** Removes diagnostic metadata and releases kernel ownership. */
  release(): void;
}

const liveDataRootLocks = new WeakMap<DataRootLock, (path: string) => (() => void) | null>();
const dataRootLockRebinds = new WeakMap<DataRootLock, (dataRoot: string) => void>();
const admissionDataRootLocks = new WeakMap<
  DataRootLock,
  { dataRootFd: number; runtimeFd: number | null; dataRoot: string }
>();

/** Keeps this exact acquired root locked until a trusted storage operation has settled. */
export function retainDataRootLock(lock: DataRootLock, dataRoot: string): (() => void) | null {
  return liveDataRootLocks.get(lock)?.(dataRootLockPath(dataRoot)) ?? null;
}

/** Rebinds holder-metadata paths after a trusted operation renames the locked data root. */
export function rebindDataRootLock(lock: DataRootLock, dataRoot: string): void {
  const rebind = dataRootLockRebinds.get(lock);
  if (!rebind) throw new Error('Data Root lock is not active.');
  rebind(dataRoot);
}

/** Durable-safe summary of one data-root lock acquisition. */
export interface DataRootLockAcquisition {
  /** Lock acquisition outcome. */
  status: 'acquired' | 'stale_broken';
  /** Absolute lockfile path, also used for diagnostic metadata. */
  lockPath: string;
  /** Previous stale metadata replaced after kernel ownership was acquired. */
  staleHolder: unknown | null;
}

interface DataRootLockRecord {
  schemaVersion: 1;
  bootId: string;
  pid: number;
  hostname: string;
  createdAt: string;
  updatedAt: string;
}

/** Error thrown when another NanoCore holder owns the data root. */
export class DataRootLockError extends Error {
  /** Existing holder metadata when the lockfile could be read. */
  public readonly holder: unknown;

  /**
   * Creates a data-root lock error.
   *
   * @param lockPath Holder-metadata path for the unavailable data-root lock.
   * @param holder Existing holder metadata.
   */
  public constructor(lockPath: string, holder: unknown) {
    super(`NanoCore data root is already locked: ${lockPath}`);
    this.name = 'DataRootLockError';
    this.holder = holder;
  }
}

/**
 * Returns the diagnostic holder-metadata path for one data root.
 *
 * @param dataRoot NanoCore data root.
 * @returns Absolute or relative holder-metadata path.
 */
export function dataRootLockPath(dataRoot: string): string {
  return resolveDataRootPath(dataRoot, 'server', 'runtime', LOCK_FILE_NAME);
}

/**
 * Holds the kernel-backed whole-data-root lock until release or process death.
 *
 * @param dataRoot NanoCore data root.
 * @param input Lock owner input.
 * @returns Lock handle retained until orderly shutdown.
 */
export function acquireDataRootLock(dataRoot: string, input: DataRootLockInput): DataRootLock {
  const lockPath = dataRootLockPath(dataRoot);
  const fd = openSync(dirname(lockPath), 'r');
  try {
    // Lock the existing runtime directory; metadata can keep its stopped-server lifecycle.
    // flock locks the inherited open file description; Node retains it after this utility exits.
    // Unlike process-owned fcntl locks, unrelated metadata reads cannot release this ownership.
    flockExclusive(fd, lockPath);
    if (!sameDirectoryInode(fd, dirname(lockPath))) {
      throw new DataRootLockError(lockPath, readLockRecord(lockPath));
    }
    const stale = existsSync(lockPath);
    const staleHolder = stale ? readLockRecord(lockPath) : null;
    const now = input.now ?? (() => new Date().toISOString());
    const record: DataRootLockRecord = {
      schemaVersion: 1,
      bootId: input.bootId,
      pid: input.pid ?? process.pid,
      hostname: hostname(),
      createdAt: now(),
      updatedAt: now(),
    };
    if (!sameDirectoryInode(fd, dirname(lockPath))) {
      throw new DataRootLockError(lockPath, readLockRecord(lockPath));
    }
    // Written once: the kernel lock says that the holder lives, and a slow disk must not stop Core.
    writeLockRecord(lockPath, record);
    return bindOwnedDataRootLock(
      fd,
      lockPath,
      {
        status: stale ? 'stale_broken' : 'acquired',
        lockPath,
        staleHolder,
      },
      record
    );
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Holds the kernel-backed whole-data-root lock without writing any files, so boot can decide
 * whether a root is admitted before creating `server/runtime` or `nanocore.lock`.
 *
 * @param dataRoot NanoCore data root.
 * @returns Lock handle whose release closes the kernel flock descriptor without touching disk.
 */
export function acquireAdmissionDataRootLock(dataRoot: string): DataRootLock {
  const lockPath = dataRootLockPath(dataRoot);
  const runtimeDir = dirname(lockPath);
  if (!statDirectoryIfPresent(dataRoot)?.isDirectory()) {
    throw new Error(`Data Root directory does not exist: ${dataRoot}`);
  }
  const dataRootFd = openSync(dataRoot, 'r');
  let runtimeFd: number | null = null;
  try {
    // The data-root inode is always held so a later runtime directory cannot split ownership.
    flockExclusive(dataRootFd, lockPath);
    if (!sameDirectoryInode(dataRootFd, dataRoot)) {
      throw new DataRootLockError(lockPath, readLockRecord(lockPath));
    }
    if (statDirectoryIfPresent(runtimeDir)?.isDirectory()) {
      runtimeFd = openSync(runtimeDir, 'r');
      flockExclusive(runtimeFd, lockPath);
      if (!sameDirectoryInode(runtimeFd, runtimeDir)) {
        throw new DataRootLockError(lockPath, readLockRecord(lockPath));
      }
    }
    let released = false;
    const lock: DataRootLock = {
      acquisition: {
        status: 'acquired',
        lockPath,
        staleHolder: null,
      },
      path: lockPath,
      release() {
        if (released) return;
        released = true;
        const held = admissionDataRootLocks.get(lock);
        admissionDataRootLocks.delete(lock);
        if (!held) return;
        if (held.runtimeFd !== null) closeSync(held.runtimeFd);
        closeSync(held.dataRootFd);
      },
    };
    admissionDataRootLocks.set(lock, { dataRootFd, runtimeFd, dataRoot });
    return lock;
  } catch (error) {
    if (runtimeFd !== null) closeSync(runtimeFd);
    closeSync(dataRootFd);
    throw error;
  }
}

/**
 * Turns a held admission lock into the normal owned lock after the root is admitted.
 * Creates `server/runtime` only then, and keeps kernel ownership across that transition.
 *
 * @param admission Lock previously returned by {@link acquireAdmissionDataRootLock}.
 * @param dataRoot NanoCore data root.
 * @param input Lock owner input.
 * @returns Owned lock handle retained until orderly shutdown.
 */
export function promoteAdmissionDataRootLock(
  admission: DataRootLock,
  dataRoot: string,
  input: DataRootLockInput
): DataRootLock {
  const held = admissionDataRootLocks.get(admission);
  if (!held || held.dataRoot !== dataRoot) {
    throw new Error('Data Root admission lock is not active.');
  }
  const lockPath = dataRootLockPath(dataRoot);
  const runtimeDir = dirname(lockPath);
  ensureCanonicalDirectory(runtimeDir, 0o777, 'retry-creation');
  if (held.runtimeFd === null) {
    const runtimeFd = openSync(runtimeDir, 'r');
    try {
      flockExclusive(runtimeFd, lockPath);
      if (!sameDirectoryInode(runtimeFd, runtimeDir)) {
        throw new DataRootLockError(lockPath, readLockRecord(lockPath));
      }
    } catch (error) {
      closeSync(runtimeFd);
      throw error;
    }
    held.runtimeFd = runtimeFd;
  } else if (!sameDirectoryInode(held.runtimeFd, runtimeDir)) {
    throw new DataRootLockError(lockPath, readLockRecord(lockPath));
  }
  const runtimeFd = held.runtimeFd;
  if (runtimeFd === null) {
    throw new Error('Data Root admission lock did not take runtime ownership.');
  }
  admissionDataRootLocks.delete(admission);
  const stale = existsSync(lockPath);
  const staleHolder = stale ? readLockRecord(lockPath) : null;
  const now = input.now ?? (() => new Date().toISOString());
  const record: DataRootLockRecord = {
    schemaVersion: 1,
    bootId: input.bootId,
    pid: input.pid ?? process.pid,
    hostname: hostname(),
    createdAt: now(),
    updatedAt: now(),
  };
  try {
    if (!sameDirectoryInode(runtimeFd, runtimeDir)) {
      throw new DataRootLockError(lockPath, readLockRecord(lockPath));
    }
    writeLockRecord(lockPath, record);
  } catch (error) {
    closeSync(runtimeFd);
    closeSync(held.dataRootFd);
    throw error;
  }
  closeSync(held.dataRootFd);
  return bindOwnedDataRootLock(
    runtimeFd,
    lockPath,
    {
      status: stale ? 'stale_broken' : 'acquired',
      lockPath,
      staleHolder,
    },
    record
  );
}

/**
 * Holds the kernel-backed whole-data-root lock without writing any files, so a stopped or
 * read-only Data Root (for example a kept replaced root on a read-only disk) stays fenced against
 * concurrent NanoCore starts until release.
 *
 * @param dataRoot NanoCore data root to hold read-only.
 * @returns Lock handle whose release closes the kernel flock descriptor without touching disk.
 */
export function acquireReadOnlyDataRootLock(dataRoot: string): DataRootLock {
  const lockPath = dataRootLockPath(dataRoot);
  const runtimeDir = dirname(lockPath);
  const runtimeStat = statDirectoryIfPresent(runtimeDir);
  const lockTargetDir = runtimeStat?.isDirectory() ? runtimeDir : dataRoot;
  const targetStat = runtimeStat?.isDirectory() ? runtimeStat : statDirectoryIfPresent(dataRoot);
  if (!targetStat?.isDirectory()) {
    throw new Error(`Replaced Data Root directory does not exist: ${dataRoot}`);
  }
  const fd = openSync(lockTargetDir, 'r');
  try {
    const attempt = spawnSync(
      'flock',
      ['--exclusive', '--nonblock', '--conflict-exit-code', String(LOCK_CONFLICT_EXIT_CODE), '3'],
      { stdio: ['ignore', 'ignore', 'pipe', fd], env: { PATH: process.env.PATH } }
    );
    if (attempt.error) throw attempt.error;
    if (attempt.status === LOCK_CONFLICT_EXIT_CODE) {
      throw new DataRootLockError(lockPath, readLockRecord(lockPath));
    }
    if (attempt.status !== 0) {
      throw new Error(`NanoCore data-root kernel locking failed (flock exit ${attempt.status}).`);
    }
    if (!sameDirectoryInode(fd, lockTargetDir)) {
      throw new DataRootLockError(lockPath, readLockRecord(lockPath));
    }
    let released = false;
    return {
      acquisition: {
        status: 'acquired',
        lockPath,
        staleHolder: null,
      },
      path: lockPath,
      release() {
        if (released) return;
        released = true;
        closeSync(fd);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Releases a lock after whole-root replacement may have moved or removed its diagnostic entry.
 *
 * @param lock Acquired lock to close.
 * @throws Error when diagnostic metadata removal fails for a reason other than prior replacement.
 */
export function releaseReplacedDataRootLock(lock: DataRootLock): void {
  try {
    lock.release();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function parseHostOperatorLockRecord(candidate: unknown): DataRootLockRecord | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  const record = candidate as Partial<DataRootLockRecord>;
  if (
    record.schemaVersion !== 1 ||
    typeof record.bootId !== 'string' ||
    !HOST_OPERATOR_LOCK_BOOT_ID_PATTERN.test(record.bootId) ||
    record.pid !== process.pid ||
    record.hostname !== hostname() ||
    typeof record.createdAt !== 'string' ||
    record.createdAt.length === 0 ||
    typeof record.updatedAt !== 'string' ||
    record.updatedAt.length === 0
  ) {
    return null;
  }
  return record as DataRootLockRecord;
}

/**
 * Proves that this exact process currently holds an active kernel `flock` lock on `dataRoot`
 * under a host-operator `operator-<uuid>` identity, refusing missing, symlinked, forged,
 * foreign-PID, or live-server locks.
 */
export function verifyLockedHostOperatorDataRootLock(
  dataRoot: string
): VerifiedHostOperatorDataRootLock | null {
  const lockPath = dataRootLockPath(dataRoot);
  const runtimeDir = dirname(lockPath);
  const entry = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!entry || !entry.isFile() || entry.isSymbolicLink()) return null;
  const initialRecord = parseHostOperatorLockRecord(readLockRecord(lockPath));
  if (!initialRecord) return null;

  let probeFd: number;
  try {
    probeFd = openSync(runtimeDir, 'r');
  } catch {
    return null;
  }
  try {
    if (!sameDirectoryInode(probeFd, runtimeDir)) return null;
    const probe = spawnSync(
      'flock',
      ['--exclusive', '--nonblock', '--conflict-exit-code', String(LOCK_CONFLICT_EXIT_CODE), '3'],
      { stdio: ['ignore', 'ignore', 'pipe', probeFd], env: { PATH: process.env.PATH } }
    );
    if (probe.error || probe.status !== LOCK_CONFLICT_EXIT_CODE) {
      return null;
    }
    if (!sameDirectoryInode(probeFd, runtimeDir)) return null;
  } finally {
    closeSync(probeFd);
  }

  const postEntry = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!postEntry || !postEntry.isFile() || postEntry.isSymbolicLink()) return null;
  const postRecord = parseHostOperatorLockRecord(readLockRecord(lockPath));
  if (!postRecord || !isSameLockRecord(postRecord, initialRecord)) return null;
  return { bootId: postRecord.bootId, pid: postRecord.pid };
}

/** Takes a non-blocking exclusive kernel flock on an already-open directory descriptor. */
function flockExclusive(fd: number, lockPath: string): void {
  const attempt = spawnSync(
    'flock',
    ['--exclusive', '--nonblock', '--conflict-exit-code', String(LOCK_CONFLICT_EXIT_CODE), '3'],
    { stdio: ['ignore', 'ignore', 'pipe', fd], env: { PATH: process.env.PATH } }
  );
  if (attempt.error) throw attempt.error;
  if (attempt.status === LOCK_CONFLICT_EXIT_CODE) {
    throw new DataRootLockError(lockPath, readLockRecord(lockPath));
  }
  if (attempt.status !== 0) {
    throw new Error(`NanoCore data-root kernel locking failed (flock exit ${attempt.status}).`);
  }
}

/**
 * Binds an owned runtime-directory flock to the diagnostic lock record written for this holder.
 *
 * @param fd Open descriptor that holds the runtime-directory flock.
 * @param initialLockPath Lock metadata path at acquisition.
 * @param acquisition Acquisition summary returned to the caller.
 * @param record Holder metadata written for this acquisition.
 * @returns Owned lock handle retained until orderly shutdown.
 */
function bindOwnedDataRootLock(
  fd: number,
  initialLockPath: string,
  acquisition: DataRootLockAcquisition,
  record: DataRootLockRecord
): DataRootLock {
  let lockPath = initialLockPath;
  let releasing = false;
  let retained = 0;
  const close = () => {
    try {
      if (sameDirectoryInode(fd, dirname(lockPath))) {
        const entry = lstatSync(lockPath, { throwIfNoEntry: false });
        const current = entry ? readLockRecord(lockPath) : null;
        if (entry && (entry.isSymbolicLink() || isSameLockRecord(current, record))) {
          unlinkSync(lockPath);
        }
      }
    } finally {
      closeSync(fd);
    }
  };
  const lock: DataRootLock = {
    acquisition,
    get path() {
      return lockPath;
    },
    release() {
      if (releasing) return;
      releasing = true;
      liveDataRootLocks.delete(lock);
      dataRootLockRebinds.delete(lock);
      if (retained === 0) close();
    },
  };
  liveDataRootLocks.set(lock, (path) => {
    if (path !== lockPath) return null;
    retained += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--retained === 0 && releasing) close();
    };
  });
  dataRootLockRebinds.set(lock, (nextDataRoot) => {
    const nextLockPath = dataRootLockPath(nextDataRoot);
    if (!sameDirectoryInode(fd, dirname(nextLockPath))) {
      throw new Error('Data Root lock does not own the rebound runtime directory.');
    }
    lockPath = nextLockPath;
  });
  return lock;
}

/** Returns metadata for an existing directory path, treating a missing or non-directory parent as absent. */
function statDirectoryIfPresent(path: string) {
  try {
    return statSync(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Returns true when the open descriptor still names the live directory at path. */
function sameDirectoryInode(fd: number, path: string): boolean {
  const locked = fstatSync(fd, { bigint: true });
  const live = statDirectoryIfPresent(path);
  return live?.isDirectory() === true && live.dev === locked.dev && live.ino === locked.ino;
}

/** Returns true when metadata carries the stable identity written by this acquisition. */
function isSameLockRecord(candidate: unknown, record: DataRootLockRecord): boolean {
  if (typeof candidate !== 'object' || candidate === null) return false;
  const current = candidate as Partial<DataRootLockRecord>;
  return (
    current.schemaVersion === record.schemaVersion &&
    current.bootId === record.bootId &&
    current.pid === record.pid &&
    current.hostname === record.hostname &&
    current.createdAt === record.createdAt
  );
}

/**
 * Writes diagnostic holder metadata while directory ownership is held.
 *
 * @param lockPath Holder-metadata path.
 * @param record Lock record to write.
 */
function writeLockRecord(lockPath: string, record: DataRootLockRecord): void {
  // A linked entry fails with ELOOP instead of redirecting the write.
  const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  // Node opens this path with numeric flags; its synchronous option type lists only strings.
  writeFileSync(lockPath, `${JSON.stringify(record, null, 2)}\n`, {
    flag: flag as unknown as string,
  });
}

/**
 * Reads holder metadata, returning null when it is unreadable.
 *
 * @param lockPath Holder-metadata path.
 * @returns Parsed lock record or null.
 */
function readLockRecord(lockPath: string): unknown {
  try {
    return JSON.parse(readCanonicalTextFile(lockPath));
  } catch {
    return null;
  }
}
