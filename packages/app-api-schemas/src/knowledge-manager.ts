import {
  KnowledgeContentDigestSchema,
  KnowledgeNotebookRevisionSchema,
  KnowledgeOwnerScopeSchema,
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  RetrievalTraceReferenceSchema,
  TimestampSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  KnowledgeManagerCallerSchema,
  KnowledgeManagerDraftedProposalSchema,
  KnowledgePageReferenceSchema,
  KnowledgeProposalContentDigestSchema,
  KnowledgeProposalPageIdSchema,
  KnowledgeProposalSafeTextSchema,
  KnowledgeProposalSourceReferenceSchema,
  KnowledgeRetrievalCandidateSchema,
  KnowledgeRetrievalExclusionSchema,
  KnowledgeSourceSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

/** Derived representation metadata for one workspace knowledge source. */
export const KnowledgeSourceDerivedRepresentationSchema = z.object({
  id: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  sourceId: KnowledgeSourceIdSchema,
  kind: z.literal('text'),
  path: z.string().min(1),
  materialPath: z.string().min(1),
  contentDigest: z.string().min(1),
  sourceContentDigest: z.string().min(1),
  createdAt: z.string().min(1),
});

/** Response returned after registering one Knowledge Source. */
export const RegisterKnowledgeSourceResponseSchema = z.object({
  source: KnowledgeSourceSchema,
  derivedRepresentations: z.array(KnowledgeSourceDerivedRepresentationSchema),
});

/** Response returned when listing Knowledge Sources. */
export const ListKnowledgeSourcesResponseSchema = z.object({
  items: z.array(KnowledgeSourceSchema),
});

/** Response returned when reading one Knowledge Source. */
export const ReadKnowledgeSourceResponseSchema = z.object({
  source: KnowledgeSourceSchema,
  derivedRepresentations: z.array(KnowledgeSourceDerivedRepresentationSchema),
});

/** Conformance level reached by one file-backed Knowledge Store page. */
export const KnowledgeConformanceSchema = z.enum([
  'invalid',
  'OKF-compatible',
  'OpenKit-profile-valid',
  'scope-schema-valid',
]);

/** Validation error returned for one file-backed Knowledge Store page. */
export const KnowledgeValidationErrorSchema = z.object({
  code: z.string().min(1),
  field: z.string().min(1).optional(),
  message: z.string().min(1),
});

/** Directed Markdown link edge between Knowledge Store concepts. */
export const KnowledgeLinkEdgeSchema = z.object({
  fromId: z.string().min(1),
  target: z.string().min(1),
  toId: z.string().min(1),
  resolved: z.boolean(),
});

/** Derived Knowledge Store Markdown link graph. */
export const KnowledgeLinkGraphSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  rebuiltAt: z.string().min(1),
  edges: z.array(KnowledgeLinkEdgeSchema),
});

/** Validation report for one file-backed Knowledge Store page. */
export const KnowledgeValidationRecordSchema = z.object({
  conceptId: z.string().min(1),
  path: z.string().min(1),
  title: z.string().min(1).optional(),
  conformance: KnowledgeConformanceSchema,
  active: z.boolean(),
  indexed: z.boolean(),
  errors: z.array(KnowledgeValidationErrorSchema),
});

/** Derived Knowledge Store validation report. */
export const KnowledgeValidationIndexSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  rebuiltAt: z.string().min(1),
  records: z.array(KnowledgeValidationRecordSchema),
});

/** Source-reference classification in the derived Knowledge Store index. */
export const KnowledgeSourceReferenceKindSchema = z.enum([
  'registered-source',
  'workspace-knowledge',
  'external-reference',
]);

/** Source reference declared by one file-backed Knowledge Store page. */
export const KnowledgeSourceReferenceSchema = z.object({
  conceptId: z.string().min(1),
  path: z.string().min(1),
  reference: z.string().min(1),
  kind: KnowledgeSourceReferenceKindSchema,
  targetId: z.string().min(1).nullable(),
  resolved: z.boolean(),
});

/** Derived Knowledge Store source-reference index. */
export const KnowledgeSourceReferenceIndexSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  rebuiltAt: z.string().min(1),
  references: z.array(KnowledgeSourceReferenceSchema),
});

/** Response returned when reading Knowledge Store derived indexes. */
export const KnowledgeDerivedIndexesResponseSchema = z.object({
  linkGraph: KnowledgeLinkGraphSchema,
  validation: KnowledgeValidationIndexSchema,
  sourceReferences: KnowledgeSourceReferenceIndexSchema,
});

/** Request body for one bounded Knowledge Manager answer operation. */
export const KnowledgeManagerAnswerRequestSchema = z
  .object({
    query: z.string().min(1),
    limit: z.number().int().positive().max(10).optional(),
  })
  .strict();

/** Exact page observation and registered Source pins returned by one Knowledge Manager answer. */
export const KnowledgeManagerAnswerCitationSchema = z.object({
  reference: KnowledgePageReferenceSchema,
  revision: z.string().min(1),
  contentDigest: KnowledgeContentDigestSchema,
  observedAt: TimestampSchema,
  sourceCitations: z.array(
    z.object({
      ownerScope: KnowledgeOwnerScopeSchema,
      sourceId: KnowledgeSourceIdSchema,
      contentDigest: KnowledgeContentDigestSchema,
    })
  ),
  title: z.string().min(1),
  excerpt: z.string().min(1),
});

/** Response returned by one bounded Knowledge Manager answer operation. */
export const KnowledgeManagerAnswerResponseSchema = z.object({
  operationId: z.string().min(1),
  operation: z.literal('answer'),
  workspaceId: WorkspaceIdSchema,
  caller: KnowledgeManagerCallerSchema,
  retrievalTraceRef: RetrievalTraceReferenceSchema.optional(),
  query: z.string().min(1),
  outcome: z.enum(['answered', 'insufficient-evidence']),
  answer: z.string().min(1),
  citations: z.array(KnowledgeManagerAnswerCitationSchema),
  confidence: z.number().min(0).max(1).optional(),
  uncertainty: z.string().min(1).nullable(),
});

/** Request body for one bounded Knowledge Manager context-material operation. */
export const KnowledgeManagerPrepareContextRequestSchema = z
  .object({
    query: z.string().min(1),
    limit: z.number().int().positive().max(10).optional(),
  })
  .strict();

/** Response returned by one bounded Knowledge Manager context-material operation. */
export const KnowledgeManagerPrepareContextResponseSchema = z
  .object({
    operationId: z.string().min(1),
    operation: z.literal('prepare-context-material'),
    workspaceId: WorkspaceIdSchema,
    caller: KnowledgeManagerCallerSchema,
    retrievalTraceRef: RetrievalTraceReferenceSchema.optional(),
    outcome: z.enum(['prepared', 'insufficient-evidence']),
    selected: z.array(KnowledgeRetrievalCandidateSchema),
    excluded: z.array(KnowledgeRetrievalExclusionSchema),
  })
  .strict();

/** Request body for one governed Knowledge Manager proposal draft operation. */
export const KnowledgeManagerDraftProposalRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    proposalId: z
      .string()
      .regex(/^kp_[a-f0-9]{64}$/)
      .optional(),
    baseRevision: KnowledgeNotebookRevisionSchema,
    knowledgePageId: KnowledgeProposalPageIdSchema,
    canonicalPageBytes: KnowledgeProposalSafeTextSchema,
    contentDigest: KnowledgeProposalContentDigestSchema,
    sourceReferences: z
      .array(KnowledgeProposalSourceReferenceSchema)
      .min(1)
      .superRefine((references, context) => {
        if (
          references.some((reference, index) => index > 0 && references[index - 1]! >= reference)
        ) {
          context.addIssue({
            code: 'custom',
            message: 'Knowledge Proposal source references must be bytewise sorted and unique.',
          });
        }
      }),
    rationale: KnowledgeProposalSafeTextSchema,
    confidence: z.number().min(0).max(1),
  })
  .strict();

/** Deterministic validation result for one Knowledge Manager proposal draft. */
export const KnowledgeManagerProposalValidationSchema = z
  .object({
    conformance: z.literal('scope-schema-valid'),
    generatedFromCompletedWorkHistory: z.boolean(),
  })
  .strict();

/** Response returned by one governed Knowledge Manager proposal draft operation. */
export const KnowledgeManagerDraftProposalResponseSchema = z
  .object({
    operationId: z.string().min(1),
    operation: z.literal('draft-proposal'),
    workspaceId: WorkspaceIdSchema,
    caller: KnowledgeManagerCallerSchema,
    proposal: KnowledgeManagerDraftedProposalSchema,
    validation: KnowledgeManagerProposalValidationSchema,
  })
  .strict();

/** Request body for one bounded Knowledge Manager repair suggestion operation. */
export const KnowledgeManagerSuggestRepairRequestSchema = z
  .object({
    limit: z.number().int().positive().max(20).default(10),
  })
  .strict();

/** Repair suggestion returned by Knowledge Manager without applying changes. */
export const KnowledgeManagerRepairSuggestionSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('duplicate-title'),
  title: z.string().min(1),
  detail: z.string().min(1),
  affectedKnowledgeEntryIds: z.array(z.string().min(1)).min(2),
  autoApplicable: z.literal(false),
  reviewRequired: z.literal(true),
});

/** Response returned by one bounded Knowledge Manager repair suggestion operation. */
export const KnowledgeManagerSuggestRepairResponseSchema = z.object({
  operationId: z.string().min(1),
  operation: z.literal('suggest-repair'),
  workspaceId: WorkspaceIdSchema,
  caller: KnowledgeManagerCallerSchema,
  outcome: z.enum(['suggested', 'healthy']),
  suggestions: z.array(KnowledgeManagerRepairSuggestionSchema),
});

/** Request body for one bounded Knowledge Manager health-check operation. */
export const KnowledgeManagerHealthCheckRequestSchema = z
  .object({
    limit: z.number().int().positive().max(20).default(10),
  })
  .strict();

/** Individual check returned by one Knowledge Manager health report. */
export const KnowledgeManagerHealthCheckItemSchema = z.object({
  code: z.enum(['knowledge-present', 'repair-suggestions']),
  status: z.enum(['pass', 'warn']),
  detail: z.string().min(1),
});

/** Response returned by one bounded Knowledge Manager health-check operation. */
export const KnowledgeManagerHealthCheckResponseSchema = z.object({
  operationId: z.string().min(1),
  operation: z.literal('health-check'),
  workspaceId: WorkspaceIdSchema,
  caller: KnowledgeManagerCallerSchema,
  outcome: z.enum(['healthy', 'needs-attention']),
  summary: z.string().min(1),
  checks: z.array(KnowledgeManagerHealthCheckItemSchema),
  repairSuggestions: z.array(KnowledgeManagerRepairSuggestionSchema),
});

/** Request body for one bounded Knowledge Manager answer operation. */
export type KnowledgeManagerAnswerRequest = z.infer<typeof KnowledgeManagerAnswerRequestSchema>;
/** Response returned by one bounded Knowledge Manager answer operation. */
export type KnowledgeManagerAnswerResponse = z.infer<typeof KnowledgeManagerAnswerResponseSchema>;
/** Request body for one bounded Knowledge Manager context-material operation. */
export type KnowledgeManagerPrepareContextRequest = z.infer<
  typeof KnowledgeManagerPrepareContextRequestSchema
>;
/** Response returned by one bounded Knowledge Manager context-material operation. */
export type KnowledgeManagerPrepareContextResponse = z.infer<
  typeof KnowledgeManagerPrepareContextResponseSchema
>;
/** Request body for one governed Knowledge Manager proposal draft operation. */
export type KnowledgeManagerDraftProposalRequest = z.infer<
  typeof KnowledgeManagerDraftProposalRequestSchema
>;
/** Response returned by one governed Knowledge Manager proposal draft operation. */
export type KnowledgeManagerDraftProposalResponse = z.infer<
  typeof KnowledgeManagerDraftProposalResponseSchema
>;
/** Request body for one bounded Knowledge Manager repair suggestion operation. */
export type KnowledgeManagerSuggestRepairRequest = z.infer<
  typeof KnowledgeManagerSuggestRepairRequestSchema
>;
/** Response returned by one bounded Knowledge Manager repair suggestion operation. */
export type KnowledgeManagerSuggestRepairResponse = z.infer<
  typeof KnowledgeManagerSuggestRepairResponseSchema
>;
/** Request body for one bounded Knowledge Manager health-check operation. */
export type KnowledgeManagerHealthCheckRequest = z.infer<
  typeof KnowledgeManagerHealthCheckRequestSchema
>;
/** Response returned by one bounded Knowledge Manager health-check operation. */
export type KnowledgeManagerHealthCheckResponse = z.infer<
  typeof KnowledgeManagerHealthCheckResponseSchema
>;
/** Derived representation metadata for one workspace knowledge source. */
export type KnowledgeSourceDerivedRepresentation = z.infer<
  typeof KnowledgeSourceDerivedRepresentationSchema
>;
/** Response returned after registering one Knowledge Source. */
export type RegisterKnowledgeSourceResponse = z.infer<typeof RegisterKnowledgeSourceResponseSchema>;
/** Response returned when listing Knowledge Sources. */
export type ListKnowledgeSourcesResponse = z.infer<typeof ListKnowledgeSourcesResponseSchema>;
/** Response returned when reading one Knowledge Source. */
export type ReadKnowledgeSourceResponse = z.infer<typeof ReadKnowledgeSourceResponseSchema>;
/** Conformance level reached by one file-backed Knowledge Store page. */
export type KnowledgeConformance = z.infer<typeof KnowledgeConformanceSchema>;
/** Validation error returned for one file-backed Knowledge Store page. */
export type KnowledgeValidationError = z.infer<typeof KnowledgeValidationErrorSchema>;
/** Directed Markdown link edge between Knowledge Store concepts. */
export type KnowledgeLinkEdge = z.infer<typeof KnowledgeLinkEdgeSchema>;
/** Derived Knowledge Store Markdown link graph. */
export type KnowledgeLinkGraph = z.infer<typeof KnowledgeLinkGraphSchema>;
/** Validation report for one file-backed Knowledge Store page. */
export type KnowledgeValidationRecord = z.infer<typeof KnowledgeValidationRecordSchema>;
/** Derived Knowledge Store validation report. */
export type KnowledgeValidationIndex = z.infer<typeof KnowledgeValidationIndexSchema>;
/** Source-reference classification in the derived Knowledge Store index. */
export type KnowledgeSourceReferenceKind = z.infer<typeof KnowledgeSourceReferenceKindSchema>;
/** Source reference declared by one file-backed Knowledge Store page. */
export type KnowledgeSourceReference = z.infer<typeof KnowledgeSourceReferenceSchema>;
/** Derived Knowledge Store source-reference index. */
export type KnowledgeSourceReferenceIndex = z.infer<typeof KnowledgeSourceReferenceIndexSchema>;
/** Response returned when reading Knowledge Store derived indexes. */
export type KnowledgeDerivedIndexesResponse = z.infer<typeof KnowledgeDerivedIndexesResponseSchema>;
