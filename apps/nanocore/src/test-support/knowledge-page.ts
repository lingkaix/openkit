import { createHash } from 'node:crypto';
import { type KnowledgeOwnerScope, KnowledgeOwnerScopeSchema } from '@openkit/protocol';
import {
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
  formatOkfSources,
  OKF_PROFILE_KEYS,
  REQUIRED_SCOPED_KNOWLEDGE_FEATURES,
} from '../knowledge/okf.js';

/**
 * Authors explicit OKF KnowledgePage bytes for fixtures that do not test page editing.
 *
 * @param input Fixture title, body, timestamps and exact source references.
 * @param ownerScope Trusted fixture owner recorded in the full page bytes.
 * @returns Complete canonical Markdown with one final fixture newline.
 */
export function serializeKnowledgePageFixture(
  input: {
    readonly title: string;
    readonly content: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly sourceReferences?: readonly string[];
  },
  ownerScope: KnowledgeOwnerScope
): string {
  const scope = KnowledgeOwnerScopeSchema.parse(ownerScope);
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(input.title)}`,
    'status: "stable"',
    `sources: ${JSON.stringify(formatOkfSources(input.sourceReferences ?? []))}`,
    `generated: ${JSON.stringify({ by: 'human:fixture', at: input.updatedAt })}`,
    `${OKF_PROFILE_KEYS.schemaVersion}: ${JSON.stringify(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION)}`,
    `${OKF_PROFILE_KEYS.scope}: ${JSON.stringify(scope)}`,
    `${OKF_PROFILE_KEYS.requiredFeatures}: ${JSON.stringify(REQUIRED_SCOPED_KNOWLEDGE_FEATURES)}`,
    `${OKF_PROFILE_KEYS.reviewState}: "user-authored"`,
    `${OKF_PROFILE_KEYS.sensitivity}: "normal"`,
    `${OKF_PROFILE_KEYS.freshness}: "unknown"`,
    '---',
    input.content,
    '',
  ].join('\n');
}

/** Authors one canonical page fixture for Store/import consumers without a legacy entry record. */
export function knowledgePageFixture(
  input: Parameters<typeof serializeKnowledgePageFixture>[0] & { readonly id: string },
  ownerScope: KnowledgeOwnerScope
) {
  const content = serializeKnowledgePageFixture(input, ownerScope);
  return {
    id: input.id,
    path: `${input.id}.md`,
    content,
    contentDigest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
  };
}
