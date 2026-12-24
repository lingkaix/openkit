import { randomUUID } from 'node:crypto';
import { type Dirent, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  ensureCanonicalDirectory,
  measureCanonicalFile,
  readCanonicalTextFile,
} from '@openkit/storage';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { acquireDataRootLock, DataRootLockError, dataRootLockPath } from '../src/bootstrap/lock.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from '../src/storage/migrate.js';
import {
  ServerWorkspaceBackupManifestSchema,
  ServerWorkspaceBackupSealSchema,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
} from '../src/storage/workspace-backup-bundle.js';

/** Members of a memory.forget intent written by v0.2.0-rc.4 and by dev before the text left the intent. */
const OLD_INTENT_KEYS = new Set([
  'operation',
  'requestId',
  'ownerScope',
  'pageId',
  'notebookRevision',
  'digest',
  'content',
  'sourceFingerprints',
  'disclosure',
]);

const CURRENT_INTENT_KEYS = new Set([...OLD_INTENT_KEYS].filter((key) => key !== 'content'));

const CurrentIntentSchema = z
  .object({
    operation: z.literal('memory.forget'),
    requestId: z.uuid(),
    ownerScope: z.object({ kind: z.literal('user'), userId: z.string() }),
    pageId: z.string().min(1),
    notebookRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    sourceFingerprints: z.array(z.string()),
    disclosure: z.object({
      suppression: z.string(),
      git: z.string(),
      source: z.string(),
      evidence: z.string(),
      backup: z.string(),
    }),
  })
  .strict();

/** Counts an operator can read. The page text is never part of this summary. */
export interface ForgetRequestConversionSummary {
  readonly dryRun: boolean;
  readonly databases: number;
  readonly intentsConverted: number;
  readonly intentsAlreadyCurrent: number;
  readonly backupsResealed: number;
}

interface PlannedIntent {
  readonly requestId: string;
  readonly nextJson: string;
  readonly removed: string;
}

interface PlannedDatabase {
  readonly path: string;
  readonly intents: PlannedIntent[];
  readonly alreadyCurrent: number;
}

interface PlannedBackup {
  readonly bundleDir: string;
  readonly databasePath: string;
}

/**
 * Removes the page text from every kept memory.forget intent in one stopped data directory.
 * A dry run reports the same counts and writes nothing. A record this conversion does not know
 * stops the run before any file changes.
 */
export function convertOldForgetRequests(input: {
  readonly dataRoot: string;
  readonly dryRun?: boolean;
}): ForgetRequestConversionSummary {
  const dryRun = input.dryRun === true;
  const lockPath = dataRootLockPath(input.dataRoot);
  ensureCanonicalDirectory(dirname(lockPath), 0o777, 'retry-creation');
  let lock: ReturnType<typeof acquireDataRootLock>;
  try {
    lock = acquireDataRootLock(input.dataRoot, { bootId: randomUUID() });
  } catch (error) {
    if (error instanceof DataRootLockError) {
      throw new Error(`Refusing to convert forget requests while NanoCore holds ${lockPath}.`);
    }
    throw error;
  }
  try {
    const databases = listSqliteFiles(input.dataRoot).map(planDatabase);
    const backups = listBackupBundles(input.dataRoot);
    const unread = databases.flatMap((database) => database.unread);
    if (unread.length > 0) {
      throw new Error(`The conversion stopped and changed nothing. ${unread[0]}`);
    }
    const planned = databases.map((database) => database.plan);
    const intentsConverted = planned.reduce(
      (total, database) => total + database.intents.length,
      0
    );
    const intentsAlreadyCurrent = planned.reduce(
      (total, database) => total + database.alreadyCurrent,
      0
    );
    let backupsResealed = 0;
    if (!dryRun) {
      for (const database of planned) {
        if (database.intents.length === 0) continue;
        rewriteDatabase(database);
      }
      for (const backup of backups) {
        if (resealBackupIfDatabaseChanged(backup)) backupsResealed += 1;
      }
    } else {
      for (const backup of backups) {
        if (backupDatabaseDigestDiffers(backup)) backupsResealed += 1;
      }
    }
    return {
      dryRun,
      databases: planned.length,
      intentsConverted,
      intentsAlreadyCurrent,
      backupsResealed,
    };
  } finally {
    lock.release();
  }
}

/** Runs the stopped-server conversion from the operator command line. */
export function runConvertOldForgetRequestsCli(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(line)
): ForgetRequestConversionSummary {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const dryRun = args.includes('--dry-run');
  const dataRoot = flagValue(args, '--data-root');
  if (!dataRoot) throw new Error('The conversion needs --data-root.');
  const unknown = args.filter(
    (arg) => arg !== '--dry-run' && arg !== '--data-root' && arg !== dataRoot
  );
  if (unknown.length > 0) throw new Error(`The conversion does not know ${unknown[0]}.`);
  const summary = convertOldForgetRequests({ dataRoot, dryRun });
  write(`${JSON.stringify(summary)}\n`);
  return summary;
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--'))
    throw new Error(`The conversion needs a value for ${flag}.`);
  return value;
}

function listSqliteFiles(dataRoot: string): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`The conversion does not follow the link ${entry.name}.`);
      }
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.sqlite')) found.push(path);
    }
  };
  walk(join(dataRoot, 'workspaces'));
  walk(join(dataRoot, 'server', 'backups'));
  return found;
}

function listBackupBundles(dataRoot: string): PlannedBackup[] {
  const root = join(dataRoot, 'server', 'backups', 'workspaces');
  const bundles: PlannedBackup[] = [];
  let workspaces: Dirent[];
  try {
    workspaces = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return bundles;
    throw error;
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = join(root, workspace.name);
    for (const backup of readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!backup.isDirectory()) continue;
      const bundleDir = join(workspaceDir, backup.name);
      const manifestPath = join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE);
      try {
        readCanonicalTextFile(manifestPath);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
        throw new Error(`The conversion could not read a Workspace backup manifest.`);
      }
      bundles.push({
        bundleDir,
        databasePath: join(bundleDir, ...PORTABLE_WORKSPACE_DB_RELATIVE_PATH.split('/')),
      });
    }
  }
  return bundles;
}

function planDatabase(path: string): { plan: PlannedDatabase; unread: string[] } {
  const unread: string[] = [];
  const intents: PlannedIntent[] = [];
  let alreadyCurrent = 0;
  const database = openDatabase(path, true);
  try {
    if (!hasPendingRequests(database)) {
      return { plan: { path, intents, alreadyCurrent }, unread };
    }
    const rows = database
      .prepare(
        `SELECT request_id AS requestId, governed_intent_json AS intent
         FROM pending_requests
         WHERE governed_intent_json IS NOT NULL`
      )
      .all() as Array<{ requestId: string; intent: string }>;
    for (const row of rows) {
      const planned = planIntent(path, row.requestId, row.intent);
      if (planned.kind === 'unread') unread.push(planned.reason);
      else if (planned.kind === 'current') alreadyCurrent += 1;
      else if (planned.kind === 'convert') intents.push(planned.intent);
    }
  } finally {
    database.close();
  }
  return { plan: { path, intents, alreadyCurrent }, unread };
}

function planIntent(
  path: string,
  requestId: string,
  raw: string
):
  | { kind: 'skip' }
  | { kind: 'current' }
  | { kind: 'convert'; intent: PlannedIntent }
  | { kind: 'unread'; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      kind: 'unread',
      reason: `A pending request in ${basenameOf(path)} is not JSON.`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'skip' };
  const record = parsed as Record<string, unknown>;
  if (record.operation !== 'memory.forget') return { kind: 'skip' };
  const keys = Object.keys(record);
  const unknown = keys.filter((key) => !OLD_INTENT_KEYS.has(key));
  if (unknown.length > 0) {
    return {
      kind: 'unread',
      reason: `A memory.forget intent in ${basenameOf(path)} has a member this conversion does not know.`,
    };
  }
  if (!('content' in record)) {
    const current = CurrentIntentSchema.safeParse(record);
    if (!current.success || keys.some((key) => !CURRENT_INTENT_KEYS.has(key))) {
      return {
        kind: 'unread',
        reason: `A memory.forget intent in ${basenameOf(path)} is not the current shape.`,
      };
    }
    return { kind: 'current' };
  }
  if (typeof record.content !== 'string') {
    return {
      kind: 'unread',
      reason: `A memory.forget intent in ${basenameOf(path)} holds a page text this conversion cannot read.`,
    };
  }
  const { content, ...rest } = record;
  const current = CurrentIntentSchema.safeParse(rest);
  if (!current.success) {
    return {
      kind: 'unread',
      reason: `A memory.forget intent in ${basenameOf(path)} is not the old shape.`,
    };
  }
  return {
    kind: 'convert',
    intent: { requestId, nextJson: JSON.stringify(rest), removed: content },
  };
}

function rewriteDatabase(database: PlannedDatabase): void {
  const sqlite = openDatabase(database.path, false);
  try {
    sqlite.pragma('secure_delete = ON');
    const update = sqlite.prepare(
      `UPDATE pending_requests SET governed_intent_json = ? WHERE request_id = ?`
    );
    const write = sqlite.transaction(() => {
      for (const intent of database.intents) update.run(intent.nextJson, intent.requestId);
    });
    write();
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
    sqlite.exec('VACUUM');
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    sqlite.close();
  }
  for (const intent of database.intents) {
    if (fileHolds(database.path, intent.removed)) {
      throw new Error(
        `The conversion removed a page text from ${basenameOf(database.path)}, and the file still holds it.`
      );
    }
  }
}

function resealBackupIfDatabaseChanged(backup: PlannedBackup): boolean {
  if (!backupDatabaseDigestDiffers(backup)) return false;
  const manifestPath = join(backup.bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE);
  const sealPath = join(backup.bundleDir, WORKSPACE_BACKUP_SEAL_FILE);
  const manifest = ServerWorkspaceBackupManifestSchema.parse(
    JSON.parse(readCanonicalTextFile(manifestPath)) as unknown
  );
  const seal = ServerWorkspaceBackupSealSchema.parse(
    JSON.parse(readCanonicalTextFile(sealPath)) as unknown
  );
  const measured = measureCanonicalFile(backup.databasePath);
  const inventory = manifest.inventory.map((entry) =>
    entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH
      ? { ...entry, bytes: measured.byteLength, sha256: measured.contentDigest }
      : entry
  );
  if (!inventory.some((entry) => entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH)) {
    throw new Error('A Workspace backup does not name its database.');
  }
  const nextManifest = { ...manifest, inventory };
  const nextSeal = {
    ...seal,
    manifestDigest: `sha256:${sha256CanonicalJson(nextManifest)}`,
  };
  writeFileSync(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`);
  writeFileSync(sealPath, `${JSON.stringify(nextSeal, null, 2)}\n`);
  return true;
}

function backupDatabaseDigestDiffers(backup: PlannedBackup): boolean {
  const manifest = ServerWorkspaceBackupManifestSchema.parse(
    JSON.parse(
      readCanonicalTextFile(join(backup.bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE))
    ) as unknown
  );
  const entry = manifest.inventory.find(
    (item) => item.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH
  );
  if (!entry) throw new Error('A Workspace backup does not name its database.');
  const measured = measureCanonicalFile(backup.databasePath);
  return measured.byteLength !== entry.bytes || measured.contentDigest !== entry.sha256;
}

function openDatabase(path: string, readonly: boolean): Database.Database {
  try {
    return new Database(path, { fileMustExist: true, readonly });
  } catch {
    throw new Error(`The conversion could not read ${basenameOf(path)}.`);
  }
}

function hasPendingRequests(database: Database.Database): boolean {
  const row = database
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_requests'`)
    .get() as { name: string } | undefined;
  return row?.name === 'pending_requests';
}

function fileHolds(databasePath: string, text: string): boolean {
  if (text.length === 0) return false;
  for (const path of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    try {
      if (readFileSync(path).includes(text)) return true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return false;
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

const invoked =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  try {
    runConvertOldForgetRequestsCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
