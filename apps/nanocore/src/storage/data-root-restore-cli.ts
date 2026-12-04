import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import { ensureCanonicalDirectory } from '@openkit/storage';

import { acquireDataRootLock, DataRootLockError, dataRootLockPath } from '../bootstrap/lock.js';
import { restoreDataRootBackup } from './data-root-backup.js';

/** Parsed arguments for the stopped-server data-root restore CLI. */
export interface DataRootRestoreCliArgs {
  /** Verified backup root to restore from. */
  backupRoot: string;
  /** Target NanoCore data root to replace. */
  dataRoot: string;
  /** Optional same-filesystem staging root. */
  stagingRoot?: string;
}

/** Operator-safe restore summary printed by the CLI. */
export interface DataRootRestoreCliSummary {
  /** Backup id from the verified backup manifest. */
  backupId: string;
  /** Backup capture mode from the verified manifest. */
  backupMode: 'cold' | 'hot';
  /** Backup consistency from the verified manifest. */
  consistency: 'clean' | 'crash-consistent';
  /** Inventory files verified before restore. */
  checkedFiles: string[];
  /** True after the target data root replacement completed. */
  restored: true;
}

/**
 * Parses stopped-server data-root restore CLI arguments.
 *
 * @param argv Argument vector after the script name.
 * @returns Parsed restore arguments.
 * @throws Error when required flags are missing, duplicated, or malformed.
 */
export function parseDataRootRestoreArgs(argv: readonly string[]): DataRootRestoreCliArgs {
  const flags = parseFlagValues(argv[0] === '--' ? argv.slice(1) : argv);
  const backupRoot = requireOneFlag(flags, '--backup-root');
  const dataRoot = requireOneFlag(flags, '--data-root');
  const stagingRoot = optionalOneFlag(flags, '--staging-root');

  return { backupRoot, dataRoot, ...(stagingRoot ? { stagingRoot } : {}) };
}

/**
 * Runs the stopped-server data-root restore CLI.
 *
 * @param argv Argument vector after the script name.
 * @param write Output sink for the redacted JSON summary.
 * @returns Operator-safe restore summary.
 * @throws Error when arguments are invalid, the data-root lock is held, or restore fails.
 */
export async function runDataRootRestoreCli(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(line)
): Promise<DataRootRestoreCliSummary> {
  const args = parseDataRootRestoreArgs(argv);
  const lockPath = dataRootLockPath(args.dataRoot);
  ensureCanonicalDirectory(dirname(lockPath), 0o777, 'retry-creation');
  let lock: ReturnType<typeof acquireDataRootLock>;
  try {
    lock = acquireDataRootLock(args.dataRoot, { bootId: randomUUID() });
  } catch (error) {
    if (error instanceof DataRootLockError) {
      throw new Error(`Refusing to restore while NanoCore appears to be running: ${lockPath}`, {
        cause: error,
      });
    }
    throw error;
  }

  try {
    const restored = await restoreDataRootBackup(args);
    const summary: DataRootRestoreCliSummary = {
      backupId: restored.manifest.id,
      backupMode: restored.manifest.backupMode,
      consistency: restored.manifest.consistency,
      checkedFiles: restored.checkedFiles,
      restored: true,
    };

    write(`${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  } finally {
    releaseRestoreLock(lock);
  }
}

/**
 * Releases the restore lock after whole-root replacement may have removed its diagnostic entry.
 *
 * @param lock Acquired restore lock.
 * @throws Error when diagnostic metadata removal fails for a reason other than prior replacement.
 */
function releaseRestoreLock(lock: ReturnType<typeof acquireDataRootLock>): void {
  try {
    lock.release();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Parses `--flag value` pairs into a small map.
 *
 * @param argv Argument vector.
 * @returns Map from flag name to values.
 * @throws Error when an unknown token or missing value is found.
 */
function parseFlagValues(argv: readonly string[]): Map<string, string[]> {
  const flags = new Map<string, string[]>();

  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];

    if (!flag?.startsWith('--')) {
      throw new Error(`Expected flag at argument ${index + 1}.`);
    }
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}.`);
    }

    flags.set(flag, [...(flags.get(flag) ?? []), value]);
  }

  for (const flag of flags.keys()) {
    if (!['--backup-root', '--data-root', '--staging-root'].includes(flag)) {
      throw new Error(`Unknown restore flag: ${flag}`);
    }
  }

  return flags;
}

/**
 * Reads one required single-value flag.
 *
 * @param flags Parsed flag map.
 * @param flag Flag name.
 * @returns Flag value.
 * @throws Error when the flag is missing or duplicated.
 */
function requireOneFlag(flags: Map<string, string[]>, flag: string): string {
  const value = optionalOneFlag(flags, flag);

  if (!value) {
    throw new Error(`Missing required restore flag: ${flag}`);
  }

  return value;
}

/**
 * Reads one optional single-value flag.
 *
 * @param flags Parsed flag map.
 * @param flag Flag name.
 * @returns Flag value or null when absent.
 * @throws Error when the flag is duplicated.
 */
function optionalOneFlag(flags: Map<string, string[]>, flag: string): string | null {
  const values = flags.get(flag) ?? [];

  if (values.length > 1) {
    throw new Error(`Restore flag must be provided once: ${flag}`);
  }

  return values[0] ?? null;
}
