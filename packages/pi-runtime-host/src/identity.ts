import { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } from 'node:constants';
import { lstat, mkdir, mkdtemp, open } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  decodePiSessionHandle,
  decodePiSessionHeader,
  isPiSessionPath,
  PI_SESSION_HEADER_MAX_BYTES,
  type PiSessionHandle,
} from '@openkit/pi-runtime-contract';

/** Failure of an exact identity proof; the message never carries file content. */
export class PiSessionIdentityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'PiSessionIdentityError';
  }
}

/** Maps the retained handle checks to the host's identity failures before opening a session. */
export function parsePiSessionHandle(encoded: string, stateRoot: string): PiSessionHandle {
  const handle = decodePiSessionHandle(encoded, stateRoot);
  if (handle === 'malformed') throw new PiSessionIdentityError('Pi session handle is malformed.');
  if (handle === 'noncanonical')
    throw new PiSessionIdentityError('Pi session handle is not canonical.');
  if (handle === 'outside')
    throw new PiSessionIdentityError('Pi session path is outside its retained state root.');
  return handle;
}

/**
 * Allocates a fresh session file path that no earlier binding used.
 *
 * @param stateRoot Admitted retained state root.
 * @returns Absent session file path inside a new directory under `<stateRoot>/sessions`.
 */
export async function allocatePiSessionPath(stateRoot: string): Promise<string> {
  const root = resolve(stateRoot);
  await requirePiDirectory(root);
  const sessionsRoot = join(root, 'sessions');
  try {
    await mkdir(sessionsRoot, { mode: 0o700 });
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
  }
  await requirePiDirectory(sessionsRoot);
  const bindingRoot = await mkdtemp(join(sessionsRoot, 'binding-'));
  const path = join(bindingRoot, 'session.jsonl');
  await requireAbsentPiSession(root, path);
  return path;
}

/**
 * Requires a session path that is still absent, without following symbolic links.
 *
 * @param stateRoot Admitted retained state root.
 * @param path Candidate session file path.
 * @throws PiSessionIdentityError when the path exists or leaves the root.
 */
export async function requireAbsentPiSession(stateRoot: string, path: string): Promise<void> {
  await requirePiSessionAncestors(stateRoot, path);
  try {
    const handle = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    await handle.close();
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw new PiSessionIdentityError('Pi pending session path must remain absent.');
  }
  throw new PiSessionIdentityError('Pi pending session path must remain absent.');
}

/**
 * Proves the exact nonempty session header without reading the retained history.
 *
 * @param stateRoot Admitted retained state root.
 * @param path Session file path.
 * @param expectedCwd Admitted working directory the header must record.
 * @param expectedSessionId Session id the header must record, when one is already bound.
 * @returns The proved handle.
 * @throws PiSessionIdentityError when the file is missing, empty, a symbolic link, malformed, or
 *   records another id or working directory.
 */
export async function provePiSessionHeader(
  stateRoot: string,
  path: string,
  expectedCwd: string,
  expectedSessionId?: string
): Promise<PiSessionHandle> {
  let file: Awaited<ReturnType<typeof open>> | null = null;
  try {
    await requirePiSessionAncestors(stateRoot, path);
    file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stats = await file.stat();
    if (!stats.isFile() || stats.size <= 0) throw new Error('not a nonempty file');
    const bytes = Buffer.alloc(Math.min(stats.size, PI_SESSION_HEADER_MAX_BYTES + 1));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const header = decodePiSessionHeader(bytes.subarray(0, bytesRead));
    if (
      header.id.trim().length === 0 ||
      header.cwd !== expectedCwd ||
      (expectedSessionId !== undefined && header.id !== expectedSessionId)
    ) {
      throw new Error('header identity');
    }
    return { cwd: expectedCwd, path, sessionId: header.id };
  } catch {
    throw new PiSessionIdentityError('Pi session header proof failed.');
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/** Rejects symbolic-link or non-directory ancestors beneath the admitted state root. */
async function requirePiSessionAncestors(stateRoot: string, path: string): Promise<void> {
  const root = resolve(stateRoot);
  if (!isPiSessionPath(root, path)) {
    throw new PiSessionIdentityError('Pi session path is outside its retained state root.');
  }
  await requirePiDirectory(root);
  const child = relative(root, dirname(path));
  let current = root;
  if (!child) return;
  for (const segment of child.split(sep)) {
    current = join(current, segment);
    await requirePiDirectory(current);
  }
}

/** Requires one path component to be a real directory. */
async function requirePiDirectory(path: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(path);
  } catch {
    throw new PiSessionIdentityError('Pi session path ancestor is missing or invalid.');
  }
  if (!stats.isDirectory()) {
    throw new PiSessionIdentityError('Pi session path ancestor is missing or invalid.');
  }
}

/** Checks a Node filesystem error without widening unknown exceptions. */
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
