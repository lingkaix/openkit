import {
  ActorRefSchema,
  KnowledgeBaseIdSchema,
  KnowledgeNotebookRevisionSchema,
  KnowledgeServerOwnerScopeSchema,
} from '@openkit/protocol';
import { KnowledgeProposalReviewSchema } from '@openkit/protocol/retained';
import { z } from 'zod';

/*
 * The stored records of Server Knowledge, in the Core database. A reader ignores members that it does
 * not know, and refuses a feature that it is required to know.
 */

/** The owner of everything in the server notebook. */
export const SERVER_SCOPE = { kind: 'server' } as const;

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** The published revision of the server notebook. */
export interface ServerKnowledgeHead {
  readonly knowledgeBaseId: string;
  readonly notebookCommit: string;
  /** The Scope Schema file that belongs to the notebook. */
  readonly scopeSchemaDigest: string;
}

/** One edit of the notebook that waits for a person. Its text is in the candidate commit. */
export const ServerKnowledgeProposalRecordSchema = z.object({
  proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/),
  knowledgeBaseId: KnowledgeBaseIdSchema,
  baseRevision: KnowledgeNotebookRevisionSchema,
  candidateRevision: KnowledgeNotebookRevisionSchema,
  changedPageIds: z.array(z.string().min(1)).min(1).max(256),
  contentDigest: digest,
  sourceReferences: z.array(z.string().min(1)),
  rationale: z.string().min(1),
  producer: ActorRefSchema,
  /** The request that made the edit. */
  requestId: z.string().min(1),
  requiredFeatures: z.array(z.never()),
});
export type ServerKnowledgeProposalRecord = z.output<typeof ServerKnowledgeProposalRecordSchema>;

const {
  workspaceId: _workspace,
  knowledgePageId: _page,
  ...review
} = KnowledgeProposalReviewSchema.shape;
/** One decision of a person about a Proposal. */
export const ServerKnowledgeReviewRecordSchema = z.object({
  ...review,
  ownerScope: KnowledgeServerOwnerScopeSchema,
  changedPageIds: ServerKnowledgeProposalRecordSchema.shape.changedPageIds,
});
export type ServerKnowledgeReviewRecord = z.output<typeof ServerKnowledgeReviewRecordSchema>;

/** A Proposal with the decisions about it, in their order. */
export interface ServerKnowledgeProposal {
  readonly record: ServerKnowledgeProposalRecord;
  /** The digest of the record exactly as it is stored. A decision names it. */
  readonly digest: string;
  readonly reviews: readonly ServerKnowledgeReviewRecord[];
}
