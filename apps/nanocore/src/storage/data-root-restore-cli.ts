import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { ensureCanonicalDirectory } from '@openkit/storage';
import {
  acquireDataRootLock,
  DataRootLockError,
  dataRootLockPath,
  releaseReplacedDataRootLock,
} from '../bootstrap/lock.js';
import {
  assertDataRootRestoreRecoveryClear,
  hasExistingDataRootContent,
  type ReplacedDataRootInfo,
  restoreDataRootBackup,
} from './data-root-restore.js';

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
  /** Backup timestamp from the verified manifest (when the backup completed). */
  backupCreatedAt: string;
  /** Backup capture mode from the verified manifest. */
  backupMode: 'cold' | 'hot';
  /** Backup consistency from the verified manifest. */
  consistency: 'clean' | 'crash-consistent';
  /** Inventory files verified before restore. */
  checkedFiles: string[];
  /** Plain-language notice explaining that forgets and masks made after this backup were lost. */
  notice: string;
  /** True after the target data root replacement completed. */
  restored: true;
  /** Kept copy of the replaced Data Root when one existed; null when restoring onto an empty target. */
  replacedDataRoot: ReplacedDataRootInfo | null;
}

/** Parses stopped-server data-root restore CLI arguments. */
export function parseDataRootRestoreArgs(argv: readonly string[]): DataRootRestoreCliArgs {
  const flags = parseFlagValues(argv[0] === '--' ? argv.slice(1) : argv);
  const backupRoot = requireOneFlag(flags, '--backup-root');
  const dataRoot = requireOneFlag(flags, '--data-root');
  const stagingRoot = optionalOneFlag(flags, '--staging-root');

  return { backupRoot, dataRoot, ...(stagingRoot ? { stagingRoot } : {}) };
}

/** Runs the stopped-server data-root restore CLI (`openkit-restore`). */
export async function runDataRootRestoreCli(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(line)
): Promise<DataRootRestoreCliSummary> {
  const args = parseDataRootRestoreArgs(argv);
  assertDataRootRestoreRecoveryClear(args.dataRoot);
  const replaceExistingTarget = hasExistingDataRootContent(args.dataRoot);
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
    const restored = await restoreDataRootBackup({
      ...args,
      targetLock: lock,
      replaceExistingTarget,
    });
    const backupCreatedAt = restored.manifest.backupCompletedAt ?? restored.manifest.createdAt;
    const summary: DataRootRestoreCliSummary = {
      backupId: restored.manifest.id,
      backupCreatedAt,
      backupMode: restored.manifest.backupMode,
      consistency: restored.manifest.consistency,
      checkedFiles: restored.checkedFiles,
      notice: `Restored backup from ${backupCreatedAt}. Every forget and mask made after this backup was lost and must be made again.`,
      restored: true,
      replacedDataRoot: restored.replacedDataRoot,
    };

    write(`${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  } finally {
    releaseReplacedDataRootLock(lock);
  }
}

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

function requireOneFlag(flags: Map<string, string[]>, flag: string): string {
  const value = optionalOneFlag(flags, flag);
  if (!value) {
    throw new Error(`Missing required restore flag: ${flag}`);
  }
  return value;
}

function optionalOneFlag(flags: Map<string, string[]>, flag: string): string | null {
  const values = flags.get(flag) ?? [];
  if (values.length > 1) {
    throw new Error(`Restore flag must be provided once: ${flag}`);
  }
  return values[0] ?? null;
}
