import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export interface RetainedTreeEntry {
  readonly path: string;
  readonly kind: 'directory' | 'file' | 'symlink';
  readonly mode?: number;
  readonly ino?: number;
  readonly nlink?: number;
  readonly size?: number;
  readonly sha256?: string;
  readonly target?: string;
}

interface CapturedEntry extends RetainedTreeEntry {
  readonly bytes?: Buffer;
}

export interface RetainedTreeSnapshot {
  readonly entries: readonly RetainedTreeEntry[];
  readonly compare: (root: string) => string | null;
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const relativePath = (root: string, path: string) =>
  relative(root, path).split(sep).join('/') || '.';
const sortEntries = (entries: CapturedEntry[]) =>
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

function captureTree(root: string): CapturedEntry[] {
  if (!existsSync(root)) return [];
  const entries: CapturedEntry[] = [];
  const visit = (path: string) => {
    const stat = lstatSync(path);
    if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink())
      throw new Error(`Retained tree contains a non-file entry: ${path}`);
    const bytes = stat.isFile() ? readFileSync(path) : undefined;
    entries.push({
      path: relativePath(root, path),
      kind: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'symlink',
      mode: stat.mode,
      ino: stat.ino,
      nlink: stat.nlink,
      ...(bytes ? { size: bytes.length, sha256: digest(bytes), bytes } : {}),
      ...(stat.isSymbolicLink() ? { target: readlinkSync(path) } : {}),
    });
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root);
  return sortEntries(entries);
}

function captureFileBytes(root: string, rejectNonFiles: boolean): CapturedEntry[] {
  if (!existsSync(root)) return [];
  const entries: CapturedEntry[] = [];
  const visit = (directory: string) => {
    const children = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
    for (const child of children) {
      const path = join(directory, child.name);
      if (child.isDirectory()) visit(path);
      else if (child.isFile()) {
        const bytes = readFileSync(path);
        entries.push({
          path: relativePath(root, path),
          kind: 'file',
          size: bytes.length,
          sha256: digest(bytes),
          bytes,
        });
      } else if (rejectNonFiles)
        throw new Error(`Retained file bytes contain a non-file entry: ${path}`);
    }
  };
  visit(root);
  return sortEntries(entries);
}

const byteSummary = (entry: CapturedEntry) =>
  entry.kind === 'file' ? `file size=${entry.size} sha256=${entry.sha256}` : entry.kind;
const byteAt = (bytes: Buffer | undefined, offset: number) =>
  bytes && offset < bytes.length ? `0x${bytes[offset]!.toString(16).padStart(2, '0')}` : '<eof>';

function compareEntries(before: CapturedEntry[], after: CapturedEntry[]): string | null {
  const earlier = new Map(before.map((entry) => [entry.path, entry]));
  const current = new Map(after.map((entry) => [entry.path, entry]));
  const paths = [...new Set([...earlier.keys(), ...current.keys()])].sort();
  for (const path of paths) {
    const expected = earlier.get(path);
    const actual = current.get(path);
    if (!expected) return `retained tree differs at ${path}: added ${byteSummary(actual!)}`;
    if (!actual) return `retained tree differs at ${path}: missing ${byteSummary(expected)}`;
    if (expected.kind !== actual.kind)
      return `retained tree differs at ${path}: kind expected=${expected.kind} actual=${actual.kind}`;
    for (const field of ['mode', 'ino', 'nlink', 'target'] as const)
      if (expected[field] !== actual[field])
        return `retained tree differs at ${path}: ${field} expected=${expected[field]} actual=${actual[field]}`;
    if (expected.kind === 'file' && !expected.bytes!.equals(actual.bytes!)) {
      const length = Math.min(expected.bytes!.length, actual.bytes!.length);
      let offset = 0;
      while (offset < length && expected.bytes![offset] === actual.bytes![offset]) offset += 1;
      return `retained tree differs at ${path}: bytes differ; expected ${byteSummary(expected)}; actual ${byteSummary(actual)}; first differing offset=${offset} expectedByte=${byteAt(expected.bytes, offset)} actualByte=${byteAt(actual.bytes, offset)}`;
    }
  }
  return null;
}

function snapshot(root: string, capture: (root: string) => CapturedEntry[]): RetainedTreeSnapshot {
  const before = capture(root);
  return Object.freeze({
    entries: Object.freeze(before.map(({ bytes: _bytes, ...entry }) => Object.freeze(entry))),
    compare: (currentRoot: string) => compareEntries(before, capture(currentRoot)),
  });
}

/** Exact tree oracle whose retained bytes stay out of assertion rendering. */
export function snapshotRetainedTree(root: string): RetainedTreeSnapshot {
  return snapshot(root, captureTree);
}

/** Exact ordinary-file byte oracle; directories and metadata stay outside its existing authority. */
export function snapshotRetainedFileBytes(
  root: string,
  { rejectNonFiles = false }: { readonly rejectNonFiles?: boolean } = {}
): RetainedTreeSnapshot {
  return snapshot(root, (path) => captureFileBytes(path, rejectNonFiles));
}
