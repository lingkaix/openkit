import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { ensureCanonicalDirectory } from '@openkit/storage';
import {
  acquireAdmissionDataRootLock,
  acquireDataRootLock,
  type DataRootLock,
  DataRootLockError,
  dataRootLockPath,
  promoteAdmissionDataRootLock,
  releaseReplacedDataRootLock,
} from '../bootstrap/lock.js';
import {
  admitBackupForRestore,
  assertDataRootRestoreRecoveryClear,
  hasExistingDataRootContent,
  type ReplacedDataRootInfo,
  restoreAdmittedDataRootBackup,
} from './data-root-restore.js';
import type { RestoreReconciliationReport } from './data-root-restore-endings.js';

/** Parsed arguments for the stopped-server data-root restore CLI. */
export interface DataRootRestoreCliArgs {
  /** Verified backup root to restore from. */
  backupRoot: string;
  /** Target NanoCore data root to replace. */
  dataRoot: string;
  /** Optional same-filesystem staging root. */
  stagingRoot?: string;
  /** Explicit replaced Data Root path or `'none'` when the target does not identify the same deployment. */
  replaces?: string;
  /** Unreadable owner identifiers explicitly accepted for backup access by the operator. */
  allowBackupAccessFor?: string[];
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
  /** Operator notices produced by access-ending reconciliation (including temporary credentials warning). */
  notices: readonly string[];
  /** True after the target data root replacement completed. */
  restored: true;
  /** Kept copy of the replaced Data Root when one existed; null when restoring onto an empty target. */
  replacedDataRoot: ReplacedDataRootInfo | null;
  /** Access-ending reconciliation counts, Audit event ID, and operator statement status. */
  reconciliation: RestoreReconciliationReport;
}

/** Parses stopped-server data-root restore CLI arguments. */
export function parseDataRootRestoreArgs(argv: readonly string[]): DataRootRestoreCliArgs {
  const flags = parseFlagValues(argv[0] === '--' ? argv.slice(1) : argv);
  const backupRoot = requireOneFlag(flags, '--backup-root');
  const dataRoot = requireOneFlag(flags, '--data-root');
  const stagingRoot = optionalOneFlag(flags, '--staging-root');
  const replaces = optionalOneFlag(flags, '--replaces');
  const allowBackupAccessFor = parseAllowBackupAccessFor(
    flags.get('--allow-backup-access-for') ?? []
  );

  return {
    backupRoot,
    dataRoot,
    ...(stagingRoot ? { stagingRoot } : {}),
    ...(replaces ? { replaces } : {}),
    ...(allowBackupAccessFor.length > 0 ? { allowBackupAccessFor } : {}),
  };
}

/** Runs the stopped-server data-root restore CLI (`openkit-restore`). */
export async function runDataRootRestoreCli(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(line)
): Promise<DataRootRestoreCliSummary> {
  const args = parseDataRootRestoreArgs(argv);
  assertDataRootRestoreRecoveryClear(args.dataRoot);
  const lockPath = dataRootLockPath(args.dataRoot);
  let admissionLock: DataRootLock | undefined;
  let lock: DataRootLock | undefined;

  try {
    if (lstatSync(args.dataRoot, { throwIfNoEntry: false })?.isDirectory()) {
      try {
        admissionLock = acquireAdmissionDataRootLock(args.dataRoot);
        lock = admissionLock;
      } catch (error) {
        if (error instanceof DataRootLockError) {
          throw new Error(`Refusing to restore while NanoCore appears to be running: ${lockPath}`, {
            cause: error,
          });
        }
        throw error;
      }
    }

    const admitted = await admitBackupForRestore(args.backupRoot);
    const replaceExistingTarget = hasExistingDataRootContent(args.dataRoot);

    try {
      if (admissionLock) {
        lock = promoteAdmissionDataRootLock(admissionLock, args.dataRoot, {
          bootId: randomUUID(),
        });
      } else {
        ensureCanonicalDirectory(dirname(lockPath), 0o777, 'retry-creation');
        lock = acquireDataRootLock(args.dataRoot, { bootId: randomUUID() });
      }
    } catch (error) {
      if (error instanceof DataRootLockError) {
        throw new Error(`Refusing to restore while NanoCore appears to be running: ${lockPath}`, {
          cause: error,
        });
      }
      throw error;
    }

    const restored = await restoreAdmittedDataRootBackup(
      {
        ...args,
        targetLock: lock,
        replaceExistingTarget,
      },
      admitted
    );
    const backupCreatedAt = restored.manifest.backupCompletedAt ?? restored.manifest.createdAt;
    const hasUnknownSuppressions = restored.reconciliation.unknownSuppressionOwners.length > 0;
    const summary: DataRootRestoreCliSummary = {
      backupId: restored.manifest.id,
      backupCreatedAt,
      backupMode: restored.manifest.backupMode,
      consistency: restored.manifest.consistency,
      checkedFiles: restored.checkedFiles,
      notice: hasUnknownSuppressions
        ? `Restored backup from ${backupCreatedAt}. Replaced Knowledge and Memory stores could not all be compared; whether later forgets or masks existed after this backup is unknown and any needed ones must be made again.`
        : `Restored backup from ${backupCreatedAt}. Every forget and mask made after this backup was lost and must be made again.`,
      notices: restored.reconciliation.notices,
      restored: true,
      replacedDataRoot: restored.replacedDataRoot,
      reconciliation: restored.reconciliation,
    };

    write(`${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  } finally {
    if (lock) releaseReplacedDataRootLock(lock);
  }
}

function parseAllowBackupAccessFor(rawValues: readonly string[]): string[] {
  const owners: string[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) {
        throw new Error('Empty owner name in --allow-backup-access-for.');
      }
      if (!owners.includes(trimmed)) owners.push(trimmed);
    }
  }
  return owners;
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
    if (
      ![
        '--backup-root',
        '--data-root',
        '--staging-root',
        '--replaces',
        '--allow-backup-access-for',
      ].includes(flag)
    ) {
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
