import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type OkfDocument,
  parseOkfDocument,
  stringFrontmatterField,
  stringListFrontmatterField,
} from './okf.js';

/** Reads one page. What a person calls confidential in their own Memory is still for their own work. */
export function readNotebookPage(
  id: string,
  content: string,
  owner: KnowledgeOwnerScope['kind']
): {
  readonly id: string;
  readonly content: string;
  readonly contentDigest: string;
  readonly document: OkfDocument | null;
  readonly sensitivity: string | null;
  readonly isSensitive: boolean;
  readonly sourceReferences: readonly string[];
} {
  const { document, ok } = parseOkfDocument({ path: `knowledge/pages/${id}.md`, content });
  const references = document && stringListFrontmatterField(document, 'source_refs');
  const sensitivity = document && stringFrontmatterField(document, 'sensitivity');
  return {
    id,
    content,
    contentDigest: `sha256:${sha256Hex(content)}`,
    document: ok ? document : null,
    sensitivity,
    isSensitive:
      sensitivity === 'restricted' || (owner !== 'user' && sensitivity === 'confidential'),
    sourceReferences: [...new Set(references ?? [])].sort((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right))
    ),
  };
}
