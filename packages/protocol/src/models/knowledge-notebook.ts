import { z } from 'zod';
import {
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import { ActorRefSchema, UserActorRefSchema } from './actor.js';

/** Exact User notebook owner. */
export const KnowledgeUserOwnerScopeSchema = z
  .object({ kind: z.literal('user'), userId: UserActorRefSchema.shape.id })
  .strict();

/** Exact Workspace notebook owner. */
export const KnowledgeWorkspaceOwnerScopeSchema = z
  .object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema })
  .strict();

/** Exact Server notebook owner. */
export const KnowledgeServerOwnerScopeSchema = z.object({ kind: z.literal('server') }).strict();

/** Exact durable notebook owner; query context and source restrictions remain independent. */
export const KnowledgeOwnerScopeSchema = z.union([
  KnowledgeUserOwnerScopeSchema,
  KnowledgeWorkspaceOwnerScopeSchema,
  KnowledgeServerOwnerScopeSchema,
]);

/** Existing notebook owner resolved by current operation admission, never a model-supplied root. */
export type KnowledgeOwnerScope = z.infer<typeof KnowledgeOwnerScopeSchema>;

/** Strict lowercase 64-hex SHA-256 Git commit identity for a Knowledge notebook revision. */
export const KnowledgeNotebookRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** Retained Git commit identity for reading historical records written before SHA-256 notebooks. */
export const RetainedKnowledgeNotebookRevisionSchema = z
  .string()
  .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

/** Why a tell Source was kept without a finished maintenance Turn. */
export const KnowledgeMaintenanceKeptReasonSchema = z.enum([
  'busy',
  'not-permitted',
  'passed-over',
]);

/** Shared tail fields carried by both live maintenance responses and stored Status Item outcomes. */
const knowledgeMaintenanceOutcomeTailFields = {
  proposalId: z.string().min(1).optional(),
  versionNumber: z.number().int().min(1).optional(),
  summary: z.string().min(1),
};

/** The native maintenance outcome returned on live maintenance commands and command replay. */
export const KnowledgeMaintenanceOutcomeSchema = z
  .object({
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema.optional(),
    outcome: z.enum(['published', 'review-required', 'no-change', 'skipped', 'failed', 'kept']),
    keptReason: KnowledgeMaintenanceKeptReasonSchema.optional(),
    sourceId: KnowledgeSourceIdSchema.optional(),
    waitingMessages: z.number().int().nonnegative().optional(),
    notebookRevision: KnowledgeNotebookRevisionSchema,
    candidateRevision: KnowledgeNotebookRevisionSchema.optional(),
    ...knowledgeMaintenanceOutcomeTailFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.outcome === 'kept') {
      if (value.turnId !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['turnId'],
          message: 'turnId must be omitted when outcome is kept.',
        });
      }
      if (value.keptReason === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['keptReason'],
          message: 'keptReason is required when outcome is kept.',
        });
      }
      if (value.sourceId === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['sourceId'],
          message: 'sourceId is required when outcome is kept.',
        });
      }
      return;
    }
    if (value.turnId === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['turnId'],
        message: 'turnId is required unless outcome is kept.',
      });
    }
    if (value.keptReason !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['keptReason'],
        message: 'keptReason is only allowed when outcome is kept.',
      });
    }
  });

/** Retained maintenance outcome stored on historical Status Items, keeping 40-hex revisions readable. */
export const RetainedKnowledgeMaintenanceOutcomeSchema = z
  .object({
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    outcome: z.enum(['published', 'review-required', 'no-change', 'skipped', 'failed']),
    notebookRevision: RetainedKnowledgeNotebookRevisionSchema,
    candidateRevision: RetainedKnowledgeNotebookRevisionSchema.optional(),
    ...knowledgeMaintenanceOutcomeTailFields,
  })
  .strict();

export type KnowledgeMaintenanceKeptReason = z.infer<typeof KnowledgeMaintenanceKeptReasonSchema>;
export type KnowledgeMaintenanceOutcome = z.infer<typeof KnowledgeMaintenanceOutcomeSchema>;
export type RetainedKnowledgeMaintenanceOutcome = z.infer<
  typeof RetainedKnowledgeMaintenanceOutcomeSchema
>;

/** Exact SHA-256 content identity, distinct from a Git notebook revision. */
export const KnowledgeContentDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** Historical direct instruction or exact required-review candidate; neither is a reusable permission. */
export const KnowledgeNotebookAuthoritySchema = z.union([
  z.object({ kind: z.literal('direct'), instructionReference: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('proposal'),
      proposalId: z.string().min(1),
      versionNumber: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('delegated'),
      settingReference: z.string().min(1),
      settingDigest: KnowledgeContentDigestSchema,
    })
    .strict(),
]);

/** Owner format marker for service-serialized Notebook commit messages. */
export const KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION =
  'openkit-knowledge-notebook-commit-v1' as const;

/** Validates retained commit headers and projects the unchanged historical admission facts. */
export const KnowledgeNotebookCommitMetadataSchema = z
  .object({
    schemaVersion: z.literal(KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION).optional(),
    summary: z.string().refine((value) => new TextEncoder().encode(value).length <= 4096),
    changeRequest: z
      .object({ requestId: z.string().min(1), inputDigest: KnowledgeContentDigestSchema })
      .strict(),
    producer: ActorRefSchema,
    authority: KnowledgeNotebookAuthoritySchema,
    /** When mechanical rebase published a different commit than the decided Proposal version. */
    decidedRevision: KnowledgeNotebookRevisionSchema.optional(),
    sourceReferences: z.array(z.string().min(1)),
    /** Reserved E9 revision provenance; absence means not marked, not proof of a clear context. */
    externallyInfluenced: z.boolean().optional(),
  })
  .strict()
  .transform(({ schemaVersion: _schemaVersion, ...metadata }) => metadata);

/** Specific existing-Audit facts that must persist before the notebook ref can advance (strict write contract). */
export const KnowledgeNotebookAdmissionSchema = z
  .object({
    ownerScope: KnowledgeOwnerScopeSchema,
    requestId: RequestIdSchema,
    inputDigest: KnowledgeContentDigestSchema,
    baseRevision: KnowledgeNotebookRevisionSchema.nullable(),
    candidateRevision: KnowledgeNotebookRevisionSchema,
    /** When mechanical rebase published a different commit than the decided Proposal version. */
    decidedRevision: KnowledgeNotebookRevisionSchema.optional(),
    producer: ActorRefSchema,
    authority: KnowledgeNotebookAuthoritySchema,
    sourceReferences: z.array(z.string().min(1)),
  })
  .strict();

/** Retained Audit read shape that keeps historical 40-hex notebook revisions readable alongside 64-hex revisions. */
export const RetainedKnowledgeNotebookAdmissionSchema = z
  .object({
    ownerScope: KnowledgeOwnerScopeSchema,
    requestId: RequestIdSchema,
    inputDigest: KnowledgeContentDigestSchema,
    baseRevision: RetainedKnowledgeNotebookRevisionSchema.nullable(),
    candidateRevision: RetainedKnowledgeNotebookRevisionSchema,
    decidedRevision: RetainedKnowledgeNotebookRevisionSchema.optional(),
    producer: ActorRefSchema,
    authority: KnowledgeNotebookAuthoritySchema,
    sourceReferences: z.array(z.string().min(1)),
  })
  .strict();

/** Exact typed pre-publication evidence in the existing Audit family. */
export type KnowledgeNotebookAdmission = z.infer<typeof KnowledgeNotebookAdmissionSchema>;
