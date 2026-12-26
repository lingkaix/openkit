import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { parseDocument } from 'yaml';
import {
  extractOkfSourceReferences,
  type KnowledgeConformance,
  type KnowledgeValidationError,
  OKF_PROFILE_KEYS,
  type OkfDocument,
  type ParseScopeKnowledgeSchemaResult,
  parseOkfDocument,
  stringFrontmatterField,
  validateKnowledgePageProfile,
} from './okf.js';

/** Byte ranges that the Kernel searches: the body, the description and the tags. */
export function searchedRanges(
  content: string,
  body: string
): readonly { readonly start: number; readonly end: number }[] {
  const bodyStart = content.length - body.length;
  const range = (start: number, end: number) => ({
    start: Buffer.byteLength(content.slice(0, start)),
    end: Buffer.byteLength(content.slice(0, end)),
  });
  const ranges = body.length > 0 ? [range(bodyStart, content.length)] : [];
  const yamlEnd = content.lastIndexOf('\n---\n', bodyStart);
  if (content.startsWith('---\n') && yamlEnd >= 4) {
    const yaml = parseDocument(content.slice(4, yamlEnd));
    for (const key of ['description', 'tags']) {
      const node = yaml.get(key, true);
      if (node && typeof node === 'object' && 'range' in node && Array.isArray(node.range))
        ranges.push(range(4 + node.range[0], 4 + node.range[1]));
    }
  }
  return ranges.sort((left, right) => left.start - right.start);
}

/** Reads one page. What a person calls confidential in their own Memory is still for their own work. */
export function readNotebookPage(
  id: string,
  content: string,
  owner: KnowledgeOwnerScope['kind'],
  scopeSchema?: ParseScopeKnowledgeSchemaResult,
  expectedOwnerScope?: KnowledgeOwnerScope
): {
  readonly id: string;
  readonly content: string;
  readonly contentDigest: string;
  readonly document: OkfDocument | null;
  readonly sensitivity: string | null;
  readonly isSensitive: boolean;
  readonly sourceReferences: readonly string[];
  readonly textRanges: readonly { readonly start: number; readonly end: number }[];
  readonly conformance: KnowledgeConformance;
  readonly validationErrors: readonly KnowledgeValidationError[];
} {
  const path = `${id}.md`;
  const { document, ok } = parseOkfDocument({ path, content });
  const references = document && extractOkfSourceReferences(document);
  const sensitivity = document && stringFrontmatterField(document, OKF_PROFILE_KEYS.sensitivity);
  const parsed = ok ? document : null;
  const report = validateKnowledgePageProfile({
    path,
    content,
    ...(parsed ? { document: parsed } : {}),
    ...(scopeSchema ? { scopeSchema } : {}),
    ...(expectedOwnerScope ? { expectedOwnerScope } : {}),
  });
  return {
    id,
    content,
    contentDigest: `sha256:${sha256Hex(content)}`,
    document: parsed,
    sensitivity,
    isSensitive:
      sensitivity === 'restricted' || (owner !== 'user' && sensitivity === 'confidential'),
    sourceReferences: [...new Set(references ?? [])].sort((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right))
    ),
    textRanges: parsed
      ? searchedRanges(content, parsed.body)
      : [{ start: 0, end: Buffer.byteLength(content) }],
    conformance: report.conformance,
    validationErrors: report.errors,
  };
}
