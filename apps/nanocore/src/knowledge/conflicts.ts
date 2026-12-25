import { parseReferenceUri } from '@openkit/protocol';
import { OKF_PROFILE_KEYS, type OkfDocument, stringListFrontmatterField } from './okf.js';

/**
 * Pages of a notebook that an Observation reports as contradicted and that nobody has settled.
 *
 * A page that the Observation only cites as evidence is not one of them. An Observation about exact
 * bytes says nothing about other bytes of the same page.
 *
 * @returns Page ids of the contradicted pages.
 */
export function unresolvedNotebookSubjects(
  pages: ReadonlyMap<
    string,
    { readonly document: OkfDocument | null; readonly contentDigest: string }
  >,
  pageScopeId: string
): ReadonlySet<string> {
  const subjects = new Set<string>();
  for (const { document } of pages.values()) {
    if (
      document?.frontmatter.type !== 'Observation' ||
      document.frontmatter[OKF_PROFILE_KEYS.conflictStatus] !== 'unresolved' ||
      !['draft', 'stable'].includes(String(document.frontmatter.status ?? 'stable'))
    )
      continue;
    for (const reference of stringListFrontmatterField(document, OKF_PROFILE_KEYS.subjectRefs) ??
      []) {
      const subject = parseReferenceUri(reference);
      if (subject?.reference.scopeId !== pageScopeId) continue;
      const about = subject.contentDigest;
      if (about === undefined || pages.get(subject.reference.objectId)?.contentDigest === about)
        subjects.add(subject.reference.objectId);
    }
  }
  return subjects;
}
