import {
  entityIdPattern,
  KnowledgeBaseIdSchema,
  KnowledgeNotebookRevisionSchema,
  KnowledgeServerOwnerScopeSchema,
  RequestIdSchema,
  TimestampSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { KnowledgePageObjectIdSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { CascadeConfirmationDigestSchema } from './cascade.js';
import { KnowledgeNotebookPageIdSchema } from './knowledge-notebook.js';

/** Closed conflict cause carried in `409 conflict` details for Knowledge notebook operations. */
export const KnowledgeConflictReasonSchema = z.enum([
  'changed_page_conflict',
  'head_check_failed',
  'suppressed_page_conflict',
]);

/** Structured `details` payload returned on `409 conflict` for Knowledge suppression/edit conflicts. */
export const KnowledgeConflictDetailsSchema = z
  .object({
    reason: KnowledgeConflictReasonSchema,
    pageIds: z.array(KnowledgeNotebookPageIdSchema).min(1).optional(),
  })
  .strict();

/** Administrator-visible mask record without page text, title, or source fingerprints. */
export const NotebookMaskRecordSchema = z
  .object({
    suppressionId: z.string().regex(entityIdPattern('ksup')),
    knowledgeBaseId: KnowledgeBaseIdSchema,
    pageId: KnowledgePageObjectIdSchema,
    lastRevision: KnowledgeNotebookRevisionSchema,
    reason: z.string().min(1).max(2048),
    actorId: UserIdSchema,
    requestId: RequestIdSchema,
    createdAt: TimestampSchema,
    liftedAt: TimestampSchema.nullable(),
    liftedBy: UserIdSchema.nullable(),
    liftedRequestId: RequestIdSchema.nullable(),
  })
  .strict();

/** Affected references reported in `409 cascade_confirmation_required` before forget or mask. */
export const SuppressionAffectedSchema = z
  .object({
    citingPageIds: z.array(KnowledgePageObjectIdSchema),
    overviewEntriesRemoved: z.number().int().nonnegative(),
    logEntriesRemoved: z.number().int().nonnegative(),
  })
  .strict();

/** Structured `details` payload returned on `409 cascade_confirmation_required` for forget/mask. */
export const SuppressionConfirmationDetailsSchema = z
  .object({
    action: z.enum(['memory.forget', 'knowledge.notebook.mask', 'knowledge.server.mask']),
    affected: SuppressionAffectedSchema,
    notice: z.string().min(1),
    confirmationDigest: CascadeConfirmationDigestSchema,
  })
  .strict();

/** Mask one Workspace or Server Knowledge page; omits `confirmationDigest` on the first preview call. */
export const MaskNotebookPageRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    pageId: KnowledgePageObjectIdSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    reason: z.string().trim().min(1).max(2048),
    confirmationDigest: CascadeConfirmationDigestSchema.optional(),
  })
  .strict();

/** Completed Workspace Knowledge page mask publication and active mask record. */
export const MaskWorkspaceNotebookPageResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    notebookRevision: KnowledgeNotebookRevisionSchema,
    mask: NotebookMaskRecordSchema,
  })
  .strict();

/** Completed Server Knowledge page mask publication and active mask record. */
export const MaskServerNotebookPageResponseSchema = z
  .object({
    notebookRevision: KnowledgeNotebookRevisionSchema,
    mask: NotebookMaskRecordSchema,
  })
  .strict();

/** Lift one or more active masks atomically without rewriting Git history. */
export const UnmaskNotebookPagesRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    pageIds: z
      .array(KnowledgePageObjectIdSchema)
      .min(1)
      .max(256)
      .refine((ids) => new Set(ids).size === ids.length, 'Page IDs must be unique.'),
  })
  .strict();

/** Lifted Workspace Knowledge masks with each page's `lastRevision` for optional restore. */
export const UnmaskWorkspaceNotebookPagesResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    lifted: z.array(NotebookMaskRecordSchema),
  })
  .strict();

/** Lifted Server Knowledge masks with each page's `lastRevision` for optional restore. */
export const UnmaskServerNotebookPagesResponseSchema = z
  .object({
    lifted: z.array(NotebookMaskRecordSchema),
  })
  .strict();

/** Administrator query for active (or all) masks in one notebook without exposing page content. */
export const ListNotebookMasksRequestSchema = z
  .object({
    includeLifted: z.boolean().optional(),
    limit: z.number().int().positive().max(200).optional(),
    cursor: z.string().min(1).optional(),
  })
  .strict();

/** Workspace Knowledge masks visible to current deployment administrators. */
export const ListWorkspaceNotebookMasksResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    masks: z.array(NotebookMaskRecordSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

/** Server Knowledge masks visible to current deployment administrators. */
export const ListServerNotebookMasksResponseSchema = z
  .object({
    masks: z.array(NotebookMaskRecordSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

/** Server Knowledge page restoration publication receipt. */
export const RestoreServerKnowledgeNotebookResponseSchema = z
  .object({
    outcome: z.literal('published'),
    ownerScope: KnowledgeServerOwnerScopeSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    notebookRevision: KnowledgeNotebookRevisionSchema,
    changedPageIds: z.array(KnowledgeNotebookPageIdSchema).max(256),
    receiptRef: z
      .object({
        operation: z.literal('knowledge.notebook.restore'),
        requestId: RequestIdSchema,
        ownerScope: KnowledgeServerOwnerScopeSchema,
      })
      .strict(),
  })
  .strict();

export type KnowledgeConflictReason = z.infer<typeof KnowledgeConflictReasonSchema>;
export type KnowledgeConflictDetails = z.infer<typeof KnowledgeConflictDetailsSchema>;
export type NotebookMaskRecord = z.infer<typeof NotebookMaskRecordSchema>;
export type SuppressionAffected = z.infer<typeof SuppressionAffectedSchema>;
export type SuppressionConfirmationDetails = z.infer<typeof SuppressionConfirmationDetailsSchema>;
export type MaskNotebookPageRequest = z.infer<typeof MaskNotebookPageRequestSchema>;
export type MaskWorkspaceNotebookPageResponse = z.infer<
  typeof MaskWorkspaceNotebookPageResponseSchema
>;
export type MaskServerNotebookPageResponse = z.infer<typeof MaskServerNotebookPageResponseSchema>;
export type UnmaskNotebookPagesRequest = z.infer<typeof UnmaskNotebookPagesRequestSchema>;
export type UnmaskWorkspaceNotebookPagesResponse = z.infer<
  typeof UnmaskWorkspaceNotebookPagesResponseSchema
>;
export type UnmaskServerNotebookPagesResponse = z.infer<
  typeof UnmaskServerNotebookPagesResponseSchema
>;
export type ListNotebookMasksRequest = z.infer<typeof ListNotebookMasksRequestSchema>;
export type ListWorkspaceNotebookMasksResponse = z.infer<
  typeof ListWorkspaceNotebookMasksResponseSchema
>;
export type ListServerNotebookMasksResponse = z.infer<typeof ListServerNotebookMasksResponseSchema>;
export type RestoreServerKnowledgeNotebookResponse = z.infer<
  typeof RestoreServerKnowledgeNotebookResponseSchema
>;
