import { isDeepStrictEqual } from 'node:util';
import {
  type KnowledgeOwnerScope,
  KnowledgeOwnerScopeSchema,
  KnowledgeSourceIdSchema,
} from '@openkit/protocol';
import { stringify } from 'yaml';
import type { z } from 'zod';
import { WorkOwnershipViolationError } from '../storage/fs-layout.js';

import { NotebookError } from './notebook-error.js';
import {
  extractOkfGenerated,
  OKF_PROFILE_KEYS,
  type ParseScopeKnowledgeSchemaResult,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  REQUIRED_SCOPED_KNOWLEDGE_FEATURES,
  validateScopeKnowledgeSchema,
} from './okf.js';
import { SourceMetadataSchema, SourcePointerFieldsSchema } from './source-pointer-codecs.js';

export {
  assertSourcePointerEdit,
  SourceMetadataSchema,
  SourcePointerFieldsSchema,
} from './source-pointer-codecs.js';

/** Exact canonical pointer with the existing public metadata projection and original byte descriptor. */
export interface SourcePointer {
  readonly source: z.infer<typeof SourceMetadataSchema>;
  readonly fields: z.infer<typeof SourcePointerFieldsSchema>;
  readonly content: string;
}

/** Validates verified import bytes against explicit scope and schema facts, without granting access. */
export function decodeSourcePointer(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
  readonly scopeSchemaText: string;
  /** The same schema, when the caller has parsed it already. */
  readonly parsedSchema?: ParseScopeKnowledgeSchemaResult | undefined;
  readonly id: string;
  readonly content: string;
}): SourcePointer {
  const { ownerScope, knowledgeBaseId, scopeSchemaText, id, content } = input;
  try {
    KnowledgeSourceIdSchema.parse(id);
    const parsed = parseOkfDocument({ path: `sources/${id}.md`, content });
    if (!parsed.ok || parsed.document.frontmatter.type !== 'SourceSummary')
      throw new NotebookError('recovery_required');
    const schema = input.parsedSchema ?? parseScopeKnowledgeSchema(scopeSchemaText);
    if (!schema.ok) throw new NotebookError('recovery_required');
    const declaredScope = KnowledgeOwnerScopeSchema.safeParse(
      parsed.document.frontmatter[OKF_PROFILE_KEYS.scope]
    );
    const profile = validateScopeKnowledgeSchema(
      parsed.document,
      schema.schema,
      declaredScope.success ? declaredScope.data : ownerScope
    );
    if (profile.conformance !== 'scope-schema-valid' || profile.errors.length)
      throw new NotebookError('recovery_required');
    const rawSource = parsed.document.frontmatter[OKF_PROFILE_KEYS.source];
    const fields = SourcePointerFieldsSchema.parse(rawSource);
    const generated = extractOkfGenerated(parsed.document);
    if (!generated) throw new NotebookError('recovery_required');
    const source = SourceMetadataSchema.parse({
      id,
      kind: fields.sourceKind,
      title: parsed.document.frontmatter.title,
      uri: fields.uri,
      contentDigest: fields.contentRef.contentDigest,
      originatingThreadId: fields.originatingThreadId,
      originatingTurnId: fields.originatingTurnId,
      originatingFileId: fields.originatingFileId,
      capturedAt: fields.capturedAt,
      createdAt: fields.capturedAt,
      updatedAt: generated.at,
    });
    // SourceSummary.scope owns this record; a locator inside its content cannot select that owner.
    if (declaredScope.success && !isDeepStrictEqual(declaredScope.data, ownerScope)) {
      throw new WorkOwnershipViolationError(`SourceSummary ${id}`);
    }
    if (
      !isDeepStrictEqual(fields.contentRef.locator.ownerScope, ownerScope) ||
      fields.contentRef.knowledgeBaseId !== knowledgeBaseId
    )
      throw new NotebookError('recovery_required');
    return { source, fields, content };
  } catch (error) {
    if (error instanceof WorkOwnershipViolationError) throw error;
    throw new NotebookError('recovery_required');
  }
}

/** Serializes native captured facts; descriptions and summary never choose owner, digest or channel. */
export function serializeSourcePointer(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
  /** The Scope Schema of the notebook that gets the pointer. */
  readonly scopeSchemaText: string;
  readonly source: z.infer<typeof SourceMetadataSchema>;
  readonly fields: z.infer<typeof SourcePointerFieldsSchema>;
  readonly summary?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
}): string {
  const { knowledgeBaseId, ownerScope, scopeSchemaText } = input;
  const source = SourceMetadataSchema.parse(input.source);
  const fields = SourcePointerFieldsSchema.parse(input.fields);
  if (
    fields.contentRef.contentDigest !== source.contentDigest ||
    fields.sourceKind !== source.kind ||
    fields.capturedAt !== source.capturedAt ||
    fields.uri !== source.uri ||
    fields.originatingThreadId !== source.originatingThreadId ||
    fields.originatingTurnId !== source.originatingTurnId ||
    fields.originatingFileId !== source.originatingFileId
  )
    throw new NotebookError('invalid_request');
  const schema = parseScopeKnowledgeSchema(scopeSchemaText);
  if (!schema.ok) throw new NotebookError('recovery_required');
  const content = `---\n${stringify({
    type: 'SourceSummary',
    title: source.title,
    status: 'stable',
    sources: [],
    generated: { by: 'process:openkit', at: source.updatedAt },
    [OKF_PROFILE_KEYS.schemaVersion]: schema.schema.schemaVersion,
    [OKF_PROFILE_KEYS.scope]: ownerScope,
    [OKF_PROFILE_KEYS.requiredFeatures]: [...REQUIRED_SCOPED_KNOWLEDGE_FEATURES],
    [OKF_PROFILE_KEYS.reviewState]: 'user-authored',
    [OKF_PROFILE_KEYS.sensitivity]: ownerScope.kind === 'user' ? 'confidential' : 'internal',
    [OKF_PROFILE_KEYS.freshness]: 'unknown',
    [OKF_PROFILE_KEYS.source]: fields,
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.tags === undefined ? {} : { tags: [...input.tags] }),
  })}---\n${input.summary ?? ''}`;
  const parsed = parseOkfDocument({ path: `sources/${source.id}.md`, content });
  if (!parsed.ok) throw new NotebookError('invalid_request');
  const profile = validateScopeKnowledgeSchema(parsed.document, schema.schema, ownerScope);
  if (profile.conformance !== 'scope-schema-valid' || profile.errors.length)
    throw new NotebookError('invalid_request');
  decodeSourcePointer({ ownerScope, knowledgeBaseId, scopeSchemaText, id: source.id, content });
  return content;
}
