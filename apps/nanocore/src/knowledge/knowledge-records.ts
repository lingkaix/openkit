import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  deriveEntityId,
  entityIdPattern,
  KnowledgeBaseIdSchema,
  KnowledgeContentReferenceSchema,
  type KnowledgeOwnerScope,
  KnowledgeSourceIdSchema,
  readRetainedV1,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  KnowledgeManagerDraftedProposalSchema,
  KnowledgeProposalPageIdSchema,
  KnowledgeProposalReviewSchema,
  validKnowledgeProposalShape,
} from '@openkit/protocol/retained';
import { STORAGE_LIMITS, type StorageContent } from '@openkit/storage';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/** Exact selected immutable Notebook tree and original schema bytes, owned by one Workspace KB. */
export interface ControlKnowledgeHead {
  readonly workspaceId: string;
  readonly knowledgeBaseId: string;
  readonly notebookCommit: string;
  readonly schemaContent: StorageContent;
}

/** Shared whole-content codec used by the head and its Proposal records. */
export const controlKnowledgeContentSchema = z.object({
  reference: KnowledgeContentReferenceSchema,
  byteLength: z.number().int().nonnegative().max(STORAGE_LIMITS.contentBytes),
  mediaType: z.string().min(1),
});

const requiredKnowledgeFeaturesSchema = z.array(z.never());

const headSchema = z.object({
  workspaceId: WorkspaceIdSchema,
  knowledgeBaseId: KnowledgeBaseIdSchema,
  // Notebook commit IDs are opaque retained Git identities, not content digests.
  notebookCommit: z.string().min(1),
  schemaContent: controlKnowledgeContentSchema,
  requiredFeatures: requiredKnowledgeFeaturesSchema,
});

/**
 * SQL predicate refusing duplicate JSON keys in the owned core of `knowledge_notebook_heads.record_json`.
 * JSON.parse selects the last duplicate key while SQLite selects the first.
 */
export const UNAMBIGUOUS_KNOWLEDGE_HEAD_CORE_SQL = `NOT EXISTS (
  SELECT 1 FROM json_tree(record_json)
  WHERE fullkey IN (${[
    '$.schemaVersion',
    '$.requiredFeatures',
    '$.workspaceId',
    '$.knowledgeBaseId',
    '$.notebookCommit',
    '$.schemaContent',
    '$.schemaContent.byteLength',
    '$.schemaContent.mediaType',
    '$.schemaContent.reference',
    '$.schemaContent.reference.knowledgeBaseId',
    '$.schemaContent.reference.contentDigest',
    '$.schemaContent.reference.range',
    '$.schemaContent.reference.availability',
    '$.schemaContent.reference.locator',
    '$.schemaContent.reference.locator.mount',
    '$.schemaContent.reference.locator.path',
    '$.schemaContent.reference.locator.ownerScope',
    '$.schemaContent.reference.locator.ownerScope.kind',
    '$.schemaContent.reference.locator.ownerScope.workspaceId',
  ]
    .map((path) => `'${path}'`)
    .join(', ')})
  GROUP BY fullkey HAVING count(*) > 1
)`;

/** Validates the complete whole-content tuple; parsing never grants current access or publication. */
export function decodeControlKnowledgeHead(record: unknown): ControlKnowledgeHead {
  const parsed = headSchema.parse(record);
  const { reference } = parsed.schemaContent;
  if (
    reference.knowledgeBaseId !== parsed.knowledgeBaseId ||
    reference.locator.ownerScope.kind !== 'workspace' ||
    reference.locator.ownerScope.workspaceId !== parsed.workspaceId ||
    reference.range !== null ||
    reference.availability !== 'available' ||
    !reference.locator.path.endsWith(`sha256/${reference.contentDigest.slice(7)}`)
  ) {
    throw new TypeError('Workspace Knowledge head has inconsistent immutable content.');
  }
  const { requiredFeatures: _requiredFeatures, ...head } = parsed;
  return head;
}

/** Validates one raw `knowledge_notebook_heads` row from the storage worker. */
export function decodeControlKnowledgeHeadRow(
  workspaceId: string,
  knowledgeBaseId: string | undefined,
  row:
    | {
        readonly workspaceId: string;
        readonly knowledgeBaseId: string;
        readonly recordJson: string;
        readonly unambiguous: number;
      }
    | null
    | undefined
): ControlKnowledgeHead | null {
  if (!row) return null;
  if (row.unambiguous !== 1) throw new TypeError('Workspace Knowledge head has ambiguous core.');
  const head = readRetainedV1(JSON.parse(row.recordJson), decodeControlKnowledgeHead);
  if (
    row.workspaceId !== workspaceId ||
    head.workspaceId !== workspaceId ||
    row.knowledgeBaseId !== head.knowledgeBaseId ||
    (knowledgeBaseId !== undefined && head.knowledgeBaseId !== knowledgeBaseId)
  ) {
    throw new TypeError('Workspace Knowledge head has inconsistent ownership.');
  }
  return head;
}

/** Encodes a validated Knowledge head into canonical retained v1 JSON. */
export function encodeControlKnowledgeHeadV1(head: ControlKnowledgeHead): string {
  const validated = decodeControlKnowledgeHead({ ...head, requiredFeatures: [] });
  return JSON.stringify(writeRetainedV1({ ...validated, requiredFeatures: [] }));
}

/** Retained attribution is descriptive; all actor branches and accountability fields remain closed. */
export const ActorRefReaderSchema = z.union(ActorRefSchema.options.map((schema) => schema.strip()));

const { status: _proposalStatus, ...knowledgeProposalRecordShape } =
  KnowledgeManagerDraftedProposalSchema.shape;

/** Retained immutable Proposal core, excluding mutable Review state. */
export const KnowledgeProposalRecordSchema = z
  .object(knowledgeProposalRecordShape)
  .extend({
    id: z.string().regex(/^kp_[a-f0-9]{64}$/),
    producer: ActorRefReaderSchema,
  })
  .strip()
  .refine(
    validKnowledgeProposalShape,
    'Knowledge Proposal must contain exactly one complete candidate shape.'
  );

/** Retained immutable Knowledge Proposal record. */
export type KnowledgeProposalRecord = z.infer<typeof KnowledgeProposalRecordSchema>;

/** Existing ordered Review codecs, below file and SQL selection consumers. */
export const KnowledgeProposalReviewRecordSchema = KnowledgeProposalReviewSchema.safeExtend({
  reviewId: z.string().regex(entityIdPattern('kr')),
  actor: ActorRefReaderSchema,
})
  .strip()
  .superRefine((review, context) => {
    const accepted = review.decision === 'accepted';
    if (
      accepted
        ? !review.changedPageIds && review.targetAbsentAtDecision === null
        : review.targetAbsentAtDecision !== null
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Only an accepted review may record target absence.',
        path: ['targetAbsentAtDecision'],
      });
    }
  });

/** Retained immutable Knowledge Proposal Review record. */
export type KnowledgeProposalReviewRecord = z.infer<typeof KnowledgeProposalReviewRecordSchema>;

/** Retained Review reader validates ordered decision core and identities without descriptive annotations. */
export const KnowledgeProposalReviewFileSchema = z
  .object({
    proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/),
    ownerScope: z.object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }).strict(),
    decisions: z.array(KnowledgeProposalReviewRecordSchema).min(1),
  })
  .strip()
  .superRefine((file, context) => {
    const requestIds = new Set<string>();
    const reviewIds = new Set<string>();
    let terminal = false;

    for (const [index, review] of file.decisions.entries()) {
      const expectedReviewId = deriveEntityId('kr', {
        ownerScope: file.ownerScope,
        proposalId: file.proposalId,
        requestId: review.requestId,
      });
      if (
        review.proposalId !== file.proposalId ||
        review.workspaceId !== file.ownerScope.workspaceId ||
        !isDeepStrictEqual(review.ownerScope, file.ownerScope) ||
        review.reviewId !== expectedReviewId ||
        requestIds.has(review.requestId) ||
        reviewIds.has(review.reviewId) ||
        terminal
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Knowledge Proposal review history is not append-only canonical history.',
          path: ['decisions', index],
        });
      }
      requestIds.add(review.requestId);
      reviewIds.add(review.reviewId);
      terminal ||= review.decision === 'accepted' || review.decision === 'rejected';
    }
  });

/** Compact immutable Proposal selection stored in `knowledge_notebook_proposals`. */
export interface ControlKnowledgeProposal {
  readonly workspaceId: string;
  readonly knowledgeBaseId: string;
  readonly proposalId: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly contentDigest: string;
  readonly documentContent: StorageContent;
  readonly target:
    | { readonly knowledgePageId: string }
    | { readonly changedPageIds: readonly string[] };
}

/** One physical immutable Proposal and its ordered Review metadata. */
export interface ControlKnowledgeProposalState {
  readonly proposal: ControlKnowledgeProposal;
  readonly reviews: readonly KnowledgeProposalReviewRecord[];
}

const controlProposalSchema = z.object({
  workspaceId: WorkspaceIdSchema,
  knowledgeBaseId: KnowledgeBaseIdSchema,
  proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/),
  baseRevision: z.string().min(1),
  candidateRevision: z.string().min(1),
  contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  documentContent: controlKnowledgeContentSchema,
  target: z
    .object({
      knowledgePageId: KnowledgeProposalPageIdSchema.optional(),
      changedPageIds: z.array(z.string().min(1)).min(1).max(256).optional(),
    })
    .refine(
      (target) => (target.knowledgePageId !== undefined) !== (target.changedPageIds !== undefined),
      'Knowledge Proposal must identify one complete candidate.'
    )
    .transform((target) =>
      target.knowledgePageId !== undefined
        ? { knowledgePageId: target.knowledgePageId }
        : { changedPageIds: target.changedPageIds! }
    ),
  requiredFeatures: requiredKnowledgeFeaturesSchema,
});

/** Validates compact retained Proposal facts stored in SQLite. */
export function decodeControlKnowledgeProposal(record: unknown): ControlKnowledgeProposal {
  const { requiredFeatures: _requiredFeatures, ...proposal } = controlProposalSchema.parse(record);
  const { reference } = proposal.documentContent;
  if (
    reference.knowledgeBaseId !== proposal.knowledgeBaseId ||
    reference.locator.ownerScope.kind !== 'workspace' ||
    reference.locator.ownerScope.workspaceId !== proposal.workspaceId ||
    reference.range !== null ||
    reference.availability !== 'available' ||
    !reference.locator.path.endsWith(`sha256/${reference.contentDigest.slice(7)}`)
  ) {
    throw new TypeError('Knowledge Proposal has inconsistent immutable content.');
  }
  return proposal;
}

/** Encodes a validated Knowledge Proposal into canonical retained v1 JSON. */
export function encodeControlKnowledgeProposalV1(proposal: ControlKnowledgeProposal): string {
  const validated = decodeControlKnowledgeProposal({ ...proposal, requiredFeatures: [] });
  return JSON.stringify(writeRetainedV1({ ...validated, requiredFeatures: [] }));
}

/** Validates ordered Proposal Reviews against the immutable Proposal core. */
export function validateProposalReviews(
  proposal: ControlKnowledgeProposal,
  decisions: readonly unknown[]
): KnowledgeProposalReviewRecord[] {
  if (decisions.length === 0) return [];
  const { decisions: reviews } = KnowledgeProposalReviewFileSchema.parse({
    ownerScope: { kind: 'workspace', workspaceId: proposal.workspaceId },
    proposalId: proposal.proposalId,
    decisions,
  });
  for (const review of reviews) {
    const targetMatches =
      'knowledgePageId' in proposal.target
        ? review.knowledgePageId === proposal.target.knowledgePageId &&
          review.changedPageIds === undefined
        : review.knowledgePageId === undefined &&
          JSON.stringify(review.changedPageIds) === JSON.stringify(proposal.target.changedPageIds);
    if (
      review.ownerScope.kind !== 'workspace' ||
      review.ownerScope.workspaceId !== proposal.workspaceId ||
      review.baseRevision !== proposal.baseRevision ||
      review.candidateRevision !== proposal.candidateRevision ||
      review.contentDigest !== proposal.contentDigest ||
      review.proposalDigest !== proposal.documentContent.reference.contentDigest ||
      !targetMatches
    ) {
      throw new TypeError('Knowledge Review does not match its immutable Proposal.');
    }
  }
  return reviews;
}

/** Serializes one immutable Knowledge Proposal document without review state. */
export function serializeKnowledgeProposalRecord(
  proposal: KnowledgeProposalRecord | Omit<KnowledgeProposalRecord, 'workspaceId'>
): string {
  return [
    '---',
    'type: "proposal"',
    'operation: "notebook-change"',
    `owner_scope: ${JSON.stringify(proposal.ownerScope)}`,
    `base_revision: ${JSON.stringify(proposal.baseRevision)}`,
    `candidate_revision: ${JSON.stringify(proposal.candidateRevision)}`,
    ...(proposal.changes
      ? [
          `changes: ${JSON.stringify(proposal.changes.map(({ path, content }) => ({ path, removed: content === null })))}`,
        ]
      : [`knowledge_page_id: ${JSON.stringify(proposal.knowledgePageId)}`]),
    `content_digest: ${JSON.stringify(proposal.contentDigest)}`,
    `source_references: ${JSON.stringify(proposal.sourceReferences)}`,
    `rationale: ${JSON.stringify(proposal.rationale)}`,
    ...(proposal.confidence === undefined
      ? []
      : [`confidence: ${JSON.stringify(proposal.confidence)}`]),
    'review_required: true',
    `producer: ${JSON.stringify(proposal.producer)}`,
    `created_at: ${JSON.stringify(proposal.createdAt)}`,
    '---',
    proposal.rationale,
  ].join('\n');
}

/** Computes the exact SHA-256 digest of a canonical Proposal document. */
export function knowledgeProposalDocumentDigest(proposal: KnowledgeProposalRecord): string {
  return `sha256:${sha256Hex(serializeKnowledgeProposalRecord(proposal))}`;
}

/** Parses descriptive frontmatter fields from one verified retained Proposal document. */
export function parseKnowledgeProposalDocumentMetadata(content: string): {
  readonly rationale: string;
  readonly createdAt: string;
  readonly producer: z.infer<typeof ActorRefReaderSchema>;
  readonly sourceReferences: readonly string[];
  readonly confidence?: number | undefined;
} {
  if (!content.startsWith('---\n')) {
    throw new TypeError('Knowledge Proposal document missing frontmatter.');
  }
  const end = content.indexOf('\n---\n', 4);
  if (end < 0) {
    throw new TypeError('Knowledge Proposal document has unterminated frontmatter.');
  }
  const frontmatter = parseYaml(content.slice(4, end)) as Record<string, unknown> | null;
  if (!frontmatter || typeof frontmatter !== 'object') {
    throw new TypeError('Knowledge Proposal frontmatter is not an object.');
  }
  const rationale = z.string().min(1).parse(frontmatter.rationale);
  const createdAt = z.string().min(1).parse(frontmatter.created_at);
  const producer = ActorRefReaderSchema.parse(frontmatter.producer);
  const sourceReferences = z.array(z.string().min(1)).parse(frontmatter.source_references);
  const confidence =
    frontmatter.confidence === undefined
      ? undefined
      : z.number().min(0).max(1).parse(frontmatter.confidence);
  return {
    rationale,
    createdAt,
    producer,
    sourceReferences,
    ...(confidence === undefined ? {} : { confidence }),
  };
}

/** Derives the retained Proposal identity from the complete admitted scope and exact request id. */
export function knowledgeProposalId(ownerScope: KnowledgeOwnerScope, requestId: string): string {
  return `kp_${sha256CanonicalJson({ ownerScope, requestId })}`;
}

/** Derives the deterministic Knowledge Review identity for one `(workspace, proposal, request)` tuple. */
export function deriveKnowledgeReviewId(
  workspaceId: string,
  proposalId: string,
  requestId: string
): string {
  return deriveEntityId('kr', {
    ownerScope: { kind: 'workspace', workspaceId },
    proposalId,
    requestId,
  });
}

/** Derives the deterministic Knowledge Source identity for one `(workspace, request)` tuple. */
export function deriveKnowledgeSourceId(workspaceId: string, requestId: string): string {
  const digest = sha256CanonicalJson({
    kind: 'knowledge-source-id/v1',
    ownerScope: { kind: 'workspace', workspaceId },
    requestId,
  });
  const bytes = Buffer.from(digest.slice(0, 32), 'hex');
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return KnowledgeSourceIdSchema.parse(
    `ks_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}
