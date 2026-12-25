import {
  type ActorRef,
  ActorRefSchema,
  deriveEntityId,
  entityIdPattern,
  KnowledgeBaseIdSchema,
  KnowledgeNotebookRevisionSchema,
  type KnowledgeOwnerScope,
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  TimestampSchema,
  UserIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  KnowledgeManagerDraftedProposalSchema,
  KnowledgeProposalReviewSchema,
  validKnowledgeProposalShape,
} from '@openkit/protocol/retained';
import { z } from 'zod';

/** Shared owner scope constant for Server Knowledge. */
export const SERVER_SCOPE = { kind: 'server' } as const;

/** Retained attribution is descriptive; all actor branches and accountability fields remain closed. */
export const ActorRefReaderSchema = z.union(ActorRefSchema.options.map((schema) => schema.strip()));

const sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const proposalIdSchema = z.string().regex(/^kp_[a-f0-9]{64}$/);

/** Unified published notebook head row in `notebook_heads` across all three scopes. */
export const NotebookHeadRecordSchema = z
  .object({
    knowledgeBaseId: KnowledgeBaseIdSchema,
    notebookCommit: KnowledgeNotebookRevisionSchema,
  })
  .strict();
export type NotebookHeadRecord = z.infer<typeof NotebookHeadRecordSchema>;

/** Backwards-compatible alias for Workspace head consumers (`knowledgeBaseId`, `notebookCommit`). */
export type ControlKnowledgeHead = NotebookHeadRecord;

/** One immutable Proposal version row in `notebook_proposals`. */
export const NotebookProposalVersionRecordSchema = z
  .object({
    proposalId: proposalIdSchema,
    versionNumber: z.number().int().min(1),
    knowledgeBaseId: KnowledgeBaseIdSchema,
    actor: ActorRefReaderSchema,
    requestId: RequestIdSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    proposedRevision: KnowledgeNotebookRevisionSchema,
    kind: z.enum(['edit', 'forget']),
    createdAt: TimestampSchema,
  })
  .strict();
export type NotebookProposalVersionRecord = z.infer<typeof NotebookProposalVersionRecordSchema>;

/** One append-only human decision or reversal row in `notebook_decisions`. */
export const NotebookDecisionRecordSchema = z
  .object({
    decisionId: z.string().regex(entityIdPattern('kr')),
    proposalId: proposalIdSchema,
    versionNumber: z.number().int().min(1),
    actorId: UserIdSchema,
    requestId: RequestIdSchema,
    decision: z.enum(['accepted', 'rejected', 'deferred', 'reversed']),
    publishedRevision: KnowledgeNotebookRevisionSchema.nullable(),
    decidedAt: TimestampSchema,
  })
  .strict()
  .superRefine((row, ctx) => {
    const needsRevision = row.decision === 'accepted' || row.decision === 'reversed';
    if (needsRevision && row.publishedRevision === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['publishedRevision'],
        message: 'Accepted and reversed decisions require publishedRevision.',
      });
    }
    if (!needsRevision && row.publishedRevision !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['publishedRevision'],
        message: 'Rejected and deferred decisions must have null publishedRevision.',
      });
    }
  });
export type NotebookDecisionRecord = z.infer<typeof NotebookDecisionRecordSchema>;

/** One forget (User Memory) or mask (Workspace/Server) row in `notebook_suppressions`. */
export const NotebookSuppressionRecordSchema = z
  .object({
    suppressionId: z.string().regex(entityIdPattern('ks')),
    knowledgeBaseId: KnowledgeBaseIdSchema,
    pageId: z.string().min(1),
    kind: z.enum(['forget', 'mask']),
    lastRevision: KnowledgeNotebookRevisionSchema,
    pageDigest: sha256DigestSchema,
    sourceReferences: z.array(z.string().min(1)),
    actorId: UserIdSchema,
    requestId: RequestIdSchema,
    reason: z.string().min(1).max(2048).nullable(),
    createdAt: TimestampSchema,
    liftedAt: TimestampSchema.nullable(),
    liftedBy: UserIdSchema.nullable(),
    liftedRequestId: RequestIdSchema.nullable(),
  })
  .strict();
export type NotebookSuppressionRecord = z.infer<typeof NotebookSuppressionRecordSchema>;

export type NotebookProposalStatus = 'pending' | 'deferred' | 'accepted' | 'rejected' | 'reversed';

/** Assembled Proposal state from `notebook_proposals` and `notebook_decisions`. */
export interface NotebookProposalState {
  readonly proposalId: string;
  readonly knowledgeBaseId: string;
  readonly kind: 'edit' | 'forget';
  readonly versions: readonly NotebookProposalVersionRecord[];
  readonly latestVersion: NotebookProposalVersionRecord;
  readonly decisions: readonly NotebookDecisionRecord[];
  readonly status: NotebookProposalStatus;
}

/** Computes the current Proposal status from its ordered append-only decisions. */
export function deriveProposalStatus(
  decisions: readonly NotebookDecisionRecord[]
): NotebookProposalStatus {
  if (decisions.some((entry) => entry.decision === 'reversed')) return 'reversed';
  const terminal = decisions.find(
    (entry) => entry.decision === 'accepted' || entry.decision === 'rejected'
  );
  if (terminal) return terminal.decision as 'accepted' | 'rejected';
  if (decisions.some((entry) => entry.decision === 'deferred')) return 'deferred';
  return 'pending';
}

const { status: _proposalStatus, ...knowledgeProposalRecordShape } =
  KnowledgeManagerDraftedProposalSchema.shape;

/** Projected Knowledge Proposal shape for current wire responses. */
export const KnowledgeProposalRecordSchema = z
  .object(knowledgeProposalRecordShape)
  .extend({
    id: proposalIdSchema,
    producer: ActorRefReaderSchema,
  })
  .strip()
  .refine(
    validKnowledgeProposalShape,
    'Knowledge Proposal must contain exactly one complete candidate shape.'
  );
export type KnowledgeProposalRecord = z.infer<typeof KnowledgeProposalRecordSchema>;

/** Projected Review shape for current wire responses. */
export const KnowledgeProposalReviewRecordSchema = KnowledgeProposalReviewSchema.safeExtend({
  reviewId: z.string().regex(entityIdPattern('kr')),
  actor: ActorRefReaderSchema,
}).strip();
export type KnowledgeProposalReviewRecord = z.infer<typeof KnowledgeProposalReviewRecordSchema>;

/**
 * Deterministic Proposal identity for version 1, hashing full `ActorRef` so two people whose
 * Knowledge Managers reuse one `requestId` never collide (Format Committee Point 4 / K6).
 */
export function knowledgeProposalId(
  ownerScope: KnowledgeOwnerScope,
  knowledgeBaseId: string,
  actor: ActorRef,
  requestId: string
): string {
  return `kp_${sha256CanonicalJson({ ownerScope, knowledgeBaseId, actor, requestId })}`;
}

/**
 * Deterministic decision/reversal identity including `command` so deciding and reversing with
 * the same `requestId` never collide (Format Committee Point 5).
 */
export function notebookDecisionId(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly command: 'decide' | 'reverse';
  readonly proposalId: string;
  readonly actorId: string;
  readonly requestId: string;
}): string {
  return deriveEntityId('kr', input);
}

function deriveUuidv7Id(prefix: string, input: unknown): string {
  const digest = sha256CanonicalJson(input);
  const bytes = Buffer.from(digest.slice(0, 32), 'hex');
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${prefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Deterministic suppression identity (`ks_...`) used as Audit `resource` so no page name leaks. */
export function notebookSuppressionId(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
  readonly pageId: string;
  readonly actorId: string;
  readonly requestId: string;
}): string {
  return deriveUuidv7Id('ks', { kind: 'notebook-suppression-id/v1', ...input });
}

/**
 * Deterministic Audit event ID hashing full `ActorRef`, action, resource, and requestId
 * (Format Committee Point 4 & `28e5fe96` point 2).
 */
export function notebookAuditEventId(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly action: string;
  readonly resource: string;
  readonly actor: ActorRef;
  readonly requestId: string;
}): string {
  return deriveEntityId('aud', input);
}

/**
 * Interim deterministic digest of one Proposal version for current API wire responses until
 * Node 3C removes `proposalDigest` from `packages/app-api-schemas`. Never stored in SQL or files.
 */
export function proposalVersionDigest(input: {
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly baseRevision: string;
  readonly proposedRevision: string;
}): string {
  return `sha256:${sha256CanonicalJson(input)}`;
}

/** Derives a deterministic Knowledge Source entity ID for idempotent source registration. */
export function deriveKnowledgeSourceId(scopeKey: string, requestId: string): string {
  return KnowledgeSourceIdSchema.parse(
    deriveUuidv7Id('ks', {
      kind: 'knowledge-source-id/v1',
      ownerScope: { kind: 'workspace', workspaceId: scopeKey },
      requestId,
    })
  );
}
