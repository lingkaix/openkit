import { compareCodeUnits } from '@openkit/protocol';
import { NotebookError } from './notebook-error.js';
import {
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringListFrontmatterField,
} from './okf.js';

/** The registered Sources that these pages cite. @throws NotebookError for any other citation. */
export function admitMemoryPageSources(
  files: Readonly<Record<string, string>>,
  sourceDigests: ReadonlyMap<string, string>
): {
  readonly registeredSources: Map<string, string | null>;
  readonly sourceFingerprints: readonly string[];
} {
  const registeredSources = new Map<string, string | null>();
  const fingerprints = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    if (path.startsWith('@sources/')) continue;
    const parsed = parseOkfDocument({ path, content });
    if (!parsed.ok) throw new NotebookError('invalid_request');
    const references = stringListFrontmatterField(parsed.document, 'source_refs');
    if (references === null) {
      if (!parsed.document.reserved || Object.hasOwn(parsed.document.frontmatter, 'source_refs')) {
        throw new NotebookError('invalid_request');
      }
      continue;
    }
    for (const reference of references) {
      const resolved = resolveRegisteredKnowledgeSourceReference(reference, sourceDigests);
      if (!resolved.targetId || !resolved.resolved) throw new NotebookError('invalid_request');
      const digest = sourceDigests.get(resolved.targetId);
      if (digest === undefined) throw new NotebookError('invalid_request');
      registeredSources.set(resolved.targetId, digest);
      fingerprints.add(`source:${resolved.targetId}@${digest}`);
    }
  }
  return {
    registeredSources,
    sourceFingerprints: [...fingerprints].sort(compareCodeUnits),
  };
}
