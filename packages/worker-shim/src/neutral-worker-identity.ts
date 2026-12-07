import { access, lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The only OpenKit-owned Worker identity text.
 * Adapters project this file through each runtime's qualified native prompt
 * mechanism. They do not keep another copy of the sentence.
 */
export function neutralWorkerIdentitySource(): string {
  return fileURLToPath(new URL('./neutral-worker-identity.txt', import.meta.url));
}

/** True when `path` is `root` or a descendant, without treating a sibling prefix as contained. */
function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return (
    suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`))
  );
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

/**
 * Reads the one identity source. A missing, unreadable, escaping, non-canonical,
 * or otherwise unsafe source throws before a caller may start native work.
 *
 * @param source Absolute or relative path. Production uses the owned text file.
 * @returns The identity sentence, without a trailing newline.
 */
export async function readNeutralWorkerIdentity(
  source = neutralWorkerIdentitySource()
): Promise<string> {
  const lexical = resolve(source);
  let entry: Awaited<ReturnType<typeof lstat>>;
  try {
    entry = await lstat(lexical);
  } catch (error) {
    if (isEnoent(error)) throw new Error('Neutral worker identity source is missing.');
    throw new Error('Neutral worker identity source is unreadable.');
  }
  if (entry.isSymbolicLink()) throw new Error('Neutral worker identity source is not canonical.');
  if (!entry.isFile()) throw new Error('Neutral worker identity source is unsafe.');
  let parent: string;
  let canonical: string;
  try {
    parent = await realpath(dirname(lexical));
    canonical = await realpath(lexical);
    await access(canonical, 4);
  } catch {
    throw new Error('Neutral worker identity source is unreadable.');
  }
  if (!within(parent, canonical))
    throw new Error('Neutral worker identity source escapes its root.');
  let text: string;
  try {
    text = await readFile(canonical, 'utf8');
  } catch {
    throw new Error('Neutral worker identity source is unreadable.');
  }
  if (text.includes('\0')) throw new Error('Neutral worker identity source is unsafe.');
  const identity = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (
    identity.length === 0 ||
    identity.includes('\n') ||
    identity.includes('\r') ||
    identity.includes('{{') ||
    identity.includes('}}')
  ) {
    throw new Error('Neutral worker identity source is unsafe.');
  }
  return identity;
}
