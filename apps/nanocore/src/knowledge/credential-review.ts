import { findCredentialForms } from './credential-patterns.mjs';

/** Known credential forms in the whole page. A miss is not a confidentiality proof. */
export function pageBytesContainCredentialPattern(content: string): boolean {
  if (content.length === 0) return false;
  return findCredentialForms(content).length > 0;
}

/** Unreviewed changed page bytes, including frontmatter values, that match a known form. */
export function changedPagesRequireCredentialReview(
  changedPaths: readonly string[],
  files: Readonly<Record<string, string>>
): boolean {
  for (const path of changedPaths) {
    if (!Object.hasOwn(files, path)) continue;
    if (pageBytesContainCredentialPattern(files[path]!)) return true;
  }
  return false;
}
