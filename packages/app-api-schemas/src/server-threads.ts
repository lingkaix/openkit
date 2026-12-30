import {
  KnowledgeMaintenanceOutcomeSchema,
  KnowledgeNotebookRevisionSchema,
  KnowledgeServerOwnerScopeSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  TurnSchema,
} from '@openkit/protocol';
import {
  KnowledgeManagerDraftedProposalSchema,
  KnowledgeProposalReviewSchema,
  validKnowledgeProposalShape,
} from '@openkit/protocol/retained';
import { z } from 'zod';

import { KnowledgeMaintainRequestSchema, KnowledgeTellRequestSchema } from './knowledge-agent.js';
import { RestoreKnowledgeNotebookRequestSchema } from './knowledge-notebook-history.js';
import {
  ReadKnowledgeProposalRequestSchema,
  ReadKnowledgeProposalResponseSchema,
} from './knowledge-proposal-preview.js';
import {
  ListNotebookMasksRequestSchema,
  ListServerNotebookMasksResponseSchema,
  MaskNotebookPageRequestSchema,
  MaskServerNotebookPageResponseSchema,
  RestoreServerKnowledgeNotebookResponseSchema,
  UnmaskNotebookPagesRequestSchema,
  UnmaskServerNotebookPagesResponseSchema,
} from './knowledge-suppressions.js';
import { defineApiOperations } from './operation-contract.js';
import { ProductThreadSchema } from './thread-projection.js';

/** Server ownership comes from current administration admission, never a Workspace selector. */
export const ServerKnowledgeMaintainRequestSchema = KnowledgeMaintainRequestSchema.omit({
  workspaceId: true,
});
/** Explicit information supplied to the Server notebook; Workers retain their Workspace-only entry. */
export const ServerKnowledgeTellRequestSchema = KnowledgeTellRequestSchema.omit({
  workspaceId: true,
});
/** General Server Thread history retains the same Turn and Item families without a Workspace anchor. */
export const ReadServerThreadRequestSchema = z.object({ threadId: ThreadIdSchema }).strict();
export const ReadServerThreadResponseSchema = z
  .object({ thread: ProductThreadSchema, turns: z.array(TurnSchema) })
  .strict()
  .refine(
    ({ thread, turns }) =>
      thread.owner.kind === 'server' && turns.every((turn) => turn.owner.kind === 'server'),
    'Server history requires Server-owned records.'
  );
export const ListServerThreadsResponseSchema = z
  .object({ items: z.array(ProductThreadSchema) })
  .strict()
  .refine(
    ({ items }) => items.every((thread) => thread.owner.kind === 'server'),
    'Server history requires Server-owned records.'
  );
export const InterruptServerTurnRequestSchema = z.object({ turnId: TurnIdSchema }).strict();
export const InterruptServerTurnResponseSchema = z
  .object({ turnId: TurnIdSchema, interrupted: z.boolean() })
  .strict();

/** Existing Knowledge Proposal core with its Server owner replacing the Workspace selector. */
const { workspaceId: _proposalWorkspace, ...proposalShape } =
  KnowledgeManagerDraftedProposalSchema.shape;
export const ServerKnowledgeProposalSchema = z
  .object({ ...proposalShape, ownerScope: KnowledgeServerOwnerScopeSchema })
  .strict()
  .refine(validKnowledgeProposalShape, 'A Proposal requires one complete candidate.');
/** Existing human Review core for the same exact Server candidate. */
const { workspaceId: _reviewWorkspace, ...reviewShape } = KnowledgeProposalReviewSchema.shape;
export const ServerKnowledgeReviewSchema = z
  .object({ ...reviewShape, ownerScope: KnowledgeServerOwnerScopeSchema })
  .strict()
  .refine(
    (value) => (value.knowledgePageId !== undefined) !== (value.changedPageIds !== undefined),
    'A Review requires one complete candidate.'
  );
const { workspaceId: _previewWorkspace, ...previewShape } =
  ReadKnowledgeProposalRequestSchema.shape;
export const ReadServerKnowledgeProposalRequestSchema = z
  .object({ ...previewShape, proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/) })
  .strict()
  .refine(({ path, offset }) => path !== undefined || offset === 0, 'An offset requires a path.');
export const ReadServerKnowledgeProposalResponseSchema = ReadKnowledgeProposalResponseSchema;
export const DecideServerKnowledgeProposalRequestSchema = z
  .object({
    proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/),
    requestId: RequestIdSchema,
    candidateRevision: KnowledgeNotebookRevisionSchema,
    decision: z.enum(['accepted', 'rejected', 'deferred']),
  })
  .strict();
export const DecideServerKnowledgeProposalResponseSchema = z
  .object({
    review: ServerKnowledgeReviewSchema,
    notebookRevision: KnowledgeNotebookRevisionSchema.nullable(),
  })
  .strict();

/** Only current Server administration credentials can enter these native operations. */
const credentials = ['local-user', 'user-session', 'deployment-administrator'] as const;
const target = { kind: 'server' } as const;
const common = {
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials,
  target,
} as const;
/** Additive entries in the existing operation catalog; no tool aliases or separate registry. */
export const SERVER_THREAD_OPERATION_DEFINITIONS = defineApiOperations({
  'knowledge.server.maintain': {
    stability: 'settled',
    ...common,
    description: 'Request one bounded Server Knowledge maintenance run.',
    inputSchema: ServerKnowledgeMaintainRequestSchema,
    outputSchema: KnowledgeMaintenanceOutcomeSchema,
  },
  'knowledge.server.tell': {
    stability: 'settled',
    ...common,
    description: 'Give explicit information to the Server Knowledge Manager.',
    inputSchema: ServerKnowledgeTellRequestSchema,
    outputSchema: KnowledgeMaintenanceOutcomeSchema,
  },
  'thread.server.list': {
    stability: 'settled',
    ...common,
    description: 'List Server-owned work visible to current Server administrators.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListServerThreadsResponseSchema,
  },
  'thread.server.read': {
    stability: 'settled',
    ...common,
    description: 'Read one Server-owned Thread and its retained work.',
    inputSchema: ReadServerThreadRequestSchema,
    outputSchema: ReadServerThreadResponseSchema,
  },
  'turn.server.interrupt': {
    stability: 'settled',
    ...common,
    description: 'Stop one active Server Knowledge Manager Turn.',
    inputSchema: InterruptServerTurnRequestSchema,
    outputSchema: InterruptServerTurnResponseSchema,
  },
  'knowledge.server.proposal.read': {
    stability: 'settled',
    ...common,
    description: 'Read the exact Server notebook candidate and its review diff.',
    inputSchema: ReadServerKnowledgeProposalRequestSchema,
    outputSchema: ReadServerKnowledgeProposalResponseSchema,
  },
  'knowledge.server.proposal.decide': {
    stability: 'settled',
    ...common,
    description: 'Review the exact fixed-base Server notebook candidate.',
    inputSchema: DecideServerKnowledgeProposalRequestSchema,
    outputSchema: DecideServerKnowledgeProposalResponseSchema,
  },
  'knowledge.server.mask': {
    stability: 'release-coupled',
    ...common,
    description:
      'Mask one Server Knowledge page for administrators after confirming its references and quoted-text notice.',
    inputSchema: MaskNotebookPageRequestSchema,
    outputSchema: MaskServerNotebookPageResponseSchema,
  },
  'knowledge.server.unmask': {
    stability: 'release-coupled',
    ...common,
    description:
      'Lift one or more active Server Knowledge masks without rewriting notebook history.',
    inputSchema: UnmaskNotebookPagesRequestSchema,
    outputSchema: UnmaskServerNotebookPagesResponseSchema,
  },
  'knowledge.server.masks': {
    stability: 'release-coupled',
    ...common,
    description:
      'List active or lifted Server Knowledge masks for administrators without disclosing page text.',
    inputSchema: ListNotebookMasksRequestSchema,
    outputSchema: ListServerNotebookMasksResponseSchema,
  },
  'knowledge.server.restore': {
    stability: 'release-coupled',
    ...common,
    description:
      'Restore selected historical Server Knowledge pages through a new fixed-base publication.',
    inputSchema: RestoreKnowledgeNotebookRequestSchema,
    outputSchema: RestoreServerKnowledgeNotebookResponseSchema,
  },
});
