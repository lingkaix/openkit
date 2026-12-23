import { join } from 'node:path';
import { readRetainedV1 } from '@openkit/protocol';
import { measureCanonicalFile, readCanonicalTextFile } from '@openkit/storage';
import type { ContentOwner } from './content-body.js';
import type { StorageReadTx, StorageWriteTx } from './core-write-operation-table.js';

/**
 * Copies of a Workspace: a backup, a restore before and after it takes its place, and the last copy
 * before a deletion.
 *
 * Nobody writes to such a copy while Core checks it. The code that makes and moves copies does not
 * know what the records mean. Each owner names its records here and reads them with the code that
 * serves them, so a copy that Core calls good is one that Core can serve.
 */

/** A file of a copy that is missing or holds other bytes. The path is relative to the Workspace. */
export class WorkspaceCopyFileError extends Error {}

/** One closed copy of a Workspace. */
export class WorkspaceCopy<T extends StorageReadTx = StorageReadTx> {
  readonly owner: ContentOwner;

  constructor(
    readonly workspaceId: string,
    /** Directory with the layout of a Workspace. It never appears in a message. */
    readonly root: string,
    /** Every file of the copy except its database, relative to the root. */
    readonly files: ReadonlySet<string>,
    readonly tx: T,
    /** A restore already holds the changes that its owners make to it. A backup never does. */
    readonly restored = false
  ) {
    this.owner = { kind: 'workspace', workspaceId };
  }

  /** Reads all rows of a query in pages, so that a large table never sits in memory at once. */
  *rows<TRow>(table: string, columns = '*'): Generator<TRow> {
    for (let after = 0; ; ) {
      const page = this.tx.all<TRow & { readonly copy_rowid: number }>(
        `SELECT rowid AS copy_rowid, ${columns} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 200`,
        after
      );
      yield* page;
      const last = page.at(-1);
      if (!last) return;
      after = last.copy_rowid;
    }
  }

  /** Files of the copy below one directory. */
  filesBelow(directory: string): string[] {
    return [...this.files].filter((path) => path.startsWith(`${directory}/`));
  }

  /** The absolute path of a file that a record names. */
  requireFile(path: string): string {
    if (!this.files.has(path)) throw new WorkspaceCopyFileError(`${path} is missing.`);
    return join(this.root, ...path.split('/'));
  }

  readText(path: string): string {
    return readCanonicalTextFile(this.requireFile(path));
  }

  /** Proves that a file holds the bytes that its record describes. */
  requireBytes(
    path: string,
    expected: { readonly contentDigest: string; readonly byteLength?: number | undefined }
  ): void {
    const { contentDigest, byteLength } = measureCanonicalFile(this.requireFile(path));
    if (
      contentDigest !== expected.contentDigest ||
      (expected.byteLength !== undefined && byteLength !== expected.byteLength)
    )
      throw new WorkspaceCopyFileError(`${path} does not hold the bytes of its record.`);
  }
}

/** Reads the record that a row keeps as JSON, once its version is known. */
export function readPayload<T>(
  row: { readonly schema_version: unknown; readonly payload_json: string },
  schema: { readonly parse: (value: unknown) => T }
): T {
  return schema.parse(
    readRetainedV1({ schemaVersion: row.schema_version }, () => JSON.parse(row.payload_json))
  );
}

/** A restore that no reader can see yet. Its files and its database are private. */
export interface WorkspaceRestore {
  readonly copy: WorkspaceCopy<StorageWriteTx>;
  /** The database of the Workspace that the restore replaces, unless nobody can read it. */
  readonly replaced: StorageReadTx | null;
  /** Who owns the Workspace now. */
  readonly ownerUserId: string;
  readonly now: string;
  /** The person who asked for the restore, and the request. */
  readonly restoredBy: { readonly userId: string; readonly requestId: string };
  /** Turns that the backup caught at work. Their owner ends them and names them here. */
  readonly interruptedTurnIds: string[];
}

/** The records of one owner in a Workspace that are read and restored together. */
export interface WorkspaceRecords {
  /** What a person would call these records. */
  readonly name: string;
  readonly tables: readonly string[];
  /**
   * Files and directories, relative to the Workspace. A path that ends with `*` stands for every
   * name with that start. No file has two owners.
   */
  readonly paths: readonly string[];
  /** Directories that no copy holds, because Core makes them again or keeps nothing in them. */
  readonly leftOut?: readonly string[] | undefined;
  /** Reads every record that the owner relies on, and throws when one cannot be read. */
  readonly verify: (copy: WorkspaceCopy) => void | Promise<void>;
  /**
   * Changes what must not come back as it was, for example a permission that somebody took away
   * after the backup. It runs in a write of its own, before `verify` reads the restore.
   */
  readonly restore?: ((restore: WorkspaceRestore) => void) | undefined;
}

/** Records in a copy that nobody can read, or that no owner knows. */
export class UnreadableWorkspaceRecordsError extends Error {
  constructor(
    readonly records: string,
    cause: unknown
  ) {
    super(
      cause instanceof WorkspaceCopyFileError
        ? `The ${records} of this Workspace cannot be read. ${cause.message}`
        : `The ${records} of this Workspace cannot be read.`,
      { cause }
    );
  }
}

/** The records that a file belongs to. */
export function ownersOf(all: readonly WorkspaceRecords[], file: string): string[] {
  const covers = (path: string) =>
    path.endsWith('*')
      ? file.startsWith(path.slice(0, -1))
      : file === path || file.startsWith(`${path}/`);
  return all.flatMap(({ name, paths }) => paths.filter(covers).map(() => name));
}

/** Directories at the top of a Workspace that no copy holds. */
export function leftOutOfCopies(all: readonly WorkspaceRecords[]): ReadonlySet<string> {
  return new Set(all.flatMap(({ leftOut = [] }) => leftOut));
}

/** The tables and files of a copy that no owner reads. Nobody could tell whether they are good. */
export function withoutOwner(
  all: readonly WorkspaceRecords[],
  copy: WorkspaceCopy
): UnreadableWorkspaceRecordsError[] {
  const tables = new Set(all.flatMap((records) => records.tables));
  return [
    ...copy.tx
      .all<{ readonly name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'`
      )
      .filter(({ name }) => !tables.has(name))
      .map(({ name }) => new UnreadableWorkspaceRecordsError(`table ${name}`, 'no owner')),
    ...[...copy.files]
      .filter((file) => ownersOf(all, file).length !== 1)
      .map((file) => new UnreadableWorkspaceRecordsError(`file ${file}`, 'not exactly one owner')),
  ];
}

/** Reads every record of a copy with the code of its owner, and names all that cannot be read. */
export async function findUnreadableRecords(
  all: readonly WorkspaceRecords[],
  copy: WorkspaceCopy
): Promise<UnreadableWorkspaceRecordsError[]> {
  const unreadable = withoutOwner(all, copy);
  for (const { name, verify } of all) {
    try {
      await verify(copy);
    } catch (cause) {
      unreadable.push(new UnreadableWorkspaceRecordsError(name, cause));
    }
  }
  return unreadable;
}

/** Refuses a copy with records that cannot be read. */
export async function verifyWorkspaceCopy(
  all: readonly WorkspaceRecords[],
  copy: WorkspaceCopy
): Promise<void> {
  const [first] = await findUnreadableRecords(all, copy);
  if (first) throw first;
}

/** Lets every owner change its records in a private restore, each in a write of its own. */
export function restoreWorkspaceRecords(
  all: readonly WorkspaceRecords[],
  write: (change: (tx: StorageWriteTx) => void) => void,
  restore: Omit<WorkspaceRestore, 'copy'> & Pick<WorkspaceCopy, 'workspaceId' | 'root' | 'files'>
): void {
  const { workspaceId, root, files } = restore;
  for (const records of all) {
    if (!records.restore) continue;
    write((tx) =>
      records.restore!({
        ...restore,
        copy: new WorkspaceCopy(workspaceId, root, files, tx, true),
      })
    );
  }
}
