import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Classifies a repository path with lstat: 'file', 'directory', 'missing', or 'unsupported' for a
 * symlink, an entry behind a symlinked directory, a path outside the repository, or any other type.
 */
export function admit(root, path) {
  const absolute = resolve(root, path);
  const inside = relative(root, absolute);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return 'unsupported';
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch {
    return 'missing';
  }
  if (stat.isSymbolicLink() || realpathSync(absolute) !== join(realpathSync(root), inside))
    return 'unsupported';
  return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'unsupported';
}

/** The one reader of the truth checker: returns the text of an admitted regular file, otherwise null. */
export function readRepoFile(root, path) {
  return admit(root, path) === 'file' ? readFileSync(join(root, path), 'utf8') : null;
}

/** An error that the truth envelope reports as a diagnostic with this class and repository path. */
export function truthError(diagnosticClass, path, message) {
  return Object.assign(new Error(`${path}: ${message}`), { diagnosticClass, truthPath: path });
}

/** Parses repository JSON; a syntax error names the file. */
export function parseRepoJson(path, text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw truthError('parse', path, error instanceof Error ? error.message : String(error));
  }
}
