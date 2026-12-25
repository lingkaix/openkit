import { KnowledgeNotebookRevisionSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { KnowledgeManagerDraftedProposalSchema } from '@openkit/protocol/retained';
import { z } from 'zod';

import { KnowledgeNotebookEditPathSchema } from './knowledge-notebook.js';

/** Maximum exact UTF-16 text per version in one Proposal preview response. */
export const KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS = 4096;
/** Strict serialized UTF-8 response bound, including inventory and identity metadata. */
export const KNOWLEDGE_PROPOSAL_PREVIEW_RESPONSE_BYTES = 64 * 1024;

/** Addresses one saved Proposal; offset starts at zero and counts Unicode code points in both versions. */
export const ReadKnowledgeProposalRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    proposalId: KnowledgeManagerDraftedProposalSchema.shape.id,
    path: KnowledgeNotebookEditPathSchema.optional(),
    offset: z.number().int().nonnegative().safe().default(0),
  })
  .strict()
  .refine(({ path, offset }) => path !== undefined || offset === 0, 'An offset requires a path.');

/** Previous version coordinates shown alongside a revised Proposal (`A -> B` comparison). */
export const PreviousKnowledgeProposalVersionSchema = z
  .object({
    versionNumber: z.number().int().min(1),
    baseRevision: KnowledgeNotebookRevisionSchema,
    candidateRevision: KnowledgeNotebookRevisionSchema,
  })
  .strict();

/** Every inventory and chunk repeats the immutable version coordinates required by human Review. */
export const ReadKnowledgeProposalResponseSchema = z
  .object({
    proposalId: KnowledgeManagerDraftedProposalSchema.shape.id,
    versionNumber: z.number().int().min(1),
    kind: z.enum(['edit', 'forget']),
    baseRevision: KnowledgeNotebookRevisionSchema,
    candidateRevision: KnowledgeNotebookRevisionSchema,
    previousVersion: PreviousKnowledgeProposalVersionSchema.optional(),
    paths: z.array(KnowledgeNotebookEditPathSchema).min(1).max(256),
    path: KnowledgeNotebookEditPathSchema.optional(),
    previousBase: z.string().max(KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS).nullable().optional(),
    before: z.string().max(KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS).nullable().optional(),
    after: z.string().max(KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS).nullable().optional(),
    nextOffset: z.number().int().positive().safe().nullable().optional(),
  })
  .strict()
  .refine(
    ({ path, paths, previousBase, before, after, nextOffset }) =>
      new Set(paths).size === paths.length &&
      (path === undefined
        ? previousBase === undefined &&
          before === undefined &&
          after === undefined &&
          nextOffset === undefined
        : paths.includes(path) &&
          before !== undefined &&
          after !== undefined &&
          nextOffset !== undefined),
    'A chunk requires an inventoried path, both versions and a completion cursor.'
  )
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).length <
      KNOWLEDGE_PROPOSAL_PREVIEW_RESPONSE_BYTES,
    'Proposal preview exceeds its serialized response bound.'
  );

/** Parsed exact Proposal selector and shared Unicode code-point offset. */
export type ReadKnowledgeProposalRequest = z.infer<typeof ReadKnowledgeProposalRequestSchema>;
/** Bounded exact preview; null versions are absent paths and empty text is past that version's end. */
export type ReadKnowledgeProposalResponse = z.infer<typeof ReadKnowledgeProposalResponseSchema>;
