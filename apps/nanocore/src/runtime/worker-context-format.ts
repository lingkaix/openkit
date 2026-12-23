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
  /** The search that found the pages of the package. */
  readonly trace: {
    readonly reference: RetrievalTraceReference;
    readonly contentDigest: string | undefined;
  } | null;
  readonly digest: string;
}

/** Reads a record with its index. Null when they do not name one and the same package. */
export function readKeptContext(recordText: string, manifestText: string): KeptContext | null {
  const recorded = parsed(recordText);
  const manifest = parsed(manifestText);
  if (!recorded || !Array.isArray(manifest?.fileInventory)) return null;
  const { contextPackageDigest: digest, ...record } = recorded;
  const manifestBytes = Buffer.from(manifestText, 'utf8');
  if (digestOfContext(record, manifestBytes) !== digest) return null;
  return { record, files: keptFiles(manifest, manifestBytes), trace: traceOf(record), digest };
}

/** The search that a record names. */
// biome-ignore lint/suspicious/noExplicitAny: a stored record is checked by its digest, not by its type.
function traceOf({ knowledgeSelectionInput: search }: any): KeptContext['trace'] {
  return search
    ? { reference: search.retrievalTraceRef, contentDigest: search.retrievalTraceDigest }
    : null;
}

/** The name of the record and of the index of a package, and what became of them. */
type PartState = 'whole' | 'missing' | 'damaged';

/** What a package still names after its record or its index was lost. Nothing proves it. */
export interface ContextRemains {
  readonly record: PartState;
  readonly index: PartState;
  readonly files: readonly FileEntry[];
  readonly trace: KeptContext['trace'];
}

/**
 * Reads what is left of a package that `readKeptContext` cannot read. A text is null when its file is
 * missing. When both can be read and do not agree, nobody can tell which one is damaged.
 */
export function readContextRemains(
  recordText: string | null,
  manifestText: string | null
): ContextRemains {
  const record = recordText === null ? null : parsed(recordText);
  const manifest = manifestText === null ? null : parsed(manifestText);
  const isIndex = Array.isArray(manifest?.fileInventory);
  const stateOf = (text: string | null, isReadable: boolean): PartState =>
    text === null ? 'missing' : isReadable ? 'whole' : 'damaged';
  const states = { record: stateOf(recordText, !!record), index: stateOf(manifestText, isIndex) };
  const agree = states.record !== 'whole' || states.index !== 'whole';
  return {
    ...(agree ? states : { record: 'damaged', index: 'damaged' }),
    files: isIndex
      ? manifest.fileInventory.filter(
          (file: Partial<FileEntry> | null) =>
            typeof file?.path === 'string' && typeof file.contentDigest === 'string'
        )
      : [],
    trace: record ? traceOf(record) : null,
  };
}

/** The object that a stored text holds. Null when the text is damaged. */
// biome-ignore lint/suspicious/noExplicitAny: a stored text is checked by its digest, not by its type.
function parsed(text: string): any {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}
