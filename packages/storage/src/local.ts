import { constants as bufferConstants } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs';
import fs, {
  chmod,
  type FileHandle,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { type Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StorageFailure } from './contract.js';

/** Internal failure propagation without native paths or error messages in responses. */
class Refusal extends Error {
  constructor(readonly result: StorageFailure) {
    super(result.status);
  }
}

/** Propagate one explicit public outcome. */
function refuse(result: StorageFailure): never {
  throw new Refusal(result);
}

/** Require canonical relative components instead of repairing caller paths. */
function safePath(path: string, allowEmpty: boolean): boolean {
  return (
    typeof path === 'string' &&
    (path === ''
      ? allowEmpty
      : path.length <= 4096 &&
        !path.includes('\\') &&
        !path.includes('\0') &&
        path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'))
  );
}

/** A sibling native prefix does not count as a child of the admitted root. */
function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../'));
}

/** Pin each parent before opening its child; a concurrent rename cannot redirect traversal. */
async function confined(root: string, path: string, directory = false): Promise<FileHandle> {
  if (!safePath(path, directory)) refuse({ status: 'invalid-request' });
  const target = resolve(root, path);
  if (!inside(root, target)) refuse({ status: 'invalid-request' });
  const volume = parse(root).root;
  const parts = [
    ...root.slice(volume.length).split(sep).filter(Boolean),
    ...path.split('/').filter(Boolean),
  ];
  let current = await open(
    volume,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  try {
    for (let index = 0; index < parts.length; index++) {
      const parent = await descriptorPath(current);
      const flags =
        constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (index < parts.length - 1 || directory ? constants.O_DIRECTORY : 0);
      const next = await open(join(parent, parts[index]!), flags);
      try {
        await current.close();
      } catch (error) {
        await next.close();
        throw error;
      }
      current = next;
    }
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

/** Use only a kernel path that resolves to the opened directory, never the mutable source name. */
async function descriptorPath(handle: FileHandle): Promise<string> {
  const expected = await handle.stat({ bigint: true });
  for (const root of ['/proc/self/fd', '/dev/fd']) {
    const path = join(root, String(handle.fd));
    try {
      const actual = await stat(path, { bigint: true });
      if (actual.isDirectory() && actual.dev === expected.dev && actual.ino === expected.ino)
        return path;
    } catch {
      /* Another supported descriptor namespace can still provide the primitive. */
    }
  }
  refuse({ status: 'unavailable', reason: 'unsupported' });
}

/** Refuse a changed logical binding before disclosure; byte reads already use pinned handles. */
async function verifyBinding(root: string, path: string, expected: string, directory = false) {
  const current = await confined(root, path, directory);
  try {
    const actual = await current.stat({ bigint: true });
    if (`${actual.dev}:${actual.ino}` !== expected)
      refuse({ status: 'unavailable', reason: 'changed' });
  } finally {
    await current.close();
  }
}

/** Copies and verifies independent bytes, synchronizing a destination before return. */
export async function copyVerifiedFile(
  input: Parameters<typeof copyIndependentFile>[0]
): Promise<{ bytes: number; sha256: string; mode: number }> {
  const result = await copyIndependentFile(input, true);
  if (!result.sha256) throw new Error('Verified copy has no digest.');
  return { ...result, sha256: result.sha256 };
}

/** Makes an independent private cut only; the caller must verify and sync before publishing a seal. */
export async function copyFileForCut(input: {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly maxBytes: number;
  readonly mode?: number;
}): Promise<{ bytes: number; mode: number }> {
  const { bytes, mode } = await copyIndependentFile(input, false);
  return { bytes, mode };
}

/** Copies independently owned regular bytes, verifies their original digest and synchronizes before returning. */
async function copyIndependentFile(
  input: {
    readonly sourcePath: string;
    readonly destinationPath?: string;
    readonly expectedBytes?: number;
    readonly expectedSha256?: string;
    readonly mode?: number;
    readonly maxBytes?: number;
  },
  verify: boolean
): Promise<{ bytes: number; sha256: string | undefined; mode: number }> {
  const sourceRoot = dirname(resolve(input.sourcePath));
  const sourceName = basename(input.sourcePath);
  const source = await confined(sourceRoot, sourceName);
  let destinationParent: FileHandle | undefined;
  let destination: string | undefined;
  let output: FileHandle | undefined;
  let owned = false;
  try {
    const before = await source.stat({ bigint: true });
    const limit = input.maxBytes ?? Number.MAX_SAFE_INTEGER;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 0 ||
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size > BigInt(limit) ||
      (input.expectedBytes !== undefined && BigInt(input.expectedBytes) !== before.size)
    )
      throw new Error('Durable source is not an admitted regular file.');
    if (input.destinationPath) {
      destinationParent = await confined(dirname(resolve(input.destinationPath)), '', true);
      destination = join(await descriptorPath(destinationParent), basename(input.destinationPath));
      output = await open(destination, 'wx', 0o600);
      owned = true;
    }
    const hash = verify ? createHash('sha256') : undefined;
    let bytes = 0;
    for (;;) {
      const chunk = Buffer.alloc(65536);
      const { bytesRead } = await source.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > limit || BigInt(bytes) > before.size)
        throw new Error('Durable source exceeded its bound.');
      hash?.update(chunk.subarray(0, bytesRead));
      let offset = 0;
      while (output && offset < bytesRead) {
        const result = await output.write(chunk, offset, bytesRead - offset);
        if (!result.bytesWritten) throw new Error('Durable copy made no progress.');
        offset += result.bytesWritten;
      }
    }
    const after = await source.stat({ bigint: true });
    const sha256 = hash ? `sha256:${hash.digest('hex')}` : undefined;
    if (
      BigInt(bytes) !== before.size ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      after.nlink !== 1n ||
      (input.expectedSha256 !== undefined && input.expectedSha256 !== sha256)
    )
      throw new Error('Durable source changed or failed verification.');
    const mode = input.mode ?? Number(before.mode & 0o777n);
    await output?.chmod(mode);
    if (verify) await output?.sync();
    await verifyBinding(sourceRoot, sourceName, `${before.dev}:${before.ino}`);
    if (output && input.destinationPath) {
      const stored = await output.stat({ bigint: true });
      if (stored.nlink !== 1n || stored.size !== BigInt(bytes))
        throw new Error('Durable destination changed.');
      await verifyBinding(
        dirname(resolve(input.destinationPath)),
        basename(input.destinationPath),
        `${stored.dev}:${stored.ino}`
      );
    }
    return { bytes, sha256, mode };
  } catch (error) {
    if (owned && output && destination) {
      const stored = await output.stat({ bigint: true });
      const current = await lstat(destination, { bigint: true }).catch(() => null);
      if (current?.dev === stored.dev && current.ino === stored.ino) await unlink(destination);
    }
    throw error;
  } finally {
    await output?.close();
    await destinationParent?.close();
    await source.close();
  }
}

/** Links an already-synced private file before removing its temporary name. */
function linkStagedFileCreateOnly(temporaryPath: string, path: string): void {
  linkSync(temporaryPath, path);
  rmSync(temporaryPath);
}

/** Existing caller-held metadata for one already-verified regular file. */
interface VerifiedFileProof {
  readonly expectedIdentity: string;
  readonly expectedBytes: number;
  readonly expectedMtimeMs: number;
  readonly expectedCtimeMs: number;
  readonly expectedMode: number;
}

/** Checks the complete admitted metadata without reading or hashing file content. */
async function assertVerifiedFile(file: FileHandle, expected: VerifiedFileProof): Promise<void> {
  const actual = await file.stat();
  if (
    !Number.isSafeInteger(expected.expectedBytes) ||
    expected.expectedBytes < 0 ||
    !actual.isFile() ||
    actual.nlink !== 1 ||
    `${actual.dev}:${actual.ino}` !== expected.expectedIdentity ||
    actual.size !== expected.expectedBytes ||
    actual.mtimeMs !== expected.expectedMtimeMs ||
    actual.ctimeMs !== expected.expectedCtimeMs ||
    (actual.mode & 0o777) !== expected.expectedMode
  )
    throw new Error('Admitted file identity changed.');
}

/** Synchronizes the exact caller-owned file after its existing producer has closed its writes. */
export async function syncVerifiedFile(
  input: VerifiedFileProof & { readonly path: string }
): Promise<void> {
  const parent = dirname(resolve(input.path));
  const name = basename(input.path);
  const file = await confined(parent, name);
  try {
    await assertVerifiedFile(file, input);
    await verifyBinding(parent, name, input.expectedIdentity);
    await file.sync();
    await verifyBinding(parent, name, input.expectedIdentity);
    await assertVerifiedFile(file, input);
  } finally {
    await file.close();
  }
}

/** Creates one exact directory exclusively; existing entries and missing parents remain errors. */
export function createDirectoryExclusive(path: string, mode: number): void {
  mkdirSync(path, { mode });
}

/** @internal Synchronizes a caller-owned directory without following its final link. */
export async function syncTreeDirectory(path: string): Promise<void> {
  const descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await descriptor.stat()).isDirectory())
      throw new Error(`Canonical path must be a directory: ${path}.`);
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

/** @internal Creates missing publication parents and commits their entries before use. */
export async function ensureTreeDirectory(path: string): Promise<void> {
  const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!metadata) {
    // Commit each parent before creating children so a failed retry has one entry to verify.
    await ensureTreeDirectory(dirname(path));
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const current = metadata ?? (await lstat(path));
  if (!current.isDirectory() || current.isSymbolicLink())
    throw new Error(`Canonical path must be a directory: ${path}.`);
  await syncTreeDirectory(dirname(path));
}

export { createPrivateTree, removePrivateTree } from './private-tree.js';

/** @internal Creates private member directories; path admission remains with the caller. */
export async function makePrivateTreeDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

/** @internal Creates the exact caller-selected metadata root; existing paths and missing parents refuse. */
export async function createPrivateMetadataDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 });
}

/** @internal Captures caller-selected text exclusively; private parents and partial writes keep native failure semantics. */
export async function writePrivateMetadataText(path: string, content: string): Promise<void> {
  await makePrivateTreeDirectory(dirname(path));
  await writeFile(path, content, { flag: 'wx', mode: 0o600 });
}

/** @internal Moves a complete caller-owned tree; its publication owner orders directory syncs. */
export async function movePrivateTree(source: string, destination: string): Promise<void> {
  await rename(source, destination);
}

/**
 * @internal Removes a caller-validated private inventory without recursively removing unknown bytes.
 * The caller owns root confinement and inventory selection; only absent directories are ignored.
 */
export async function removePrivateTreeInventory(
  rootPath: string,
  filesPresent: boolean,
  backupFiles: string[],
  backupDirectories: string[]
): Promise<void> {
  const filesRoot = join(rootPath, 'files');
  for (const relativePath of backupFiles) {
    await rm(join(filesRoot, relativePath), { force: true });
  }
  backupDirectories.sort((left, right) => right.split('/').length - left.split('/').length);
  for (const relativePath of backupDirectories) {
    try {
      await rmdir(join(filesRoot, relativePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  if (filesPresent) {
    try {
      await rmdir(filesRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  await rm(join(rootPath, 'ready.json'), { force: true });
  try {
    await rmdir(rootPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

/**
 * @internal Writes caller-selected private text exclusively with close-only completion.
 * Path admission, parent preparation and failure cleanup stay with the caller.
 * The original finally-close error takes precedence over a simultaneous write error.
 */
export async function writePrivateTextFileExclusive(path: string, text: string): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await file.writeFile(text, 'utf8');
  } finally {
    await file.close();
  }
}

/** @internal Streams private member bytes; the caller retains caps, integrity and capacity accounting. */
export async function writePrivateTreeFile(input: {
  readonly path: string;
  readonly source: Readable;
  readonly signal: AbortSignal;
  readonly onChunk: (bytes: Buffer) => void;
  readonly onWritten: (count: number) => void;
  readonly validate: () => void;
  readonly cancellationMessage: string;
}): Promise<void> {
  const abort = () => input.source.destroy(new Error(input.cancellationMessage));
  // Until the loop below reads the source, nothing else hears its error, and that would end the process.
  input.source.on('error', () => {});
  input.signal.addEventListener('abort', abort, { once: true });
  let sink: FileHandle | undefined;
  try {
    input.signal.throwIfAborted();
    sink = await open(
      input.path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    input.signal.throwIfAborted();
    for await (const chunk of input.source) {
      const bytes = chunk as Buffer;
      input.onChunk(bytes);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = await sink.write(bytes, offset);
        if (written.bytesWritten === 0) throw new Error('The ZIP write made no progress.');
        input.onWritten(written.bytesWritten);
        offset += written.bytesWritten;
      }
    }
    input.validate();
    // Disposable member bytes retain their existing close-only completion. The
    // owner's complete inventory verifier rejects crash-damaged cache members.
  } finally {
    input.signal.removeEventListener('abort', abort);
    input.source.destroy();
    await sink?.close();
  }
}

/** @internal Writes exact private metadata with accounting before fsync, preserving failure order. */
export async function writePrivateTreeMetadata(
  path: string,
  bytes: Uint8Array,
  onWritten: (count: number) => void
): Promise<void> {
  const inventory = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  );
  try {
    await inventory.writeFile(bytes);
    onWritten(bytes.byteLength);
    await inventory.sync();
  } finally {
    await inventory.close();
  }
}

/**
 * Returns metadata for one canonical regular file.
 *
 * @param path Canonical file path.
 * @throws Error when the path is a symbolic link or not a regular file.
 */
export function assertCanonicalRegularFile(path: string): Stats {
  const metadata = lstatSync(path);

  if (metadata.isSymbolicLink()) {
    throw new Error(`Canonical path must not be a symbolic link: ${path}.`);
  }
  if (!metadata.isFile()) {
    throw new Error(`Canonical path must be a regular file: ${path}.`);
  }
  return metadata;
}

/**
 * Verifies that one canonical path is a real directory rather than a link.
 *
 * @param path Canonical directory path.
 * @throws Error when the path is a symbolic link or not a directory.
 */
export function assertCanonicalDirectory(path: string): void {
  const metadata = lstatSync(path);

  if (metadata.isSymbolicLink()) {
    throw new Error(`Canonical path must not be a symbolic link: ${path}.`);
  }
  if (!metadata.isDirectory()) {
    throw new Error(`Canonical path must be a directory: ${path}.`);
  }
}

type CanonicalDirectorySync = 'acknowledge-existing' | 'created-entries' | 'retry-creation';

/**
 * Creates a canonical directory and any missing parents without an existing redirect.
 *
 * @param path Canonical directory path beneath the caller's validated boundary.
 * @param mode Creation permissions, subject to the process umask.
 * @param sync Whether to acknowledge an existing entry and allow a search-only parent on retry.
 * @throws Error when the existing or created path is not a real directory.
 */
export function ensureCanonicalDirectory(
  path: string,
  mode = 0o700,
  sync: CanonicalDirectorySync = 'acknowledge-existing'
): void {
  const metadata = lstatSync(path, { throwIfNoEntry: false });

  if (metadata) {
    assertCanonicalDirectory(path);
    // A visible parent can remain after its creation was not durably acknowledged.
    if (sync !== 'created-entries') {
      syncCanonicalDirectory(dirname(path), undefined, sync === 'retry-creation');
    }
    return;
  }

  ensureCanonicalDirectory(dirname(path), mode, sync);
  const createDirectory = () => {
    mkdirSync(path, { mode });
    assertCanonicalDirectory(path);
  };
  const parent = dirname(path);
  if (sync !== 'acknowledge-existing') {
    // Prove the parent can be opened before making an entry that would need its sync.
    syncCanonicalDirectory(parent, createDirectory);
  } else {
    assertCanonicalDirectory(parent);
    createDirectory();
    syncCanonicalDirectory(parent);
  }
}

/** Synchronizes a verified directory entry before acknowledging publication. */
export function syncCanonicalDirectory(
  path: string,
  createEntry?: () => void,
  allowUnreadable = false
): void {
  assertCanonicalDirectory(path);
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (allowUnreadable && !createEntry && (code === 'EACCES' || code === 'EPERM')) return;
    throw error;
  }
  try {
    createEntry?.();
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * @internal Removes a caller-admitted retained path and acknowledges its canonical parent.
 * Retention authority stays with the caller; failed synchronization preserves the native error and removal residue.
 */
export function removeCanonicalTreeSync(
  path: string,
  sync: CanonicalDirectorySync = 'acknowledge-existing'
): void {
  ensureCanonicalDirectory(dirname(path), 0o777, sync);
  rmSync(path, { force: true, recursive: true });
  syncCanonicalDirectory(dirname(path));
}

/**
 * @internal Populates caller-owned private staging with ordered copies and draft bytes.
 * Keeps native copy defaults and partial preparation residue; acknowledgement and cleanup stay with the caller.
 */
export function populatePrivateOverlayContentsSync(
  sourceRoot: string,
  targetRoot: string,
  copies: readonly { sourcePath: string; targetPath: string }[],
  drafts: readonly { targetPath: string; content: string }[]
): void {
  if (existsSync(sourceRoot)) cpSync(sourceRoot, targetRoot, { recursive: true });
  else mkdirSync(targetRoot, { recursive: true });
  for (const copy of copies) {
    if (!existsSync(copy.sourcePath)) continue;
    mkdirSync(dirname(copy.targetPath), { recursive: true });
    cpSync(copy.sourcePath, copy.targetPath);
  }
  for (const draft of drafts) {
    mkdirSync(dirname(draft.targetPath), { recursive: true });
    writeFileSync(draft.targetPath, draft.content);
  }
}

/** Removes one admitted file without forcing absence or removing a directory. */
function removeFileSync(path: string): void {
  rmSync(path);
}

// Configuration uses the same native removal for its admitted authored file.
export { removeFileSync as removeAuthoredFileSync };

/** Synchronizes complete staged bytes and child entries before their containing tree is published. */
export function syncCanonicalTree(path: string): void {
  const metadata = lstatSync(path);
  if (metadata.isDirectory()) {
    for (const entry of readdirSync(path)) syncCanonicalTree(join(path, entry));
    syncCanonicalDirectory(path);
    return;
  }
  assertCanonicalRegularFile(path);
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    if (!fstatSync(descriptor).isFile())
      throw new Error(`Canonical path must be a regular file: ${path}.`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** A published canonical reference whose parent directory commit was not acknowledged. */
export class CanonicalPublicationError extends Error {
  public readonly code = 'recovery_required';
  public readonly status = 409;

  /** Preserves the publication stage and original I/O failure without adding retained state. */
  public constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'CanonicalPublicationError';
  }
}

/** Publishes a complete staged file or tree and commits both sides of a cross-parent rename. */
export function publishCanonicalPath(
  staged: string,
  destination: string,
  createOnly = false
): void {
  syncCanonicalTree(staged);
  if (createOnly) linkStagedFileCreateOnly(staged, destination);
  else renameSync(staged, destination);
  try {
    syncCanonicalDirectory(dirname(destination));
    if (dirname(staged) !== dirname(destination)) syncCanonicalDirectory(dirname(staged));
  } catch (error) {
    throw new CanonicalPublicationError(
      `Directory sync after rename failed during publication acknowledgement: ${error instanceof Error ? error.message : 'I/O failure'}`,
      error
    );
  }
}

/** Synchronizes a complete asynchronous staging tree, with child entries committed before their parents. */
export async function syncCanonicalTreeAsync(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isDirectory()) {
    for (const entry of await readdir(path)) await syncCanonicalTreeAsync(join(path, entry));
    await syncTreeDirectory(path);
    return;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink())
    throw new Error(`Canonical path must be a regular file: ${path}.`);
  const descriptor = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    if (!(await descriptor.stat()).isFile())
      throw new Error(`Canonical path must be a regular file: ${path}.`);
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

/** Publishes staged asynchronous bytes and commits the destination and any distinct source parent. */
export async function publishCanonicalPathAsync(
  staged: string,
  destination: string
): Promise<void> {
  await syncCanonicalTreeAsync(staged);
  await rename(staged, destination);
  await syncTreeDirectory(dirname(destination));
  if (dirname(staged) !== dirname(destination)) await syncTreeDirectory(dirname(staged));
}

const EXACT_READ_CHUNK_BYTES = 65_536;
const CANONICAL_INPUT_CHANGED_ERROR = 'Canonical input changed while its selected bytes were read.';

/** Resolves and validates the admitted byte length for one exact regular-file read before allocation. */
function resolveExactReadLength(
  before: BigIntStats,
  path: string,
  expectedBytes?: number,
  maxBytes?: number
): number {
  if (!before.isFile()) {
    throw new Error(`Canonical path must be a regular file: ${path}.`);
  }
  if (
    before.size < 0n ||
    before.size > BigInt(Number.MAX_SAFE_INTEGER) ||
    before.size > BigInt(bufferConstants.MAX_LENGTH)
  ) {
    throw new Error('Canonical input size exceeds the representable byte bound.');
  }
  const length = expectedBytes ?? Number(before.size);
  if (before.size !== BigInt(length)) {
    throw new Error('Canonical input size does not match its immutable selection.');
  }
  if (maxBytes !== undefined && length > maxBytes) {
    throw new Error('Canonical input size exceeds its allowed byte bound.');
  }
  return length;
}

/** Rejects descriptor metadata drift after an exact read; timestamps supplement, never replace, content verification. */
function assertExactReadMetadataStable(before: BigIntStats, after: BigIntStats): void {
  if (
    !after.isFile() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new Error(CANONICAL_INPUT_CHANGED_ERROR);
  }
}

/** Rejects named-path substitution or link replacement observed after an exact read. */
function assertExactReadPathStable(before: BigIntStats, selected: BigIntStats): void {
  if (
    !selected.isFile() ||
    selected.isSymbolicLink() ||
    selected.dev !== before.dev ||
    selected.ino !== before.ino
  ) {
    throw new Error(CANONICAL_INPUT_CHANGED_ERROR);
  }
}

/**
 * Reads one canonical UTF-8 file without following a symbolic link.
 *
 * @param path Canonical file path.
 * @returns Complete UTF-8 file content.
 * @throws Error when the path is a symbolic link or not a regular file.
 */
export function readCanonicalTextFile(path: string): string {
  return readCanonicalFile(path).toString('utf8');
}

/**
 * Reads one canonical file buffer through a held no-follow regular-file descriptor with exact-length,
 * second-pass bounded byte verification, EOF, descriptor metadata, and named-identity checks.
 *
 * @param path Canonical file path.
 * @param expectedBytes Optional exact size of immutable caller-owned input; omitted uses opened size.
 * @returns Complete verified file bytes.
 * @throws Error when the path is a symbolic link, not a regular file, or changes during the read.
 */
export function readCanonicalFile(path: string, expectedBytes?: number): Buffer {
  if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0))
    throw new Error('Canonical input size must be a nonnegative safe integer.');
  assertCanonicalRegularFile(path);
  let descriptor: number;

  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throwCanonicalLinkError(path, error);
  }

  try {
    const before = fstatSync(descriptor, { bigint: true });
    const length = resolveExactReadLength(before, path, expectedBytes);
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const count = readSync(
        descriptor,
        bytes,
        offset,
        Math.min(EXACT_READ_CHUNK_BYTES, length - offset),
        offset
      );
      if (count === 0) throw new Error('Canonical input ended before its selected size.');
      offset += count;
    }
    if (length > 0) {
      const verifyBuffer = Buffer.allocUnsafe(Math.min(EXACT_READ_CHUNK_BYTES, length));
      let verifyOffset = 0;
      while (verifyOffset < length) {
        const count = readSync(
          descriptor,
          verifyBuffer,
          0,
          Math.min(verifyBuffer.byteLength, length - verifyOffset),
          verifyOffset
        );
        if (
          count === 0 ||
          !verifyBuffer
            .subarray(0, count)
            .equals(bytes.subarray(verifyOffset, verifyOffset + count))
        ) {
          throw new Error(CANONICAL_INPUT_CHANGED_ERROR);
        }
        verifyOffset += count;
      }
    }
    const trailing = Buffer.allocUnsafe(1);
    if (readSync(descriptor, trailing, 0, 1, length) !== 0) {
      throw new Error(CANONICAL_INPUT_CHANGED_ERROR);
    }
    assertExactReadMetadataStable(before, fstatSync(descriptor, { bigint: true }));
    assertExactReadPathStable(before, lstatSync(path, { bigint: true }));
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

/** Measures one regular file's exact size and digest without materializing its body. */
export function measureCanonicalFile(path: string): { byteLength: number; contentDigest: string } {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return measureCanonicalFileDescriptor(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Measures an open no-follow regular file while preserving its offset for a later stream. */
export function measureCanonicalFileDescriptor(descriptor: number): {
  byteLength: number;
  contentDigest: string;
} {
  const before = fstatSync(descriptor, { bigint: true });
  if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('The canonical file cannot be measured.');
  }
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(65_536);
  let byteLength = 0;
  while (byteLength < Number(before.size)) {
    const count = readSync(
      descriptor,
      buffer,
      0,
      Math.min(buffer.byteLength, Number(before.size) - byteLength),
      byteLength
    );
    if (count === 0) break;
    byteLength += count;
    hash.update(buffer.subarray(0, count));
  }
  const after = fstatSync(descriptor, { bigint: true });
  if (
    BigInt(byteLength) !== before.size ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new Error('The canonical file changed during integrity verification.');
  }
  return { byteLength, contentDigest: `sha256:${hash.digest('hex')}` };
}

/**
 * Preserves a useful canonical-path error when a no-follow open rejects a link race.
 *
 * @param path Canonical file path.
 * @param error Native open error.
 * @throws The native error, or a canonical symbolic-link error for ELOOP.
 */
export function throwCanonicalLinkError(path: string, error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ELOOP') {
    throw new Error(`Canonical path must not be a symbolic link: ${path}.`, { cause: error });
  }
  throw error;
}

/** Writes one immutable snapshot directory. */
export function materializeSnapshot(
  target: string,
  entries: readonly {
    readonly content?: Buffer;
    readonly kind: 0 | 1 | 2;
    readonly path: string;
  }[]
): void {
  if (existsSync(target)) {
    // A visible snapshot can be the result of a failed post-rename acknowledgement.
    syncCanonicalTree(target);
    syncCanonicalDirectory(dirname(target));
    return;
  }
  const staged = `${target}.staging`;
  // Validate the parent before cleanup can touch any path beneath it.
  ensureCanonicalDirectory(dirname(target), 0o777);
  rmSync(staged, { force: true, recursive: true });
  mkdirSync(staged, { recursive: true });
  try {
    for (const entry of entries) {
      const path = join(staged, entry.path);
      if (entry.kind === 0) {
        mkdirSync(path, { recursive: true });
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, entry.content ?? Buffer.alloc(0), { flag: 'wx' });
      if (entry.kind === 2) {
        chmodSync(path, 0o755);
      }
    }
    publishCanonicalPath(staged, target);
  } catch (error) {
    rmSync(staged, { force: true, recursive: true });
    throw error;
  }
}

/** Returns true when any regular file exists under root, ignoring incomplete `.staging` directories. */
export function directoryContainsFiles(root: string): boolean {
  if (!existsSync(root)) {
    return false;
  }
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const metadata = statSync(path);
      if (metadata.isDirectory()) {
        if (!name.endsWith('.staging')) {
          pending.push(path);
        }
        continue;
      }
      if (metadata.isFile()) {
        return true;
      }
    }
  }
  return false;
}

/** @internal Creates a unique private tree for an existing synchronous publication owner. */
export function createPrivateTreeSync(parent: string, prefix: string): string {
  return mkdtempSync(join(parent, prefix));
}

/** @internal Removes only the synchronous caller's selected private or unacknowledged tree. */
export function removePrivateTreeSync(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** @internal Materializes caller-validated private entries; validation and cleanup lifetime stay with the caller. */
export function materializePrivateTreeSync(
  root: string,
  entries: readonly { readonly content?: Buffer; readonly kind: 0 | 1 | 2; readonly path: string }[]
): void {
  rmSync(root, { force: true, recursive: true });
  mkdirSync(root, { recursive: true });
  for (const entry of entries) {
    const path = join(root, entry.path);
    if (entry.kind === 0) {
      mkdirSync(path, { recursive: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entry.content ?? Buffer.alloc(0), { flag: 'wx' });
    if (entry.kind === 2) {
      chmodSync(path, 0o755);
    }
  }
}

/** @internal Stages exact admitted bytes with the original domain counters and refusals; the caller retains product and capacity authority. */
export async function stagePrivateFile(
  stagingParent: string,
  input: {
    readonly source: Readable;
    readonly expectedByteLength: number;
    readonly expectedDigest: string;
    readonly reservation: {
      assertAvailable(): void | Promise<void>;
      assertAvailableAsync?: () => Promise<void>;
      assertReceivingDevice?: (path: string, openedDevice?: bigint) => Promise<void>;
      recordWritten(byteLength: number): void;
    };
    readonly submission?: { consume(byteLength: number): void };
    readonly signal?: AbortSignal;
    readonly inspectChunk?: (chunk: Buffer) => void;
  },
  FileByteAdmission: new () => {
    readonly byteLength: number;
    consume(byteLength: number): void;
  },
  ArtifactPayloadIntegrityError: new (code: 'invalid_request' | 'source_digest_mismatch') => Error,
  ArtifactPayloadCleanupError: new (causes: readonly unknown[]) => Error
): Promise<{
  readonly path: string;
  readonly byteLength: number;
  readonly contentDigest: string;
  remove(): Promise<void>;
}> {
  await input.reservation.assertReceivingDevice?.(stagingParent);
  await ensureTreeDirectory(stagingParent);
  await input.reservation.assertReceivingDevice?.(stagingParent);
  const requestRoot = await mkdtemp(join(stagingParent, 'artifact-'));
  const path = join(requestRoot, 'payload');
  const counter = new FileByteAdmission();
  const hash = createHash('sha256');
  let descriptor: Awaited<ReturnType<typeof open>> | undefined;
  let pendingWrite: Promise<void> | undefined;
  try {
    descriptor = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    if (input.reservation.assertReceivingDevice) {
      const opened = await descriptor.stat({ bigint: true });
      await input.reservation.assertReceivingDevice(stagingParent, opened.dev);
    }
    const count = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          input.inspectChunk?.(chunk);
          counter.consume(chunk.byteLength);
          input.submission?.consume(chunk.byteLength);
          if (counter.byteLength > input.expectedByteLength) {
            throw new ArtifactPayloadIntegrityError('invalid_request');
          }
          hash.update(chunk);
          callback(null, chunk);
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    const file = descriptor;
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        // Keep descriptor ownership here so pipeline cancellation cannot close it
        // before durable synchronization or request-local cleanup.
        const writeChunk = async () => {
          let offset = 0;
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await file.write(chunk, offset);
            if (bytesWritten === 0) throw new Error('The file write made no progress.');
            input.reservation.recordWritten(bytesWritten);
            offset += bytesWritten;
          }
        };
        pendingWrite = writeChunk();
        void pendingWrite.then(() => callback(), callback);
      },
    });
    await pipeline(input.source, count, sink, { signal: input.signal });
    const contentDigest = `sha256:${hash.digest('hex')}`;
    if (counter.byteLength !== input.expectedByteLength || contentDigest !== input.expectedDigest) {
      throw new ArtifactPayloadIntegrityError(
        counter.byteLength !== input.expectedByteLength
          ? 'invalid_request'
          : 'source_digest_mismatch'
      );
    }
    await descriptor.sync();
    await descriptor.close();
    descriptor = undefined;
    await syncTreeDirectory(requestRoot);
    input.signal?.throwIfAborted();
    if (input.reservation.assertAvailableAsync) {
      await input.reservation.assertAvailableAsync();
    } else {
      await input.reservation.assertAvailable();
    }
    input.signal?.throwIfAborted();
    return {
      path,
      byteLength: counter.byteLength,
      contentDigest,
      remove: () => rm(requestRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    // Pipeline destruction may precede completion of an already-started file write.
    await pendingWrite?.catch(() => {});
    const cleanupErrors: unknown[] = [];
    try {
      await descriptor?.close();
    } catch (closeError) {
      cleanupErrors.push(closeError);
    }
    try {
      await rm(requestRoot, { recursive: true, force: true });
    } catch (removeError) {
      cleanupErrors.push(removeError);
    }
    if (cleanupErrors.length) throw new ArtifactPayloadCleanupError([error, ...cleanupErrors]);
    throw error;
  }
}

/** @internal Owns verified private media bytes through consumption and proved cleanup; the caller retains admission and processing. */
export async function withStagedMediaSource<T>(
  source: {
    originalDigest: string;
    byteLength: number;
    open(signal: AbortSignal): AsyncIterable<Uint8Array>;
  },
  temporaryRoot: string,
  reserveTemporaryBytes: (bytes: number) => { recordWritten(bytes: bigint): void; release(): void },
  signal: AbortSignal,
  prefix: string,
  consume: (path: string) => Promise<T>,
  MediaProcessFailure: new (
    reason: 'source-unavailable' | 'source-changed' | 'resource-limited' | 'cleanup-unavailable'
  ) => Error
): Promise<T> {
  let reservation: ReturnType<typeof reserveTemporaryBytes>;
  try {
    reservation = reserveTemporaryBytes(source.byteLength);
  } catch {
    throw new MediaProcessFailure('resource-limited');
  }
  let directory: string | undefined;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    directory = await mkdtemp(join(temporaryRoot, prefix));
    await chmod(directory, 0o700);
    const path = join(directory, 'input.pdf');
    await stageSource(
      source,
      path,
      signal,
      (bytes) => reservation.recordWritten(bytes),
      MediaProcessFailure
    );
    outcome = { ok: true, value: await consume(path) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  // Cleanup uncertainty retains capacity and cannot expose a partially accepted representation.
  try {
    if (directory) await rm(directory, { recursive: true, force: true });
    reservation.release();
  } catch {
    throw new MediaProcessFailure('cleanup-unavailable');
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** Copies bounded chunks into a new private file and verifies the exact canonical digest. */
async function stageSource(
  source: Parameters<typeof withStagedMediaSource>[0],
  path: string,
  signal: AbortSignal,
  recordWritten: (bytes: bigint) => void,
  MediaProcessFailure: Parameters<typeof withStagedMediaSource>[6]
): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  const hash = createHash('sha256');
  let observed = 0;
  let iterator: AsyncIterator<Uint8Array> | undefined;
  try {
    iterator = source.open(signal)[Symbol.asyncIterator]();
    while (true) {
      const next = await withCancellation(iterator.next(), signal);
      if (next.done) break;
      if (
        !(next.value instanceof Uint8Array) ||
        next.value.byteLength > source.byteLength - observed
      )
        throw new MediaProcessFailure('source-changed');
      if (next.value.byteLength === 0 || next.value.byteLength > 65_536)
        throw new MediaProcessFailure('source-unavailable');
      signal.throwIfAborted();
      // Own this bounded view while asynchronous I/O runs; the producer cannot mutate the digest proof.
      const chunk = Buffer.from(next.value);
      await file.writeFile(chunk);
      recordWritten(BigInt(chunk.byteLength));
      hash.update(chunk);
      observed += chunk.byteLength;
    }
    if (observed !== source.byteLength || `sha256:${hash.digest('hex')}` !== source.originalDigest)
      throw new MediaProcessFailure('source-changed');
  } finally {
    await file.close();
    // A source owner must honor the signal; its uncooperative iterator cannot delay cleanup.
    void iterator?.return?.().catch(() => {});
  }
  await chmod(path, 0o400);
}

/** Releases an abort listener on both completion and cancellation without waiting on a source. */
function withCancellation<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      }
    );
    if (signal.aborted) abort();
  });
}

/** @internal Measures derived files without following links, preserving the caller's fixed per-recursion stopping ceiling and concrete failure class. */
export async function measureDerivedTreeBytes(
  root: string,
  stopAfterBytes: number,
  RetrievalServiceError: new (code: 'unavailable') => Error
): Promise<number> {
  let total = 0;
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
      throw new RetrievalServiceError('unavailable');
    total += stat.isDirectory()
      ? await measureDerivedTreeBytes(path, stopAfterBytes, RetrievalServiceError)
      : stat.size;
    if (total > stopAfterBytes) break;
  }
  return total;
}

/** Owned compressed diagnostic segment observed in `<realpath(dataRoot)>.telemetry/`. */
export interface TelemetrySegment {
  readonly name: string;
  readonly path: string;
  readonly day: string;
  readonly bytes: number;
  readonly dev: number;
  readonly ino: number;
}

/** In-memory identity of the active segment created exclusively by this process. */
export interface ActiveTelemetrySegment {
  readonly name: string;
  readonly day: string;
  readonly dev: number;
  readonly ino: number;
  readonly bytes: number;
}

const TELEMETRY_SEGMENT_NAME =
  /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl\.gz$/;

function parseTelemetrySegmentDay(name: string): string | undefined {
  const match = TELEMETRY_SEGMENT_NAME.exec(name);
  if (!match) return undefined;
  const [, day, hh, mm, ss, mmm] = match;
  const iso = `${day}T${hh}:${mm}:${ss}.${mmm}Z`;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== iso) return undefined;
  return day;
}

async function prepareTelemetryDirectory(directory: string): Promise<void> {
  const parent = await fs.lstat(dirname(directory));
  if (!parent.isDirectory() || parent.isSymbolicLink())
    throw new Error('Invalid telemetry directory.');
  try {
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const state = await fs.lstat(directory);
  if (!state.isDirectory() || state.isSymbolicLink())
    throw new Error('Invalid telemetry directory.');
}

function readOwnedTelemetrySegment(
  directory: string,
  name: string,
  state: Stats
): TelemetrySegment | undefined {
  const day = parseTelemetrySegmentDay(name);
  if (!day || state.isSymbolicLink() || !state.isFile() || state.nlink !== 1) return undefined;
  if (!Number.isSafeInteger(state.size) || state.size < 0)
    throw new Error('Invalid telemetry file.');
  return {
    name,
    path: join(directory, name),
    day,
    bytes: state.size,
    dev: state.dev,
    ino: state.ino,
  };
}

/** @internal Lists owned regular `.jsonl.gz` segments in chronological creation order while ignoring foreign entries. */
export async function listTelemetrySegments(directory: string): Promise<TelemetrySegment[]> {
  await prepareTelemetryDirectory(directory);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files: TelemetrySegment[] = [];
  for (const entry of entries) {
    if (!parseTelemetrySegmentDay(entry.name)) continue;
    const owned = readOwnedTelemetrySegment(
      directory,
      entry.name,
      await fs.lstat(join(directory, entry.name))
    );
    if (owned) files.push(owned);
  }
  return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** @internal Reads owned `.jsonl.gz` byte totals from disk at diagnostics time without creating or modifying files. */
export function measureTelemetrySegmentsSync(
  directory: string,
  todayUtc: string
): { readonly usedBytes: number; readonly todayBytes: number } | 'unknown' {
  try {
    const parent = lstatSync(dirname(directory));
    if (!parent.isDirectory() || parent.isSymbolicLink()) return 'unknown';
    const dirState = lstatSync(directory);
    if (!dirState.isDirectory() || dirState.isSymbolicLink()) return 'unknown';
    let usedBytes = 0;
    let todayBytes = 0;
    for (const name of readdirSync(directory)) {
      if (!parseTelemetrySegmentDay(name)) continue;
      const owned = readOwnedTelemetrySegment(directory, name, lstatSync(join(directory, name)));
      if (!owned) continue;
      if (owned.bytes > Number.MAX_SAFE_INTEGER - usedBytes) return 'unknown';
      usedBytes += owned.bytes;
      if (owned.day === todayUtc) todayBytes += owned.bytes;
    }
    return { usedBytes, todayBytes };
  } catch {
    return 'unknown';
  }
}

/** @internal Returns whether measured free space covers `bytes` plus reserve; throws when reserve or `statfs` is unavailable. */
export async function checkTelemetryHeadroom(
  options: { readonly readReserveBytes: () => number },
  directory: string,
  bytes: number
): Promise<boolean> {
  const reserve = options.readReserveBytes();
  if (!Number.isSafeInteger(reserve) || reserve < 0)
    throw new Error('Invalid telemetry reserve bytes.');
  const state = await fs.statfs(directory, { bigint: true });
  if (state.bsize <= 0n || state.bavail < 0n) throw new Error('Invalid filesystem statistics.');
  return (
    (state.files === 0n || state.ffree > 0n) &&
    state.bavail * state.bsize - BigInt(bytes) >= BigInt(reserve)
  );
}

async function appendAndCloseTelemetryHandle(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let writeError: unknown;
  try {
    const result = await handle.write(bytes);
    if (result.bytesWritten !== bytes.byteLength) {
      throw new Error('Incomplete telemetry append.');
    }
  } catch (error) {
    writeError = error;
    throw error;
  } finally {
    if (writeError !== undefined) {
      await handle.close().catch(() => {});
    } else {
      await handle.close();
    }
  }
}

/**
 * @internal Appends one complete gzip member with open-write-close.
 * Reuses `active` only when its opened descriptor still matches `(dev, ino, bytes, nlink === 1)`;
 * otherwise leaves any replaced path untouched and creates a new owner-only file exclusively.
 */
export async function writeTelemetrySegment(
  directory: string,
  active: ActiveTelemetrySegment | undefined,
  createName: () => { readonly name: string; readonly day: string },
  bytes: Uint8Array
): Promise<ActiveTelemetrySegment> {
  if (active !== undefined) {
    let existingHandle: FileHandle | undefined;
    try {
      existingHandle = await fs.open(
        join(directory, active.name),
        constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ELOOP' && code !== 'EISDIR' && code !== 'ENOTDIR') {
        throw error;
      }
    }
    if (existingHandle !== undefined) {
      let opened: Stats;
      try {
        opened = await existingHandle.stat();
      } catch (error) {
        await existingHandle.close().catch(() => {});
        throw error;
      }
      if (
        opened.isFile() &&
        opened.nlink === 1 &&
        opened.dev === active.dev &&
        opened.ino === active.ino &&
        opened.size === active.bytes
      ) {
        await appendAndCloseTelemetryHandle(existingHandle, bytes);
        return { ...active, bytes: active.bytes + bytes.byteLength };
      }
      await existingHandle.close().catch(() => {});
    }
  }

  const fresh = createName();
  const handle = await fs.open(
    join(directory, fresh.name),
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_NOFOLLOW,
    0o600
  );
  let stat: Stats;
  try {
    stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid telemetry segment.');
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  await appendAndCloseTelemetryHandle(handle, bytes);
  return {
    name: fresh.name,
    day: fresh.day,
    dev: stat.dev,
    ino: stat.ino,
    bytes: bytes.byteLength,
  };
}

/** @internal Re-verifies directory and listed segment identity right before unlinking; throws without removing on mismatch. */
export async function removeTelemetrySegment(
  directory: string,
  segment: TelemetrySegment
): Promise<void> {
  const dirState = await fs.lstat(directory);
  if (!dirState.isDirectory() || dirState.isSymbolicLink()) {
    throw new Error('Invalid telemetry directory.');
  }
  const current = readOwnedTelemetrySegment(directory, segment.name, await fs.lstat(segment.path));
  if (
    !current ||
    current.dev !== segment.dev ||
    current.ino !== segment.ino ||
    current.bytes !== segment.bytes
  ) {
    throw new Error('Telemetry segment changed before removal.');
  }
  await fs.unlink(segment.path);
}

const chunkBytes = 64 * 1024;

/** @internal Verifies admitted private members and optionally copies exact bytes; parents, publication and cleanup stay with the caller. */
export async function verifyPrivateFileCopy(
  path: string,
  expected: { readonly byteLength: number; readonly contentDigest: string },
  output?: string
): Promise<void> {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let destination: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(expected.byteLength))
      throw new Error('Knowledge package member is not the declared regular file.');
    if (output)
      destination = await open(
        output,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600
      );
    const buffer = Buffer.alloc(chunkBytes);
    const hash = createHash('sha256');
    let total = 0;
    while (true) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > expected.byteLength)
        throw new Error('Knowledge package member changed during capture.');
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (destination) {
        let written = 0;
        while (written < bytesRead) {
          const result = await destination.write(chunk, written, bytesRead - written, null);
          if (result.bytesWritten === 0)
            throw new Error('Knowledge package output write made no progress.');
          written += result.bytesWritten;
        }
      }
    }
    const after = await source.stat({ bigint: true });
    if (
      total !== expected.byteLength ||
      `sha256:${hash.digest('hex')}` !== expected.contentDigest ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.nlink !== 1n
    )
      throw new Error('Knowledge package member bytes do not match their captured identity.');
  } finally {
    try {
      await destination?.close();
    } finally {
      await source.close();
    }
  }
}

/** Destination directories remain private until the original copy restores admitted source metadata. */
const BACKUP_OWNER_ONLY_DIRECTORY_MODE = 0o700;

/**
 * Copies a tree of regular files and directories with their modes. It replaces the destination.
 *
 * Each directory stays private and writable during the copy and gets its mode last, because the
 * source can hold read-only directories and `cpSync` applies the umask to them.
 *
 * @internal Which trees and what a failed copy leaves behind are decisions of the caller.
 * @throws Error when the source, or anything inside it, is a link or a special file.
 */
export function copyBackupTree(sourceRoot: string, destinationRoot: string): void {
  const source = resolve(sourceRoot);
  const destination = resolve(destinationRoot);
  const rootStat = lstatSync(source);

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Copy source must be a real directory: ${source}`);
  }
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(dirname(destination), { recursive: true });
  mkdirSync(destination, { mode: BACKUP_OWNER_ONLY_DIRECTORY_MODE });
  chmodSync(destination, BACKUP_OWNER_ONLY_DIRECTORY_MODE);

  const directories = [{ path: destination, mode: rootStat.mode }];
  cpSync(source, destination, {
    filter: (src, dest) => {
      const stat = lstatSync(src);
      const relativePath = relative(source, src).split(sep).join('/');

      if (stat.isSymbolicLink()) {
        throw new Error(`Backup tree must not contain symlinks: ${relativePath}`);
      }
      if (stat.isDirectory()) {
        if (resolve(src) !== source) {
          mkdirSync(dest, { mode: BACKUP_OWNER_ONLY_DIRECTORY_MODE });
          chmodSync(dest, BACKUP_OWNER_ONLY_DIRECTORY_MODE);
          directories.push({ path: dest, mode: stat.mode });
        }
        return true;
      }
      if (!stat.isFile()) {
        throw new Error(`Backup tree contains unsupported file type: ${relativePath}`);
      }
      return true;
    },
    force: true,
    recursive: true,
  });
  for (const { path, mode } of directories.reverse()) chmodSync(path, mode & 0o7777);
}

/** @internal Copies one admitted retained original into its unpublished export target with the existing exclusive-copy and concrete capacity lifetime. */
export function copyPortableOriginalFile(
  source: string,
  target: string,
  byteLength: number,
  reservation?: { recordWritten(byteLength: number): void; release(): void }
): void {
  let release = false;
  try {
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    reservation?.recordWritten(byteLength);
    release = true;
  } catch (error) {
    rmSync(target, { force: true });
    release = true;
    throw error;
  } finally {
    if (release) reservation?.release();
  }
}

/** @internal Removes only the caller's selected copies and missing directories, retaining native failure order and residue. */
export function removeKnowledgePackageFilesSync(
  copied: readonly string[],
  createdDirectories: ReadonlySet<string>
): void {
  for (const path of copied) rmSync(path, { force: true });
  for (const path of [...createdDirectories].sort((left, right) => right.length - left.length))
    rmdirSync(path);
}

/** @internal Creates a selected filesystem parent and synchronizes only a newly created child and its parent. */
export async function prepareFilesystemParent(
  candidatePath: string,
  parentPath: string
): Promise<void> {
  let created = false;
  try {
    await mkdir(candidatePath, { mode: 0o755 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
  if (created) {
    await chmod(candidatePath, 0o755);
    await syncTreeDirectory(candidatePath);
    await syncTreeDirectory(parentPath);
  }
}

/** @internal Native creation permissions, with an optional exact mode from an omitted copy. */
export interface NativeFilePermissions {
  readonly copiedMode?: number | undefined;
}

/** Holds an atomic publication descriptor through a write or a non-truncating access check. */
function withPublicationDescriptor(
  path: string,
  flags: number,
  mode?: number,
  write?: (descriptor: number) => void
): void {
  const descriptor = openSync(path, flags, mode);
  try {
    write?.(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** @internal Publishes complete caller-admitted bytes with the original atomic writer lifetime. */
export function writeCanonicalFileAtomic(
  path: string,
  content: string | Uint8Array,
  byteLength: number,
  reservation:
    | {
        recordWritten(bytes: number): void;
        assertAvailable(): void;
        release(): void;
      }
    | undefined,
  permissions: number | NativeFilePermissions | undefined,
  publication: 'replace' | 'create'
): void {
  const temporaryPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  let safeToRelease = false;
  let attemptedOpen = false;
  let temporaryOwned = false;
  try {
    const native = typeof permissions === 'object';
    ensureCanonicalDirectory(
      dirname(path),
      0o777,
      native ? 'created-entries' : 'acknowledge-existing'
    );
    let mode = native ? permissions.copiedMode : permissions;
    let owner: Pick<Stats, 'uid' | 'gid'> | undefined;
    const exists = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    const writeFlags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    if (exists) {
      const metadata = assertCanonicalRegularFile(path);
      if (native) {
        // Check the original inode's permissions without truncating the retained bytes.
        withPublicationDescriptor(path, writeFlags);
        mode = metadata.mode & 0o7777;
        if (publication === 'replace') owner = metadata;
      }
    }
    attemptedOpen = true;
    withPublicationDescriptor(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      owner ? 0o600 : (mode ?? (native ? 0o666 : 0o600)),
      (descriptor) => {
        temporaryOwned = true;
        writeFileSync(descriptor, content);
        reservation?.recordWritten(byteLength);
        if (owner) fchownSync(descriptor, owner.uid, owner.gid);
        if (mode !== undefined) {
          fchmodSync(descriptor, mode);
          // An omitted prior manifest must admit writes as its copied inode would have.
          if (native && !exists) withPublicationDescriptor(temporaryPath, writeFlags);
        }
        fsyncSync(descriptor);
      }
    );
    if (publication === 'create') {
      linkStagedFileCreateOnly(temporaryPath, path);
    } else {
      renameSync(temporaryPath, path);
    }
    try {
      syncCanonicalDirectory(dirname(path));
    } catch (error) {
      throw new CanonicalPublicationError(
        `Directory sync after ${publication === 'create' ? 'link' : 'rename'} failed during publication acknowledgement: ${error instanceof Error ? error.message : 'I/O failure'}`,
        error
      );
    }
    reservation?.assertAvailable();
    safeToRelease = true;
  } catch (error) {
    if (temporaryOwned) {
      rmSync(temporaryPath, { force: true });
      safeToRelease = true;
    } else {
      // A refused path caused no effect.
      // A failed exclusive open has no ownership proof; retain capacity and preserve the unowned file.
      safeToRelease = !attemptedOpen;
    }
    throw error;
  } finally {
    if (safeToRelease) reservation?.release();
  }
}

/** Copies the complete retained evidence tree with private modes, exclusive files and original refusals. */
export function copyRetainedEvidenceTree(sourceRoot: string, targetRoot: string): void {
  if (!existsSync(sourceRoot)) {
    throw new Error('Retained evidence bytes are missing.');
  }
  assertCanonicalDirectory(sourceRoot);
  prepareRetainedPrivateDirectory(targetRoot);
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
    const source = join(sourceRoot, entry.name);
    const target = join(targetRoot, entry.name);
    const stat = lstatSync(source);
    if (stat.isSymbolicLink()) {
      throw new Error('Retained evidence cannot contain symbolic links.');
    }
    if (stat.isDirectory()) {
      copyRetainedEvidenceTree(source, target);
    } else if (stat.isFile()) {
      writeRetainedPrivateFile(target, readFileSync(source));
    } else {
      throw new Error('Retained evidence must contain only regular files and directories.');
    }
  }
  syncRetainedDirectory(targetRoot);
}

/** Publishes caller-serialized retained bytes before acknowledging the containing directory. */
export function writeRetainedPrivateFile(path: string, value: string | Buffer): void {
  prepareRetainedPrivateDirectory(dirname(path));
  const descriptor = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(descriptor, value);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  chmodSync(path, 0o600);
  syncRetainedDirectory(dirname(path));
}

/** Prepares a private retained directory without adding a publication acknowledgement. */
export function prepareRetainedPrivateDirectory(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { mode: 0o700, recursive: true });
  }
  assertCanonicalDirectory(path);
  chmodSync(path, 0o700);
}

/** Preserves the retained owner's original synchronous directory descriptor and failure order. */
export function syncRetainedDirectory(path: string): void {
  const descriptor = openSync(path, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Creates one layout directory without following an existing link.
 *
 * @param path Directory path to create or verify.
 * @param recursive Whether missing ancestors may be created for the boundary root.
 * @throws Error when the existing path is a symbolic link or non-directory.
 */
export function ensureLayoutDirectory(path: string, recursive: boolean = false): void {
  const metadata = lstatSync(path, { throwIfNoEntry: false });

  if (!metadata) {
    mkdirSync(path, { recursive });
    assertLayoutDirectory(path);
    return;
  }

  assertLayoutDirectory(path);
}

/**
 * Verifies one existing layout directory without following links.
 *
 * @param path Directory path to verify.
 * @throws Error when the path is missing, a symbolic link, or a non-directory.
 */
function assertLayoutDirectory(path: string): void {
  const metadata = lstatSync(path, { throwIfNoEntry: false });

  if (!metadata) {
    throw new Error(`DATA_ROOT layout directory is missing: ${path}`);
  }
  if (metadata.isSymbolicLink()) {
    throw new Error(`DATA_ROOT layout directory must not be a symbolic link: ${path}`);
  }
  if (!metadata.isDirectory()) {
    throw new Error(`DATA_ROOT layout path must be a directory: ${path}`);
  }
}

/**
 * Verifies that one canonical path is a regular file rather than a link.
 *
 * @param path Canonical file path.
 * @returns File metadata from `lstat`.
 * @throws Error when the path is a symbolic link or not a regular file.
 */
export async function assertCanonicalRegularFileAsync(path: string): Promise<Stats> {
  const metadata = await lstat(path);

  if (metadata.isSymbolicLink()) {
    throw new Error(`Canonical path must not be a symbolic link: ${path}.`);
  }
  if (!metadata.isFile()) {
    throw new Error(`Canonical path must be a regular file: ${path}.`);
  }
  return metadata;
}

/**
 * Verifies that one canonical path is a real directory rather than a link.
 *
 * @param path Canonical directory path.
 * @throws Error when the path is a symbolic link or not a directory.
 */
export async function assertCanonicalDirectoryAsync(path: string): Promise<void> {
  const metadata = await lstat(path);

  if (metadata.isSymbolicLink()) {
    throw new Error(`Canonical path must not be a symbolic link: ${path}.`);
  }
  if (!metadata.isDirectory()) {
    throw new Error(`Canonical path must be a directory: ${path}.`);
  }
}

/**
 * Reads one canonical UTF-8 file through an exact no-follow regular-file verification.
 *
 * @param path Canonical file path.
 * @param signal Optional cancellation signal.
 * @param maxBytes Optional maximum byte ceiling enforced against opened size.
 * @returns Complete UTF-8 file content.
 */
export async function readCanonicalTextFileAsync(
  path: string,
  signal?: AbortSignal,
  maxBytes?: number
): Promise<string> {
  return (await readCanonicalFileAsync(path, undefined, signal, maxBytes)).toString('utf8');
}

/**
 * Reads one canonical file through a held no-follow descriptor with exact-length, EOF, stat, and named-identity verification.
 *
 * @param path Canonical file path.
 * @param expectedBytes Optional exact byte count of immutable caller-owned input; omitted uses opened size.
 * @param signal Optional cancellation signal.
 * @param maxBytes Optional maximum byte ceiling enforced against opened size.
 * @returns Verified complete file bytes.
 */
export async function readCanonicalFileAsync(
  path: string,
  expectedBytes?: number,
  signal?: AbortSignal,
  maxBytes?: number
): Promise<Buffer> {
  signal?.throwIfAborted();
  if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0))
    throw new Error('Canonical input size must be a nonnegative safe integer.');
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))
    throw new Error('Canonical input byte bound must be a nonnegative safe integer.');
  await assertCanonicalRegularFileAsync(path);
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throwCanonicalLinkError(path, error);
  }
  return readOpenedFile({ handle, path }, maxBytes, expectedBytes, signal);
}

/** @internal Read a mount entry without following a link in any parent directory. */
export async function readConfinedFile(
  root: string,
  path: string,
  maxBytes: number
): Promise<Buffer> {
  const handle = await confined(root, path);
  return readOpenedFile({ handle, root, path }, maxBytes);
}

async function readOpenedFile(
  source: { handle: FileHandle; path: string; root?: string },
  maxBytes?: number,
  expectedBytes?: number,
  signal?: AbortSignal
): Promise<Buffer> {
  const { handle, path, root } = source;
  try {
    signal?.throwIfAborted();
    const before = await handle.stat({ bigint: true });
    const length = resolveExactReadLength(before, path, expectedBytes, maxBytes);
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        Math.min(EXACT_READ_CHUNK_BYTES, length - offset),
        offset
      );
      if (bytesRead === 0) throw new Error('Canonical input ended before its selected size.');
      offset += bytesRead;
    }
    if (length > 0) {
      const verifyBuffer = Buffer.allocUnsafe(Math.min(EXACT_READ_CHUNK_BYTES, length));
      let verifyOffset = 0;
      while (verifyOffset < length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          verifyBuffer,
          0,
          Math.min(verifyBuffer.byteLength, length - verifyOffset),
          verifyOffset
        );
        if (
          bytesRead === 0 ||
          !verifyBuffer
            .subarray(0, bytesRead)
            .equals(bytes.subarray(verifyOffset, verifyOffset + bytesRead))
        ) {
          throw new Error(CANONICAL_INPUT_CHANGED_ERROR);
        }
        verifyOffset += bytesRead;
      }
    }
    signal?.throwIfAborted();
    const trailing = Buffer.allocUnsafe(1);
    const eof = await handle.read(trailing, 0, 1, length);
    if (eof.bytesRead !== 0) {
      throw new Error(CANONICAL_INPUT_CHANGED_ERROR);
    }
    signal?.throwIfAborted();
    assertExactReadMetadataStable(before, await handle.stat({ bigint: true }));
    signal?.throwIfAborted();
    if (root !== undefined) {
      await verifyBinding(root, path, `${before.dev}:${before.ino}`);
    } else {
      assertExactReadPathStable(before, await lstat(path, { bigint: true }));
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Measures one regular file's exact size and SHA-256 digest without following links or materializing the full body. */
export async function measureCanonicalFileAsync(
  path: string,
  signal?: AbortSignal
): Promise<{ byteLength: number; contentDigest: string }> {
  signal?.throwIfAborted();
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throwCanonicalLinkError(path, error);
  }
  try {
    const before = await handle.stat({ bigint: true });
    const measured = await measureCanonicalFileHandleAsync(handle, signal);
    const selected = await lstat(path, { bigint: true });
    if (
      !selected.isFile() ||
      selected.isSymbolicLink() ||
      selected.dev !== before.dev ||
      selected.ino !== before.ino
    ) {
      throw new Error('The canonical file changed during integrity verification.');
    }
    return measured;
  } finally {
    await handle.close();
  }
}

/** Measures an open no-follow regular file handle using bounded positional chunks, EOF check, and before/after stat proof. */
export async function measureCanonicalFileHandleAsync(
  handle: FileHandle,
  signal?: AbortSignal
): Promise<{ byteLength: number; contentDigest: string }> {
  signal?.throwIfAborted();
  const before = await handle.stat({ bigint: true });
  if (!before.isFile() || before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('The canonical file cannot be measured.');
  }
  const expectedSize = Number(before.size);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(65_536);
  let byteLength = 0;
  while (byteLength < expectedSize) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.byteLength, expectedSize - byteLength),
      byteLength
    );
    if (bytesRead === 0) break;
    byteLength += bytesRead;
    hash.update(buffer.subarray(0, bytesRead));
  }
  signal?.throwIfAborted();
  const trailing = Buffer.allocUnsafe(1);
  const eof = await handle.read(trailing, 0, 1, expectedSize);
  const after = await handle.stat({ bigint: true });
  if (
    eof.bytesRead !== 0 ||
    BigInt(byteLength) !== before.size ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new Error('The canonical file changed during integrity verification.');
  }
  return { byteLength, contentDigest: `sha256:${hash.digest('hex')}` };
}

/** Verifies canonical parent directories and one unique regular file's exact size, named identity, and SHA-256 digest off-loop. */
export async function verifyCanonicalFileAsync(
  path: string,
  expected: { readonly byteLength: number; readonly contentDigest: string },
  parentLevels = 0,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  let parent = dirname(path);
  for (let level = 0; level < parentLevels; level += 1) {
    await assertCanonicalDirectoryAsync(parent);
    parent = dirname(parent);
  }
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throwCanonicalLinkError(path, error);
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      !Number.isSafeInteger(expected.byteLength) ||
      expected.byteLength < 0 ||
      before.size !== BigInt(expected.byteLength)
    ) {
      throw new Error('The canonical file version is unavailable.');
    }
    const measured = await measureCanonicalFileHandleAsync(handle, signal);
    const after = await handle.stat({ bigint: true });
    const selected = await lstat(path, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      after.nlink !== 1n ||
      !selected.isFile() ||
      selected.isSymbolicLink() ||
      selected.dev !== before.dev ||
      selected.ino !== before.ino ||
      measured.byteLength !== expected.byteLength ||
      measured.contentDigest !== expected.contentDigest
    ) {
      throw new Error('The canonical file version failed integrity verification.');
    }
  } finally {
    await handle.close();
  }
}

async function syncCanonicalDirectoryInternalAsync(
  path: string,
  createEntry?: () => Promise<void>,
  allowUnreadable = false
): Promise<void> {
  await assertCanonicalDirectoryAsync(path);
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (allowUnreadable && !createEntry && (code === 'EACCES' || code === 'EPERM')) return;
    throw error;
  }
  try {
    if (!(await handle.stat()).isDirectory()) {
      throw new Error(`Canonical path must be a directory: ${path}.`);
    }
    if (createEntry) await createEntry();
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureCanonicalDirectoryInternalAsync(
  path: string,
  mode = 0o700,
  sync: CanonicalDirectorySync = 'acknowledge-existing'
): Promise<void> {
  const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });

  if (metadata) {
    await assertCanonicalDirectoryAsync(path);
    if (sync !== 'created-entries') {
      await syncCanonicalDirectoryInternalAsync(
        dirname(path),
        undefined,
        sync === 'retry-creation'
      );
    }
    return;
  }

  await ensureCanonicalDirectoryInternalAsync(dirname(path), mode, sync);
  const createDirectory = async () => {
    try {
      await mkdir(path, { mode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await assertCanonicalDirectoryAsync(path);
  };
  const parent = dirname(path);
  if (sync !== 'acknowledge-existing') {
    await syncCanonicalDirectoryInternalAsync(parent, createDirectory);
  } else {
    await assertCanonicalDirectoryAsync(parent);
    await createDirectory();
    await syncCanonicalDirectoryInternalAsync(parent);
  }
}

async function withPublicationDescriptorAsync<T>(
  path: string,
  flags: number,
  mode?: number,
  write?: (handle: FileHandle) => Promise<T>
): Promise<T | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, flags, mode);
  } catch (error) {
    throwCanonicalLinkError(path, error);
  }
  try {
    return write ? await write(handle) : undefined;
  } finally {
    await handle.close();
  }
}

async function linkStagedFileCreateOnlyAsync(
  temporaryPath: string,
  path: string,
  onPublished: () => void
): Promise<void> {
  await link(temporaryPath, path);
  onPublished();
  try {
    await rm(temporaryPath);
  } catch (error) {
    throw new CanonicalPublicationError(
      `Temporary cleanup after link failed during publication acknowledgement: ${error instanceof Error ? error.message : 'I/O failure'}`,
      error
    );
  }
}

/** @internal Publishes complete caller-admitted bytes asynchronously through a same-directory temporary file with explicit reservation ownership. */
export async function writeCanonicalFileAtomicAsync(
  path: string,
  content: string | Uint8Array,
  byteLength: number,
  reservation:
    | {
        recordWritten(bytes: number): void;
        assertAvailableAsync(): Promise<void>;
        release(): void;
      }
    | undefined,
  permissions: number | NativeFilePermissions | undefined,
  publication: 'replace' | 'create',
  signal?: AbortSignal
): Promise<void> {
  let temporaryPath: string | undefined;
  let safeToRelease = false;
  let attemptedOpen = false;
  let temporaryOwned = false;
  let published = false;
  try {
    const stagedPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
    temporaryPath = stagedPath;
    signal?.throwIfAborted();
    const native = typeof permissions === 'object';
    await ensureCanonicalDirectoryInternalAsync(
      dirname(path),
      0o777,
      native ? 'created-entries' : 'acknowledge-existing'
    );
    let mode = native ? permissions.copiedMode : permissions;
    let owner: Pick<Stats, 'uid' | 'gid'> | undefined;
    const exists =
      (await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      })) !== undefined;
    const writeFlags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    if (exists) {
      const metadata = await assertCanonicalRegularFileAsync(path);
      if (native) {
        await withPublicationDescriptorAsync(path, writeFlags);
        mode = metadata.mode & 0o7777;
        if (publication === 'replace') owner = metadata;
      }
    }
    signal?.throwIfAborted();
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    attemptedOpen = true;
    await withPublicationDescriptorAsync(
      stagedPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      owner ? 0o600 : (mode ?? (native ? 0o666 : 0o600)),
      async (handle) => {
        temporaryOwned = true;
        let written = 0;
        while (written < bytes.byteLength) {
          signal?.throwIfAborted();
          const sliceLength = Math.min(65_536, bytes.byteLength - written);
          const { bytesWritten } = await handle.write(bytes, written, sliceLength);
          if (!bytesWritten) throw new Error('Canonical atomic file write made no progress.');
          written += bytesWritten;
          reservation?.recordWritten(bytesWritten);
        }
        if (bytes.byteLength === 0 && byteLength === 0) {
          reservation?.recordWritten(0);
        }
        if (owner) await handle.chown(owner.uid, owner.gid);
        if (mode !== undefined) {
          await handle.chmod(mode);
          if (native && !exists) await withPublicationDescriptorAsync(stagedPath, writeFlags);
        }
        await handle.sync();
      }
    );
    signal?.throwIfAborted();
    if (publication === 'create') {
      await linkStagedFileCreateOnlyAsync(stagedPath, path, () => {
        published = true;
      });
    } else {
      await rename(stagedPath, path);
      published = true;
    }
    try {
      await syncCanonicalDirectoryInternalAsync(dirname(path));
    } catch (error) {
      throw new CanonicalPublicationError(
        `Directory sync after ${publication === 'create' ? 'link' : 'rename'} failed during publication acknowledgement: ${error instanceof Error ? error.message : 'I/O failure'}`,
        error
      );
    }
    await reservation?.assertAvailableAsync();
    safeToRelease = true;
  } catch (error) {
    if (temporaryOwned && temporaryPath !== undefined && !published) {
      await rm(temporaryPath, { force: true });
      safeToRelease = true;
    } else if (!attemptedOpen) {
      safeToRelease = true;
    }
    throw error;
  } finally {
    if (safeToRelease) reservation?.release();
  }
}

/** Removes one owned private file by exact path and syncs its parent directory before returning. */
export async function removePrivateFileAsync(path: string): Promise<void> {
  await unlink(path);
  await syncCanonicalDirectoryInternalAsync(dirname(path));
}

/**
 * Reads one layout directory without following a linked parent.
 *
 * @param path Directory path to read.
 * @returns Direct child entries, or an empty list when the path is absent.
 * @throws Error when the existing path is a symbolic link or non-directory.
 */
export function readLayoutDirectory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    return [];
  }

  assertLayoutDirectory(path);
  return readdirSync(path, { withFileTypes: true });
}
