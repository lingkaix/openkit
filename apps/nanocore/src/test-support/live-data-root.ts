import {
  type BigIntStats,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';

const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/**
 * Inspect each read immediately. Throw on a forbidden observation; only a complete pass can supply
 * positive witnesses. The predicate can run again after publication, so it must not change the tree.
 * A directory may move into an already visited parent without changing its timestamp. Compare the
 * whole namespace again and require every earlier identity to survive, not just the last listing.
 */
export function findLiveFiles(
  root: string,
  inspect: (bytes: Buffer, path: string, index: number) => boolean,
  {
    emptyStageParent,
    selectFile,
    read = (_path: string, fd: number) => readFileSync(fd),
  }: {
    readonly emptyStageParent?: string;
    readonly selectFile?: (name: string) => boolean;
    readonly read?: (path: string, fd: number) => Buffer;
  } = {}
): string[] {
  const deadline = performance.now() + 2_000;
  const required = new Map<string, string>();
  let changed: string | undefined;

  function visit(consume?: (bytes: Buffer, path: string) => void) {
    const entries = new Map<string, string>();
    const seen = new Set<string>();
    const pending = [root];
    // Keep the breadth-first byte order of recursive readdir and walkLiveTree.
    for (const dir of pending) {
      if (performance.now() >= deadline) throw new Error(`Incomplete Data Root search at ${dir}`);
      const parent = stat(dir);
      if (!parent) {
        changed = dir;
        continue;
      }
      if (!parent.isDirectory()) throw new Error(`Expected a Data Root directory: ${dir}`);
      entries.set(dir, identity(parent));
      required.set(identity(parent), dir);
      seen.add(identity(parent));
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch (error) {
        if (!missing(error)) throw error;
        changed = dir;
        continue;
      }
      if (dir === emptyStageParent && names.length)
        throw new Error(`Unexpected target staging in ${dir}`);
      for (const name of names) {
        const path = join(dir, name);
        const entry = stat(path);
        const slot = `${identity(parent)}/${name}`;
        if (!entry) {
          // If the parent moved before stat, the same name must occur in that very directory.
          if (stat(dir)) throw new Error(`Unaccounted Data Root entry: ${path}`);
          required.set(slot, path);
          changed = path;
          continue;
        }
        // A name predicate applies only to confirmed files, never to a subtree or a missing entry.
        if (!entry.isDirectory() && (!entry.isFile() || (selectFile && !selectFile(name))))
          continue;
        const key = identity(entry);
        entries.set(path, key);
        required.set(key, path);
        if (entry.isFile() && entry.nlink > 1n) required.set(slot, path);
        seen.add(key);
        seen.add(slot);
        if (entry.isDirectory()) {
          pending.push(path);
          continue;
        }
        if (!consume) continue;
        // Pin one inode across the read. Unlink and immediate recreation can reuse even its birth time.
        let fd: number | undefined;
        try {
          let bytes: Buffer | undefined;
          try {
            fd = openSync(path, 'r');
            bytes = read(path, fd);
          } catch (error) {
            if (!missing(error)) throw error;
            changed = path;
          }
          if (bytes) consume(bytes, path);
          if (fd !== undefined) {
            const pinned = fstatSync(fd, { bigint: true });
            if (identity(pinned) !== key || pinned.nlink < entry.nlink)
              throw new Error(`Unaccounted Data Root entry: ${path}`);
          }
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      }
    }
    return { entries, seen };
  }

  for (let pass = 0; ; pass++) {
    changed = undefined;
    let index = 0;
    const matches: string[] = [];
    const { entries: readPaths } = visit((bytes, path) => {
      if (inspect(bytes, path, index++)) matches.push(path);
    });
    const { entries: after, seen } = visit();
    for (const [path, key] of readPaths) if (after.get(path) !== key) changed = path;
    for (const path of after.keys()) if (!readPaths.has(path)) changed = path;
    if (!changed) {
      for (const [key, path] of required) {
        if (!seen.has(key)) throw new Error(`Unaccounted Data Root entry: ${path}`);
      }
      return matches;
    }
    if (performance.now() >= deadline || pass >= 7)
      throw new Error(`Incomplete Data Root search at ${changed}`);
  }
}
