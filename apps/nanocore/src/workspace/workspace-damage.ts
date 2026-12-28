import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { measureCanonicalFile } from '@openkit/storage';
import { type Header, type Pack, pack } from 'tar-stream';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import type {
  FileWorkerKeepAsFoundInput,
  FileWorkerKeptWorkspace,
  FileWorkerWorkspaceDamage,
  FileWorkerWorkspaceLoss,
} from '../storage/file-worker-protocol.js';
import {
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import {
  isProvenSqliteSidecarPath,
  readWorkspaceCopyDatabase,
  verifyPortableSqliteIntegrity,
} from '../storage/migrate.js';
import { fileState, measureTree, syncInstalledFile } from '../storage/stored-trees.js';
import { findUnreadableRecords, WorkspaceCopy } from '../storage/workspace-copy.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import {
  DATABASE_CHECK,
  isLiveLightAppBackupDbPath,
  KEPT_AS_FOUND_FILE,
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
  workspaceBackupDir,
} from './workspace-backup-bundle.js';
import {
  type BackupIdentity,
  isUnreadableSource,
  LEFT_OUT_OF_COPIES,
  publishWorkspaceBackup,
  requireNamedWorkerLosses,
  verifyReadableBackup,
} from './workspace-backup-files.js';

/**
 * A closed Workspace whose records cannot be read. A good backup can replace it, but only when the
 * check proves the damage, and only as the person accepts it. What Core found is kept.
 */

/**
 * Whether an error says that a record is damaged. A machine that cannot answer, a busy database or
 * a fault in Core says nothing about the record.
 */
export function provesDamage(error: unknown): boolean {
  for (let cause = error; cause !== undefined; cause = (cause as Error).cause) {
    if (typeof cause === 'string') return true;
    if (!(cause instanceof Error)) return false;
    if (
      cause instanceof TypeError ||
      cause instanceof RangeError ||
      cause instanceof ReferenceError ||
      cause instanceof AggregateError
    )
      return false;
    const { code } = cause as { readonly code?: unknown };
    if (typeof code !== 'string') continue;
    if (/^SQLITE_(?:CORRUPT|NOTADB)/.test(code)) return true;
    if (/^(?:SQLITE_|ERR_|E[A-Z0-9]+$)/.test(code)) return false;
  }
  return true;
}

/** The most that the headers, the padding and a long name of one archived file take. */
const ARCHIVE_ENTRY_BYTES = 8 * 1024;

type Place = Pick<BackupIdentity, 'dataRoot' | 'workspaceId' | 'sourceGeneration'>;

/** Everything at the place of a Workspace, also what no Workspace has. */
function treeAsFound(
  { dataRoot, workspaceId, sourceGeneration }: Place,
  unreadable?: Map<string, { state: string; cause: unknown }>
) {
  const root = workspaceLiveDir(dataRoot, workspaceId);
  /** Links and special files. */
  const others: string[] = [];
  const tree = measureTree(root, {
    other: (path) => others.push(path),
    unreadable(path, state, cause) {
      if (!unreadable || !isUnreadableSource(cause)) throw cause;
      unreadable.set(path, { state, cause });
    },
  });
  const databasePath = workspaceGenerationPath(root, workspaceId, sourceGeneration);
  const database = relative(root, databasePath).replaceAll(sep, '/');
  const databases = new Set([
    database,
    ...tree.files.map(({ path }) => path).filter(isLiveLightAppBackupDbPath),
  ]);
  return { root, tree, others, database, databases };
}

/** The digest of what was found and of the checks that it failed. */
function digestOfDamage(
  { tree, others, databases }: ReturnType<typeof treeAsFound>,
  failedChecks: readonly string[]
): string {
  // SQLite makes its index of the log and an empty log again whenever somebody reads.
  const files = tree.files.filter(
    ({ path, bytes }) =>
      !isProvenSqliteSidecarPath(path, databases) || !(path.endsWith('-shm') || bytes === 0)
  );
  const { directories } = tree;
  return `sha256:${sha256CanonicalJson({ files, directories, others, failedChecks })}`;
}

/** Reads a closed Workspace at its place, and names everything in it that is damaged. */
export function findWorkspaceDamage(
  input: Place & { readonly includeWorkerLoss?: false }
): Promise<FileWorkerWorkspaceDamage | null>;
export function findWorkspaceDamage(
  input: Place & { readonly includeWorkerLoss?: boolean }
): Promise<FileWorkerWorkspaceDamage | FileWorkerWorkspaceLoss | null>;
export async function findWorkspaceDamage(
  input: Place & { readonly includeWorkerLoss?: boolean }
): Promise<FileWorkerWorkspaceDamage | FileWorkerWorkspaceLoss | null> {
  const { workspaceId } = input;
  const unreadable = new Map<string, { state: string; cause: unknown }>();
  const found = treeAsFound(input, unreadable);
  const { root, tree, others, database, databases } = found;
  const failedChecks: string[] = [];
  const fail = (records: string, cause: unknown) => {
    if (!provesDamage(cause)) {
      console.warn(`Workspace ${workspaceId}: a check did not finish.`, cause);
      throw new WorkerTaskError(
        'recovery_required',
        `Core could not finish the check of the ${records} of this Workspace.`
      );
    }
    failedChecks.push(records);
  };

  for (const path of others) fail(`file ${path}`, 'It is a link or a special file.');
  for (const path of databases) {
    try {
      verifyPortableSqliteIntegrity(join(root, path));
    } catch (cause) {
      fail(path === database ? DATABASE_CHECK : `database ${path}`, cause);
    }
  }
  if (!failedChecks.includes(DATABASE_CHECK)) {
    const files = tree.files
      .map(({ path }) => path)
      .filter(
        (path) =>
          path !== database &&
          !isProvenSqliteSidecarPath(path, databases) &&
          !LEFT_OUT_OF_COPIES.has(path.split('/')[0]!)
      );
    const lostWorkerFiles = await readWorkspaceCopyDatabase(join(root, database), async (tx) => {
      const copy = new WorkspaceCopy(
        workspaceId,
        root,
        new Set(files),
        tx,
        false,
        new Set(unreadable.keys())
      );
      const failures = await findUnreadableRecords(WORKSPACE_RECORDS, copy);
      for (const { records, cause } of failures) fail(records, cause);
      requireNamedWorkerLosses(unreadable, copy.lostWorkerFiles);
      return copy.lostWorkerFiles;
    });
    if (failedChecks.length === 0) {
      if (!input.includeWorkerLoss || !lostWorkerFiles.length) return null;
      // Use only paths found in the tree. Unreadable files have identity but no measured bytes.
      const losses = [...lostWorkerFiles].sort((a, b) => compareCodeUnits(a.path, b.path));
      const paths = new Set(losses.map(({ path }) => path));
      const measured = tree.files
        .filter(({ path }) => paths.has(path))
        .map((file) => ({
          ...file,
          state: fileState(lstatSync(join(root, file.path), { bigint: true })),
        }));
      const observations = losses.map((loss) => ({
        ...loss,
        unreadable: unreadable.get(loss.path)?.state ?? null,
      }));
      return {
        lostWorkerFiles: losses,
        observationDigest: sha256CanonicalJson({ observations, measured }),
      };
    }
  }
  // A damaged original must be archived byte for byte, including every file still present.
  if (unreadable.size)
    throw new WorkerTaskError('recovery_required', 'The damaged Workspace cannot be read in full.');

  return {
    damageDigest: digestOfDamage(found, failedChecks),
    failedChecks,
    keptBytes:
      tree.totalBytes +
      ARCHIVE_ENTRY_BYTES * (tree.files.length + tree.directories.length + others.length + 1),
  };
}

/** Writes a whole tree into an archive, and proves that it holds the bytes that were measured. */
async function writeTree(
  archive: Pack,
  { root, tree, others }: ReturnType<typeof treeAsFound>
): Promise<void> {
  const entry = (header: Partial<Header> & Pick<Header, 'name'>) =>
    new Promise<void>((resolve, reject) => {
      archive.entry(header, (error) => (error ? reject(error) : resolve()));
    });
  for (const { path, mode } of tree.directories) {
    const { mtime } = lstatSync(join(root, path));
    await entry({ name: `${path}/`, type: 'directory', mode, mtime });
  }
  for (const path of others) {
    const stat = lstatSync(join(root, path));
    if (!stat.isSymbolicLink()) continue;
    const linkname = readlinkSync(join(root, path));
    await entry({ name: path, type: 'symlink', linkname, mtime: stat.mtime });
  }
  for (const { path, mode, bytes, sha256 } of tree.files) {
    const { mtime } = lstatSync(join(root, path));
    const hash = createHash('sha256');
    await pipeline(
      createReadStream(join(root, path)),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          yield chunk;
        }
      },
      archive.entry({ name: path, type: 'file', mode, size: bytes, mtime })
    );
    if (`sha256:${hash.digest('hex')}` !== sha256)
      throw new WorkerTaskError('recovery_required', `${path} changed while Core kept it.`);
  }
  archive.finalize();
}

/** Keeps the whole tree of a damaged Workspace as it is, in one archive that nobody restores. */
export async function keepWorkspaceAsFound(
  input: FileWorkerKeepAsFoundInput
): Promise<{ readonly manifestDigest: string; readonly bytes: number }> {
  const { damageDigest, failedChecks } = input;
  const found = treeAsFound(input);
  if (digestOfDamage(found, failedChecks) !== damageDigest)
    throw new WorkerTaskError('conflict', 'The damaged Workspace changed before Core kept it.');
  return publishWorkspaceBackup(
    input,
    async (stageDir) => {
      const archivePath = join(stageDir, KEPT_AS_FOUND_FILE);
      const archive = pack();
      await Promise.all([
        writeTree(archive, found).catch((error) => {
          archive.destroy(error);
          throw error;
        }),
        pipeline(archive, createWriteStream(archivePath, { flags: 'wx', mode: 0o600 })),
      ]);
      syncInstalledFile(archivePath);
      const { byteLength: bytes, contentDigest: sha256 } = measureCanonicalFile(archivePath);
      return {
        inventory: [],
        directories: [],
        omissions: found.others
          .filter((path) => !lstatSync(join(found.root, path)).isSymbolicLink())
          .map((path) => ({ what: `special-file:${path}`, reason: 'has-no-content' })),
        asFound: { damageDigest, failedChecks: [...failedChecks], archive: { bytes, sha256 } },
      };
    },
    async (stageDir) => {
      const { manifest, manifestDigest } = verifyServerWorkspaceBackupSealSync({
        bundleDir: stageDir,
        expectedWorkspaceId: input.workspaceId,
        expectedBackupId: input.backupId,
        expectedDeploymentId: readDataRootLayoutMarker(input.dataRoot).deploymentId,
        mayBeAsFound: true,
      });
      return { manifestDigest, bytes: manifest.asFound!.archive.bytes };
    }
  );
}

/** Reads again every byte of the copy that a restore kept, whether it is a backup or as found. */
export async function verifyKeptWorkspace(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly kept: FileWorkerKeptWorkspace;
}): Promise<void> {
  const { dataRoot, workspaceId, kept } = input;
  try {
    if (!kept.manifestDigest) throw new Error('The kept copy has no verified digest.');
    const expected = {
      bundleDir: workspaceBackupDir(dataRoot, workspaceId, kept.backupId),
      expectedWorkspaceId: workspaceId,
      expectedBackupId: kept.backupId,
      expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      expectedPurposes: ['preservation'],
      expectedSourceGeneration: kept.sourceGeneration,
      expectedManifestDigest: kept.manifestDigest,
      expectedRequest: kept.admission?.request,
    } as const;
    const { asFound, capturedRevision } = verifyServerWorkspaceBackupSealSync({
      ...expected,
      mayBeAsFound: true,
    }).manifest;
    if (kept.admission && kept.admission.revision !== capturedRevision)
      throw new Error('The kept copy belongs to a different Workspace revision.');
    if (!asFound) {
      await verifyReadableBackup(expected);
      return;
    }
    const files = [KEPT_AS_FOUND_FILE, WORKSPACE_BACKUP_MANIFEST_FILE, WORKSPACE_BACKUP_SEAL_FILE];
    const { byteLength, contentDigest } = measureCanonicalFile(
      join(expected.bundleDir, KEPT_AS_FOUND_FILE)
    );
    if (
      readdirSync(expected.bundleDir).sort().join('/') !== files.sort().join('/') ||
      byteLength !== asFound.archive.bytes ||
      contentDigest !== asFound.archive.sha256
    )
      throw new Error('The archive of the damaged state is not the one that Core kept.');
  } catch (cause) {
    throw new WorkerTaskError(
      'recovery_required',
      'The copy that Core kept of the replaced Workspace cannot be verified, so the replaced Workspace stays.',
      { cause }
    );
  }
}
