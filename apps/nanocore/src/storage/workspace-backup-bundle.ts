import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { compareCodeUnits, type EntityKind, isEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  measureCanonicalFile,
  readCanonicalTextFile,
} from '@openkit/storage';
import { z } from 'zod';
import { LIGHT_APP_DB_BASENAME, PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from './migrate.js';
import { assertWorkspaceArchiveFilePath } from './workspace-archive.js';

/** Root manifest of a Workspace backup. */
export const WORKSPACE_BACKUP_MANIFEST_FILE = 'manifest.json';
/** Completion marker; a digest binding, not a signature or source-authentication proof. */
export const WORKSPACE_BACKUP_SEAL_FILE = 'seal.json';

// Match the existing archive's file, expanded-byte and entry ceilings. Metadata has
// a separate finite parsing budget; content is copied and read in bounded chunks.
/** Existing file ceiling shared by verified bundle members and their recovery staging bytes. */
export const WORKSPACE_BACKUP_MAX_FILE_BYTES = 2_147_483_648;
const MAX_TOTAL_BYTES = 34_359_738_368;
const MAX_ENTRIES = 200_000;
const MAX_METADATA_BYTES = 16_777_216;
/** Single shared metadata ceiling for operational backup manifest/seal inspection (A-PRT-106). */
export const WORKSPACE_BACKUP_MAX_METADATA_BYTES = MAX_METADATA_BYTES;
const METADATA_FILES = new Set([WORKSPACE_BACKUP_MANIFEST_FILE, WORKSPACE_BACKUP_SEAL_FILE]);
const textSchema = z.string().min(1);
const integerSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}(?![\s\S])/);

/** Builds a named-kind boundary without inventing an identifier or a derivation. */
function identitySchema(kind: EntityKind) {
  return z.string().refine((value) => isEntityId(kind, value));
}

/** Requires the existing canonical USTAR path grammar and a regular-file suffix. */
function isBundlePath(path: string): boolean {
  try {
    if (path.endsWith('/')) return false;
    assertWorkspaceArchiveFilePath(path);
    return true;
  } catch {
    return false;
  }
}

const pathSchema = textSchema.refine(isBundlePath);
const inventoryEntrySchema = z.strictObject({
  path: pathSchema.refine((path) => !METADATA_FILES.has(path)),
  bytes: integerSchema.max(WORKSPACE_BACKUP_MAX_FILE_BYTES),
  sha256: digestSchema,
  mode: integerSchema.max(0o777),
});
const inventorySchema = z.array(inventoryEntrySchema).max(MAX_ENTRIES);
export type WorkspaceBackupInventoryEntry = Readonly<z.infer<typeof inventoryEntrySchema>>;

/** Refuses duplicate identities, paths or contradictory file/directory ownership. */
function assertUnique(values: readonly string[]): void {
  if (new Set(values).size !== values.length)
    throw new Error('Workspace backup repeats a core identity.');
}

/** Validates the exact inventory without reordering the original serialized entries. */
function validateInventory(value: unknown): WorkspaceBackupInventoryEntry[] {
  const parsed = inventorySchema.safeParse(value);
  if (!parsed.success) throw new Error('Workspace backup inventory is invalid.');
  const paths = new Set(parsed.data.map((entry) => entry.path));
  assertUnique(parsed.data.map((entry) => entry.path));
  let bytes = 0;
  for (const entry of parsed.data) {
    bytes += entry.bytes;
    if (bytes > MAX_TOTAL_BYTES) throw new Error('Workspace backup exceeds its byte limit.');
    const parts = entry.path.split('/');
    parts.pop();
    while (parts.length > 0) {
      if (paths.has(parts.join('/'))) throw new Error('Workspace backup file paths conflict.');
      parts.pop();
    }
  }
  return parsed.data;
}

/** Closed purpose set for server-owned Workspace operational backup bundles. */
export const ServerWorkspaceBackupPurposeSchema = z.enum([
  'backup',
  'move',
  'preservation',
  'final',
]);
export type ServerWorkspaceBackupPurpose = z.infer<typeof ServerWorkspaceBackupPurposeSchema>;

/** Scoped command/request binding embedded inside a server backup manifest. */
export const ServerWorkspaceBackupRequestBindingSchema = z
  .object({
    command: textSchema,
    requestId: textSchema,
    actorId: textSchema,
    inputHash: textSchema,
  })
  .strict();
export type ServerWorkspaceBackupRequestBinding = z.infer<
  typeof ServerWorkspaceBackupRequestBindingSchema
>;

/** Significant empty directory preserved inside a Workspace backup bundle. */
export const ServerWorkspaceBackupDirectoryEntrySchema = z
  .object({
    path: pathSchema,
    mode: integerSchema.max(0o777),
  })
  .strict();
export type ServerWorkspaceBackupDirectoryEntry = z.infer<
  typeof ServerWorkspaceBackupDirectoryEntrySchema
>;

/** Explicit omission record explaining what a Workspace backup leaves out and why. */
export const ServerWorkspaceBackupOmissionSchema = z
  .object({
    what: textSchema,
    reason: textSchema,
  })
  .strict();
export type ServerWorkspaceBackupOmission = z.infer<typeof ServerWorkspaceBackupOmissionSchema>;

/**
 * Closed core + open extension (`DA-2`) manifest schema for server-owned Workspace backups.
 * Unknown additive fields are tolerated without forwarding into core logic; unknown
 * `schemaVersion` or `purpose` fail closed.
 */
export const ServerWorkspaceBackupManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    workspaceId: identitySchema('ws'),
    backupId: identitySchema('wsbak'),
    sourceDeploymentId: identitySchema('dep'),
    sourceGeneration: z.number().int().positive(),
    purpose: ServerWorkspaceBackupPurposeSchema,
    capturedRevision: z.number().int().positive(),
    createdAt: z.iso.datetime(),
    request: ServerWorkspaceBackupRequestBindingSchema.nullable(),
    knowledgeBaseIds: z.array(identitySchema('kb')).max(MAX_ENTRIES).optional(),
    inventory: inventorySchema,
    directories: z.array(ServerWorkspaceBackupDirectoryEntrySchema).max(MAX_ENTRIES),
    omissions: z.array(ServerWorkspaceBackupOmissionSchema).max(MAX_ENTRIES),
  })
  .passthrough();
export type ServerWorkspaceBackupManifest = z.infer<typeof ServerWorkspaceBackupManifestSchema>;

/** Completion seal binding exact canonical manifest bytes on disk. */
export const ServerWorkspaceBackupSealSchema = z
  .object({
    schemaVersion: z.literal(1),
    workspaceId: identitySchema('ws'),
    backupId: identitySchema('wsbak'),
    manifestDigest: digestSchema,
    sealedAt: z.iso.datetime(),
  })
  .passthrough();
export type ServerWorkspaceBackupSeal = z.infer<typeof ServerWorkspaceBackupSealSchema>;

/** Verified result returned by the single canonical operational backup verifier. */
export interface VerifiedServerWorkspaceBackup {
  readonly bundleDir: string;
  readonly manifest: ServerWorkspaceBackupManifest;
  readonly seal: ServerWorkspaceBackupSeal;
  readonly manifestDigest: string;
  readonly manifestSha256: string;
  readonly sealSha256: string;
  readonly manifestByteLength: number;
  readonly sealByteLength: number;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/** Recognizes top-level live Light App databases (`light-apps/<appId>/data.sqlite`), never immutable snapshots. */
export function isLiveLightAppBackupDbPath(relPath: string): boolean {
  const parts = relPath.split('/');
  return parts.length === 3 && parts[0] === 'light-apps' && parts[2] === LIGHT_APP_DB_BASENAME;
}

/**
 * Fast metadata-only seal and identity check for server-owned Workspace backups.
 *
 * Validates canonical root/metadata paths, schema, canonical manifest digest against `seal.json`,
 * deployment/Workspace/backup identity, purpose, source generation, request binding, and optional
 * pinned manifest digest without walking or hashing member files or opening SQLite databases.
 * Used on the shared storage writer after the file worker has already run the full bundle verifier.
 */
export function verifyServerWorkspaceBackupSealSync(input: {
  readonly bundleDir: string;
  readonly expectedWorkspaceId: string;
  readonly expectedBackupId: string;
  readonly expectedDeploymentId: string;
  readonly expectedPurposes?: readonly ServerWorkspaceBackupPurpose[] | undefined;
  readonly expectedSourceGeneration?: number | undefined;
  readonly expectedRequest?: ServerWorkspaceBackupRequestBinding | null | undefined;
  readonly expectedManifestDigest?: string | undefined;
}): {
  readonly bundleDir: string;
  readonly manifest: ServerWorkspaceBackupManifest;
  readonly seal: ServerWorkspaceBackupSeal;
  readonly manifestDigest: string;
} {
  const { bundleDir } = input;
  const rootStat = lstatSync(bundleDir, { throwIfNoEntry: false });
  if (!rootStat) {
    throw new Error('Workspace backup bundle not found.');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Workspace backup bundle root is not a canonical directory.');
  }
  assertCanonicalDirectory(bundleDir);

  const manifestPath = join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE);
  const sealPath = join(bundleDir, WORKSPACE_BACKUP_SEAL_FILE);
  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
  const sealStat = lstatSync(sealPath, { throwIfNoEntry: false });
  if (!manifestStat || !sealStat) {
    throw new Error('Workspace backup bundle metadata is missing.');
  }
  if (
    !manifestStat.isFile() ||
    manifestStat.isSymbolicLink() ||
    !sealStat.isFile() ||
    sealStat.isSymbolicLink() ||
    manifestStat.size > MAX_METADATA_BYTES ||
    sealStat.size > MAX_METADATA_BYTES
  ) {
    throw new Error('Workspace backup bundle metadata is invalid.');
  }

  const rawManifestText = readCanonicalTextFile(manifestPath);
  const rawSealText = readCanonicalTextFile(sealPath);
  const rawManifest = JSON.parse(rawManifestText) as unknown;
  const rawSeal = JSON.parse(rawSealText) as unknown;
  const manifest = ServerWorkspaceBackupManifestSchema.parse(rawManifest);
  const seal = ServerWorkspaceBackupSealSchema.parse(rawSeal);
  validateInventory(manifest.inventory);

  const manifestDigest = `sha256:${sha256CanonicalJson(rawManifest)}`;
  if (
    manifest.workspaceId !== input.expectedWorkspaceId ||
    manifest.backupId !== input.expectedBackupId ||
    manifest.sourceDeploymentId !== input.expectedDeploymentId ||
    seal.workspaceId !== input.expectedWorkspaceId ||
    seal.backupId !== input.expectedBackupId ||
    seal.manifestDigest !== manifestDigest ||
    (input.expectedManifestDigest !== undefined && manifestDigest !== input.expectedManifestDigest)
  ) {
    throw new Error('Workspace backup seal or identity mismatch.');
  }
  if (input.expectedPurposes !== undefined && !input.expectedPurposes.includes(manifest.purpose)) {
    throw new Error(`Workspace backup purpose "${manifest.purpose}" is not permitted here.`);
  }
  if (
    input.expectedSourceGeneration !== undefined &&
    manifest.sourceGeneration !== input.expectedSourceGeneration
  ) {
    throw new Error('Workspace backup source generation mismatch.');
  }
  if (input.expectedRequest !== undefined) {
    if (input.expectedRequest === null) {
      if (manifest.request !== null) {
        throw new Error('Workspace backup request binding mismatch.');
      }
    } else if (
      !manifest.request ||
      manifest.request.command !== input.expectedRequest.command ||
      manifest.request.requestId !== input.expectedRequest.requestId ||
      manifest.request.actorId !== input.expectedRequest.actorId ||
      manifest.request.inputHash !== input.expectedRequest.inputHash
    ) {
      throw new Error('Workspace backup request binding does not match this command.');
    }
  }
  return { bundleDir, manifest, seal, manifestDigest };
}

/**
 * Single canonical synchronous verifier for server-owned Workspace operational backups.
 *
 * Used by capture, verify, download, restore (W7/W1), and final deletion (W8) so every consumer
 * enforces the exact same seal, identity, purpose, generation, request binding, inventory
 * bijection, empty-directory bijection, byte/digest/mode integrity, and SQLite ledger checks.
 */
export function verifyServerWorkspaceBackupBundleSync(input: {
  readonly bundleDir: string;
  readonly expectedWorkspaceId: string;
  readonly expectedBackupId: string;
  readonly expectedDeploymentId: string;
  readonly expectedPurposes?: readonly ServerWorkspaceBackupPurpose[] | undefined;
  readonly expectedSourceGeneration?: number | undefined;
  readonly expectedRequest?: ServerWorkspaceBackupRequestBinding | null | undefined;
  readonly verifySqlite?: ((sqlitePath: string, scope: 'workspace' | 'app') => void) | undefined;
}): VerifiedServerWorkspaceBackup {
  const { bundleDir } = input;
  const rootStat = lstatSync(bundleDir, { throwIfNoEntry: false });
  if (!rootStat) {
    throw new Error('Workspace backup bundle not found.');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Workspace backup bundle root is not a canonical directory.');
  }
  assertCanonicalDirectory(bundleDir);
  const rootDev = rootStat.dev;

  const manifestPath = join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE);
  const sealPath = join(bundleDir, WORKSPACE_BACKUP_SEAL_FILE);
  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
  const sealStat = lstatSync(sealPath, { throwIfNoEntry: false });
  if (!manifestStat || !sealStat) {
    throw new Error('Workspace backup bundle metadata is missing.');
  }
  if (
    !manifestStat.isFile() ||
    manifestStat.isSymbolicLink() ||
    !sealStat.isFile() ||
    sealStat.isSymbolicLink() ||
    manifestStat.size > MAX_METADATA_BYTES ||
    sealStat.size > MAX_METADATA_BYTES
  ) {
    throw new Error('Workspace backup bundle metadata is invalid.');
  }

  const manifestMeasured = measureCanonicalFile(manifestPath);
  const sealMeasured = measureCanonicalFile(sealPath);
  const rawManifestText = readCanonicalTextFile(manifestPath);
  const rawSealText = readCanonicalTextFile(sealPath);
  const rawManifest = JSON.parse(rawManifestText) as unknown;
  const rawSeal = JSON.parse(rawSealText) as unknown;
  const manifest = ServerWorkspaceBackupManifestSchema.parse(rawManifest);
  const seal = ServerWorkspaceBackupSealSchema.parse(rawSeal);
  validateInventory(manifest.inventory);

  const manifestDigest = `sha256:${sha256CanonicalJson(rawManifest)}`;
  if (
    manifest.workspaceId !== input.expectedWorkspaceId ||
    manifest.backupId !== input.expectedBackupId ||
    manifest.sourceDeploymentId !== input.expectedDeploymentId ||
    seal.workspaceId !== input.expectedWorkspaceId ||
    seal.backupId !== input.expectedBackupId ||
    seal.manifestDigest !== manifestDigest
  ) {
    throw new Error('Workspace backup seal or identity mismatch.');
  }
  if (input.expectedPurposes !== undefined && !input.expectedPurposes.includes(manifest.purpose)) {
    throw new Error(`Workspace backup purpose "${manifest.purpose}" is not permitted here.`);
  }
  if (
    input.expectedSourceGeneration !== undefined &&
    manifest.sourceGeneration !== input.expectedSourceGeneration
  ) {
    throw new Error('Workspace backup source generation mismatch.');
  }
  if (input.expectedRequest !== undefined) {
    if (input.expectedRequest === null) {
      if (manifest.request !== null) {
        throw new Error('Workspace backup request binding mismatch.');
      }
    } else if (
      !manifest.request ||
      manifest.request.command !== input.expectedRequest.command ||
      manifest.request.requestId !== input.expectedRequest.requestId ||
      manifest.request.actorId !== input.expectedRequest.actorId ||
      manifest.request.inputHash !== input.expectedRequest.inputHash
    ) {
      throw new Error('Workspace backup request binding does not match this command.');
    }
  }

  // Validate declared directories: unique canonical paths, no collision with regular files.
  assertUnique(manifest.directories.map((dir) => dir.path));
  const inventoryPathSet = new Set(manifest.inventory.map((entry) => entry.path));
  if (!inventoryPathSet.has(PORTABLE_WORKSPACE_DB_RELATIVE_PATH)) {
    throw new Error('Workspace backup omits the portable Workspace database.');
  }
  const expectedDirMap = new Map<string, ServerWorkspaceBackupDirectoryEntry>();
  for (const dir of manifest.directories) {
    if (inventoryPathSet.has(dir.path)) {
      throw new Error(`Workspace backup directory conflicts with file inventory: ${dir.path}`);
    }
    expectedDirMap.set(dir.path, dir);
  }

  // Walk the entire bundle tree strictly (no symlinks, special files, or mount crossings),
  // verifying exact file and directory bijections including POSIX modes for every directory.
  const actualFiles: string[] = [];
  const actualDirs: Array<{ readonly path: string; readonly mode: number }> = [];
  const visit = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const meta = lstatSync(childAbs);
      if (meta.dev !== rootDev) {
        throw new Error(`Workspace backup crosses a filesystem mount at ${childRel}.`);
      }
      if (meta.isSymbolicLink()) {
        throw new Error(`Workspace backup contains a symbolic link: ${childRel}.`);
      }
      if (relPrefix === '' && METADATA_FILES.has(entry.name)) {
        continue;
      }
      if (meta.isDirectory()) {
        actualDirs.push({ path: childRel, mode: meta.mode & 0o777 });
        visit(childAbs, childRel);
      } else if (meta.isFile()) {
        actualFiles.push(childRel);
      } else {
        throw new Error(`Workspace backup contains an unsupported special file: ${childRel}.`);
      }
    }
  };
  visit(bundleDir, '');

  const expectedFileMap = new Map(manifest.inventory.map((entry) => [entry.path, entry]));
  if (actualFiles.length !== expectedFileMap.size) {
    throw new Error('Workspace backup file count does not match manifest inventory.');
  }
  for (const actual of actualFiles) {
    if (!expectedFileMap.has(actual)) {
      throw new Error(`Workspace backup contains an undeclared file: ${actual}.`);
    }
  }
  if (actualDirs.length !== expectedDirMap.size) {
    throw new Error('Workspace backup directory set does not match manifest.');
  }
  for (const actualDir of actualDirs) {
    const expected = expectedDirMap.get(actualDir.path);
    if (!expected || expected.mode !== actualDir.mode) {
      throw new Error(`Workspace backup directory or mode mismatch: ${actualDir.path}.`);
    }
  }

  let totalBytes = 0;
  for (const entry of manifest.inventory) {
    const filePath = join(bundleDir, ...entry.path.split('/'));
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Workspace backup entry is not a regular file: ${entry.path}.`);
    }
    const measured = measureCanonicalFile(filePath);
    if (
      measured.byteLength !== entry.bytes ||
      measured.contentDigest !== entry.sha256 ||
      (stat.mode & 0o777) !== entry.mode
    ) {
      throw new Error(`Workspace backup file failed integrity check: ${entry.path}.`);
    }
    totalBytes += measured.byteLength;
    if (input.verifySqlite) {
      if (entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH) {
        input.verifySqlite(filePath, 'workspace');
      } else if (isLiveLightAppBackupDbPath(entry.path)) {
        input.verifySqlite(filePath, 'app');
      }
    }
  }

  return {
    bundleDir,
    manifest,
    seal,
    manifestDigest,
    manifestSha256: manifestMeasured.contentDigest,
    sealSha256: sealMeasured.contentDigest,
    manifestByteLength: manifestMeasured.byteLength,
    sealByteLength: sealMeasured.byteLength,
    fileCount: manifest.inventory.length,
    totalBytes,
  };
}
