import { compareCodeUnits, ItemIdSchema } from '@openkit/protocol';
import { NotebookError } from './notebook-error.js';
import {
  extractOkfSourceReferences,
  type OkfDocument,
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
} from './okf.js';

/**
 * Checks registered Source and admitted personal-conversation Item citations on already-parsed
 * Memory pages without parsing YAML on Main.
 *
 * When `allowedItemIds` is provided (candidate writes and Proposal acceptance), every `item:<id>`
 * citation must appear in that verified set; omitting it admits syntactically valid `item:<id>`
 * citations on readback of already-admitted Memory pages.
 */
export function admitParsedMemoryPageSources(
  pages: readonly { readonly path: string; readonly document: OkfDocument | null }[],
  sourceDigests: ReadonlyMap<string, string>,
  allowedItemIds?: ReadonlySet<string>
): {
  readonly registeredSources: Map<string, string | null>;
  readonly resolvedReferences: Map<string, Set<string>>;
  readonly sourceFingerprints: readonly string[];
} {
  const registeredSources = new Map<string, string | null>();
  const resolvedReferences = new Map<string, Set<string>>();
  const fingerprints = new Set<string>();
  for (const { path, document } of pages) {
    if (path.startsWith('@sources/')) continue;
    if (!document) throw new NotebookError('invalid_request');
    const references = extractOkfSourceReferences(document);
    if (references === null) {
      if (!document.reserved || Object.hasOwn(document.frontmatter, 'sources')) {
        throw new NotebookError('invalid_request');
      }
      continue;
    }
    const pageResolved = new Set<string>();
    for (const reference of references) {
      if (reference.startsWith('item:')) {
        const itemId = reference.slice('item:'.length);
        if (!ItemIdSchema.safeParse(itemId).success) throw new NotebookError('invalid_request');
        if (allowedItemIds !== undefined && !allowedItemIds.has(itemId)) {
          throw new NotebookError('invalid_request');
        }
        pageResolved.add(reference);
        fingerprints.add(reference);
        continue;
      }
      const resolved = resolveRegisteredKnowledgeSourceReference(reference, sourceDigests);
      if (!resolved.targetId || !resolved.resolved) throw new NotebookError('invalid_request');
      const digest = sourceDigests.get(resolved.targetId);
      if (digest === undefined) throw new NotebookError('invalid_request');
      registeredSources.set(resolved.targetId, digest);
      fingerprints.add(`source:${resolved.targetId}@${digest}`);
    }
    if (pageResolved.size > 0) {
      resolvedReferences.set(document.conceptId, pageResolved);
    }
  }
  return {
    registeredSources,
    resolvedReferences,
    sourceFingerprints: [...fingerprints].sort(compareCodeUnits),
  };
}

/** The registered Sources and admitted Item citations on Memory pages. @throws NotebookError for any other citation. */
export function admitMemoryPageSources(
  files: Readonly<Record<string, string>>,
  sourceDigests: ReadonlyMap<string, string>,
  allowedItemIds?: ReadonlySet<string>
): {
  readonly registeredSources: Map<string, string | null>;
  readonly resolvedReferences: Map<string, Set<string>>;
  readonly sourceFingerprints: readonly string[];
} {
  const parsedPages: { readonly path: string; readonly document: OkfDocument | null }[] = [];
  for (const [path, content] of Object.entries(files)) {
    if (path.startsWith('@sources/')) continue;
    const parsed = parseOkfDocument({ path, content });
    parsedPages.push({ path, document: parsed.ok ? parsed.document : null });
  }
  return admitParsedMemoryPageSources(parsedPages, sourceDigests, allowedItemIds);
}
