import {
  ActorRefSchema,
  ApprovalRequestIdSchema,
  ArtifactIdSchema,
  AuditEventIdSchema,
  PermissionDecisionIdSchema,
  PolicyDigestV1Schema,
  PolicyDocumentV1Schema,
  PolicyPrincipalV1Schema,
  PolicyRevisionScopeSchema,
  RequestIdSchema,
  TimestampSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

export { PolicyRevisionScopeSchema };

/** Closed origin branch of an immutable Policy revision. */
export const PolicyRevisionOriginSchema = z.enum([
  'shipped-defaults',
  'admitted-import',
  'publication',
  'restore-authority-narrowing',
]);

/** Typed initial-origin provenance projected for history and audit inspection. */
export const PolicyRevisionInitialProvenanceSchema = z.strictObject({
  sourceIdentity: z.string().min(1),
  sourceFormat: z.enum([
    'shipped-template-v1',
    'legacy-server-jsonc-v1',
    'legacy-workspace-jsonc-v1',
  ]),
  sourceDigest: PolicyDigestV1Schema,
  sourceReason: z.string().min(1).nullable(),
  sourceActor: z
    .strictObject({
      kind: z.enum(['user', 'agent', 'integration', 'system', 'automation']),
      id: z.string().min(1),
    })
    .nullable(),
  sourceDecisionId: z.string().min(1).nullable(),
});

/** Typed publication provenance projected for ordinary publications, rollbacks, and offline applies. */
export const PolicyRevisionPublicationProvenanceSchema = z.strictObject({
  proposer: PolicyPrincipalV1Schema,
  rationale: z.string().min(1),
  decisionId: PermissionDecisionIdSchema,
  decidingActor: ActorRefSchema,
  requestKey: z.string().min(1),
  originalInputHash: PolicyDigestV1Schema,
  targetGenerationDigest: PolicyDigestV1Schema,
  candidate: z
    .strictObject({
      artifactId: ArtifactIdSchema,
      artifactVersion: z.number().int().positive(),
      contentDigest: PolicyDigestV1Schema,
    })
    .nullable(),
  approvalRequestId: ApprovalRequestIdSchema.nullable(),
  rollbackSourceRevisionId: PolicyDigestV1Schema.nullable(),
});

/** Immutable Policy revision summary with separate head pointer metadata. */
export const PolicyRevisionRecordSchema = z
  .strictObject({
    scope: PolicyRevisionScopeSchema,
    revisionId: PolicyDigestV1Schema,
    predecessorRevisionId: PolicyDigestV1Schema.nullable(),
    origin: PolicyRevisionOriginSchema,
    contentDigest: PolicyDigestV1Schema,
    documentSchemaVersion: z.literal(1),
    requiredFormatVersion: z.literal(1),
    document: PolicyDocumentV1Schema,
    initial: PolicyRevisionInitialProvenanceSchema.nullable(),
    publication: PolicyRevisionPublicationProvenanceSchema.nullable(),
    restore: z
      .strictObject({
        decidingActor: z.strictObject({
          kind: z.literal('system'),
          id: z.literal('openkit-restore'),
          responsibleUserId: UserIdSchema.nullable(),
        }),
        requestKey: z.string().min(1),
        originalInputHash: PolicyDigestV1Schema,
        targetGenerationDigest: PolicyDigestV1Schema,
      })
      .optional(),
    auditEventId: AuditEventIdSchema,
    publishedAt: TimestampSchema,
    extensions: z.strictObject({ schemaVersion: z.literal(1) }).nullable(),
  })
  .refine((record) => {
    if (record.origin === 'restore-authority-narrowing')
      return (
        record.scope.kind === 'server' &&
        record.predecessorRevisionId !== null &&
        !!record.restore &&
        record.initial === null &&
        record.publication === null
      );
    if (record.restore) return false;
    return record.origin === 'publication'
      ? record.predecessorRevisionId !== null && !!record.publication && record.initial === null
      : record.predecessorRevisionId === null && !!record.initial && record.publication === null;
  }, 'Policy revision provenance must match its origin.');

/** Semantic Policy diff returned by comparison and dry-run previews. */
export const PolicyRevisionDiffSchema = z.strictObject({
  classification: z.enum(['unchanged', 'narrowing', 'widening', 'mixed']),
  addedStatementIds: z.array(z.string().min(1)),
  removedStatementIds: z.array(z.string().min(1)),
  changedStatementIds: z.array(z.string().min(1)),
  addedGroupIds: z.array(z.string().min(1)),
  removedGroupIds: z.array(z.string().min(1)),
  changedGroupIds: z.array(z.string().min(1)),
  grantsAdded: z.array(z.string().min(1)),
  grantsRemoved: z.array(z.string().min(1)),
  prohibitionsAdded: z.array(z.string().min(1)),
  prohibitionsRemoved: z.array(z.string().min(1)),
  conditionsChanged: z.array(z.string().min(1)),
  wideningStatementIds: z.array(z.string().min(1)),
  affectedPrincipalIds: z.array(z.string().min(1)),
  affectedWorkspaceIds: z.array(WorkspaceIdSchema),
  preservesAdminAccess: z.boolean(),
  requiresWorkspaceHumanApproval: z.boolean(),
  shippedDefaultsEnded: z.boolean(),
  rollbackSourceRevisionId: PolicyDigestV1Schema.nullable(),
});

/** Request/response schemas held ready for the coordinated public registry turn. */
export const ReadPolicyRevisionRequestSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  revisionId: PolicyDigestV1Schema.optional(),
});

export const ReadPolicyRevisionResponseSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  headRevisionId: PolicyDigestV1Schema,
  revision: PolicyRevisionRecordSchema,
});

export const ListPolicyRevisionsRequestSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const ListPolicyRevisionsResponseSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  headRevisionId: PolicyDigestV1Schema,
  revisions: z.array(PolicyRevisionRecordSchema),
  nextCursor: z.string().min(1).nullable(),
});

export const ComparePolicyRevisionsRequestSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  baseRevisionId: PolicyDigestV1Schema,
  targetRevisionId: PolicyDigestV1Schema,
});

export const ComparePolicyRevisionsResponseSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  headRevisionId: PolicyDigestV1Schema,
  base: PolicyRevisionRecordSchema,
  target: PolicyRevisionRecordSchema,
  diff: PolicyRevisionDiffSchema,
});

export const ExportPolicyRevisionRequestSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  revisionId: PolicyDigestV1Schema,
});

export const ExportPolicyRevisionResponseSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  headRevisionId: PolicyDigestV1Schema,
  revisionId: PolicyDigestV1Schema,
  contentDigest: PolicyDigestV1Schema,
  documentSchemaVersion: z.literal(1),
  text: z.string(),
});

export const PreviewPolicyRevisionRequestSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  expectedHeadRevisionId: PolicyDigestV1Schema,
  text: z.string().min(1),
  rationale: z.string().min(1),
  rollbackSourceRevisionId: PolicyDigestV1Schema.optional(),
});

export const PreviewPolicyRevisionResponseSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  baseRevisionId: PolicyDigestV1Schema,
  baseContentDigest: PolicyDigestV1Schema,
  proposedContentDigest: PolicyDigestV1Schema,
  diff: PolicyRevisionDiffSchema,
  reviewContextDigest: PolicyDigestV1Schema,
  valid: z.literal(true),
});

export const PublishPolicyRevisionRequestSchema = z.strictObject({
  scope: PolicyRevisionScopeSchema,
  requestId: RequestIdSchema,
  expectedHeadRevisionId: PolicyDigestV1Schema,
  text: z.string().min(1),
  rationale: z.string().min(1),
  reviewContextDigest: PolicyDigestV1Schema,
  rollbackSourceRevisionId: PolicyDigestV1Schema.optional(),
  approvalRequestId: ApprovalRequestIdSchema.optional(),
  confirmation: z.string().min(1).optional(),
});

export const PublishPolicyRevisionResponseSchema = z.strictObject({
  outcome: z.literal('active'),
  scope: PolicyRevisionScopeSchema,
  revisionId: PolicyDigestV1Schema,
  predecessorRevisionId: PolicyDigestV1Schema,
  contentDigest: PolicyDigestV1Schema,
  decisionId: PermissionDecisionIdSchema,
  auditEventId: AuditEventIdSchema,
  publishedAt: TimestampSchema,
  targetGenerationDigest: PolicyDigestV1Schema,
  replayed: z.boolean(),
});

export type PolicyRevisionScope = z.infer<typeof PolicyRevisionScopeSchema>;
export type PolicyRevisionRecord = z.infer<typeof PolicyRevisionRecordSchema>;
export type PolicyRevisionDiff = z.infer<typeof PolicyRevisionDiffSchema>;
