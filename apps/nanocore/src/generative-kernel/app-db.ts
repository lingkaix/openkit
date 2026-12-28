import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  LIGHT_APP_KERNEL_FORMAT_VERSION,
  type LightAppAdmittedSchema,
  LightAppAdmittedSchemaSchema,
} from '@openkit/protocol/retained';

import Database from 'better-sqlite3';

import { BootConfigError } from '../config/mode.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { assertSupportedNativeLedger } from '../storage/migrate.js';
import { parseStrictJsonText } from '../storage/retained-format-codec.js';
import { KernelCommandError } from './errors.js';

/** Open app-scoped SQLite handle collocating Kernel data, receipts, and audit. */
export interface AppDb {
  /** Database ownership scope. */
  scope: 'app';
  /** Raw better-sqlite3 connection. */
  sqlite: Database.Database;
  /** Absolute data root that owns the database file. */
  dataRoot: string;
  /** Workspace that owns the app. */
  workspaceId: string;
  /** Light App identity. */
  appId: string;
}

export { lightAppDbPath, lightAppRoot } from '../storage/fs-layout.js';

import { lightAppDbPath, lightAppRoot } from '../storage/fs-layout.js';

/**
 * Resolves the Workspace Light App inventory directory.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @returns Absolute inventory directory.
 */
export function lightAppsRoot(dataRoot: string, workspaceId: string): string {
  return resolveDataRootPath(dataRoot, 'workspaces', workspaceId, 'light-apps');
}

const APP_BUSY_TIMEOUT_MS = 1000;

/**
 * Opens an existing app database after integrity and identity checks. Does not create files.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @param appId App UUID.
 * @returns Open app database.
 */
export function openExistingAppDb(dataRoot: string, workspaceId: string, appId: string): AppDb {
  const path = lightAppDbPath(dataRoot, workspaceId, appId);
  assertNotSymlink(path);
  if (!existsSync(path)) {
    throw new KernelCommandError('unavailable', 'App authority is missing.');
  }
  const sqlite = openAppDbReadOnly(path);
  const db: AppDb = { scope: 'app', sqlite, dataRoot, workspaceId, appId };
  try {
    assertAppAuthority(db);
    return db;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/**
 * Durably writes exact UTF-8 or binary bytes and fsyncs the file plus its directory.
 *
 * @param path Destination path.
 * @param contents Exact UTF-8 text or binary bytes.
 */
export function writeDurableFile(path: string, contents: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'wx');
  try {
    const bytes = typeof contents === 'string' ? Buffer.from(contents, 'utf8') : contents;
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const directoryFd = openSync(dirname(path), 'r');
  try {
    fsyncSync(directoryFd);
  } finally {
    closeSync(directoryFd);
  }
}

/**
 * Maps SQLite busy failures to the Kernel unavailable contract.
 *
 * @param error Caught error.
 * @returns True when the error is retryable SQLite busy.
 */
export function isSqliteBusy(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'SQLITE_BUSY'
  );
}

/**
 * Verifies the open database belongs to the requested app and Workspace.
 *
 * @param db Open app database.
 */
function assertAppIdentity(db: AppDb): void {
  const row = db.sqlite
    .prepare('SELECT app_id AS appId, workspace_id AS workspaceId FROM app_metadata LIMIT 1')
    .get() as { appId: string; workspaceId: string } | undefined;
  if (!row) {
    throw new KernelCommandError('unavailable', 'App authority is incomplete.');
  }
  if (row.appId !== db.appId || row.workspaceId !== db.workspaceId) {
    throw new KernelCommandError('unavailable', 'App identity does not match its storage.');
  }
}

/** Verifies retained definition bytes against the selected app authority. */
export function assertAppDefinitionMatches(db: AppDb): void {
  const row = db.sqlite
    .prepare('SELECT schema_digest AS schemaDigest FROM app_metadata LIMIT 1')
    .get() as { schemaDigest: string } | undefined;
  readVerifiedAppDefinition(lightAppRoot(db.dataRoot, db.workspaceId, db.appId), row?.schemaDigest);
}

/** Reads the definition that an app names by its digest, from the directory of that app. */
export function readVerifiedAppDefinition(
  appRoot: string,
  schemaDigest: string | undefined
): Buffer {
  if (!schemaDigest || !/^sha256:[0-9a-f]{64}$/.test(schemaDigest)) {
    throw new KernelCommandError('unavailable', 'App authority is incomplete.');
  }
  const definitionPath = join(
    appRoot,
    'definitions',
    `${schemaDigest.slice('sha256:'.length)}.json`
  );
  assertNotSymlink(definitionPath);
  if (!existsSync(definitionPath)) {
    throw new KernelCommandError('unavailable', 'App definition bytes are missing.');
  }
  const bytes = readFileSync(definitionPath);
  const digest = `sha256:${sha256Hex(bytes)}`;
  if (digest !== schemaDigest) {
    throw new KernelCommandError('unavailable', 'App definition digest does not match.');
  }
  return bytes;
}

/** Verifies and decodes the immutable Light App definition bytes at `definitions/<sha256>.json`. */
export function readVerifiedAppDefinitionSchema(
  appRoot: string,
  schemaDigest: string | undefined
): LightAppAdmittedSchema {
  const bytes = readVerifiedAppDefinition(appRoot, schemaDigest);
  try {
    return LightAppAdmittedSchemaSchema.parse(parseStrictJsonText(bytes.toString('utf8')));
  } catch (error) {
    throw new KernelCommandError('unavailable', 'App definition bytes are invalid.', undefined, {
      cause: error,
    });
  }
}

/**
 * Rejects a symbolic-link database path.
 *
 * @param path Candidate path.
 */
function assertNotSymlink(path: string): void {
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata?.isSymbolicLink()) {
    throw new KernelCommandError('unavailable', 'App database must not be a symbolic link.');
  }
}

/**
 * Opens one existing App or rollback-candidate database for read-only verification.
 * The caller retains path, lineage, and lifecycle admission.
 *
 * @param path Existing SQLite path.
 * @returns Read-only connection after the bounded integrity check.
 */
export function openAppDbReadOnly(path: string): Database.Database {
  let sqlite: Database.Database | undefined;
  try {
    sqlite = new Database(path, {
      readonly: true,
      fileMustExist: true,
      timeout: APP_BUSY_TIMEOUT_MS,
    });
    sqlite.pragma('query_only = ON');
    assertSupportedNativeLedger(sqlite, 'app');
    const result = sqlite.prepare('PRAGMA quick_check').pluck().get();
    if (result !== 'ok') {
      throw new KernelCommandError('unavailable', 'App database failed integrity check.');
    }
    return sqlite;
  } catch (error) {
    sqlite?.close();
    if (error instanceof KernelCommandError || error instanceof BootConfigError) {
      throw error;
    }
    throw new KernelCommandError('unavailable', 'App database failed integrity check.', undefined, {
      cause: error,
    });
  }
}

/** Refuses unknown app formats before applying any pending native migration. */
function assertKnownKernelFormat(db: AppDb): void {
  const columns = db.sqlite.pragma('table_info(app_metadata)') as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'kernel_format_version'))
    throw new KernelCommandError('unavailable', 'App kernel format marker is missing.');
  const version = db.sqlite
    .prepare('SELECT kernel_format_version FROM app_metadata LIMIT 1')
    .pluck()
    .get();
  if (version !== LIGHT_APP_KERNEL_FORMAT_VERSION) {
    throw new KernelCommandError('unavailable', 'App kernel format is unsupported.');
  }
}

/** Rechecks existing physical App authority without opening another connection or running migration. */
export function assertAppAuthority(db: AppDb): void {
  assertAppIdentity(db);
  assertAppDefinitionMatches(db);
  assertKnownKernelFormat(db);
}
