import { z } from 'zod';
import { ContentReferenceSchema } from '../common/content-reference.js';
import {
  ItemIdSchema,
  KnowledgeReviewIdSchema,
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import {
  PageReferenceSchema,
  parseReferenceUri,
  RetrievalTraceIdSchema,
  RetrievalTraceReferenceSchema,
} from '../common/object-reference.js';
import { TimestampSchema } from '../common/timestamps.js';
import { ActorRefSchema } from './actor.js';
import {
  KnowledgeNotebookRevisionSchema,
  KnowledgeOwnerScopeSchema,
  RetainedKnowledgeNotebookRevisionSchema,
} from './knowledge-notebook.js';

const sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const obviousKnowledgeProposalHostPathPattern =
  /(?:^|[\s"'`(])(?:\/(?:Users|home)\/\S+|~\/\S+|[A-Za-z]:[\\/]\S+|\\\\[^\\\s]+\\[^\\\s]+(?:\\\S*)?)/;

function containsObviousKnowledgeProposalHostPath(value: string): boolean {
  return obviousKnowledgeProposalHostPathPattern.test(value);
}

/** Non-empty ordinary proposal text excluding supported local-home path shapes. */
export const KnowledgeProposalSafeTextSchema = z
  .string()
  .min(1)
  .refine((value) => !containsObviousKnowledgeProposalHostPath(value), {
    message: 'Knowledge Proposal text must not expose an absolute host path.',
  });

/** Server-assigned semantic owner of one Knowledge Manager invocation path. */
export const KnowledgeManagerCallerSchema = z.enum(['assistant', 'task-mode', 'app-api']);

/** Workspace knowledge source material category. */
export const KnowledgeSourceKindSchema = z.enum([
  'upload',
  'url',
  'document',
  'transcript',
  'code',
]);

/** Registered workspace knowledge source identity. */
export const KnowledgeSourceSchema = z.object({
  id: KnowledgeSourceIdSchema,
  workspaceId: WorkspaceIdSchema,
  kind: KnowledgeSourceKindSchema,
  title: z.string().min(1),
  uri: z.string().min(1).nullable(),
  contentDigest: z.string().min(1),
  originatingThreadId: ThreadIdSchema.nullable(),
  originatingTurnId: TurnIdSchema.nullable(),
  originatingFileId: z.string().min(1).nullable(),
  capturedAt: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

/** Request body for explicit Knowledge Source registration. */
export const RegisterKnowledgeSourceRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    kind: KnowledgeSourceKindSchema,
    title: z.string().min(1),
    content: z.string().min(1),
    uri: z.string().min(1).optional(),
    originatingThreadId: ThreadIdSchema.optional(),
    originatingTurnId: TurnIdSchema.optional(),
    originatingFileId: z.string().min(1).optional(),
  })
  .strict();

/** Safe stable notebook page selector; shared by retrieval and proposal boundaries. */
export const KnowledgePageObjectIdSchema = z
  .string()
  .max(240)
  .regex(/^(?!(?:.*\/)?(?:index|log)$)[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63})*$/)
  .refine((value) => !value.endsWith('.md') && new TextEncoder().encode(value).length <= 240);

/** Exact page identity admitted by the Knowledge owner. */
export const KnowledgePageReferenceSchema = PageReferenceSchema.safeExtend({
  objectId: KnowledgePageObjectIdSchema,
});

const KnowledgeSelectionValuesSchema = z.array(z.string().min(1).regex(/\S/)).min(1);

/** Request may narrow context-derived sources; it carries no actor or query lineage. */
export const RetrieveKnowledgeRequestSchema = z
  .object({
    query: z.string().min(1),
    limit: z.number().int().positive().max(20).default(5),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Opaque continuation over the current relevance ranking; rows can shift if the index changes between calls, and results stay limited to the caller's current admission."
      ),
    pinnedReferences: z.array(KnowledgePageReferenceSchema).default([]),
    states: z
      .array(z.enum(['active', 'draft', 'archived', 'superseded']))
      .min(1)
      .default(['active']),
    sourceScope: z.enum(['workspace', 'server']).optional(),
    types: KnowledgeSelectionValuesSchema.optional().describe(
      'Match any exact governed page type; supplied selectors intersect.'
    ),
    appliesTo: KnowledgeSelectionValuesSchema.optional().describe(
      'Match any exact declared tool/work-step identifier on Rule, Effect or Objective pages; no prose inference or authority grant.'
    ),
  })
  .strict();

/** Trusted query context, derived by NanoCore rather than supplied in a request. */
export const KnowledgeQueryContextSchema = z
  .object({
    serverId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    actor: ActorRefSchema,
    threadId: ThreadIdSchema.optional(),
    turnId: TurnIdSchema.optional(),
  })
  .strict();

/** Selected retrieval fact; its score is local to this source and is never persisted. */
export const KnowledgeRetrievalCandidateSchema = z
  .object({
    reference: KnowledgePageReferenceSchema,
    revision: KnowledgeNotebookRevisionSchema,
    contentDigest: sha256DigestSchema,
    score: z.number().finite().nonnegative(),
    sourceReferences: z.array(z.string().min(1)),
    /** Captured original evidence; omitted when the hit names only Git page bytes. */
    contentRef: ContentReferenceSchema.optional(),
  })
  .strict();

/** Candidate excluded by one governed disposition without leaking denied bytes. */
export const KnowledgeRetrievalExclusionSchema = z
  .object({
    reference: KnowledgePageReferenceSchema,
    revision: KnowledgeNotebookRevisionSchema.nullable(),
    contentDigest: sha256DigestSchema.nullable(),
    sourceReferences: z.array(z.string().min(1)),
    reason: z.enum([
      'sensitive_content',
      'lower_conformance',
      'policy_excluded',
      'selector_mismatch',
      'freshness_expired',
      'budget_exceeded',
      'source_unavailable',
    ]),
    eligibilityReason: z
      .enum([
        'parse_invalid',
        'scope_conformance_failed',
        'validation_errors',
        'state_not_selected',
        'active_conflict_unresolved',
        'review_state_ineligible',
        'reference_proof_missing_or_mismatch',
      ])
      .optional(),
  })
  .strict();

const RetrievalSelectionMetadataSchema = z.object({
  queryContext: KnowledgeQueryContextSchema,
  sourceScope: PageReferenceSchema.shape.scopeId,
  notebookRevision: KnowledgeNotebookRevisionSchema.nullable(),
  caller: KnowledgeManagerCallerSchema,
  requestDigest: sha256DigestSchema,
  retrievalParameters: z
    .object({
      limit: z.number().int().positive().max(20),
      pinnedReferences: z.array(KnowledgePageReferenceSchema),
      states: z.array(z.enum(['active', 'draft', 'archived', 'superseded'])).min(1),
      sourceScope: z.enum(['workspace', 'server', 'user']),
      types: KnowledgeSelectionValuesSchema.optional(),
      appliesTo: KnowledgeSelectionValuesSchema.optional(),
    })
    .strict(),
  createdAt: z.string().min(1),
});

/** Fresh selection result; threadless calls and unused notebooks carry no trace id or reference. */
export const KnowledgeRetrievalResponseSchema = RetrievalSelectionMetadataSchema.extend({
  sourceScope: PageReferenceSchema.shape.scopeId.nullable(),
  workspaceId: WorkspaceIdSchema,
  selected: z.array(KnowledgeRetrievalCandidateSchema),
  excluded: z.array(KnowledgeRetrievalExclusionSchema),
  retrievalTraceRef: RetrievalTraceReferenceSchema.optional(),
  nextCursor: z.string().nullable().optional(),
}).strict();

/** A page that work was given. Besides the pages that a search finds, this can be the overview. */
const GivenKnowledgePageReferenceSchema = PageReferenceSchema.safeExtend({
  objectId: z.union([KnowledgePageObjectIdSchema, z.literal('index')]),
});

/** Immutable query-owned evidence, distinct from the source-local scored response. */
export const KnowledgeRetrievalTraceSchema = RetrievalSelectionMetadataSchema.extend({
  traceId: RetrievalTraceIdSchema,
  selected: z.array(
    KnowledgeRetrievalCandidateSchema.omit({ score: true }).extend({
      reference: GivenKnowledgePageReferenceSchema,
      /**
       * Omitted when the page was delivered in full; `'navigation-overview'` when only its
       * Assistant navigation-overview entry was shown. Unknown values fail closed.
       */
      delivery: z.literal('navigation-overview').optional(),
    })
  ),
  excluded: z.array(KnowledgeRetrievalExclusionSchema),
}).strict();

/** Descriptive additions are ignored on retained evidence reads; closed core values still fail. */
export const KnowledgeRetrievalTraceReaderSchema = KnowledgeRetrievalTraceSchema.extend({
  notebookRevision: RetainedKnowledgeNotebookRevisionSchema.nullable(),
  queryContext: KnowledgeQueryContextSchema.extend({
    actor: z.union(ActorRefSchema.options.map((option) => option.strip())),
  }).strip(),
  retrievalParameters: RetrievalSelectionMetadataSchema.shape.retrievalParameters
    .extend({
      pinnedReferences: z.array(KnowledgePageReferenceSchema.strip()),
    })
    .strip(),
  selected: z.array(
    KnowledgeRetrievalTraceSchema.shape.selected.element
      .extend({
        revision: RetainedKnowledgeNotebookRevisionSchema,
        reference: GivenKnowledgePageReferenceSchema.strip(),
      })
      .strip()
  ),
  excluded: z.array(
    KnowledgeRetrievalTraceSchema.shape.excluded.element
      .extend({
        revision: RetainedKnowledgeNotebookRevisionSchema.nullable(),
        reference: KnowledgePageReferenceSchema.strip(),
      })
      .strip()
  ),
}).strip();

/** Safe create-only Knowledge Page identity carried by proposal commands. */
export const KnowledgeProposalPageIdSchema = KnowledgePageObjectIdSchema;

/** Lowercase SHA-256 digest over exact canonical Knowledge content bytes. */
export const KnowledgeProposalContentDigestSchema = sha256DigestSchema;

/** Admitted source reference format for one governed Knowledge Proposal. */
export const KnowledgeProposalSourceReferenceSchema = z.string().refine((reference) => {
  const source = /^source:([^@]+)@sha256:[a-f0-9]{64}(?![\s\S])/.exec(reference);
  if (source) return KnowledgeSourceIdSchema.safeParse(source[1]).success;
  const entity = /^(turn|item):([^@\s]+)(?![\s\S])/.exec(reference);
  if (entity)
    return (entity[1] === 'turn' ? TurnIdSchema : ItemIdSchema).safeParse(entity[2]).success;
  const page = parseReferenceUri(reference);
  return (
    (page !== null &&
      page.contentDigest !== undefined &&
      KnowledgePageReferenceSchema.safeParse(page.reference).success) ||
    /^context-package:[^@\s]+@ctxpkg_sha256_[a-f0-9]{64}$/.test(reference)
  );
}, 'Unsupported Knowledge Proposal source reference.');

/** Exact bundle-relative candidate changes retained by the existing Notebook Proposal owner. */
export const KnowledgeNotebookProposalChangesSchema = z
  .array(
    z
      .object({
        path: z.string().min(1),
        content: z.string().nullable(),
      })
      .strict()
  )
  .min(1)
  .max(256);

/** Requires exactly one complete existing single-page draft or native multi-page candidate. */
export function validKnowledgeProposalShape(value: {
  changes?: unknown;
  knowledgePageId?: unknown;
  canonicalPageBytes?: unknown;
  confidence?: unknown;
  sourceReferences: readonly string[];
}): boolean {
  if (value.changes !== undefined)
    return (
      value.knowledgePageId === undefined &&
      value.canonicalPageBytes === undefined &&
      value.confidence === undefined
    );
  return (
    typeof value.knowledgePageId === 'string' &&
    typeof value.canonicalPageBytes === 'string' &&
    typeof value.confidence === 'number' &&
    value.sourceReferences.length > 0 &&
    value.sourceReferences.every(
      (reference, index) => index === 0 || value.sourceReferences[index - 1]! < reference
    )
  );
}

/** Pending immutable fixed-base Notebook Proposal projected after drafting. */
export const KnowledgeManagerDraftedProposalSchema = z
  .object({
    id: z.string().min(1),
    versionNumber: z.number().int().min(1),
    workspaceId: WorkspaceIdSchema,
    operation: z.literal('notebook-change'),
    ownerScope: KnowledgeOwnerScopeSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    candidateRevision: KnowledgeNotebookRevisionSchema,
    knowledgePageId: KnowledgeProposalPageIdSchema.optional(),
    canonicalPageBytes: KnowledgeProposalSafeTextSchema.optional(),
    changes: KnowledgeNotebookProposalChangesSchema.optional(),
    contentDigest: KnowledgeProposalContentDigestSchema,
    sourceReferences: z.array(KnowledgeProposalSourceReferenceSchema),
    rationale: KnowledgeProposalSafeTextSchema,
    confidence: z.number().min(0).max(1).optional(),
    producer: ActorRefSchema,
    status: z.literal('pending'),
    createdAt: TimestampSchema,
  })
  .strict()
  .refine(
    validKnowledgeProposalShape,
    'Knowledge Proposal must contain exactly one complete candidate shape.'
  );

/** Knowledge proposal decisions accepted by the review workflow. */
export const KnowledgeProposalDecisionSchema = z.enum(['accepted', 'rejected', 'deferred']);

/** Append-only human Knowledge Review row projected after one decision. */
export const KnowledgeProposalReviewSchema = z
  .object({
    proposalId: z.string().min(1),
    versionNumber: z.number().int().min(1),
    workspaceId: WorkspaceIdSchema,
    ownerScope: KnowledgeOwnerScopeSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    candidateRevision: KnowledgeNotebookRevisionSchema,
    reviewId: KnowledgeReviewIdSchema,
    requestId: RequestIdSchema,
    decision: KnowledgeProposalDecisionSchema,
    actor: ActorRefSchema,
    knowledgePageId: KnowledgeProposalPageIdSchema.optional(),
    changedPageIds: z.array(z.string().min(1)).min(1).max(256).optional(),
    contentDigest: KnowledgeProposalContentDigestSchema,
    targetAbsentAtDecision: z.boolean().nullable(),
    decidedAt: TimestampSchema,
  })
  .strict()
  .refine(
    (value) => (value.knowledgePageId !== undefined) !== (value.changedPageIds !== undefined),
    'Knowledge Proposal result must identify one complete candidate.'
  );

/** Exact canonical source coordinates for an ordinary visible conversation Item. */
export const ConversationItemReferenceSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    itemId: ItemIdSchema,
  })
  .strict();

/** Bounded model input; trusted assembly supplies source and querying lineage. */
export const AssistantHistorySearchSchema = z
  .object({
    query: z.string().min(1).max(4096),
    mode: z.enum(['lexical', 'exact', 'regex']).default('lexical'),
    limit: z.number().int().positive().max(20).default(5),
  })
  .strict();

/** Exact source range supplied by a summary; it conveys no Workspace or actor authority. */
export const AssistantHistoryRangeSchema = z
  .object({
    threadId: ThreadIdSchema,
    firstItemId: ItemIdSchema,
    lastItemId: ItemIdSchema,
    sourceDigest: sha256DigestSchema,
  })
  .strict();

const historyCursor = z
  .object({ itemId: ItemIdSchema, offset: z.number().int().nonnegative() })
  .strict();

/** Bounded exact history projection with a byte cursor for a large original Item. */
export const AssistantHistoryReadSchema = z
  .object({
    range: AssistantHistoryRangeSchema,
    cursor: historyCursor.optional(),
    limit: z.number().int().positive().max(20).default(5),
  })
  .strict();

/** Search or exact source-bound read through the same current-audience history Tool. */
export const AssistantHistoryQuerySchema = z.union([
  AssistantHistorySearchSchema,
  AssistantHistoryReadSchema,
]);

const conversationRetrievalParameters = z.union([
  AssistantHistorySearchSchema.omit({ query: true }),
  AssistantHistoryReadSchema.extend({ mode: z.literal('range') }),
]);

/** Content-free source selection retained by the existing query-owned trace. */
export const ConversationHistorySelectionSchema = z
  .object({
    reference: ConversationItemReferenceSchema,
    revision: sha256DigestSchema,
    digest: sha256DigestSchema,
  })
  .strict();

/** Conversation source variant of the existing immutable retrieval trace. */
export const ConversationRetrievalTraceSchema = z
  .object({
    sourceKind: z.literal('conversation'),
    traceId: RetrievalTraceIdSchema,
    queryContext: KnowledgeQueryContextSchema.safeExtend({
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
    }),
    requestDigest: sha256DigestSchema,
    retrievalParameters: conversationRetrievalParameters,
    selected: z.array(ConversationHistorySelectionSchema).max(20),
    complete: z.boolean(),
    createdAt: TimestampSchema,
  })
  .strict();

/** Retained descriptions ignore additions without widening source or lifecycle values. */
export const ConversationRetrievalTraceReaderSchema = ConversationRetrievalTraceSchema.extend({
  queryContext: ConversationRetrievalTraceSchema.shape.queryContext
    .extend({ actor: z.union(ActorRefSchema.options.map((schema) => schema.strip())) })
    .strip(),
  retrievalParameters: z.union([
    conversationRetrievalParameters.options[0].strip(),
    conversationRetrievalParameters.options[1]
      .extend({
        range: AssistantHistoryRangeSchema.strip(),
        cursor: historyCursor.strip().optional(),
      })
      .strip(),
  ]),
  selected: z
    .array(
      ConversationHistorySelectionSchema.extend({
        reference: ConversationItemReferenceSchema.strip(),
      }).strip()
    )
    .max(20),
}).strip();

/** The source variants share one query-owned persistence and portability boundary. */
export const ProductRetrievalTraceSchema = z.union([
  KnowledgeRetrievalTraceSchema,
  ConversationRetrievalTraceSchema,
]);

/** Known-field projection of either retained source variant. */
export const ProductRetrievalTraceReaderSchema = z.union([
  KnowledgeRetrievalTraceReaderSchema.extend({ sourceKind: z.never().optional() }),
  ConversationRetrievalTraceReaderSchema,
]);

/** Draft checking reuses the Notebook's existing two-MiB UTF-8 member limit. */
export const PreviewKnowledgeSchemaRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    requestId: RequestIdSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    schemaText: z.string().refine((text) => {
      const bytes = new TextEncoder().encode(text);
      return bytes.length <= 2 * 1024 * 1024 && new TextDecoder().decode(bytes) === text;
    }),
  })
  .strict();

const KnowledgeSchemaDiagnosticSchema = z
  .object({ code: z.string(), field: z.string().optional() })
  .strict();

const KnowledgeSchemaDependencyInventorySchema = z
  .object({
    family: z.enum(['maintenance', 'proposals', 'indexes', 'trace-references']),
    complete: z.boolean(),
    records: z.array(
      z
        .object({
          id: z.string().min(1),
          status: z.enum(['valid', 'needs-review']),
          diagnostics: z.array(KnowledgeSchemaDiagnosticSchema),
        })
        .strict()
    ),
    diagnostics: z.array(KnowledgeSchemaDiagnosticSchema),
    inventoryDigest: sha256DigestSchema.optional(),
  })
  .strict()
  .refine((row) => row.complete || row.inventoryDigest === undefined);

/** Observed Workspace coverage grants no migration or activation authority. */
export const KnowledgeSchemaReviewReportSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    notebookRevision: KnowledgeNotebookRevisionSchema,
    baseSchemaDigest: sha256DigestSchema,
    candidateSchemaDigest: sha256DigestSchema,
    coverage: z.literal('workspace'),
    inventoryComplete: z.boolean(),
    dependencyInventory: z.array(KnowledgeSchemaDependencyInventorySchema).length(4),
    completeMigration: z.literal(false),
    schemaDiagnostics: z.array(KnowledgeSchemaDiagnosticSchema),
    records: z.array(
      z
        .object({
          path: z.string(),
          status: z.enum(['valid', 'invalid-draft', 'needs-review']),
          diagnostics: z.array(KnowledgeSchemaDiagnosticSchema),
        })
        .strict()
    ),
  })
  .strict()
  .refine(
    (report) =>
      new Set(report.dependencyInventory.map((row) => row.family)).size === 4 &&
      report.inventoryComplete === report.dependencyInventory.every((row) => row.complete)
  );

/** An authenticated human applies exactly one complete, previously inspected Workspace report. */
export const ApplyKnowledgeSchemaRequestSchema = PreviewKnowledgeSchemaRequestSchema.extend({
  reviewedReport: KnowledgeSchemaReviewReportSchema,
}).strict();

/** Workspace knowledge source material category. */
export type KnowledgeSourceKind = z.infer<typeof KnowledgeSourceKindSchema>;
/** Registered workspace knowledge source identity. */
export type KnowledgeSource = z.infer<typeof KnowledgeSourceSchema>;
/** Request body for explicit Knowledge Source registration. */
export type RegisterKnowledgeSourceRequest = z.infer<typeof RegisterKnowledgeSourceRequestSchema>;
/** Request body accepted for deterministic Knowledge Store retrieval with trace persistence. */
export type RetrieveKnowledgeRequest = z.input<typeof RetrieveKnowledgeRequestSchema>;
/** Selected Knowledge Store retrieval candidate. */
export type KnowledgeRetrievalCandidate = z.infer<typeof KnowledgeRetrievalCandidateSchema>;
/** Retrieval candidate excluded from the selected context budget. */
export type KnowledgeRetrievalExclusion = z.infer<typeof KnowledgeRetrievalExclusionSchema>;
/** Response and persisted trace returned by deterministic Knowledge Store retrieval. */
export type KnowledgeRetrievalResponse = z.infer<typeof KnowledgeRetrievalResponseSchema>;
/** Persisted, source-content-free query selection evidence. */
export type KnowledgeRetrievalTrace = z.infer<typeof KnowledgeRetrievalTraceSchema>;
/** Knowledge proposal decision accepted by the review workflow. */
export type KnowledgeProposalDecision = z.infer<typeof KnowledgeProposalDecisionSchema>;
/** Append-only human Knowledge Review row projected after one decision. */
export type KnowledgeProposalReview = z.infer<typeof KnowledgeProposalReviewSchema>;
/** Immutable evidence body accepted by the existing retrieval trace publisher. */
export type ProductRetrievalTrace = z.infer<typeof ProductRetrievalTraceSchema>;
/** Immutable conversation selection without query text or snippets. */
export type ConversationRetrievalTrace = z.infer<typeof ConversationRetrievalTraceSchema>;
/** Exact draft input for Knowledge schema preview. */
export type PreviewKnowledgeSchemaRequest = z.infer<typeof PreviewKnowledgeSchemaRequestSchema>;
/** Observed non-authorizing Knowledge schema inspection report. */
export type KnowledgeSchemaReviewReport = z.infer<typeof KnowledgeSchemaReviewReportSchema>;
/** Exact human-reviewed Knowledge schema application request. */
export type ApplyKnowledgeSchemaRequest = z.infer<typeof ApplyKnowledgeSchemaRequestSchema>;
