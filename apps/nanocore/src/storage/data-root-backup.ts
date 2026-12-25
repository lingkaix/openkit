import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import {
  DATA_ROOT_BACKUP_FORMAT_VERSION,
  type DataRootBackupManifest,
  parseDataRootBackupManifest,
} from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import {
  assertCanonicalRegularFile,
  copyPortableOriginalFile,
  createPrivateTree,
  measureCanonicalFile,
  measureCanonicalFileAsync,
  readLayoutDirectory,
  removePrivateTree,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
} from '@openkit/storage';
import type Database from 'better-sqlite3';
import { BootConfigError } from '../config/mode.js';
import { writeFileAtomic } from './atomic-file-write.js';
import type { CapturedDataRoot } from './data-root-capture.js';
import {
  inspectServerOwnerFile,
  openSupportedScopeReadOnlySqlite,
  verifyCoreRestoreCopy,
  verifyServerOwnerRestoreCopy,
} from './db.js';
import { WorkerTaskError } from './file-worker-error.js';
import { readDataRootLayoutMarker, serverOwnerRelativePath } from './fs-layout.js';
import {
  assertNativeBaseline,
  ServerOwnerAdmissionError,
  SPLIT_STORAGE_JOURNALS,
  type SplitStorageOwner,
  type StorageMigrationScope,
  verifyPortableSqliteIntegrity,
} from './migrate.js';

/** File name for the data-root backup manifest. */
export const DATA_ROOT_BACKUP_MANIFEST_FILE = 'openkit-data-root-backup.json';

export type DataRootInventory = DataRootBackupManifest['contentInventory'];

/** A backup whose files and databases were checked. */
export interface VerifiedDataRootBackup {
  readonly manifest: DataRootBackupManifest;
  /** Inventory files whose bytes and digests were checked. */
  readonly checkedFiles: string[];
}

export interface SealDataRootBackupInput {
  readonly backupRoot: string;
  readonly backupId: string;
  readonly startedAt: string;
  readonly captured: CapturedDataRoot;
}

const EARLIER_VERSION_BACKUP_MESSAGE =
  'This backup was made by an earlier version of OpenKit and this version cannot restore it.';

function isEarlierVersionLedgerError(error: unknown): boolean {
  return (
    (error instanceof BootConfigError &&
      (error.code.startsWith('migration_unsupported_') || error.code === 'migration_failed')) ||
    (error instanceof ServerOwnerAdmissionError && error.reason === 'unsupported')
  );
}

/** This release cannot read a database of the copy. */
class DatabaseNotAdmittedError extends Error {
  readonly earlierVersion: boolean;
  constructor(
    readonly path: string,
    options: { cause: unknown; earlierVersion?: boolean }
  ) {
    const earlierVersion = options.earlierVersion ?? isEarlierVersionLedgerError(options.cause);
    super(
      earlierVersion
        ? EARLIER_VERSION_BACKUP_MESSAGE
        : options.cause instanceof Error
          ? options.cause.message
          : 'The database is not admitted.',
      options
    );
    this.earlierVersion = earlierVersion;
  }
}

const digestText = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Finishes a captured copy: it checks that a restore would admit it, and writes the manifest last. */
export async function sealDataRootBackup({
  backupId,
  backupRoot,
  captured,
  startedAt,
}: SealDataRootBackupInput): Promise<VerifiedDataRootBackup> {
  const contentInventory = [...captured.files]
    .map(([path, { bytes, digest }]) => ({ bytes, digest, path }))
    .sort((left, right) => compareCodeUnits(left.path, right.path));
  try {
    await assertDatabasesAdmitted(backupRoot, contentInventory, { requireCurrent: true });
  } catch (cause) {
    if (!(cause instanceof DatabaseNotAdmittedError)) throw cause;
    const message = cause.earlierVersion
      ? cause.message
      : `Core cannot read the database ${cause.path} of the copy.`;
    throw new WorkerTaskError('recovery_required', message, { cause });
  }
  // The thread also serves secrets, so it does other work between two files.
  await syncCanonicalTreeAsync(backupRoot);
  const completedAt = new Date().toISOString();
  const manifest: DataRootBackupManifest = {
    schemaVersion: 1,
    recordType: 'data-root-backup',
    id: backupId,
    ownerScope: 'server',
    lineage: {},
    createdAt: completedAt,
    updatedAt: completedAt,
    contentDigest: digestText(JSON.stringify(contentInventory)),
    redactionLevel: 'metadata',
    sensitivity: 'internal',
    requiredFeatures: [],
    extensions: {},
    sourceDeploymentId: readDataRootLayoutMarker(backupRoot).deploymentId,
    backupStartedAt: startedAt,
    backupCompletedAt: completedAt,
    backupMode: 'hot',
    consistency: 'crash-consistent',
    backupFormatVersion: DATA_ROOT_BACKUP_FORMAT_VERSION,
    contentInventory,
  };
  const path = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
  writeFileAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`);
  syncCanonicalDirectory(dirname(backupRoot));
  return { manifest, checkedFiles: contentInventory.map((entry) => entry.path) };
}

/** Checks a stored backup as a restore does, without changing it. */
export async function verifyDataRootBackup(backupRoot: string): Promise<VerifiedDataRootBackup> {
  const verified = await verifyDataRootInventory(backupRoot);
  await assertDatabasesAdmitted(backupRoot, verified.manifest.contentInventory);
  return verified;
}

/** Checks that a backup holds exactly the files that its manifest names, byte for byte. */
export async function verifyDataRootInventory(backupRoot: string): Promise<VerifiedDataRootBackup> {
  const original = JSON.parse(
    await readFile(join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE), 'utf8')
  );
  const manifest = parseDataRootBackupManifest(original, { supportedFeatures: [] });
  // The writer hashes its stored field order, which the schema parser can change.
  if (manifest.contentDigest !== digestText(JSON.stringify(original.contentInventory)))
    throw new Error('Backup manifest content digest does not match its inventory.');
  const expected = new Set(manifest.contentInventory.map(({ path }) => path));
  for (const entry of await readdir(backupRoot, { recursive: true, withFileTypes: true })) {
    const path = relative(backupRoot, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (entry.isDirectory() || path === DATA_ROOT_BACKUP_MANIFEST_FILE) continue;
    if (!entry.isFile()) throw new Error(`Backup tree contains unsupported file type: ${path}`);
    if (!expected.has(path)) throw new Error(`Backup file missing from inventory: ${path}`);
  }
  for (const { bytes, digest, path } of manifest.contentInventory) {
    const found = await measureCanonicalFileAsync(join(backupRoot, path));
    if (found.byteLength !== bytes) throw new Error(`Size mismatch for backup file ${path}`);
    if (found.contentDigest !== digest) throw new Error(`Digest mismatch for backup file ${path}`);
  }
  return { manifest, checkedFiles: [...expected].sort() };
}

/** Checks the same retained definition bytes for standalone verification and private restore inspection. */
function assertCapturedAppDefinition(
  root: string,
  appPath: string,
  row: { schemaDigest: string } | undefined
): void {
  if (!row?.schemaDigest?.startsWith('sha256:')) {
    throw new Error(`Captured Light App is missing schema digest: ${appPath}`);
  }
  const hex = row.schemaDigest.slice('sha256:'.length);
  const definitionPath = join(root, appPath, 'definitions', `${hex}.json`);
  if (!existsSync(definitionPath)) {
    throw new Error(`Captured Light App is missing definition bytes: ${appPath}`);
  }
  if (measureCanonicalFile(definitionPath).contentDigest !== row.schemaDigest) {
    throw new Error(`Captured Light App definition digest mismatch: ${appPath}`);
  }
}

/**
 * Checks that each database of a copy is whole, that this release can read it, and that each Light
 * App has the definition that its database names.
 *
 * SQLite can create files next to a database that it only reads. So each database and its log are
 * read in a private copy beside the tree, one at a time.
 */
export async function assertDatabasesAdmitted(
  root: string,
  inventory: DataRootInventory,
  options?: { readonly requireCurrent?: boolean }
): Promise<void> {
  const entries = new Map(inventory.map((entry) => [entry.path, entry]));
  if (!entries.has('server/db/core.sqlite'))
    throw new Error('Restore backup is missing its canonical Core database.');
  for (const { path } of inventory) {
    const basePath = path.replace(/-(?:wal|shm|journal)$/, '');
    const binding = databaseBinding(basePath);
    if (!binding) continue;
    if (path !== basePath) {
      if (!entries.has(basePath))
        throw new Error(`Restore backup has a SQLite sidecar without its database: ${basePath}.`);
      continue;
    }
    const inspectionRoot = await createPrivateTree(dirname(root), '.ledger-admission-');
    const dbPath = join(inspectionRoot, basename(path));
    let sqlite: Database.Database | undefined;
    try {
      // SHM is disposable cache. Journal and committed WAL bytes can affect admission.
      for (const suffix of ['', '-wal', '-journal']) {
        const entry = entries.get(`${path}${suffix}`);
        if (!entry) continue;
        const source = join(root, entry.path);
        const copy = `${dbPath}${suffix}`;
        const metadata = assertCanonicalRegularFile(source);
        if (metadata.nlink !== 1 || metadata.size !== entry.bytes)
          throw new Error(`Restore database member changed: ${entry.path}.`);
        // This unpublished stage can sit below a search-only ancestor. Check the copy
        // against the sealed inventory before giving any bytes to SQLite.
        copyPortableOriginalFile(source, copy, entry.bytes);
        if (
          assertCanonicalRegularFile(copy).size !== entry.bytes ||
          measureCanonicalFile(copy).contentDigest !== entry.digest
        )
          throw new Error(`Restore database copy does not match the backup: ${entry.path}.`);
      }
      verifyPortableSqliteIntegrity(dbPath);
      if ('owner' in binding) {
        verifyServerOwnerRestoreCopy(dbPath, binding.owner, options);
        continue;
      }
      if (binding.scope === 'core') {
        verifyCoreRestoreCopy(dbPath, options);
        sqlite = openSupportedScopeReadOnlySqlite(dbPath, binding.scope);
        for (const owner of Object.keys(SPLIT_STORAGE_JOURNALS) as SplitStorageOwner[]) {
          const recorded = sqlite
            .prepare('SELECT 1 FROM server_settings WHERE key = ?')
            .get(`storage.server-owner:${owner}`);
          const ownerPath = serverOwnerRelativePath(owner);
          if (recorded && !entries.has(ownerPath)) {
            throw new Error(`Restore backup is missing its recorded Server owner: ${ownerPath}.`);
          }
        }
        continue;
      }
      sqlite = openSupportedScopeReadOnlySqlite(dbPath, binding.scope);
      assertNativeBaseline(sqlite, binding.scope);
      if (binding.scope !== 'app' || !path.endsWith('/data.sqlite')) continue;
      const appPath = dirname(path);
      const row = sqlite
        .prepare('SELECT schema_digest AS schemaDigest FROM app_metadata LIMIT 1')
        .get() as { schemaDigest: string } | undefined;
      assertCapturedAppDefinition(root, appPath, row);
    } catch (error) {
      throw new DatabaseNotAdmittedError(path, { cause: error });
    } finally {
      try {
        sqlite?.close();
      } finally {
        await removePrivateTree(inspectionRoot);
      }
    }
  }
}

/** Refuses a backup without a database of a Server owner that the target already has. */
export async function assertTargetOwnersCovered(
  inventory: DataRootInventory,
  targetRoot: string
): Promise<void> {
  const entries = new Set(inventory.map(({ path }) => path));
  for (const owner of Object.keys(SPLIT_STORAGE_JOURNALS) as SplitStorageOwner[]) {
    // For Server Knowledge, the backup's Core database records whether the store existed then;
    // restoring a backup taken before first use cleanly restores it as unused.
    if (owner === 'server-knowledge') continue;
    const path = serverOwnerRelativePath(owner);
    if (!entries.has(path) && (await inspectServerOwnerFile(targetRoot, owner)))
      throw new Error(`Restore backup is missing the target's existing Server owner: ${path}.`);
  }
  const targetServer = join(targetRoot, 'server');
  for (const { name: kind } of readLayoutDirectory(targetServer)) {
    if (kind !== 'services' && kind !== 'extensions') continue;
    const ownerRoot = join(targetServer, kind);
    for (const owner of readLayoutDirectory(ownerRoot)) {
      if (!owner.isDirectory()) continue;
      const hasDatabase = readLayoutDirectory(join(ownerRoot, owner.name)).some(({ name }) =>
        /^state\.sqlite(?:-(?:wal|shm|journal))?$/.test(name)
      );
      if (!hasDatabase) continue;
      const path = `server/${kind}/${owner.name}/state.sqlite`;
      databaseBinding(path, 'target');
      if (!entries.has(path))
        throw new Error(`Restore backup is missing the target's existing Server owner: ${path}.`);
    }
  }
}

/** Maps a canonical database path to the journal that owns its bytes. */
function databaseBinding(
  path: string,
  location: 'backup' | 'target' = 'backup'
): { scope: StorageMigrationScope } | { owner: SplitStorageOwner } | undefined {
  if (path === 'server/db/core.sqlite') return { scope: 'core' };
  if (path === 'server/knowledge/knowledge.sqlite') return { owner: 'server-knowledge' };
  if (/^users\/[^/]+\/db\/user\.sqlite$/.test(path)) return { scope: 'user' };
  if (/^workspaces\/([^/]+)\/db\/ws_\1\.gen_[1-9]\d*\.sqlite$/.test(path))
    return { scope: 'workspace' };
  if (
    /^workspaces\/[^/]+\/light-apps\/[^/]+\/(?:data\.sqlite|snapshots\/[^/]+\.sqlite)$/.test(path)
  )
    return { scope: 'app' };
  if (!/^server\/(?:services|extensions)\/[^/]+\/state\.sqlite$/.test(path)) return undefined;
  const owner = (Object.keys(SPLIT_STORAGE_JOURNALS) as SplitStorageOwner[]).find(
    (id) => path === serverOwnerRelativePath(id)
  );
  if (!owner) throw new Error(`Restore ${location} has an unsupported Server owner: ${path}.`);
  return { owner };
}
