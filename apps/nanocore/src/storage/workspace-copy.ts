import { join } from 'node:path';
import type { RequiredFeatureId } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import type { WorkspaceRestoreKnowledgeSchemaChange } from '@openkit/protocol/retained';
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

/**
 * A file that Core kept of the finished work of a Worker, and that a copy does not have as it was.
 * Nobody can bring it back, so the copy is made without it and names it.
 */
export interface LostWorkerFile {
  readonly turnId: string;
  /** Relative to the Workspace. */
  readonly path: string;
  readonly state: 'missing' | 'damaged';
}

/** What a record says of the bytes of a file. */
interface FileBytes {
  readonly contentDigest: string;
  readonly byteLength?: number | undefined;
}

/** One closed copy of a Workspace. */
export class WorkspaceCopy<T extends StorageReadTx = StorageReadTx> {
  readonly owner: ContentOwner;
  /** What the owners found lost while they read their records. */
  readonly lostWorkerFiles: LostWorkerFile[] = [];
  readonly #measured = new Map<string, ReturnType<typeof measureCanonicalFile>>();

  constructor(
    readonly workspaceId: string,
    /** Directory with the layout of a Workspace. It never appears in a message. */
    readonly root: string,
    /** Every file of the copy except its database, relative to the root. */
    readonly files: ReadonlySet<string>,
    readonly tx: T,
    /** A restore already holds the changes that its owners make to it. A backup never does. */
    readonly restored = false,
    /** Files of the Workspace that are not in the copy, because the disk did not give them back. */
    readonly unreadable: ReadonlySet<string> = new Set()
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

  /** The size and the digest of a file, or null when the copy does not have it. */
  measure(path: string): ReturnType<typeof measureCanonicalFile> | null {
    if (!this.files.has(path)) return null;
    const measured = this.#measured.get(path) ?? measureCanonicalFile(this.requireFile(path));
    this.#measured.set(path, measured);
    return measured;
  }

  /** Whether a file holds the bytes that its record describes. */
  stateOf(path: string, expected: FileBytes): 'whole' | LostWorkerFile['state'] {
    const found = this.measure(path);
    if (!found) return 'missing';
    return found.contentDigest === expected.contentDigest &&
      (expected.byteLength === undefined || found.byteLength === expected.byteLength)
      ? 'whole'
      : 'damaged';
  }

  /** Proves that a file holds the bytes that its record describes. */
  requireBytes(path: string, expected: FileBytes): void {
    this.requireFile(path);
    if (this.stateOf(path, expected) !== 'whole')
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

/** The live Workspace that a restore replaces, read-only while frozen. */
export interface ReplacedWorkspace {
  readonly tx: StorageReadTx;
  /** Directory with the layout of the live Workspace. It never appears in a message. */
  readonly root: string;
  /** Whether the named record family was readable in the replaced Workspace. */
  isReadable(familyName: string): boolean;
}

/** A restore that no reader can see yet. Its files and its database are private. */
export interface WorkspaceRestore {
  readonly copy: WorkspaceCopy<StorageWriteTx>;
  /** Staged Workspace database generation receiving any restore-time SQLite publication. */
  readonly targetGeneration: string;
  /** The live Workspace that the restore replaces, null only when its database cannot be read. */
  readonly replaced: ReplacedWorkspace | null;
  /** The live Workspace on the disk, also when its database cannot be read. It is frozen by now. */
  readonly liveRoot: string;
  /** Whether the running Core refuses Channels although the present settings may not say so yet. */
  readonly channelsBlocked: boolean;
  /** Who owns the Workspace now. */
  readonly ownerUserId: string;
  readonly now: string;
  /** The person who asked for the restore, and the request. */
  readonly restoredBy: { readonly userId: string; readonly requestId: string };
  /** Turns that the backup caught at work. Their owner ends them and names them here. */
  readonly interruptedTurnIds: string[];
  unboundReferences?: string[] | undefined;
  /** Comparison of the restored and replaced Knowledge Scope Schemas, filled by the Knowledge owner. */
  knowledgeSchemaChange?: WorkspaceRestoreKnowledgeSchemaChange | undefined;
}

/**
 * Takes what an export of a Workspace holds. A path is relative to the export, and nothing is written
 * twice. An export is for work outside OpenKit, so it holds records and not databases.
 */
export interface WorkspaceExportWriter {
  /** What only Core knows of the Workspace. */
  readonly workspace: { readonly lifecycleState: string; readonly ownerUserId: string };
  json(path: string, value: unknown): Promise<void>;
  text(path: string, text: string): Promise<void>;
  /** One record in each line. A file without a record is left out unless a reader expects it. */
  lines(path: string, records: Iterable<unknown>, expected?: boolean): Promise<void>;
  /** The bytes of a file of the copy. */
  file(path: string, source: string): Promise<void>;
  /** Names something that a reader of the export has to understand. */
  requires(...features: readonly RequiredFeatureId[]): void;
  /** The version of the Notebook that the export holds. */
  knowledgeNotebookRevision?: string | undefined;
}

/** What an export of a Workspace holds of the records of one owner. */
export interface WorkspaceRecordsExport {
  /** Tables whose rows the export holds as they are. */
  readonly rows?: readonly string[] | undefined;
  /** Tables and paths that `write` puts into a form that a reader outside OpenKit can use. */
  readonly written?: readonly string[] | undefined;
  readonly write?: ((copy: WorkspaceCopy, out: WorkspaceExportWriter) => Promise<void>) | undefined;
  /** Tables and paths that the export leaves out, each with the reason. */
  readonly leftOut?: Readonly<Record<string, string>> | undefined;
}

/** The records of one owner in a Workspace that are read, restored and exported together. */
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
  /**
   * Removes files below `root` that a write put there before it failed to commit. No record names
   * them, so they are nobody's. It runs while nobody writes: when Core starts, and before a copy.
   */
  readonly removeUnaccepted?: ((tx: StorageReadTx, root: string) => void) | undefined;
  /** Reads every record that the owner relies on, and throws when one cannot be read. */
  readonly verify: (copy: WorkspaceCopy) => void | Promise<void>;
  /**
   * Changes what must not come back as it was, for example a permission that somebody took away
   * after the backup. It runs in a write of its own, before `verify` reads the restore.
   */
  readonly restore?: ((restore: WorkspaceRestore) => void) | undefined;
  /**
   * Sentence shown in the `workspace_damaged` refusal before a person accepts restoring over a
   * damaged Workspace, decided from which record families of the live Workspace can still be read.
   */
  readonly restoreWarning?:
    | ((isReadable: (familyName: string) => boolean) => string | null)
    | undefined;
  /** Says for every table and path of this owner what an export does with it. */
  readonly exports: WorkspaceRecordsExport;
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

/** Removes what no owner accepted from the place of a Workspace. Nobody writes to it meanwhile. */
export function removeUnacceptedFiles(
  all: readonly WorkspaceRecords[],
  tx: StorageReadTx,
  root: string
): void {
  for (const { removeUnaccepted } of all) removeUnaccepted?.(tx, root);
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

/** Refuses a copy with records that cannot be read, and names the lost files of finished Workers. */
export async function verifyWorkspaceCopy(
  all: readonly WorkspaceRecords[],
  copy: WorkspaceCopy
): Promise<readonly LostWorkerFile[]> {
  const [first] = await findUnreadableRecords(all, copy);
  if (first) throw first;
  return copy.lostWorkerFiles;
}

/** Collects the family-owned restore warnings for a damaged live Workspace. */
export function collectRestoreWarnings(
  all: readonly WorkspaceRecords[],
  failedChecks: readonly string[],
  databaseCheck: string
): string[] {
  const failed = new Set(failedChecks);
  const databaseReadable = !failed.has(databaseCheck);
  const isReadable = (familyName: string) => databaseReadable && !failed.has(familyName);
  const warnings: string[] = [];
  for (const family of all) {
    const warning = family.restoreWarning?.(isReadable);
    if (warning) warnings.push(warning);
  }
  return warnings;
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
    write((tx) => {
      const stepRestore: WorkspaceRestore = {
        ...restore,
        copy: new WorkspaceCopy(workspaceId, root, files, tx, true),
      };
      records.restore!(stepRestore);
      if (stepRestore.unboundReferences) restore.unboundReferences = stepRestore.unboundReferences;
      if (stepRestore.knowledgeSchemaChange !== undefined) {
        restore.knowledgeSchemaChange = stepRestore.knowledgeSchemaChange;
      }
    });
  }
}

/** Writes what an export holds of a copy whose records can all be read. */
export async function exportWorkspaceRecords(
  all: readonly WorkspaceRecords[],
  copy: WorkspaceCopy,
  out: WorkspaceExportWriter
): Promise<void> {
  for (const { exports } of all) {
    for (const table of exports.rows ?? [])
      await out.lines(`records/tables/${table}.jsonl`, rowsAsTheyAre(copy, table));
    await exports.write?.(copy, out);
  }
}

function* rowsAsTheyAre(copy: WorkspaceCopy, table: string): Generator<unknown> {
  for (const { copy_rowid: _position, ...row } of copy.rows<{ readonly copy_rowid?: number }>(
    table
  ))
    yield row;
}

/** Reads records one after the other in the form that an export holds. */
export function* projected<TRow, TRecord>(
  rows: Iterable<TRow>,
  project: (row: TRow) => TRecord | undefined
): Generator<TRecord> {
  for (const row of rows) {
    const record = project(row);
    if (record !== undefined) yield record;
  }
}
