import { findCredentialForms } from './credential-patterns.mjs';

/** Known credential forms in the whole page. A miss is not a confidentiality proof. */
export function pageBytesContainCredentialPattern(content: string): boolean {
  if (content.length === 0) return false;
  return findCredentialForms(content).length > 0;
}
