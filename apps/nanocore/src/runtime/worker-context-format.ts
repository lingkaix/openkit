import {
  canonicalJsonText,
  compareCodeUnits,
  type RetrievalTraceReference,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';

/*
 * What Core keeps of one Context Package: the files that the Worker got, with `package.json` as their
 * index, and the record `context-package.json` beside them. The record names all of it by one digest.
 */

/** One file of a package, as the package names it. */
interface FileEntry {
  readonly path: string;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** An original that lies beside the package. */
interface OriginalEntry {
  readonly originalDigest: string;
  readonly byteLength: number;
}

/** What only `package.json` says. The record beside it leaves these out. */
const MANIFEST_FACTS = [
  'includedItemIds',
  'knowledgeSelections',
  'materialSelections',
  'sourceFiles',
  'reporting',
  'policyVersion',
  'workerRequestDigest',
  'workerRequestItemId',
];

export const digestOf = (bytes: string | Uint8Array) => `sha256:${sha256Hex(bytes)}`;

const byPath = <T extends { readonly path: string }>(files: readonly T[]) =>
  [...files].sort((left, right) => compareCodeUnits(left.path, right.path));

/** The directory of the package of one Turn, inside the files of its Workspace. */
export const contextPathRef = (threadId: string, turnId: string) =>
  `threads/${threadId}/turns/${turnId}/context-package`;

export const originalPath = (digest: string) => `originals/${digest.slice('sha256:'.length)}`;

/** Every file that the Worker has: those that Core keeps, and each original once. */
export function placedFiles(
  kept: readonly FileEntry[],
  sources: readonly OriginalEntry[]
): FileEntry[] {
  const originals = new Map(
    sources.map(({ originalDigest, byteLength }) => [
      originalDigest,
      { path: originalPath(originalDigest), byteLength, contentDigest: originalDigest },
    ])
  );
  return byPath([...kept, ...originals.values()]);
}

export const digestOfPlaced = (files: readonly FileEntry[]) =>
  digestOf(
    canonicalJsonText(
      files.map(({ path, byteLength, contentDigest }) => ({ path, byteLength, contentDigest }))
    )
  );

/** The files that Core keeps. A package cannot name its own index, so this adds it. */
const keptFiles = (manifest: { readonly fileInventory: readonly FileEntry[] }, bytes: Uint8Array) =>
  byPath([
    ...manifest.fileInventory,
    { path: 'package.json', byteLength: bytes.byteLength, contentDigest: digestOf(bytes) },
  ]);

/** Names a package by everything that its record, its index and its files say. */
export function digestOfContext(record: object, manifestBytes: Uint8Array): string {
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString('utf8'));
  const facts = Object.fromEntries(
    MANIFEST_FACTS.flatMap((name) =>
      Object.hasOwn(manifest, name) ? [[name, manifest[name]]] : []
    )
  );
  const fileInventory = keptFiles(manifest, manifestBytes);
  return `ctxpkg_sha256_${sha256Hex(canonicalJsonText({ ...record, ...facts, fileInventory }))}`;
}

/** One kept package whose record and index agree. */
export interface KeptContext {
  readonly record: Readonly<Record<string, unknown>>;
  /** The files that must hold these bytes. */
  readonly files: readonly FileEntry[];
  /** Digest of the full input, including the original files described in the retained index. */
  readonly placedDigest: string;
  /** The search that found the pages of the package. */
  readonly trace: {
    readonly reference: RetrievalTraceReference;
    readonly contentDigest: string;
  } | null;
  readonly digest: string;
  /** The initiating Item and its exact instructions when the verified index identifies both. */
  readonly request: { readonly itemId: string; readonly digest: string } | null;
  /** The Material revisions that the package holds. */
  readonly materials: readonly {
    readonly materialId: string;
    readonly revisionId: string;
    readonly contentDigest: string;
    readonly mediaType: string;
  }[];
}

/** Reads a record with its index. Null when they do not name one and the same package. */
export function readKeptContext(recordText: string, manifestText: string): KeptContext | null {
  const recorded = parsed(recordText);
  const manifest = parsedIndex(manifestText);
  if (!recorded || !manifest) return null;
  const { contextPackageDigest: digest, ...record } = recorded;
  const manifestBytes = Buffer.from(manifestText, 'utf8');
  if (digestOfContext(record, manifestBytes) !== digest) return null;
  const search = record.knowledgeSelectionInput;
  if (search && typeof search.retrievalTraceDigest !== 'string') return null;
  const files = keptFiles(manifest, manifestBytes);
  const instructions = manifest.fileInventory.filter((file) => file.path === 'instructions.md');
  const request =
    manifest.workspaceId === record.workspaceId &&
    manifest.threadId === record.threadId &&
    manifest.turnId === record.turnId &&
    manifest.contextPackageId === record.contextPackageId &&
    typeof manifest.workerRequestItemId === 'string' &&
    Array.isArray(manifest.includedItemIds) &&
    manifest.includedItemIds[0] === manifest.workerRequestItemId &&
    instructions.length === 1 &&
    instructions[0]?.contentDigest === manifest.workerRequestDigest &&
    typeof manifest.workerRequestDigest === 'string'
      ? { itemId: manifest.workerRequestItemId, digest: manifest.workerRequestDigest }
      : null;
  return {
    record,
    request,
    files,
    get placedDigest() {
      return digestOfPlaced(placedFiles(files, manifest.sourceFiles ?? []));
    },
    trace: search
      ? { reference: search.retrievalTraceRef, contentDigest: search.retrievalTraceDigest }
      : null,
    digest,
    materials: manifest.materialSelections ?? [],
  };
}

/** What is left of a package whose record and index do not agree, or are not both there. */
export interface ContextRemains {
  /** What cannot be used any more. `package` stands for both, when nobody can tell which it is. */
  readonly lost: readonly {
    readonly part: 'record' | 'index' | 'package';
    readonly state: 'missing' | 'damaged';
  }[];
  /** The files that must hold these bytes. Null when nothing proves the index that names them. */
  readonly files: readonly FileEntry[] | null;
}

/**
 * Tells which description of a package is lost, where `readKeptContext` finds no package. A text is
 * null when its file is missing.
 *
 * A damaged description can still be read and name files that never were. So it counts only as far as
 * Core knows it from elsewhere: `placed` are the digests of what Core placed for the Turn, and each
 * covers the bytes of the index. `digest` is the package that the Worker got.
 */
export function readContextRemains(
  recordText: string | null,
  manifestText: string | null,
  known: { readonly digest: string | null; readonly placed: ReadonlySet<string> }
): ContextRemains {
  const manifest = manifestText === null ? null : parsedIndex(manifestText);
  const kept = manifest && keptFiles(manifest, Buffer.from(manifestText!, 'utf8'));
  const files =
    kept && known.placed.has(digestOfPlaced(placedFiles(kept, manifest.sourceFiles ?? [])))
      ? kept
      : null;
  const record = recordText === null ? null : parsed(recordText);
  const isOther = known.digest !== null && record?.contextPackageDigest !== known.digest;
  const lost: ContextRemains['lost'][number][] = [];
  if (recordText === null) lost.push({ part: 'record', state: 'missing' });
  else if (!record || files || isOther) lost.push({ part: 'record', state: 'damaged' });
  if (manifestText === null) lost.push({ part: 'index', state: 'missing' });
  else if (!manifest || (!files && known.placed.size > 0))
    lost.push({ part: 'index', state: 'damaged' });
  return { lost: lost.length > 0 ? lost : [{ part: 'package', state: 'damaged' }], files };
}

/** The index of a package. Null when the text is damaged so far that it is none. */
function parsedIndex(text: string): {
  readonly workspaceId?: unknown;
  readonly threadId?: unknown;
  readonly turnId?: unknown;
  readonly contextPackageId?: unknown;
  readonly workerRequestItemId?: unknown;
  readonly workerRequestDigest?: unknown;
  readonly includedItemIds?: unknown;
  readonly fileInventory: readonly FileEntry[];
  readonly sourceFiles?: readonly OriginalEntry[];
  /** Read only after the digest of the package proved the text. */
  readonly materialSelections?: KeptContext['materials'];
} | null {
  const manifest = parsed(text);
  const { fileInventory, sourceFiles = [] } = manifest ?? {};
  const isIndex =
    Array.isArray(fileInventory) &&
    fileInventory.every(
      (file) => typeof file?.path === 'string' && typeof file.contentDigest === 'string'
    ) &&
    Array.isArray(sourceFiles) &&
    sourceFiles.every((source) => typeof source?.originalDigest === 'string');
  return isIndex ? manifest : null;
}

/** The object that a stored text holds. Null when the text is damaged. */
// biome-ignore lint/suspicious/noExplicitAny: a stored text is checked by its digest, not by its type.
function parsed(text: string): any {
  try {
    const value = JSON.parse(text);
    // Damage can leave text that is JSON and that no digest can stand for.
    canonicalJsonText(value);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}
