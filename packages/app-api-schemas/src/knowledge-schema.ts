import { KnowledgeNotebookRevisionSchema, WorkspaceIdSchema } from '@openkit/protocol';
import {
  type KnowledgeSchemaReviewReport,
  KnowledgeSchemaReviewReportSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

/** Observed Workspace coverage grants no migration or activation authority. */
export const PreviewKnowledgeSchemaResponseSchema = KnowledgeSchemaReviewReportSchema;

/** Observed, non-authorizing Knowledge schema inspection output. */
export type PreviewKnowledgeSchemaResponse = KnowledgeSchemaReviewReport;

/** The original native command selects the canonical reviewed report; Notebook bytes stay pinned. */
export const ApplyKnowledgeSchemaResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    notebookRevision: KnowledgeNotebookRevisionSchema,
    baseSchemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    candidateSchemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    reportDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();

export type ApplyKnowledgeSchemaResponse = z.infer<typeof ApplyKnowledgeSchemaResponseSchema>;
